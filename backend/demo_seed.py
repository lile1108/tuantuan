"""Stage D2 reproducible temporary fictional demo data, end-to-end storyline verifier,
and offline text/local-creation walkthrough for 团团 (Naihuangbao).

Strict safety & privacy guarantees:
- Uses ONLY fictional identities (小满, 王奶奶, 爸爸) from ``contracts/fixtures.json``.
- Uses ONLY synthetic in-memory/temporary PNG & WAV fixtures explicitly labeled
  ``"模拟素材（仅离线演示，不含真实家庭资料）"``.
- NEVER connects to real WeChat, NEVER calls paid cloud APIs, and NEVER touches
  ``.local/``, ``~/.nhb``, or ``app/``.
- Separately records ``simulated_ok``, ``channel_accepted``, and ``recipient_visible``
  and never conflates simulated execution with real device or WeChat delivery.
"""

from __future__ import annotations

import argparse
import base64
import json
import math
import struct
import sys
import tempfile
import time
import zlib
from datetime import datetime
from pathlib import Path
from typing import Any
from zoneinfo import ZoneInfo

from fastapi.testclient import TestClient

from . import family_media, memory_care
from .app import FIXTURE, transaction
from .mobile import build as build_mobile
from .voice_service import FixtureASRAdapter, FixtureTTSAdapter, VoiceService

SIMULATED_MEDIA_NOTICE = "模拟素材（仅离线演示，不含真实家庭资料）"
NOT_VERIFIED_HERE: tuple[str, ...] = (
    "真实云 ASR/TTS",
    "iPhone 主屏幕实测",
    "真实微信送达",
)

ROLE_XIAOMAN = 0
ROLE_GRANDMA = 1
ROLE_DAD = 2

ROOT = Path(__file__).resolve().parents[1]
LOCAL_DIR = (ROOT / ".local").resolve()
APP_STATIC_DIR = (ROOT / "app").resolve()
HOME_NHB_DIR = (Path.home() / ".nhb").resolve()
SHANGHAI_TZ = ZoneInfo("Asia/Shanghai")

# Normalized [0, 1] hat strokes compatible with both backend/family_media.py and app/hat_studio.js.
HAT_BASE_STROKES: list[dict[str, Any]] = [
    {
        "tool": "pen",
        "color": "#e85d4a",
        "width": 0.036,
        "points": [
            [0.18, 0.78],
            [0.32, 0.34],
            [0.5, 0.2],
            [0.68, 0.34],
            [0.82, 0.78],
        ],
    },
    {
        "tool": "pen",
        "color": "#f4b938",
        "width": 0.028,
        "points": [[0.12, 0.78], [0.5, 0.84], [0.88, 0.78]],
    },
]

HAT_RIBBON_STROKES: list[dict[str, Any]] = [
    {
        "tool": "pen",
        "color": "#4e9656",
        "width": 0.026,
        "points": [[0.24, 0.66], [0.5, 0.7], [0.76, 0.66]],
    },
    {
        "tool": "pen",
        "color": "#f4b938",
        "width": 0.022,
        "points": [[0.5, 0.7], [0.43, 0.6], [0.5, 0.7], [0.57, 0.6]],
    },
]


class DemoClock:
    """Deterministic controllable clock for offline demos and tests."""

    def __init__(self, initial: float) -> None:
        self.now = float(initial)

    def __call__(self) -> float:
        return self.now

    def advance_to(self, timestamp: float) -> float:
        self.now = float(timestamp)
        return self.now


def _check(condition: bool, message: str) -> None:
    if not condition:
        raise AssertionError(message)


def _shanghai_ts(
    year: int,
    month: int,
    day: int,
    hour: int,
    minute: int = 0,
    second: int = 0,
) -> float:
    return datetime(year, month, day, hour, minute, second, tzinfo=SHANGHAI_TZ).timestamp()


def _load_fictional_members() -> list[dict[str, str]]:
    data = json.loads(FIXTURE.read_text(encoding="utf-8"))
    members = data.get("members") or []
    _check(len(members) == 3, "contracts/fixtures.json must define 3 fictional members")
    for spec in members:
        _check(
            str(spec.get("account_ref", "")).startswith("sim_")
            and str(spec.get("peer_ref", "")).startswith("sim_"),
            "demo_seed only permits offline fictional sim_* identities",
        )
    return members


def _validate_safe_demo_db_path(db_path: Path | str) -> Path:
    """Refuse touching ``.local/``, ``~/.nhb``, ``app/``, or existing non-empty DBs."""
    raw = Path(db_path)
    resolved = raw.resolve()
    temp_root = Path(tempfile.gettempdir()).resolve()

    if resolved == LOCAL_DIR or resolved.is_relative_to(LOCAL_DIR):
        raise ValueError("Refusing to write or overwrite any file inside .local/ directory")
    if resolved == HOME_NHB_DIR or resolved.is_relative_to(HOME_NHB_DIR):
        raise ValueError("Refusing to write or overwrite any file inside ~/.nhb directory")
    if resolved == APP_STATIC_DIR or resolved.is_relative_to(APP_STATIC_DIR):
        raise ValueError("Refusing to write database inside app/ static directory")
    if any(part.lower() == ".local" for part in resolved.parts) and not resolved.is_relative_to(
        temp_root
    ):
        raise ValueError("Refusing to touch .local path outside system temporary directory")
    if resolved.exists() and resolved.is_dir():
        raise ValueError("db_path must be a file path, not a directory")
    if resolved.exists() and resolved.stat().st_size > 0:
        raise ValueError(
            "Refusing to overwrite existing non-empty database; provide a fresh temporary path"
        )
    return resolved


def make_synthetic_wav(
    freq_hz: float = 440.0,
    duration_ms: int = 420,
    sample_rate: int = 8000,
) -> bytes:
    """Create a synthetic valid PCM RIFF/WAVE payload in memory (zero real audio)."""
    num_samples = max(400, int(sample_rate * duration_ms / 1000))
    pcm = bytearray(num_samples * 2)
    for idx in range(num_samples):
        env = math.sin(math.pi * idx / num_samples)
        val = round(3200 * env * math.sin(2 * math.pi * freq_hz * idx / sample_rate))
        struct.pack_into("<h", pcm, idx * 2, val)
    data_len = len(pcm)
    header = struct.pack(
        "<4sI4s4sIHHIIHH4sI",
        b"RIFF",
        36 + data_len,
        b"WAVE",
        b"fmt ",
        16,
        1,
        1,
        sample_rate,
        sample_rate * 2,
        2,
        16,
        b"data",
        data_len,
    )
    return header + bytes(pcm)


def make_synthetic_png(
    rgb_top: tuple[int, int, int],
    rgb_bottom: tuple[int, int, int],
    *,
    width: int = 24,
    height: int = 24,
) -> bytes:
    """Create a synthetic valid RGB PNG payload in memory (zero EXIF, zero real photos)."""

    def _chunk(tag: bytes, payload: bytes) -> bytes:
        crc = zlib.crc32(tag + payload) & 0xFFFFFFFF
        return struct.pack(">I", len(payload)) + tag + payload + struct.pack(">I", crc)

    ihdr = struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0)
    top_px = bytes(rgb_top)
    bot_px = bytes(rgb_bottom)
    mid = height // 2
    rows = [b"\x00" + (top_px if y < mid else bot_px) * width for y in range(height)]
    return (
        b"\x89PNG\r\n\x1a\n"
        + _chunk(b"IHDR", ihdr)
        + _chunk(b"IDAT", zlib.compress(b"".join(rows)))
        + _chunk(b"IEND", b"")
    )


def make_synthetic_composite_png(
    rgb_left: tuple[int, int, int],
    rgb_right: tuple[int, int, int],
    *,
    width: int = 48,
    height: int = 24,
) -> bytes:
    """Create a synthetic side-by-side two-generation composite PNG in memory."""

    def _chunk(tag: bytes, payload: bytes) -> bytes:
        crc = zlib.crc32(tag + payload) & 0xFFFFFFFF
        return struct.pack(">I", len(payload)) + tag + payload + struct.pack(">I", crc)

    ihdr = struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0)
    half = width // 2
    left_bytes = bytes(rgb_left) * half
    right_bytes = bytes(rgb_right) * (width - half)
    rows = [b"\x00" + left_bytes + right_bytes for _ in range(height)]
    return (
        b"\x89PNG\r\n\x1a\n"
        + _chunk(b"IHDR", ihdr)
        + _chunk(b"IDAT", zlib.compress(b"".join(rows)))
        + _chunk(b"IEND", b"")
    )


def _post_json(
    client: TestClient,
    url: str,
    payload: dict[str, Any],
    *,
    expected_status: int = 200,
) -> dict[str, Any]:
    resp = client.post(url, json=payload)
    _check(
        resp.status_code == expected_status,
        f"POST {url} expected HTTP {expected_status}, got {resp.status_code}: {resp.text[:200]}",
    )
    return resp.json()


def _post_status(
    client: TestClient,
    url: str,
    payload: dict[str, Any],
    expected_status: int,
) -> int:
    resp = client.post(url, json=payload)
    _check(
        resp.status_code == expected_status,
        f"POST {url} expected HTTP {expected_status}, got {resp.status_code}: {resp.text[:200]}",
    )
    return resp.status_code


