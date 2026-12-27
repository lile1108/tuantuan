"""Comprehensive unit tests for Stage C3 and Stage D1 in backend.memory_care."""

from __future__ import annotations

import sqlite3
import tempfile
import unittest
from datetime import datetime
from pathlib import Path
from zoneinfo import ZoneInfo

from backend import chat, jobs, memory_care, recall

SHANGHAI = ZoneInfo("Asia/Shanghai")


def _ts(year: int, month: int, day: int, hour: int, minute: int = 0, second: int = 0) -> float:
    return datetime(year, month, day, hour, minute, second, tzinfo=SHANGHAI).timestamp()


def _init_test_db(path: Path) -> sqlite3.Connection:
    db = sqlite3.connect(path)
    db.execute(
        """CREATE TABLE IF NOT EXISTS members(
            id INTEGER PRIMARY KEY,
            family TEXT,
            name TEXT,
            role TEXT,
            account TEXT,
            peer TEXT,
            last REAL,
            paused INTEGER DEFAULT 0,
            willing INTEGER DEFAULT 0
        )"""
    )
    db.execute(
        """CREATE TABLE IF NOT EXISTS turns(
            id INTEGER PRIMARY KEY,
            owner INTEGER,
            event TEXT,
            at REAL,
            body TEXT,
            reply TEXT,
            UNIQUE(owner, event)
        )"""
    )
    chat.schema(db)
    jobs.schema(db)
    memory_care.migrate(db)
    members = [
        (1, "sim_home", "小满", "child_demo", "sim_a", "sim_1"),
        (2, "sim_home", "王奶奶", "elder", "sim_b", "sim_2"),
        (3, "sim_home", "爸爸", "adult", "sim_c", "sim_3"),
        (4, "sim_other", "小满", "child_demo", "sim_d", "sim_4"),
        (5, "sim_other", "李爷爷", "elder", "sim_e", "sim_5"),
    ]
    db.executemany(
        "INSERT OR IGNORE INTO members(id, family, name, role, account, peer) "
        "VALUES(?,?,?,?,?,?)",
        members,
    )
    db.commit()
    return db


