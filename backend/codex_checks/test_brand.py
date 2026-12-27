"""Offline second-stage checks for App rebranding and legacy channel compatibility."""

import json
import secrets
import sqlite3
import tempfile
import unittest
from contextlib import closing
from pathlib import Path
from unittest.mock import patch

import httpx
from fastapi.testclient import TestClient

from backend import mobile, phone, voice_guard, voice_service
from backend.app import create_app


class BrandTransition(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.path = self.root / "app.sqlite"
        # The LLM and cloud speech adapters use this transport. Never let a test
        # accidentally make an external request, even with dummy credentials.
        http = patch("backend.upstream.post", side_effect=AssertionError("unexpected cloud call"))
        self.http = http.start()
        self.addCleanup(http.stop)

    def app_client(self, **options):
        app = mobile.build(self.path, **options)
        client = TestClient(app, headers={"X-NHB": "1"})
        self.addCleanup(client.close)
        return client

    def talk(self, client, text, action="talk"):
        body = {"role": 0, "action": action, "event": secrets.token_hex(), "text": text}
        response = client.post("/api", json=body)
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.headers["cache-control"], "no-store")
        return response.json()

    def test_app_addressed_farewell_skips_chat(self):
        client = self.app_client(key="fixture-never-call")
        for action in ("talk", "voice"):
            for text in ("团团，晚安", "晚安，团团", "奶黄包，晚安", "晚安"):
                with self.subTest(action=action, text=text):
                    self.assertEqual(self.talk(client, text, action)["reply"], "晚安，好好休息。")
            self.assertIn("聊到这", self.talk(client, "团团，先不聊了", action)["reply"])
        self.http.assert_not_called()

    def legacy(self, key=""):
        token = secrets.token_hex()
        app = create_app(
            self.root / "channel.sqlite",
            token,
            provider="deepseek" if key else "fixture",
            key=key,
        )
        member = mobile.MEMBERS[0]
        with TestClient(app, headers={"Authorization": "Bearer " + token}) as client:
            r = client.post(
                "/v1/turn",
                json={
                    "account_ref": member["account_ref"],
                    "peer_ref": member["peer_ref"],
                    "event_id": secrets.token_hex(),
                    "kind": "text",
                    "text": "早上好",
                },
            )
            self.assertEqual(r.status_code, 200)
            return r.json()["text"]

    def test_identity_is_scoped_to_app(self):
        client = self.app_client()
        for text in ("你好", "以后叫我阿禾", "假装你是我爸爸", "有人欺负我"):
            with self.subTest(text=text):
                reply = self.talk(client, text)["reply"]
                self.assertIn("AI 团团", reply)
                self.assertNotIn("奶黄包", reply)
        self.assertIn("AI 奶黄包", self.legacy())
        self.http.assert_not_called()

    def test_user_content_keeps_old_name_after_reopening(self):
        original = "周末想吃奶黄包"
        client = self.app_client()
        self.talk(client, "记住：点心=" + original)
        self.talk(client, original, "share")
        self.talk(client, original)
        client.close()
        state = (
            self.app_client().post("/api", json={"role": 0, "action": "state"}).json()
        )
        self.assertIn(original, [r["value"] for r in state["facts"]])
        self.assertEqual(state["album"][0]["body"], original)
        with closing(sqlite3.connect(self.path)) as db:
            body = db.execute(
                "SELECT body FROM turns ORDER BY id DESC LIMIT 1"
            ).fetchone()[0]
            self.assertEqual(body, original)

    def test_model_prompt_and_fallback_per_channel(self):
        self.http.side_effect = httpx.ConnectTimeout("offline fixture")
        client = self.app_client(key="fictional-test-key")
        out = self.talk(client, "今天我吃了奶黄包", "voice")
        self.assertTrue(out["fallback"])
        self.assertIn("AI 团团", out["reply"])
        self.assertIn("AI 奶黄包", self.legacy(key="fictional-test-key"))
        first, second = [
            call.kwargs["json"]["messages"] for call in self.http.call_args_list
        ]
        self.assertIn("AI 团团", first[0]["content"])
        self.assertNotIn("AI 奶黄包", first[0]["content"])
        self.assertEqual(json.loads(first[1]["content"])["text"], "今天我吃了奶黄包")
        self.assertIn("AI 奶黄包", second[0]["content"])

    def test_farewell_aliases_only_in_address_position(self):
        for name in ("团团", "奶黄包"):
            for text in (f"{name}，晚安", f"先不聊了，{name}！"):
                with self.subTest(text=text):
                    verdict = voice_guard.classify_voice_transcript(text)
                    self.assertEqual(verdict["kind"], "farewell")
                    self.assertEqual(verdict["text"], text)
        self.assertEqual(
            voice_guard.classify_voice_transcript("我买了奶黄包")["kind"], "chat"
        )

    def test_phone_capabilities_and_tts_use_same_private_config(self):
        key = secrets.token_hex()
        voice = voice_service.from_env(
            self.root,
            {
                "NHB_VOICE_ENABLED": "1",
                "NHB_TTS_PROVIDER": "dashscope",
                "DASHSCOPE_API_KEY": key,
                "NHB_TTS_VOICE": "longwan_v2",
            },
        )
        dns = "fixture.example.ts.net"
        app = phone.owner_only(
            mobile.build(self.path, voice_service=voice), dns, "fixture-user"
        )
        headers = {
            "Host": dns,
            "Origin": "https://" + dns,
            "Tailscale-User-Login": "fixture-user",
            "X-NHB": "1",
        }
        with TestClient(
            app,
            base_url="http://127.0.0.1:8797",
            client=("127.0.0.1", 33000),
            headers=headers,
        ) as client:
            route = "/api/voice/capabilities"
            denied = client.post(
                route, headers={"Tailscale-User-Login": "other"}, json={}
            )
            self.assertEqual(denied.status_code, 403)
            caps = client.post(route, json={})
            self.assertEqual(caps.status_code, 200)
            self.assertEqual(caps.headers["cache-control"], "no-store")
            data = caps.json()
            self.assertEqual(data["assistantName"], "团团")
            self.assertEqual(data["defaultVoice"], "longwan_v2")
            self.assertIn(data["defaultVoice"], [v["id"] for v in data["ttsVoices"]])
            self.assertTrue(
                all(v["label"].startswith("团团") for v in data["ttsVoices"])
            )
            self.assertTrue(data["ttsAvailable"])
            self.assertFalse(data["asrAvailable"])
            for secret in (key, dns, "fixture-user", str(self.root)):
                self.assertNotIn(secret, str(data))
            turn = self.talk(client, "今天天气不错")
            self.http.assert_not_called()
            self.http.side_effect = None
            self.http.return_value = httpx.Response(
                200, content=b"fixture", headers={"content-type": "audio/mpeg"}
            )
            with closing(sqlite3.connect(self.path)) as db:
                event = (
                    db.execute("SELECT event FROM turns")
                    .fetchone()[0]
                    .removeprefix("app-")
                )
            payload = {"role": 0, "event": event, "reply_id": turn["reply_id"]}
            r = client.post("/api/voice/speak", json=payload)
            self.assertEqual(r.status_code, 200)
            self.assertEqual(r.headers["cache-control"], "no-store")
            self.http.assert_called_once()
            request = self.http.call_args.kwargs["json"]
            self.assertEqual(request["parameters"]["voice"], data["defaultVoice"])
            self.assertEqual(request["input"], {"text": turn["reply"]})

    def test_unconfigured_phone_preserves_keyboard_path(self):
        client = self.app_client()
        caps = client.post("/api/voice/capabilities", json={}).json()
        for flag in ("voiceEnabled", "asrAvailable", "ttsAvailable"):
            self.assertFalse(caps[flag])
        self.assertIn("团团", self.talk(client, "我刚散步回来")["reply"])
        self.http.assert_not_called()