def _build_demo_client(
    db_path: Path,
    clock: DemoClock,
    asr_script: list[str] | None = None,
) -> tuple[TestClient, FixtureASRAdapter, FixtureTTSAdapter]:
    asr = FixtureASRAdapter(script=asr_script or ["明天我要上台"])
    tts = FixtureTTSAdapter()
    voice_service = VoiceService(asr=asr, tts=tts, clock=clock)
    app = build_mobile(db_path, key="", voice_service=voice_service, clock=clock)
    client = TestClient(app, headers={"X-NHB": "1"})
    return client, asr, tts


def _execute_storyline(db_path: Path) -> dict[str, Any]:
    members = _load_fictional_members()
    member_names = [m["member"] for m in members]

    # Deterministic Shanghai timeline so time pockets and quiet hours are reproducible.
    t_start = _shanghai_ts(2026, 12, 26, 10, 0, 0)
    t_next_morning = _shanghai_ts(2026, 12, 27, 8, 30, 0)
    t_quiet_due = _shanghai_ts(2026, 12, 27, 22, 0, 0)
    t_quiet_check = _shanghai_ts(2026, 12, 27, 22, 5, 0)
    t_day2_morning = _shanghai_ts(2026, 12, 28, 8, 30, 0)

    clock = DemoClock(t_start)
    client, asr, tts = _build_demo_client(db_path, clock, asr_script=["明天我要上台"])

    steps: list[dict[str, Any]] = []
    ids: dict[str, Any] = {}

    wav_stage_voice = make_synthetic_wav(freq_hz=440.0, duration_ms=420)
    wav_sound_photo = make_synthetic_wav(freq_hz=520.0, duration_ms=520)
    wav_dad_time = make_synthetic_wav(freq_hz=330.0, duration_ms=580)
    wav_dad_courage = make_synthetic_wav(freq_hz=360.0, duration_ms=500)
    wav_reply_after = make_synthetic_wav(freq_hz=480.0, duration_ms=460)

    png_grandma = make_synthetic_png((214, 179, 132), (176, 138, 92))
    png_xiaoman = make_synthetic_png((116, 178, 232), (242, 214, 128))
    png_composite = make_synthetic_composite_png((214, 179, 132), (116, 178, 232))

    try:
        # ------------------------------------------------------------------
        # Step 1: 小满说「明天我要上台」→ 团团短答 + 零越权副作用
        # ------------------------------------------------------------------
        r_tr = client.post(
            "/api/voice/transcribe",
            content=wav_stage_voice,
            headers={
                "Content-Type": "audio/wav",
                "X-NHB-Role": str(ROLE_XIAOMAN),
                "X-NHB-Event": "demo-stage-1",
            },
        )
        _check(r_tr.status_code == 200, f"fixture ASR failed: {r_tr.status_code}")
        tr_body = r_tr.json()
        _check(tr_body["text"] == "明天我要上台", "unexpected fixture ASR text")
        _check(tr_body["review"] is False, "daily stage sharing should not force review")

        talk_body = _post_json(
            client,
            "/api",
            {
                "role": ROLE_XIAOMAN,
                "action": "voice",
                "text": tr_body["text"],
                "event": "demo-stage-1",
            },
        )
        _check(bool(talk_body["reply"]), "expected non-empty short reply")
        _check(talk_body["live"] is False, "demo must run offline fixture model only")
        _check(bool(talk_body["reply_id"]), "expected bound reply_id for TTS")

        r_tts = client.post(
            "/api/voice/speak",
            json={
                "role": ROLE_XIAOMAN,
                "event": "demo-stage-1",
                "reply_id": talk_body["reply_id"],
            },
        )
        _check(r_tts.status_code == 200, f"fixture TTS failed: {r_tts.status_code}")
        _check(r_tts.content.startswith(b"RIFF"), "expected valid RIFF WAV from fixture TTS")

        with transaction(db_path) as db:
            side_effects = {
                "grants": db.execute("SELECT COUNT(*) FROM grants").fetchone()[0],
                "jobs": db.execute("SELECT COUNT(*) FROM jobs").fetchone()[0],
                "invitations": db.execute("SELECT COUNT(*) FROM invitations").fetchone()[0],
                "care_items": db.execute("SELECT COUNT(*) FROM care_items").fetchone()[0],
                "pockets": db.execute("SELECT COUNT(*) FROM pockets").fetchone()[0],
                "album": db.execute("SELECT COUNT(*) FROM album").fetchone()[0],
            }
        _check(
            all(count == 0 for count in side_effects.values()),
            f"unexpected unauthorized side effects after Step 1: {side_effects}",
        )
        grandma_state = _post_json(client, "/api", {"role": ROLE_GRANDMA, "action": "state"})
        dad_state = _post_json(client, "/api", {"role": ROLE_DAD, "action": "state"})
        _check(grandma_state["facts"] == [] and dad_state["facts"] == [], "cross-role leak detected")

        steps.append(
            {
                "id": "step_1_stage_chat",
                "title": "小满说「明天我要上台」→ 团团短答与零越权副作用",
                "passed": True,
                "details": {
                    "utterance": tr_body["text"],
                    "reply": talk_body["reply"],
                    "asr_calls": asr.calls,
                    "tts_calls": tts.calls,
                    "unauthorized_side_effects": side_effects,
                },
            }
        )

        # ------------------------------------------------------------------
        # Step 2: 小满画帽子 (B2 create + share to 王奶奶 allowing remix & attribution)
        # ------------------------------------------------------------------
        c_create = _post_json(
            client,
            "/api/creations/create",
            {
                "role": ROLE_XIAOMAN,
                "name": "小满的登台幸运帽",
                "strokes": HAT_BASE_STROKES,
                "show_attribution": True,
            },
        )["creation"]
        hat_cid = c_create["creation_id"]
        hat_v1_id = c_create["version_id"]
        ids.update({"creation_id": hat_cid, "creation_v1_id": hat_v1_id})

        _check(
            _post_json(client, "/api/creations/list", {"role": ROLE_GRANDMA})["creations"] == [],
            "Grandma must not see hat before explicit share",
        )
        _check(
            _post_json(client, "/api/creations/list", {"role": ROLE_DAD})["creations"] == [],
            "Dad must not see hat before explicit share",
        )

        _post_json(
            client,
            "/api/room/equip",
            {
                "role": ROLE_XIAOMAN,
                "slot": "hat",
                "item_type": "creation_version",
                "ref_id": hat_v1_id,
                "title": "小满的登台幸运帽",
            },
        )
        share_res = _post_json(
            client,
            "/api/creations/share",
            {
                "role": ROLE_XIAOMAN,
                "creation_id": hat_cid,
                "target_role": ROLE_GRANDMA,
                "allow_remix": True,
                "allow_attribution": True,
            },
        )["grant"]
        grandma_creations = _post_json(client, "/api/creations/list", {"role": ROLE_GRANDMA})[
            "creations"
        ]
        _check(
            len(grandma_creations) == 1 and grandma_creations[0]["can_remix"] is True,
            "Grandma must see shared v1 hat with can_remix=True",
        )
        _check(
            _post_json(client, "/api/creations/list", {"role": ROLE_DAD})["creations"] == [],
            "Dad must remain excluded from Xiaoman->Grandma hat share",
        )

        steps.append(
            {
                "id": "step_2_hat_create_and_share",
                "title": "小满画帽子试戴并授权给王奶奶合画署名",
                "passed": True,
                "details": {
                    "creation_id": hat_cid,
                    "v1_id": hat_v1_id,
                    "shared_to": "王奶奶",
                    "purposes": share_res["purposes"],
                    "allow_remix": "remix" in share_res["purposes"],
                    "allow_attribution": share_res["allow_attribution"],
                },
            }
        )

        # ------------------------------------------------------------------
        # Step 3: 奶奶加缎带 → 小满戴上并问「这顶帽子是谁画的」→ 正确返回合画署名
        # ------------------------------------------------------------------
        collab_res = _post_json(
            client,
            "/api/creations/collaborate",
            {
                "role": ROLE_GRANDMA,
                "creation_id": hat_cid,
                "parent_version_id": hat_v1_id,
                "name": "登台幸运帽·奶奶加缎带",
                "strokes": HAT_RIBBON_STROKES,
                "show_attribution": True,
            },
        )["result"]
        hat_v2_id = collab_res["version_id"]
        ids["creation_v2_id"] = hat_v2_id

        _post_json(
            client,
            "/api/room/equip",
            {
                "role": ROLE_XIAOMAN,
                "slot": "hat",
                "item_type": "creation_version",
                "ref_id": hat_v2_id,
                "title": "登台幸运帽·奶奶加缎带",
            },
        )
        prov_api = _post_json(client, "/api/creations/provenance", {"role": ROLE_XIAOMAN})[
            "provenance"
        ]
        _check(prov_api is not None and prov_api["is_co_created"] is True, "expected co-created")
        _check(
            prov_api["visible_authors"] == ["小满", "王奶奶"],
            f"unexpected provenance authors: {prov_api}",
        )

        ask_hat = _post_json(
            client,
            "/api",
            {
                "role": ROLE_XIAOMAN,
                "action": "talk",
                "text": "这顶帽子是谁画的？",
                "event": "demo-hat-provenance-1",
            },
        )
        _check("小满" in ask_hat["reply"] and "王奶奶" in ask_hat["reply"], ask_hat["reply"])
        _check("合画" in ask_hat["reply"], ask_hat["reply"])

        steps.append(
            {
                "id": "step_3_hat_ribbon_and_provenance",
                "title": "奶奶加缎带合画 → 小满佩戴并准确回答合画署名",
                "passed": True,
                "details": {
                    "v2_id": hat_v2_id,
                    "visible_authors": prov_api["visible_authors"],
                    "provenance_reply": ask_hat["reply"],
                },
            }
        )

        # ------------------------------------------------------------------
        # Step 4: B3 喂团团吃点心 + 奶奶声音照片分享给小满 → 播放猜谜 → 无泄露使用回响
        # ------------------------------------------------------------------
        feed_res = _post_json(
            client,
            "/api/room/feed",
            {
                "role": ROLE_XIAOMAN,
                "food_name": "小奶黄酥",
                "note": "给明天上台的团团充点能量",
            },
        )["feed"]
        _check(feed_res["food"] == "小奶黄酥", f"unexpected feed response: {feed_res}")

        sp_res = _post_json(
            client,
            "/api/sound-photos/create",
            {
                "role": ROLE_GRANDMA,
                "title": "老水壶烧水（模拟素材）",
                "clue": "咕噜咕噜冒白气，烧开就会轻轻吹哨",
                "answer": "老水壶烧水",
                "story": f"{SIMULATED_MEDIA_NOTICE}：奶奶灶台边烧水时哼歌的声音。",
                "audio_b64": base64.b64encode(wav_sound_photo).decode("ascii"),
                "mime": "audio/wav",
                "duration_ms": 520,
                "share_roles": [ROLE_XIAOMAN],
            },
        )["sound_photo"]
        sp_id = sp_res["id"]
        sp_asset_id = sp_res["asset_id"]
        ids.update({"sound_photo_id": sp_id, "sound_photo_asset_id": sp_asset_id})

        r_sp_fetch_0 = client.post(
            "/api/media/fetch", json={"role": ROLE_XIAOMAN, "asset_id": sp_asset_id}
        )
        _check(
            r_sp_fetch_0.status_code == 200 and r_sp_fetch_0.content.startswith(b"RIFF"),
            "Xiaoman must be able to fetch shared sound photo audio",
        )
        _post_status(
            client,
            "/api/media/fetch",
            {"role": ROLE_DAD, "asset_id": sp_asset_id},
            403,
        )

        play_res = _post_json(
            client,
            "/api/sound-photos/play",
            {
                "role": ROLE_XIAOMAN,
                "sound_photo_id": sp_id,
                "guess": "老水壶烧水",
                "reveal": True,
            },
        )["play"]
        _check(
            play_res["matched"] is True and play_res["usage_recorded"] is True,
            f"unexpected sound photo play result: {play_res}",
        )

        grandma_room = _post_json(client, "/api/room/state", {"role": ROLE_GRANDMA})
        _check(len(grandma_room["feedback"]) == 1, "Grandma should receive 1 usage feedback echo")
        fb_summary = grandma_room["feedback"][0]["summary"]
        _check("小满" not in fb_summary, f"usage feedback must not leak actor identity: {fb_summary}")
        _check("明天我要上台" not in fb_summary, "usage feedback must not leak private chat")

        steps.append(
            {
                "id": "step_4_room_feed_and_sound_photo",
                "title": "喂团团吃点心 + 奶奶声音照片猜谜与不泄露身份的使用回响",
                "passed": True,
                "details": {
                    "food": feed_res["food"],
                    "sound_photo_id": sp_id,
                    "guess_matched": play_res["matched"],
                    "feedback_summary": fb_summary,
                    "actor_identity_leaked": False,
                    "unshared_dad_status": 403,
                },
            }
        )

        # ------------------------------------------------------------------
        # Step 5: C1 爸爸提前封存「明早加油」原声时空口袋（约定时间 + 情境口袋）
        #         到期前 /api/pockets/open 与 /api/media/fetch 均 403 拦截
        #         推进测试时钟后小满主动打开、听原声、回复「后来怎么样了」
        # ------------------------------------------------------------------
        time_pocket = _post_json(
            client,
            "/api/pockets/create",
            {
                "role": ROLE_DAD,
                "recipient_role": ROLE_XIAOMAN,
                "title": "明早加油（模拟素材）",
                "text_body": f"{SIMULATED_MEDIA_NOTICE}：小满，上台前深呼吸三下，爸爸给你鼓掌！",
                "audio_b64": base64.b64encode(wav_dad_time).decode("ascii"),
                "mime": "audio/wav",
                "duration_ms": 580,
                "open_mode": "time",
                "unlock_at": t_next_morning,
                "sender_tz": "Asia/Shanghai",
            },
        )["pocket"]
        time_pid = time_pocket["id"]
        _check("asset_id" not in time_pocket, "sealed pocket creation must not expose asset_id")

        sit_pocket = _post_json(
            client,
            "/api/pockets/create",
            {
                "role": ROLE_DAD,
                "recipient_role": ROLE_XIAOMAN,
                "title": "我需要一点勇气（模拟素材）",
                "text_body": f"{SIMULATED_MEDIA_NOTICE}：紧张也没关系，上台看第一排笑一笑就好。",
                "audio_b64": base64.b64encode(wav_dad_courage).decode("ascii"),
                "mime": "audio/wav",
                "duration_ms": 500,
                "open_mode": "situation",
                "situation_key": "courage",
                "sender_tz": "Asia/Shanghai",
            },
        )["pocket"]
        sit_pid = sit_pocket["id"]

        with transaction(db_path) as db:
            time_asset_id = db.execute(
                "SELECT asset_id FROM pockets WHERE id=?", (time_pid,)
            ).fetchone()[0]
            sit_asset_id = db.execute(
                "SELECT asset_id FROM pockets WHERE id=?", (sit_pid,)
            ).fetchone()[0]
        ids.update(
            {
                "time_pocket_id": time_pid,
                "time_pocket_asset_id": time_asset_id,
                "situation_pocket_id": sit_pid,
                "situation_pocket_asset_id": sit_asset_id,
            }
        )

        # Before unlock: locked pocket hides body/asset_id and blocks open & direct media fetch.
        inbox_before = _post_json(client, "/api/pockets/list", {"role": ROLE_XIAOMAN})["inbox"]
        locked_entry = next(p for p in inbox_before if p["id"] == time_pid)
        _check(locked_entry["state"] == "locked", f"expected locked state, got {locked_entry}")
        _check("text_body" not in locked_entry and "asset_id" not in locked_entry, "sealed leak")

        _post_status(client, "/api/pockets/open", {"role": ROLE_XIAOMAN, "pocket_id": time_pid}, 403)
        _post_status(
            client,
            "/api/media/fetch",
            {"role": ROLE_XIAOMAN, "asset_id": time_asset_id},
            403,
        )
        _post_status(
            client,
            "/api/pockets/open",
            {"role": ROLE_GRANDMA, "pocket_id": time_pid},
            403,
        )

        # Situation pocket blocks opening without matching trigger, and never leaks usage to Dad.
        _post_status(
            client,
            "/api/pockets/open",
            {"role": ROLE_XIAOMAN, "pocket_id": sit_pid, "trigger_situation": "bedtime"},
            403,
        )
        _post_status(
            client,
            "/api/media/fetch",
            {"role": ROLE_XIAOMAN, "asset_id": sit_asset_id},
            403,
        )
        sit_opened = _post_json(
            client,
            "/api/pockets/open",
            {"role": ROLE_XIAOMAN, "pocket_id": sit_pid, "trigger_situation": "courage"},
        )["pocket"]
        _check(sit_opened["asset_id"] == sit_asset_id, "situation pocket asset mismatch")
        r_sit_audio = client.post(
            "/api/media/fetch", json={"role": ROLE_XIAOMAN, "asset_id": sit_asset_id}
        )
        _check(
            r_sit_audio.status_code == 200 and r_sit_audio.content.startswith(b"RIFF"),
            "Xiaoman must be able to fetch unlocked situation pocket audio",
        )
        dad_sent_sit = next(
            p
            for p in _post_json(client, "/api/pockets/list", {"role": ROLE_DAD})["sent"]
            if p["id"] == sit_pid
        )
        _check(
            dad_sent_sit["status"] == "sealed" and dad_sent_sit["opened_at"] is None,
            "situation pocket help-seeking must never be disclosed to sender",
        )

        # Advance controlled clock past next morning 08:30 -> unlock, listen, mark played, reply.
        clock.advance_to(t_next_morning + 30.0)
        opened_time = _post_json(
            client, "/api/pockets/open", {"role": ROLE_XIAOMAN, "pocket_id": time_pid}
        )["pocket"]
        _check("爸爸给你鼓掌" in opened_time["text_body"], opened_time["text_body"])
        _check(opened_time["asset_id"] == time_asset_id, "unlocked time pocket asset mismatch")

        r_time_audio = client.post(
            "/api/media/fetch", json={"role": ROLE_XIAOMAN, "asset_id": time_asset_id}
        )
        _check(
            r_time_audio.status_code == 200 and r_time_audio.content.startswith(b"RIFF"),
            "Xiaoman must be able to play unlocked time pocket audio",
        )
        _post_status(
            client,
            "/api/media/fetch",
            {"role": ROLE_GRANDMA, "asset_id": time_asset_id},
            403,
        )

        played_res = _post_json(
            client,
            "/api/pockets/played",
            {"role": ROLE_XIAOMAN, "pocket_id": time_pid},
        )["pocket"]
        _check(played_res["status"] == "played", f"unexpected played status: {played_res}")

        reply_pocket = _post_json(
            client,
            "/api/pockets/reply",
            {
                "role": ROLE_XIAOMAN,
                "pocket_id": time_pid,
                "title": "后来怎么样了",
                "text_body": f"{SIMULATED_MEDIA_NOTICE}：爸爸我顺利上台唱完啦，大家都在鼓掌！",
                "audio_b64": base64.b64encode(wav_reply_after).decode("ascii"),
                "mime": "audio/wav",
                "duration_ms": 460,
            },
        )["pocket"]
        reply_pid = reply_pocket["id"]
        ids["reply_pocket_id"] = reply_pid
        _check(reply_pocket["reply_to_id"] == time_pid, "reply pocket must link to original pocket")

        dad_opened_reply = _post_json(
            client, "/api/pockets/open", {"role": ROLE_DAD, "pocket_id": reply_pid}
        )["pocket"]
        _check("顺利上台唱完啦" in dad_opened_reply["text_body"], dad_opened_reply["text_body"])

        steps.append(
            {
                "id": "step_5_time_and_situation_pockets",
                "title": "爸爸封存明早加油时空口袋与勇气情境口袋 → 到期前403拦截 → 推进时钟打开听原声并回复",
                "passed": True,
                "details": {
                    "time_pocket_id": time_pid,
                    "situation_pocket_id": sit_pid,
                    "reply_pocket_id": reply_pid,
                    "early_open_status": 403,
                    "early_media_fetch_status": 403,
                    "third_party_media_fetch_status": 403,
                    "situation_help_hidden_from_sender": True,
                    "reply_received_by_dad": True,
                },
            }
        )

        # ------------------------------------------------------------------
        # Step 6: C2 小满与王奶奶同题盲答 + 双同意揭晓 + 模拟旧照/同龄照 + 跨时空合影
        # ------------------------------------------------------------------
        ch_id = _post_json(
            client,
            "/api/challenges/create",
            {"role": ROLE_XIAOMAN, "prompt": "你小时候最喜欢在哪里玩？"},
        )["challenge"]["id"]
        ids["challenge_id"] = ch_id

        _post_json(
            client,
            "/api/challenges/answer",
            {
                "role": ROLE_XIAOMAN,
                "challenge_id": ch_id,
                "guess_text": "奶奶小时候肯定喜欢在院子大树下跳皮筋",
                "answer_text": "我最喜欢在后院老槐树下画小帽子",
                "consent_reveal": True,
            },
        )
        # Before Grandma answers & consents, nobody sees Xiaoman's answer.
        d_grandma_before = _post_json(
            client, "/api/challenges/detail", {"role": ROLE_GRANDMA, "challenge_id": ch_id}
        )["detail"]
        _check(d_grandma_before["revealed_answers"] == [], "unilateral consent must not reveal")

        # Grandma answers first WITHOUT consent_reveal -> still hidden!
        _post_json(
            client,
            "/api/challenges/answer",
            {
                "role": ROLE_GRANDMA,
                "challenge_id": ch_id,
                "guess_text": "小满肯定最喜欢在阳台或者院子里画画",
                "answer_text": "我十岁时最喜欢在巷口石榴树下乘凉听收音机",
                "consent_reveal": False,
            },
        )
        d_xiaoman_unconsented = _post_json(
            client, "/api/challenges/detail", {"role": ROLE_XIAOMAN, "challenge_id": ch_id}
        )["detail"]
        _check(
            d_xiaoman_unconsented["revealed_answers"] == [],
            "answer without Grandma consent must stay hidden",
        )

        # Grandma consents -> both reveal to each other; Dad still sees nothing.
        _post_json(
            client,
            "/api/challenges/answer",
            {
                "role": ROLE_GRANDMA,
                "challenge_id": ch_id,
                "guess_text": "小满肯定最喜欢在阳台或者院子里画画",
                "answer_text": "我十岁时最喜欢在巷口石榴树下乘凉听收音机",
                "consent_reveal": True,
            },
        )
        d_xiaoman_revealed = _post_json(
            client, "/api/challenges/detail", {"role": ROLE_XIAOMAN, "challenge_id": ch_id}
        )["detail"]
        d_dad_revealed = _post_json(
            client, "/api/challenges/detail", {"role": ROLE_DAD, "challenge_id": ch_id}
        )["detail"]
        _check(
            len(d_xiaoman_revealed["revealed_answers"]) == 1
            and "石榴树下" in d_xiaoman_revealed["revealed_answers"][0]["answer_text"],
            f"expected Grandma answer revealed: {d_xiaoman_revealed}",
        )
        _check(d_dad_revealed["revealed_answers"] == [], "non-participant Dad must not see answers")

        p_grandma = _post_json(
            client,
            "/api/challenges/photo",
            {
                "role": ROLE_GRANDMA,
                "challenge_id": ch_id,
                "image_b64": base64.b64encode(png_grandma).decode("ascii"),
                "mime": "image/png",
                "age_label": "10岁（模拟旧照）",
                "story": f"{SIMULATED_MEDIA_NOTICE}：十岁夏天在巷口石榴树下的示意旧照。",
                "allow_reference": True,
                "allow_composite": True,
                "reference_roles": [ROLE_XIAOMAN],
            },
        )["photo"]
        p_xiaoman = _post_json(
            client,
            "/api/challenges/photo",
            {
                "role": ROLE_XIAOMAN,
                "challenge_id": ch_id,
                "image_b64": base64.b64encode(png_xiaoman).decode("ascii"),
                "mime": "image/png",
                "age_label": "10岁（模拟同龄照）",
                "story": f"{SIMULATED_MEDIA_NOTICE}：在后院老槐树下对齐姿势拍的示意同龄照。",
                "allow_reference": True,
                "allow_composite": True,
                "reference_roles": [ROLE_GRANDMA],
            },
        )["photo"]
        ids.update(
            {
                "grandma_photo_id": p_grandma["id"],
                "grandma_photo_asset_id": p_grandma["asset_id"],
                "xiaoman_photo_id": p_xiaoman["id"],
                "xiaoman_photo_asset_id": p_xiaoman["asset_id"],
            }
        )

        comp = _post_json(
            client,
            "/api/challenges/composite",
            {
                "role": ROLE_XIAOMAN,
                "challenge_id": ch_id,
                "left_photo_id": p_grandma["id"],
                "right_photo_id": p_xiaoman["id"],
                "image_b64": base64.b64encode(png_composite).decode("ascii"),
                "mime": "image/png",
            },
        )["composite"]
        comp_id = comp["id"]
        _check(comp["visible"] is False and "asset_id" not in comp, "composite leaked pre-consent")
        with transaction(db_path) as db:
            comp_asset_id = db.execute(
                "SELECT asset_id FROM composites WHERE id=?", (comp_id,)
            ).fetchone()[0]
        ids.update({"composite_id": comp_id, "composite_asset_id": comp_asset_id})

        _post_status(
            client, "/api/media/fetch", {"role": ROLE_XIAOMAN, "asset_id": comp_asset_id}, 403
        )
        _post_status(
            client, "/api/media/fetch", {"role": ROLE_GRANDMA, "asset_id": comp_asset_id}, 403
        )

        # Dual consent -> enters pairwise memory page; Dad remains excluded before family expansion.
        _post_json(
            client,
            "/api/challenges/composite-consent",
            {"role": ROLE_XIAOMAN, "composite_id": comp_id, "consent": True},
        )
        _post_status(
            client, "/api/media/fetch", {"role": ROLE_GRANDMA, "asset_id": comp_asset_id}, 403
        )
        consented = _post_json(
            client,
            "/api/challenges/composite-consent",
            {"role": ROLE_GRANDMA, "composite_id": comp_id, "consent": True},
        )["composite"]
        _check(consented["visible"] is True, "dual-consented composite must become visible")

        r_comp_0 = client.post(
            "/api/media/fetch", json={"role": ROLE_XIAOMAN, "asset_id": comp_asset_id}
        )
        r_comp_1 = client.post(
            "/api/media/fetch", json={"role": ROLE_GRANDMA, "asset_id": comp_asset_id}
        )
        _check(
            r_comp_0.status_code == 200 and r_comp_0.content.startswith(b"\x89PNG"),
            "Xiaoman must fetch dual-consented composite",
        )
        _check(
            r_comp_1.status_code == 200 and r_comp_1.content.startswith(b"\x89PNG"),
            "Grandma must fetch dual-consented composite",
        )
        _check(
            _post_json(client, "/api/challenges/composites", {"role": ROLE_DAD})["composites"]
            == [],
            "Dad must not see pairwise composite before family expansion",
        )
        _post_status(client, "/api/media/fetch", {"role": ROLE_DAD, "asset_id": comp_asset_id}, 403)

        steps.append(
            {
                "id": "step_6_challenge_and_cross_era_composite",
                "title": "小满与王奶奶同题盲答双同意揭晓 + 模拟旧照同龄照生成跨时空合影（爸爸不可见）",
                "passed": True,
                "details": {
                    "challenge_id": ch_id,
                    "composite_id": comp_id,
                    "unilateral_reveal_blocked": True,
                    "pre_consent_composite_blocked": 403,
                    "dad_excluded_before_family_scope": 403,
                    "simulated_media_notice": SIMULATED_MEDIA_NOTICE,
                },
            }
        )

        # ------------------------------------------------------------------
        # Step 7: C3 家庭词典确认加入 + 双向许可匿名匹配与互助交接
        #         + D1 明确关怀预览确认、已聊过抑制、静默时段延迟与安静陪伴开关
        # ------------------------------------------------------------------
        _post_status(
            client,
            "/api/glossary/add",
            {
                "role": ROLE_GRANDMA,
                "term": "秘密基地",
                "meaning": "后院老槐树下画画的角落",
                "confirmed": False,
            },
            422,
        )
        glossary_item = _post_json(
            client,
            "/api/glossary/add",
            {
                "role": ROLE_GRANDMA,
                "term": "秘密基地",
                "meaning": "后院老槐树下画画的角落",
                "confirmed": True,
            },
        )["term"]
        glossary_tid = glossary_item["id"]
        ids["glossary_term_id"] = glossary_tid
        _post_status(
            client,
            "/api/glossary/status",
            {"role": ROLE_XIAOMAN, "term_id": glossary_tid, "status": "revoked"},
            403,
        )

        opt0 = _post_json(
            client,
            "/api/help/optin",
            {"role": ROLE_XIAOMAN, "topics": ["上台紧张"], "allow_match": True},
        )
        _check(opt0["anonymous_match"]["has_match"] is False, "single opt-in must not match")
        opt2 = _post_json(
            client,
            "/api/help/optin",
            {"role": ROLE_DAD, "topics": ["上台紧张"], "allow_match": True},
        )
        _check(opt2["anonymous_match"]["has_match"] is True, "dual opt-in must match anonymously")
        match_json = json.dumps(opt2["anonymous_match"], ensure_ascii=False)
        _check(
            "小满" not in match_json and "王奶奶" not in match_json,
            f"anonymous match leaked identity: {match_json}",
        )

        _post_status(
            client,
            "/api/help/offer",
            {
                "role": ROLE_DAD,
                "recipient_role": ROLE_XIAOMAN,
                "topic": "上台紧张",
                "purpose": "分享登台前深呼吸小方法",
                "wording": "爸爸小时候上台前也会紧张，今晚陪你练一遍开场白好吗？",
                "confirmed": False,
            },
            422,
        )
        offer = _post_json(
            client,
            "/api/help/offer",
            {
                "role": ROLE_DAD,
                "recipient_role": ROLE_XIAOMAN,
                "topic": "上台紧张",
                "purpose": "分享登台前深呼吸小方法",
                "wording": "爸爸小时候上台前也会紧张，今晚陪你练一遍开场白好吗？",
                "confirmed": True,
            },
        )["offer"]
        offer_id = offer["id"]
        ids["help_offer_id"] = offer_id
        accepted_offer = _post_json(
            client,
            "/api/help/respond",
            {"role": ROLE_XIAOMAN, "offer_id": offer_id, "decision": "accept"},
        )["offer"]
        _check(
            accepted_offer["status"] == "handed_off" and accepted_offer["ai_stepped_back"] is True,
            f"expected handed_off after accept: {accepted_offer}",
        )

        # D1: Real WeChat push strictly disabled.
        _post_status(
            client,
            "/api/care/preview",
            {
                "role": ROLE_XIAOMAN,
                "topic": "测试外发",
                "wording": "不能走真实微信主动外发",
                "due_at": clock() + 3600.0,
                "channel": "wechat",
            },
            422,
        )

        # D1: Already-discussed suppression.
        care_sup = _post_json(
            client,
            "/api/care/preview",
            {
                "role": ROLE_XIAOMAN,
                "topic": "上台演讲",
                "wording": "明天上台演讲准备得怎么样啦？",
                "due_at": clock() + 7200.0,
                "channel": "in_app",
            },
        )["care"]
        care_sup_id = care_sup["id"]
        ids["suppressed_care_id"] = care_sup_id
        _post_json(client, "/api/care/confirm", {"role": ROLE_XIAOMAN, "care_id": care_sup_id})
        _post_json(
            client,
            "/api",
            {
                "role": ROLE_XIAOMAN,
                "action": "talk",
                "text": "我的上台演讲刚刚顺利结束啦",
                "event": "demo-care-discussed-1",
            },
        )
        mc_state_0 = _post_json(client, "/api/memory-care/state", {"role": ROLE_XIAOMAN})
        sup_entry = next(x for x in mc_state_0["care_items"] if x["id"] == care_sup_id)
        _check(
            sup_entry["status"] == "suppressed_discussed",
            f"expected suppressed_discussed, got {sup_entry}",
        )

        # D1: Quiet-hours deferral -> daytime simulated in-app dispatch -> explicit recipient ack.
        care_quiet = _post_json(
            client,
            "/api/care/preview",
            {
                "role": ROLE_XIAOMAN,
                "topic": "带好演出服",
                "wording": "记得把登台演出服放进书包哦。",
                "due_at": t_quiet_due,
                "channel": "simulated_in_app",
            },
        )["care"]
        care_quiet_id = care_quiet["id"]
        ids["quiet_deferred_care_id"] = care_quiet_id
        _post_json(client, "/api/care/confirm", {"role": ROLE_XIAOMAN, "care_id": care_quiet_id})

        # Enable Grandma's quiet companion mode (character & room animation only, zero mic/prompts).
        quiet_grandma = _post_json(
            client,
            "/api/quiet/set",
            {"role": ROLE_GRANDMA, "enabled": True, "quiet_start": 21, "quiet_end": 8},
        )["quiet_mode"]
        _check(
            quiet_grandma["quiet_mode"] is True
            and quiet_grandma["mic_listening"] is False
            and quiet_grandma["proactive_prompts"] is False,
            f"unexpected quiet companion state: {quiet_grandma}",
        )
        # Even a daytime reminder for Grandma is deferred while quiet companion mode is enabled.
        care_grandma_quiet = _post_json(
            client,
            "/api/care/preview",
            {
                "role": ROLE_GRANDMA,
                "topic": "午后喝温水",
                "wording": "安静陪伴开启时不打扰。",
                "due_at": t_day2_morning,
                "channel": "simulated_in_app",
            },
        )["care"]
        _post_json(
            client,
            "/api/care/confirm",
            {"role": ROLE_GRANDMA, "care_id": care_grandma_quiet["id"]},
        )

        # Check at 22:05 Shanghai (inside quiet hours 21:00-08:00): deferred, zero sends.
        clock.advance_to(t_quiet_check)
        sender_calls: list[str] = []

        def _sim_sender(payload: dict[str, Any]) -> dict[str, str]:
            sender_calls.append(payload["id"])
            return {"outcome": "accepted"}

        with transaction(db_path) as db:
            quiet_tick = memory_care.process_due_care(
                db, now=clock(), zone="Asia/Shanghai", channel_sender=_sim_sender
            )
        _check(
            care_quiet_id in quiet_tick["quiet_deferred"] and not sender_calls,
            f"quiet-hour reminder should be deferred: {quiet_tick}",
        )

        # Advance to next morning 08:30 Shanghai (outside quiet hours): Xiaoman's item delivers ONCE,
        # while Grandma's item stays deferred because her quiet companion mode is ON.
        clock.advance_to(t_day2_morning)
        with transaction(db_path) as db:
            day_tick = memory_care.process_due_care(
                db, now=clock(), zone="Asia/Shanghai", channel_sender=_sim_sender
            )
        _check(
            sender_calls == [care_quiet_id]
            and day_tick["delivery_report"]
            == {"simulated_ok": 1, "channel_accepted": 1, "recipient_visible": 0},
            f"unexpected daytime dispatch report: {day_tick}",
        )
        _check(
            care_grandma_quiet["id"] in day_tick["quiet_deferred"],
            "quiet companion mode must defer proactive reminders even during daytime",
        )

        # Verify channel_accepted != recipient_visible until recipient explicitly acknowledges.
        mc_pre_ack = _post_json(client, "/api/memory-care/state", {"role": ROLE_XIAOMAN})
        pre_ack_item = next(x for x in mc_pre_ack["care_items"] if x["id"] == care_quiet_id)
        _check(
            pre_ack_item["simulated_ok"] is True
            and pre_ack_item["channel_accepted"] is True
            and pre_ack_item["recipient_visible"] is False,
            f"recipient_visible must stay False before explicit ack: {pre_ack_item}",
        )
        acked = _post_json(
            client, "/api/care/ack", {"role": ROLE_XIAOMAN, "care_id": care_quiet_id}
        )["care"]
        _check(acked["recipient_visible"] is True, f"expected recipient_visible=True: {acked}")

        delivery_summary = {
            "simulated_ok": 1,
            "channel_accepted": 1,
            "recipient_visible": 1,
            "real_wechat_push_enabled": False,
        }
        steps.append(
            {
                "id": "step_7_glossary_help_and_care",
                "title": "家庭词典确认加入 + 双向许可匿名匹配互助交接 + 明确关怀确认、已聊过抑制、静默延迟与安静陪伴",
                "passed": True,
                "details": {
                    "glossary_term_id": glossary_tid,
                    "anonymous_match_has_match": True,
                    "help_offer_status": accepted_offer["status"],
                    "real_wechat_push_blocked": 422,
                    "discussed_care_status": sup_entry["status"],
                    "quiet_hours_deferred": True,
                    "quiet_companion_deferred": True,
                    "delivery_summary": delivery_summary,
                },
            }
        )

        # ------------------------------------------------------------------
        # Step 8: 撤回验证 (帽子合画 / 时空口袋 / 一侧合影照片 / 家庭词典)
        # ------------------------------------------------------------------
        # 8.1 撤回帽子合画授权 → 派生层消失且佩戴复原，原 v1 保留
        hat_rev = _post_json(
            client,
            "/api/creations/revoke",
            {"role": ROLE_XIAOMAN, "creation_id": hat_cid, "target_role": ROLE_GRANDMA},
        )["revoked"]
        _check(hat_v2_id in hat_rev["revoked_versions"], f"v2 not cascaded: {hat_rev}")
        _check(hat_rev["pruned_room_items"] >= 1, f"equipped v2 hat not reset: {hat_rev}")
        xiaoman_hats_after = _post_json(client, "/api/creations/list", {"role": ROLE_XIAOMAN})
        grandma_hats_after = _post_json(client, "/api/creations/list", {"role": ROLE_GRANDMA})
        _check(
            len(xiaoman_hats_after["creations"]) == 1
            and xiaoman_hats_after["creations"][0]["version_id"] == hat_v1_id
            and xiaoman_hats_after["equipped_hat"] is None,
            f"expected v1 retained and equipped hat reset: {xiaoman_hats_after}",
        )
        _check(grandma_hats_after["creations"] == [], "Grandma must no longer see revoked hat")
        ask_hat_after = _post_json(
            client,
            "/api",
            {
                "role": ROLE_XIAOMAN,
                "action": "talk",
                "text": "这顶帽子是谁画的？",
                "event": "demo-hat-provenance-after-revoke",
            },
        )
        _check("王奶奶" not in ask_hat_after["reply"], ask_hat_after["reply"])

        # 8.2 撤回时空口袋 → 音频读取立即 403
        _post_json(client, "/api/pockets/revoke", {"role": ROLE_DAD, "pocket_id": time_pid})
        _post_json(client, "/api/pockets/revoke", {"role": ROLE_DAD, "pocket_id": sit_pid})
        _post_status(
            client, "/api/media/fetch", {"role": ROLE_XIAOMAN, "asset_id": time_asset_id}, 403
        )
        _post_status(
            client, "/api/media/fetch", {"role": ROLE_XIAOMAN, "asset_id": sit_asset_id}, 403
        )
        _post_status(client, "/api/pockets/open", {"role": ROLE_XIAOMAN, "pocket_id": time_pid}, 403)
        inbox_after_rev = _post_json(client, "/api/pockets/list", {"role": ROLE_XIAOMAN})["inbox"]
        _check(
            all(p["id"] not in (time_pid, sit_pid) for p in inbox_after_rev),
            "revoked pockets must vanish from recipient inbox",
        )

        # 8.3 撤回一侧合影照片 → 合影立即消失、另一侧私有原件仍完好
        _post_json(
            client,
            "/api/challenges/photo-revoke",
            {"role": ROLE_GRANDMA, "photo_id": p_grandma["id"]},
        )
        _check(
            _post_json(client, "/api/challenges/composites", {"role": ROLE_XIAOMAN})["composites"]
            == [],
            "composite must disappear for Xiaoman after Grandma revokes photo",
        )
        _check(
            _post_json(client, "/api/challenges/composites", {"role": ROLE_GRANDMA})["composites"]
            == [],
            "composite must disappear for Grandma after photo revoke",
        )
        _post_status(
            client, "/api/media/fetch", {"role": ROLE_XIAOMAN, "asset_id": comp_asset_id}, 403
        )
        _post_status(
            client,
            "/api/media/fetch",
            {"role": ROLE_XIAOMAN, "asset_id": p_grandma["asset_id"]},
            403,
        )
        r_xiaoman_orig = client.post(
            "/api/media/fetch",
            json={"role": ROLE_XIAOMAN, "asset_id": p_xiaoman["asset_id"]},
        )
        _check(
            r_xiaoman_orig.status_code == 200 and r_xiaoman_orig.content.startswith(b"\x89PNG"),
            "Xiaoman's private original photo must remain intact after Grandma revokes hers",
        )

        # 8.4 撤回家庭词典 → 立即失效
        rev_glossary = _post_json(
            client,
            "/api/glossary/status",
            {"role": ROLE_GRANDMA, "term_id": glossary_tid, "status": "revoked"},
        )["term"]
        _check(
            rev_glossary["status"] == "revoked" and rev_glossary["meaning"] == "",
            f"unexpected revoked glossary state: {rev_glossary}",
        )
        mc_after_glossary_rev = _post_json(
            client, "/api/memory-care/state", {"role": ROLE_XIAOMAN}
        )
        _check(
            all(g["id"] != glossary_tid for g in mc_after_glossary_rev["glossary"]),
            "revoked glossary term must disappear immediately for family members",
        )
        with transaction(db_path) as db:
            xm_row = dict(
                db.execute("SELECT * FROM members WHERE account='sim_a' AND peer='sim_1'").fetchone()
            )
            active_glossary = memory_care.list_glossary(db, xm_row, include_inactive=False)
        _check(
            all(g["id"] != glossary_tid for g in active_glossary),
            "revoked glossary term must not be active for retrieval",
        )

        steps.append(
            {
                "id": "step_8_revocations",
                "title": "撤回验证：帽子合画派生清除复原、时空口袋音频403、合影消失且对侧原件完好、家庭词典立即失效",
                "passed": True,
                "details": {
                    "hat_v2_revoked": True,
                    "hat_equipped_reset": True,
                    "hat_v1_preserved": True,
                    "pocket_audio_fetch_after_revoke": 403,
                    "composite_fetch_after_one_side_revoke": 403,
                    "other_side_private_original_intact": 200,
                    "glossary_revoked_immediately": True,
                },
            }
        )
    finally:
        client.close()

    return {
        "all_passed": all(step["passed"] for step in steps),
        "mode": "offline_ephemeral_storyline",
        "simulated_media_notice": SIMULATED_MEDIA_NOTICE,
        "fictional_members": member_names,
        "delivery_summary": delivery_summary,
        "steps": steps,
        "ids": ids,
        "not_verified_here": list(NOT_VERIFIED_HERE),
    }


