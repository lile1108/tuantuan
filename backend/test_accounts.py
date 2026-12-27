"""Independent account-mode tests: generated users and isolated SQLite only."""

import sqlite3
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from pathlib import Path

from fastapi.testclient import TestClient

from . import mobile
from .accounts import COOKIE

PASS = "synthetic long password 2026"
BASE = "https://localhost"


class Accounts(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.path = Path(folder.name) / "users.sqlite"
        self.now = 1760000000.0
        self.app = mobile.build(self.path, account_mode=True, clock=lambda: self.now)
        self.a = self.client()
        self.register(self.a, "alice")
        self.auth(self.a, "create", name="春天之家")

    def client(self):
        c = TestClient(self.app, base_url=BASE, headers={"X-NHB": "1", "Origin": BASE})
        self.addCleanup(c.close)
        return c

    def register(self, c, name):
        return self.auth(c, "register", username=name, password=PASS, display=name)

    def auth(self, c, route, status=200, **kw):
        r = c.post("/api/auth/" + route, json=kw)
        self.assertEqual(r.status_code, status, r.text[:100])
        obj = r.json()
        if obj.get("family"):
            c.headers["X-NHB-Family"] = obj["family"]["revision"]
        return obj

    def join(self, name):
        c = self.client()
        self.register(c, name)
        i = self.auth(self.a, "invite")
        self.auth(c, "join", confirmed=True, code=i["code"])
        self.auth(self.a, "me")
        return c

    def test_password_minimum(self):
        c = self.client()
        self.auth(c, "register", 422, username="test6", display="Test", password="12345")
        self.auth(c, "register", username="test6", display="Test", password="123456")
        self.auth(c, "password", 422, password="123456", new_password="short")
        self.auth(c, "password", password="123456", new_password="abcdef")
        self.auth(self.client(), "login", username="test6", password="abcdef")

    def test_gates(self):
        b = self.client()
        self.assertEqual(
            b.post("/api", json={"role": 0, "action": "state"}).status_code, 401
        )
        self.assertEqual(
            b.post(
                "/api/auth/me", headers={"Origin": "https://example.org"}
            ).status_code,
            403,
        )
        r = b.post(
            "/api/auth/register",
            json={"username": "bill", "display": "比尔", "password": PASS},
        )
        for flag in ["HttpOnly", "Secure", "SameSite=strict", "Path=/"]:
            self.assertIn(flag, r.headers["set-cookie"])
        self.assertEqual(
            b.post("/api", json={"role": 0, "action": "state"}).status_code, 403
        )
        self.auth(b, "create", name="独立家庭")
        self.assertEqual(
            b.post("/api", json={"role": 0, "action": "state"}).json()["members"],
            ["比尔"],
        )
        self.assertEqual(
            b.post("/api", json={"role": 1, "action": "state"}).status_code, 403
        )
        for api in (
            "room/state",
            "skills/list",
            "gifts/list",
            "memory-care/state",
            "wishes/list",
        ):
            self.assertEqual(b.post("/api/" + api, json={"role": 1}).status_code, 403)
        self.assertEqual(
            b.post(
                "/api/voice/transcribe",
                headers={"X-NHB-Role": "1", "X-NHB-Event": "e"},
                content=b"sample",
            ).status_code,
            403,
        )
        self.assertEqual(
            b.post("/api/challenges/photo", json={"role": 1}).status_code, 403
        )
        self.assertEqual(
            b.post(
                "/api/pockets/create", headers={"X-NHB-Role": "1"}, content=b"data"
            ).status_code,
            403,
        )
        self.auth(b, "remove", 403, member_id=1, confirmed=True)

    def test_join_and_remove(self):
        b = self.join("bobby")
        me = self.auth(b, "me")
        self.auth(b, "invite", 403)
        self.assertEqual(me["family"]["role"], 1)
        self.assertNotIn("invites", me)
        self.assertEqual(
            b.post(
                "/api",
                json={"role": 1, "action": "share", "event": "e1", "text": "测试卡片"},
            ).status_code,
            200,
        )
        self.assertIn(
            "测试卡片", self.a.post("/api", json={"role": 0, "action": "state"}).text
        )
        self.auth(
            self.a, "remove", member_id=me["family"]["members"][1]["id"], confirmed=True
        )
        self.assertFalse(self.auth(b, "me")["authenticated"])
        self.assertEqual(b.post("/api/skills/list", json={"role": 1}).status_code, 401)
        self.assertNotIn(
            "测试卡片", self.a.post("/api", json={"role": 0, "action": "state"}).text
        )
        self.assertIsNone(
            self.auth(b, "login", username="bobby", password=PASS)["family"]
        )

    def test_siblings_and_transfer(self):
        b = self.join("bobby")
        c = self.join("carol")
        d = self.join("daria")
        self.assertEqual(
            b.post("/api", json={"role": 1, "action": "state"}).status_code, 409
        )
        self.assertEqual(
            d.post("/api", json={"role": 3, "action": "state"}).json()["members"],
            ["alice", "bobby", "carol", "daria"],
        )
        self.assertEqual(d.post("/api/room/state", json={"role": 3}).status_code, 200)
        self.auth(self.a, "leave", 403, confirmed=True)
        self.auth(self.a, "transfer", member_id=2, confirmed=True)
        self.auth(self.a, "invite", 403)
        self.assertTrue(self.auth(b, "me")["family"]["is_admin"])
        self.auth(c, "me")
        self.auth(c, "leave", confirmed=True)
        self.assertEqual(self.auth(d, "me")["family"]["role"], 2)

    def test_single_use(self):
        b, c = self.client(), self.client()
        self.register(b, "bob")
        self.register(c, "carol")
        i = self.auth(self.a, "invite")
        self.assertNotIn(i["code"], str(self.auth(self.a, "me")))
        self.assertEqual(self.auth(b, "preview", code=i["code"])["name"], "春天之家")
        self.auth(b, "join", 422, code=i["code"])
        with ThreadPoolExecutor(2) as pool:
            statuses = list(
                pool.map(
                    lambda cli: (
                        cli.post(
                            "/api/auth/join",
                            json={"code": i["code"], "confirmed": True},
                        ).status_code
                    ),
                    [b, c],
                )
            )
        self.assertEqual(sorted(statuses), [200, 409])
        self.assertEqual(len(self.auth(self.a, "me")["family"]["members"]), 2)
        with closing(sqlite3.connect(self.path)) as db:
            dump = "".join(db.iterdump())
            for private in (i["code"], PASS, self.a.cookies.get(COOKIE)):
                self.assertNotIn(private, dump)

    def test_expiry_revoke_logout(self):
        b = self.client()
        self.register(b, "bob")
        i = self.auth(self.a, "invite")
        self.auth(self.a, "revoke", id=i["id"])
        self.auth(b, "join", 409, code=i["code"], confirmed=True)
        i = self.auth(self.a, "invite")
        self.now += 86401
        self.auth(b, "join", 409, code=i["code"], confirmed=True)
        self.auth(b, "logout")
        self.auth(b, "login", 401, username="bob", password=PASS + "x")
        self.auth(b, "login", username="bob", password=PASS)
        c = self.client()
        self.auth(c, "login", username="bob", password=PASS)
        self.auth(b, "password", password=PASS, new_password=PASS + "x")
        self.assertFalse(self.auth(c, "me")["authenticated"])
        self.auth(b, "logout-all")
        self.assertFalse(self.auth(b, "me")["authenticated"])
        self.now += 7 * 86400
        self.assertFalse(self.auth(self.a, "me")["authenticated"])

    def test_voice_and_private_memory(self):
        from .voice_service import FixtureASRAdapter, VoiceService, make_silent_wav

        asr = FixtureASRAdapter(script=["第一次测试", "第二次测试"])
        self.app = mobile.build(
            self.path,
            account_mode=True,
            clock=lambda: self.now,
            voice_service=VoiceService(asr=asr),
        )
        a = self.client()
        self.auth(a, "login", username="alice", password=PASS)
        b = self.client()
        self.register(b, "bob")
        self.auth(b, "create", name="独立家庭")
        payload = {
            "role": 0,
            "action": "talk",
            "text": "记住：花名=水仙",
            "event": "first",
        }
        r = a.post("/api", json=payload)
        self.assertEqual(r.status_code, 200)
        self.assertIn("水仙", r.text)
        self.assertNotIn(
            "水仙", b.post("/api", json={"role": 0, "action": "state"}).text
        )
        for client, phrase in [(a, "第一次测试"), (b, "第二次测试")]:
            r = client.post(
                "/api/voice/transcribe",
                headers={
                    "X-NHB-Role": "0",
                    "X-NHB-Event": "same",
                    "Content-Type": "audio/wav",
                },
                content=make_silent_wav(600),
            )
            self.assertEqual(r.status_code, 200)
            self.assertIn(phrase, r.text)
        self.assertEqual(asr.calls, 2)

    def test_owner_guard(self):
        from .phone import owner_only

        origin = "https://fixture.example.ts.net"
        app = mobile.build(self.path, account_mode=True, clock=lambda: self.now)
        guard = owner_only(
            app, origin[8:], "fixture-owner", allowed_logins=["second-user"]
        )
        with TestClient(
            guard,
            base_url=origin,
            client=("127.0.0.1", 32123),
            headers={"X-NHB": "1", "Origin": origin},
        ) as c:
            self.assertEqual(c.post("/api/auth/me", json={}).status_code, 403)
            self.assertEqual(
                c.post(
                    "/api/auth/me",
                    headers={"Tailscale-User-Login": "stranger"},
                    json={},
                ).status_code,
                403,
            )
            self.assertFalse(
                c.post(
                    "/api/auth/me",
                    headers={"Tailscale-User-Login": "second-user"},
                    json={},
                ).json()["authenticated"]
            )
            c.headers["Tailscale-User-Login"] = "fixture-owner"
            self.auth(c, "login", username="alice", password=PASS)
            self.assertEqual(
                c.post("/api", json={"role": 0, "action": "state"}).json()["members"],
                ["alice"],
            )
            self.assertEqual(
                c.post(
                    "/api/auth/me", headers={"Origin": "https://example.org"}
                ).status_code,
                403,
            )

    def test_temporary_limit(self):
        b = self.client()
        for _ in range(8):
            self.auth(b, "login", 401, username="alice", password=PASS + "x")
        self.auth(b, "login", 429, username="alice", password=PASS)
        self.now += 301
        self.auth(b, "login", username="alice", password=PASS)

    def test_sharing_revoke_and_rejoin(self):
        from .test_family_routes import SAMPLE_STROKES

        b = self.join("bob")
        other = self.client()
        self.register(other, "outsider")
        foreign = self.auth(other, "create", name="另一个家")["family"]["members"][0][
            "id"
        ]
        art = b.post(
            "/api/creations/create",
            json={"role": 1, "name": "测试帽子", "strokes": SAMPLE_STROKES},
        ).json()["creation"]
        base = {"role": 1, "creation_id": art["creation_id"]}
        self.assertIn(
            b.post(
                "/api/creations/share", json={**base, "target_id": foreign}
            ).status_code,
            (403, 404, 422),
        )
        self.assertEqual(
            b.post("/api/creations/share", json={**base, "target_role": 0}).status_code,
            200,
        )
        self.assertIn(
            "测试帽子", self.a.post("/api/creations/list", json={"role": 0}).text
        )
        self.auth(b, "leave", confirmed=True)
        self.auth(self.a, "me")
        self.assertNotIn(
            "测试帽子", self.a.post("/api/creations/list", json={"role": 0}).text
        )
        self.auth(b, "login", username="bob", password=PASS)
        self.auth(b, "join", code=self.auth(self.a, "invite")["code"], confirmed=True)
        self.assertNotIn(
            "测试帽子", b.post("/api/creations/list", json={"role": 1}).text
        )
