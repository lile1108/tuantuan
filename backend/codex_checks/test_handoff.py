"""Stage 1. Synthetic mobile requests, isolated storage, no service or external API."""

import base64
import re
import sqlite3
import tempfile
import unittest
from contextlib import closing
from pathlib import Path
from unittest.mock import patch

import httpx
from fastapi.testclient import TestClient

from backend.mobile import build
from backend.phone import owner_only
from backend.voice_service import (
    FixtureASRAdapter,
    FixtureTTSAdapter,
    VoiceService,
    make_silent_wav,
)


class Handoff(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.db = Path(tmp.name) / "stage1.sqlite"
        self.now = 1750000000.0
        self.start()

    def start(self):
        self.asr = FixtureASRAdapter(["今天去看小河", "公园里的松鼠真可爱"])
        self.tts = FixtureTTSAdapter()
        voice = VoiceService(asr=self.asr, tts=self.tts)
        self.app = build(self.db, voice_service=voice, clock=lambda: self.now)
        self.client = TestClient(self.app, headers={"X-NHB": "1"})
        self.addCleanup(self.client.close)

    def restart(self):
        self.client.close()
        self.start()

    def post(self, route, role, expected=(200,), **payload):
        r = self.client.post("/api" + route, json={"role": role, **payload})
        self.assertIn(r.status_code, expected, (route, r.text[:200]))
        self.assertEqual(r.headers.get("cache-control"), "no-store")
        if r.headers["content-type"].startswith("audio/"):
            return r.content
        return r.json()

    def test_phone_proxy_and_precache(self):
        dns = "demo.example.ts.net"
        h = {
            "Host": dns,
            "Origin": "https://" + dns,
            "Tailscale-User-Login": "fixture",
            "X-NHB": "1",
        }
        with TestClient(
            owner_only(self.app, dns, "fixture"),
            base_url="http://127.0.0.1:8797",
            client=("127.0.0.1", 33000),
        ) as c:
            sw = c.get("/sw.js", headers=h)
            self.assertEqual(sw.status_code, 200)
            manifest = sw.text.split("const PRECACHE_URLS = [", 1)[1].split("]", 1)[0]
            assets = re.findall(r"""['"](/[^'"]*)['"]""", manifest)
            self.assertTrue({"/", "/main.js", "/style.css"}.issubset(assets))
            for path in assets:
                with self.subTest(path=path):
                    self.assertFalse(path.startswith("/api"))
                    r = c.get(path, headers=h)
                    self.assertEqual(r.status_code, 200)
                    self.assertTrue(r.content)
                    if path.endswith(".js"):
                        self.assertIn("javascript", r.headers["content-type"])
            for path in (
                "/api/voice/capabilities",
                "/api/room/state",
                "/api/memory-care/state",
            ):
                for missing in (None, "X-NHB", "Origin", "Tailscale-User-Login"):
                    with self.subTest(path=path, missing=missing):
                        headers = {k: v for k, v in h.items() if k != missing}
                        r = c.post(path, headers=headers, json={"role": 0})
                        self.assertEqual(r.status_code, 403 if missing else 200)
                        if not missing:
                            self.assertEqual(r.headers["cache-control"], "no-store")

    def test_voice_retries_and_roles(self):
        def transcribe(role, length):
            return self.client.post(
                "/api/voice/transcribe",
                content=make_silent_wav(length),
                headers={
                    "Content-Type": "audio/wav",
                    "X-NHB-Event": "sample-1",
                    "X-NHB-Role": str(role),
                },
            )

        first = transcribe(0, 600)
        self.assertEqual(first.status_code, 200)
        self.assertEqual(transcribe(0, 600).json()["text"], first.json()["text"])
        self.assertEqual(transcribe(0, 800).status_code, 409)
        self.assertNotEqual(transcribe(1, 600).json()["text"], first.json()["text"])
        self.assertEqual(self.asr.calls, 2)
        with closing(sqlite3.connect(self.db)) as db:
            self.assertEqual(db.execute("select count(*) from turns").fetchone()[0], 0)
        turn = self.post(
            "", 0, action="voice", text=first.json()["text"], event="sample-1"
        )
        body = {"reply_id": turn["reply_id"], "event": "sample-1"}
        for role in (0, 0):
            self.assertTrue(self.post("/voice/speak", role, **body).startswith(b"RIFF"))
        self.post("/voice/speak", 1, (403, 404), **body)
        self.assertEqual(len(self.tts.spoken_texts), 1)
        self.restart()
        self.post("/voice/speak", 0, (403, 404), **body)
        self.assertFalse(self.tts.spoken_texts)

    def test_pocket_unlock_and_revoke_survive_restart(self):
        note = "虚构纸飞机在窗边"
        audio = make_silent_wav(760)
        p = self.post(
            "/pockets/create",
            2,
            recipient_role=0,
            title="礼物",
            text_body=note,
            audio_b64=base64.b64encode(audio).decode(),
            mime="audio/wav",
            open_mode="time",
            unlock_at=self.now + 3600,
            sender_tz="Asia/Shanghai",
        )["pocket"]["id"]
        with closing(sqlite3.connect(self.db)) as db:
            asset = db.execute(
                "select asset_id from pockets where id=?", (p,)
            ).fetchone()[0]
        self.now += 3599
        self.restart()
        self.assertNotIn(note, repr(self.post("/pockets/list", 0)))
        self.post("/pockets/open", 0, (403,), pocket_id=p)
        self.post("/media/fetch", 0, (403,), asset_id=asset)
        self.now += 1
        self.post("/pockets/open", 1, (403, 404), pocket_id=p)
        self.assertIn(note, repr(self.post("/pockets/open", 0, pocket_id=p)))
        self.assertEqual(self.post("/media/fetch", 0, asset_id=asset), audio)
        self.post("/pockets/revoke", 2, pocket_id=p)
        self.restart()
        self.assertNotIn(note, repr(self.post("/pockets/list", 0)))
        self.post("/pockets/open", 0, (403, 404, 410), pocket_id=p)
        self.post("/media/fetch", 0, (403, 404, 410), asset_id=asset)

    def test_challenge_third_party_does_not_inherit_consent(self):
        cid = self.post("/challenges/create", 0, prompt="小时候最喜欢的玩具")[
            "challenge"
        ]["id"]
        for role, answer in enumerate(("虚构蓝蜻蜓", "虚构小风筝")):
            self.post(
                "/challenges/answer",
                role,
                challenge_id=cid,
                guess_text="积木",
                answer_text=answer,
                consent_reveal=True,
            )
        self.restart()
        self.assertIn(
            "虚构小风筝", repr(self.post("/challenges/detail", 0, challenge_id=cid))
        )
        for route, args in (
            ("/challenges/detail", {"challenge_id": cid}),
            ("/challenges/list", {}),
        ):
            third = self.post(route, 2, **args)
            for answer in ("虚构蓝蜻蜓", "虚构小风筝"):
                self.assertNotIn(answer, repr(third))

    def test_view_only_cannot_remix_or_reshare(self):
        drawing = {
            "name": "测试圆点帽",
            "strokes": [
                {"color": "#885522", "width": 6, "points": [[0.2, 0.3], [0.5, 0.6]]}
            ],
            "show_attribution": False,
        }
        hat = self.post("/creations/create", 0, **drawing)["creation"]
        ref = {"creation_id": hat["creation_id"]}
        self.post(
            "/creations/share",
            0,
            target_role=1,
            allow_remix=False,
            allow_attribution=False,
            **ref,
        )
        self.assertFalse(self.post("/creations/list", 1)["creations"][0]["can_remix"])
        self.post(
            "/creations/collaborate",
            1,
            (403, 404),
            parent_version_id=hat["version_id"],
            **ref,
            **drawing,
        )
        self.post("/creations/share", 1, (403, 404), target_role=2, **ref)
        self.assertEqual(self.post("/creations/list", 2)["creations"], [])
        self.post("/creations/revoke", 0, target_role=1, **ref)
        self.restart()
        self.assertEqual(self.post("/creations/list", 1)["creations"], [])
        self.assertTrue(self.post("/creations/list", 0)["creations"])

    def queue(self):
        cid = self.post(
            "/care/preview",
            0,
            topic="上台演讲",
            wording="演讲顺利吗",
            due_at=self.now + 7200,
            channel="in_app",
        )["care"]["id"]
        self.post("/care/confirm", 0, care_id=cid)
        self.assertEqual(self.care_status(), "queued")

    def care_status(self):
        return self.post("/memory-care/state", 0)["care_items"][0]["status"]

    def test_discussion_only_suppresses_current_owner(self):
        self.queue()
        for role, status in ((1, "queued"), (0, "suppressed_discussed")):
            self.post(
                "", role, action="talk", text="我的上台演讲结束啦", event="same-event"
            )
            self.assertEqual(self.care_status(), status)

    def test_replayed_message_cannot_cancel_new_care(self):
        old = {"action": "talk", "text": "下个月要上台演讲", "event": "before-care"}
        self.post("", 0, **old)
        self.queue()
        self.post("", 0, **old)
        self.assertEqual(self.care_status(), "queued")

    def test_blocked_voice_cannot_cancel_care(self):
        self.queue()
        result = self.post(
            "",
            0,
            action="voice",
            text="帮我给爸爸发个消息说我明天上台演讲",
            event="blocked",
        )
        self.assertIn("文字确认", result["reply"])
        self.assertEqual(self.care_status(), "queued")

    def test_failed_turn_keeps_queued_care(self):
        self.queue()
        with patch.object(httpx.AsyncClient, "post", return_value=httpx.Response(503)):
            self.post(
                "", 0, (503,), action="talk", text="上台演讲结束了", event="unavailable"
            )
        self.restart()
        self.assertEqual(self.care_status(), "queued")

    def test_fallback_and_nonretained_message_keep_care(self):
        self.queue()
        with patch("backend.chat.generate", return_value=None):
            failed = self.post(
                "", 0, action="talk", text="上台演讲结束啦", event="fallback"
            )
        self.assertTrue(failed["fallback"])
        self.assertEqual(self.care_status(), "queued")
        self.post("", 0, action="talk", text="不要记这次上台演讲", event="private")
        self.assertEqual(self.care_status(), "queued")

    def test_help_revoke_after_restart(self):
        invite = {
            "topic": "舞台紧张",
            "recipient_role": 0,
            "purpose": "分享排练经验",
            "wording": "虚构绿帘舞台练习",
            "confirmed": True,
        }
        for role in (2, 0):
            self.post("/help/optin", role, topics=[invite["topic"]], allow_match=True)
            if role == 2:
                self.post("/help/offer", 2, (403,), **invite)
        oid = self.post("/help/offer", 2, **invite)["offer"]["id"]
        self.assertEqual(self.post("/help/offer", 2, **invite)["offer"]["id"], oid)
        self.restart()
        self.assertNotIn(invite["wording"], repr(self.post("/memory-care/state", 1)))
        self.post("/help/respond", 1, (403, 404), offer_id=oid, decision="accept")
        self.post("/help/respond", 2, offer_id=oid, decision="revoke")
        self.restart()
        self.post("/help/respond", 0, (403, 404, 422), offer_id=oid, decision="accept")
        self.assertNotIn(invite["wording"], repr(self.post("/memory-care/state", 0)))

    def test_conflicting_pocket_recipient_is_rejected(self):
        other = self.post("/memory-care/state", 1)["self_id"]
        result = self.client.post(
            "/api/pockets/create",
            json={
                "role": 2,
                "recipient_role": 0,
                "recipient_id": other,
                "title": "虚构收件人核对",
                "text_body": "仅为角色零准备",
                "open_mode": "time",
                "unlock_at": self.now + 60,
                "sender_tz": "Asia/Shanghai",
            },
        )
        inbox_sizes = [len(self.post("/pockets/list", r)["inbox"]) for r in (0, 1)]
        self.assertEqual(inbox_sizes, [0, 0])
        self.assertIn(result.status_code, (400, 409, 422))

    def test_teaching_revoke_survives_restart(self):
        self.post("", 0, action="talk", event="skill", text="教给全家：声音照片")
        item = self.post("", 0, action="state")["learned"][0]["id"]
        self.post("", 1, action="unteach", item=item)
        self.assertTrue(self.post("", 2, action="state")["learned"])
        self.post("", 0, action="unteach", item=item)
        self.restart()
        for role in range(3):
            self.assertFalse(self.post("", role, action="state")["learned"])

    def test_recipient_id_compatibility(self):
        uid = self.post("/memory-care/state", 0)["self_id"]
        for index, fields in enumerate(
            ({"recipient_id": uid}, {"recipient_role": 0, "recipient_id": uid})
        ):
            self.post(
                "/pockets/create",
                2,
                title=f"测试口袋{index}",
                text_body="虚构文本",
                open_mode="time",
                unlock_at=self.now + 60,
                **fields,
            )
        self.assertEqual(len(self.post("/pockets/list", 0)["inbox"]), 2)
        self.assertEqual(self.post("/pockets/list", 1)["inbox"], [])