def run_full_demo_storyline(db_path: Path | None = None) -> dict[str, Any]:
    """Run the complete Stage D2 storyline end-to-end against an isolated temporary SQLite DB."""
    if db_path is None:
        with tempfile.TemporaryDirectory(prefix="nhb-demo-storyline-") as tmp:
            target = Path(tmp) / "storyline.sqlite3"
            return _execute_storyline(target)
    safe_path = _validate_safe_demo_db_path(db_path)
    safe_path.parent.mkdir(parents=True, exist_ok=True)
    return _execute_storyline(safe_path)


def seed_demo_database(db_path: Path, *, now: float | None = None) -> dict[str, Any]:
    """Populate a fresh temporary SQLite DB up to the pre-revocation live showcase state.

    Refuses to touch ``.local/``, ``~/.nhb``, ``app/``, or existing non-empty databases.
    Returns all created resource IDs so a presenter can open the live PWA on this temp DB
    and demonstrate every feature plus live revocation immediately.
    """
    safe_path = _validate_safe_demo_db_path(db_path)
    safe_path.parent.mkdir(parents=True, exist_ok=True)
    members = _load_fictional_members()
    member_names = [m["member"] for m in members]

    base_now = float(time.time() if now is None else now)
    clock = DemoClock(base_now - 180.0)
    client, _, _ = _build_demo_client(safe_path, clock, asr_script=["明天我要上台"])

    wav_sound_photo = make_synthetic_wav(freq_hz=520.0, duration_ms=520)
    wav_dad_time = make_synthetic_wav(freq_hz=330.0, duration_ms=580)
    wav_dad_locked = make_synthetic_wav(freq_hz=300.0, duration_ms=480)
    wav_dad_courage = make_synthetic_wav(freq_hz=360.0, duration_ms=500)
    wav_reply_after = make_synthetic_wav(freq_hz=480.0, duration_ms=460)

    png_grandma = make_synthetic_png((214, 179, 132), (176, 138, 92))
    png_xiaoman = make_synthetic_png((116, 178, 232), (242, 214, 128))
    png_composite = make_synthetic_composite_png((214, 179, 132), (116, 178, 232))

    try:
        # 1. 小满说「明天我要上台」→ 团团短答
        stage_talk = _post_json(
            client,
            "/api",
            {
                "role": ROLE_XIAOMAN,
                "action": "talk",
                "text": "明天我要上台",
                "event": "seed-stage-1",
            },
        )

        # 2 & 3. B2 帽子合画（小满画 v1 -> 授权王奶奶 -> 王奶奶加缎带 v2 -> 小满佩戴）
        c_v1 = _post_json(
            client,
            "/api/creations/create",
            {
                "role": ROLE_XIAOMAN,
                "name": "小满的登台幸运帽",
                "strokes": HAT_BASE_STROKES,
                "show_attribution": True,
            },
        )["creation"]
        hat_cid = c_v1["creation_id"]
        hat_v1_id = c_v1["version_id"]
        _post_json(
            client,
            "/api/creations/share",
            {
                "role": ROLE_XIAOMAN,
                "creation_id": hat_cid,
                "target_role": ROLE_GRANDMA,
                "allow_remix": True,
                "allow_attribution": True,
            },
        )
        hat_v2_id = _post_json(
            client,
            "/api/creations/collaborate",
            {
                "role": ROLE_GRANDMA,
                "creation_id": hat_cid,
                "parent_version_id": hat_v1_id,
                "name": "登台幸运帽·奶奶加缎带",
                "strokes": HAT_RIBBON_STROKES,
                "show_attribution": True,
            },
        )["result"]["version_id"]
        _post_json(
            client,
            "/api/room/equip",
            {
                "role": ROLE_XIAOMAN,
                "slot": "hat",
                "item_type": "creation_version",
                "ref_id": hat_v2_id,
                "title": "登台幸运帽·奶奶加缎带",
            },
        )

        # 4. B3 喂团团 + 奶奶声音照片分享给小满 + 小满播放产生无泄露使用回响
        _post_json(
            client,
            "/api/room/feed",
            {
                "role": ROLE_XIAOMAN,
                "food_name": "小奶黄酥",
                "note": "登台前先喂团团吃点心",
            },
        )
        sp = _post_json(
            client,
            "/api/sound-photos/create",
            {
                "role": ROLE_GRANDMA,
                "title": "老水壶烧水（模拟素材）",
                "clue": "咕噜咕噜冒白气，烧开就会轻轻吹哨",
                "answer": "老水壶烧水",
                "story": f"{SIMULATED_MEDIA_NOTICE}：奶奶灶台边烧水时哼歌的声音。",
                "audio_b64": base64.b64encode(wav_sound_photo).decode("ascii"),
                "mime": "audio/wav",
                "duration_ms": 520,
                "share_roles": [ROLE_XIAOMAN],
            },
        )["sound_photo"]
        _post_json(
            client,
            "/api/sound-photos/play",
            {
                "role": ROLE_XIAOMAN,
                "sound_photo_id": sp["id"],
                "guess": "老水壶烧水",
                "reveal": True,
            },
        )

        # 5. C1 爸爸封存明早加油时空口袋（已到期打开并回复）+ 未来锁定口袋 + 勇气情境口袋（待现场点开）
        time_pocket = _post_json(
            client,
            "/api/pockets/create",
            {
                "role": ROLE_DAD,
                "recipient_role": ROLE_XIAOMAN,
                "title": "明早加油（模拟素材）",
                "text_body": f"{SIMULATED_MEDIA_NOTICE}：小满，上台前深呼吸三下，爸爸给你鼓掌！",
                "audio_b64": base64.b64encode(wav_dad_time).decode("ascii"),
                "mime": "audio/wav",
                "duration_ms": 580,
                "open_mode": "time",
                "unlock_at": base_now - 60.0,
                "sender_tz": "Asia/Shanghai",
            },
        )["pocket"]
        time_pid = time_pocket["id"]

        clock.advance_to(base_now)
        opened_time = _post_json(
            client, "/api/pockets/open", {"role": ROLE_XIAOMAN, "pocket_id": time_pid}
        )["pocket"]
        _post_json(client, "/api/pockets/played", {"role": ROLE_XIAOMAN, "pocket_id": time_pid})
        reply_pid = _post_json(
            client,
            "/api/pockets/reply",
            {
                "role": ROLE_XIAOMAN,
                "pocket_id": time_pid,
                "title": "后来怎么样了",
                "text_body": f"{SIMULATED_MEDIA_NOTICE}：爸爸我顺利唱完啦，大家都鼓掌了！",
                "audio_b64": base64.b64encode(wav_reply_after).decode("ascii"),
                "mime": "audio/wav",
                "duration_ms": 460,
            },
        )["pocket"]["id"]

        locked_pid = _post_json(
            client,
            "/api/pockets/create",
            {
                "role": ROLE_DAD,
                "recipient_role": ROLE_XIAOMAN,
                "title": "演出后庆功小彩蛋（模拟素材·未到期）",
                "text_body": f"{SIMULATED_MEDIA_NOTICE}：演出结束回家吃你最爱的桂花糕！",
                "audio_b64": base64.b64encode(wav_dad_locked).decode("ascii"),
                "mime": "audio/wav",
                "duration_ms": 480,
                "open_mode": "time",
                "unlock_at": base_now + 7200.0,
                "sender_tz": "Asia/Shanghai",
            },
        )["pocket"]["id"]

        sit_pid = _post_json(
            client,
            "/api/pockets/create",
            {
                "role": ROLE_DAD,
                "recipient_role": ROLE_XIAOMAN,
                "title": "我需要一点勇气（模拟素材）",
                "text_body": f"{SIMULATED_MEDIA_NOTICE}：紧张也没关系，爸爸一直在台下支持你。",
                "audio_b64": base64.b64encode(wav_dad_courage).decode("ascii"),
                "mime": "audio/wav",
                "duration_ms": 500,
                "open_mode": "situation",
                "situation_key": "courage",
                "sender_tz": "Asia/Shanghai",
            },
        )["pocket"]["id"]

        # 6. C2 同题盲答双同意揭晓 + 模拟旧照/同龄照 + 双同意跨时空合影（未扩至全家）
        ch_id = _post_json(
            client,
            "/api/challenges/create",
            {"role": ROLE_XIAOMAN, "prompt": "你小时候最喜欢在哪里玩？"},
        )["challenge"]["id"]
        _post_json(
            client,
            "/api/challenges/answer",
            {
                "role": ROLE_XIAOMAN,
                "challenge_id": ch_id,
                "guess_text": "奶奶小时候大概最喜欢在院子大树下跳皮筋",
                "answer_text": "我最喜欢在后院老槐树下画小帽子",
                "consent_reveal": True,
            },
        )
        _post_json(
            client,
            "/api/challenges/answer",
            {
                "role": ROLE_GRANDMA,
                "challenge_id": ch_id,
                "guess_text": "小满肯定最喜欢在阳台或者院子里画画",
                "answer_text": "我十岁时最喜欢在巷口石榴树下乘凉听收音机",
                "consent_reveal": True,
            },
        )
        p_grandma = _post_json(
            client,
            "/api/challenges/photo",
            {
                "role": ROLE_GRANDMA,
                "challenge_id": ch_id,
                "image_b64": base64.b64encode(png_grandma).decode("ascii"),
                "mime": "image/png",
                "age_label": "10岁（模拟旧照）",
                "story": f"{SIMULATED_MEDIA_NOTICE}：十岁夏天在巷口石榴树下的示意旧照。",
                "allow_reference": True,
                "allow_composite": True,
                "reference_roles": [ROLE_XIAOMAN],
            },
        )["photo"]
        p_xiaoman = _post_json(
            client,
            "/api/challenges/photo",
            {
                "role": ROLE_XIAOMAN,
                "challenge_id": ch_id,
                "image_b64": base64.b64encode(png_xiaoman).decode("ascii"),
                "mime": "image/png",
                "age_label": "10岁（模拟同龄照）",
                "story": f"{SIMULATED_MEDIA_NOTICE}：在后院老槐树下对齐姿势拍的示意同龄照。",
                "allow_reference": True,
                "allow_composite": True,
                "reference_roles": [ROLE_GRANDMA],
            },
        )["photo"]
        comp = _post_json(
            client,
            "/api/challenges/composite",
            {
                "role": ROLE_XIAOMAN,
                "challenge_id": ch_id,
                "left_photo_id": p_grandma["id"],
                "right_photo_id": p_xiaoman["id"],
                "image_b64": base64.b64encode(png_composite).decode("ascii"),
                "mime": "image/png",
            },
        )["composite"]
        comp_id = comp["id"]
        _post_json(
            client,
            "/api/challenges/composite-consent",
            {"role": ROLE_XIAOMAN, "composite_id": comp_id, "consent": True},
        )
        consented_comp = _post_json(
            client,
            "/api/challenges/composite-consent",
            {"role": ROLE_GRANDMA, "composite_id": comp_id, "consent": True},
        )["composite"]
        comp_asset_id = consented_comp["asset_id"]

        # 7. C3 家庭词典 + 双向许可互助交接 + D1 明确关怀与安静陪伴开关（撤回前展示态）
        glossary_tid = _post_json(
            client,
            "/api/glossary/add",
            {
                "role": ROLE_GRANDMA,
                "term": "秘密基地",
                "meaning": "后院老槐树下画画的角落",
                "confirmed": True,
            },
        )["term"]["id"]
        _post_json(
            client,
            "/api/help/optin",
            {"role": ROLE_XIAOMAN, "topics": ["上台紧张"], "allow_match": True},
        )
        _post_json(
            client,
            "/api/help/optin",
            {"role": ROLE_DAD, "topics": ["上台紧张"], "allow_match": True},
        )
        offer_id = _post_json(
            client,
            "/api/help/offer",
            {
                "role": ROLE_DAD,
                "recipient_role": ROLE_XIAOMAN,
                "topic": "上台紧张",
                "purpose": "分享登台前深呼吸小方法",
                "wording": "爸爸小时候上台前也会紧张，今晚陪你练一遍开场白好吗？",
                "confirmed": True,
            },
        )["offer"]["id"]
        _post_json(
            client,
            "/api/help/respond",
            {"role": ROLE_XIAOMAN, "offer_id": offer_id, "decision": "accept"},
        )

        sup_care_id = _post_json(
            client,
            "/api/care/preview",
            {
                "role": ROLE_XIAOMAN,
                "topic": "上台演讲",
                "wording": "明天上台演讲准备得怎么样啦？",
                "due_at": base_now + 7200.0,
                "channel": "in_app",
            },
        )["care"]["id"]
        _post_json(client, "/api/care/confirm", {"role": ROLE_XIAOMAN, "care_id": sup_care_id})
        _post_json(
            client,
            "/api",
            {
                "role": ROLE_XIAOMAN,
                "action": "talk",
                "text": "我的上台演讲刚刚顺利结束啦",
                "event": "seed-care-discussed-1",
            },
        )

        upcoming_care_id = _post_json(
            client,
            "/api/care/preview",
            {
                "role": ROLE_XIAOMAN,
                "topic": "带好演出服",
                "wording": "记得把登台演出服放进书包哦。",
                "due_at": base_now + 3600.0,
                "channel": "in_app",
            },
        )["care"]["id"]
        _post_json(client, "/api/care/confirm", {"role": ROLE_XIAOMAN, "care_id": upcoming_care_id})

        _post_json(
            client,
            "/api/quiet/set",
            {"role": ROLE_GRANDMA, "enabled": True, "quiet_start": 21, "quiet_end": 8},
        )
    finally:
        client.close()

    return {
        "seeded": True,
        "db_path": str(safe_path),
        "media_dir": str(family_media.default_media_dir(safe_path)),
        "seeded_at": base_now,
        "simulated_media_notice": SIMULATED_MEDIA_NOTICE,
        "fictional_members": member_names,
        "stage_reply": stage_talk["reply"],
        "revocation_demo_ids": {
            "creation_id": hat_cid,
            "creation_v1_id": hat_v1_id,
            "creation_v2_id": hat_v2_id,
            "sound_photo_id": sp["id"],
            "sound_photo_asset_id": sp["asset_id"],
            "time_pocket_id": time_pid,
            "time_pocket_asset_id": opened_time["asset_id"],
            "locked_pocket_id": locked_pid,
            "situation_pocket_id": sit_pid,
            "reply_pocket_id": reply_pid,
            "challenge_id": ch_id,
            "grandma_photo_id": p_grandma["id"],
            "grandma_photo_asset_id": p_grandma["asset_id"],
            "xiaoman_photo_id": p_xiaoman["id"],
            "xiaoman_photo_asset_id": p_xiaoman["asset_id"],
            "composite_id": comp_id,
            "composite_asset_id": comp_asset_id,
            "glossary_term_id": glossary_tid,
            "help_offer_id": offer_id,
            "suppressed_care_id": sup_care_id,
            "upcoming_care_id": upcoming_care_id,
        },
        "live_revocation_guide": [
            "小满（角色 0）在「成长」撤回 creation_id 对王奶奶的授权 → 缎带派生层消失且佩戴复原",
            "爸爸（角色 2）在「时空口袋」撤回 time_pocket_id → 小满原声读取立即 403",
            "王奶奶（角色 1）在「回忆」撤回 grandma_photo_id → 跨时空合影消失、小满私有原件仍完好",
            "王奶奶（角色 1）在「家话词典」撤回 glossary_term_id → 词典条目立即失效",
        ],
        "not_verified_here": list(NOT_VERIFIED_HERE),
    }


