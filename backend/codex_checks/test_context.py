"""Offline handoff checks through the mobile API and actual chat context builder."""

import sqlite3
import tempfile
import unittest
from contextlib import closing
from pathlib import Path
from unittest.mock import patch
from uuid import uuid4

from fastapi.testclient import TestClient

from backend import chat, mobile


class ContextIsolation(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.path = Path(tmp.name) / "handoff.sqlite"
        app = mobile.build(self.path)
        self.client = TestClient(app, headers={"X-NHB": "1"})
        self.addCleanup(self.client.close)
        spy = patch.object(chat, "generate", wraps=chat.generate)
        self.generate = spy.start()
        self.addCleanup(spy.stop)

    def send(self, role, text, action="talk", event=None):
        response = self.client.post("/api", json={
            "role": role, "action": action, "text": text, "event": event or uuid4().hex
        })
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.headers["cache-control"], "no-store")
        return response.json()

    def context(self, role, action):
        self.generate.reset_mock()
        result = self.send(role, "我喜欢哪种灯光", action)
        self.generate.assert_called_once()
        provider, key, context = self.generate.call_args.args[:3]
        self.assertEqual((provider, key), ("fixture", ""))
        return context, result

    def test_private_preference_stays_with_owner_across_input_modes(self):
        self.send(1, "记住：灯光=杏色暖光")
        self.send(2, "记住：灯光=冰蓝冷光")
        for role, action, expected, forbidden in (
            (1, "voice", "杏色暖光", "冰蓝冷光"),
            (2, "talk", "冰蓝冷光", "杏色暖光"),
        ):
            with self.subTest(role=role):
                context, response = self.context(role, action)
                self.assertEqual(context["personal"].get("灯光"), expected)
                self.assertNotIn(forbidden, repr((context, response)))
        third = self.context(0, "talk")
        for private in ("杏色暖光", "冰蓝冷光"):
            self.assertNotIn(private, repr(third))

    def test_forget_removes_context_and_returned_facts(self):
        self.send(1, "记住：灯光=杏色暖光")
        self.assertIn("杏色暖光", repr(self.context(1, "talk")))
        self.send(1, "忘记：灯光")
        self.assertNotIn("杏色暖光", repr(self.context(1, "voice")))

    def test_replayed_voice_event_does_not_regenerate(self):
        first = self.send(2, "我喜欢哪种灯光", "voice", "fixture-replay")
        second = self.send(2, "我喜欢哪种灯光", "voice", "fixture-replay")
        self.generate.assert_called_once()
        # A replay may return the transport acknowledgement instead of the first reply.
        self.assertIn(second["reply"], (first["reply"], "这条已经收到啦。"))
        with closing(sqlite3.connect(self.path)) as db:
            rows = db.execute(
                "SELECT reply FROM turns WHERE event=?", ("app-fixture-replay",)
            ).fetchall()
        self.assertEqual(rows, [(first["reply"],)])
