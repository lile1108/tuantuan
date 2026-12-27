"""Shared SQLite migration, media storage, authorization, and business logic for B2, B3, C1, and C2.

Security invariants:
- Models never decide identity, authorization, attribution disclosure, or media access.
- Every read, write, and media download checks family membership, member identity,
  resource/version status, grant purpose, expiry, and upstream dependencies on the server.
- Binary media is validated, sanitized (metadata/EXIF stripped; SVG/HTML/script rejected),
  and stored outside ``app/`` with opaque filenames never exposed in JSON responses.
- Revocation immediately cascades to dependent versions, composites, room items, and media reads.
"""

from __future__ import annotations

import json
import math
import os
import re
import secrets
import sqlite3
import struct
import time
import zlib
from collections.abc import Mapping
from pathlib import Path
from typing import Any

from .app import transaction

try:
    from zoneinfo import ZoneInfo, ZoneInfoNotFoundError
except ImportError:  # pragma: no cover
    ZoneInfo = None  # type: ignore[assignment]
    ZoneInfoNotFoundError = Exception  # type: ignore[assignment,misc]

ROOT = Path(__file__).resolve().parents[1]
APP_STATIC_DIR = (ROOT / "app").resolve()

SCHEMA_VERSION = 4

MAX_AUDIO_BYTES = 5 * 1024 * 1024
MAX_IMAGE_BYTES = 5 * 1024 * 1024
MAX_IMAGE_DIM = 8192
MAX_IMAGE_PIXELS = 25_000_000

MAX_STROKES = 200
MAX_POINTS_PER_STROKE = 500
MAX_TOTAL_POINTS = 6000
MAX_STROKE_WIDTH = 64.0

ALLOWED_MEDIA_PURPOSES = frozenset(
    {
        "creation_image",
        "sound_photo",
        "pocket_audio",
        "challenge_photo",
        "composite_photo",
    }
)
IMAGE_PURPOSES = frozenset({"creation_image", "challenge_photo", "composite_photo"})
AUDIO_PURPOSES = frozenset({"sound_photo", "pocket_audio"})

ALLOWED_ROOM_SLOTS = frozenset({"hat", "shelf", "wall", "feed"})
ALLOWED_SITUATION_KEYS = frozenset({"courage", "miss_you", "bedtime", "calm", "celebrate"})
ALLOWED_CREATION_KINDS = frozenset({"hat"})

_HEX_COLOR_RE = re.compile(r"^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$")
_TZ_RE = re.compile(r"^(?:UTC|Etc/GMT[+-]?\d{1,2}|[A-Za-z][A-Za-z0-9_+-]*(?:/[A-Za-z0-9_+-]+){1,2})$")
_DANGEROUS_PAYLOAD_RE = re.compile(
    rb"<\s*(?:!doctype|html|svg|script|iframe|object|embed|xml)\b|javascript\s*:",
    re.IGNORECASE,
)
_DANGEROUS_TEXT_RE = re.compile(
    r"<\s*(?:script|svg|iframe|object|embed)\b|javascript\s*:|on(?:load|error|click)\s*=",
    re.IGNORECASE,
)

_JPEG_SOF_MARKERS = frozenset(
    {0xC0, 0xC1, 0xC2, 0xC3, 0xC5, 0xC6, 0xC7, 0xC9, 0xCA, 0xCB, 0xCD, 0xCE, 0xCF}
)
_PNG_SAFE_CHUNKS = frozenset(
    {b"IHDR", b"PLTE", b"tRNS", b"gAMA", b"cHRM", b"sRGB", b"IDAT", b"IEND"}
)
_MIME_TO_EXT = {
    "image/png": ".png",
    "image/jpeg": ".jpg",
    "image/webp": ".webp",
    "audio/mp4": ".m4a",
    "audio/webm": ".webm",
    "audio/ogg": ".ogg",
    "audio/wav": ".wav",
    "audio/mpeg": ".mp3",
}


class FamilyMediaError(Exception):
    """Base error for family media and authorization failures."""

    status_code: int = 400
    code: str = "error"

    def __init__(
        self,
        message: str,
        *,
        status_code: int | None = None,
        code: str | None = None,
    ) -> None:
        super().__init__(message)
        if status_code is not None:
            self.status_code = status_code
        if code is not None:
            self.code = code


class ValidationError(FamilyMediaError):
    status_code = 422
    code = "invalid"


class PermissionDeniedError(FamilyMediaError):
    status_code = 403
    code = "forbidden"


class LockedError(PermissionDeniedError):
    status_code = 403
    code = "locked"


class NotFoundError(FamilyMediaError):
    status_code = 404
    code = "not_found"


class ConflictError(FamilyMediaError):
    status_code = 409
    code = "conflict"


# ---------------------------------------------------------------------------
# Internal DB & validation helpers
# ---------------------------------------------------------------------------


def _ts(now: float | None) -> float:
    return float(time.time() if now is None else now)


def _new_id() -> str:
    return secrets.token_urlsafe(18)


def _one(db: sqlite3.Connection, sql: str, params: tuple[Any, ...] = ()) -> dict[str, Any] | None:
    cur = db.execute(sql, params)
    row = cur.fetchone()
    if row is None:
        return None
    if isinstance(row, sqlite3.Row):
        return dict(row)
    cols = [d[0] for d in cur.description]
    return dict(zip(cols, row, strict=True))


def _all(db: sqlite3.Connection, sql: str, params: tuple[Any, ...] = ()) -> list[dict[str, Any]]:
    cur = db.execute(sql, params)
    rows = cur.fetchall()
    if not rows:
        return []
    if isinstance(rows[0], sqlite3.Row):
        return [dict(r) for r in rows]
    cols = [d[0] for d in cur.description]
    return [dict(zip(cols, r, strict=True)) for r in rows]


def _check_media_dir(media_dir: str | Path) -> Path:
    resolved = Path(media_dir).resolve()
    try:
        resolved.relative_to(APP_STATIC_DIR)
    except ValueError:
        return resolved
    raise ValidationError("media_dir must be outside the app/ static directory")


def default_media_dir(db_path: str | Path) -> Path:
    """Return the default private media directory alongside a SQLite DB file."""
    p = Path(db_path).resolve()
    return _check_media_dir(p.parent / f"{p.stem}_media")


def _clean_text(value: Any, *, field: str, max_len: int, required: bool = False) -> str:
    if not isinstance(value, str):
        raise ValidationError(f"{field} must be a string")
    text = value.strip()
    if required and not text:
        raise ValidationError(f"{field} is required")
    if len(text) > max_len:
        raise ValidationError(f"{field} exceeds maximum length {max_len}")
    if _DANGEROUS_TEXT_RE.search(text):
        raise ValidationError(f"{field} contains forbidden markup or script")
    return text


def _validate_timezone(tz_name: Any) -> str:
    if not isinstance(tz_name, str) or not tz_name.strip():
        raise ValidationError("sender_tz must be a non-empty timezone string")
    tz = tz_name.strip()
    if len(tz) > 64 or not _TZ_RE.fullmatch(tz):
        raise ValidationError("invalid timezone format")
    if ZoneInfo is not None:
        try:
            ZoneInfo(tz)
        except ZoneInfoNotFoundError:
            # Windows Python without tzdata package may lack the zone database;
            # format regex above still enforces valid IANA syntax.
            pass
        except Exception as exc:
            raise ValidationError("invalid timezone") from exc
    return tz


def _resolve_member(db: sqlite3.Connection, member: Mapping[str, Any]) -> dict[str, Any]:
    if not isinstance(member, (Mapping, sqlite3.Row)):
        raise ValidationError("invalid member object")
    try:
        mid = member["id"]
        family = member["family"]
    except (KeyError, IndexError, TypeError) as exc:
        raise ValidationError("member must include id and family") from exc
    if isinstance(mid, bool) or not isinstance(mid, int):
        raise ValidationError("member id must be an integer")
    if not isinstance(family, str) or not family.strip():
        raise ValidationError("member family must be a non-empty string")
    row = _one(
        db,
        "SELECT id, family, name, role FROM members WHERE id=? AND family=?",
        (mid, family),
    )
    if not row:
        raise PermissionDeniedError("unknown or mismatched member")
    return row


def _resolve_family_target(
    db: sqlite3.Connection, caller: dict[str, Any], target_id: Any, *, allow_self: bool = False
) -> dict[str, Any]:
    if isinstance(target_id, bool) or not isinstance(target_id, int):
        raise ValidationError("target member id must be an integer")
    if not allow_self and target_id == caller["id"]:
        raise ValidationError("target member cannot be self")
    row = _one(
        db,
        "SELECT id, family, name, role FROM members WHERE id=? AND family=?",
        (target_id, caller["family"]),
    )
    if not row:
        raise PermissionDeniedError("target member not in caller family")
    return row


def _member_names(db: sqlite3.Connection, family: str) -> dict[int, str]:
    rows = _all(db, "SELECT id, name FROM members WHERE family=?", (family,))
    return {r["id"]: r["name"] for r in rows}


def _check_finite_number(value: Any, *, field: str) -> float:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise ValidationError(f"{field} must be a number")
    num = float(value)
    if not math.isfinite(num):
        raise ValidationError(f"{field} must be finite")
    return num


# ---------------------------------------------------------------------------
# 1. Versioned Incremental SQLite Migrations
# ---------------------------------------------------------------------------


def _migration_v1(db: sqlite3.Connection) -> None:
    db.execute(
        """CREATE TABLE IF NOT EXISTS media_assets(
            id TEXT PRIMARY KEY,
            family TEXT NOT NULL,
            owner INTEGER NOT NULL,
            purpose TEXT NOT NULL,
            storage_ref TEXT NOT NULL,
            mime TEXT NOT NULL,
            size INTEGER NOT NULL,
            duration_ms INTEGER,
            width INTEGER,
            height INTEGER,
            created_at REAL NOT NULL,
            deleted_at REAL
        )"""
    )
    db.execute(
        """CREATE TABLE IF NOT EXISTS media_grants(
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            asset_id TEXT,
            resource_type TEXT NOT NULL,
            resource_id TEXT NOT NULL,
            owner INTEGER NOT NULL,
            target INTEGER NOT NULL,
            purpose TEXT NOT NULL,
            allow_attribution INTEGER NOT NULL DEFAULT 1,
            expires REAL,
            revoked_at REAL
        )"""
    )
    db.execute(
        "CREATE INDEX IF NOT EXISTS idx_media_assets_family_owner ON media_assets(family, owner)"
    )
    db.execute(
        """CREATE INDEX IF NOT EXISTS idx_media_grants_lookup
           ON media_grants(resource_type, resource_id, target, purpose)"""
    )
    db.execute(
        "CREATE INDEX IF NOT EXISTS idx_media_grants_asset ON media_grants(asset_id, target)"
    )


def _migration_v2(db: sqlite3.Connection) -> None:
    db.execute(
        """CREATE TABLE IF NOT EXISTS creations(
            id TEXT PRIMARY KEY,
            family TEXT NOT NULL,
            owner INTEGER NOT NULL,
            kind TEXT NOT NULL,
            name TEXT NOT NULL,
            created_at REAL NOT NULL,
            deleted_at REAL
        )"""
    )
    db.execute(
        """CREATE TABLE IF NOT EXISTS creation_versions(
            id TEXT PRIMARY KEY,
            creation_id TEXT NOT NULL,
            parent_version_id TEXT,
            author INTEGER NOT NULL,
            name TEXT NOT NULL,
            strokes_json TEXT,
            asset_id TEXT,
            show_attribution INTEGER NOT NULL DEFAULT 1,
            status TEXT NOT NULL,
            created_at REAL NOT NULL,
            revoked_at REAL
        )"""
    )
    db.execute(
        """CREATE TABLE IF NOT EXISTS room_items(
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            family TEXT NOT NULL,
            owner INTEGER NOT NULL,
            slot TEXT NOT NULL,
            item_type TEXT NOT NULL,
            ref_id TEXT NOT NULL,
            title TEXT NOT NULL,
            meta_json TEXT,
            updated_at REAL NOT NULL
        )"""
    )
    db.execute(
        """CREATE TABLE IF NOT EXISTS skill_usage_events(
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            family TEXT NOT NULL,
            actor INTEGER NOT NULL,
            grant_owner INTEGER NOT NULL,
            skill_ref TEXT NOT NULL,
            summary TEXT NOT NULL,
            created_at REAL NOT NULL,
            acknowledged INTEGER NOT NULL DEFAULT 0
        )"""
    )
    db.execute(
        """CREATE TABLE IF NOT EXISTS sound_photos(
            id TEXT PRIMARY KEY,
            family TEXT NOT NULL,
            owner INTEGER NOT NULL,
            title TEXT NOT NULL,
            clue TEXT NOT NULL,
            answer TEXT NOT NULL,
            story TEXT NOT NULL,
            asset_id TEXT NOT NULL,
            created_at REAL NOT NULL,
            revoked_at REAL
        )"""
    )
    db.execute(
        "CREATE INDEX IF NOT EXISTS idx_creation_versions_creation ON creation_versions(creation_id)"
    )
    db.execute(
        "CREATE INDEX IF NOT EXISTS idx_room_items_owner_slot ON room_items(family, owner, slot)"
    )
    db.execute(
        """CREATE INDEX IF NOT EXISTS idx_skill_usage_owner
           ON skill_usage_events(family, grant_owner, acknowledged)"""
    )
    db.execute(
        "CREATE INDEX IF NOT EXISTS idx_sound_photos_family_owner ON sound_photos(family, owner)"
    )


def _migration_v3(db: sqlite3.Connection) -> None:
    db.execute(
        """CREATE TABLE IF NOT EXISTS pockets(
            id TEXT PRIMARY KEY,
            family TEXT NOT NULL,
            sender INTEGER NOT NULL,
            recipient INTEGER NOT NULL,
            title TEXT NOT NULL,
            text_body TEXT,
            asset_id TEXT,
            open_mode TEXT NOT NULL,
            unlock_at REAL,
            sender_tz TEXT,
            situation_key TEXT,
            status TEXT NOT NULL,
            reply_to_id TEXT,
            opened_at REAL,
            played_at REAL,
            created_at REAL NOT NULL,
            revoked_at REAL
        )"""
    )
    db.execute(
        "CREATE INDEX IF NOT EXISTS idx_pockets_recipient ON pockets(family, recipient, status)"
    )
    db.execute(
        "CREATE INDEX IF NOT EXISTS idx_pockets_sender ON pockets(family, sender, status)"
    )


def _migration_v4(db: sqlite3.Connection) -> None:
    db.execute(
        """CREATE TABLE IF NOT EXISTS challenges(
            id TEXT PRIMARY KEY,
            family TEXT NOT NULL,
            creator INTEGER NOT NULL,
            prompt TEXT NOT NULL,
            status TEXT NOT NULL,
            created_at REAL NOT NULL
        )"""
    )
    db.execute(
        """CREATE TABLE IF NOT EXISTS challenge_answers(
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            challenge_id TEXT NOT NULL,
            member_id INTEGER NOT NULL,
            guess_text TEXT NOT NULL,
            answer_text TEXT NOT NULL,
            consent_reveal INTEGER NOT NULL DEFAULT 0,
            updated_at REAL NOT NULL,
            UNIQUE(challenge_id, member_id)
        )"""
    )
    db.execute(
        """CREATE TABLE IF NOT EXISTS challenge_photos(
            id TEXT PRIMARY KEY,
            challenge_id TEXT NOT NULL,
            owner INTEGER NOT NULL,
            asset_id TEXT NOT NULL,
            age_label TEXT NOT NULL,
            story TEXT NOT NULL,
            allow_reference INTEGER NOT NULL DEFAULT 0,
            allow_composite INTEGER NOT NULL DEFAULT 0,
            created_at REAL NOT NULL,
            revoked_at REAL
        )"""
    )
    db.execute(
        """CREATE TABLE IF NOT EXISTS composites(
            id TEXT PRIMARY KEY,
            challenge_id TEXT NOT NULL,
            family TEXT NOT NULL,
            left_photo_id TEXT NOT NULL,
            right_photo_id TEXT NOT NULL,
            left_owner INTEGER NOT NULL,
            right_owner INTEGER NOT NULL,
            left_consent INTEGER NOT NULL DEFAULT 0,
            right_consent INTEGER NOT NULL DEFAULT 0,
            scope TEXT NOT NULL DEFAULT 'participants',
            family_left_consent INTEGER NOT NULL DEFAULT 0,
            family_right_consent INTEGER NOT NULL DEFAULT 0,
            asset_id TEXT,
            created_at REAL NOT NULL,
            revoked_at REAL
        )"""
    )
    db.execute(
        "CREATE INDEX IF NOT EXISTS idx_challenge_photos_challenge ON challenge_photos(challenge_id, owner)"
    )
    db.execute(
        "CREATE INDEX IF NOT EXISTS idx_composites_challenge ON composites(challenge_id, family)"
    )


_MIGRATIONS = (
    (1, _migration_v1),
    (2, _migration_v2),
    (3, _migration_v3),
    (4, _migration_v4),
)


def get_schema_version(db: sqlite3.Connection) -> int:
    """Return the highest applied migration version, or 0 if uninitialized."""
    row = db.execute(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='schema_migrations'"
    ).fetchone()
    if not row:
        return 0
    ver = db.execute("SELECT COALESCE(MAX(version), 0) FROM schema_migrations").fetchone()
    return int(ver[0]) if ver else 0