class BaseMemoryCareTest(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.db_path = Path(self._tmp.name) / "memory_care.sqlite"
        self.db = _init_test_db(self.db_path)
        self.addCleanup(self._close_db)

        self.xiaoman = {"id": 1, "family": "sim_home", "name": "小满"}
        self.grandma = {"id": 2, "family": "sim_home", "name": "王奶奶"}
        self.dad = {"id": 3, "family": "sim_home", "name": "爸爸"}
        self.other_xiaoman = {"id": 4, "family": "sim_other", "name": "小满"}
        self.other_grandpa = {"id": 5, "family": "sim_other", "name": "李爷爷"}
        self.now = _ts(2026, 6, 1, 10, 0, 0)

    def _close_db(self) -> None:
        if getattr(self, "db", None) is not None:
            self.db.close()
            self.db = None  # type: ignore[assignment]


class TestMigration(BaseMemoryCareTest):
    def test_migrate_is_idempotent_and_creates_all_tables(self) -> None:
        memory_care.migrate(self.db)
        memory_care.migrate(self.db)
        tables = {
            r[0]
            for r in self.db.execute(
                "SELECT name FROM sqlite_master WHERE type='table'"
            ).fetchall()
        }
        expected = {
            "family_glossary",
            "care_items",
            "help_optins",
            "help_offers",
            "quiet_companion_prefs",
        }
        self.assertTrue(expected.issubset(tables))

        cols = {
            r[1]
            for r in self.db.execute("PRAGMA table_info(care_items)").fetchall()
        }
        self.assertEqual(
            cols,
            {
                "id",
                "family",
                "owner",
                "event_key",
                "topic",
                "wording",
                "channel",
                "due_at",
                "expires_at",
                "quiet_start",
                "quiet_end",
                "status",
                "delivery_state",
                "created_at",
                "updated_at",
            },
        )


class TestMemoryRetrieval(BaseMemoryCareTest):
    def test_benchmark_beats_baseline_with_zero_leaks(self) -> None:
        bench_path = Path(self._tmp.name) / "bench.sqlite"
        report = memory_care.run_retrieval_benchmark(bench_path)

        self.assertGreaterEqual(report["total"], 10)
        self.assertEqual(report["unauthorized_leaks"], 0)
        self.assertEqual(report["false_recalls"], 0)
        self.assertGreaterEqual(report["improved_hits"], report["baseline_hits"])
        self.assertGreater(report["improved_hits"], report["baseline_hits"])
        self.assertEqual(report["improved_hits"], report["total"])
        self.assertGreater(report["baseline_false_recalls"], 0)

    def test_normalize_tokens_covers_synonyms_and_filters_stopwords(self) -> None:
        tokens = memory_care.normalize_tokens("主子今天吃药了吗？Bonjour！")
        self.assertIn("__syn:cat", tokens)
        self.assertIn("__syn:health", tokens)
        self.assertIn("__syn:french", tokens)
        self.assertIn("bonjour", tokens)
        self.assertNotIn("今天", tokens)

    def test_owner_isolation_and_same_name_members(self) -> None:
        recall.save(self.db, 1, "宠物", "橘猫王主任", 1, tags=("主子",))
        recall.save(self.db, 1, "秘密", "后院老槐树", 2)
        recall.save(self.db, 4, "宠物", "小白兔团子", 1)
        memory_care.add_glossary_term(
            self.db, self.xiaoman, "毛球", "橘猫王主任", self.now, confirmed=True
        )

        # sim_home 小满 finds own cat via glossary nickname.
        res_home = memory_care.select_ranked(self.db, self.xiaoman, "毛球乖吗")
        self.assertEqual(res_home, {"宠物": "橘猫王主任"})

        # sim_other 小满 (same name, different person/family) never sees sim_home's
        # memories, search_hints, or family_glossary!
        res_other_glossary = memory_care.select_ranked(
            self.db, self.other_xiaoman, "毛球乖吗"
        )
        self.assertEqual(res_other_glossary, {})

        res_other_cat = memory_care.select_ranked(
            self.db, self.other_xiaoman, "橘猫王主任和老槐树"
        )
        self.assertEqual(res_other_cat, {})

        res_other_own = memory_care.select_ranked(
            self.db, self.other_xiaoman, "小白兔团子"
        )
        self.assertEqual(res_other_own, {"宠物": "小白兔团子"})

        # Same-family sibling (王奶奶, id=2) also cannot see 小满's private memories!
        res_grandma = memory_care.select_ranked(
            self.db, self.grandma, "毛球乖吗"
        )
        self.assertEqual(res_grandma, {})

    def test_honest_abstention_and_addressing_preservation(self) -> None:
        recall.save(self.db, 2, "称呼", "王老师", 1)
        recall.save(self.db, 2, "食谱", "红烧肉少放糖", 2)

        # Unrelated query abstains cleanly — does NOT inject 称呼 or 食谱!
        self.assertEqual(
            memory_care.select_ranked(self.db, self.grandma, "火星上有水吗"), {}
        )
        # Greeting / explicit addressing preserves 称呼.
        self.assertEqual(
            memory_care.select_ranked(self.db, self.grandma, "早安"),
            {"称呼": "王老师"},
        )
        self.assertEqual(
            memory_care.select_ranked(self.db, self.grandma, "你应该怎么称呼我"),
            {"称呼": "王老师"},
        )
        # Domain query returns only the genuine match cleanly.
        self.assertEqual(
            memory_care.select_ranked(self.db, self.grandma, "下厨做什么菜"),
            {"食谱": "红烧肉少放糖"},
        )

    def test_negation_correction_and_forget(self) -> None:
        recall.save(self.db, 2, "宠物", "橘猫大橘", 1)
        recall.save(self.db, 2, "宠物", "橘猫王主任", 2)  # correction
        recall.save(self.db, 2, "食谱", "红烧肉少放糖", 3)
        recall.save(self.db, 2, "临时备忘", "周三取快递", 4)

        # Correction reflects updated value only.
        res_corr = memory_care.select_ranked(self.db, self.grandma, "猫咪今天好吗")
        self.assertEqual(res_corr, {"宠物": "橘猫王主任"})

        # Pure negation returns empty dict.
        self.assertEqual(
            memory_care.select_ranked(self.db, self.grandma, "今天别提猫了"), {}
        )
        # Partial negation excludes cat, recalls cooking.
        res_switch = memory_care.select_ranked(
            self.db, self.grandma, "不是说猫，我想问红烧肉"
        )
        self.assertEqual(res_switch, {"食谱": "红烧肉少放糖"})

        # Forgotten item abstains cleanly.
        self.db.execute(
            "DELETE FROM memories WHERE owner=? AND topic=?", (2, "临时备忘")
        )
        self.assertEqual(
            memory_care.select_ranked(self.db, self.grandma, "取快递的事"), {}
        )

    def test_disabled_and_revoked_glossary_not_used_in_retrieval(self) -> None:
        recall.save(self.db, 2, "宠物", "橘猫王主任", 1)
        entry = memory_care.add_glossary_term(
            self.db, self.grandma, "毛球团长", "橘猫王主任", self.now, confirmed=True
        )
        self.assertEqual(
            memory_care.select_ranked(self.db, self.grandma, "毛球团长在睡觉吗"),
            {"宠物": "橘猫王主任"},
        )

        # Disabled -> stops expanding retrieval.
        memory_care.set_glossary_status(
            self.db, self.grandma, entry["id"], "disabled", self.now + 10
        )
        self.assertEqual(
            memory_care.select_ranked(self.db, self.grandma, "毛球团长在睡觉吗"), {}
        )

        # Re-activated -> expands again.
        memory_care.set_glossary_status(
            self.db, self.grandma, entry["id"], "active", self.now + 20
        )
        self.assertEqual(
            memory_care.select_ranked(self.db, self.grandma, "毛球团长在睡觉吗"),
            {"宠物": "橘猫王主任"},
        )

        # Revoked -> permanently stopped.
        memory_care.set_glossary_status(
            self.db, self.grandma, entry["id"], "revoked", self.now + 30
        )
        self.assertEqual(
            memory_care.select_ranked(self.db, self.grandma, "毛球团长在睡觉吗"), {}
        )


class TestFamilyGlossary(BaseMemoryCareTest):
    def test_confirmation_gate_and_crud_lifecycle(self) -> None:
        with self.assertRaisesRegex(ValueError, "confirmation_required"):
            memory_care.add_glossary_term(
                self.db, self.grandma, "小黄", "橘猫王主任", self.now, confirmed=False
            )
        self.assertEqual(memory_care.list_glossary(self.db, self.grandma), [])

        created = memory_care.add_glossary_term(
            self.db, self.grandma, "小黄", "橘猫王主任", self.now, confirmed=True
        )
        self.assertEqual(created["status"], "active")
        self.assertEqual(created["owner"], 2)
        self.assertEqual(created["source"], 2)
        self.assertEqual(created["family"], "sim_home")

        # Duplicate active term rejected.
        with self.assertRaisesRegex(ValueError, "duplicate_glossary_term"):
            memory_care.add_glossary_term(
                self.db, self.grandma, "小黄", "重复项", self.now + 1, confirmed=True
            )

        # Owner can update term & meaning.
        updated = memory_care.update_glossary_term(
            self.db,
            self.grandma,
            created["id"],
            term="小黄同学",
            meaning="阳台晒太阳的橘猫",
            now=self.now + 5,
        )
        self.assertEqual(updated["term"], "小黄同学")
        self.assertEqual(updated["meaning"], "阳台晒太阳的橘猫")

        # Another family member or cross-family cannot edit or disable.
        with self.assertRaises(PermissionError):
            memory_care.update_glossary_term(
                self.db, self.xiaoman, created["id"], meaning="擅自修改", now=self.now + 6
            )
        with self.assertRaises(PermissionError):
            memory_care.set_glossary_status(
                self.db, self.other_xiaoman, created["id"], "revoked", now=self.now + 6
            )

        # Same family can read active glossary; other family sees nothing.
        self.assertEqual(len(memory_care.list_glossary(self.db, self.xiaoman)), 1)
        self.assertEqual(memory_care.list_glossary(self.db, self.other_xiaoman), [])

        # Disable hides from active list, keeps visible in include_inactive.
        disabled = memory_care.set_glossary_status(
            self.db, self.grandma, created["id"], "disabled", self.now + 10
        )
        self.assertEqual(disabled["status"], "disabled")
        self.assertEqual(memory_care.list_glossary(self.db, self.xiaoman), [])
        self.assertEqual(
            len(
                memory_care.list_glossary(
                    self.db, self.grandma, include_inactive=True
                )
            ),
            1,
        )

        # Revoke clears meaning, is idempotent, and blocks reactivation/editing.
        revoked = memory_care.set_glossary_status(
            self.db, self.grandma, created["id"], "revoked", self.now + 20
        )
        self.assertEqual(revoked["status"], "revoked")
        self.assertEqual(revoked["meaning"], "")
        revoked_again = memory_care.set_glossary_status(
            self.db, self.grandma, created["id"], "revoked", self.now + 25
        )
        self.assertEqual(revoked_again["status"], "revoked")

        with self.assertRaisesRegex(ValueError, "glossary_revoked"):
            memory_care.set_glossary_status(
                self.db, self.grandma, created["id"], "active", self.now + 30
            )
        with self.assertRaisesRegex(ValueError, "glossary_revoked"):
            memory_care.update_glossary_term(
                self.db, self.grandma, created["id"], meaning="试图恢复", now=self.now + 30
            )


class TestDoubleConsentHelp(BaseMemoryCareTest):
    def test_anonymous_matching_requires_dual_optin_and_leaks_nothing(self) -> None:
        # Single opt-in -> no match.
        memory_care.set_help_optin(
            self.db, self.xiaoman, ["法语", "画帽子"], allow_match=True, now=self.now
        )
        memory_care.set_help_optin(
            self.db, self.grandma, ["法语问候"], allow_match=False, now=self.now
        )
        res_single = memory_care.find_anonymous_matches(
            self.db, self.xiaoman, self.now + 1
        )
        self.assertEqual(
            res_single, {"has_match": False, "topic_hint": "", "candidate_count": 0}
        )

        # Cross-family member opted in on same topic -> STILL no match!
        memory_care.set_help_optin(
            self.db, self.other_xiaoman, ["法语"], allow_match=True, now=self.now
        )
        res_cross = memory_care.find_anonymous_matches(
            self.db, self.xiaoman, self.now + 2
        )
        self.assertFalse(res_cross["has_match"])

        # Same-family dual opt-in on synonym topic ("外语问候" vs "法语") -> anonymous match!
        memory_care.set_help_optin(
            self.db,
            self.grandma,
            ["外语问候", "王奶奶私密笔记"],
            allow_match=True,
            now=self.now + 3,
        )
        res_dual = memory_care.find_anonymous_matches(
            self.db, self.xiaoman, self.now + 4
        )
        self.assertTrue(res_dual["has_match"])
        self.assertEqual(res_dual["candidate_count"], 1)
        self.assertEqual(res_dual["topic_hint"], "法语")
        # Verify strictly anonymous schema: ZERO names, IDs, or private quotes!
        self.assertEqual(
            set(res_dual.keys()), {"has_match", "topic_hint", "candidate_count"}
        )
        serialized = str(res_dual)
        self.assertNotIn("王奶奶", serialized)
        self.assertNotIn("外语问候", serialized)
        self.assertNotIn("私密笔记", serialized)

    def test_offer_confirmation_accept_handoff_and_visibility(self) -> None:
        memory_care.set_help_optin(
            self.db, self.xiaoman, ["法语"], allow_match=True, now=self.now
        )
        memory_care.set_help_optin(
            self.db, self.grandma, ["法语"], allow_match=True, now=self.now
        )

        # Unconfirmed rejected.
        with self.assertRaisesRegex(ValueError, "confirmation_required"):
            memory_care.create_help_offer(
                self.db,
                self.grandma,
                self.xiaoman["id"],
                "法语",
                "一起给面包店取个法语名",
                "奶奶可以一起练法语，要不要试试？",
                self.now,
                confirmed=False,
            )

        # Cross-family rejected.
        memory_care.set_help_optin(
            self.db, self.other_xiaoman, ["法语"], allow_match=True, now=self.now
        )
        with self.assertRaises(PermissionError):
            memory_care.create_help_offer(
                self.db,
                self.grandma,
                self.other_xiaoman["id"],
                "法语",
                "跨家庭",
                "不应允许",
                self.now,
                confirmed=True,
            )

        # Un-opted-in recipient (爸爸) rejected.
        with self.assertRaises(PermissionError):
            memory_care.create_help_offer(
                self.db,
                self.grandma,
                self.dad["id"],
                "法语",
                "未许可",
                "不应允许",
                self.now,
                confirmed=True,
            )

        # Confirmed mutual offer succeeds with 24h expiry.
        offer = memory_care.create_help_offer(
            self.db,
            self.grandma,
            self.xiaoman["id"],
            "法语",
            "一起给面包店取个法语名",
            "奶奶愿意一起练法语，要不要请奶奶帮忙？",
            self.now,
            confirmed=True,
        )
        self.assertEqual(offer["status"], "pending")
        self.assertEqual(offer["expires_at"], self.now + 86400.0)
        self.assertFalse(offer["ai_stepped_back"])

        # Repeated confirmed click while pending is idempotent.
        dup_offer = memory_care.create_help_offer(
            self.db,
            self.grandma,
            self.xiaoman["id"],
            "法语",
            "一起给面包店取个法语名",
            "奶奶愿意一起练法语，要不要请奶奶帮忙？",
            self.now + 5,
            confirmed=True,
        )
        self.assertEqual(dup_offer["id"], offer["id"])
        self.assertTrue(dup_offer["idempotent"])

        # Third family member (爸爸) cannot see offer between 奶奶 and 小满.
        self.assertEqual(memory_care.list_help_offers(self.db, self.dad, self.now + 6), [])
        self.assertEqual(len(memory_care.list_help_offers(self.db, self.xiaoman, self.now + 6)), 1)

        # Sender cannot accept own offer.
        with self.assertRaises(PermissionError):
            memory_care.respond_help_offer(
                self.db, self.grandma, offer["id"], "accept", self.now + 10
            )

        # Recipient accepts -> handed_off (AI steps back!). Repeat click idempotent.
        accepted = memory_care.respond_help_offer(
            self.db, self.xiaoman, offer["id"], "accept", self.now + 10
        )
        self.assertEqual(accepted["status"], "handed_off")
        self.assertTrue(accepted["ai_stepped_back"])
        self.assertFalse(accepted["idempotent"])

        accepted_again = memory_care.respond_help_offer(
            self.db, self.xiaoman, offer["id"], "accept", self.now + 15
        )
        self.assertEqual(accepted_again["status"], "handed_off")
        self.assertTrue(accepted_again["idempotent"])

    def test_offer_decline_revoke_and_expiry_block_reaccept_and_resend(self) -> None:
        memory_care.set_help_optin(
            self.db, self.xiaoman, ["画画", "做饭", "故事"], allow_match=True, now=self.now
        )
        memory_care.set_help_optin(
            self.db, self.grandma, ["画画", "做饭", "故事"], allow_match=True, now=self.now
        )

        # 1) Decline flow
        o_dec = memory_care.create_help_offer(
            self.db,
            self.grandma,
            self.xiaoman["id"],
            "画画",
            "分享蜡笔",
            "要不要一起画帽子？",
            self.now,
            confirmed=True,
        )
        declined = memory_care.respond_help_offer(
            self.db, self.xiaoman, o_dec["id"], "decline", self.now + 10
        )
        self.assertEqual(declined["status"], "declined")
        # Repeat decline is idempotent.
        self.assertTrue(
            memory_care.respond_help_offer(
                self.db, self.xiaoman, o_dec["id"], "decline", self.now + 12
            )["idempotent"]
        )
        # Cannot re-accept or resend after decline.
        with self.assertRaisesRegex(ValueError, "offer_already_declined"):
            memory_care.respond_help_offer(
                self.db, self.xiaoman, o_dec["id"], "accept", self.now + 15
            )
        with self.assertRaisesRegex(ValueError, "offer_closed_cannot_resend"):
            memory_care.create_help_offer(
                self.db,
                self.grandma,
                self.xiaoman["id"],
                "画画",
                "再问一次",
                "再问一次",
                self.now + 20,
                confirmed=True,
            )

        # 2) Revoke flow
        o_rev = memory_care.create_help_offer(
            self.db,
            self.grandma,
            self.xiaoman["id"],
            "做饭",
            "一起揉面",
            "周末一起做点心吗？",
            self.now,
            confirmed=True,
        )
        with self.assertRaises(PermissionError):
            memory_care.respond_help_offer(
                self.db, self.xiaoman, o_rev["id"], "revoke", self.now + 5
            )
        revoked = memory_care.respond_help_offer(
            self.db, self.grandma, o_rev["id"], "revoke", self.now + 10
        )
        self.assertEqual(revoked["status"], "revoked")
        self.assertEqual(revoked["wording"], "")
        self.assertTrue(
            memory_care.respond_help_offer(
                self.db, self.grandma, o_rev["id"], "revoke", self.now + 12
            )["idempotent"]
        )
        with self.assertRaisesRegex(ValueError, "offer_already_revoked"):
            memory_care.respond_help_offer(
                self.db, self.xiaoman, o_rev["id"], "accept", self.now + 15
            )
        with self.assertRaisesRegex(ValueError, "offer_closed_cannot_resend"):
            memory_care.create_help_offer(
                self.db,
                self.grandma,
                self.xiaoman["id"],
                "做饭",
                "再发",
                "再发",
                self.now + 20,
                confirmed=True,
            )

        # 3) Expiry flow (after 24h)
        o_exp = memory_care.create_help_offer(
            self.db,
            self.grandma,
            self.xiaoman["id"],
            "故事",
            "听故事",
            "想听奶奶讲老故事吗？",
            self.now,
            confirmed=True,
        )
        after_24h = self.now + 86400.0 + 1.0
        with self.assertRaisesRegex(ValueError, "offer_already_expired"):
            memory_care.respond_help_offer(
                self.db, self.xiaoman, o_exp["id"], "accept", after_24h
            )
        with self.assertRaisesRegex(ValueError, "offer_closed_cannot_resend"):
            memory_care.create_help_offer(
                self.db,
                self.grandma,
                self.xiaoman["id"],
                "故事",
                "重发",
                "重发",
                after_24h + 10,
                confirmed=True,
            )


class TestCareAndQuietCompanion(BaseMemoryCareTest):
    def test_real_wechat_push_channels_are_blocked(self) -> None:
        due = self.now + 3600
        for bad_channel in ("wechat", "clawbot", "weixin", "real_wechat", "sms"):
            with self.assertRaisesRegex(ValueError, "real_push_disabled"):
                memory_care.create_care_preview(
                    self.db,
                    self.xiaoman,
                    "上台演出",
                    "演出加油！",
                    due,
                    self.now,
                    channel=bad_channel,
                )

    def test_preview_never_auto_queues_and_deduplicates_within_24h(self) -> None:
        t0 = _ts(2026, 6, 1, 10, 0)
        due = _ts(2026, 6, 1, 12, 0)
        sent: list[str] = []

        p1 = memory_care.create_care_preview(
            self.db,
            self.xiaoman,
            "明天上台合唱",
            "上次你说要上台合唱，后来怎么样了？",
            due,
            t0,
        )
        self.assertEqual(p1["status"], "preview")
        self.assertEqual(p1["delivery_state"], "none")
        self.assertEqual(p1["channel"], "in_app")

        # Tick at due time while still preview -> MUST NOT dispatch!
        tick_unconfirmed = memory_care.process_due_care(
            self.db, due + 10, channel_sender=lambda c: (sent.append(c["id"]), "accepted")[1]
        )
        self.assertEqual(sent, [])
        self.assertEqual(tick_unconfirmed["delivered"], [])

        # Confirm first preview -> queued.
        q1 = memory_care.confirm_care(self.db, self.xiaoman, p1["id"], t0 + 30)
        self.assertEqual(q1["status"], "queued")

        # Second preview for the same event ("上台合唱！") within 24h -> deduplicated!
        p2 = memory_care.create_care_preview(
            self.db,
            self.xiaoman,
            "上台合唱！",
            "问问合唱怎么样了？",
            due + 1800,
            t0 + 60,
        )
        q2 = memory_care.confirm_care(self.db, self.xiaoman, p2["id"], t0 + 90)
        self.assertEqual(q2["status"], "deduplicated")
        self.assertTrue(q2["deduplicated"])
        self.assertEqual(q2["duplicate_of"], p1["id"])

        # Only p1 dispatches ONCE.
        tick = memory_care.process_due_care(
            self.db, due + 3600, channel_sender=lambda c: (sent.append(c["id"]), "accepted")[1]
        )
        self.assertEqual(sent, [p1["id"]])
        self.assertEqual(len(tick["delivered"]), 1)

    def test_already_discussed_suppresses_queued_care(self) -> None:
        t0 = _ts(2026, 6, 1, 10, 0)
        due = _ts(2026, 6, 1, 15, 0)

        p_perf = memory_care.create_care_preview(
            self.db, self.xiaoman, "学校合唱演出", "演出怎么样了？", due, t0
        )
        p_cook = memory_care.create_care_preview(
            self.db, self.xiaoman, "晚饭红烧肉", "红烧肉好吃吗？", due, t0
        )
        memory_care.confirm_care(self.db, self.xiaoman, p_perf["id"], t0 + 10)
        memory_care.confirm_care(self.db, self.xiaoman, p_cook["id"], t0 + 10)

        # Unrelated chat suppresses nothing.
        self.assertEqual(
            memory_care.mark_topic_discussed(
                self.db, self.xiaoman, "今天外面太阳好大", t0 + 60
            ),
            [],
        )

        # Discussing performance via synonym ("上台") suppresses ONLY performance care!
        suppressed = memory_care.mark_topic_discussed(
            self.db, self.xiaoman, "刚才上台特别顺利，大家鼓掌了！", t0 + 120
        )
        self.assertEqual(len(suppressed), 1)
        self.assertEqual(suppressed[0]["id"], p_perf["id"])
        self.assertEqual(suppressed[0]["status"], "suppressed_discussed")

        # Only the cooking care dispatches at due time.
        sent: list[str] = []
        memory_care.process_due_care(
            self.db, due + 5, channel_sender=lambda c: (sent.append(c["id"]), "accepted")[1]
        )
        self.assertEqual(sent, [p_cook["id"]])

    def test_quiet_hours_defers_until_0800_and_respects_expiry_and_cancel(self) -> None:
        t_evening = _ts(2026, 6, 1, 20, 30)
        due_quiet = _ts(2026, 6, 1, 21, 30)
        sent: list[str] = []

        # Care 1: due during quiet hours (21:30), expires next day 21:30.
        c1 = memory_care.create_care_preview(
            self.db, self.grandma, "明天量血压", "记得量血压呀", due_quiet, t_evening
        )
        memory_care.confirm_care(self.db, self.grandma, c1["id"], t_evening + 10)

        # Care 2: cancelled before due time.
        c2 = memory_care.create_care_preview(
            self.db, self.grandma, "阳台浇花", "浇花了吗？", due_quiet, t_evening
        )
        memory_care.confirm_care(self.db, self.grandma, c2["id"], t_evening + 10)
        cancelled = memory_care.cancel_or_decline_care(
            self.db, self.grandma, c2["id"], t_evening + 20
        )
        self.assertEqual(cancelled["status"], "cancelled")
        self.assertEqual(cancelled["wording"], "")

        # Care 3: expires during quiet hours (at 07:00 before 08:00 wake-up).
        c3 = memory_care.create_care_preview(
            self.db,
            self.grandma,
            "夜间提醒",
            "过期提醒",
            due_quiet,
            t_evening,
            expires_at=_ts(2026, 6, 2, 7, 0),
        )
        memory_care.confirm_care(self.db, self.grandma, c3["id"], t_evening + 10)

        # Tick at 21:30 -> quiet hours, NOTHING delivered!
        r_2130 = memory_care.process_due_care(
            self.db,
            _ts(2026, 6, 1, 21, 30),
            zone="Asia/Shanghai",
            channel_sender=lambda c: (sent.append(c["id"]), "accepted")[1],
        )
        self.assertEqual(sent, [])
        self.assertIn(c1["id"], r_2130["quiet_deferred"])

        # Tick at 07:59 -> still quiet hours; c3 expires at 07:00!
        r_0759 = memory_care.process_due_care(
            self.db,
            _ts(2026, 6, 2, 7, 59, 59),
            zone="Asia/Shanghai",
            channel_sender=lambda c: (sent.append(c["id"]), "accepted")[1],
        )
        self.assertEqual(sent, [])
        self.assertIn(c3["id"], r_0759["expired"])
        self.assertIn(c1["id"], r_0759["quiet_deferred"])

        # Tick at 08:00 -> quiet hours ended! ONLY c1 delivers!
        r_0800 = memory_care.process_due_care(
            self.db,
            _ts(2026, 6, 2, 8, 0, 0),
            zone="Asia/Shanghai",
            channel_sender=lambda c: (sent.append(c["id"]), "accepted")[1],
        )
        self.assertEqual(sent, [c1["id"]])
        self.assertEqual(len(r_0800["delivered"]), 1)
        self.assertEqual(
            memory_care.get_care_item(self.db, self.grandma, c2["id"])["status"],
            "cancelled",
        )
        self.assertEqual(
            memory_care.get_care_item(self.db, self.grandma, c3["id"])["status"],
            "expired",
        )

    def test_separate_delivery_tracking_and_unknown_never_retried_after_restart(self) -> None:
        t0 = _ts(2026, 6, 1, 10, 0)
        due = _ts(2026, 6, 1, 11, 0)

        # 1) Accepted -> channel_accepted != recipient_visible until acknowledged!
        c_ok = memory_care.create_care_preview(
            self.db, self.xiaoman, "画帽子进展", "新帽子画好了吗？", due, t0
        )
        memory_care.confirm_care(self.db, self.xiaoman, c_ok["id"], t0 + 5)

        # 2) Unknown outcome -> MUST NEVER auto-retry across ticks or restarts!
        c_unk = memory_care.create_care_preview(
            self.db, self.grandma, "复查血压", "复查结果顺利吗？", due, t0
        )
        memory_care.confirm_care(self.db, self.grandma, c_unk["id"], t0 + 5)

        # 3) Exception from sender -> treated as unknown, NEVER auto-retried!
        c_err = memory_care.create_care_preview(
            self.db, self.dad, "晨跑打卡", "今天跑完步了吗？", due, t0
        )
        memory_care.confirm_care(self.db, self.dad, c_err["id"], t0 + 5)

        # 4) Rejected -> deferred, no retry loop!
        c_rej = memory_care.create_care_preview(
            self.db, self.xiaoman, "法语问候", "还记得那句法语吗？", due, t0
        )
        memory_care.confirm_care(self.db, self.xiaoman, c_rej["id"], t0 + 5)

        calls: dict[str, int] = {}

        def sim_sender(item: dict[str, object]) -> str:
            cid = str(item["id"])
            calls[cid] = calls.get(cid, 0) + 1
            if cid == c_ok["id"]:
                return "accepted"
            if cid == c_unk["id"]:
                return "unknown"
            if cid == c_err["id"]:
                raise RuntimeError("simulated_network_timeout")
            return "rejected"

        res = memory_care.process_due_care(
            self.db, due + 1, zone="Asia/Shanghai", channel_sender=sim_sender
        )
        self.db.commit()

        # Verify separated tracking right after channel acceptance!
        self.assertEqual(res["delivery_report"]["simulated_ok"], 1)
        self.assertEqual(res["delivery_report"]["channel_accepted"], 1)
        self.assertEqual(res["delivery_report"]["recipient_visible"], 0)

        ok_state = memory_care.get_care_item(self.db, self.xiaoman, c_ok["id"])
        self.assertEqual(ok_state["status"], "delivered")
        self.assertEqual(ok_state["delivery_state"], "channel_accepted")
        self.assertTrue(ok_state["simulated_ok"])
        self.assertTrue(ok_state["channel_accepted"])
        self.assertFalse(ok_state["recipient_visible"])

        unk_state = memory_care.get_care_item(self.db, self.grandma, c_unk["id"])
        self.assertEqual(unk_state["status"], "unknown")
        self.assertEqual(unk_state["delivery_state"], "unknown")
        self.assertFalse(unk_state["simulated_ok"])
        self.assertFalse(unk_state["channel_accepted"])
        self.assertFalse(unk_state["recipient_visible"])

        err_state = memory_care.get_care_item(self.db, self.dad, c_err["id"])
        self.assertEqual(err_state["status"], "unknown")
        self.assertEqual(err_state["delivery_state"], "unknown")

        rej_state = memory_care.get_care_item(self.db, self.xiaoman, c_rej["id"])
        self.assertEqual(rej_state["status"], "deferred")
        self.assertEqual(rej_state["delivery_state"], "rejected")

        # Simulate mid-dispatch crash (left in 'claimed') before restart.
        c_crash = memory_care.create_care_preview(
            self.db, self.dad, "电车保养", "保养好了吗？", due, t0
        )
        memory_care.confirm_care(self.db, self.dad, c_crash["id"], t0 + 5)
        self.db.execute(
            "UPDATE care_items SET status='claimed', delivery_state='simulated_claimed', "
            "updated_at=? WHERE id=?",
            (due + 1, c_crash["id"]),
        )
        self.db.commit()

        # Simulate full process restart: close DB, reopen fresh connection, re-migrate!
        self.db.close()
        self.db = sqlite3.connect(self.db_path)
        memory_care.migrate(self.db)

        # Re-tick after 2 minutes: NONE of delivered / unknown / deferred / crashed may retry!
        res_after_restart = memory_care.process_due_care(
            self.db, due + 120, zone="Asia/Shanghai", channel_sender=sim_sender
        )
        self.assertEqual(calls[c_ok["id"]], 1)
        self.assertEqual(calls[c_unk["id"]], 1)
        self.assertEqual(calls[c_err["id"]], 1)
        self.assertEqual(calls[c_rej["id"]], 1)
        self.assertNotIn(c_crash["id"], calls)
        self.assertIn(c_crash["id"], res_after_restart["stale_claimed_to_unknown"])
        self.assertEqual(
            memory_care.get_care_item(self.db, self.dad, c_crash["id"])["status"],
            "unknown",
        )

        # Explicit recipient visibility acknowledgement transitions channel_accepted -> recipient_visible.
        visible = memory_care.acknowledge_care_visible(
            self.db, self.xiaoman, c_ok["id"], due + 180
        )
        self.assertEqual(visible["delivery_state"], "recipient_visible")
        self.assertTrue(visible["simulated_ok"])
        self.assertTrue(visible["channel_accepted"])
        self.assertTrue(visible["recipient_visible"])

        # Unknown care CANNOT be acknowledged as visible!
        with self.assertRaisesRegex(ValueError, "care_not_visible"):
            memory_care.acknowledge_care_visible(
                self.db, self.grandma, c_unk["id"], due + 180
            )

    def test_quiet_companion_mode_persists_and_blocks_proactive_prompts(self) -> None:
        default_state = memory_care.get_quiet_companion_state(self.db, self.grandma)
        self.assertFalse(default_state["quiet_mode"])
        self.assertEqual(default_state["quiet_start"], 21)
        self.assertEqual(default_state["quiet_end"], 8)
        self.assertTrue(default_state["character_animation"])
        self.assertTrue(default_state["ambient_room_animation"])
        self.assertFalse(default_state["mic_listening"])
        self.assertFalse(default_state["requires_reply"])

        enabled = memory_care.set_quiet_companion_mode(
            self.db, self.grandma, enabled=True, quiet_start=22, quiet_end=7, now=self.now
        )
        self.assertTrue(enabled["quiet_mode"])
        self.assertEqual(enabled["quiet_start"], 22)
        self.assertEqual(enabled["quiet_end"], 7)
        self.assertTrue(enabled["character_animation"])
        self.assertTrue(enabled["ambient_room_animation"])
        self.assertFalse(enabled["mic_listening"])
        self.assertFalse(enabled["proactive_prompts"])
        self.assertFalse(enabled["requires_reply"])

        # During daytime with quiet_mode=True, queued care is deferred (zero prompts).
        due = _ts(2026, 6, 1, 14, 0)
        c = memory_care.create_care_preview(
            self.db, self.grandma, "下午茶", "喝茶了吗？", due, self.now
        )
        memory_care.confirm_care(self.db, self.grandma, c["id"], self.now + 10)
        sent: list[str] = []
        r_quiet = memory_care.process_due_care(
            self.db, due + 5, channel_sender=lambda x: (sent.append(x["id"]), "accepted")[1]
        )
        self.assertEqual(sent, [])
        self.assertIn(c["id"], r_quiet["quiet_deferred"])

        # Disable quiet mode -> daytime care now delivers.
        memory_care.set_quiet_companion_mode(
            self.db, self.grandma, enabled=False, quiet_start=22, quiet_end=7, now=due + 10
        )
        memory_care.process_due_care(
            self.db, due + 20, channel_sender=lambda x: (sent.append(x["id"]), "accepted")[1]
        )
        self.assertEqual(sent, [c["id"]])

        # Invalid quiet hours rejected.
        with self.assertRaisesRegex(ValueError, "invalid_quiet_hours"):
            memory_care.set_quiet_companion_mode(
                self.db, self.grandma, enabled=True, quiet_start=25, quiet_end=8, now=self.now
            )

    def test_mark_topic_discussed_uses_glossary_and_isolates_owners(self) -> None:
        t0 = _ts(2026, 6, 1, 10, 0)
        due = _ts(2026, 6, 1, 16, 0)
        memory_care.add_glossary_term(
            self.db, self.grandma, "毛球团长", "橘猫王主任", t0, confirmed=True
        )
        c_child = memory_care.create_care_preview(
            self.db, self.xiaoman, "问问橘猫吃饭没", "橘猫吃了吗？", due, t0
        )
        memory_care.confirm_care(self.db, self.xiaoman, c_child["id"], t0 + 5)

        # Grandma talking about the cat must NOT suppress 小满's queued care!
        self.assertEqual(
            memory_care.mark_topic_discussed(
                self.db, self.grandma, "毛球团长刚才吃饱了", t0 + 30
            ),
            [],
        )
        self.assertEqual(
            memory_care.get_care_item(self.db, self.xiaoman, c_child["id"])["status"],
            "queued",
        )

        # 小满 talking via family glossary nickname suppresses 小满's queued care.
        suppressed = memory_care.mark_topic_discussed(
            self.db, self.xiaoman, "毛球团长已经吃饱睡着啦", t0 + 60
        )
        self.assertEqual([s["id"] for s in suppressed], [c_child["id"]])
        self.assertEqual(suppressed[0]["status"], "suppressed_discussed")

    def test_dedup_against_delivered_and_unknown_but_not_cancelled(self) -> None:
        t0 = _ts(2026, 6, 1, 10, 0)
        due = _ts(2026, 6, 1, 11, 0)

        # Delivered item deduplicates a new care for same event within 24h.
        c1 = memory_care.create_care_preview(
            self.db, self.grandma, "吃降压药", "吃药了吗？", due, t0
        )
        memory_care.confirm_care(self.db, self.grandma, c1["id"], t0 + 5)
        memory_care.process_due_care(
            self.db, due + 1, channel_sender=lambda _: "accepted"
        )
        c1_dup = memory_care.create_care_preview(
            self.db, self.grandma, "提醒我吃降压药", "再问一次？", due + 3600, due + 10
        )
        res_dup = memory_care.confirm_care(self.db, self.grandma, c1_dup["id"], due + 20)
        self.assertEqual(res_dup["status"], "deduplicated")
        self.assertTrue(res_dup["deduplicated"])

        # Unknown item ALSO blocks duplicate queuing within 24h!
        c2 = memory_care.create_care_preview(
            self.db, self.grandma, "量血压", "量血压了吗？", due, t0
        )
        memory_care.confirm_care(self.db, self.grandma, c2["id"], t0 + 5)
        memory_care.process_due_care(
            self.db, due + 2, channel_sender=lambda _: "unexpected_weird_status"
        )
        self.assertEqual(
            memory_care.get_care_item(self.db, self.grandma, c2["id"])["status"],
            "unknown",
        )
        c2_dup = memory_care.create_care_preview(
            self.db, self.grandma, "量血压", "再提醒一次", due + 3600, due + 15
        )
        self.assertEqual(
            memory_care.confirm_care(self.db, self.grandma, c2_dup["id"], due + 20)["status"],
            "deduplicated",
        )

        # Cancelled item allows confirming a fresh care for the same event.
        c3 = memory_care.create_care_preview(
            self.db, self.grandma, "阳台浇花", "浇花了吗？", due + 7200, t0
        )
        memory_care.confirm_care(self.db, self.grandma, c3["id"], t0 + 5)
        memory_care.cancel_or_decline_care(self.db, self.grandma, c3["id"], t0 + 10)
        c3_fresh = memory_care.create_care_preview(
            self.db, self.grandma, "阳台浇花", "下午浇花吗？", due + 7200, t0 + 20
        )
        self.assertEqual(
            memory_care.confirm_care(self.db, self.grandma, c3_fresh["id"], t0 + 25)["status"],
            "queued",
        )

    def test_care_isolation_paused_daytime_quiet_and_no_sender_mode(self) -> None:
        t0 = _ts(2026, 6, 1, 12, 0)
        due = _ts(2026, 6, 1, 13, 30)

        # Configure daytime afternoon-nap quiet hours (13:00-15:00) for 王奶奶.
        memory_care.set_quiet_companion_mode(
            self.db, self.grandma, enabled=False, quiet_start=13, quiet_end=15, now=t0
        )
        c = memory_care.create_care_preview(
            self.db, self.grandma, "午休后喝水", "喝点温水呀", due, t0
        )

        # Cross-owner & cross-family operations strictly forbidden.
        for intruder in (self.xiaoman, self.other_grandpa):
            with self.assertRaises(PermissionError):
                memory_care.confirm_care(self.db, intruder, c["id"], t0 + 5)
            with self.assertRaises(PermissionError):
                memory_care.cancel_or_decline_care(self.db, intruder, c["id"], t0 + 5)
            with self.assertRaises(PermissionError):
                memory_care.get_care_item(self.db, intruder, c["id"])

        memory_care.confirm_care(self.db, self.grandma, c["id"], t0 + 5)

        # 13:30 is inside daytime quiet hours -> deferred.
        sent: list[str] = []
        r_nap = memory_care.process_due_care(
            self.db,
            _ts(2026, 6, 1, 13, 30),
            channel_sender=lambda x: (sent.append(x["id"]), "accepted")[1],
        )
        self.assertEqual(sent, [])
        self.assertIn(c["id"], r_nap["quiet_deferred"])

        # At 15:00 with channel_sender=None -> listed in ready, still queued (not falsely delivered).
        r_ready = memory_care.process_due_care(
            self.db, _ts(2026, 6, 1, 15, 0), channel_sender=None
        )
        self.assertEqual([item["id"] for item in r_ready["ready"]], [c["id"]])
        self.assertEqual(
            memory_care.get_care_item(self.db, self.grandma, c["id"])["status"],
            "queued",
        )

        # Paused member receives NO proactive delivery.
        self.db.execute("UPDATE members SET paused=1 WHERE id=?", (self.grandma["id"],))
        r_paused = memory_care.process_due_care(
            self.db,
            _ts(2026, 6, 1, 15, 5),
            channel_sender=lambda x: (sent.append(x["id"]), "accepted")[1],
        )
        self.assertEqual(sent, [])
        self.assertIn(c["id"], r_paused["quiet_deferred"])

        # Unpause -> rejected once -> deferred -> recipient opens in-app -> visible!
        self.db.execute("UPDATE members SET paused=0 WHERE id=?", (self.grandma["id"],))
        memory_care.process_due_care(
            self.db, _ts(2026, 6, 1, 15, 10), channel_sender=lambda _: "rejected"
        )
        self.assertEqual(
            memory_care.get_care_item(self.db, self.grandma, c["id"])["status"],
            "deferred",
        )
        vis = memory_care.acknowledge_care_visible(
            self.db, self.grandma, c["id"], _ts(2026, 6, 1, 15, 20)
        )
        self.assertEqual(vis["status"], "delivered")
        self.assertEqual(vis["delivery_state"], "recipient_visible")
        self.assertTrue(vis["recipient_visible"])

    def test_sqlite_row_member_compatibility_and_benchmark_determinism(self) -> None:
        self.db.row_factory = sqlite3.Row
        row_member = self.db.execute(
            "SELECT * FROM members WHERE id=?", (self.xiaoman["id"],)
        ).fetchone()
        recall.save(self.db, 1, "画作", "蓝色小帽子", 1)
        memory_care.add_glossary_term(
            self.db, row_member, "蓝帽帽", "蓝色小帽子", self.now, confirmed=True
        )
        self.assertEqual(
            memory_care.select_ranked(self.db, row_member, "蓝帽帽在哪"),
            {"画作": "蓝色小帽子"},
        )
        memory_care.set_help_optin(
            self.db, row_member, ["法语"], allow_match=True, now=self.now
        )
        self.assertFalse(
            memory_care.find_anonymous_matches(self.db, row_member, self.now)["has_match"]
        )
        c = memory_care.create_care_preview(
            self.db, row_member, "画画", "画好了吗？", self.now + 60, self.now
        )
        self.assertEqual(len(memory_care.list_care_items(self.db, row_member, self.now)), 1)
        self.assertEqual(c["owner"], 1)

        bench_path = Path(self._tmp.name) / "bench_repeat.sqlite"
        r1 = memory_care.run_retrieval_benchmark(bench_path)
        r2 = memory_care.run_retrieval_benchmark(bench_path)
        for key in (
            "total",
            "baseline_hits",
            "improved_hits",
            "false_recalls",
            "unauthorized_leaks",
        ):
            self.assertEqual(r1[key], r2[key])


if __name__ == "__main__":
    unittest.main()
