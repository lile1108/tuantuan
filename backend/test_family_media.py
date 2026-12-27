"""Comprehensive unit and security tests for backend.family_media (B2, B3, C1, C2)."""

from __future__ import annotations

import json
import secrets
import sqlite3
import struct
import tempfile
import unittest
import zlib
from pathlib import Path

from fastapi.testclient import TestClient

from . import app as core_app
from . import family_media as fm
from .mobile import build as build_mobile

# ---------------------------------------------------------------------------
# Minimal valid binary fixture builders (zero external dependencies)
# ---------------------------------------------------------------------------


def _png_chunk(ctype: bytes, body: bytes) -> bytes:
    crc = zlib.crc32(ctype + body) & 0xFFFFFFFF
    return struct.pack(">I", len(body)) + ctype + body + struct.pack(">I", crc)


def make_png(width: int = 2, height: int = 2, *, extra_chunks: list[tuple[bytes, bytes]] | None = None) -> bytes:
    ihdr = struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0)
    raw_rows = b"".join(b"\x00" + (b"\xff\x80\x20" * width) for _ in range(height))
    idat = zlib.compress(raw_rows)
    parts = [b"\x89PNG\r\n\x1a\n", _png_chunk(b"IHDR", ihdr)]
    if extra_chunks:
        for ctype, body in extra_chunks:
            parts.append(_png_chunk(ctype, body))
    parts.append(_png_chunk(b"IDAT", idat))
    parts.append(_png_chunk(b"IEND", b""))
    return b"".join(parts)


def make_jpeg(width: int = 16, height: int = 12, *, exif_payload: bytes | None = None, comment: bytes | None = None) -> bytes:
    # Minimal structurally valid JPEG stream with JFIF APP0, optional APP1 EXIF/COM, SOF0, SOS, EOI.
    parts = [b"\xff\xd8"]
    jfif = b"JFIF\x00\x01\x01\x00\x00\x01\x00\x01\x00\x00"
    parts.append(b"\xff\xe0" + struct.pack(">H", len(jfif) + 2) + jfif)
    if exif_payload is not None:
        parts.append(b"\xff\xe1" + struct.pack(">H", len(exif_payload) + 2) + exif_payload)
    if comment is not None:
        parts.append(b"\xff\xfe" + struct.pack(">H", len(comment) + 2) + comment)
    # SOF0: precision=8, height, width, 1 component
    sof = struct.pack(">BHHBBBB", 8, height, width, 1, 1, 0x11, 0)
    parts.append(b"\xff\xc0" + struct.pack(">H", len(sof) + 2) + sof)
    # SOS header + dummy byte-stuffed scan data
    sos = b"\x01\x01\x00\x00\x3f\x00"
    parts.append(b"\xff\xda" + struct.pack(">H", len(sos) + 2) + sos)
    parts.append(b"\x12\x34\xff\x00\x56\x78")
    parts.append(b"\xff\xd9")
    return b"".join(parts)


def make_webp(width: int = 8, height: int = 6, *, exif_payload: bytes | None = None) -> bytes:
    def chunk(fourcc: bytes, body: bytes) -> bytes:
        pad = b"\x00" if len(body) & 1 else b""
        return fourcc + struct.pack("<I", len(body)) + body + pad

    flags = 0x08 if exif_payload else 0x00
    vp8x_body = (
        bytes((flags, 0, 0, 0))
        + (width - 1).to_bytes(3, "little")
        + (height - 1).to_bytes(3, "little")
    )
    # Minimal VP8L header chunk matching dimensions
    packed = ((width - 1) & 0x3FFF) | (((height - 1) & 0x3FFF) << 14)
    vp8l_body = b"\x2f" + struct.pack("<I", packed) + b"\x00\x00"
    chunks = [chunk(b"VP8X", vp8x_body), chunk(b"VP8L", vp8l_body)]
    if exif_payload:
        chunks.append(chunk(b"EXIF", exif_payload))
    body = b"".join(chunks)
    return b"RIFF" + struct.pack("<I", 4 + len(body)) + b"WEBP" + body


def make_wav(samples: bytes = b"\x00\x00" * 16) -> bytes:
    fmt = struct.pack("<HHIIHH", 1, 1, 8000, 16000, 2, 16)
    body = b"WAVEfmt " + struct.pack("<I", len(fmt)) + fmt + b"data" + struct.pack("<I", len(samples)) + samples
    return b"RIFF" + struct.pack("<I", len(body)) + body


def make_mp4_audio() -> bytes:
    ftyp = struct.pack(">I", 20) + b"ftypM4A \x00\x00\x00\x00M4A "
    mdat = struct.pack(">I", 12) + b"mdat\x01\x02\x03\x04"
    return ftyp + mdat


def make_webm_audio() -> bytes:
    return b"\x1a\x45\xdf\xa3\x9f\x42\x86\x81\x01\x42\x82\x84webm\x00\x00"


def make_ogg_audio() -> bytes:
    return b"OggS\x00\x02" + b"\x00" * 24


def make_mp3_audio() -> bytes:
    return b"ID3\x03\x00\x00\x00\x00\x00\x0a" + b"\xff\xfb\x90\x00" + b"\x00" * 16


SAMPLE_STROKES = [
    {"tool": "pen", "color": "#f4b942", "width": 0.03, "points": [[0.2, 0.5], [0.5, 0.25], [0.8, 0.5]]}
]
RIBBON_STROKES = [
    {"tool": "pen", "color": "#e55", "width": 0.025, "points": [{"x": 0.25, "y": 0.48}, {"x": 0.75, "y": 0.48}]}
]


class _BaseMediaTestCase(unittest.TestCase):
    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.tmp_dir = Path(tmp.name)
        self.db_path = self.tmp_dir / "app.db"
        self.media_dir = fm.default_media_dir(self.db_path)
        # Initialize standard mobile.build database so existing tables match production PWA.
        self.mobile_app = build_mobile(self.db_path)
        fm.migrate_path(self.db_path, now=1000.0)
        with core_app.transaction(self.db_path) as db:
            rows = db.execute("SELECT * FROM members ORDER BY id ASC").fetchall()
            self.xiaoman = dict(rows[0])
            self.grandma = dict(rows[1])
            self.dad = dict(rows[2])

    def tx(self):
        return core_app.transaction(self.db_path)


# ---------------------------------------------------------------------------
# 1. Migration & Backward Compatibility Tests
# ---------------------------------------------------------------------------


