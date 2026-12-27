"""Two independent app instances with synthetic transport identities, no network."""

import json
import re
import secrets
import sqlite3
import tempfile
import unittest
from contextlib import closing
from pathlib import Path
from unittest.mock import patch

from fastapi.testclient import TestClient

from . import app, mobile, test_accounts, wechat_link


class Linking(unittest.TestCase):
    client = test_accounts.Accounts.client
    register = test_accounts.Accounts.register
    auth = test_accounts.Accounts.auth
    join = test_accounts.Accounts.join

    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.path = Path(folder.name) / "people.db"
        self.source = self.path.with_name("wx.db")
        self.now = 1760000000.0
        self.app = mobile.build(
            self.path, account_mode=True, wechat_enabled=True, clock=lambda: self.now
        )
        self.a = self.client()
        self.register(self.a, "alice")
        self.auth(self.a, "create", name="春天之家")
        self.gateway()

    def gateway(self):
        key = secrets.token_hex()
        self.wx = TestClient(
            app.create_app(
                self.source, key, clock=lambda: self.now, link_store=self.path
            ),
            headers={"Authorization": "Bearer " + key},
        )
        self.addCleanup(self.wx.close)

    def send(self, text, idx=0, event=None, kind="text"):
        member = mobile.MEMBERS[idx]
        r = self.wx.post(
            "/v1/turn",
            json={
                "account_ref": member["account_ref"],
                "peer_ref": member["peer_ref"],
                "event_id": event or secrets.token_hex(),
                "kind": kind,
                "text": text,
            },
        )
        self.assertEqual(r.status_code, 200)
        return r.json().get("text", "ignored")

    def api(self, action, client=None, status=200, **fields):
        r = (client or self.a).post("/api/wechat/" + action, json=fields)
        self.assertEqual(r.status_code, status)
        return r.json()

    def start(self, c=None):
        return self.api("start", c, confirmed=True)["command"]

    def pair(self, c=None, idx=0):
        proof = re.search(r"复核码 (\d{8})", self.send(self.start(c), idx))[1]
        self.assertTrue(self.api("confirm", c, confirmed=True, proof=proof)["linked"])

    def state(self, client=None, role=0):
        r = (client or self.a).post("/api", json={"role": role, "action": "state"})
        self.assertEqual(r.status_code, 200)
        return {x["topic"]: x["value"] for x in r.json()["facts"]}

    def talk(self, text):
        self.assertEqual(
            self.a.post(
                "/api",
                json={
                    "role": 0,
                    "action": "talk",
                    "text": text,
                    "event": secrets.token_hex(),
                },
            ).status_code,
            200,
        )

    def test_two_way_and_replay(self):
        self.talk("记住：喜好=茉莉花茶")
        self.pair()
        self.assertIn("茉莉花茶", self.send("查看：喜好"))
        self.send("更正：喜好=薄荷茶", event="sample")
        self.assertEqual(self.state()["喜好"], "薄荷茶")
        self.talk("更正：喜好=桂花茶")
        self.gateway()
        self.assertEqual(self.send("更正：喜好=薄荷茶", event="sample"), "ignored")
        self.assertIn("桂花茶", self.send("查看：喜好"))
        self.send("忘记：喜好")
        self.assertNotIn("喜好", self.state())
        self.send("叫我小星")
        self.assertEqual(self.state()["称呼"], "小星")
        self.talk("忘记：称呼")
        self.assertNotIn("小星", self.send("查看：称呼"))

    def test_pair_guards(self):
        other = self.client()
        self.auth(other, "login", username="alice", password=test_accounts.PASS)
        self.api("start", status=422)
        cmd = self.start()
        self.assertIn("文字", self.send(cmd, kind="voice_transcript"))
        self.assertEqual(self.api("status")["pending"], "wechat")
        result = self.send(cmd, event="pair")
        proof = re.search(r"复核码 (\d{8})", result)[1]
        self.assertEqual(self.send(cmd, event="pair"), "ignored")
        self.assertNotIn("复核码", self.send(cmd, 1))
        self.assertEqual(self.api("status")["pending"], "proof")
        self.api("confirm", other, 409, confirmed=True, proof=proof)
        wrong = "00000000" if proof != "00000000" else "11111111"
        for _ in range(5):
            self.api("confirm", status=422, confirmed=True, proof=wrong)
        self.api("confirm", status=409, confirmed=True, proof=proof)
        for path in (self.path, self.source):
            with closing(sqlite3.connect(path)) as db:
                dump = "".join(db.iterdump())
                self.assertNotIn(cmd.split()[-1], dump)
                self.assertNotIn("'" + proof + "'", dump)
        cmd = self.start()
        self.now += 301
        self.assertNotIn("复核码", self.send(cmd))
        cmd = self.start()
        self.auth(self.a, "logout")
        self.assertNotIn("复核码", self.send(cmd))

    def test_no_takeover_or_cross_family(self):
        b = self.join("bob")
        self.pair()
        self.send("记住：私人物品=黄色雨伞")
        self.assertNotIn("私人物品", self.state(b, 1))
        self.assertNotIn("黄色雨伞", self.send("查看：私人物品", 1))
        self.assertNotIn("复核码", self.send(self.start(b)))
        self.pair(b, 1)
        self.assertNotIn("黄色雨伞", self.send("查看：私人物品", 1))
        self.send("记住：宠物=小狗", 1)
        self.auth(self.a, "remove", member_id=2, confirmed=True)
        self.assertNotIn("小狗", self.send("查看：宠物", 1))
        self.assertFalse(self.api("unlink", confirmed=True)["linked"])
        self.assertNotIn("黄色雨伞", self.send("查看：私人物品"))
        self.assertEqual(self.state()["私人物品"], "黄色雨伞")

    def test_old_memory_import_and_unlink(self):
        self.send("记住：城市=杭州")
        self.send("记住：茶叶=龙井")
        self.talk("记住：茶叶=普洱")
        self.pair()
        self.assertNotIn("城市", self.state())
        self.assertIn("复制", self.send("导入微信记忆：城市"))
        self.assertIn("未覆盖", self.send("导入微信记忆：茶叶"))
        self.assertEqual(self.state()["城市"], "杭州")
        self.assertEqual(self.state()["茶叶"], "普洱")
        self.send("解绑团团")
        self.assertFalse(self.api("status")["linked"])
        self.assertIn("龙井", self.send("查看：茶叶"))

    def test_no_history_or_family_tools(self):
        self.talk("这是只有应用里出现的私聊")
        self.talk("教给全家：一起散步")
        self.pair()
        self.send("记住：偏好=清茶")
        self.send("忘记：偏好", kind="voice_transcript")
        self.assertEqual(self.state()["偏好"], "清茶")
        with patch("backend.chat.generate", return_value=None) as gen:
            self.send("今天天气真好")
            context = gen.call_args.args[2]
            self.assertEqual(context["recent"], [])
            self.assertEqual(context["rules"], {})
            self.assertEqual(context["family_skills"], [])
            self.send("教给全家：新技能")
            gen.assert_called_once()
        for path in (self.path, self.source):
            with closing(sqlite3.connect(path)) as db:
                self.assertFalse(
                    db.execute(
                        "SELECT 1 FROM turns WHERE body=?", ("今天天气真好",)
                    ).fetchone()
                )

    def test_route_change(self):
        path = self.path.with_name("dummy.json")

        def mapped(peer):
            route = {
                "account_ref": "acct",
                "peer_ref": "peer",
                "channel": "openclaw-weixin",
                "account_id": "example",
                "peer_id": peer,
            }
            path.write_text(json.dumps({"mode": "demo", "routes": [route]}))
            return wechat_link.route_id("acct", "peer", path)

        self.assertNotEqual(mapped("one"), mapped("two"))
        with self.assertRaises(ValueError):
            wechat_link.route_id("acct", "unknown", path)

    def test_wish_revoked_by_cross_channel_correction(self):
        self.join("bob")
        self.pair()
        self.send("记住：灯光=偏好暖光")
        source = self.a.post("/api/wishes/list", json={"role": 0}).json()["sources"][0]
        self.assertEqual(source["topic"], "灯光")
        response = self.a.post(
            "/api/wishes/confirm",
            json={
                "role": 0,
                "event": "light",
                "target_role": 1,
                "expected_revision": 0,
                "confirmed": True,
                "key": "warm_light",
                "value": True,
                "scope": "gift",
                "expires_at": "2030-01-01T00:00:00Z",
                "allow": {"ranking": True},
                "topic": source["topic"],
                "source": source["source"],
            },
        )
        self.assertEqual(response.status_code, 200)
        self.assertTrue(
            self.a.post("/api/wishes/list", json={"role": 0}).json()["wishes"]
        )
        self.send("更正：灯光=偏好白光")
        self.assertEqual(
            self.a.post("/api/wishes/list", json={"role": 0}).json()["wishes"], []
        )
        with closing(sqlite3.connect(self.path)) as db:
            self.assertEqual(
                db.execute(
                    "SELECT count(*) FROM knowledge_vectors WHERE topic='灯光'"
                ).fetchone()[0],
                1,
            )

    def test_local_pause_and_cancel(self):
        cmd = self.start()
        self.api("cancel")
        self.assertNotIn("复核码", self.send(cmd))
        self.pair()
        self.assertIn("暂停", self.send("暂停"))
        self.assertIn("恢复", self.send("恢复"))
        self.assertIn("停止分享", self.send("撤回"))
        self.assertTrue(self.api("status")["linked"])
        self.assertIn("文字", self.send("解绑团团", kind="voice_transcript"))
        self.assertTrue(self.api("status")["linked"])
        self.api("unlink", confirmed=True)
        self.assertFalse(self.api("status")["linked"])
