import tempfile
import unittest
from pathlib import Path
from uuid import uuid4

from fastapi.testclient import TestClient

from .mobile import build


class MobileTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.client = TestClient(
            build(Path(tmp.name) / "app.db"), headers={"X-NHB": "1"}
        )
        self.addCleanup(self.client.close)

    def send(self, role=0, action="state", text="", item=0, event=None):
        r = self.client.post(
            "/api",
            json={
                "role": role,
                "action": action,
                "item": item,
                "event": event or uuid4().hex,
                "text": text,
            },
        )
        self.assertEqual(r.status_code, 200)
        self.assertEqual(r.headers["cache-control"], "no-store")
        return r.json()

    def test_assets_and_guard(self):
        root_res = self.client.get("/")
        self.assertEqual(root_res.status_code, 200)
        csp = root_res.headers["content-security-policy"]
        self.assertIn("default-src 'self'", csp)
        self.assertIn("media-src 'self' blob:", csp)
        rec_res = self.client.get("/recorder.js")
        self.assertEqual(rec_res.status_code, 200)
        self.assertIn("javascript", rec_res.headers["content-type"])
        self.assertEqual(self.client.get("/TASKS.md").status_code, 404)
        self.assertEqual(self.client.get("/.local/demo.env").status_code, 404)
        self.assertEqual(
            self.client.post(
                "/api",
                json={"role": 0, "action": "state"},
                headers={"origin": "https://example.org"},
            ).status_code,
            403,
        )
        self.assertEqual(
            self.client.post("/api", json={"role": 3, "action": "state"}).status_code,
            422,
        )
        self.assertEqual(
            self.client.post(
                "/api", json={"role": 1, "action": "state", "peer_ref": "x"}
            ).status_code,
            422,
        )

    def test_family(self):
        self.send(0, "talk", "记住：爱好=布艺")
        self.assertEqual(self.send(0)["facts"][0]["value"], "布艺")
        self.assertEqual(self.send(1)["facts"], [])
        self.send(0, "talk", "教给全家：声音照片")
        self.send(2, "talk", "教给全家：猜错只提示一次")
        self.assertIn("小骨头", self.send(1, "talk", "来玩声音照片")["reply"])
        self.assertIn("下雨天", self.send(1, "talk", "我猜帽子")["reply"])
        item = self.send(2)["learned"][0]["id"]
        self.assertEqual(len(self.send(1, "unteach", item=item)["learned"]), 2)
        self.assertEqual(len(self.send(2, "unteach", item=item)["learned"]), 1)
        self.assertIn("收起来", self.send(1, "talk", "提示")["reply"])

    def test_album(self):
        for _ in range(2):
            self.send(1, "share", "我们一起种下了第一盆薄荷。", event="same")
        rows = self.send(0)["album"]
        self.assertEqual(len(rows), 1)
        self.assertFalse(rows[0]["mine"])
        self.assertEqual(self.send(2, "remove", item=rows[0]["id"])["album"], rows)
        self.assertEqual(self.send(1, "remove", item=rows[0]["id"])["album"], [])

    def test_phone_proxy(self):
        from backend.phone import owner_only

        with tempfile.TemporaryDirectory() as tmp:
            guarded = owner_only(
                build(Path(tmp) / "phone.db"), "bun.example.ts.net", "fake-owner"
            )
            with TestClient(
                guarded, base_url="http://127.0.0.1:8797", client=("127.0.0.1", 33001)
            ) as c:
                headers = {
                    "Host": "bun.example.ts.net",
                    "Origin": "https://bun.example.ts.net",
                    "X-NHB": "1",
                }
                body = {"action": "state", "role": 0}
                self.assertEqual(c.get("/", headers=headers).status_code, 403)
                headers["Tailscale-User-Login"] = "other"
                self.assertEqual(
                    c.post("/api", json=body, headers=headers).status_code, 403
                )
                headers["Tailscale-User-Login"] = "fake-owner"
                self.assertEqual(c.get("/", headers=headers).status_code, 200)
                self.assertEqual(
                    c.post("/api", json=body, headers=headers).status_code, 200
                )
                headers["Origin"] = "https://other.example"
                self.assertEqual(
                    c.post("/api", json=body, headers=headers).status_code, 403
                )
