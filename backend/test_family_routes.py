"""HTTP-level integration tests for B2, B3, C1, C2, and authorized media endpoints on mobile.build."""

from __future__ import annotations

import base64
import json
import struct
import tempfile
import unittest
import zlib
from pathlib import Path

from fastapi.testclient import TestClient

from backend.app import transaction
from backend.mobile import build as build_mobile


def _make_wav_bytes() -> bytes:
    pcm = b"\x00\x00" * 400
    header = struct.pack(
        "<4sI4s4sIHHIIHH4sI",
        b"RIFF",
        36 + len(pcm),
        b"WAVE",
        b"fmt ",
        16,
        1,
        1,
        8000,
        16000,
        2,
        16,
        b"data",
        len(pcm),
    )
    return header + pcm


def _make_png_bytes(width: int = 8, height: int = 8) -> bytes:
    def chunk(tag: bytes, payload: bytes) -> bytes:
        return (
            struct.pack(">I", len(payload))
            + tag
            + payload
            + struct.pack(">I", zlib.crc32(tag + payload) & 0xFFFFFFFF)
        )

    ihdr = struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0)
    raw = b"".join(b"\x00" + b"\xf5\xc8\x5b" * width for _ in range(height))
    return (
        b"\x89PNG\r\n\x1a\n"
        + chunk(b"IHDR", ihdr)
        + chunk(b"IDAT", zlib.compress(raw))
        + chunk(b"IEND", b"")
    )


SAMPLE_STROKES = [
    {"color": "#eb5e48", "width": 8, "points": [[0.2, 0.7], [0.5, 0.2], [0.8, 0.7]]},
]
RIBBON_STROKES = [
    {"color": "#3c7f63", "width": 6, "points": [[0.3, 0.65], [0.7, 0.65]]},
]


class FamilyRoutesTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.now = 1_750_000_000.0
        self.db_path = Path(self.tmp.name) / "app.db"
        self.app = build_mobile(self.db_path, clock=lambda: self.now)
        self.client = TestClient(self.app, headers={"X-NHB": "1"})
        self.addCleanup(self.client.close)

    def test_csrf_header_and_csp_enforced(self) -> None:
        r_no_hdr = self.client.post("/api/creations/list", json={"role": 0}, headers={"X-NHB": ""})
        self.assertEqual(r_no_hdr.status_code, 403)
        r_index = self.client.get("/")
        self.assertEqual(r_index.status_code, 200)
        csp = r_index.headers.get("content-security-policy", "")
        self.assertIn("media-src 'self' blob:", csp)
        self.assertIn("img-src 'self' blob:", csp)

    def test_b2_hat_cocreation_provenance_and_revoke(self) -> None:
        # Role 0 (小满) creates v1 hat, shares with Role 1 (王奶奶) allowing remix & attribution.
        r_create = self.client.post(
            "/api/creations/create",
            json={"role": 0, "name": "歪歪小太阳帽", "strokes": SAMPLE_STROKES, "show_attribution": True},
        )
        self.assertEqual(r_create.status_code, 200)
        c_v1 = r_create.json()["creation"]
        cid, v1_id = c_v1["creation_id"], c_v1["version_id"]

        # Role 1 cannot see before share
        r_list_1_before = self.client.post("/api/creations/list", json={"role": 1})
        self.assertEqual(r_list_1_before.json()["creations"], [])

        r_share = self.client.post(
            "/api/creations/share",
            json={"role": 0, "creation_id": cid, "target_role": 1, "allow_remix": True, "allow_attribution": True},
        )
        self.assertEqual(r_share.status_code, 200)

        # Role 1 sees v1 with can_remix=True, adds ribbon layer v2
        r_list_1 = self.client.post("/api/creations/list", json={"role": 1}).json()
        self.assertEqual(len(r_list_1["creations"]), 1)
        self.assertTrue(r_list_1["creations"][0]["can_remix"])

        r_collab = self.client.post(
            "/api/creations/collaborate",
            json={
                "role": 1,
                "creation_id": cid,
                "parent_version_id": v1_id,
                "name": "太阳帽·奶奶加缎带",
                "strokes": RIBBON_STROKES,
                "show_attribution": True,
            },
        )
        self.assertEqual(r_collab.status_code, 200)
        v2_id = r_collab.json()["result"]["version_id"]

        # Role 0 equips v2 and asks "帽子是谁画的" -> deterministic authorized provenance
        r_eq = self.client.post(
            "/api/room/equip",
            json={"role": 0, "slot": "hat", "item_type": "creation_version", "ref_id": v2_id, "title": "太阳帽·奶奶加缎带"},
        )
        self.assertEqual(r_eq.status_code, 200)
        r_ask = self.client.post(
            "/api",
            json={"role": 0, "action": "talk", "text": "这顶帽子是谁画的？", "event": "ask-hat-1"},
        )
        self.assertEqual(r_ask.status_code, 200)
        self.assertIn("小满", r_ask.json()["reply"])
        self.assertIn("王奶奶", r_ask.json()["reply"])

        # Role 0 revokes share -> v2 cascades away & equipped hat resets cleanly, while v1 remains
        r_rev = self.client.post("/api/creations/revoke", json={"role": 0, "creation_id": cid, "target_role": 1})
        self.assertEqual(r_rev.status_code, 200)
        r_ask_after = self.client.post(
            "/api",
            json={"role": 0, "action": "talk", "text": "帽子是谁画的", "event": "ask-hat-2"},
        )
        self.assertNotIn("王奶奶", r_ask_after.json()["reply"])
        self.assertEqual(self.client.post("/api/creations/list", json={"role": 1}).json()["creations"], [])
        self.assertEqual(len(self.client.post("/api/creations/list", json={"role": 0}).json()["creations"]), 1)

    def test_b3_feed_sound_photo_and_usage_feedback(self) -> None:
        r_feed = self.client.post("/api/room/feed", json={"role": 0, "food_name": "桂花糕"})
        self.assertEqual(r_feed.status_code, 200)
        self.assertEqual(r_feed.json()["feed"]["food"], "桂花糕")

        # Create real-audio sound photo via raw binary + X-NHB-Meta
        wav = _make_wav_bytes()
        meta_b64 = base64.urlsafe_b64encode(
            json.dumps(
                {
                    "title": "厨房煎鱼声",
                    "clue": "晚饭前滋滋响",
                    "answer": "煎鱼",
                    "story": "奶奶做红烧鱼的声音",
                    "duration_ms": 1500,
                    "share_roles": [0],
                },
                ensure_ascii=False,
            ).encode("utf-8")
        ).decode("ascii")
        r_sp = self.client.post(
            "/api/sound-photos/create",
            content=wav,
            headers={"Content-Type": "audio/wav", "X-NHB-Role": "1", "X-NHB-Meta": meta_b64},
        )
        self.assertEqual(r_sp.status_code, 200)
        sp = r_sp.json()["sound_photo"]
        sp_id, asset_id = sp["id"], sp["asset_id"]

        # Role 0 (shared) can fetch audio & play; Role 2 (unshared) gets 403!
        r_fetch_0 = self.client.post("/api/media/fetch", json={"role": 0, "asset_id": asset_id})
        self.assertEqual(r_fetch_0.status_code, 200)
        self.assertTrue(r_fetch_0.content.startswith(b"RIFF"))
        r_fetch_2 = self.client.post("/api/media/fetch", json={"role": 2, "asset_id": asset_id})
        self.assertEqual(r_fetch_2.status_code, 403)

        # Role 0 plays -> Role 1 gets usage feedback without leaking Role 0's name or chat
        r_play = self.client.post(
            "/api/sound-photos/play", json={"role": 0, "sound_photo_id": sp_id, "guess": "煎鱼"}
        )
        self.assertEqual(r_play.status_code, 200)
        r_room_1 = self.client.post("/api/room/state", json={"role": 1}).json()
        self.assertEqual(len(r_room_1["feedback"]), 1)
        self.assertNotIn("小满", r_room_1["feedback"][0]["summary"])

        # Revoke stops Role 0 audio fetch immediately
        r_rev = self.client.post("/api/sound-photos/revoke", json={"role": 1, "sound_photo_id": sp_id})
        self.assertEqual(r_rev.status_code, 200)
        self.assertEqual(
            self.client.post("/api/media/fetch", json={"role": 0, "asset_id": asset_id}).status_code, 403
        )

    def test_c1_pockets_time_lock_anti_bypass_and_revoke(self) -> None:
        wav = _make_wav_bytes()
        unlock_at = self.now + 3600.0
        r_create = self.client.post(
            "/api/pockets/create",
            json={
                "role": 2,
                "recipient_role": 0,
                "title": "明早加油口袋",
                "text_body": "上台别紧张，爸爸支持你！",
                "audio_b64": base64.b64encode(wav).decode("ascii"),
                "mime": "audio/wav",
                "open_mode": "time",
                "unlock_at": unlock_at,
                "sender_tz": "Asia/Shanghai",
            },
        )
        self.assertEqual(r_create.status_code, 200)
        pocket = r_create.json()["pocket"]
        pid = pocket["id"]
        self.assertNotIn("asset_id", pocket)
        with transaction(self.db_path) as db:
            asset_id = db.execute("SELECT asset_id FROM pockets WHERE id=?", (pid,)).fetchone()[0]

        # Before unlock: list hides text_body & asset_id; open & media/fetch both return 403 locked!
        inbox_0 = self.client.post("/api/pockets/list", json={"role": 0}).json()["inbox"]
        self.assertEqual(len(inbox_0), 1)
        self.assertNotIn("text_body", inbox_0[0])
        self.assertNotIn("asset_id", inbox_0[0])
        self.assertEqual(
            self.client.post("/api/pockets/open", json={"role": 0, "pocket_id": pid}).status_code, 403
        )
        self.assertEqual(
            self.client.post("/api/media/fetch", json={"role": 0, "asset_id": asset_id}).status_code, 403
        )

        # Advance controlled clock -> recipient opens & plays; third party (Role 1) still 403!
        self.now = unlock_at + 10.0
        r_open = self.client.post("/api/pockets/open", json={"role": 0, "pocket_id": pid})
        self.assertEqual(r_open.status_code, 200)
        self.assertIn("爸爸支持你", r_open.json()["pocket"]["text_body"])
        self.assertEqual(
            self.client.post("/api/media/fetch", json={"role": 0, "asset_id": asset_id}).status_code, 200
        )
        self.assertEqual(
            self.client.post("/api/media/fetch", json={"role": 1, "asset_id": asset_id}).status_code, 403
        )

        # Revoke immediately blocks audio fetch
        self.assertEqual(
            self.client.post("/api/pockets/revoke", json={"role": 2, "pocket_id": pid}).status_code, 200
        )
        self.assertEqual(
            self.client.post("/api/media/fetch", json={"role": 0, "asset_id": asset_id}).status_code, 403
        )

    def test_c2_challenge_dual_consent_and_composite_revoke(self) -> None:
        ch_id = self.client.post(
            "/api/challenges/create", json={"role": 0, "prompt": "10岁时最怕的一件事？"}
        ).json()["challenge"]["id"]

        # Role 0 answers with consent; Role 1 has not consented -> Role 1 cannot see Role 0's answer
        self.client.post(
            "/api/challenges/answer",
            json={"role": 0, "challenge_id": ch_id, "guess_text": "怕黑", "answer_text": "怕上台忘词", "consent_reveal": True},
        )
        d1 = self.client.post("/api/challenges/detail", json={"role": 1, "challenge_id": ch_id}).json()["detail"]
        self.assertEqual(d1["revealed_answers"], [])

        # Role 1 answers & consents -> both see each other's answers!
        self.client.post(
            "/api/challenges/answer",
            json={"role": 1, "challenge_id": ch_id, "guess_text": "怕考试", "answer_text": "怕背课文", "consent_reveal": True},
        )
        d0 = self.client.post("/api/challenges/detail", json={"role": 0, "challenge_id": ch_id}).json()["detail"]
        self.assertEqual(len(d0["revealed_answers"]), 1)
        self.assertEqual(d0["revealed_answers"][0]["answer_text"], "怕背课文")

        # Photo upload + composite dual consent + revoke cascade
        png_b64 = base64.b64encode(_make_png_bytes()).decode("ascii")
        p0 = self.client.post(
            "/api/challenges/photo",
            json={
                "role": 0,
                "challenge_id": ch_id,
                "image_b64": png_b64,
                "mime": "image/png",
                "age_label": "10岁",
                "story": "小满在阳台上",
                "allow_reference": True,
                "allow_composite": True,
                "reference_roles": [1],
            },
        ).json()["photo"]
        p1 = self.client.post(
            "/api/challenges/photo",
            json={
                "role": 1,
                "challenge_id": ch_id,
                "image_b64": png_b64,
                "mime": "image/png",
                "age_label": "10岁那年",
                "story": "奶奶在院子里",
                "allow_reference": True,
                "allow_composite": True,
                "reference_roles": [0],
            },
        ).json()["photo"]

        comp = self.client.post(
            "/api/challenges/composite",
            json={
                "role": 0,
                "challenge_id": ch_id,
                "left_photo_id": p0["id"],
                "right_photo_id": p1["id"],
                "image_b64": png_b64,
                "mime": "image/png",
            },
        ).json()["composite"]
        comp_id = comp["id"]
        self.assertFalse(comp["visible"])
        self.assertNotIn("asset_id", comp)
        with transaction(self.db_path) as db:
            comp_asset = db.execute("SELECT asset_id FROM composites WHERE id=?", (comp_id,)).fetchone()[0]

        # Before Role 1 consents, composite asset is blocked & not in Role 2 list
        self.assertEqual(
            self.client.post("/api/media/fetch", json={"role": 1, "asset_id": comp_asset}).status_code, 403
        )
        # Both consent -> visible to 0 & 1, NOT yet to Role 2 (pairwise scope)
        self.client.post("/api/challenges/composite-consent", json={"role": 0, "composite_id": comp_id, "consent": True})
        self.client.post("/api/challenges/composite-consent", json={"role": 1, "composite_id": comp_id, "consent": True})
        self.assertEqual(
            self.client.post("/api/media/fetch", json={"role": 0, "asset_id": comp_asset}).status_code, 200
        )
        self.assertEqual(
            self.client.post("/api/media/fetch", json={"role": 2, "asset_id": comp_asset}).status_code, 403
        )

        # Role 1 revokes their photo -> composite disappears immediately, Role 0 original photo still intact!
        self.client.post("/api/challenges/photo-revoke", json={"role": 1, "photo_id": p1["id"]})
        self.assertEqual(
            self.client.post("/api/media/fetch", json={"role": 0, "asset_id": comp_asset}).status_code, 403
        )
        self.assertEqual(
            self.client.post("/api/media/fetch", json={"role": 0, "asset_id": p0["asset_id"]}).status_code, 200
        )

    def test_c3_glossary_double_consent_and_d1_care_quiet_routes(self) -> None:
        # C3: Glossary confirmation gate -> add -> disable -> revoke
        self.assertEqual(
            self.client.post(
                "/api/glossary/add",
                json={"role": 1, "term": "小太阳", "meaning": "小满的小名", "confirmed": False},
            ).status_code,
            422,
        )
        r_add = self.client.post(
            "/api/glossary/add",
            json={"role": 1, "term": "小太阳", "meaning": "小满的小名", "confirmed": True},
        )
        self.assertEqual(r_add.status_code, 200)
        tid = r_add.json()["term"]["id"]
        self.assertEqual(
            self.client.post("/api/glossary/status", json={"role": 0, "term_id": tid, "status": "revoked"}).status_code,
            403,
        )
        self.assertEqual(
            self.client.post("/api/glossary/status", json={"role": 1, "term_id": tid, "status": "revoked"}).status_code,
            200,
        )

        # C3: Double-consent matching & offer handoff
        opt0 = self.client.post(
            "/api/help/optin", json={"role": 0, "topics": ["舞台紧张"], "allow_match": True}
        ).json()
        self.assertFalse(opt0["anonymous_match"]["has_match"])
        opt2 = self.client.post(
            "/api/help/optin", json={"role": 2, "topics": ["舞台紧张"], "allow_match": True}
        ).json()
        self.assertTrue(opt2["anonymous_match"]["has_match"])
        self.assertNotIn("小满", json.dumps(opt2["anonymous_match"], ensure_ascii=False))

        r_offer = self.client.post(
            "/api/help/offer",
            json={
                "role": 2,
                "recipient_role": 0,
                "topic": "舞台紧张",
                "purpose": "分享上台深呼吸小技巧",
                "wording": "爸爸可以陪你练一遍开场白。",
                "confirmed": True,
            },
        )
        self.assertEqual(r_offer.status_code, 200)
        oid = r_offer.json()["offer"]["id"]
        r_acc = self.client.post(
            "/api/help/respond", json={"role": 0, "offer_id": oid, "decision": "accept"}
        )
        self.assertEqual(r_acc.status_code, 200)
        self.assertEqual(r_acc.json()["offer"]["status"], "handed_off")

        # D1: Care preview -> confirm -> already-discussed suppression on chat -> quiet mode toggle
        due_at = self.now + 7200.0
        r_prev = self.client.post(
            "/api/care/preview",
            json={
                "role": 0,
                "topic": "上台演讲",
                "wording": "明天上台演讲准备得怎么样啦？",
                "due_at": due_at,
                "channel": "in_app",
            },
        )
        self.assertEqual(r_prev.status_code, 200)
        cid = r_prev.json()["care"]["id"]
        self.assertEqual(
            self.client.post("/api/care/confirm", json={"role": 0, "care_id": cid}).status_code, 200
        )
        # Chatting about 上台演讲 suppresses nagging!
        self.client.post(
            "/api",
            json={"role": 0, "action": "talk", "text": "我的上台演讲刚刚顺利结束啦", "event": "care-talk-1"},
        )
        st = self.client.post("/api/memory-care/state", json={"role": 0}).json()
        suppressed = next(x for x in st["care_items"] if x["id"] == cid)
        self.assertEqual(suppressed["status"], "suppressed_discussed")

        # Quiet companion mode toggle persists
        r_q = self.client.post(
            "/api/quiet/set", json={"role": 1, "enabled": True, "quiet_start": 21, "quiet_end": 8}
        )
        self.assertEqual(r_q.status_code, 200)
        self.assertTrue(r_q.json()["quiet_mode"]["quiet_mode"])


if __name__ == "__main__":
    unittest.main()