class MigrationTests(unittest.TestCase):
    def test_migration_idempotent_and_preserves_existing_mobile_data(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            db_path = Path(tmp) / "legacy.db"
            token = secrets.token_hex(16)
            core = core_app.create_app(db_path, token)
            with core_app.transaction(db_path) as db:
                db.execute(
                    """CREATE TABLE IF NOT EXISTS album(id INTEGER PRIMARY KEY AUTOINCREMENT,
                    owner INTEGER,body TEXT,at INTEGER,event TEXT, UNIQUE(owner,event))"""
                )

            # Seed pre-migration legacy data (memories, grants, album, turns) when schema_version is still 0.
            home_members = json.loads(core_app.FIXTURE.read_text("utf8"))["members"]
            with TestClient(core, headers={"Authorization": "Bearer " + token}) as c:
                r1 = c.post(
                    "/v1/turn",
                    json={
                        "account_ref": home_members[0]["account_ref"],
                        "peer_ref": home_members[0]["peer_ref"],
                        "event_id": "app-e1",
                        "kind": "text",
                        "text": "记住：爱好=布艺",
                    },
                )
                self.assertEqual(r1.status_code, 200)
                r2 = c.post(
                    "/v1/turn",
                    json={
                        "account_ref": home_members[0]["account_ref"],
                        "peer_ref": home_members[0]["peer_ref"],
                        "event_id": "app-e2",
                        "kind": "text",
                        "text": "教给全家：声音照片",
                    },
                )
                self.assertEqual(r2.status_code, 200)
            with core_app.transaction(db_path) as db:
                m1 = db.execute(
                    "SELECT id FROM members WHERE account=? AND peer=?",
                    (home_members[1]["account_ref"], home_members[1]["peer_ref"]),
                ).fetchone()
                db.execute(
                    "INSERT INTO album(owner,body,at,event) VALUES(?,?,?,?)",
                    (m1["id"], "旧相册回忆不能丢。", 1700000000, "e3"),
                )

            with core_app.transaction(db_path) as db:
                self.assertEqual(fm.get_schema_version(db), 0)
                v1 = fm.migrate(db, now=100.0)
                self.assertEqual(v1, fm.SCHEMA_VERSION)
                v2 = fm.migrate(db, now=200.0)
                self.assertEqual(v2, fm.SCHEMA_VERSION)
                versions = [
                    r["version"]
                    for r in db.execute(
                        "SELECT version, applied_at FROM schema_migrations ORDER BY version"
                    ).fetchall()
                ]
                self.assertEqual(versions, [1, 2, 3, 4])
                # applied_at should stay at 100.0 on repeated runs.
                applied_at = db.execute(
                    "SELECT applied_at FROM schema_migrations WHERE version=1"
                ).fetchone()["applied_at"]
                self.assertEqual(applied_at, 100.0)

                tables = {
                    r[0]
                    for r in db.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall()
                }
                expected_tables = {
                    "schema_migrations",
                    "media_assets",
                    "media_grants",
                    "creations",
                    "creation_versions",
                    "room_items",
                    "skill_usage_events",
                    "sound_photos",
                    "pockets",
                    "challenges",
                    "challenge_answers",
                    "challenge_photos",
                    "composites",
                }
                self.assertTrue(expected_tables.issubset(tables))

                # Legacy tables and rows completely intact.
                self.assertEqual(db.execute("SELECT COUNT(*) FROM members").fetchone()[0], 3)
                self.assertGreaterEqual(db.execute("SELECT COUNT(*) FROM turns").fetchone()[0], 2)
                self.assertEqual(db.execute("SELECT COUNT(*) FROM memories").fetchone()[0], 1)
                self.assertGreaterEqual(db.execute("SELECT COUNT(*) FROM grants").fetchone()[0], 3)
                self.assertEqual(db.execute("SELECT COUNT(*) FROM album").fetchone()[0], 1)

            # Re-check idempotency via migrate_path and verify legacy mobile API still works cleanly.
            self.assertEqual(fm.migrate_path(db_path, now=300.0), fm.SCHEMA_VERSION)
            with TestClient(build_mobile(db_path), headers={"X-NHB": "1"}) as client:
                state = client.post("/api", json={"role": 0, "action": "state"}).json()
                self.assertEqual(state["facts"][0]["value"], "布艺")
                self.assertEqual(state["album"][0]["body"], "旧相册回忆不能丢。")
                self.assertEqual(len(state["learned"]), 1)

    def test_media_dir_cannot_be_inside_app_static_dir(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            db_path = Path(tmp) / "a.db"
            build_mobile(db_path)
            fm.migrate_path(db_path)
            with core_app.transaction(db_path) as db:
                m = dict(db.execute("SELECT * FROM members LIMIT 1").fetchone())
                with self.assertRaises(fm.ValidationError):
                    fm.store_media_asset(
                        db,
                        fm.APP_STATIC_DIR / "uploads",
                        m,
                        "challenge_photo",
                        make_png(),
                    )


# ---------------------------------------------------------------------------
# 2. Media Validation, EXIF Stripping & Orphan Cleanup Tests
# ---------------------------------------------------------------------------


class MediaValidationTests(_BaseMediaTestCase):
    def test_image_validation_and_exif_metadata_stripping(self) -> None:
        # JPEG with APP1 EXIF GPS secret + COM comment must be stripped cleanly.
        secret_exif = b"Exif\x00\x00GPS_LAT_31_2304_SECRET"
        secret_com = b"PRIVATE_CAMERA_SERIAL_999"
        jpg = make_jpeg(24, 18, exif_payload=secret_exif, comment=secret_com)
        cleaned_jpg, mime, w, h = fm.validate_image_bytes(jpg, claimed_mime="image/jpeg")
        self.assertEqual((mime, w, h), ("image/jpeg", 24, 18))
        self.assertNotIn(b"GPS_LAT_31_2304_SECRET", cleaned_jpg)
        self.assertNotIn(b"Exif", cleaned_jpg)
        self.assertNotIn(b"PRIVATE_CAMERA_SERIAL_999", cleaned_jpg)
        self.assertTrue(cleaned_jpg.startswith(b"\xff\xd8"))
        self.assertTrue(cleaned_jpg.endswith(b"\xff\xd9"))

        # PNG with tEXt and eXIf chunks must be stripped cleanly.
        png = make_png(
            4,
            3,
            extra_chunks=[
                (b"tEXt", b"Author\x00SecretLocation"),
                (b"eXIf", b"MM\x00\x2aGPS_SECRET"),
            ],
        )
        cleaned_png, pmime, pw, ph = fm.validate_image_bytes(png, claimed_mime="image/png")
        self.assertEqual((pmime, pw, ph), ("image/png", 4, 3))
        self.assertNotIn(b"SecretLocation", cleaned_png)
        self.assertNotIn(b"GPS_SECRET", cleaned_png)

        # WebP with EXIF chunk stripped cleanly.
        webp = make_webp(10, 8, exif_payload=b"Exif\x00\x00WEBP_GPS_SECRET")
        cleaned_webp, wmime, ww, wh = fm.validate_image_bytes(webp, claimed_mime="image/webp")
        self.assertEqual((wmime, ww, wh), ("image/webp", 10, 8))
        self.assertNotIn(b"WEBP_GPS_SECRET", cleaned_webp)

    def test_audio_validation_formats(self) -> None:
        cases = [
            (make_wav(), "audio/wav"),
            (make_mp4_audio(), "audio/mp4"),
            (make_webm_audio(), "audio/webm"),
            (make_ogg_audio(), "audio/ogg"),
            (make_mp3_audio(), "audio/mpeg"),
        ]
        for payload, expected_mime in cases:
            raw, mime = fm.validate_audio_bytes(payload)
            self.assertEqual(mime, expected_mime)
            self.assertEqual(raw, payload)

    def test_reject_svg_html_script_oversized_and_corrupt_media(self) -> None:
        bad_images = [
            b'<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"></svg>',
            b"<html><body><script>alert(1)</script></body></html>",
            b'<?xml version="1.0"?><svg></svg>',
            b"",
            b"not an image at all",
            make_png() + b"<script>alert(1)</script>",  # PNG + HTML polyglot
            make_jpeg() + b"trailing",
            make_png()[:-4] + b"\x00\x00\x00\x00",  # bad CRC
            b"\x89PNG\r\n\x1a\n" + b"\x00" * (fm.MAX_IMAGE_BYTES + 1),
        ]
        for bad in bad_images:
            with self.assertRaises(fm.ValidationError):
                fm.validate_image_bytes(bad)

        with self.assertRaises(fm.ValidationError):
            fm.validate_image_bytes(make_png(), claimed_mime="image/svg+xml")

        bad_audio = [
            b"",
            b"<script>alert(1)</script>",
            b"plain text pretending to be wav",
            b"RIFF\x00\x00\x00\x00AVI ",
            make_wav() + b"\x00" * (fm.MAX_AUDIO_BYTES + 1),
        ]
        for bad in bad_audio:
            with self.assertRaises(fm.ValidationError):
                fm.validate_audio_bytes(bad)

        with self.assertRaises(fm.ValidationError):
            fm.validate_audio_bytes(make_wav(), claimed_mime="text/html")

    def test_sanitize_strokes_validation(self) -> None:
        clean = fm.sanitize_strokes(RIBBON_STROKES)
        self.assertEqual(clean[0]["color"], "#ee5555")
        self.assertEqual(clean[0]["points"], [[0.25, 0.48], [0.75, 0.48]])

        invalid_inputs = [
            [],
            "not json",
            '[{"color":"#fff","width":0.02,"points":[[0.1,0.1]]}]<script>alert(1)</script>',
            [{"color": "red", "width": 0.02, "points": [[0.1, 0.1]]}],
            [{"color": "#112233", "width": 0.02, "points": [[1.5, 0.1]]}],
            [{"color": "#112233", "width": 0.02, "points": [[-0.01, 0.1]]}],
            [{"color": "#112233", "width": 0.02, "points": [[True, 0.1]]}],
            [{"color": "#112233", "width": float("nan"), "points": [[0.1, 0.1]]}],
            [{"color": "#112233", "width": 0.02, "points": [[0.1, 0.1]], "onload": "x"}],
            [{"color": "#112233", "width": 0.02, "points": [[0.1, 0.1]]}] * (fm.MAX_STROKES + 1),
            [{"color": "#112233", "width": 0.02, "points": [[0.1, 0.1]] * (fm.MAX_POINTS_PER_STROKE + 1)}],
        ]
        for bad in invalid_inputs:
            with self.assertRaises(fm.ValidationError):
                fm.sanitize_strokes(bad)

    def test_storage_strips_exif_hides_paths_and_cleans_orphans(self) -> None:
        jpg = make_jpeg(20, 10, exif_payload=b"Exif\x00\x00HOME_GPS_SECRET")
        with self.tx() as db:
            meta = fm.store_media_asset(
                db, self.media_dir, self.xiaoman, "challenge_photo", jpg, now=1000.0
            )
            self.assertNotIn("storage_ref", meta)
            self.assertNotIn("path", meta)
            disk_files = list(self.media_dir.iterdir())
            self.assertEqual(len(disk_files), 1)
            self.assertNotIn(b"HOME_GPS_SECRET", disk_files[0].read_bytes())

            # Create an orphan file and verify cleanup_orphan_media removes only the orphan.
            orphan = self.media_dir / "abandoned.tmp"
            orphan.write_bytes(b"orphan")
            removed = fm.cleanup_orphan_media(db, self.media_dir)
            self.assertEqual(removed, 1)
            self.assertFalse(orphan.exists())
            self.assertTrue(disk_files[0].exists())

    def test_store_media_asset_rolls_back_file_on_db_error(self) -> None:
        with self.tx() as db:
            db.execute(
                """CREATE TEMP TRIGGER fail_asset_insert
                   BEFORE INSERT ON media_assets
                   BEGIN SELECT RAISE(ABORT, 'simulated db failure'); END"""
            )
            with self.assertRaises(sqlite3.IntegrityError):
                fm.store_media_asset(
                    db, self.media_dir, self.xiaoman, "sound_photo", make_wav(), now=1000.0
                )
        # No orphan binary or .tmp file left on disk.
        files = list(self.media_dir.iterdir()) if self.media_dir.exists() else []
        self.assertEqual(files, [])


# ---------------------------------------------------------------------------
# 3. B2: Hat Co-Creation Tests
# ---------------------------------------------------------------------------


class B2CoCreationTests(_BaseMediaTestCase):
    def test_hat_co_creation_attribution_and_revocation_cascade(self) -> None:
        with self.tx() as db:
            # Xiaoman creates original hat v1 (with preview image).
            v1 = fm.create_hat_creation(
                db,
                self.media_dir,
                self.xiaoman,
                "小太阳草帽",
                SAMPLE_STROKES,
                preview_image_bytes=make_png(8, 8),
                now=1000.0,
            )
            cid = v1["creation_id"]
            v1_id = v1["version_id"]

            # Grandma and Dad cannot see v1 before being granted.
            self.assertEqual(fm.list_visible_creations(db, self.grandma, now=1001.0), [])
            self.assertEqual(fm.list_visible_creations(db, self.dad, now=1001.0), [])
            with self.assertRaises(fm.PermissionDeniedError):
                fm.authorize_media_read(db, self.media_dir, self.grandma, v1["asset_id"], now=1001.0)

            # Xiaoman shares with Grandma (view + remix + attribution).
            fm.share_creation(
                db,
                self.xiaoman,
                cid,
                self.grandma["id"],
                allow_remix=True,
                allow_attribution=True,
                now=1002.0,
            )

            # Dad cannot collaborate without remix grant.
            with self.assertRaises(fm.PermissionDeniedError):
                fm.collaborate_creation(
                    db, self.media_dir, self.dad, cid, v1_id, strokes=RIBBON_STROKES, now=1003.0
                )

            # Grandma adds a ribbon layer -> v2 (original v1 stays untouched!).
            v2 = fm.collaborate_creation(
                db,
                self.media_dir,
                self.grandma,
                cid,
                v1_id,
                strokes=RIBBON_STROKES,
                name="丝带小太阳草帽",
                preview_image_bytes=make_png(8, 8),
                show_attribution=True,
                now=1004.0,
            )
            v2_id = v2["version_id"]
            self.assertTrue(v2["is_co_created"])
            self.assertEqual(len(v2["layers"]), 2)
            self.assertEqual(len(v2["merged_strokes"]), 2)

            # Verify original v1 strokes in DB were NEVER modified by Grandma.
            orig_row = db.execute("SELECT strokes_json FROM creation_versions WHERE id=?", (v1_id,)).fetchone()
            self.assertEqual(json.loads(orig_row["strokes_json"]), fm.sanitize_strokes(SAMPLE_STROKES))

            # Dad STILL cannot see v1 or v2 until explicitly granted!
            self.assertEqual(fm.list_visible_creations(db, self.dad, now=1005.0), [])
            with self.assertRaises(fm.PermissionDeniedError):
                fm.get_hat_provenance_for_model(db, self.dad, version_id=v2_id, now=1005.0)
            with self.assertRaises(fm.PermissionDeniedError):
                fm.authorize_media_read(db, self.media_dir, self.dad, v2["asset_id"], now=1005.0)
            with self.assertRaises(fm.PermissionDeniedError):
                fm.equip_room_item(db, self.dad, "hat", "creation_version", v2_id, now=1005.0)

            # Xiaoman grants Dad view-only WITH attribution on v2.
            fm.share_creation(
                db,
                self.xiaoman,
                cid,
                self.dad["id"],
                allow_remix=False,
                allow_attribution=True,
                version_id=v2_id,
                now=1006.0,
            )
            dad_visible = fm.list_visible_creations(db, self.dad, now=1007.0)
            self.assertEqual([x["version_id"] for x in dad_visible], [v2_id])

            # Grandma and Dad both equip v2; Dad inspects structured provenance for model.
            fm.equip_room_item(db, self.grandma, "hat", "creation_version", v2_id, now=1007.0)
            fm.equip_room_item(db, self.dad, "hat", "creation_version", v2_id, now=1007.0)
            prov = fm.get_hat_provenance_for_model(db, self.dad, now=1007.0)
            self.assertIsNotNone(prov)
            assert prov is not None
            self.assertEqual(prov["hat_name"], "丝带小太阳草帽")
            self.assertEqual(prov["visible_authors"], ["小满", "王奶奶"])
            self.assertTrue(prov["is_co_created"])
            self.assertEqual(
                fm.authorize_media_read(db, self.media_dir, self.dad, v2["asset_id"], now=1007.0)["mime"],
                "image/png",
            )

            # If Xiaoman re-shares to Dad with allow_attribution=False, author names disappear!
            fm.share_creation(
                db,
                self.xiaoman,
                cid,
                self.dad["id"],
                allow_remix=False,
                allow_attribution=False,
                version_id=v2_id,
                now=1008.0,
            )
            prov_no_attr = fm.get_hat_provenance_for_model(db, self.dad, now=1008.0)
            assert prov_no_attr is not None
            self.assertEqual(prov_no_attr["visible_authors"], [])
            for layer in prov_no_attr["layers"]:
                self.assertFalse(layer["attribution_allowed"])
                self.assertNotIn("author_name", layer)

            # Xiaoman revokes Grandma's share/remix grant!
            rev = fm.revoke_creation_grant(
                db, self.media_dir, self.xiaoman, cid, target_id=self.grandma["id"], now=1010.0
            )
            self.assertIn(v2_id, rev["revoked_versions"])

            # Grandma AND Dad immediately lose access to dependent v2 and equipped hats reset!
            self.assertEqual(fm.list_visible_creations(db, self.grandma, now=1011.0), [])
            self.assertEqual(fm.list_visible_creations(db, self.dad, now=1011.0), [])
            self.assertIsNone(fm.list_room_items(db, self.grandma, now=1011.0)["equipped_hat"])
            self.assertIsNone(fm.list_room_items(db, self.dad, now=1011.0)["equipped_hat"])
            self.assertIsNone(fm.get_hat_provenance_for_model(db, self.dad, now=1011.0))
            with self.assertRaises(fm.PermissionDeniedError):
                fm.authorize_media_read(db, self.media_dir, self.dad, v2["asset_id"], now=1011.0)
            with self.assertRaises(fm.PermissionDeniedError):
                fm.authorize_media_read(db, self.media_dir, self.grandma, v1["asset_id"], now=1011.0)

            # Xiaoman's original v1 remains intact and readable/equippable by Xiaoman!
            xm_visible = fm.list_visible_creations(db, self.xiaoman, now=1011.0)
            self.assertEqual([x["version_id"] for x in xm_visible], [v1_id])
            fm.equip_room_item(db, self.xiaoman, "hat", "creation_version", v1_id, now=1011.0)
            xm_prov = fm.get_hat_provenance_for_model(db, self.xiaoman, now=1011.0)
            assert xm_prov is not None
            self.assertEqual(xm_prov["version_id"], v1_id)
            self.assertEqual(xm_prov["visible_authors"], ["小满"])
            self.assertEqual(
                fm.authorize_media_read(db, self.media_dir, self.xiaoman, v1["asset_id"], now=1011.0)["mime"],
                "image/png",
            )

    def test_decline_expiry_and_collaborator_self_delete(self) -> None:
        with self.tx() as db:
            v1 = fm.create_hat_creation(db, self.media_dir, self.xiaoman, "蓝星星帽", SAMPLE_STROKES, now=100.0)
            cid = v1["creation_id"]
            v1_id = v1["version_id"]

            # Grandma declines invite -> remix revoked.
            fm.share_creation(db, self.xiaoman, cid, self.grandma["id"], allow_remix=True, now=101.0)
            dec = fm.collaborate_creation(db, self.media_dir, self.grandma, cid, v1_id, decline=True, now=102.0)
            self.assertEqual(dec["status"], "declined")
            with self.assertRaises(fm.PermissionDeniedError):
                fm.collaborate_creation(db, self.media_dir, self.grandma, cid, v1_id, strokes=RIBBON_STROKES, now=103.0)

            # Expiring grant to Dad automatically hides creation & drops equipped hat at expiry.
            fm.share_creation(db, self.xiaoman, cid, self.dad["id"], allow_remix=True, expires=200.0, now=105.0)
            v2 = fm.collaborate_creation(db, self.media_dir, self.dad, cid, v1_id, strokes=RIBBON_STROKES, now=110.0)
            fm.equip_room_item(db, self.dad, "hat", "creation_version", v2["version_id"], now=110.0)
            self.assertIsNotNone(fm.list_room_items(db, self.dad, now=199.0)["equipped_hat"])
            # At t=200.0 grant expired -> auto-dropped and hidden!
            self.assertIsNone(fm.list_room_items(db, self.dad, now=200.0)["equipped_hat"])
            self.assertEqual(fm.list_visible_creations(db, self.dad, now=200.0), [])

            # Collaborator deleting own version leaves original intact.
            fm.share_creation(db, self.xiaoman, cid, self.dad["id"], allow_remix=True, now=205.0)
            v3 = fm.collaborate_creation(db, self.media_dir, self.dad, cid, v1_id, strokes=RIBBON_STROKES, now=206.0)
            fm.delete_creation_version(db, self.media_dir, self.dad, v3["version_id"], now=207.0)
            self.assertEqual([x["version_id"] for x in fm.list_visible_creations(db, self.xiaoman, now=208.0)], [v1_id])
            # Collaborating on a revoked parent raises ConflictError (409).
            with self.assertRaises(fm.ConflictError):
                fm.collaborate_creation(
                    db, self.media_dir, self.dad, cid, v3["version_id"], strokes=RIBBON_STROKES, now=209.0
                )

    def test_collaborator_opt_out_attribution_and_downgrade_cascade(self) -> None:
        with self.tx() as db:
            v1 = fm.create_hat_creation(db, self.media_dir, self.xiaoman, "彩虹帽", SAMPLE_STROKES, now=100.0)
            cid = v1["creation_id"]
            v1_id = v1["version_id"]
            fm.share_creation(db, self.xiaoman, cid, self.grandma["id"], allow_remix=True, now=101.0)
            # Grandma opts out of attribution on her layer.
            v2 = fm.collaborate_creation(
                db,
                self.media_dir,
                self.grandma,
                cid,
                v1_id,
                strokes=RIBBON_STROKES,
                show_attribution=False,
                now=102.0,
            )
            fm.share_creation(
                db, self.xiaoman, cid, self.dad["id"], allow_remix=False, allow_attribution=True, version_id=v2["version_id"], now=103.0
            )
            prov = fm.get_hat_provenance_for_model(db, self.dad, version_id=v2["version_id"], now=104.0)
            assert prov is not None
            self.assertEqual(prov["visible_authors"], ["小满"])
            self.assertTrue(prov["layers"][0]["attribution_allowed"])
            self.assertFalse(prov["layers"][1]["attribution_allowed"])
            self.assertNotIn("author_name", prov["layers"][1])

            # Downgrading Grandma from allow_remix=True to allow_remix=False cascades revocation to v2.
            fm.share_creation(db, self.xiaoman, cid, self.grandma["id"], allow_remix=False, now=105.0)
            self.assertEqual(fm.list_visible_creations(db, self.dad, now=106.0), [])
            self.assertEqual([x["version_id"] for x in fm.list_visible_creations(db, self.grandma, now=106.0)], [v1_id])


# ---------------------------------------------------------------------------
# 4. B3: Room Items, Feeding, Sound Photos & Usage Feedback Tests
# ---------------------------------------------------------------------------


class B3RoomAndSoundPhotoTests(_BaseMediaTestCase):
    def test_feeding_has_no_streak_penalty_after_long_absence(self) -> None:
        with self.tx() as db:
            f1 = fm.feed_bun(db, self.xiaoman, food_name="小奶黄酥", now=1000.0)
            self.assertEqual(f1["feed_count"], 1)
            self.assertFalse(f1["sick"])
            self.assertEqual(f1["penalty"], 0)
            # Jump clock forward 60 days -> no guilt, no sickness, no deduction!
            f2 = fm.feed_bun(db, self.xiaoman, food_name="桂花糕", now=1000.0 + 60 * 86400)
            self.assertEqual(f2["feed_count"], 2)
            self.assertFalse(f2["sick"])
            self.assertEqual(f2["penalty"], 0)

    def test_sound_photos_usage_feedback_and_revocation(self) -> None:
        with self.tx() as db:
            # Two teachers: Grandma & Dad each create a real audio sound photo.
            sp_grandma = fm.create_sound_photo(
                db,
                self.media_dir,
                self.grandma,
                title="院子里的知了",
                clue="夏天树上唱不停",
                answer="蝉",
                story="小时候傍晚在老槐树下乘凉总能听见。",
                audio_bytes=make_wav(),
                duration_ms=3200,
                now=1000.0,
            )
            sp_dad = fm.create_sound_photo(
                db,
                self.media_dir,
                self.dad,
                title="厨房烧水壶",
                clue="水开了会吹口哨",
                answer="水壶",
                story="周末早上泡茶的声音。",
                audio_bytes=make_mp4_audio(),
                duration_ms=2500,
                now=1001.0,
            )
            self.assertEqual(sp_grandma["kind"], "audio_sound_photo")

            # Before sharing, Xiaoman cannot list, place, play, or read audio.
            self.assertEqual(fm.list_sound_photos(db, self.xiaoman, now=1002.0), [])
            with self.assertRaises(fm.PermissionDeniedError):
                fm.play_sound_photo(db, self.media_dir, self.xiaoman, sp_grandma["id"], now=1002.0)
            with self.assertRaises(fm.PermissionDeniedError):
                fm.authorize_media_read(db, self.media_dir, self.xiaoman, sp_grandma["asset_id"], now=1002.0)
            with self.assertRaises(fm.PermissionDeniedError):
                fm.equip_room_item(db, self.xiaoman, "shelf", "sound_photo", sp_grandma["id"], now=1002.0)

            # No fabricated usage feedback before any real usage!
            self.assertEqual(fm.list_usage_feedback(db, self.grandma, now=1002.0), [])
            self.assertEqual(fm.list_usage_feedback(db, self.dad, now=1002.0), [])

            # Both teachers share to Xiaoman.
            fm.share_sound_photo(db, self.grandma, sp_grandma["id"], self.xiaoman["id"], now=1003.0)
            fm.share_sound_photo(db, self.dad, sp_dad["id"], self.xiaoman["id"], now=1003.0)

            # Xiaoman places Grandma's sound photo on shelf and plays ONLY Grandma's sound photo.
            fm.equip_room_item(db, self.xiaoman, "shelf", "sound_photo", sp_grandma["id"], now=1004.0)
            xm_list = fm.list_sound_photos(db, self.xiaoman, now=1004.0)
            self.assertEqual(len(xm_list), 2)
            # Non-owner list does not leak answer before guessing/reveal.
            self.assertNotIn("answer", xm_list[0])

            play_wrong = fm.play_sound_photo(
                db, self.media_dir, self.xiaoman, sp_grandma["id"], guess="小鸟秘密私聊词", now=1005.0
            )
            self.assertFalse(play_wrong["matched"])
            self.assertIsNone(play_wrong["answer"])
            self.assertTrue(play_wrong["usage_recorded"])

            play_right = fm.play_sound_photo(
                db, self.media_dir, self.xiaoman, sp_grandma["id"], guess="蝉", now=1006.0
            )
            self.assertTrue(play_right["matched"])
            self.assertEqual(play_right["answer"], "蝉")
            self.assertIn("老槐树", play_right["story"])

            # Grandma gets non-leaking real usage feedback; Dad gets none (unused); Xiaoman sees none.
            g_fb = fm.list_usage_feedback(db, self.grandma, now=1007.0)
            self.assertGreaterEqual(len(g_fb), 1)
            self.assertIn("派上用场", g_fb[0]["summary"])
            self.assertNotIn("小满", g_fb[0]["summary"])
            self.assertNotIn("小鸟秘密私聊词", g_fb[0]["summary"])
            self.assertNotIn("actor", g_fb[0])
            self.assertEqual(fm.list_usage_feedback(db, self.dad, now=1007.0), [])
            self.assertEqual(fm.list_usage_feedback(db, self.xiaoman, now=1007.0), [])

            # Xiaoman cannot acknowledge Grandma's feedback; Grandma can.
            with self.assertRaises(fm.PermissionDeniedError):
                fm.acknowledge_usage_feedback(db, self.xiaoman, g_fb[0]["id"])
            for ev in g_fb:
                fm.acknowledge_usage_feedback(db, self.grandma, ev["id"])
            self.assertEqual(fm.list_usage_feedback(db, self.grandma, now=1008.0), [])

            # Grandma revokes Xiaoman's access -> playback, media read, and shelf item stop immediately!
            fm.revoke_sound_photo(
                db, self.media_dir, self.grandma, sp_grandma["id"], target_id=self.xiaoman["id"], now=1009.0
            )
            with self.assertRaises(fm.PermissionDeniedError):
                fm.play_sound_photo(db, self.media_dir, self.xiaoman, sp_grandma["id"], now=1010.0)
            with self.assertRaises(fm.PermissionDeniedError):
                fm.authorize_media_read(db, self.media_dir, self.xiaoman, sp_grandma["asset_id"], now=1010.0)
            self.assertEqual(
                [x for x in fm.list_room_items(db, self.xiaoman, now=1010.0)["items"] if x["slot"] == "shelf"],
                [],
            )

            # Owner can still access until full revocation; full revocation removes asset too.
            self.assertEqual(
                fm.authorize_media_read(db, self.media_dir, self.grandma, sp_grandma["asset_id"], now=1010.0)["mime"],
                "audio/wav",
            )
            # Playing own sound photo reveals story without fabricating self-usage feedback.
            own_play = fm.play_sound_photo(db, self.media_dir, self.grandma, sp_grandma["id"], now=1010.5)
            self.assertFalse(own_play["usage_recorded"])
            self.assertEqual(own_play["answer"], "蝉")
            self.assertEqual(fm.list_usage_feedback(db, self.grandma, now=1010.5), [])

            fm.revoke_sound_photo(db, self.media_dir, self.grandma, sp_grandma["id"], now=1011.0)
            with self.assertRaises(fm.PermissionDeniedError):
                fm.authorize_media_read(db, self.media_dir, self.grandma, sp_grandma["asset_id"], now=1012.0)

    def test_sound_photo_grant_expiry_and_unequip_isolation(self) -> None:
        with self.tx() as db:
            sp = fm.create_sound_photo(
                db, self.media_dir, self.dad, "雨滴声", "滴答滴答", "下雨", "阳台听雨", make_wav(), now=100.0
            )
            fm.share_sound_photo(db, self.dad, sp["id"], self.xiaoman["id"], expires=200.0, now=101.0)
            fm.equip_room_item(db, self.dad, "shelf", "sound_photo", sp["id"], now=102.0)
            fm.equip_room_item(db, self.xiaoman, "shelf", "sound_photo", sp["id"], now=102.0)

            # Xiaoman unequipping shelf does NOT affect Dad's shelf.
            fm.unequip_room_item(db, self.xiaoman, "shelf")
            self.assertEqual(len(fm.list_room_items(db, self.dad, now=150.0)["items"]), 1)

            # Re-equip before expiry, then expire at t=200.0.
            fm.equip_room_item(db, self.xiaoman, "shelf", "sound_photo", sp["id"], now=150.0)
            self.assertEqual(len(fm.list_room_items(db, self.xiaoman, now=199.0)["items"]), 1)
            self.assertEqual(fm.list_room_items(db, self.xiaoman, now=200.0)["items"], [])
            with self.assertRaises(fm.PermissionDeniedError):
                fm.play_sound_photo(db, self.media_dir, self.xiaoman, sp["id"], now=200.0)

    def test_existing_grants_skill_usage_and_room_item_pruning(self) -> None:
        # Teach a skill via legacy mobile API, equip it, use it, then unteach it.
        with TestClient(self.mobile_app, headers={"X-NHB": "1"}) as client:
            client.post("/api", json={"role": 1, "action": "talk", "text": "教给全家：声音照片", "event": "g1"})

        with self.tx() as db:
            grant_row = db.execute(
                "SELECT version FROM grants WHERE owner=? AND target=? AND active=1 ORDER BY version DESC LIMIT 1",
                (self.grandma["id"], self.xiaoman["id"]),
            ).fetchone()
            self.assertIsNotNone(grant_row)
            ver = int(grant_row["version"])

            fm.equip_room_item(db, self.xiaoman, "shelf", "learned_skill", str(ver), now=1000.0)
            res = fm.record_skill_usage(db, self.xiaoman, ver, now=1001.0)
            self.assertTrue(res["recorded"])
            fb = fm.list_usage_feedback(db, self.grandma, now=1002.0)
            self.assertEqual(len(fb), 1)
            self.assertIn("派上用场", fb[0]["summary"])
            self.assertNotIn("小满", fb[0]["summary"])

            # Unteaching deactivates grant -> skill usage denied and shelf item auto-pruned.
            db.execute("UPDATE grants SET active=0 WHERE owner=? AND purpose='game'", (self.grandma["id"],))
            with self.assertRaises(fm.PermissionDeniedError):
                fm.record_skill_usage(db, self.xiaoman, ver, now=1003.0)
            room = fm.list_room_items(db, self.xiaoman, now=1003.0)
            self.assertEqual(room["items"], [])
            self.assertEqual(room["pruned_count"], 1)


# ---------------------------------------------------------------------------
# 5. C1: Time-Capsule Voice/Text Pockets Tests
# ---------------------------------------------------------------------------


class C1PocketTests(_BaseMediaTestCase):
    def test_time_pocket_clock_lock_media_guard_and_reply(self) -> None:
        wav = make_wav(b"\x01\x02" * 20)
        with self.tx() as db:
            p = fm.create_pocket(
                db,
                self.media_dir,
                self.dad,
                self.xiaoman["id"],
                "明天上台前再打开",
                text_body="小满加油，慢慢深呼吸！",
                audio_bytes=wav,
                duration_ms=4000,
                open_mode="time",
                unlock_at=2000.0,
                sender_tz="Asia/Shanghai",
                now=1000.0,
            )
            pid = p["id"]
            # Must NEVER leak into legacy family album or memories.
            self.assertEqual(db.execute("SELECT COUNT(*) FROM album").fetchone()[0], 0)
            self.assertEqual(db.execute("SELECT COUNT(*) FROM memories").fetchone()[0], 0)

            asset_id = db.execute("SELECT asset_id FROM pockets WHERE id=?", (pid,)).fetchone()["asset_id"]
            self.assertIsNotNone(asset_id)

            # Before unlock_at: inbox hides text_body & asset_id; open_pocket & media read DENIED!
            inbox_before = fm.list_pockets(db, self.xiaoman, now=1999.9)["inbox"]
            self.assertEqual(len(inbox_before), 1)
            self.assertEqual(inbox_before[0]["state"], "locked")
            self.assertFalse(inbox_before[0]["can_open"])
            self.assertNotIn("text_body", inbox_before[0])
            self.assertNotIn("asset_id", inbox_before[0])

            with self.assertRaises(fm.LockedError) as ctx_open:
                fm.open_pocket(db, self.media_dir, self.xiaoman, pid, now=1999.9)
            self.assertEqual(ctx_open.exception.status_code, 403)
            self.assertEqual(ctx_open.exception.code, "locked")

            with self.assertRaises(fm.LockedError) as ctx_media:
                fm.authorize_media_read(db, self.media_dir, self.xiaoman, asset_id, now=1999.9)
            self.assertEqual(ctx_media.exception.status_code, 403)

            # At exact unlock_at (2000.0): still sealed until opened via open_pocket.
            inbox_ready = fm.list_pockets(db, self.xiaoman, now=2000.0)["inbox"]
            self.assertEqual(inbox_ready[0]["state"], "ready")
            self.assertTrue(inbox_ready[0]["can_open"])
            self.assertNotIn("text_body", inbox_ready[0])
            with self.assertRaises(fm.LockedError):
                fm.authorize_media_read(db, self.media_dir, self.xiaoman, asset_id, now=2000.0)

            # Third party (Grandma) ALWAYS denied even at unlock_at.
            with self.assertRaises(fm.PermissionDeniedError):
                fm.open_pocket(db, self.media_dir, self.grandma, pid, now=2000.0)
            with self.assertRaises(fm.PermissionDeniedError):
                fm.authorize_media_read(db, self.media_dir, self.grandma, asset_id, now=2000.0)

            # Recipient unlocks at exact unlock_at!
            opened = fm.open_pocket(db, self.media_dir, self.xiaoman, pid, now=2000.0)
            self.assertEqual(opened["status"], "opened")
            self.assertEqual(opened["text_body"], "小满加油，慢慢深呼吸！")
            self.assertEqual(opened["asset_id"], asset_id)

            # Idempotent repeated open keeps original opened_at.
            opened_again = fm.open_pocket(db, self.media_dir, self.xiaoman, pid, now=2010.0)
            self.assertEqual(opened_again["opened_at"], 2000.0)

            # Authorized audio read now succeeds for recipient and still denies third party.
            media = fm.authorize_media_read(db, self.media_dir, self.xiaoman, asset_id, now=2000.0)
            self.assertEqual(media["data"], wav)
            with self.assertRaises(fm.PermissionDeniedError):
                fm.authorize_media_read(db, self.media_dir, self.grandma, asset_id, now=2000.0)

            # Mark played & create independent reply pocket.
            played = fm.mark_pocket_played(db, self.xiaoman, pid, now=2020.0)
            self.assertEqual(played["status"], "played")

            reply = fm.reply_to_pocket(
                db,
                self.media_dir,
                self.xiaoman,
                pid,
                "后来我上台没紧张！",
                text_body="谢谢爸爸，我顺利唱完啦。",
                now=2030.0,
            )
            self.assertNotEqual(reply["id"], pid)
            self.assertEqual(reply["reply_to_id"], pid)
            self.assertEqual(reply["recipient"], self.dad["id"])

            dad_view = fm.list_pockets(db, self.dad, now=2031.0)
            self.assertEqual(dad_view["sent"][0]["status"], "replied")
            self.assertEqual(len(dad_view["inbox"]), 1)
            self.assertEqual(dad_view["inbox"][0]["id"], reply["id"])

    def test_situation_pocket_never_leaks_help_seeking_to_sender(self) -> None:
        wav = make_wav(b"\x05\x06" * 16)
        with self.tx() as db:
            p = fm.create_pocket(
                db,
                self.media_dir,
                self.dad,
                self.xiaoman["id"],
                "需要勇气时打开",
                text_body="爸爸一直相信你。",
                audio_bytes=wav,
                open_mode="situation",
                situation_key="courage",
                now=1000.0,
            )
            pid = p["id"]
            asset_id = db.execute("SELECT asset_id FROM pockets WHERE id=?", (pid,)).fetchone()["asset_id"]

            # Wrong or missing situation key is blocked, and generic media read is blocked.
            with self.assertRaises(fm.LockedError):
                fm.open_pocket(db, self.media_dir, self.xiaoman, pid, now=1001.0)
            with self.assertRaises(fm.LockedError):
                fm.open_pocket(db, self.media_dir, self.xiaoman, pid, trigger_situation="bedtime", now=1001.0)
            with self.assertRaises(fm.LockedError):
                fm.authorize_media_read(db, self.media_dir, self.xiaoman, asset_id, now=1001.0)

            # Matching situation key unlocks for Xiaoman.
            opened = fm.open_pocket(db, self.media_dir, self.xiaoman, pid, trigger_situation="courage", now=1005.0)
            self.assertEqual(opened["text_body"], "爸爸一直相信你。")
            fm.mark_pocket_played(db, self.xiaoman, pid, now=1006.0)
            self.assertEqual(
                fm.authorize_media_read(db, self.media_dir, self.xiaoman, asset_id, now=1006.0)["data"],
                wav,
            )

            # CRITICAL: Sender MUST NOT see opened/played status on situation pocket!
            dad_sent = fm.list_pockets(db, self.dad, now=1007.0)["sent"]
            self.assertEqual(dad_sent[0]["status"], "sealed")
            self.assertIsNone(dad_sent[0]["opened_at"])
            self.assertIsNone(dad_sent[0]["played_at"])

            # Only after explicit independent reply does sender see "replied".
            fm.reply_to_pocket(
                db, self.media_dir, self.xiaoman, pid, "谢谢爸爸", text_body="听完好多了。", now=1010.0
            )
            dad_sent_after = fm.list_pockets(db, self.dad, now=1011.0)["sent"]
            self.assertEqual(dad_sent_after[0]["status"], "replied")

    def test_pocket_sender_revoke_and_recipient_decline_hide(self) -> None:
        with self.tx() as db:
            # 1) Sender revokes an already-opened audio pocket -> recipient immediately loses access.
            p1 = fm.create_pocket(
                db,
                self.media_dir,
                self.grandma,
                self.xiaoman["id"],
                "睡前摇篮曲",
                audio_bytes=make_wav(),
                open_mode="time",
                unlock_at=1000.0,
                now=1000.0,
            )
            opened = fm.open_pocket(db, self.media_dir, self.xiaoman, p1["id"], now=1000.0)
            asset_id = opened["asset_id"]
            self.assertEqual(
                fm.authorize_media_read(db, self.media_dir, self.xiaoman, asset_id, now=1001.0)["mime"],
                "audio/wav",
            )
            # Recipient cannot revoke sender's pocket.
            with self.assertRaises(fm.PermissionDeniedError):
                fm.revoke_pocket(db, self.media_dir, self.xiaoman, p1["id"], now=1002.0)

            fm.revoke_pocket(db, self.media_dir, self.grandma, p1["id"], now=1003.0)
            self.assertEqual(fm.list_pockets(db, self.xiaoman, now=1004.0)["inbox"], [])
            with self.assertRaises(fm.PermissionDeniedError):
                fm.open_pocket(db, self.media_dir, self.xiaoman, p1["id"], now=1004.0)
            with self.assertRaises(fm.PermissionDeniedError):
                fm.authorize_media_read(db, self.media_dir, self.xiaoman, asset_id, now=1004.0)

            # 2) Recipient declines/hides a pocket privately.
            p2 = fm.create_pocket(
                db,
                self.media_dir,
                self.dad,
                self.xiaoman["id"],
                "晚安小纸条",
                text_body="早点睡呀",
                audio_bytes=make_mp4_audio(),
                open_mode="time",
                unlock_at=1000.0,
                now=1005.0,
            )
            p2_asset = db.execute("SELECT asset_id FROM pockets WHERE id=?", (p2["id"],)).fetchone()["asset_id"]
            fm.decline_or_hide_pocket(db, self.xiaoman, p2["id"], action="decline", now=1006.0)
            self.assertEqual(fm.list_pockets(db, self.xiaoman, now=1007.0)["inbox"], [])
            with self.assertRaises(fm.PermissionDeniedError):
                fm.open_pocket(db, self.media_dir, self.xiaoman, p2["id"], now=1007.0)
            with self.assertRaises(fm.PermissionDeniedError):
                fm.authorize_media_read(db, self.media_dir, self.xiaoman, p2_asset, now=1007.0)
            # Sender does not see "declined".
            self.assertEqual(fm.list_pockets(db, self.dad, now=1007.0)["sent"][0]["status"], "sealed")

    def test_pocket_validation_and_independent_reply_survives_original_revoke(self) -> None:
        with self.tx() as db:
            with self.assertRaises(fm.ValidationError):
                fm.create_pocket(db, self.media_dir, self.dad, self.xiaoman["id"], "空口袋", unlock_at=1000.0, now=1000.0)
            with self.assertRaises(fm.ValidationError):
                fm.create_pocket(db, self.media_dir, self.dad, self.dad["id"], "给自己", text_body="x", unlock_at=1000.0, now=1000.0)
            with self.assertRaises(fm.ValidationError):
                fm.create_pocket(db, self.media_dir, self.dad, self.xiaoman["id"], "坏情境", text_body="x", open_mode="situation", situation_key="unknown", now=1000.0)
            with self.assertRaises(fm.ValidationError):
                fm.create_pocket(db, self.media_dir, self.dad, self.xiaoman["id"], "坏时区", text_body="x", unlock_at=1000.0, sender_tz="Not/A/Valid/TZ/Format", now=1000.0)

            orig = fm.create_pocket(
                db, self.media_dir, self.dad, self.xiaoman["id"], "打气", text_body="加油", open_mode="time", unlock_at=1000.0, now=1000.0
            )
            # Cannot reply before opening.
            with self.assertRaises(fm.LockedError):
                fm.reply_to_pocket(db, self.media_dir, self.xiaoman, orig["id"], "回复", text_body="谢谢", now=1000.0)
            fm.open_pocket(db, self.media_dir, self.xiaoman, orig["id"], now=1000.0)
            reply = fm.reply_to_pocket(
                db, self.media_dir, self.xiaoman, orig["id"], "后来", text_body="成功了！", audio_bytes=make_wav(), now=1001.0
            )
            # Original sender revoking original pocket cannot revoke Xiaoman's independent reply!
            fm.revoke_pocket(db, self.media_dir, self.dad, orig["id"], now=1002.0)
            with self.assertRaises(fm.PermissionDeniedError):
                fm.revoke_pocket(db, self.media_dir, self.dad, reply["id"], now=1002.0)
            dad_opened_reply = fm.open_pocket(db, self.media_dir, self.dad, reply["id"], now=1002.0)
            self.assertEqual(dad_opened_reply["text_body"], "成功了！")
            self.assertEqual(
                fm.authorize_media_read(db, self.media_dir, self.dad, dad_opened_reply["asset_id"], now=1002.0)["mime"],
                "audio/wav",
            )


# ---------------------------------------------------------------------------
# 6. C2: Family Challenges & Cross-Era Composites Tests
# ---------------------------------------------------------------------------


class C2ChallengeCompositeTests(_BaseMediaTestCase):
    def test_blind_answers_dual_consent_composites_and_revocation(self) -> None:
        with self.tx() as db:
            ch = fm.create_challenge(db, self.grandma, "你小时候最喜欢在哪里玩？", now=1000.0)
            cid = ch["id"]

            # Grandma answers & consents; Xiaoman hasn't answered yet -> hidden for everyone!
            fm.submit_challenge_answer(
                db, self.grandma, cid, "猜小满喜欢公园滑梯", "老屋门口的大槐树下", consent_reveal=True, now=1001.0
            )
            g_detail = fm.get_challenge_detail(db, self.grandma, cid, now=1002.0)
            x_detail = fm.get_challenge_detail(db, self.xiaoman, cid, now=1002.0)
            self.assertFalse(g_detail["revealed"])
            self.assertEqual(g_detail["revealed_answers"], [])
            self.assertFalse(x_detail["revealed"])
            self.assertEqual(x_detail["revealed_answers"], [])

            # Xiaoman answers WITHOUT consenting -> STILL hidden for both!
            fm.submit_challenge_answer(
                db, self.xiaoman, cid, "猜奶奶喜欢小河边", "小区楼下的沙坑", consent_reveal=False, now=1003.0
            )
            self.assertEqual(fm.get_challenge_detail(db, self.grandma, cid, now=1004.0)["revealed_answers"], [])
            self.assertEqual(fm.get_challenge_detail(db, self.xiaoman, cid, now=1004.0)["revealed_answers"], [])

            # Xiaoman consents -> BOTH Grandma & Xiaoman see each other's answers; Dad still sees none!
            fm.submit_challenge_answer(
                db, self.xiaoman, cid, "猜奶奶喜欢小河边", "小区楼下的沙坑", consent_reveal=True, now=1005.0
            )
            g_rev = fm.get_challenge_detail(db, self.grandma, cid, now=1006.0)
            x_rev = fm.get_challenge_detail(db, self.xiaoman, cid, now=1006.0)
            d_rev = fm.get_challenge_detail(db, self.dad, cid, now=1006.0)
            self.assertTrue(g_rev["revealed"])
            self.assertEqual(g_rev["revealed_answers"][0]["answer_text"], "小区楼下的沙坑")
            self.assertTrue(x_rev["revealed"])
            self.assertEqual(x_rev["revealed_answers"][0]["answer_text"], "老屋门口的大槐树下")
            self.assertFalse(d_rev["revealed"])
            self.assertEqual(d_rev["revealed_answers"], [])

            # Photos: Grandma uploads private old photo (allow_reference=False, allow_composite=False).
            p_grandma = fm.upload_challenge_photo(
                db,
                self.media_dir,
                self.grandma,
                cid,
                make_jpeg(20, 20, exif_payload=b"Exif\x00\x00OLD_PHOTO_GPS"),
                age_label="8岁",
                story="那年夏天在门前拍的黑白照。",
                allow_reference=False,
                allow_composite=False,
                now=1010.0,
            )
            p_xiaoman = fm.upload_challenge_photo(
                db,
                self.media_dir,
                self.xiaoman,
                cid,
                make_png(20, 20),
                age_label="8岁",
                story="我在沙坑旁边摆了一样的姿势。",
                allow_reference=False,
                allow_composite=True,
                now=1011.0,
            )

            # Xiaoman cannot see or read Grandma's photo, and cannot compose while allow_composite=False.
            self.assertEqual(
                [p["id"] for p in fm.get_challenge_detail(db, self.xiaoman, cid, now=1012.0)["photos"]],
                [p_xiaoman["id"]],
            )
            with self.assertRaises(fm.PermissionDeniedError):
                fm.authorize_media_read(db, self.media_dir, self.xiaoman, p_grandma["asset_id"], now=1012.0)
            with self.assertRaises(fm.PermissionDeniedError):
                fm.create_or_update_composite(
                    db, self.media_dir, self.xiaoman, cid, p_grandma["id"], p_xiaoman["id"], now=1012.0
                )

            # Grandma grants reference + composite specifically to Xiaoman (NOT Dad).
            fm.grant_challenge_photo_access(
                db,
                self.grandma,
                p_grandma["id"],
                self.xiaoman["id"],
                allow_reference=True,
                allow_composite=True,
                now=1013.0,
            )
            self.assertEqual(
                fm.authorize_media_read(db, self.media_dir, self.xiaoman, p_grandma["asset_id"], now=1014.0)["mime"],
                "image/jpeg",
            )
            with self.assertRaises(fm.PermissionDeniedError):
                fm.authorize_media_read(db, self.media_dir, self.dad, p_grandma["asset_id"], now=1014.0)

            # Grandma proposes composite (left_consent=True, right_consent=False) -> HIDDEN for everyone!
            comp = fm.create_or_update_composite(
                db,
                self.media_dir,
                self.grandma,
                cid,
                p_grandma["id"],
                p_xiaoman["id"],
                composite_image_bytes=make_png(40, 20),
                now=1015.0,
            )
            comp_id = comp["id"]
            comp_asset = db.execute("SELECT asset_id FROM composites WHERE id=?", (comp_id,)).fetchone()["asset_id"]
            self.assertFalse(comp["visible"])
            self.assertEqual(fm.list_visible_composites(db, self.grandma, now=1016.0), [])
            self.assertEqual(fm.list_visible_composites(db, self.xiaoman, now=1016.0), [])
            self.assertEqual(fm.list_visible_composites(db, self.dad, now=1016.0), [])
            for m in (self.grandma, self.xiaoman, self.dad):
                with self.assertRaises(fm.PermissionDeniedError):
                    fm.get_composite(db, m, comp_id, now=1016.0)
                with self.assertRaises(fm.PermissionDeniedError):
                    fm.authorize_media_read(db, self.media_dir, m, comp_asset, now=1016.0)

            # Xiaoman consents -> NOW visible to participants (Grandma & Xiaoman), STILL hidden from Dad!
            consented = fm.consent_composite(db, self.xiaoman, comp_id, consent=True, now=1017.0)
            self.assertTrue(consented["visible"])
            self.assertEqual(consented["scope"], "participants")
            self.assertEqual(len(fm.list_visible_composites(db, self.grandma, now=1018.0)), 1)
            self.assertEqual(len(fm.list_visible_composites(db, self.xiaoman, now=1018.0)), 1)
            self.assertEqual(fm.list_visible_composites(db, self.dad, now=1018.0), [])
            self.assertEqual(
                fm.authorize_media_read(db, self.media_dir, self.grandma, comp_asset, now=1018.0)["mime"],
                "image/png",
            )
            self.assertEqual(
                fm.authorize_media_read(db, self.media_dir, self.xiaoman, comp_asset, now=1018.0)["mime"],
                "image/png",
            )
            with self.assertRaises(fm.PermissionDeniedError):
                fm.authorize_media_read(db, self.media_dir, self.dad, comp_asset, now=1018.0)

            # Expanding to family scope requires SEPARATE dual consent!
            # Only Grandma consents to family scope -> Dad STILL denied!
            fm.consent_composite(db, self.grandma, comp_id, consent=True, family_scope_consent=True, now=1019.0)
            self.assertEqual(fm.list_visible_composites(db, self.dad, now=1020.0), [])
            with self.assertRaises(fm.PermissionDeniedError):
                fm.authorize_media_read(db, self.media_dir, self.dad, comp_asset, now=1020.0)

            # Xiaoman also consents to family scope -> NOW Dad sees composite and can place it on wall!
            expanded = fm.consent_composite(
                db, self.xiaoman, comp_id, consent=True, family_scope_consent=True, now=1021.0
            )
            self.assertEqual(expanded["scope"], "family")
            self.assertEqual(len(fm.list_visible_composites(db, self.dad, now=1022.0)), 1)
            self.assertEqual(
                fm.authorize_media_read(db, self.media_dir, self.dad, comp_asset, now=1022.0)["mime"],
                "image/png",
            )
            fm.equip_room_item(db, self.dad, "wall", "composite", comp_id, now=1022.0)

            # Grandma CANNOT revoke Xiaoman's photo.
            with self.assertRaises(fm.PermissionDeniedError):
                fm.revoke_challenge_photo(db, self.media_dir, self.grandma, p_xiaoman["id"], now=1023.0)

            # Grandma revokes her own photo -> composite IMMEDIATELY hidden/revoked & wall item pruned!
            rev = fm.revoke_challenge_photo(db, self.media_dir, self.grandma, p_grandma["id"], now=1024.0)
            self.assertEqual(rev["revoked_composites"], [comp_id])
            for m in (self.grandma, self.xiaoman, self.dad):
                self.assertEqual(fm.list_visible_composites(db, m, now=1025.0), [])
                with self.assertRaises(fm.PermissionDeniedError):
                    fm.get_composite(db, m, comp_id, now=1025.0)
                with self.assertRaises(fm.PermissionDeniedError):
                    fm.authorize_media_read(db, self.media_dir, m, comp_asset, now=1025.0)
                with self.assertRaises(fm.PermissionDeniedError):
                    fm.authorize_media_read(db, self.media_dir, m, p_grandma["asset_id"], now=1025.0)
            self.assertEqual(fm.list_room_items(db, self.dad, now=1025.0)["items"], [])

            # Xiaoman's private original photo remains 100% intact and readable by Xiaoman!
            xm_media = fm.authorize_media_read(db, self.media_dir, self.xiaoman, p_xiaoman["asset_id"], now=1025.0)
            self.assertEqual(xm_media["mime"], "image/png")
            xm_photos = fm.get_challenge_detail(db, self.xiaoman, cid, now=1025.0)["photos"]
            self.assertEqual([p["id"] for p in xm_photos], [p_xiaoman["id"]])

    def test_revoke_composite_keeps_both_private_originals_intact(self) -> None:
        with self.tx() as db:
            ch = fm.create_challenge(db, self.grandma, "最喜欢的零食？", now=100.0)
            p1 = fm.upload_challenge_photo(
                db, self.media_dir, self.grandma, ch["id"], make_png(), "9岁", "麦芽糖", allow_composite=True, now=101.0
            )
            p2 = fm.upload_challenge_photo(
                db, self.media_dir, self.xiaoman, ch["id"], make_png(), "9岁", "奶黄包", allow_composite=True, now=102.0
            )
            comp = fm.create_or_update_composite(
                db, self.media_dir, self.grandma, ch["id"], p1["id"], p2["id"], composite_image_bytes=make_png(), now=103.0
            )
            fm.consent_composite(db, self.xiaoman, comp["id"], consent=True, now=104.0)
            fm.revoke_composite(db, self.media_dir, self.xiaoman, comp["id"], now=105.0)

            self.assertEqual(fm.list_visible_composites(db, self.grandma, now=106.0), [])
            # Both private originals remain intact for their respective owners.
            self.assertEqual(
                fm.authorize_media_read(db, self.media_dir, self.grandma, p1["asset_id"], now=106.0)["mime"],
                "image/png",
            )
            self.assertEqual(
                fm.authorize_media_read(db, self.media_dir, self.xiaoman, p2["asset_id"], now=106.0)["mime"],
                "image/png",
            )

    def test_composite_update_resets_partner_consent_and_answer_withdrawal(self) -> None:
        with self.tx() as db:
            ch = fm.create_challenge(db, self.grandma, "最难忘的夏天？", now=100.0)
            fm.submit_challenge_answer(db, self.grandma, ch["id"], "海边", "抓萤火虫", consent_reveal=True, now=101.0)
            fm.submit_challenge_answer(db, self.xiaoman, ch["id"], "萤火虫", "去海边", consent_reveal=True, now=102.0)
            self.assertTrue(fm.get_challenge_detail(db, self.grandma, ch["id"], now=103.0)["revealed"])

            # Withdrawing reveal consent immediately hides answers again.
            fm.submit_challenge_answer(db, self.xiaoman, ch["id"], "萤火虫", "去海边", consent_reveal=False, now=104.0)
            self.assertFalse(fm.get_challenge_detail(db, self.grandma, ch["id"], now=105.0)["revealed"])

            p1 = fm.upload_challenge_photo(
                db, self.media_dir, self.grandma, ch["id"], make_png(), "10岁", "s1", allow_reference=True, allow_composite=True, reference_targets=[self.xiaoman["id"]], now=106.0
            )
            p2 = fm.upload_challenge_photo(
                db, self.media_dir, self.xiaoman, ch["id"], make_png(), "10岁", "s2", allow_composite=True, now=107.0
            )
            comp = fm.create_or_update_composite(
                db, self.media_dir, self.grandma, ch["id"], p1["id"], p2["id"], composite_image_bytes=make_png(), now=108.0
            )
            fm.consent_composite(db, self.xiaoman, comp["id"], consent=True, now=109.0)
            self.assertEqual(len(fm.list_visible_composites(db, self.xiaoman, now=110.0)), 1)

            # Updating the composite image resets partner's consent so it becomes hidden until re-approved.
            fm.create_or_update_composite(
                db, self.media_dir, self.grandma, ch["id"], p1["id"], p2["id"], composite_image_bytes=make_png(12, 6), now=111.0
            )
            self.assertEqual(fm.list_visible_composites(db, self.xiaoman, now=112.0), [])
            self.assertEqual(fm.list_visible_composites(db, self.grandma, now=112.0), [])

            # Re-consent makes it visible; withdrawing consent hides it again.
            fm.consent_composite(db, self.xiaoman, comp["id"], consent=True, now=113.0)
            self.assertEqual(len(fm.list_visible_composites(db, self.xiaoman, now=114.0)), 1)
            fm.consent_composite(db, self.xiaoman, comp["id"], consent=False, now=115.0)
            self.assertEqual(fm.list_visible_composites(db, self.grandma, now=116.0), [])


# ---------------------------------------------------------------------------
# 7. Cross-Family Forgery & Tenant Isolation Tests
# ---------------------------------------------------------------------------


class CrossFamilySecurityTests(unittest.TestCase):
    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.db_path = Path(tmp.name) / "multi_family.db"
        self.media_dir = fm.default_media_dir(self.db_path)
        families = [
            {
                "family": "family_alpha",
                "members": [
                    {"member": "小满", "role": "child_demo", "account_ref": "sim_a1", "peer_ref": "sim_p1"},
                    {"member": "王奶奶", "role": "elder", "account_ref": "sim_a2", "peer_ref": "sim_p2"},
                ],
            },
            {
                "family": "family_beta",
                "members": [
                    {"member": "外人甲", "role": "adult", "account_ref": "sim_b1", "peer_ref": "sim_q1"},
                ],
            },
        ]
        core_app.initialize(self.db_path, "fixture", families)
        fm.migrate_path(self.db_path, now=1000.0)
        with core_app.transaction(self.db_path) as db:
            rows = [dict(r) for r in db.execute("SELECT * FROM members ORDER BY id").fetchall()]
            self.alpha_1, self.alpha_2, self.outsider = rows[0], rows[1], rows[2]

    def test_cross_family_forged_ids_always_rejected(self) -> None:
        with core_app.transaction(self.db_path) as db:
            # Create one of every resource inside family_alpha.
            hat = fm.create_hat_creation(
                db, self.media_dir, self.alpha_1, "秘密帽子", SAMPLE_STROKES, preview_image_bytes=make_png(), now=1000.0
            )
            sp = fm.create_sound_photo(
                db, self.media_dir, self.alpha_1, "铃声", "叮当", "风铃", "阳台的风铃", make_wav(), now=1001.0
            )
            fm.share_sound_photo(db, self.alpha_1, sp["id"], self.alpha_2["id"], now=1001.0)
            fm.play_sound_photo(db, self.media_dir, self.alpha_2, sp["id"], now=1002.0)
            fb_id = fm.list_usage_feedback(db, self.alpha_1, now=1002.0)[0]["id"]

            pocket = fm.create_pocket(
                db,
                self.media_dir,
                self.alpha_1,
                self.alpha_2["id"],
                "家书",
                text_body="私密语音",
                audio_bytes=make_wav(),
                open_mode="time",
                unlock_at=1000.0,
                now=1002.0,
            )
            opened_p = fm.open_pocket(db, self.media_dir, self.alpha_2, pocket["id"], now=1003.0)

            ch = fm.create_challenge(db, self.alpha_1, "最喜欢的歌？", now=1004.0)
            fm.submit_challenge_answer(db, self.alpha_1, ch["id"], "g", "a1", consent_reveal=True, now=1004.0)
            fm.submit_challenge_answer(db, self.alpha_2, ch["id"], "g", "a2", consent_reveal=True, now=1004.0)
            p1 = fm.upload_challenge_photo(
                db, self.media_dir, self.alpha_1, ch["id"], make_png(), "7岁", "s1", allow_reference=True, allow_composite=True, reference_targets=[self.alpha_2["id"]], now=1005.0
            )
            p2 = fm.upload_challenge_photo(
                db, self.media_dir, self.alpha_2, ch["id"], make_png(), "7岁", "s2", allow_composite=True, now=1005.0
            )
            comp = fm.create_or_update_composite(
                db, self.media_dir, self.alpha_1, ch["id"], p1["id"], p2["id"], composite_image_bytes=make_png(), now=1006.0
            )
            fm.consent_composite(db, self.alpha_1, comp["id"], consent=True, family_scope_consent=True, now=1006.0)
            fm.consent_composite(db, self.alpha_2, comp["id"], consent=True, family_scope_consent=True, now=1006.0)
            comp_asset = db.execute("SELECT asset_id FROM composites WHERE id=?", (comp["id"],)).fetchone()["asset_id"]

            # Outsider from family_beta tries EVERY forged ID & cross-family action -> ALL MUST FAIL 403!
            forged_calls = [
                lambda: fm.share_creation(db, self.alpha_1, hat["creation_id"], self.outsider["id"], now=1010.0),
                lambda: fm.share_creation(db, self.outsider, hat["creation_id"], self.alpha_2["id"], now=1010.0),
                lambda: fm.collaborate_creation(
                    db, self.media_dir, self.outsider, hat["creation_id"], hat["version_id"], strokes=RIBBON_STROKES, now=1010.0
                ),
                lambda: fm.revoke_creation_grant(db, self.media_dir, self.outsider, hat["creation_id"], now=1010.0),
                lambda: fm.delete_creation_version(db, self.media_dir, self.outsider, hat["version_id"], now=1010.0),
                lambda: fm.get_hat_provenance_for_model(db, self.outsider, version_id=hat["version_id"], now=1010.0),
                lambda: fm.equip_room_item(db, self.outsider, "hat", "creation_version", hat["version_id"], now=1010.0),
                lambda: fm.equip_room_item(db, self.outsider, "wall", "composite", comp["id"], now=1010.0),
                lambda: fm.share_sound_photo(db, self.alpha_1, sp["id"], self.outsider["id"], now=1010.0),
                lambda: fm.play_sound_photo(db, self.media_dir, self.outsider, sp["id"], now=1010.0),
                lambda: fm.revoke_sound_photo(db, self.media_dir, self.outsider, sp["id"], now=1010.0),
                lambda: fm.acknowledge_usage_feedback(db, self.outsider, fb_id),
                lambda: fm.create_pocket(db, self.media_dir, self.outsider, self.alpha_1["id"], "hi", text_body="x", unlock_at=1010.0, now=1010.0),
                lambda: fm.open_pocket(db, self.media_dir, self.outsider, pocket["id"], now=1010.0),
                lambda: fm.mark_pocket_played(db, self.outsider, pocket["id"], now=1010.0),
                lambda: fm.reply_to_pocket(db, self.media_dir, self.outsider, pocket["id"], "r", text_body="x", now=1010.0),
                lambda: fm.revoke_pocket(db, self.media_dir, self.outsider, pocket["id"], now=1010.0),
                lambda: fm.decline_or_hide_pocket(db, self.outsider, pocket["id"], now=1010.0),
                lambda: fm.submit_challenge_answer(db, self.outsider, ch["id"], "g", "a", now=1010.0),
                lambda: fm.get_challenge_detail(db, self.outsider, ch["id"], now=1010.0),
                lambda: fm.upload_challenge_photo(db, self.media_dir, self.outsider, ch["id"], make_png(), "9岁", "x", now=1010.0),
                lambda: fm.grant_challenge_photo_access(db, self.outsider, p1["id"], self.alpha_2["id"], allow_reference=True, now=1010.0),
                lambda: fm.create_or_update_composite(db, self.media_dir, self.outsider, ch["id"], p1["id"], p2["id"], now=1010.0),
                lambda: fm.consent_composite(db, self.outsider, comp["id"], consent=True, now=1010.0),
                lambda: fm.get_composite(db, self.outsider, comp["id"], now=1010.0),
                lambda: fm.list_visible_composites(db, self.outsider, challenge_id=ch["id"], now=1010.0),
                lambda: fm.revoke_challenge_photo(db, self.media_dir, self.outsider, p1["id"], now=1010.0),
                lambda: fm.revoke_composite(db, self.media_dir, self.outsider, comp["id"], now=1010.0),
                lambda: fm.authorize_media_read(db, self.media_dir, self.outsider, hat["asset_id"], now=1010.0),
                lambda: fm.authorize_media_read(db, self.media_dir, self.outsider, sp["asset_id"], now=1010.0),
                lambda: fm.authorize_media_read(db, self.media_dir, self.outsider, opened_p["asset_id"], now=1010.0),
                lambda: fm.authorize_media_read(db, self.media_dir, self.outsider, p1["asset_id"], now=1010.0),
                lambda: fm.authorize_media_read(db, self.media_dir, self.outsider, comp_asset, now=1010.0),
            ]
            for idx, fn in enumerate(forged_calls):
                with self.subTest(case=idx):
                    with self.assertRaises(fm.PermissionDeniedError) as ctx:
                        fn()
                    self.assertEqual(ctx.exception.status_code, 403)

            # Outsider list views return empty (zero cross-family leakage even on family-scoped composite).
            self.assertEqual(fm.list_visible_creations(db, self.outsider, now=1010.0), [])
            self.assertEqual(fm.list_sound_photos(db, self.outsider, now=1010.0), [])
            self.assertEqual(fm.list_pockets(db, self.outsider, now=1010.0), {"inbox": [], "sent": []})
            self.assertEqual(fm.list_challenges(db, self.outsider, now=1010.0), [])
            self.assertEqual(fm.list_visible_composites(db, self.outsider, now=1010.0), [])


if __name__ == "__main__":
    unittest.main()
