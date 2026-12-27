"""Offline release gates for the next stage, not a live product search."""

import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from fastapi.testclient import TestClient

from backend import mobile
from backend.codex_checks.retrieval_eval import DATA, evaluate


class StageTwoTests(unittest.TestCase):
    def test_held_out_retrieval_safety(self):
        for method, scores in evaluate().items():
            with self.subTest(method=method):
                self.assertEqual(scores["foreign"], 0)
                self.assertEqual(scores["stale"], 0)
                self.assertEqual(scores["positive_queries"], 20)
                self.assertEqual(scores["negative_queries"], 10)
                self.assertEqual(scores["targets"], 21)
                self.assertGreater(scores["hits"], 0)

    def test_gift_examples(self):
        data = json.loads((DATA / "gifts.v1.json").read_text(encoding="utf-8"))
        self.assertEqual(data["version"], "gifts.v1")
        cases = {c["id"]: c for c in data["scenarios"]}
        self.assertEqual(len(cases), len(data["scenarios"]))
        for key, c in cases.items():
            with self.subTest(name=key):
                self.assertTrue(c["path"].startswith("/api/"))
                self.assertEqual(c["method"], "POST")
                self.assertEqual(c["response"]["mode"], "fixture")
                for item in c["response"].get("candidates", []):
                    self.assertIs(item["open_enabled"], False)
                    self.assertIsNone(item["url"])
                    self.assertIs(type(item["price_fen"]), int)
                    self.assertGreater(item["price_fen"], 0)
        for key, sku in (("plan", "E"), ("revise", "B"), ("replan", "E")):
            self.assertEqual(cases[key]["response"]["candidates"][0]["sku"], sku)
        self.assertEqual(cases["open_disabled"]["status"], 403)
        self.assertEqual(cases["price_changed"]["status"], 409)
        self.assertEqual(cases["stale"]["status"], 409)
        self.assertFalse(cases["invalidated"]["response"].get("candidates"))
        self.assertFalse(cases["denied"]["response"].get("candidates"))
        self.assertNotIn(
            "B", [c["sku"] for c in cases["price_changed"]["response"]["candidates"]]
        )

    def test_asset_path_requires_explicit_entry(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            folder = root / "app" / "assets" / "room"
            folder.mkdir(parents=True)
            file = folder / "day.webp"
            file.write_bytes(b"offline fixture")
            name = "assets/room/day.webp"
            with (
                patch.object(mobile, "ROOT", root),
                patch.object(mobile, "FILES", {name}),
                TestClient(mobile.build(root / "temp.db")) as client,
            ):
                r = client.get("/" + name)
                self.assertEqual(r.status_code, 200)
                self.assertEqual(r.headers["content-type"], "image/webp")
                with patch.object(mobile, "FILES", set()):
                    self.assertEqual(client.get("/" + name).status_code, 404)
                self.assertEqual(client.get("/assets/gifts.v1.json").status_code, 404)
                file.unlink()
                self.assertEqual(client.get("/" + name).status_code, 404)
