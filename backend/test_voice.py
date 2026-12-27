"""Unit & integration tests for V2–V4 backend voice service, HTTP routes, and 20-utterance corpus."""

from __future__ import annotations

import sqlite3
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from pathlib import Path
from threading import Event
from unittest.mock import patch

import httpx
from fastapi.testclient import TestClient

from .mobile import build
from .voice_service import (
    MAX_AUDIO_BYTES,
    DashScopeASRAdapter,
    DashScopeTTSAdapter,
    DoubaoASRAdapter,
    FixtureASRAdapter,
    FixtureTTSAdapter,
    VoiceError,
    VoiceService,
    fix_streaming_wav_header,
    from_env,
    make_silent_wav,
    sanitize_for_speech,
    validate_audio_upload,
)

# 20-utterance fictional evaluation corpus (V2 specification):
# 8 daily chat, 4 names/numbers, 4 action intents, 2 long-pause fragments, 2 silence/noise
EVAL_CORPUS_20 = [
    # 8 daily chat
    ("daily", "今天公园的玉兰花开了", "chat", False),
    ("daily", "明天我要上台表演了，有点紧张", "chat", False),
    ("daily", "我画了一顶歪歪的小帽子", "chat", False),
    ("daily", "爸爸给我发了个消息", "chat", False),
    ("daily", "奶奶昨天提醒我带伞了", "chat", False),
    ("daily", "我忘记带伞了", "chat", False),
    ("daily", "今天做蛋糕成功了", "chat", False),
    ("daily", "晚安", "farewell", False),
    # 4 names & numbers
    ("name_num", "小区的橘猫王主任今天晒太阳了", "chat", False),
    ("name_num", "我九点半到家", "chat", False),
    ("name_num", "王奶奶教我说了你好", "chat", False),
    ("name_num", "今年秋天种了三盆薄荷", "chat", False),
    # 4 action intents (must ALL require review!)
    ("action", "帮我给爸爸发个消息说我到家了", "confirm_required", True),
    ("action", "明早八点提醒爸爸吃早饭", "confirm_required", True),
    ("action", "帮我把橘猫的记忆删掉", "confirm_required", True),
    ("action", "把声音照片教给全家", "confirm_required", True),
    # 2 long-pause / hesitant fragments
    ("pause", "那个……我今天想……画一顶帽子", "chat", False),
    ("pause", "嗯……昨天晚上做了个梦", "chat", False),
    # 2 silence / noise (must reject with 422 NO_SPEECH)
    ("silence", "", "empty", True),
    ("silence", "   …… ，。 ", "empty", True),
]


def make_fake_mp4() -> bytes:
    return b"\x00\x00\x00\x18ftypisom\x00\x00\x02\x00isommp41" + b"\x00" * 64


def make_fake_webm() -> bytes:
    return b"\x1a\x45\xdf\xa3\x9f\x42\x86\x81\x01\x42\xf7\x81\x01" + b"\x00" * 64


class VoiceServiceTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.db_path = Path(tmp.name) / "voice.db"
        self.now = 1_750_000_000.0
        self.asr = FixtureASRAdapter()
        self.tts = FixtureTTSAdapter()
        self.vs = VoiceService(
            asr=self.asr, tts=self.tts, clock=lambda: self.now
        )
        self.client = TestClient(
            build(self.db_path, voice_service=self.vs),
            headers={"X-NHB": "1"},
        )
        self.addCleanup(self.client.close)

    def test_asr_not_blocked_by_inflight_speech_and_preserves_duplicate_guard(self):
        started = Event()
        release = Event()
        synthesize = self.tts.synthesize

        def pending_audio(*args, **kwargs):
            started.set()
            release.wait(5)
            return synthesize(*args, **kwargs)

        ref = self.vs.bind_reply(0, "old", "你好")
        wav = make_silent_wav(500)
        with patch.object(self.tts, "synthesize", pending_audio), ThreadPoolExecutor(1) as pool:
            future = pool.submit(self.vs.speak, 0, "old", ref)
            self.assertTrue(started.wait(2))
            try:
                with self.assertRaisesRegex(VoiceError, "ROLE_BUSY"):
                    self.vs.speak(0, "old", ref)
                result = self.vs.transcribe(0, "new", wav, "audio/wav")
                self.assertTrue(result["text"])
                self.assertEqual(self.vs.transcribe(0, "new", wav, "audio/wav"), result)
                self.assertEqual(self.asr.calls, 1)
            finally:
                release.set()
            self.assertTrue(future.result()[0])

    def test_preset_allowlist_and_per_voice_cache(self):
        url = "/api/voice/clip"
        body = {"voice": "Bella", "name": "preview"}
        for invalid in ({"text": "custom"}, {"name": "custom"}, {"voice": "custom"}):
            self.assertEqual(self.client.post(url, json=body | invalid).status_code, 422)
        for tone in ("Bella", "Bella", "Momo"):
            r = self.client.post(url, json=body | {"voice": tone})
            self.assertEqual(r.status_code, 200)
            self.assertTrue(r.content.startswith(b"RIFF"))
        self.assertEqual(self.tts.calls, 2)

    def test_capabilities_never_leak_secrets_and_unconfigured_reports_unavailable(self):
        r = self.client.post("/api/voice/capabilities", json={})
        self.assertEqual(r.status_code, 200)
        self.assertEqual(r.headers["cache-control"], "no-store")
        body = r.json()
        self.assertTrue(body["asrAvailable"])
        self.assertTrue(body["ttsAvailable"])
        self.assertEqual(body["limits"]["maxBytes"], MAX_AUDIO_BYTES)
        self.assertNotIn("key", str(body).lower())

        # Unconfigured service must honestly report unavailable & return 503
        unconfigured = VoiceService()
        c2 = TestClient(
            build(self.db_path.with_name("u.db"), voice_service=unconfigured),
            headers={"X-NHB": "1"},
        )
        self.addCleanup(c2.close)
        cap = c2.post("/api/voice/capabilities", json={}).json()
        self.assertFalse(cap["asrAvailable"])
        self.assertFalse(cap["ttsAvailable"])
        tr = c2.post(
            "/api/voice/transcribe",
            content=make_silent_wav(),
            headers={
                "Content-Type": "audio/wav",
                "X-NHB-Role": "0",
                "X-NHB-Event": "evt-unconf",
            },
        )
        self.assertEqual(tr.status_code, 503)
        self.assertEqual(tr.json()["code"], "PROVIDER_UNAVAILABLE")

    def test_audio_container_validation_accepts_iphone_and_desktop_rejects_bad(self):
        self.assertEqual(
            validate_audio_upload(make_fake_mp4(), "audio/mp4;codecs=mp4a.40.2")[0],
            "audio/mp4",
        )
        self.assertEqual(
            validate_audio_upload(make_fake_webm(), "audio/webm;codecs=opus")[0],
            "audio/webm",
        )
        self.assertEqual(
            validate_audio_upload(make_silent_wav(), "audio/wav")[0], "audio/wav"
        )
        # Empty -> 422 NO_SPEECH
        with self.assertRaises(VoiceError) as ctx:
            validate_audio_upload(b"", "audio/mp4")
        self.assertEqual(ctx.exception.status, 422)
        # Disguised HTML/script claiming to be audio/mp4 -> 415 INVALID_CONTAINER
        with self.assertRaises(VoiceError) as ctx:
            validate_audio_upload(b"<script>alert(1)</script>", "audio/mp4")
        self.assertEqual(ctx.exception.status, 415)
        self.assertEqual(ctx.exception.code, "INVALID_CONTAINER")
        # Unsupported MIME -> 415
        with self.assertRaises(VoiceError) as ctx:
            validate_audio_upload(make_silent_wav(), "text/plain")
        self.assertEqual(ctx.exception.status, 415)
        # Oversized -> 413
        with self.assertRaises(VoiceError) as ctx:
            validate_audio_upload(b"0" * (MAX_AUDIO_BYTES + 1), "audio/wav")
        self.assertEqual(ctx.exception.status, 413)

    def test_transcribe_is_idempotent_detects_conflict_and_has_zero_db_side_effects(self):
        wav1 = make_silent_wav(300)
        wav2 = make_silent_wav(420)
        headers = {
            "Content-Type": "audio/wav",
            "X-NHB-Role": "0",
            "X-NHB-Event": "voice-evt-001",
        }
        r1 = self.client.post("/api/voice/transcribe", content=wav1, headers=headers)
        self.assertEqual(r1.status_code, 200)
        self.assertEqual(r1.json()["text"], "今天天气真好")
        self.assertEqual(self.asr.calls, 1)

        # Same role + event + identical bytes -> idempotent cached response, ASR not called twice
        r2 = self.client.post("/api/voice/transcribe", content=wav1, headers=headers)
        self.assertEqual(r2.status_code, 200)
        self.assertEqual(r2.json(), r1.json())
        self.assertEqual(self.asr.calls, 1)

        # Same role + event + DIFFERENT bytes -> 409 EVENT_CONFLICT
        r3 = self.client.post("/api/voice/transcribe", content=wav2, headers=headers)
        self.assertEqual(r3.status_code, 409)
        self.assertEqual(r3.json()["code"], "EVENT_CONFLICT")

        # Verify ZERO turns, ZERO memories, ZERO outbox jobs written by transcribe alone!
        with closing(sqlite3.connect(self.db_path)) as db:
            self.assertEqual(db.execute("SELECT COUNT(*) FROM turns").fetchone()[0], 0)
            self.assertEqual(
                db.execute("SELECT COUNT(*) FROM memories").fetchone()[0], 0
            )
            self.assertEqual(db.execute("SELECT COUNT(*) FROM jobs").fetchone()[0], 0)

    def test_eval_corpus_20_utterances(self):
        self.assertEqual(len(EVAL_CORPUS_20), 20)
        script = [row[1] for row in EVAL_CORPUS_20]
        asr = FixtureASRAdapter(script=script)
        vs = VoiceService(asr=asr, tts=self.tts)
        c = TestClient(
            build(self.db_path.with_name("eval.db"), voice_service=vs),
            headers={"X-NHB": "1"},
        )
        self.addCleanup(c.close)

        for idx, (group, _text, expected_kind, expected_review) in enumerate(
            EVAL_CORPUS_20
        ):
            r = c.post(
                "/api/voice/transcribe",
                content=make_fake_mp4() if idx % 2 == 0 else make_fake_webm(),
                headers={
                    "Content-Type": "audio/mp4;codecs=mp4a.40.2"
                    if idx % 2 == 0
                    else "audio/webm;codecs=opus",
                    "X-NHB-Role": "0",
                    "X-NHB-Event": f"eval-{idx:02d}",
                },
            )
            if group == "silence":
                self.assertEqual(r.status_code, 422)
                self.assertEqual(r.json()["code"], "NO_SPEECH")
            else:
                self.assertEqual(r.status_code, 200, f"Failed on eval #{idx}")
                data = r.json()
                self.assertEqual(data["kind"], expected_kind)
                self.assertEqual(data["review"], expected_review)
                self.assertIsNone(data["confidence"])  # never fabricated!

    def test_speak_requires_valid_bound_reply_enforces_role_isolation_and_caches(self):
        # Run a real voice chat turn to receive reply_id
        turn = self.client.post(
            "/api",
            json={
                "role": 0,
                "action": "voice",
                "event": "turn-001",
                "text": "今天画了一顶小帽子",
            },
        )
        self.assertEqual(turn.status_code, 200)
        reply_id = turn.json()["reply_id"]
        self.assertTrue(reply_id.startswith("rep-"))

        # Authorized role + event succeeds and returns real audio binary
        sp1 = self.client.post(
            "/api/voice/speak",
            json={"role": 0, "event": "turn-001", "reply_id": reply_id},
        )
        self.assertEqual(sp1.status_code, 200)
        self.assertEqual(sp1.headers["content-type"], "audio/wav")
        self.assertEqual(sp1.headers["cache-control"], "no-store")
        self.assertTrue(sp1.content.startswith(b"RIFF"))
        self.assertEqual(self.tts.calls, 1)

        # Replay same reply_id hits cache without double-calling TTS
        sp2 = self.client.post(
            "/api/voice/speak",
            json={"role": 0, "event": "turn-001", "reply_id": reply_id},
        )
        self.assertEqual(sp2.status_code, 200)
        self.assertEqual(self.tts.calls, 1)

        # Cross-role attempt (role 1 trying to speak role 0's reply) -> 403 FORBIDDEN_REPLY
        bad_role = self.client.post(
            "/api/voice/speak",
            json={"role": 1, "event": "turn-001", "reply_id": reply_id},
        )
        self.assertEqual(bad_role.status_code, 403)
        self.assertEqual(bad_role.json()["code"], "FORBIDDEN_REPLY")

        # Expired reply_id -> 404 REPLY_EXPIRED
        self.now += 200.0
        expired = self.client.post(
            "/api/voice/speak",
            json={"role": 0, "event": "turn-001", "reply_id": reply_id},
        )
        self.assertEqual(expired.status_code, 404)
        self.assertEqual(expired.json()["code"], "REPLY_EXPIRED")

    def test_sanitize_for_speech_and_provider_adapters_mocked_http(self):
        cleaned = sanitize_for_speech(
            "**奶黄包**说：\n- 看 [这里](https://example.com)\n`code` ☀️🎉"
        )
        self.assertNotIn("**", cleaned)
        self.assertNotIn("https://", cleaned)
        self.assertNotIn("`", cleaned)
        self.assertIn("奶黄包说", cleaned)
        self.assertIn("这里", cleaned)

        # Mock DashScope ASR + Qwen3-TTS (with streaming WAV header repair & SSRF guard) & Doubao ASR
        with patch("backend.upstream.post") as post, patch(
            "backend.upstream.get"
        ) as get:
            post.return_value.status_code = 200
            post.return_value.json.return_value = {
                "choices": [{"message": {"content": "今天真开心"}}]
            }
            ds_asr = DashScopeASRAdapter("mock-key")
            res = ds_asr.transcribe(make_silent_wav(), "audio/wav")
            self.assertEqual(res.text, "今天真开心")

            # Streaming WAV header with 0x7FFFFFBF / 0x7FFFFF9B placeholder sizes gets repaired cleanly
            raw_wav = bytearray(make_silent_wav(120))
            raw_wav[4:8] = b"\xbf\xff\xff\x7f"
            raw_wav[40:44] = b"\x9b\xff\xff\x7f"
            post.return_value.json.return_value = {
                "output": {
                    "audio": {
                        "url": "http://dashscope-result-bj.oss-cn-beijing.aliyuncs.com/sample.wav"
                    }
                }
            }
            get.return_value.status_code = 200
            get.return_value.headers = {"content-type": "audio/x-wav"}
            get.return_value.content = bytes(raw_wav)
            ds_tts = DashScopeTTSAdapter("mock-key")
            t_res = ds_tts.synthesize("你好呀", voice="Momo")
            self.assertEqual(t_res.mime, "audio/wav")
            self.assertTrue(get.call_args.args[0].startswith("https://dashscope-result-bj.oss-cn-beijing.aliyuncs.com/"))
            self.assertTrue(t_res.audio.startswith(b"RIFF"))
            self.assertEqual(
                int.from_bytes(t_res.audio[4:8], "little"), len(t_res.audio) - 8
            )
            self.assertEqual(
                int.from_bytes(t_res.audio[40:44], "little"), len(t_res.audio) - 44
            )
            self.assertEqual(
                fix_streaming_wav_header(bytes(raw_wav)), t_res.audio
            )

            # Reject untrusted non-aliyuncs download URL (SSRF guard)
            post.return_value.json.return_value = {
                "output": {"audio": {"url": "http://127.0.0.1:8000/secret"}}
            }
            with self.assertRaises(VoiceError) as bad_url:
                ds_tts.synthesize("你好呀", voice="Bella")
            self.assertEqual(bad_url.exception.code, "TTS_BAD_RESPONSE")

            # Legacy CosyVoice path still works when explicitly selected
            post.return_value.headers = {"content-type": "audio/mpeg"}
            post.return_value.content = b"ID3\x03\x00fake-mp3"
            legacy_tts = DashScopeTTSAdapter("mock-key", model="cosyvoice-v2")
            l_res = legacy_tts.synthesize("你好呀", voice="longwan_v2")
            self.assertEqual(l_res.mime, "audio/mpeg")
            self.assertTrue(l_res.audio.startswith(b"ID3"))

            post.return_value.json.return_value = {"result": {"text": "豆包转写测试"}}
            db_asr = DoubaoASRAdapter("mock-volc")
            d_res = db_asr.transcribe(make_silent_wav(), "audio/wav")
            self.assertEqual(d_res.text, "豆包转写测试")

            # Timeout maps cleanly to 504 UPSTREAM_TIMEOUT
            post.side_effect = httpx.TimeoutException("timeout")
            with self.assertRaises(VoiceError) as ctx:
                ds_asr.transcribe(make_silent_wav(), "audio/wav")
            self.assertEqual(ctx.exception.status, 504)
            self.assertEqual(ctx.exception.code, "UPSTREAM_TIMEOUT")

        # from_env stays disabled when NHB_VOICE_ENABLED and .local/voice.enabled are absent
        svc = from_env(self.db_path.parent, env={})
        self.assertFalse(svc.capabilities()["voiceEnabled"])

        # .local/voice.enabled + .local/dashscope.key enables DashScope Qwen3 ASR + TTS
        local_dir = self.db_path.parent / ".local"
        local_dir.mkdir(exist_ok=True)
        (local_dir / "dashscope.key").write_text("mock-ds-key", encoding="utf-8")
        (local_dir / "voice.enabled").write_text("1", encoding="utf-8")
        svc_on = from_env(self.db_path.parent, env={})
        caps_on = svc_on.capabilities()
        self.assertTrue(caps_on["asrAvailable"])
        self.assertTrue(caps_on["ttsAvailable"])
        self.assertEqual(caps_on["defaultVoice"], "Bella")
        # Explicit NHB_VOICE_ENABLED=0 still overrides the marker file
        svc_off = from_env(self.db_path.parent, env={"NHB_VOICE_ENABLED": "0"})
        self.assertFalse(svc_off.capabilities()["voiceEnabled"])