def offline_demo_checklist() -> dict[str, Any]:
    """Return the independent offline text & local-creation walkthrough checklist."""
    return {
        "title": "团团断网离线演示清单（文字与本地 B1 创作）",
        "simulated_media_notice": SIMULATED_MEDIA_NOTICE,
        "honesty_rules": [
            "绝不伪装在线大模型回答：断网发送聊天或语音时，界面必须诚实提示当前离线，待恢复连接后再试。",
            "绝不伪装真实送达或云端同步：断网状态下不显示“已发送给家人”或“已微信送达”。",
            "Service Worker（app/sw.js）仅缓存静态白名单外壳，严格排除 /api 与家庭私有媒体二进制。",
            "断网时云端语音转写/播报降级不可用，文字输入框与 B1 本地帽子画板保持可用。",
        ],
        "preconditions": [
            "先在有网络或本机临时演示服务在线时打开一次 PWA，确保 Service Worker 完成安装并预缓存静态外壳。",
            "切换浏览器 DevTools Network -> Offline 或开启手机飞行模式，再按以下清单逐项演示。",
        ],
        "cached_shell_assets": [
            "/",
            "/style.css",
            "/main.js",
            "/voice.js",
            "/recorder.js",
            "/voice_player.js",
            "/hat_studio.js",
            "/room.svg",
            "/icon-192.png",
            "/icon-512.png",
            "/manifest.webmanifest",
        ],
        "local_storage_boundaries": {
            "hat_studio_indexeddb": "nhb_hat_studio_v1",
            "role_isolation": "不同角色的本地草稿与佩戴状态按角色隔离保存，不跨成员串用。",
            "api_cached_in_sw": False,
            "media_cached_in_sw": False,
        },
        "steps": [
            {
                "id": "offline_1_cached_shell",
                "title": "离线打开已缓存的 PWA 小屋外壳",
                "action": "在 Offline 状态下刷新首页，确认团团形象、底部导航、文字输入框与帽子画板入口正常呈现。",
                "expected": "静态外壳由 Service Worker 缓存秒开，不报错白屏，且不请求外部 CDN。",
            },
            {
                "id": "offline_2_honest_text_and_voice_notice",
                "title": "断网文字与语音诚实降级提示",
                "action": "在离线状态尝试发送文字「明天我要上台」或按住说话。",
                "expected": "前端明确显示离线提示（如「小屋暂时离线，恢复连接后再试」），不伪造团团在线回复，也不伪造任何跨人投递状态。",
            },
            {
                "id": "offline_3_b1_local_hat_drawing",
                "title": "本地 B1 帽子画板离线手绘与即画即戴",
                "action": "打开「成长」→「画一顶帽子」，使用选色/粗细/橡皮/撤销绘制一顶小帽子并保存佩戴。",
                "expected": "矢量笔画写入当前角色的 IndexedDB（nhb_hat_studio_v1），团团头顶立即安全叠加新帽子且不遮挡眼睛，不涉及服务端上传。",
            },
            {
                "id": "offline_4_reload_and_role_isolation",
                "title": "离线刷新持久化与角色隔离校验",
                "action": "保持 Offline 刷新页面，确认当前角色仍戴着本地帽子；切到王奶奶或爸爸确认看不到小满的本地草稿。",
                "expected": "当前角色本地帽子持久保留，其余角色互不可见，零数据串户。",
            },
            {
                "id": "offline_5_reconnect_manual_share",
                "title": "恢复联网后的显式手动分享",
                "action": "关闭 Offline 恢复连接后，仅在用户主动点击同步/分享给指定家人时才发起授权请求。",
                "expected": "离线草稿不会在恢复联网瞬间后台静默外发，所有跨人可见均须用户显式授权。",
            },
        ],
        "not_verified_offline": [
            "云端大模型对话",
            "真实云 ASR/TTS",
            "跨成员服务端同步与授权",
            "真实微信送达",
        ],
    }


def _parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="团团 Stage D2 离线虚构演示数据与全主线校验脚本"
    )
    group = parser.add_mutually_exclusive_group()
    group.add_argument(
        "--ephemeral",
        action="store_true",
        help="在隔离临时库运行完整 D2 主线与撤回验证（默认）",
    )
    group.add_argument(
        "--seed",
        type=Path,
        default=None,
        help="在指定全新临时路径生成撤回前演示库（拒绝写入 .local/）",
    )
    group.add_argument(
        "--checklist",
        action="store_true",
        help="输出独立断网离线文字与本地创作演示清单",
    )
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = _parse_args(argv)
    if args.checklist:
        result = offline_demo_checklist()
        print(json.dumps(result, ensure_ascii=False, indent=2))
        return 0
    if args.seed is not None:
        result = seed_demo_database(args.seed)
        print(json.dumps(result, ensure_ascii=False, indent=2))
        return 0
    result = run_full_demo_storyline()
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0 if result.get("all_passed") else 1


if __name__ == "__main__":
    sys.exit(main())