def migrate(db: sqlite3.Connection, now: float | None = None) -> int:
    """Idempotently apply pending incremental SQLite migrations inside transactions."""
    applied_at = _ts(now)
    started_tx = not db.in_transaction
    if started_tx:
        db.execute("BEGIN IMMEDIATE")
    try:
        db.execute(
            """CREATE TABLE IF NOT EXISTS schema_migrations(
                version INTEGER PRIMARY KEY,
                applied_at REAL NOT NULL
            )"""
        )
        applied = {
            int(r[0]) for r in db.execute("SELECT version FROM schema_migrations").fetchall()
        }
        for version, fn in _MIGRATIONS:
            if version in applied:
                continue
            sp = f"nhb_migrate_v{version}"
            db.execute(f"SAVEPOINT {sp}")
            try:
                fn(db)
                db.execute(
                    "INSERT INTO schema_migrations(version, applied_at) VALUES(?, ?)",
                    (version, applied_at),
                )
            except Exception:
                db.execute(f"ROLLBACK TO SAVEPOINT {sp}")
                db.execute(f"RELEASE SAVEPOINT {sp}")
                raise
            db.execute(f"RELEASE SAVEPOINT {sp}")
        if started_tx:
            db.commit()
    except Exception:
        if started_tx and db.in_transaction:
            db.rollback()
        raise
    return get_schema_version(db)


def migrate_path(db_path: str | Path, now: float | None = None) -> int:
    """Apply incremental migrations to the SQLite database at ``db_path``."""
    with transaction(db_path) as db:
        return migrate(db, now=now)


# ---------------------------------------------------------------------------
# 2. Safe Media Validation, EXIF Stripping & Storage
# ---------------------------------------------------------------------------


def validate_audio_bytes(data: bytes, claimed_mime: str | None = None) -> tuple[bytes, str]:
    """Validate audio container magic header and size cap; return ``(bytes, canonical_mime)``."""
    if not isinstance(data, (bytes, bytearray)) or len(data) == 0:
        raise ValidationError("audio payload must be non-empty bytes")
    raw = bytes(data)
    if len(raw) > MAX_AUDIO_BYTES:
        raise ValidationError(f"audio payload exceeds {MAX_AUDIO_BYTES} bytes")
    if claimed_mime is not None:
        cm = claimed_mime.strip().lower().split(";", 1)[0]
        if cm and not cm.startswith("audio/") and cm not in ("video/mp4", "video/webm", "application/ogg"):
            raise ValidationError("claimed mime is not an allowed audio type")
    head = raw[:512].lstrip(b"\xef\xbb\xbf \t\r\n")
    if _DANGEROUS_PAYLOAD_RE.search(head):
        raise ValidationError("forbidden markup or script payload rejected")

    # MP4 / M4A: ISO BMFF ftyp box
    if len(raw) >= 12 and raw[4:8] == b"ftyp":
        box_size = struct.unpack(">I", raw[:4])[0]
        if 8 <= box_size <= len(raw):
            return raw, "audio/mp4"

    # WebM / Matroska: EBML magic header
    if len(raw) >= 4 and raw[:4] == b"\x1a\x45\xdf\xa3":
        return raw, "audio/webm"

    # Ogg container
    if len(raw) >= 4 and raw[:4] == b"OggS":
        return raw, "audio/ogg"

    # WAV: RIFF....WAVE
    if len(raw) >= 12 and raw[:4] == b"RIFF" and raw[8:12] == b"WAVE":
        return raw, "audio/wav"

    # MP3: ID3v2 header or MPEG audio frame sync
    if len(raw) >= 10 and raw[:3] == b"ID3" and raw[3] < 0xFF and raw[4] < 0xFF:
        return raw, "audio/mpeg"
    if (
        len(raw) >= 4
        and raw[0] == 0xFF
        and (raw[1] & 0xE0) == 0xE0
        and (raw[1] & 0x06) != 0x00
        and (raw[2] & 0xF0) != 0xF0
        and (raw[2] & 0x0C) != 0x0C
    ):
        return raw, "audio/mpeg"

    raise ValidationError("unsupported or invalid audio container")


def _validate_dimensions(width: int, height: int) -> None:
    if width < 1 or height < 1 or width > MAX_IMAGE_DIM or height > MAX_IMAGE_DIM:
        raise ValidationError("image dimensions out of bounds")
    if width * height > MAX_IMAGE_PIXELS:
        raise ValidationError("image pixel count exceeds safety limit")


def _validate_and_strip_png(data: bytes) -> tuple[bytes, int, int]:
    sig = b"\x89PNG\r\n\x1a\n"
    if len(data) < 33 or not data.startswith(sig):
        raise ValidationError("invalid PNG header")
    offset = 8
    width = 0
    height = 0
    seen_ihdr = False
    seen_idat = False
    seen_iend = False
    safe_chunks: list[bytes] = [sig]

    while offset < len(data):
        if offset + 12 > len(data):
            raise ValidationError("truncated PNG chunk")
        length = struct.unpack(">I", data[offset : offset + 4])[0]
        ctype = data[offset + 4 : offset + 8]
        if not all((65 <= b <= 90) or (97 <= b <= 122) for b in ctype):
            raise ValidationError("invalid PNG chunk type")
        chunk_end = offset + 12 + length
        if chunk_end > len(data):
            raise ValidationError("truncated PNG chunk body")
        body = data[offset + 8 : offset + 8 + length]
        expected_crc = struct.unpack(">I", data[chunk_end - 4 : chunk_end])[0]
        actual_crc = zlib.crc32(data[offset + 4 : chunk_end - 4]) & 0xFFFFFFFF
        if actual_crc != expected_crc:
            raise ValidationError("corrupt PNG CRC")
        if not seen_ihdr:
            if ctype != b"IHDR" or length != 13:
                raise ValidationError("PNG must start with valid IHDR")
            width, height = struct.unpack(">II", body[:8])
            _validate_dimensions(width, height)
            seen_ihdr = True
        if ctype == b"IDAT":
            seen_idat = True
        if ctype in _PNG_SAFE_CHUNKS:
            safe_chunks.append(data[offset:chunk_end])
        offset = chunk_end
        if ctype == b"IEND":
            if length != 0:
                raise ValidationError("invalid PNG IEND chunk")
            seen_iend = True
            break

    if not (seen_ihdr and seen_idat and seen_iend):
        raise ValidationError("incomplete PNG image")
    if offset != len(data):
        raise ValidationError("trailing data after PNG IEND")
    return b"".join(safe_chunks), width, height


def _validate_and_strip_jpeg(data: bytes) -> tuple[bytes, int, int]:
    if len(data) < 16 or data[:2] != b"\xff\xd8" or data[2] != 0xFF:
        raise ValidationError("invalid JPEG header")
    out: list[bytes] = [b"\xff\xd8"]
    offset = 2
    n = len(data)
    width: int | None = None
    height: int | None = None
    seen_sos = False
    seen_eoi = False

    while offset < n:
        if data[offset] != 0xFF:
            raise ValidationError("malformed JPEG marker stream")
        while offset < n and data[offset] == 0xFF:
            offset += 1
        if offset >= n:
            raise ValidationError("truncated JPEG marker")
        marker = data[offset]
        offset += 1
        if marker == 0xD9:  # EOI
            out.append(b"\xff\xd9")
            seen_eoi = True
            break
        if marker in (0x00, 0xD8):
            raise ValidationError("unexpected JPEG marker")
        if marker == 0x01 or 0xD0 <= marker <= 0xD7:
            out.append(bytes((0xFF, marker)))
            continue
        if offset + 2 > n:
            raise ValidationError("truncated JPEG segment length")
        seg_len = struct.unpack(">H", data[offset : offset + 2])[0]
        if seg_len < 2 or offset + seg_len > n:
            raise ValidationError("invalid JPEG segment length")
        payload = data[offset + 2 : offset + seg_len]
        segment = b"\xff" + bytes((marker,)) + data[offset : offset + seg_len]
        offset += seg_len

        if marker in _JPEG_SOF_MARKERS:
            if len(payload) < 5:
                raise ValidationError("invalid JPEG SOF segment")
            height, width = struct.unpack(">HH", payload[1:5])
            _validate_dimensions(width, height)
            out.append(segment)
        elif marker == 0xE0:
            # Keep only minimal JFIF APP0 header; drop any non-JFIF APP0 payload.
            if payload.startswith(b"JFIF\x00"):
                out.append(segment)
        elif (0xE1 <= marker <= 0xEF) or marker == 0xFE:
            # Deterministically strip APP1 (EXIF/GPS/XMP), APP2..APP15, and COM comments.
            continue
        elif marker == 0xDA:  # SOS
            out.append(segment)
            seen_sos = True
            scan_start = offset
            found_next = False
            while offset < n:
                idx = data.find(b"\xff", offset)
                if idx == -1 or idx + 1 >= n:
                    raise ValidationError("truncated JPEG scan data")
                nxt = data[idx + 1]
                if nxt == 0x00 or (0xD0 <= nxt <= 0xD7):
                    offset = idx + 2
                    continue
                if nxt == 0xFF:
                    offset = idx + 1
                    continue
                out.append(data[scan_start:idx])
                offset = idx
                found_next = True
                break
            if not found_next:
                raise ValidationError("unterminated JPEG scan data")
        else:
            out.append(segment)

    if width is None or height is None or not seen_sos or not seen_eoi:
        raise ValidationError("incomplete JPEG image")
    if offset != n:
        raise ValidationError("trailing data after JPEG EOI")
    return b"".join(out), width, height


def _validate_and_strip_webp(data: bytes) -> tuple[bytes, int, int]:
    if len(data) < 20 or data[:4] != b"RIFF" or data[8:12] != b"WEBP":
        raise ValidationError("invalid WebP header")
    riff_size = struct.unpack("<I", data[4:8])[0]
    if riff_size + 8 != len(data):
        raise ValidationError("invalid WebP container size")

    offset = 12
    n = len(data)
    width: int | None = None
    height: int | None = None
    chunks: list[bytes] = []

    while offset < n:
        if offset + 8 > n:
            raise ValidationError("truncated WebP chunk header")
        fourcc = data[offset : offset + 4]
        size = struct.unpack("<I", data[offset + 4 : offset + 8])[0]
        body_start = offset + 8
        body_end = body_start + size
        pad = size & 1
        if body_end + pad > n:
            raise ValidationError("truncated WebP chunk body")
        payload = data[body_start:body_end]
        offset = body_end + pad

        if fourcc in (b"EXIF", b"XMP "):
            continue
        if fourcc == b"VP8X":
            if len(payload) < 10:
                raise ValidationError("invalid WebP VP8X chunk")
            flags = payload[0] & ~(0x08 | 0x04)  # strip EXIF & XMP flags
            width = 1 + int.from_bytes(payload[4:7], "little")
            height = 1 + int.from_bytes(payload[7:10], "little")
            _validate_dimensions(width, height)
            payload = bytes((flags,)) + payload[1:]
        elif fourcc == b"VP8 ":
            if len(payload) < 10 or payload[3:6] != b"\x9d\x01\x2a":
                raise ValidationError("invalid WebP VP8 bitstream")
            width = struct.unpack("<H", payload[6:8])[0] & 0x3FFF
            height = struct.unpack("<H", payload[8:10])[0] & 0x3FFF
            _validate_dimensions(width, height)
        elif fourcc == b"VP8L":
            if len(payload) < 5 or payload[0] != 0x2F:
                raise ValidationError("invalid WebP VP8L bitstream")
            bits = struct.unpack("<I", payload[1:5])[0]
            width = (bits & 0x3FFF) + 1
            height = ((bits >> 14) & 0x3FFF) + 1
            _validate_dimensions(width, height)

        chunk = fourcc + struct.pack("<I", len(payload)) + payload + (b"\x00" if len(payload) & 1 else b"")
        chunks.append(chunk)

    if width is None or height is None:
        raise ValidationError("WebP missing image frame")
    body = b"".join(chunks)
    rebuilt = b"RIFF" + struct.pack("<I", 4 + len(body)) + b"WEBP" + body
    return rebuilt, width, height


def validate_image_bytes(
    data: bytes, claimed_mime: str | None = None
) -> tuple[bytes, str, int, int]:
    """Validate raster image bytes (PNG/JPEG/WebP), strip EXIF/metadata, and reject SVG/HTML/script."""
    if not isinstance(data, (bytes, bytearray)) or len(data) == 0:
        raise ValidationError("image payload must be non-empty bytes")
    raw = bytes(data)
    if len(raw) > MAX_IMAGE_BYTES:
        raise ValidationError(f"image payload exceeds {MAX_IMAGE_BYTES} bytes")

    if claimed_mime is not None:
        cm = claimed_mime.strip().lower().split(";", 1)[0]
        if any(bad in cm for bad in ("svg", "html", "xml", "javascript")):
            raise ValidationError("SVG/HTML/script image payloads are forbidden")
        if cm and cm not in ("image/png", "image/jpeg", "image/jpg", "image/webp"):
            raise ValidationError("unsupported claimed image mime type")

    head = raw[:512].lstrip(b"\xef\xbb\xbf \t\r\n")
    if _DANGEROUS_PAYLOAD_RE.search(head):
        raise ValidationError("SVG/HTML/script payloads are forbidden")

    if raw.startswith(b"\x89PNG\r\n\x1a\n"):
        cleaned, width, height = _validate_and_strip_png(raw)
        mime = "image/png"
    elif raw.startswith(b"\xff\xd8\xff"):
        cleaned, width, height = _validate_and_strip_jpeg(raw)
        mime = "image/jpeg"
    elif len(raw) >= 16 and raw[:4] == b"RIFF" and raw[8:12] == b"WEBP":
        cleaned, width, height = _validate_and_strip_webp(raw)
        mime = "image/webp"
    else:
        raise ValidationError("unsupported or invalid raster image format")

    # Optional Pillow re-encode when PIL is available in the environment.
    try:
        from io import BytesIO

        from PIL import Image, ImageOps  # type: ignore[import-not-found]
    except ImportError:
        return cleaned, mime, width, height

    try:
        with Image.open(BytesIO(raw)) as img:
            img = ImageOps.exif_transpose(img)
            w, h = img.size
            _validate_dimensions(w, h)
            buf = BytesIO()
            fmt = {"image/png": "PNG", "image/jpeg": "JPEG", "image/webp": "WEBP"}[mime]
            if fmt == "JPEG" and img.mode not in ("RGB", "L"):
                img = img.convert("RGB")
            img.save(buf, format=fmt)
            reencoded = buf.getvalue()
            if len(reencoded) > MAX_IMAGE_BYTES:
                raise ValidationError("re-encoded image exceeds size cap")
            return reencoded, mime, w, h
    except ValidationError:
        raise
    except Exception as exc:
        raise ValidationError("corrupt or unreadable image") from exc


def sanitize_strokes(strokes: str | list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Validate and normalize hat stroke JSON; reject non-numeric coordinates, bad colors, or SVG/HTML."""
    if isinstance(strokes, str):
        if _DANGEROUS_TEXT_RE.search(strokes):
            raise ValidationError("strokes payload contains forbidden markup or script")
        try:
            parsed = json.loads(strokes)
        except json.JSONDecodeError as exc:
            raise ValidationError("invalid strokes JSON") from exc
    else:
        parsed = strokes

    if not isinstance(parsed, list) or len(parsed) == 0:
        raise ValidationError("strokes must be a non-empty list")
    if len(parsed) > MAX_STROKES:
        raise ValidationError(f"strokes exceed maximum count {MAX_STROKES}")

    cleaned: list[dict[str, Any]] = []
    total_points = 0
    allowed_keys = {"color", "width", "points", "tool"}

    for stroke in parsed:
        if not isinstance(stroke, Mapping):
            raise ValidationError("each stroke must be an object")
        extra_keys = set(stroke.keys()) - allowed_keys
        if extra_keys:
            raise ValidationError(f"unexpected stroke keys: {sorted(extra_keys)}")

        tool = stroke.get("tool", "pen")
        if tool not in ("pen", "eraser"):
            raise ValidationError("stroke tool must be 'pen' or 'eraser'")

        raw_color = stroke.get("color", "#000000" if tool == "eraser" else "")
        if not isinstance(raw_color, str) or not _HEX_COLOR_RE.fullmatch(raw_color.strip()):
            raise ValidationError("stroke color must be a valid hex color (#rgb or #rrggbb)")
        hex_c = raw_color.strip().lower()
        if len(hex_c) == 4:
            hex_c = "#" + "".join(ch * 2 for ch in hex_c[1:])

        width = _check_finite_number(stroke.get("width", 0.02), field="stroke width")
        if width <= 0.0 or width > MAX_STROKE_WIDTH:
            raise ValidationError(f"stroke width must be in (0, {MAX_STROKE_WIDTH}]")

        pts = stroke.get("points")
        if not isinstance(pts, list) or len(pts) == 0:
            raise ValidationError("each stroke must contain at least one point")
        if len(pts) > MAX_POINTS_PER_STROKE:
            raise ValidationError(f"stroke exceeds maximum {MAX_POINTS_PER_STROKE} points")

        norm_pts: list[list[float]] = []
        for pt in pts:
            if isinstance(pt, (list, tuple)) and len(pt) == 2:
                rx, ry = pt[0], pt[1]
            elif isinstance(pt, Mapping) and set(pt.keys()) == {"x", "y"}:
                rx, ry = pt["x"], pt["y"]
            else:
                raise ValidationError("each point must be [x, y] or {'x': x, 'y': y}")
            x = _check_finite_number(rx, field="point.x")
            y = _check_finite_number(ry, field="point.y")
            if not (0.0 <= x <= 1.0 and 0.0 <= y <= 1.0):
                raise ValidationError("stroke coordinates must be normalized in [0, 1]")
            norm_pts.append([round(x, 4), round(y, 4)])

        total_points += len(norm_pts)
        if total_points > MAX_TOTAL_POINTS:
            raise ValidationError(f"total points exceed maximum {MAX_TOTAL_POINTS}")

        cleaned.append(
            {
                "tool": tool,
                "color": hex_c,
                "width": round(width, 4),
                "points": norm_pts,
            }
        )
    return cleaned


def _public_asset_dict(row: dict[str, Any]) -> dict[str, Any]:
    return {
        "id": row["id"],
        "owner": row["owner"],
        "purpose": row["purpose"],
        "mime": row["mime"],
        "size": row["size"],
        "duration_ms": row["duration_ms"],
        "width": row["width"],
        "height": row["height"],
        "created_at": row["created_at"],
    }


def _unlink_storage_ref(media_dir: Path, storage_ref: str | None) -> None:
    if not storage_ref:
        return
    base = _check_media_dir(media_dir)
    if "/" in storage_ref or "\\" in storage_ref or ".." in storage_ref:
        return
    target = (base / storage_ref).resolve()
    if target.parent != base:
        return
    try:
        target.unlink()
    except FileNotFoundError:
        pass


def _delete_asset_record(
    db: sqlite3.Connection, media_dir: str | Path, asset_id: str | None, now: float
) -> None:
    if not asset_id:
        return
    base = _check_media_dir(media_dir)
    row = _one(db, "SELECT id, storage_ref, deleted_at FROM media_assets WHERE id=?", (asset_id,))
    if not row:
        return
    if row["deleted_at"] is None:
        db.execute("UPDATE media_assets SET deleted_at=? WHERE id=?", (now, asset_id))
    _unlink_storage_ref(base, row["storage_ref"])


def store_media_asset(
    db: sqlite3.Connection,
    media_dir: str | Path,
    member: Mapping[str, Any],
    purpose: str,
    data: bytes,
    *,
    claimed_mime: str | None = None,
    duration_ms: int | None = None,
    now: float | None = None,
) -> dict[str, Any]:
    """Validate, sanitize, and persist binary media outside ``app/`` with orphan cleanup on failure."""
    base = _check_media_dir(media_dir)
    caller = _resolve_member(db, member)
    if purpose not in ALLOWED_MEDIA_PURPOSES:
        raise ValidationError(f"unsupported media purpose: {purpose}")

    if duration_ms is not None and (
        isinstance(duration_ms, bool)
        or not isinstance(duration_ms, int)
        or duration_ms < 0
        or duration_ms > 600_000
    ):
        raise ValidationError("duration_ms must be an integer in [0, 600000]")

    width: int | None = None
    height: int | None = None
    if purpose in IMAGE_PURPOSES:
        sanitized, mime, width, height = validate_image_bytes(data, claimed_mime=claimed_mime)
    else:
        sanitized, mime = validate_audio_bytes(data, claimed_mime=claimed_mime)

    created_at = _ts(now)
    asset_id = _new_id()
    ext = _MIME_TO_EXT[mime]
    storage_ref = f"{secrets.token_hex(24)}{ext}"

    base.mkdir(parents=True, exist_ok=True)
    tmp_path = base / f".{storage_ref}.tmp"
    final_path = base / storage_ref
    try:
        with open(tmp_path, "wb") as fh:
            fh.write(sanitized)
        os.replace(tmp_path, final_path)
        db.execute(
            """INSERT INTO media_assets(
                id, family, owner, purpose, storage_ref, mime, size,
                duration_ms, width, height, created_at, deleted_at
            ) VALUES(?,?,?,?,?,?,?,?,?,?,?,NULL)""",
            (
                asset_id,
                caller["family"],
                caller["id"],
                purpose,
                storage_ref,
                mime,
                len(sanitized),
                duration_ms,
                width,
                height,
                created_at,
            ),
        )
    except Exception:
        for p in (tmp_path, final_path):
            try:
                p.unlink()
            except FileNotFoundError:
                pass
        raise

    return {
        "id": asset_id,
        "owner": caller["id"],
        "purpose": purpose,
        "mime": mime,
        "size": len(sanitized),
        "duration_ms": duration_ms,
        "width": width,
        "height": height,
        "created_at": created_at,
    }


def cleanup_orphan_media(db: sqlite3.Connection, media_dir: str | Path) -> int:
    """Remove any physical file in ``media_dir`` not referenced by an active ``media_assets`` row."""
    base = _check_media_dir(media_dir)
    if not base.exists():
        return 0
    active_refs = {
        r["storage_ref"]
        for r in _all(db, "SELECT storage_ref FROM media_assets WHERE deleted_at IS NULL")
    }
    removed = 0
    for entry in base.iterdir():
        if not entry.is_file():
            continue
        if entry.name.endswith(".tmp") or entry.name not in active_refs:
            try:
                entry.unlink()
                removed += 1
            except FileNotFoundError:
                pass
    return removed


# ---------------------------------------------------------------------------
# Internal authorization helpers shared across features and media reads
# ---------------------------------------------------------------------------


def _active_media_grant(
    db: sqlite3.Connection,
    *,
    resource_type: str,
    resource_id: str,
    owner: int,
    target: int,
    purposes: tuple[str, ...],
    now: float,
) -> dict[str, Any] | None:
    placeholders = ",".join("?" for _ in purposes)
    return _one(
        db,
        f"""SELECT * FROM media_grants
            WHERE resource_type=? AND resource_id=? AND owner=? AND target=?
              AND purpose IN ({placeholders})
              AND revoked_at IS NULL AND (expires IS NULL OR expires > ?)
            ORDER BY id DESC LIMIT 1""",
        (resource_type, resource_id, owner, target, *purposes, now),
    )


def _creation_version_chain(
    db: sqlite3.Connection, version_row: dict[str, Any]
) -> list[dict[str, Any]]:
    chain: list[dict[str, Any]] = []
    seen: set[str] = set()
    curr: dict[str, Any] | None = version_row
    while curr is not None:
        vid = curr["id"]
        if vid in seen:
            raise ConflictError("cyclic creation version chain")
        seen.add(vid)
        chain.append(curr)
        pid = curr["parent_version_id"]
        if not pid:
            break
        curr = _one(db, "SELECT * FROM creation_versions WHERE id=?", (pid,))
        if curr is None:
            return []
    chain.reverse()
    return chain


def _can_view_creation_version(
    db: sqlite3.Connection,
    viewer: dict[str, Any],
    version_row: dict[str, Any],
    now: float,
) -> tuple[bool, bool, list[dict[str, Any]]]:
    """Return ``(allowed, grant_allow_attribution, ancestor_chain)``."""
    creation = _one(db, "SELECT * FROM creations WHERE id=?", (version_row["creation_id"],))
    if not creation or creation["family"] != viewer["family"] or creation["deleted_at"] is not None:
        return False, False, []

    chain = _creation_version_chain(db, version_row)
    if not chain:
        return False, False, []

    owner_id = creation["owner"]
    for v in chain:
        if v["creation_id"] != creation["id"]:
            return False, False, []
        if v["status"] != "active" or v["revoked_at"] is not None:
            return False, False, []
        # Any collaborator version depends on an active remix grant from the creation owner.
        if v["author"] != owner_id:
            remix_grant = _active_media_grant(
                db,
                resource_type="creation",
                resource_id=creation["id"],
                owner=owner_id,
                target=v["author"],
                purposes=("remix",),
                now=now,
            )
            if not remix_grant and v["parent_version_id"]:
                remix_grant = _active_media_grant(
                    db,
                    resource_type="creation_version",
                    resource_id=v["parent_version_id"],
                    owner=owner_id,
                    target=v["author"],
                    purposes=("remix",),
                    now=now,
                )
            if not remix_grant:
                return False, False, []

    if viewer["id"] == owner_id:
        return True, True, chain

    # Check direct view grant on either the specific version or the creation as a whole.
    v_grant = _active_media_grant(
        db,
        resource_type="creation_version",
        resource_id=version_row["id"],
        owner=owner_id,
        target=viewer["id"],
        purposes=("view",),
        now=now,
    )
    if v_grant:
        return True, bool(v_grant["allow_attribution"]), chain

    c_grant = _active_media_grant(
        db,
        resource_type="creation",
        resource_id=creation["id"],
        owner=owner_id,
        target=viewer["id"],
        purposes=("view",),
        now=now,
    )
    if c_grant:
        return True, bool(c_grant["allow_attribution"]), chain

    return False, False, []


def _can_view_sound_photo(
    db: sqlite3.Connection,
    viewer: dict[str, Any],
    sp: dict[str, Any],
    now: float,
) -> bool:
    if sp["family"] != viewer["family"] or sp["revoked_at"] is not None:
        return False
    if sp["owner"] == viewer["id"]:
        return True
    return (
        _active_media_grant(
            db,
            resource_type="sound_photo",
            resource_id=sp["id"],
            owner=sp["owner"],
            target=viewer["id"],
            purposes=("view",),
            now=now,
        )
        is not None
    )


def _is_composite_active_and_valid(
    db: sqlite3.Connection, comp: dict[str, Any]
) -> tuple[bool, dict[str, Any] | None, dict[str, Any] | None]:
    if comp["revoked_at"] is not None:
        return False, None, None
    left = _one(db, "SELECT * FROM challenge_photos WHERE id=?", (comp["left_photo_id"],))
    right = _one(db, "SELECT * FROM challenge_photos WHERE id=?", (comp["right_photo_id"],))
    if not left or not right:
        return False, None, None
    if left["revoked_at"] is not None or right["revoked_at"] is not None:
        return False, None, None
    if not left["allow_composite"] or not right["allow_composite"]:
        return False, None, None
    return True, left, right


def _is_composite_visible_to(
    db: sqlite3.Connection, viewer: dict[str, Any], comp: dict[str, Any]
) -> tuple[bool, dict[str, Any] | None, dict[str, Any] | None]:
    if comp["family"] != viewer["family"]:
        return False, None, None
    ok, left, right = _is_composite_active_and_valid(db, comp)
    if not ok:
        return False, None, None
    if not (comp["left_consent"] and comp["right_consent"]):
        return False, None, None
    if viewer["id"] in (comp["left_owner"], comp["right_owner"]):
        return True, left, right
    if (
        comp["scope"] == "family"
        and comp["family_left_consent"]
        and comp["family_right_consent"]
    ):
        return True, left, right
    return False, None, None


def _can_view_challenge_photo(
    db: sqlite3.Connection,
    viewer: dict[str, Any],
    photo: dict[str, Any],
    now: float,
) -> bool:
    challenge = _one(db, "SELECT * FROM challenges WHERE id=?", (photo["challenge_id"],))
    if not challenge or challenge["family"] != viewer["family"]:
        return False
    if photo["revoked_at"] is not None:
        return False
    if photo["owner"] == viewer["id"]:
        return True

    if photo["allow_reference"]:
        ref_grant = _active_media_grant(
            db,
            resource_type="challenge_photo",
            resource_id=photo["id"],
            owner=photo["owner"],
            target=viewer["id"],
            purposes=("reference", "view"),
            now=now,
        )
        if ref_grant:
            return True

    # Visible through an active, mutually consented composite involving this photo.
    if photo["allow_composite"]:
        comps = _all(
            db,
            """SELECT * FROM composites
               WHERE family=? AND revoked_at IS NULL
                 AND (left_photo_id=? OR right_photo_id=?)""",
            (viewer["family"], photo["id"], photo["id"]),
        )
        for comp in comps:
            visible, _, _ = _is_composite_visible_to(db, viewer, comp)
            if visible:
                return True
    return False


def _is_learned_skill_active(
    db: sqlite3.Connection, viewer: dict[str, Any], grant_version_ref: str, now: float
) -> bool:
    try:
        version_id = int(grant_version_ref)
    except (TypeError, ValueError):
        return False
    row = _one(
        db,
        """SELECT g.version FROM grants g
           JOIN members s ON s.id = g.owner
           WHERE g.version=? AND s.family=? AND g.target=? AND g.active=1
             AND (g.expires IS NULL OR g.expires > ?)
             AND (g.purpose IN ('game','hint') OR g.purpose LIKE 'skill:%')""",
        (version_id, viewer["family"], viewer["id"], now),
    )
    return row is not None


def _prune_unauthorized_room_items(
    db: sqlite3.Connection, family: str, now: float, *, owner_id: int | None = None
) -> int:
    if owner_id is not None:
        rows = _all(
            db,
            "SELECT * FROM room_items WHERE family=? AND owner=?",
            (family, owner_id),
        )
    else:
        rows = _all(db, "SELECT * FROM room_items WHERE family=?", (family,))

    removed = 0
    member_cache: dict[int, dict[str, Any]] = {}
    for item in rows:
        oid = item["owner"]
        if oid not in member_cache:
            m = _one(db, "SELECT id, family, name, role FROM members WHERE id=? AND family=?", (oid, family))
            if not m:
                db.execute("DELETE FROM room_items WHERE id=?", (item["id"],))
                removed += 1
                continue
            member_cache[oid] = m
        viewer = member_cache[oid]
        itype = item["item_type"]
        ref_id = item["ref_id"]

        valid = True
        if itype == "creation_version":
            v = _one(db, "SELECT * FROM creation_versions WHERE id=?", (ref_id,))
            valid = bool(v and _can_view_creation_version(db, viewer, v, now)[0])
        elif itype == "sound_photo":
            sp = _one(db, "SELECT * FROM sound_photos WHERE id=?", (ref_id,))
            valid = bool(sp and _can_view_sound_photo(db, viewer, sp, now))
        elif itype == "learned_skill":
            valid = _is_learned_skill_active(db, viewer, ref_id, now)
        elif itype == "composite":
            comp = _one(db, "SELECT * FROM composites WHERE id=?", (ref_id,))
            valid = bool(comp and _is_composite_visible_to(db, viewer, comp)[0])

        if not valid:
            db.execute("DELETE FROM room_items WHERE id=?", (item["id"],))
            removed += 1
    return removed


def authorize_media_read(
    db: sqlite3.Connection,
    media_dir: str | Path,
    member: Mapping[str, Any],
    asset_id: str,
    *,
    now: float | None = None,
) -> dict[str, Any]:
    """Authorize reading a binary media asset with strict family, grant, and pocket-lock checks.

    Callers should stream ``data`` or ``path`` directly as a binary HTTP response and NEVER
    serialize ``path`` into JSON responses.
    """
    base = _check_media_dir(media_dir)
    caller = _resolve_member(db, member)
    current = _ts(now)
    if not isinstance(asset_id, str) or not asset_id.strip():
        raise ValidationError("asset_id is required")

    asset = _one(db, "SELECT * FROM media_assets WHERE id=?", (asset_id,))
    if not asset:
        raise NotFoundError("media asset not found")
    if asset["family"] != caller["family"]:
        raise PermissionDeniedError("cross-family media access denied")
    if asset["deleted_at"] is not None:
        raise PermissionDeniedError("media asset has been revoked or deleted")

    purpose = asset["purpose"]
    uid = caller["id"]

    if purpose == "pocket_audio":
        pocket = _one(
            db,
            "SELECT * FROM pockets WHERE asset_id=? AND family=?",
            (asset_id, caller["family"]),
        )
        if not pocket:
            if asset["owner"] != uid:
                raise PermissionDeniedError("pocket audio access denied")
        else:
            if pocket["revoked_at"] is not None or pocket["status"] == "revoked":
                raise PermissionDeniedError("pocket has been revoked")
            if uid == pocket["recipient"]:
                if pocket["status"] in ("hidden", "declined"):
                    raise PermissionDeniedError("pocket is hidden or declined")
                if pocket["status"] == "sealed":
                    raise LockedError("pocket is still sealed")
                if pocket["open_mode"] == "time" and current < float(pocket["unlock_at"]):
                    raise LockedError("pocket is not unlocked yet")
            elif uid == pocket["sender"]:
                pass
            else:
                raise PermissionDeniedError("only pocket sender or unlocked recipient may read audio")

    elif purpose == "sound_photo":
        sp = _one(
            db,
            "SELECT * FROM sound_photos WHERE asset_id=? AND family=?",
            (asset_id, caller["family"]),
        )
        if not sp:
            if asset["owner"] != uid:
                raise PermissionDeniedError("sound photo audio access denied")
        elif not _can_view_sound_photo(db, caller, sp, current):
            raise PermissionDeniedError("sound photo access denied")

    elif purpose == "creation_image":
        ver = _one(db, "SELECT * FROM creation_versions WHERE asset_id=?", (asset_id,))
        if not ver:
            if asset["owner"] != uid:
                raise PermissionDeniedError("creation image access denied")
        else:
            allowed, _, _ = _can_view_creation_version(db, caller, ver, current)
            if not allowed:
                raise PermissionDeniedError("creation image access denied")

    elif purpose == "challenge_photo":
        photo = _one(db, "SELECT * FROM challenge_photos WHERE asset_id=?", (asset_id,))
        if not photo:
            if asset["owner"] != uid:
                raise PermissionDeniedError("challenge photo access denied")
        elif not _can_view_challenge_photo(db, caller, photo, current):
            raise PermissionDeniedError("challenge photo access denied")

    elif purpose == "composite_photo":
        comp = _one(
            db,
            "SELECT * FROM composites WHERE asset_id=? AND family=?",
            (asset_id, caller["family"]),
        )
        if not comp:
            raise PermissionDeniedError("composite photo access denied")
        visible, _, _ = _is_composite_visible_to(db, caller, comp)
        if not visible:
            raise PermissionDeniedError("composite photo requires mutual consent")

    else:
        raise PermissionDeniedError("unsupported media purpose")

    file_path = (base / asset["storage_ref"]).resolve()
    if file_path.parent != base or not file_path.is_file():
        raise NotFoundError("stored media file missing")
    return {
        "asset_id": asset["id"],
        "purpose": asset["purpose"],
        "mime": asset["mime"],
        "size": asset["size"],
        "duration_ms": asset["duration_ms"],
        "width": asset["width"],
        "height": asset["height"],
        "path": file_path,
        "data": file_path.read_bytes(),
    }


# ---------------------------------------------------------------------------
# 3. B2: Hat Co-Creation (creations & creation_versions)
# ---------------------------------------------------------------------------


def _serialize_creation_version(
    db: sqlite3.Connection,
    viewer: dict[str, Any],
    creation: dict[str, Any],
    version: dict[str, Any],
    chain: list[dict[str, Any]],
    grant_allow_attribution: bool,
    names: dict[int, str],
) -> dict[str, Any]:
    layers: list[dict[str, Any]] = []
    merged_strokes: list[dict[str, Any]] = []
    visible_authors: list[str] = []

    for v in chain:
        v_strokes = json.loads(v["strokes_json"]) if v["strokes_json"] else []
        merged_strokes.extend(v_strokes)
        is_self_author = v["author"] == viewer["id"]
        show_name = bool(v["show_attribution"]) and (
            viewer["id"] == creation["owner"] or is_self_author or grant_allow_attribution
        )
        author_name = names.get(v["author"]) if show_name else None
        layer: dict[str, Any] = {
            "version_id": v["id"],
            "name": v["name"],
            "role": "original" if v["parent_version_id"] is None else "collaborator",
            "strokes": v_strokes,
            "attribution_allowed": show_name,
        }
        if show_name and author_name:
            layer["author_id"] = v["author"]
            layer["author_name"] = author_name
            if author_name not in visible_authors:
                visible_authors.append(author_name)
        layers.append(layer)

    return {
        "creation_id": creation["id"],
        "version_id": version["id"],
        "parent_version_id": version["parent_version_id"],
        "kind": creation["kind"],
        "name": version["name"],
        "is_owner": creation["owner"] == viewer["id"],
        "is_author": version["author"] == viewer["id"],
        "is_original": version["parent_version_id"] is None,
        "is_co_created": len(chain) > 1,
        "asset_id": version["asset_id"],
        "layers": layers,
        "merged_strokes": merged_strokes,
        "visible_authors": visible_authors,
        "created_at": version["created_at"],
    }


def create_hat_creation(
    db: sqlite3.Connection,
    media_dir: str | Path,
    member: Mapping[str, Any],
    name: str,
    strokes: str | list[dict[str, Any]],
    *,
    preview_image_bytes: bytes | None = None,
    claimed_mime: str | None = None,
    show_attribution: bool = True,
    now: float | None = None,
) -> dict[str, Any]:
    """Upload a member's chosen local hat drawing as an immutable v1 original."""
    caller = _resolve_member(db, member)
    clean_name = _clean_text(name, field="name", max_len=60, required=True)
    clean_strokes = sanitize_strokes(strokes)
    created_at = _ts(now)

    asset_id: str | None = None
    if preview_image_bytes is not None:
        asset = store_media_asset(
            db,
            media_dir,
            caller,
            "creation_image",
            preview_image_bytes,
            claimed_mime=claimed_mime,
            now=created_at,
        )
        asset_id = asset["id"]

    creation_id = _new_id()
    version_id = _new_id()
    strokes_json = json.dumps(clean_strokes, separators=(",", ":"))
    try:
        db.execute(
            """INSERT INTO creations(id, family, owner, kind, name, created_at, deleted_at)
               VALUES(?,?,?,?,?,?,NULL)""",
            (creation_id, caller["family"], caller["id"], "hat", clean_name, created_at),
        )
        db.execute(
            """INSERT INTO creation_versions(
                id, creation_id, parent_version_id, author, name, strokes_json,
                asset_id, show_attribution, status, created_at, revoked_at
            ) VALUES(?,?,NULL,?,?,?,?,?,'active',?,NULL)""",
            (
                version_id,
                creation_id,
                caller["id"],
                clean_name,
                strokes_json,
                asset_id,
                1 if show_attribution else 0,
                created_at,
            ),
        )
    except Exception:
        _delete_asset_record(db, media_dir, asset_id, created_at)
        raise

    creation = _one(db, "SELECT * FROM creations WHERE id=?", (creation_id,))
    version = _one(db, "SELECT * FROM creation_versions WHERE id=?", (version_id,))
    assert creation is not None and version is not None
    return _serialize_creation_version(
        db, caller, creation, version, [version], True, _member_names(db, caller["family"])
    )


def share_creation(
    db: sqlite3.Connection,
    member: Mapping[str, Any],
    creation_id: str,
    target_id: int,
    *,
    allow_remix: bool = False,
    allow_attribution: bool = True,
    version_id: str | None = None,
    expires: float | None = None,
    now: float | None = None,
) -> dict[str, Any]:
    """Grant a specific family member ``view`` and optional ``remix`` permission on a creation."""
    caller = _resolve_member(db, member)
    target = _resolve_family_target(db, caller, target_id)
    current = _ts(now)
    if expires is not None:
        exp_val = _check_finite_number(expires, field="expires")
        if exp_val <= current:
            raise ValidationError("expires must be in the future")
    else:
        exp_val = None

    creation = _one(db, "SELECT * FROM creations WHERE id=?", (creation_id,))
    if not creation:
        raise NotFoundError("creation not found")
    if creation["family"] != caller["family"] or creation["owner"] != caller["id"]:
        raise PermissionDeniedError("only creation owner can share")
    if creation["deleted_at"] is not None:
        raise PermissionDeniedError("creation has been deleted")

    resource_type = "creation"
    resource_id = creation_id
    asset_id: str | None = None
    if version_id is not None:
        ver = _one(
            db,
            "SELECT * FROM creation_versions WHERE id=? AND creation_id=?",
            (version_id, creation_id),
        )
        if not ver or ver["status"] != "active" or ver["revoked_at"] is not None:
            raise NotFoundError("creation version not found or inactive")
        allowed, _, _ = _can_view_creation_version(db, caller, ver, current)
        if not allowed:
            raise PermissionDeniedError("version is no longer valid")
        resource_type = "creation_version"
        resource_id = version_id
        asset_id = ver["asset_id"]

    # Check whether any prior remix grant for this target already expired (or is being removed),
    # so expired/downgraded collaborator versions cannot silently resurrect under a new grant.
    prior_remix = _all(
        db,
        """SELECT expires FROM media_grants
           WHERE resource_type=? AND resource_id=? AND owner=? AND target=?
             AND purpose='remix' AND revoked_at IS NULL""",
        (resource_type, resource_id, caller["id"], target["id"]),
    )
    had_expired_remix = any(
        r["expires"] is not None and float(r["expires"]) <= current for r in prior_remix
    )
    if (had_expired_remix or not allow_remix) and prior_remix:
        stale_versions = {
            v["id"]
            for v in _all(
                db,
                """SELECT id FROM creation_versions
                   WHERE creation_id=? AND author=? AND status='active' AND revoked_at IS NULL""",
                (creation_id, target["id"]),
            )
        }
        if stale_versions:
            _revoke_version_records(db, creation_id, stale_versions, current)
            _prune_unauthorized_room_items(db, caller["family"], current)

    # Replace any existing grants for the same resource & target cleanly.
    db.execute(
        """UPDATE media_grants SET revoked_at=?
           WHERE resource_type=? AND resource_id=? AND owner=? AND target=?
             AND purpose IN ('view', 'remix') AND revoked_at IS NULL""",
        (current, resource_type, resource_id, caller["id"], target["id"]),
    )

    purposes = ["view", "remix"] if allow_remix else ["view"]
    grant_ids: list[int] = []
    for purpose in purposes:
        cur = db.execute(
            """INSERT INTO media_grants(
                asset_id, resource_type, resource_id, owner, target,
                purpose, allow_attribution, expires, revoked_at
            ) VALUES(?,?,?,?,?,?,?,?,NULL)""",
            (
                asset_id,
                resource_type,
                resource_id,
                caller["id"],
                target["id"],
                purpose,
                1 if allow_attribution else 0,
                exp_val,
            ),
        )
        assert cur.lastrowid is not None
        grant_ids.append(int(cur.lastrowid))

    return {
        "creation_id": creation_id,
        "version_id": version_id,
        "target_id": target["id"],
        "purposes": purposes,
        "allow_attribution": bool(allow_attribution),
        "expires": exp_val,
        "grant_ids": grant_ids,
    }


def collaborate_creation(
    db: sqlite3.Connection,
    media_dir: str | Path,
    member: Mapping[str, Any],
    creation_id: str,
    parent_version_id: str,
    *,
    strokes: str | list[dict[str, Any]] | None = None,
    name: str = "",
    preview_image_bytes: bytes | None = None,
    claimed_mime: str | None = None,
    show_attribution: bool = True,
    decline: bool = False,
    now: float | None = None,
) -> dict[str, Any]:
    """Create a child layer version on a shared hat (never modifying original) or decline the invite."""
    caller = _resolve_member(db, member)
    current = _ts(now)

    creation = _one(db, "SELECT * FROM creations WHERE id=?", (creation_id,))
    if not creation:
        raise NotFoundError("creation not found")
    if creation["family"] != caller["family"] or creation["deleted_at"] is not None:
        raise PermissionDeniedError("creation access denied")

    parent = _one(
        db,
        "SELECT * FROM creation_versions WHERE id=? AND creation_id=?",
        (parent_version_id, creation_id),
    )
    if not parent:
        raise NotFoundError("parent version not found")
    if parent["status"] != "active" or parent["revoked_at"] is not None:
        raise ConflictError("parent version is no longer active")

    if caller["id"] != creation["owner"]:
        remix_grant = _active_media_grant(
            db,
            resource_type="creation",
            resource_id=creation_id,
            owner=creation["owner"],
            target=caller["id"],
            purposes=("remix",),
            now=current,
        )
        if not remix_grant:
            remix_grant = _active_media_grant(
                db,
                resource_type="creation_version",
                resource_id=parent_version_id,
                owner=creation["owner"],
                target=caller["id"],
                purposes=("remix",),
                now=current,
            )
        if not remix_grant:
            raise PermissionDeniedError("remix permission is required to collaborate")
        parent_ok, _, _ = _can_view_creation_version(db, caller, parent, current)
        if not parent_ok:
            raise PermissionDeniedError("parent version is not accessible")

    if decline:
        version_id = _new_id()
        db.execute(
            """INSERT INTO creation_versions(
                id, creation_id, parent_version_id, author, name, strokes_json,
                asset_id, show_attribution, status, created_at, revoked_at
            ) VALUES(?,?,?,?,?,NULL,NULL,0,'declined',?,NULL)""",
            (
                version_id,
                creation_id,
                parent_version_id,
                caller["id"],
                parent["name"],
                current,
            ),
        )
        db.execute(
            """UPDATE media_grants SET revoked_at=?
               WHERE owner=? AND target=? AND purpose='remix' AND revoked_at IS NULL
                 AND ((resource_type='creation' AND resource_id=?)
                      OR (resource_type='creation_version' AND resource_id=?))""",
            (current, creation["owner"], caller["id"], creation_id, parent_version_id),
        )
        return {
            "creation_id": creation_id,
            "version_id": version_id,
            "parent_version_id": parent_version_id,
            "status": "declined",
        }

    if strokes is None:
        raise ValidationError("strokes are required when collaborating")
    clean_strokes = sanitize_strokes(strokes)
    ver_name = _clean_text(name, field="name", max_len=60) if name else parent["name"]

    asset_id: str | None = None
    if preview_image_bytes is not None:
        asset = store_media_asset(
            db,
            media_dir,
            caller,
            "creation_image",
            preview_image_bytes,
            claimed_mime=claimed_mime,
            now=current,
        )
        asset_id = asset["id"]

    version_id = _new_id()
    strokes_json = json.dumps(clean_strokes, separators=(",", ":"))
    try:
        db.execute(
            """INSERT INTO creation_versions(
                id, creation_id, parent_version_id, author, name, strokes_json,
                asset_id, show_attribution, status, created_at, revoked_at
            ) VALUES(?,?,?,?,?,?,?,?,'active',?,NULL)""",
            (
                version_id,
                creation_id,
                parent_version_id,
                caller["id"],
                ver_name,
                strokes_json,
                asset_id,
                1 if show_attribution else 0,
                current,
            ),
        )
    except Exception:
        _delete_asset_record(db, media_dir, asset_id, current)
        raise

    version = _one(db, "SELECT * FROM creation_versions WHERE id=?", (version_id,))
    assert version is not None
    allowed, allow_attr, chain = _can_view_creation_version(db, caller, version, current)
    if not allowed:
        raise PermissionDeniedError("collaborative version could not be authorized")
    return _serialize_creation_version(
        db,
        caller,
        creation,
        version,
        chain,
        allow_attr,
        _member_names(db, caller["family"]),
    )


def _revoke_version_records(
    db: sqlite3.Connection,
    creation_id: str,
    seed_version_ids: set[str],
    now: float,
) -> tuple[set[str], list[str]]:
    if not seed_version_ids:
        return set(), []
    all_versions = _all(
        db,
        "SELECT id, parent_version_id, asset_id FROM creation_versions WHERE creation_id=?",
        (creation_id,),
    )
    revoked_ids = set(seed_version_ids)
    changed = True
    while changed:
        changed = False
        for v in all_versions:
            if v["id"] not in revoked_ids and v["parent_version_id"] in revoked_ids:
                revoked_ids.add(v["id"])
                changed = True

    asset_ids: list[str] = []
    asset_by_id = {v["id"]: v["asset_id"] for v in all_versions}
    for vid in revoked_ids:
        db.execute(
            """UPDATE creation_versions
               SET status='revoked', revoked_at=COALESCE(revoked_at, ?)
               WHERE id=?""",
            (now, vid),
        )
        db.execute(
            """UPDATE media_grants SET revoked_at=?
               WHERE resource_type='creation_version' AND resource_id=? AND revoked_at IS NULL""",
            (now, vid),
        )
        aid = asset_by_id.get(vid)
        if aid:
            db.execute(
                "UPDATE media_assets SET deleted_at=COALESCE(deleted_at, ?) WHERE id=?",
                (now, aid),
            )
            asset_ids.append(aid)
    return revoked_ids, asset_ids


def _cascade_revoke_version_subtree(
    db: sqlite3.Connection,
    media_dir: str | Path,
    creation_id: str,
    seed_version_ids: set[str],
    now: float,
) -> set[str]:
    revoked_ids, asset_ids = _revoke_version_records(db, creation_id, seed_version_ids, now)
    for aid in asset_ids:
        _delete_asset_record(db, media_dir, aid, now)
    return revoked_ids


def revoke_creation_grant(
    db: sqlite3.Connection,
    media_dir: str | Path,
    member: Mapping[str, Any],
    creation_id: str,
    *,
    target_id: int | None = None,
    purpose: str | None = None,
    now: float | None = None,
) -> dict[str, Any]:
    """Revoke share/remix grants on a creation, cascading to dependent versions and room items."""
    caller = _resolve_member(db, member)
    current = _ts(now)
    if purpose is not None and purpose not in ("view", "remix"):
        raise ValidationError("purpose must be 'view', 'remix', or None")

    creation = _one(db, "SELECT * FROM creations WHERE id=?", (creation_id,))
    if not creation:
        raise NotFoundError("creation not found")
    if creation["family"] != caller["family"] or creation["owner"] != caller["id"]:
        raise PermissionDeniedError("only creation owner can revoke grants")

    versions = _all(
        db,
        "SELECT id, author FROM creation_versions WHERE creation_id=?",
        (creation_id,),
    )
    version_ids = [v["id"] for v in versions]

    target_filter_ids: list[int] | None = None
    if target_id is not None:
        t = _resolve_family_target(db, caller, target_id)
        target_filter_ids = [t["id"]]

    # Revoking view also revokes remix (cannot remix an unviewable creation).
    purposes = ("remix",) if purpose == "remix" else ("view", "remix")
    p_holders = ",".join("?" for _ in purposes)

    if target_filter_ids is not None:
        tid = target_filter_ids[0]
        db.execute(
            f"""UPDATE media_grants SET revoked_at=?
                WHERE owner=? AND target=? AND revoked_at IS NULL
                  AND purpose IN ({p_holders})
                  AND resource_type='creation' AND resource_id=?""",
            (current, caller["id"], tid, *purposes, creation_id),
        )
        for vid in version_ids:
            db.execute(
                f"""UPDATE media_grants SET revoked_at=?
                    WHERE owner=? AND target=? AND revoked_at IS NULL
                      AND purpose IN ({p_holders})
                      AND resource_type='creation_version' AND resource_id=?""",
                (current, caller["id"], tid, *purposes, vid),
            )
    else:
        db.execute(
            f"""UPDATE media_grants SET revoked_at=?
                WHERE owner=? AND revoked_at IS NULL
                  AND purpose IN ({p_holders})
                  AND resource_type='creation' AND resource_id=?""",
            (current, caller["id"], *purposes, creation_id),
        )
        for vid in version_ids:
            db.execute(
                f"""UPDATE media_grants SET revoked_at=?
                    WHERE owner=? AND revoked_at IS NULL
                      AND purpose IN ({p_holders})
                      AND resource_type='creation_version' AND resource_id=?""",
                (current, caller["id"], *purposes, vid),
            )

    # Cascade to collaborator versions whose upstream remix grant was revoked.
    seed_revoked: set[str] = set()
    if "remix" in purposes:
        for v in versions:
            if v["author"] == caller["id"]:
                continue
            if target_filter_ids is None or v["author"] in target_filter_ids:
                seed_revoked.add(v["id"])

    revoked_versions = _cascade_revoke_version_subtree(
        db, media_dir, creation_id, seed_revoked, current
    )
    pruned_items = _prune_unauthorized_room_items(db, caller["family"], current)
    return {
        "creation_id": creation_id,
        "target_id": target_id,
        "revoked_versions": sorted(revoked_versions),
        "pruned_room_items": pruned_items,
    }


def delete_creation_version(
    db: sqlite3.Connection,
    media_dir: str | Path,
    member: Mapping[str, Any],
    version_id: str,
    *,
    now: float | None = None,
) -> dict[str, Any]:
    """Delete/revoke a creation version (author of collaborator layer, or owner of creation)."""
    caller = _resolve_member(db, member)
    current = _ts(now)
    ver = _one(db, "SELECT * FROM creation_versions WHERE id=?", (version_id,))
    if not ver:
        raise NotFoundError("creation version not found")
    creation = _one(db, "SELECT * FROM creations WHERE id=?", (ver["creation_id"],))
    if not creation or creation["family"] != caller["family"]:
        raise PermissionDeniedError("cross-family creation access denied")

    if caller["id"] not in (ver["author"], creation["owner"]):
        raise PermissionDeniedError("only version author or creation owner can delete version")

    revoked_versions = _cascade_revoke_version_subtree(
        db, media_dir, creation["id"], {version_id}, current
    )
    if ver["parent_version_id"] is None and caller["id"] == creation["owner"]:
        db.execute("UPDATE creations SET deleted_at=? WHERE id=?", (current, creation["id"]))
        db.execute(
            """UPDATE media_grants SET revoked_at=?
               WHERE resource_type='creation' AND resource_id=? AND revoked_at IS NULL""",
            (current, creation["id"]),
        )

    pruned_items = _prune_unauthorized_room_items(db, caller["family"], current)
    return {
        "creation_id": creation["id"],
        "revoked_versions": sorted(revoked_versions),
        "pruned_room_items": pruned_items,
    }


def list_visible_creations(
    db: sqlite3.Connection,
    member: Mapping[str, Any],
    *,
    now: float | None = None,
) -> list[dict[str, Any]]:
    """List all creation versions that ``member`` is currently authorized to view."""
    caller = _resolve_member(db, member)
    current = _ts(now)
    names = _member_names(db, caller["family"])
    rows = _all(
        db,
        """SELECT v.*, c.family AS c_family
           FROM creation_versions v
           JOIN creations c ON c.id = v.creation_id
           WHERE c.family=? AND c.deleted_at IS NULL
             AND v.status='active' AND v.revoked_at IS NULL
           ORDER BY v.created_at ASC, v.id ASC""",
        (caller["family"],),
    )
    results: list[dict[str, Any]] = []
    creation_cache: dict[str, dict[str, Any]] = {}
    for row in rows:
        cid = row["creation_id"]
        if cid not in creation_cache:
            c = _one(db, "SELECT * FROM creations WHERE id=?", (cid,))
            if not c:
                continue
            creation_cache[cid] = c
        allowed, allow_attr, chain = _can_view_creation_version(db, caller, row, current)
        if not allowed:
            continue
        results.append(
            _serialize_creation_version(
                db, caller, creation_cache[cid], row, chain, allow_attr, names
            )
        )
    return results


def get_hat_provenance_for_model(
    db: sqlite3.Connection,
    member: Mapping[str, Any],
    *,
    version_id: str | None = None,
    now: float | None = None,
) -> dict[str, Any] | None:
    """Return structured, attribution-filtered hat provenance that the model is allowed to cite."""
    caller = _resolve_member(db, member)
    current = _ts(now)

    if version_id is None:
        _prune_unauthorized_room_items(db, caller["family"], current, owner_id=caller["id"])
        equipped = _one(
            db,
            """SELECT ref_id FROM room_items
               WHERE family=? AND owner=? AND slot='hat' AND item_type='creation_version'
               ORDER BY id DESC LIMIT 1""",
            (caller["family"], caller["id"]),
        )
        if not equipped:
            return None
        version_id = equipped["ref_id"]

    ver = _one(db, "SELECT * FROM creation_versions WHERE id=?", (version_id,))
    if not ver:
        raise NotFoundError("creation version not found")
    creation = _one(db, "SELECT * FROM creations WHERE id=?", (ver["creation_id"],))
    if not creation or creation["family"] != caller["family"]:
        raise PermissionDeniedError("cross-family provenance access denied")

    allowed, allow_attr, chain = _can_view_creation_version(db, caller, ver, current)
    if not allowed:
        raise PermissionDeniedError("member is not authorized to view this hat")

    names = _member_names(db, caller["family"])
    layers: list[dict[str, Any]] = []
    visible_authors: list[str] = []
    for v in chain:
        is_self = v["author"] == caller["id"]
        can_name = bool(v["show_attribution"]) and (
            caller["id"] == creation["owner"] or is_self or allow_attr
        )
        entry: dict[str, Any] = {
            "version_id": v["id"],
            "layer_name": v["name"],
            "role": "original" if v["parent_version_id"] is None else "collaborator",
            "attribution_allowed": can_name,
        }
        if can_name:
            author_name = names.get(v["author"])
            if author_name:
                entry["author_name"] = author_name
                if author_name not in visible_authors:
                    visible_authors.append(author_name)
        layers.append(entry)

    return {
        "creation_id": creation["id"],
        "version_id": ver["id"],
        "hat_name": ver["name"],
        "is_co_created": len(chain) > 1,
        "layers": layers,
        "visible_authors": visible_authors,
    }


# ---------------------------------------------------------------------------
# 4. B3: Room Items, Feeding, Sound Photos & Real Usage Feedback
# ---------------------------------------------------------------------------


def feed_bun(
    db: sqlite3.Connection,
    member: Mapping[str, Any],
    *,
    food_name: str = "小奶黄酥",
    note: str = "",
    now: float | None = None,
) -> dict[str, Any]:
    """Record a real visible feeding action with warmth counter and zero streak penalty or guilt."""
    caller = _resolve_member(db, member)
    clean_food = _clean_text(food_name, field="food_name", max_len=40, required=True)
    clean_note = _clean_text(note, field="note", max_len=120)
    current = _ts(now)

    existing = _one(
        db,
        """SELECT * FROM room_items
           WHERE family=? AND owner=? AND slot='feed' AND item_type='feed_action'
           ORDER BY id DESC LIMIT 1""",
        (caller["family"], caller["id"]),
    )
    count = 1
    if existing and existing["meta_json"]:
        try:
            meta = json.loads(existing["meta_json"])
            count = int(meta.get("feed_count", 0)) + 1
        except (ValueError, TypeError):
            count = 1

    new_meta = {
        "feed_count": count,
        "last_food": clean_food,
        "note": clean_note,
        "last_fed_at": current,
    }
    meta_json = json.dumps(new_meta, ensure_ascii=False, separators=(",", ":"))
    if existing:
        db.execute(
            """UPDATE room_items SET ref_id=?, title=?, meta_json=?, updated_at=?
               WHERE id=?""",
            (clean_food, clean_food, meta_json, current, existing["id"]),
        )
        item_id = existing["id"]
    else:
        cur = db.execute(
            """INSERT INTO room_items(family, owner, slot, item_type, ref_id, title, meta_json, updated_at)
               VALUES(?, ?, 'feed', 'feed_action', ?, ?, ?, ?)""",
            (caller["family"], caller["id"], clean_food, clean_food, meta_json, current),
        )
        assert cur.lastrowid is not None
        item_id = int(cur.lastrowid)

    return {
        "id": item_id,
        "fed": True,
        "food": clean_food,
        "note": clean_note,
        "feed_count": count,
        "warmth": count,
        "sick": False,
        "penalty": 0,
        "updated_at": current,
    }


def equip_room_item(
    db: sqlite3.Connection,
    member: Mapping[str, Any],
    slot: str,
    item_type: str,
    ref_id: str,
    *,
    title: str = "",
    meta: Mapping[str, Any] | None = None,
    now: float | None = None,
) -> dict[str, Any]:
    """Equip or place an authorized item into a member's room slot."""
    caller = _resolve_member(db, member)
    current = _ts(now)
    if slot not in ALLOWED_ROOM_SLOTS:
        raise ValidationError(f"unsupported room slot: {slot}")
    if item_type not in ("creation_version", "sound_photo", "learned_skill", "composite", "decor"):
        raise ValidationError(f"unsupported room item_type: {item_type}")
    clean_ref = _clean_text(ref_id, field="ref_id", max_len=120, required=True)
    resolved_title = _clean_text(title, field="title", max_len=80) if title else ""

    if item_type == "creation_version":
        ver = _one(db, "SELECT * FROM creation_versions WHERE id=?", (clean_ref,))
        if not ver:
            raise NotFoundError("creation version not found")
        allowed, _, _ = _can_view_creation_version(db, caller, ver, current)
        if not allowed:
            raise PermissionDeniedError("not authorized to equip this creation version")
        if not resolved_title:
            resolved_title = ver["name"]

    elif item_type == "sound_photo":
        sp = _one(db, "SELECT * FROM sound_photos WHERE id=?", (clean_ref,))
        if not sp:
            raise NotFoundError("sound photo not found")
        if not _can_view_sound_photo(db, caller, sp, current):
            raise PermissionDeniedError("not authorized to place this sound photo")
        if not resolved_title:
            resolved_title = sp["title"]

    elif item_type == "learned_skill":
        if not _is_learned_skill_active(db, caller, clean_ref, current):
            raise PermissionDeniedError("learned skill grant is inactive or unauthorized")
        if not resolved_title:
            row = _one(db, "SELECT value FROM grants WHERE version=?", (int(clean_ref),))
            resolved_title = row["value"] if row else "家庭本领"

    elif item_type == "composite":
        comp = _one(db, "SELECT * FROM composites WHERE id=?", (clean_ref,))
        if not comp:
            raise NotFoundError("composite not found")
        visible, _, _ = _is_composite_visible_to(db, caller, comp)
        if not visible:
            raise PermissionDeniedError("not authorized to display this composite")
        if not resolved_title:
            resolved_title = "跨时空合影"

    else:
        if not resolved_title:
            resolved_title = clean_ref

    meta_dict: dict[str, Any] = {}
    if meta is not None:
        if not isinstance(meta, Mapping):
            raise ValidationError("meta must be a mapping")
        for k, v in meta.items():
            if not isinstance(k, str) or len(k) > 40:
                raise ValidationError("invalid meta key")
            if isinstance(v, str):
                meta_dict[k] = _clean_text(v, field=f"meta.{k}", max_len=200)
            elif isinstance(v, (int, float, bool)) or v is None:
                meta_dict[k] = v
            else:
                raise ValidationError(f"unsupported meta value type for {k}")
    meta_json = json.dumps(meta_dict, ensure_ascii=False, separators=(",", ":"))

    if slot == "hat":
        db.execute(
            "DELETE FROM room_items WHERE family=? AND owner=? AND slot='hat'",
            (caller["family"], caller["id"]),
        )
        cur = db.execute(
            """INSERT INTO room_items(family, owner, slot, item_type, ref_id, title, meta_json, updated_at)
               VALUES(?,?,?,?,?,?,?,?)""",
            (
                caller["family"],
                caller["id"],
                slot,
                item_type,
                clean_ref,
                resolved_title,
                meta_json,
                current,
            ),
        )
        assert cur.lastrowid is not None
        item_id = int(cur.lastrowid)
    else:
        existing = _one(
            db,
            """SELECT id FROM room_items
               WHERE family=? AND owner=? AND slot=? AND item_type=? AND ref_id=?""",
            (caller["family"], caller["id"], slot, item_type, clean_ref),
        )
        if existing:
            db.execute(
                "UPDATE room_items SET title=?, meta_json=?, updated_at=? WHERE id=?",
                (resolved_title, meta_json, current, existing["id"]),
            )
            item_id = existing["id"]
        else:
            cur = db.execute(
                """INSERT INTO room_items(family, owner, slot, item_type, ref_id, title, meta_json, updated_at)
                   VALUES(?,?,?,?,?,?,?,?)""",
                (
                    caller["family"],
                    caller["id"],
                    slot,
                    item_type,
                    clean_ref,
                    resolved_title,
                    meta_json,
                    current,
                ),
            )
            assert cur.lastrowid is not None
            item_id = int(cur.lastrowid)

    return {
        "id": item_id,
        "slot": slot,
        "item_type": item_type,
        "ref_id": clean_ref,
        "title": resolved_title,
        "meta": meta_dict,
        "updated_at": current,
    }


def unequip_room_item(
    db: sqlite3.Connection,
    member: Mapping[str, Any],
    slot: str,
    *,
    item_id: int | None = None,
    ref_id: str | None = None,
) -> dict[str, Any]:
    """Remove an item from the caller's own room slot."""
    caller = _resolve_member(db, member)
    if slot not in ALLOWED_ROOM_SLOTS:
        raise ValidationError(f"unsupported room slot: {slot}")

    if item_id is not None:
        cur = db.execute(
            "DELETE FROM room_items WHERE id=? AND family=? AND owner=? AND slot=?",
            (item_id, caller["family"], caller["id"], slot),
        )
    elif ref_id is not None:
        cur = db.execute(
            "DELETE FROM room_items WHERE family=? AND owner=? AND slot=? AND ref_id=?",
            (caller["family"], caller["id"], slot, ref_id),
        )
    else:
        cur = db.execute(
            "DELETE FROM room_items WHERE family=? AND owner=? AND slot=?",
            (caller["family"], caller["id"], slot),
        )
    return {"slot": slot, "removed": cur.rowcount}


def list_room_items(
    db: sqlite3.Connection,
    member: Mapping[str, Any],
    *,
    now: float | None = None,
) -> dict[str, Any]:
    """Return authorized room items for ``member``, auto-dropping revoked or expired items."""
    caller = _resolve_member(db, member)
    current = _ts(now)
    pruned = _prune_unauthorized_room_items(db, caller["family"], current, owner_id=caller["id"])

    rows = _all(
        db,
        """SELECT id, slot, item_type, ref_id, title, meta_json, updated_at
           FROM room_items WHERE family=? AND owner=?
           ORDER BY id ASC""",
        (caller["family"], caller["id"]),
    )
    items: list[dict[str, Any]] = []
    equipped_hat: dict[str, Any] | None = None
    for row in rows:
        meta = json.loads(row["meta_json"]) if row["meta_json"] else {}
        item = {
            "id": row["id"],
            "slot": row["slot"],
            "item_type": row["item_type"],
            "ref_id": row["ref_id"],
            "title": row["title"],
            "meta": meta,
            "updated_at": row["updated_at"],
        }
        items.append(item)
        if row["slot"] == "hat":
            equipped_hat = item

    return {
        "items": items,
        "equipped_hat": equipped_hat,
        "pruned_count": pruned,
    }


def create_sound_photo(
    db: sqlite3.Connection,
    media_dir: str | Path,
    member: Mapping[str, Any],
    title: str,
    clue: str,
    answer: str,
    story: str,
    audio_bytes: bytes,
    *,
    claimed_mime: str | None = None,
    duration_ms: int | None = None,
    now: float | None = None,
) -> dict[str, Any]:
    """Create a real recorded audio sound photo (distinct from built-in text riddles)."""
    caller = _resolve_member(db, member)
    clean_title = _clean_text(title, field="title", max_len=60, required=True)
    clean_clue = _clean_text(clue, field="clue", max_len=160)
    clean_answer = _clean_text(answer, field="answer", max_len=60, required=True)
    clean_story = _clean_text(story, field="story", max_len=300)
    created_at = _ts(now)

    asset = store_media_asset(
        db,
        media_dir,
        caller,
        "sound_photo",
        audio_bytes,
        claimed_mime=claimed_mime,
        duration_ms=duration_ms,
        now=created_at,
    )
    sp_id = _new_id()
    try:
        db.execute(
            """INSERT INTO sound_photos(
                id, family, owner, title, clue, answer, story, asset_id, created_at, revoked_at
            ) VALUES(?,?,?,?,?,?,?,?,?,NULL)""",
            (
                sp_id,
                caller["family"],
                caller["id"],
                clean_title,
                clean_clue,
                clean_answer,
                clean_story,
                asset["id"],
                created_at,
            ),
        )
    except Exception:
        _delete_asset_record(db, media_dir, asset["id"], created_at)
        raise

    return {
        "id": sp_id,
        "kind": "audio_sound_photo",
        "owner": caller["id"],
        "title": clean_title,
        "clue": clean_clue,
        "answer": clean_answer,
        "story": clean_story,
        "asset_id": asset["id"],
        "mime": asset["mime"],
        "duration_ms": asset["duration_ms"],
        "created_at": created_at,
    }


def share_sound_photo(
    db: sqlite3.Connection,
    member: Mapping[str, Any],
    sound_photo_id: str,
    target_id: int,
    *,
    expires: float | None = None,
    now: float | None = None,
) -> dict[str, Any]:
    """Grant a specific family member permission to listen to and play a sound photo."""
    caller = _resolve_member(db, member)
    target = _resolve_family_target(db, caller, target_id)
    current = _ts(now)
    if expires is not None:
        exp_val = _check_finite_number(expires, field="expires")
        if exp_val <= current:
            raise ValidationError("expires must be in the future")
    else:
        exp_val = None

    sp = _one(db, "SELECT * FROM sound_photos WHERE id=?", (sound_photo_id,))
    if not sp:
        raise NotFoundError("sound photo not found")
    if sp["family"] != caller["family"] or sp["owner"] != caller["id"]:
        raise PermissionDeniedError("only sound photo owner can share")
    if sp["revoked_at"] is not None:
        raise PermissionDeniedError("sound photo has been revoked")

    db.execute(
        """UPDATE media_grants SET revoked_at=?
           WHERE resource_type='sound_photo' AND resource_id=?
             AND owner=? AND target=? AND revoked_at IS NULL""",
        (current, sound_photo_id, caller["id"], target["id"]),
    )
    cur = db.execute(
        """INSERT INTO media_grants(
            asset_id, resource_type, resource_id, owner, target,
            purpose, allow_attribution, expires, revoked_at
        ) VALUES(?,?,?,?,?,'view',1,?,NULL)""",
        (sp["asset_id"], "sound_photo", sound_photo_id, caller["id"], target["id"], exp_val),
    )
    assert cur.lastrowid is not None
    return {
        "sound_photo_id": sound_photo_id,
        "target_id": target["id"],
        "grant_id": int(cur.lastrowid),
        "expires": exp_val,
    }


def revoke_sound_photo(
    db: sqlite3.Connection,
    media_dir: str | Path,
    member: Mapping[str, Any],
    sound_photo_id: str,
    *,
    target_id: int | None = None,
    now: float | None = None,
) -> dict[str, Any]:
    """Revoke a sound photo grant (for one target) or revoke the sound photo completely."""
    caller = _resolve_member(db, member)
    current = _ts(now)
    sp = _one(db, "SELECT * FROM sound_photos WHERE id=?", (sound_photo_id,))
    if not sp:
        raise NotFoundError("sound photo not found")
    if sp["family"] != caller["family"] or sp["owner"] != caller["id"]:
        raise PermissionDeniedError("only sound photo owner can revoke")

    if target_id is not None:
        target = _resolve_family_target(db, caller, target_id)
        db.execute(
            """UPDATE media_grants SET revoked_at=?
               WHERE resource_type='sound_photo' AND resource_id=?
                 AND owner=? AND target=? AND revoked_at IS NULL""",
            (current, sound_photo_id, caller["id"], target["id"]),
        )
    else:
        db.execute(
            "UPDATE sound_photos SET revoked_at=COALESCE(revoked_at, ?) WHERE id=?",
            (current, sound_photo_id),
        )
        db.execute(
            """UPDATE media_grants SET revoked_at=?
               WHERE resource_type='sound_photo' AND resource_id=? AND revoked_at IS NULL""",
            (current, sound_photo_id),
        )
        _delete_asset_record(db, media_dir, sp["asset_id"], current)

    pruned = _prune_unauthorized_room_items(db, caller["family"], current)
    return {
        "sound_photo_id": sound_photo_id,
        "target_id": target_id,
        "revoked_all": target_id is None,
        "pruned_room_items": pruned,
    }


def list_sound_photos(
    db: sqlite3.Connection,
    member: Mapping[str, Any],
    *,
    now: float | None = None,
) -> list[dict[str, Any]]:
    """List sound photos visible to ``member`` (owned or actively granted)."""
    caller = _resolve_member(db, member)
    current = _ts(now)
    names = _member_names(db, caller["family"])
    rows = _all(
        db,
        """SELECT * FROM sound_photos
           WHERE family=? AND revoked_at IS NULL
           ORDER BY created_at DESC, id DESC""",
        (caller["family"],),
    )
    visible: list[dict[str, Any]] = []
    for sp in rows:
        if not _can_view_sound_photo(db, caller, sp, current):
            continue
        is_owner = sp["owner"] == caller["id"]
        entry: dict[str, Any] = {
            "id": sp["id"],
            "kind": "audio_sound_photo",
            "owner": sp["owner"],
            "owner_name": names.get(sp["owner"], ""),
            "is_owner": is_owner,
            "title": sp["title"],
            "clue": sp["clue"],
            "asset_id": sp["asset_id"],
            "created_at": sp["created_at"],
        }
        if is_owner:
            entry["answer"] = sp["answer"]
            entry["story"] = sp["story"]
        visible.append(entry)
    return visible


def play_sound_photo(
    db: sqlite3.Connection,
    media_dir: str | Path,
    member: Mapping[str, Any],
    sound_photo_id: str,
    *,
    guess: str | None = None,
    reveal: bool = False,
    now: float | None = None,
) -> dict[str, Any]:
    """Play an authorized audio sound photo and record a real non-leaking usage event for the teacher."""
    caller = _resolve_member(db, member)
    current = _ts(now)
    sp = _one(db, "SELECT * FROM sound_photos WHERE id=?", (sound_photo_id,))
    if not sp:
        raise NotFoundError("sound photo not found")
    if not _can_view_sound_photo(db, caller, sp, current):
        raise PermissionDeniedError("sound photo access denied")

    media = authorize_media_read(db, media_dir, caller, sp["asset_id"], now=current)

    matched: bool | None = None
    if guess is not None:
        clean_guess = _clean_text(guess, field="guess", max_len=60)
        matched = clean_guess.rstrip("吧吗呀啊呢。！？!?") == sp["answer"].strip()

    is_owner = sp["owner"] == caller["id"]
    usage_recorded = False
    if not is_owner:
        summary = f"你教我的声音照片《{sp['title']}》派上用场啦！"
        db.execute(
            """INSERT INTO skill_usage_events(
                family, actor, grant_owner, skill_ref, summary, created_at, acknowledged
            ) VALUES(?,?,?,?,?,?,0)""",
            (
                caller["family"],
                caller["id"],
                sp["owner"],
                f"sound_photo:{sp['id']}",
                summary,
                current,
            ),
        )
        usage_recorded = True

    show_answer = is_owner or bool(reveal) or (matched is True)
    return {
        "id": sp["id"],
        "kind": "audio_sound_photo",
        "title": sp["title"],
        "clue": sp["clue"],
        "asset_id": sp["asset_id"],
        "mime": media["mime"],
        "duration_ms": media["duration_ms"],
        "is_owner": is_owner,
        "matched": matched,
        "revealed": show_answer,
        "answer": sp["answer"] if show_answer else None,
        "story": sp["story"] if show_answer else None,
        "usage_recorded": usage_recorded,
    }


def record_skill_usage(
    db: sqlite3.Connection,
    member: Mapping[str, Any],
    grant_version: int,
    *,
    now: float | None = None,
) -> dict[str, Any]:
    """Record genuine usage of an active taught skill from the shared ``grants`` table."""
    caller = _resolve_member(db, member)
    current = _ts(now)
    if isinstance(grant_version, bool) or not isinstance(grant_version, int):
        raise ValidationError("grant_version must be an integer")

    grant_row = _one(
        db,
        """SELECT g.version, g.owner, g.purpose, g.value, s.family
           FROM grants g
           JOIN members s ON s.id = g.owner
           WHERE g.version=? AND s.family=? AND g.target=? AND g.active=1
             AND (g.expires IS NULL OR g.expires > ?)
             AND (g.purpose IN ('game','hint') OR g.purpose LIKE 'skill:%')""",
        (grant_version, caller["family"], caller["id"], current),
    )
    if not grant_row:
        raise PermissionDeniedError("taught skill grant is inactive or unauthorized")
    if grant_row["owner"] == caller["id"]:
        return {"recorded": False, "reason": "self_use"}

    label = grant_row["value"] or "小本领"
    summary = f"你教我的「{label}」派上用场啦！"
    cur = db.execute(
        """INSERT INTO skill_usage_events(
            family, actor, grant_owner, skill_ref, summary, created_at, acknowledged
        ) VALUES(?,?,?,?,?,?,0)""",
        (
            caller["family"],
            caller["id"],
            grant_row["owner"],
            f"grant:{grant_row['version']}",
            summary,
            current,
        ),
    )
    assert cur.lastrowid is not None
    return {
        "recorded": True,
        "event_id": int(cur.lastrowid),
        "skill_ref": f"grant:{grant_row['version']}",
    }


def list_usage_feedback(
    db: sqlite3.Connection,
    member: Mapping[str, Any],
    *,
    include_acknowledged: bool = False,
    now: float | None = None,
) -> list[dict[str, Any]]:
    """Return real-usage feedback for the teacher without disclosing who used it or any private chat."""
    caller = _resolve_member(db, member)
    _ = _ts(now)
    if include_acknowledged:
        rows = _all(
            db,
            """SELECT id, skill_ref, summary, created_at, acknowledged
               FROM skill_usage_events
               WHERE family=? AND grant_owner=?
               ORDER BY created_at DESC, id DESC""",
            (caller["family"], caller["id"]),
        )
    else:
        rows = _all(
            db,
            """SELECT id, skill_ref, summary, created_at, acknowledged
               FROM skill_usage_events
               WHERE family=? AND grant_owner=? AND acknowledged=0
               ORDER BY created_at DESC, id DESC""",
            (caller["family"], caller["id"]),
        )
    return [
        {
            "id": r["id"],
            "skill_ref": r["skill_ref"],
            "summary": r["summary"],
            "created_at": r["created_at"],
            "acknowledged": bool(r["acknowledged"]),
        }
        for r in rows
    ]


def acknowledge_usage_feedback(
    db: sqlite3.Connection,
    member: Mapping[str, Any],
    event_id: int,
) -> dict[str, Any]:
    """Mark a teacher's own usage feedback item as acknowledged."""
    caller = _resolve_member(db, member)
    row = _one(
        db,
        "SELECT id, family, grant_owner FROM skill_usage_events WHERE id=?",
        (event_id,),
    )
    if not row:
        raise NotFoundError("usage feedback event not found")
    if row["family"] != caller["family"] or row["grant_owner"] != caller["id"]:
        raise PermissionDeniedError("cannot acknowledge another member's feedback")
    db.execute("UPDATE skill_usage_events SET acknowledged=1 WHERE id=?", (event_id,))
    return {"id": event_id, "acknowledged": True}


# ---------------------------------------------------------------------------
# 5. C1: Time-Capsule Voice/Text Pockets (pockets)
# ---------------------------------------------------------------------------


def create_pocket(
    db: sqlite3.Connection,
    media_dir: str | Path,
    member: Mapping[str, Any],
    recipient_id: int,
    title: str,
    *,
    text_body: str = "",
    audio_bytes: bytes | None = None,
    claimed_mime: str | None = None,
    duration_ms: int | None = None,
    open_mode: str = "time",
    unlock_at: float | None = None,
    sender_tz: str = "Asia/Shanghai",
    situation_key: str | None = None,
    reply_to_id: str | None = None,
    now: float | None = None,
) -> dict[str, Any]:
    """Seal a time-locked or situation-triggered voice/text pocket for one family recipient."""
    caller = _resolve_member(db, member)
    recipient = _resolve_family_target(db, caller, recipient_id)
    current = _ts(now)

    clean_title = _clean_text(title, field="title", max_len=80, required=True)
    clean_body = _clean_text(text_body, field="text_body", max_len=1000)
    if not clean_body and audio_bytes is None:
        raise ValidationError("pocket requires text_body and/or audio_bytes")

    if open_mode not in ("time", "situation"):
        raise ValidationError("open_mode must be 'time' or 'situation'")

    tz_val = _validate_timezone(sender_tz)
    unlock_val: float | None = None
    sit_val: str | None = None
    if open_mode == "time":
        if unlock_at is None:
            raise ValidationError("unlock_at is required for time pockets")
        unlock_val = _check_finite_number(unlock_at, field="unlock_at")
    else:
        if not isinstance(situation_key, str) or situation_key not in ALLOWED_SITUATION_KEYS:
            raise ValidationError(
                f"situation_key must be one of {sorted(ALLOWED_SITUATION_KEYS)}"
            )
        sit_val = situation_key

    if reply_to_id is not None:
        orig = _one(db, "SELECT * FROM pockets WHERE id=?", (reply_to_id,))
        if not orig:
            raise NotFoundError("original pocket not found")
        if orig["family"] != caller["family"] or orig["recipient"] != caller["id"]:
            raise PermissionDeniedError("only recipient can reply to a pocket")
        if orig["revoked_at"] is not None or orig["status"] in ("revoked", "hidden", "declined"):
            raise PermissionDeniedError("cannot reply to an unavailable pocket")
        if orig["status"] == "sealed":
            raise LockedError("open the pocket before replying")
        if recipient["id"] != orig["sender"]:
            raise ValidationError("reply recipient must be the original pocket sender")

    asset_id: str | None = None
    if audio_bytes is not None:
        asset = store_media_asset(
            db,
            media_dir,
            caller,
            "pocket_audio",
            audio_bytes,
            claimed_mime=claimed_mime,
            duration_ms=duration_ms,
            now=current,
        )
        asset_id = asset["id"]

    pocket_id = _new_id()
    try:
        db.execute(
            """INSERT INTO pockets(
                id, family, sender, recipient, title, text_body, asset_id,
                open_mode, unlock_at, sender_tz, situation_key, status,
                reply_to_id, opened_at, played_at, created_at, revoked_at
            ) VALUES(?,?,?,?,?,?,?,?,?,?,?,'sealed',?,NULL,NULL,?,NULL)""",
            (
                pocket_id,
                caller["family"],
                caller["id"],
                recipient["id"],
                clean_title,
                clean_body,
                asset_id,
                open_mode,
                unlock_val,
                tz_val,
                sit_val,
                reply_to_id,
                current,
            ),
        )
    except Exception:
        _delete_asset_record(db, media_dir, asset_id, current)
        raise

    return {
        "id": pocket_id,
        "sender": caller["id"],
        "recipient": recipient["id"],
        "title": clean_title,
        "has_text": bool(clean_body),
        "has_audio": asset_id is not None,
        "open_mode": open_mode,
        "unlock_at": unlock_val,
        "sender_tz": tz_val,
        "situation_key": sit_val,
        "status": "sealed",
        "reply_to_id": reply_to_id,
        "created_at": current,
    }


def list_pockets(
    db: sqlite3.Connection,
    member: Mapping[str, Any],
    *,
    now: float | None = None,
) -> dict[str, list[dict[str, Any]]]:
    """List inbox and sent pockets without leaking sealed contents or situation help-seeking status."""
    caller = _resolve_member(db, member)
    current = _ts(now)
    names = _member_names(db, caller["family"])

    inbox_rows = _all(
        db,
        """SELECT * FROM pockets
           WHERE family=? AND recipient=? AND revoked_at IS NULL
             AND status NOT IN ('revoked', 'hidden', 'declined')
           ORDER BY created_at DESC, id DESC""",
        (caller["family"], caller["id"]),
    )
    inbox: list[dict[str, Any]] = []
    for p in inbox_rows:
        status = p["status"]
        if status == "sealed":
            can_open = (
                (current >= float(p["unlock_at"]))
                if p["open_mode"] == "time"
                else True
            )
            state = (
                "ready"
                if (p["open_mode"] == "time" and can_open)
                else ("locked" if p["open_mode"] == "time" else "situation_sealed")
            )
            entry: dict[str, Any] = {
                "id": p["id"],
                "sender": p["sender"],
                "sender_name": names.get(p["sender"], ""),
                "title": p["title"],
                "has_text": bool(p["text_body"]),
                "has_audio": p["asset_id"] is not None,
                "open_mode": p["open_mode"],
                "unlock_at": p["unlock_at"],
                "sender_tz": p["sender_tz"],
                "situation_key": p["situation_key"],
                "status": status,
                "state": state,
                "can_open": can_open,
                "reply_to_id": p["reply_to_id"],
                "created_at": p["created_at"],
            }
            # Sealed pockets MUST NOT expose text_body or asset_id before unlock!
            inbox.append(entry)
        else:
            time_ok = p["open_mode"] != "time" or current >= float(p["unlock_at"])
            entry = {
                "id": p["id"],
                "sender": p["sender"],
                "sender_name": names.get(p["sender"], ""),
                "title": p["title"],
                "has_text": bool(p["text_body"]),
                "has_audio": p["asset_id"] is not None,
                "open_mode": p["open_mode"],
                "unlock_at": p["unlock_at"],
                "sender_tz": p["sender_tz"],
                "situation_key": p["situation_key"],
                "status": status,
                "state": status,
                "can_open": False,
                "opened_at": p["opened_at"],
                "played_at": p["played_at"],
                "reply_to_id": p["reply_to_id"],
                "created_at": p["created_at"],
            }
            if time_ok:
                entry["text_body"] = p["text_body"] or ""
                entry["asset_id"] = p["asset_id"]
            inbox.append(entry)

    sent_rows = _all(
        db,
        """SELECT * FROM pockets
           WHERE family=? AND sender=?
           ORDER BY created_at DESC, id DESC""",
        (caller["family"], caller["id"]),
    )
    sent: list[dict[str, Any]] = []
    for p in sent_rows:
        raw_status = p["status"]
        opened_at = p["opened_at"]
        played_at = p["played_at"]

        # Never disclose to sender whether/when recipient clicked a situation help button,
        # or whether recipient quietly hid/declined a pocket.
        if p["open_mode"] == "situation":
            if raw_status in ("opened", "played", "hidden", "declined"):
                visible_status = "sealed"
                opened_at = None
                played_at = None
            else:
                visible_status = raw_status
                if raw_status != "replied":
                    opened_at = None
                    played_at = None
        else:
            if raw_status in ("hidden", "declined"):
                visible_status = "sealed"
                opened_at = None
                played_at = None
            else:
                visible_status = raw_status

        sent.append(
            {
                "id": p["id"],
                "recipient": p["recipient"],
                "recipient_name": names.get(p["recipient"], ""),
                "title": p["title"],
                "has_text": bool(p["text_body"]),
                "has_audio": p["asset_id"] is not None,
                "open_mode": p["open_mode"],
                "unlock_at": p["unlock_at"],
                "sender_tz": p["sender_tz"],
                "situation_key": p["situation_key"],
                "status": visible_status,
                "opened_at": opened_at,
                "played_at": played_at,
                "reply_to_id": p["reply_to_id"],
                "created_at": p["created_at"],
                "revoked_at": p["revoked_at"],
            }
        )

    return {"inbox": inbox, "sent": sent}


def open_pocket(
    db: sqlite3.Connection,
    media_dir: str | Path,
    member: Mapping[str, Any],
    pocket_id: str,
    *,
    trigger_situation: str | None = None,
    now: float | None = None,
) -> dict[str, Any]:
    """Unlock and open a pocket for its designated recipient after enforcing time/situation locks."""
    _ = _check_media_dir(media_dir)
    caller = _resolve_member(db, member)
    current = _ts(now)

    p = _one(db, "SELECT * FROM pockets WHERE id=?", (pocket_id,))
    if not p:
        raise NotFoundError("pocket not found")
    if p["family"] != caller["family"] or p["recipient"] != caller["id"]:
        raise PermissionDeniedError("only the designated recipient can open this pocket")
    if p["revoked_at"] is not None or p["status"] in ("revoked", "hidden", "declined"):
        raise PermissionDeniedError("pocket is no longer available")

    if p["open_mode"] == "time":
        if current < float(p["unlock_at"]):
            raise LockedError("pocket cannot be opened before unlock_at")
    elif p["status"] == "sealed" and (
        not trigger_situation or trigger_situation != p["situation_key"]
    ):
        raise LockedError("matching situation trigger required to open pocket")

    status = p["status"]
    opened_at = p["opened_at"]
    if status == "sealed":
        status = "opened"
        opened_at = current
        db.execute(
            "UPDATE pockets SET status='opened', opened_at=? WHERE id=?",
            (opened_at, pocket_id),
        )

    names = _member_names(db, caller["family"])
    return {
        "id": p["id"],
        "sender": p["sender"],
        "sender_name": names.get(p["sender"], ""),
        "recipient": p["recipient"],
        "title": p["title"],
        "text_body": p["text_body"] or "",
        "asset_id": p["asset_id"],
        "open_mode": p["open_mode"],
        "unlock_at": p["unlock_at"],
        "sender_tz": p["sender_tz"],
        "situation_key": p["situation_key"],
        "status": status,
        "opened_at": opened_at,
        "played_at": p["played_at"],
        "reply_to_id": p["reply_to_id"],
        "created_at": p["created_at"],
    }


def mark_pocket_played(
    db: sqlite3.Connection,
    member: Mapping[str, Any],
    pocket_id: str,
    *,
    now: float | None = None,
) -> dict[str, Any]:
    """Mark an opened pocket as played by its recipient."""
    caller = _resolve_member(db, member)
    current = _ts(now)
    p = _one(db, "SELECT * FROM pockets WHERE id=?", (pocket_id,))
    if not p:
        raise NotFoundError("pocket not found")
    if p["family"] != caller["family"] or p["recipient"] != caller["id"]:
        raise PermissionDeniedError("only recipient can mark pocket played")
    if p["revoked_at"] is not None or p["status"] in ("revoked", "hidden", "declined"):
        raise PermissionDeniedError("pocket is no longer available")
    if p["status"] == "sealed":
        raise LockedError("pocket must be opened before marking played")
    if p["open_mode"] == "time" and current < float(p["unlock_at"]):
        raise LockedError("pocket is not unlocked yet")

    played_at = p["played_at"] if p["played_at"] is not None else current
    new_status = p["status"] if p["status"] == "replied" else "played"
    db.execute(
        "UPDATE pockets SET status=?, played_at=? WHERE id=?",
        (new_status, played_at, pocket_id),
    )
    return {
        "id": pocket_id,
        "status": new_status,
        "opened_at": p["opened_at"],
        "played_at": played_at,
    }


def reply_to_pocket(
    db: sqlite3.Connection,
    media_dir: str | Path,
    member: Mapping[str, Any],
    pocket_id: str,
    title: str,
    *,
    text_body: str = "",
    audio_bytes: bytes | None = None,
    claimed_mime: str | None = None,
    duration_ms: int | None = None,
    sender_tz: str = "Asia/Shanghai",
    now: float | None = None,
) -> dict[str, Any]:
    """Create an independent authorized reply pocket and mark the original pocket as replied."""
    caller = _resolve_member(db, member)
    current = _ts(now)
    orig = _one(db, "SELECT * FROM pockets WHERE id=?", (pocket_id,))
    if not orig:
        raise NotFoundError("pocket not found")
    if orig["family"] != caller["family"] or orig["recipient"] != caller["id"]:
        raise PermissionDeniedError("only recipient can reply to this pocket")
    if orig["revoked_at"] is not None or orig["status"] in ("revoked", "hidden", "declined"):
        raise PermissionDeniedError("pocket is no longer available")
    if orig["status"] == "sealed":
        raise LockedError("pocket must be opened before replying")

    reply = create_pocket(
        db,
        media_dir,
        caller,
        orig["sender"],
        title,
        text_body=text_body,
        audio_bytes=audio_bytes,
        claimed_mime=claimed_mime,
        duration_ms=duration_ms,
        open_mode="time",
        unlock_at=current,
        sender_tz=sender_tz,
        reply_to_id=pocket_id,
        now=current,
    )
    db.execute("UPDATE pockets SET status='replied' WHERE id=?", (pocket_id,))
    return reply


def revoke_pocket(
    db: sqlite3.Connection,
    media_dir: str | Path,
    member: Mapping[str, Any],
    pocket_id: str,
    *,
    now: float | None = None,
) -> dict[str, Any]:
    """Immediately revoke a pocket so recipient can no longer read text or play audio."""
    caller = _resolve_member(db, member)
    current = _ts(now)
    p = _one(db, "SELECT * FROM pockets WHERE id=?", (pocket_id,))
    if not p:
        raise NotFoundError("pocket not found")
    if p["family"] != caller["family"] or p["sender"] != caller["id"]:
        raise PermissionDeniedError("only pocket sender can revoke")

    revoked_at = p["revoked_at"] if p["revoked_at"] is not None else current
    db.execute(
        "UPDATE pockets SET status='revoked', text_body='', revoked_at=? WHERE id=?",
        (revoked_at, pocket_id),
    )
    _delete_asset_record(db, media_dir, p["asset_id"], revoked_at)
    return {"id": pocket_id, "status": "revoked", "revoked_at": revoked_at}


def decline_or_hide_pocket(
    db: sqlite3.Connection,
    member: Mapping[str, Any],
    pocket_id: str,
    *,
    action: str = "hide",
    now: float | None = None,
) -> dict[str, Any]:
    """Allow the designated recipient to hide or decline a pocket privately."""
    caller = _resolve_member(db, member)
    _ = _ts(now)
    if action not in ("hide", "decline"):
        raise ValidationError("action must be 'hide' or 'decline'")
    p = _one(db, "SELECT * FROM pockets WHERE id=?", (pocket_id,))
    if not p:
        raise NotFoundError("pocket not found")
    if p["family"] != caller["family"] or p["recipient"] != caller["id"]:
        raise PermissionDeniedError("only recipient can hide or decline a pocket")
    if p["revoked_at"] is not None or p["status"] == "revoked":
        raise PermissionDeniedError("pocket has already been revoked")

    new_status = "hidden" if action == "hide" else "declined"
    db.execute("UPDATE pockets SET status=? WHERE id=?", (new_status, pocket_id))
    return {"id": pocket_id, "status": new_status}


# ---------------------------------------------------------------------------
# 6. C2: Family Challenges & Cross-Era Composites
# ---------------------------------------------------------------------------


def create_challenge(
    db: sqlite3.Connection,
    member: Mapping[str, Any],
    prompt: str,
    *,
    now: float | None = None,
) -> dict[str, Any]:
    """Create a family same-question challenge."""
    caller = _resolve_member(db, member)
    clean_prompt = _clean_text(prompt, field="prompt", max_len=200, required=True)
    created_at = _ts(now)
    cid = _new_id()
    db.execute(
        """INSERT INTO challenges(id, family, creator, prompt, status, created_at)
           VALUES(?,?,?,?,'open',?)""",
        (cid, caller["family"], caller["id"], clean_prompt, created_at),
    )
    return {
        "id": cid,
        "creator": caller["id"],
        "prompt": clean_prompt,
        "status": "open",
        "created_at": created_at,
    }


def list_challenges(
    db: sqlite3.Connection,
    member: Mapping[str, Any],
    *,
    now: float | None = None,
) -> list[dict[str, Any]]:
    """List challenges belonging to ``member``'s family without exposing private answers."""
    caller = _resolve_member(db, member)
    _ = _ts(now)
    names = _member_names(db, caller["family"])
    rows = _all(
        db,
        "SELECT * FROM challenges WHERE family=? ORDER BY created_at DESC, id DESC",
        (caller["family"],),
    )
    out: list[dict[str, Any]] = []
    for c in rows:
        cnt_row = _one(
            db,
            "SELECT COUNT(*) AS n FROM challenge_answers WHERE challenge_id=?",
            (c["id"],),
        )
        out.append(
            {
                "id": c["id"],
                "creator": c["creator"],
                "creator_name": names.get(c["creator"], ""),
                "prompt": c["prompt"],
                "status": c["status"],
                "participant_count": int(cnt_row["n"]) if cnt_row else 0,
                "created_at": c["created_at"],
            }
        )
    return out


def submit_challenge_answer(
    db: sqlite3.Connection,
    member: Mapping[str, Any],
    challenge_id: str,
    guess_text: str,
    answer_text: str,
    *,
    consent_reveal: bool = False,
    now: float | None = None,
) -> dict[str, Any]:
    """Save a member's private guess, private answer, and explicit reveal consent."""
    caller = _resolve_member(db, member)
    current = _ts(now)
    ch = _one(db, "SELECT * FROM challenges WHERE id=?", (challenge_id,))
    if not ch:
        raise NotFoundError("challenge not found")
    if ch["family"] != caller["family"]:
        raise PermissionDeniedError("cross-family challenge access denied")
    if ch["status"] == "closed":
        raise ConflictError("challenge is closed")

    clean_guess = _clean_text(guess_text, field="guess_text", max_len=300)
    clean_answer = _clean_text(answer_text, field="answer_text", max_len=300, required=True)
    consent_int = 1 if consent_reveal else 0

    db.execute(
        """INSERT INTO challenge_answers(
            challenge_id, member_id, guess_text, answer_text, consent_reveal, updated_at
        ) VALUES(?,?,?,?,?,?)
        ON CONFLICT(challenge_id, member_id) DO UPDATE SET
            guess_text=excluded.guess_text,
            answer_text=excluded.answer_text,
            consent_reveal=excluded.consent_reveal,
            updated_at=excluded.updated_at""",
        (challenge_id, caller["id"], clean_guess, clean_answer, consent_int, current),
    )

    consented = _one(
        db,
        """SELECT COUNT(*) AS n FROM challenge_answers
           WHERE challenge_id=? AND consent_reveal=1""",
        (challenge_id,),
    )
    new_status = "revealed" if (consented and int(consented["n"]) >= 2) else "open"
    db.execute("UPDATE challenges SET status=? WHERE id=?", (new_status, challenge_id))

    return {
        "challenge_id": challenge_id,
        "member_id": caller["id"],
        "guess_text": clean_guess,
        "answer_text": clean_answer,
        "consent_reveal": bool(consent_int),
        "challenge_status": new_status,
        "updated_at": current,
    }


def _serialize_composite(
    comp: dict[str, Any],
    left: dict[str, Any],
    right: dict[str, Any],
    names: dict[int, str],
) -> dict[str, Any]:
    return {
        "id": comp["id"],
        "challenge_id": comp["challenge_id"],
        "scope": comp["scope"],
        "asset_id": comp["asset_id"],
        "left": {
            "photo_id": left["id"],
            "owner": left["owner"],
            "owner_name": names.get(left["owner"], ""),
            "asset_id": left["asset_id"],
            "age_label": left["age_label"],
            "story": left["story"],
        },
        "right": {
            "photo_id": right["id"],
            "owner": right["owner"],
            "owner_name": names.get(right["owner"], ""),
            "asset_id": right["asset_id"],
            "age_label": right["age_label"],
            "story": right["story"],
        },
        "left_consent": bool(comp["left_consent"]),
        "right_consent": bool(comp["right_consent"]),
        "family_left_consent": bool(comp["family_left_consent"]),
        "family_right_consent": bool(comp["family_right_consent"]),
        "created_at": comp["created_at"],
    }


def get_challenge_detail(
    db: sqlite3.Connection,
    member: Mapping[str, Any],
    challenge_id: str,
    *,
    now: float | None = None,
) -> dict[str, Any]:
    """Return challenge view strictly honoring blind-answer and mutual-consent boundaries."""
    caller = _resolve_member(db, member)
    current = _ts(now)
    ch = _one(db, "SELECT * FROM challenges WHERE id=?", (challenge_id,))
    if not ch:
        raise NotFoundError("challenge not found")
    if ch["family"] != caller["family"]:
        raise PermissionDeniedError("cross-family challenge access denied")

    names = _member_names(db, caller["family"])
    answers = _all(
        db,
        "SELECT * FROM challenge_answers WHERE challenge_id=? ORDER BY id ASC",
        (challenge_id,),
    )
    my_answer_row = next((a for a in answers if a["member_id"] == caller["id"]), None)
    my_answer = (
        {
            "member_id": my_answer_row["member_id"],
            "member_name": names.get(my_answer_row["member_id"], ""),
            "guess_text": my_answer_row["guess_text"],
            "answer_text": my_answer_row["answer_text"],
            "consent_reveal": bool(my_answer_row["consent_reveal"]),
            "updated_at": my_answer_row["updated_at"],
        }
        if my_answer_row
        else None
    )

    revealed_answers: list[dict[str, Any]] = []
    if my_answer_row and my_answer_row["consent_reveal"]:
        for a in answers:
            if a["member_id"] == caller["id"]:
                continue
            if a["consent_reveal"]:
                revealed_answers.append(
                    {
                        "member_id": a["member_id"],
                        "member_name": names.get(a["member_id"], ""),
                        "guess_text": a["guess_text"],
                        "answer_text": a["answer_text"],
                        "updated_at": a["updated_at"],
                    }
                )

    photo_rows = _all(
        db,
        """SELECT * FROM challenge_photos
           WHERE challenge_id=? AND revoked_at IS NULL
           ORDER BY created_at ASC, id ASC""",
        (challenge_id,),
    )
    visible_photos: list[dict[str, Any]] = []
    for p in photo_rows:
        if p["owner"] == caller["id"] or _can_view_challenge_photo(db, caller, p, current):
            visible_photos.append(
                {
                    "id": p["id"],
                    "owner": p["owner"],
                    "owner_name": names.get(p["owner"], ""),
                    "is_owner": p["owner"] == caller["id"],
                    "asset_id": p["asset_id"],
                    "age_label": p["age_label"],
                    "story": p["story"],
                    "allow_reference": bool(p["allow_reference"]),
                    "allow_composite": bool(p["allow_composite"]),
                    "created_at": p["created_at"],
                }
            )

    comp_rows = _all(
        db,
        """SELECT * FROM composites
           WHERE challenge_id=? AND family=? AND revoked_at IS NULL
           ORDER BY created_at ASC, id ASC""",
        (challenge_id, caller["family"]),
    )
    visible_composites: list[dict[str, Any]] = []
    pending_composites: list[dict[str, Any]] = []
    for comp in comp_rows:
        visible, left, right = _is_composite_visible_to(db, caller, comp)
        if visible and left and right:
            visible_composites.append(_serialize_composite(comp, left, right, names))
        elif caller["id"] in (comp["left_owner"], comp["right_owner"]):
            ok, _, _ = _is_composite_active_and_valid(db, comp)
            if ok:
                is_left = caller["id"] == comp["left_owner"]
                pending_composites.append(
                    {
                        "id": comp["id"],
                        "challenge_id": comp["challenge_id"],
                        "left_owner": comp["left_owner"],
                        "right_owner": comp["right_owner"],
                        "my_consent": bool(comp["left_consent"] if is_left else comp["right_consent"]),
                        "other_consented": bool(comp["right_consent"] if is_left else comp["left_consent"]),
                        "status": "pending_consent",
                    }
                )

    return {
        "id": ch["id"],
        "creator": ch["creator"],
        "creator_name": names.get(ch["creator"], ""),
        "prompt": ch["prompt"],
        "status": ch["status"],
        "participant_count": len(answers),
        "my_answer": my_answer,
        "revealed": len(revealed_answers) > 0,
        "revealed_answers": revealed_answers,
        "photos": visible_photos,
        "composites": visible_composites,
        "pending_composites": pending_composites,
        "created_at": ch["created_at"],
    }


def upload_challenge_photo(
    db: sqlite3.Connection,
    media_dir: str | Path,
    member: Mapping[str, Any],
    challenge_id: str,
    image_bytes: bytes,
    age_label: str,
    story: str,
    *,
    claimed_mime: str | None = None,
    allow_reference: bool = False,
    allow_composite: bool = False,
    reference_targets: list[int] | tuple[int, ...] | None = None,
    now: float | None = None,
) -> dict[str, Any]:
    """Upload a member's own challenge photo with explicit user-supplied age_label and permissions."""
    caller = _resolve_member(db, member)
    current = _ts(now)
    ch = _one(db, "SELECT * FROM challenges WHERE id=?", (challenge_id,))
    if not ch:
        raise NotFoundError("challenge not found")
    if ch["family"] != caller["family"]:
        raise PermissionDeniedError("cross-family challenge access denied")

    clean_age = _clean_text(age_label, field="age_label", max_len=40, required=True)
    clean_story = _clean_text(story, field="story", max_len=500)

    resolved_targets: list[int] = []
    if reference_targets is not None:
        for tid in reference_targets:
            t = _resolve_family_target(db, caller, tid)
            if t["id"] not in resolved_targets:
                resolved_targets.append(t["id"])

    asset = store_media_asset(
        db,
        media_dir,
        caller,
        "challenge_photo",
        image_bytes,
        claimed_mime=claimed_mime,
        now=current,
    )
    photo_id = _new_id()
    try:
        db.execute(
            """INSERT INTO challenge_photos(
                id, challenge_id, owner, asset_id, age_label, story,
                allow_reference, allow_composite, created_at, revoked_at
            ) VALUES(?,?,?,?,?,?,?,?,?,NULL)""",
            (
                photo_id,
                challenge_id,
                caller["id"],
                asset["id"],
                clean_age,
                clean_story,
                1 if allow_reference else 0,
                1 if allow_composite else 0,
                current,
            ),
        )
        if allow_reference and resolved_targets:
            for tid in resolved_targets:
                db.execute(
                    """INSERT INTO media_grants(
                        asset_id, resource_type, resource_id, owner, target,
                        purpose, allow_attribution, expires, revoked_at
                    ) VALUES(?,?,?,?,?,'reference',1,NULL,NULL)""",
                    (asset["id"], "challenge_photo", photo_id, caller["id"], tid),
                )
    except Exception:
        _delete_asset_record(db, media_dir, asset["id"], current)
        raise

    return {
        "id": photo_id,
        "challenge_id": challenge_id,
        "owner": caller["id"],
        "asset_id": asset["id"],
        "mime": asset["mime"],
        "width": asset["width"],
        "height": asset["height"],
        "age_label": clean_age,
        "story": clean_story,
        "allow_reference": bool(allow_reference),
        "allow_composite": bool(allow_composite),
        "reference_targets": resolved_targets if allow_reference else [],
        "created_at": current,
    }


def grant_challenge_photo_access(
    db: sqlite3.Connection,
    member: Mapping[str, Any],
    photo_id: str,
    target_id: int,
    *,
    allow_reference: bool = False,
    allow_composite: bool = False,
    expires: float | None = None,
    now: float | None = None,
) -> dict[str, Any]:
    """Explicitly update a photo's reference/composite flags and grant a specific family target."""
    caller = _resolve_member(db, member)
    target = _resolve_family_target(db, caller, target_id)
    current = _ts(now)
    if expires is not None:
        exp_val = _check_finite_number(expires, field="expires")
        if exp_val <= current:
            raise ValidationError("expires must be in the future")
    else:
        exp_val = None

    photo = _one(db, "SELECT * FROM challenge_photos WHERE id=?", (photo_id,))
    if not photo:
        raise NotFoundError("challenge photo not found")
    ch = _one(db, "SELECT * FROM challenges WHERE id=?", (photo["challenge_id"],))
    if not ch or ch["family"] != caller["family"] or photo["owner"] != caller["id"]:
        raise PermissionDeniedError("only photo owner can manage photo permissions")
    if photo["revoked_at"] is not None:
        raise PermissionDeniedError("challenge photo has been revoked")

    db.execute(
        "UPDATE challenge_photos SET allow_reference=?, allow_composite=? WHERE id=?",
        (1 if allow_reference else 0, 1 if allow_composite else 0, photo_id),
    )
    db.execute(
        """UPDATE media_grants SET revoked_at=?
           WHERE resource_type='challenge_photo' AND resource_id=?
             AND owner=? AND target=? AND purpose IN ('reference', 'composite')
             AND revoked_at IS NULL""",
        (current, photo_id, caller["id"], target["id"]),
    )

    granted: list[str] = []
    if allow_reference:
        db.execute(
            """INSERT INTO media_grants(
                asset_id, resource_type, resource_id, owner, target,
                purpose, allow_attribution, expires, revoked_at
            ) VALUES(?,?,?,?,?,'reference',1,?,NULL)""",
            (photo["asset_id"], "challenge_photo", photo_id, caller["id"], target["id"], exp_val),
        )
        granted.append("reference")
    if allow_composite:
        db.execute(
            """INSERT INTO media_grants(
                asset_id, resource_type, resource_id, owner, target,
                purpose, allow_attribution, expires, revoked_at
            ) VALUES(?,?,?,?,?,'composite',1,?,NULL)""",
            (photo["asset_id"], "challenge_photo", photo_id, caller["id"], target["id"], exp_val),
        )
        granted.append("composite")

    if not allow_composite:
        _prune_unauthorized_room_items(db, caller["family"], current)

    return {
        "photo_id": photo_id,
        "target_id": target["id"],
        "allow_reference": bool(allow_reference),
        "allow_composite": bool(allow_composite),
        "granted_purposes": granted,
        "expires": exp_val,
    }


def create_or_update_composite(
    db: sqlite3.Connection,
    media_dir: str | Path,
    member: Mapping[str, Any],
    challenge_id: str,
    left_photo_id: str,
    right_photo_id: str,
    *,
    composite_image_bytes: bytes | None = None,
    claimed_mime: str | None = None,
    now: float | None = None,
) -> dict[str, Any]:
    """Create or update a two-party composite proposal; hidden until BOTH owners explicitly consent."""
    caller = _resolve_member(db, member)
    current = _ts(now)

    ch = _one(db, "SELECT * FROM challenges WHERE id=?", (challenge_id,))
    if not ch:
        raise NotFoundError("challenge not found")
    if ch["family"] != caller["family"]:
        raise PermissionDeniedError("cross-family challenge access denied")

    if left_photo_id == right_photo_id:
        raise ValidationError("composite requires two distinct photos")
    left = _one(
        db,
        "SELECT * FROM challenge_photos WHERE id=? AND challenge_id=?",
        (left_photo_id, challenge_id),
    )
    right = _one(
        db,
        "SELECT * FROM challenge_photos WHERE id=? AND challenge_id=?",
        (right_photo_id, challenge_id),
    )
    if not left or not right:
        raise NotFoundError("challenge photo not found in this challenge")
    if left["revoked_at"] is not None or right["revoked_at"] is not None:
        raise PermissionDeniedError("cannot compose with a revoked photo")
    if left["owner"] == right["owner"]:
        raise ValidationError("composite requires photos from two different family members")
    if caller["id"] not in (left["owner"], right["owner"]):
        raise PermissionDeniedError("only participating photo owners may create a composite")
    if not (left["allow_composite"] and right["allow_composite"]):
        raise PermissionDeniedError("both photos must explicitly enable allow_composite")

    existing = _one(
        db,
        """SELECT * FROM composites
           WHERE challenge_id=? AND family=? AND revoked_at IS NULL
             AND ((left_photo_id=? AND right_photo_id=?)
                  OR (left_photo_id=? AND right_photo_id=?))
           ORDER BY created_at DESC LIMIT 1""",
        (
            challenge_id,
            caller["family"],
            left_photo_id,
            right_photo_id,
            right_photo_id,
            left_photo_id,
        ),
    )

    new_asset_id: str | None = None
    if composite_image_bytes is not None:
        asset = store_media_asset(
            db,
            media_dir,
            caller,
            "composite_photo",
            composite_image_bytes,
            claimed_mime=claimed_mime,
            now=current,
        )
        new_asset_id = asset["id"]

    if existing:
        old_asset_id = existing["asset_id"]
        asset_to_store = new_asset_id if new_asset_id is not None else old_asset_id
        left_consent = 1 if caller["id"] == existing["left_owner"] else 0
        right_consent = 1 if caller["id"] == existing["right_owner"] else 0
        # Updating resets the other side's consent so both must explicitly approve the updated version.
        db.execute(
            """UPDATE composites
               SET left_consent=?, right_consent=?, scope='participants',
                   family_left_consent=0, family_right_consent=0, asset_id=?
               WHERE id=?""",
            (left_consent, right_consent, asset_to_store, existing["id"]),
        )
        if new_asset_id is not None and old_asset_id and old_asset_id != new_asset_id:
            _delete_asset_record(db, media_dir, old_asset_id, current)
        comp_id = existing["id"]
        left_owner = existing["left_owner"]
        right_owner = existing["right_owner"]
    else:
        comp_id = _new_id()
        left_owner = left["owner"]
        right_owner = right["owner"]
        left_consent = 1 if caller["id"] == left_owner else 0
        right_consent = 1 if caller["id"] == right_owner else 0
        try:
            db.execute(
                """INSERT INTO composites(
                    id, challenge_id, family, left_photo_id, right_photo_id,
                    left_owner, right_owner, left_consent, right_consent,
                    scope, family_left_consent, family_right_consent,
                    asset_id, created_at, revoked_at
                ) VALUES(?,?,?,?,?,?,?,?,?,'participants',0,0,?,?,NULL)""",
                (
                    comp_id,
                    challenge_id,
                    caller["family"],
                    left_photo_id,
                    right_photo_id,
                    left_owner,
                    right_owner,
                    left_consent,
                    right_consent,
                    new_asset_id,
                    current,
                ),
            )
        except Exception:
            _delete_asset_record(db, media_dir, new_asset_id, current)
            raise

    return {
        "id": comp_id,
        "challenge_id": challenge_id,
        "left_owner": left_owner,
        "right_owner": right_owner,
        "left_consent": bool(left_consent),
        "right_consent": bool(right_consent),
        "scope": "participants",
        "family_left_consent": False,
        "family_right_consent": False,
        "visible": False,
        "status": "pending_consent",
    }


def consent_composite(
    db: sqlite3.Connection,
    member: Mapping[str, Any],
    composite_id: str,
    *,
    consent: bool = True,
    family_scope_consent: bool | None = None,
    now: float | None = None,
) -> dict[str, Any]:
    """Record one participant's composite consent and optional separate family-scope consent."""
    caller = _resolve_member(db, member)
    current = _ts(now)
    comp = _one(db, "SELECT * FROM composites WHERE id=?", (composite_id,))
    if not comp:
        raise NotFoundError("composite not found")
    if comp["family"] != caller["family"]:
        raise PermissionDeniedError("cross-family composite access denied")
    if caller["id"] not in (comp["left_owner"], comp["right_owner"]):
        raise PermissionDeniedError("only participating photo owners can consent")

    ok, left, right = _is_composite_active_and_valid(db, comp)
    if not ok or not left or not right:
        raise PermissionDeniedError("composite or underlying photo has been revoked")

    is_left = caller["id"] == comp["left_owner"]
    left_c = int(bool(consent)) if is_left else int(comp["left_consent"])
    right_c = int(comp["right_consent"]) if is_left else int(bool(consent))

    fam_left_c = int(comp["family_left_consent"])
    fam_right_c = int(comp["family_right_consent"])
    if not consent:
        if is_left:
            fam_left_c = 0
        else:
            fam_right_c = 0
    elif family_scope_consent is not None:
        if is_left:
            fam_left_c = int(bool(family_scope_consent))
        else:
            fam_right_c = int(bool(family_scope_consent))

    scope = (
        "family"
        if (left_c and right_c and fam_left_c and fam_right_c)
        else "participants"
    )
    db.execute(
        """UPDATE composites
           SET left_consent=?, right_consent=?,
               family_left_consent=?, family_right_consent=?,
               scope=?
           WHERE id=?""",
        (left_c, right_c, fam_left_c, fam_right_c, scope, composite_id),
    )

    if not (left_c and right_c) or scope != "family":
        _prune_unauthorized_room_items(db, caller["family"], current)

    updated = _one(db, "SELECT * FROM composites WHERE id=?", (composite_id,))
    assert updated is not None
    visible, u_left, u_right = _is_composite_visible_to(db, caller, updated)
    if visible and u_left and u_right:
        data = _serialize_composite(
            updated, u_left, u_right, _member_names(db, caller["family"])
        )
        data["visible"] = True
        return data

    return {
        "id": updated["id"],
        "challenge_id": updated["challenge_id"],
        "left_owner": updated["left_owner"],
        "right_owner": updated["right_owner"],
        "left_consent": bool(updated["left_consent"]),
        "right_consent": bool(updated["right_consent"]),
        "family_left_consent": bool(updated["family_left_consent"]),
        "family_right_consent": bool(updated["family_right_consent"]),
        "scope": updated["scope"],
        "visible": False,
        "status": "pending_consent",
    }


def get_composite(
    db: sqlite3.Connection,
    member: Mapping[str, Any],
    composite_id: str,
    *,
    now: float | None = None,
) -> dict[str, Any]:
    """Fetch a composite ONLY if caller is authorized (both consented + matching scope)."""
    caller = _resolve_member(db, member)
    _ = _ts(now)
    comp = _one(db, "SELECT * FROM composites WHERE id=?", (composite_id,))
    if not comp:
        raise NotFoundError("composite not found")
    visible, left, right = _is_composite_visible_to(db, caller, comp)
    if not visible or not left or not right:
        raise PermissionDeniedError("composite is not visible or lacks required consent")
    return _serialize_composite(comp, left, right, _member_names(db, caller["family"]))


def list_visible_composites(
    db: sqlite3.Connection,
    member: Mapping[str, Any],
    *,
    challenge_id: str | None = None,
    now: float | None = None,
) -> list[dict[str, Any]]:
    """List all mutually consented composites visible to ``member``."""
    caller = _resolve_member(db, member)
    _ = _ts(now)
    names = _member_names(db, caller["family"])
    if challenge_id is not None:
        ch = _one(db, "SELECT * FROM challenges WHERE id=?", (challenge_id,))
        if not ch:
            raise NotFoundError("challenge not found")
        if ch["family"] != caller["family"]:
            raise PermissionDeniedError("cross-family challenge access denied")
        rows = _all(
            db,
            """SELECT * FROM composites
               WHERE family=? AND challenge_id=? AND revoked_at IS NULL
               ORDER BY created_at DESC, id DESC""",
            (caller["family"], challenge_id),
        )
    else:
        rows = _all(
            db,
            """SELECT * FROM composites
               WHERE family=? AND revoked_at IS NULL
               ORDER BY created_at DESC, id DESC""",
            (caller["family"],),
        )

    out: list[dict[str, Any]] = []
    for comp in rows:
        visible, left, right = _is_composite_visible_to(db, caller, comp)
        if visible and left and right:
            out.append(_serialize_composite(comp, left, right, names))
    return out


def revoke_challenge_photo(
    db: sqlite3.Connection,
    media_dir: str | Path,
    member: Mapping[str, Any],
    photo_id: str,
    *,
    now: float | None = None,
) -> dict[str, Any]:
    """Revoke owner's own challenge photo and immediately hide any derived composite.

    The other participant's independent private original photo remains completely intact.
    """
    caller = _resolve_member(db, member)
    current = _ts(now)
    photo = _one(db, "SELECT * FROM challenge_photos WHERE id=?", (photo_id,))
    if not photo:
        raise NotFoundError("challenge photo not found")
    ch = _one(db, "SELECT * FROM challenges WHERE id=?", (photo["challenge_id"],))
    if not ch or ch["family"] != caller["family"] or photo["owner"] != caller["id"]:
        raise PermissionDeniedError("only photo owner can revoke their challenge photo")

    db.execute(
        """UPDATE challenge_photos
           SET revoked_at=COALESCE(revoked_at, ?), allow_reference=0, allow_composite=0
           WHERE id=?""",
        (current, photo_id),
    )
    db.execute(
        """UPDATE media_grants SET revoked_at=?
           WHERE resource_type='challenge_photo' AND resource_id=? AND revoked_at IS NULL""",
        (current, photo_id),
    )
    _delete_asset_record(db, media_dir, photo["asset_id"], current)

    dependent_comps = _all(
        db,
        """SELECT id, asset_id FROM composites
           WHERE (left_photo_id=? OR right_photo_id=?) AND revoked_at IS NULL""",
        (photo_id, photo_id),
    )
    revoked_composites: list[str] = []
    for comp in dependent_comps:
        db.execute(
            "UPDATE composites SET revoked_at=? WHERE id=?",
            (current, comp["id"]),
        )
        _delete_asset_record(db, media_dir, comp["asset_id"], current)
        revoked_composites.append(comp["id"])

    pruned_items = _prune_unauthorized_room_items(db, caller["family"], current)
    return {
        "photo_id": photo_id,
        "revoked_composites": revoked_composites,
        "pruned_room_items": pruned_items,
    }


def revoke_composite(
    db: sqlite3.Connection,
    media_dir: str | Path,
    member: Mapping[str, Any],
    composite_id: str,
    *,
    now: float | None = None,
) -> dict[str, Any]:
    """Revoke a composite (either participating owner), keeping both private original photos intact."""
    caller = _resolve_member(db, member)
    current = _ts(now)
    comp = _one(db, "SELECT * FROM composites WHERE id=?", (composite_id,))
    if not comp:
        raise NotFoundError("composite not found")
    if comp["family"] != caller["family"] or caller["id"] not in (
        comp["left_owner"],
        comp["right_owner"],
    ):
        raise PermissionDeniedError("only participating owners can revoke a composite")

    revoked_at = comp["revoked_at"] if comp["revoked_at"] is not None else current
    db.execute(
        "UPDATE composites SET revoked_at=? WHERE id=?",
        (revoked_at, composite_id),
    )
    _delete_asset_record(db, media_dir, comp["asset_id"], revoked_at)
    pruned_items = _prune_unauthorized_room_items(db, caller["family"], current)
    return {
        "composite_id": composite_id,
        "revoked_at": revoked_at,
        "pruned_room_items": pruned_items,
    }
