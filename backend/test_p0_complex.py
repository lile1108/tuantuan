"""Offline regression tests for P0 complex-problem fixes and search link cards."""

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

from backend import family_agent, knowledge, mobile, model, search_links


def _fake_resp(payload: dict) -> httpx.Response:
    return httpx.Response(
        200,
        json=payload,
        request=httpx.Request("POST", "https://api.deepseek.com/chat/completions"),
    )


class TestP0ComplexFixes(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.path = Path(tmp.name) / "p0.sqlite"
        self.client = TestClient(
            mobile.build(self.path, key="mock-key", clock=lambda: 1750000000.0),
            headers={"X-NHB": "1"},
        )
        self.addCleanup(self.client.close)

    def talk(self, role, text, action="talk"):
        r = self.client.post(
            "/api",
            json={
                "role": role,
                "action": action,
                "event": secrets.token_hex(6),
                "text": text,
            },
        )
        self.assertEqual(r.status_code, 200)
        return r.json()

    def test_search_links_sanitize_and_whitelist(self):
        cards = search_links.build_chat_search_cards(
            "帮我推荐送给妈妈的生日礼物，预算300元以内，最好给我京东淘宝网址",
            "可以搜“肩颈热敷枕”“茶叶罐 送长辈”，别忘了看评价。",
            user_agent="Mozilla/5.0 iPhone",
        )
        self.assertEqual(len(cards), 2)
        self.assertEqual(cards[0]["max_yuan"], 300)
        self.assertEqual(cards[0]["keyword"], "肩颈热敷枕")
        self.assertEqual(cards[1]["keyword"], "茶叶罐")
        # Pure math & dialogue-quote prompts must not generate noisy link cards
        self.assertEqual(
            search_links.build_chat_search_cards(
                "我有300块预算，想买两件礼物凑满300减40，算一下范围",
                "第一件120-180元，第二件120-190元。",
            ),
            [],
        )
        self.assertEqual(
            search_links.build_chat_search_cards(
                "如果我假装不知道妈妈过生日，怎么自然套出她想要什么礼物？",
                "可以试试“提前探口风”，问她：“妈，你最近有没有什么一直想买的东西？”",
            ),
            [],
        )
        hosts = [p["id"] for p in cards[0]["platforms"]]
        self.assertEqual(hosts, ["jd", "taobao", "smzdm"])
        for card in cards:
            self.assertNotIn("妈妈", card["keyword"])
            self.assertNotIn("生日", card["keyword"])
            for p in card["platforms"]:
                self.assertTrue(p["url"].startswith("https://"))
                self.assertNotIn("妈妈", p["url"])

        # Mobile JD URL vs desktop JD URL
        self.assertIn("so.m.jd.com", cards[0]["platforms"][0]["url"])
        desk = search_links.build_platform_urls("钓鱼折叠凳", 200, is_mobile=False)
        self.assertIn("search.jd.com", desk[0]["url"])
        self.assertIn("price=0-200", desk[0]["url"])
        # Sensitive fragments stripped
        cleaned = search_links.sanitize_keyword("密码1234567890 https://evil.test **羊绒围巾**")
        self.assertEqual(cleaned, "羊绒围巾")

    def test_chat_returns_search_links_without_llm_urls(self):
        reply_json = json.dumps(
            {
                "reply": "200元内可以看看“钓鱼折叠凳”和“钓鱼竿包”。",
            },
            ensure_ascii=False,
        )
        with patch("backend.upstream.post") as post:
            post.return_value = _fake_resp(
                {"choices": [{"message": {"content": reply_json}, "finish_reason": "stop"}]}
            )
            res = self.talk(0, "预算200以内给爱钓鱼的老爸挑个实用礼物，要京东或者淘宝的网址")
            self.assertFalse(res["fallback"])
            self.assertEqual([c["keyword"] for c in res["links"]], ["钓鱼折叠凳", "钓鱼竿包"])
            self.assertTrue(all(p["url"].startswith("https://") for p in res["links"][0]["platforms"]))
            # Verify complex profile gave higher max_tokens & timeout
            sent = post.call_args.kwargs["json"]
            self.assertEqual(sent["max_tokens"], 1536)
            self.assertEqual(post.call_args.kwargs["timeout"], 12)

    def test_model_accepts_long_complex_reply_and_strips_benign_type(self):
        long_reply = "露营安排：" + "一二三四五六七八九十" * 42  # 425 chars
        raw = json.dumps({"type": "json_object", "reply": long_reply}, ensure_ascii=False)
        with patch("backend.upstream.post") as post:
            post.return_value = _fake_resp(
                {"choices": [{"message": {"content": raw}, "finish_reason": "stop"}]}
            )
            res = self.talk(0, "帮我排一个周末4人露营行程方案，预算800元含交通午饭和下雨备选")
            self.assertFalse(res["fallback"])
            self.assertEqual(res["reply"], long_reply)

        # Casual chat stays compact & returns honest length message instead of silent "我在听"
        too_long_casual = "啊" * 350
        with patch("backend.upstream.post") as post:
            post.return_value = _fake_resp(
                {
                    "choices": [
                        {
                            "message": {"content": json.dumps({"reply": too_long_casual})},
                            "finish_reason": "stop",
                        }
                    ]
                }
            )
            out = model.generate("deepseek", "mock", {"text": "你好"}, "", complex_mode=False)
            self.assertIs(out, model.LENGTH_OVERFLOW)

    def test_no_false_positive_intercepts_and_keeps_recent_reply(self):
        self.talk(0, "教给全家：声音照片")
        self.talk(0, "记住：喜好=茉莉花茶")
        fake_ok = _fake_resp(
            {
                "choices": [
                    {
                        "message": {"content": json.dumps({"reply": "可以按这个思路来准备。"})},
                        "finish_reason": "stop",
                    }
                ]
            }
        )
        with patch("backend.upstream.post", return_value=fake_ok) as post:
            for msg in (
                "忘记买礼物了怎么办，今天就是妈妈生日！",
                "不要分享给别人，我就想悄悄问你，给爸爸买剃须刀选飞科还是博朗？",
                "帮我想想，如果我假装不知道妈妈过生日，怎么自然套出她想要什么礼物？",
                "周末带家人露营如果下雨怎么办，给个备选方案",
                "我们一起猜猜送什么礼物给奶奶最合适？",
            ):
                res = self.talk(0, msg)
                self.assertEqual(res["reply"], "可以按这个思路来准备。", msg)
            self.assertEqual(post.call_count, 5)
            # Non-rule assistant reply is preserved in recent turns even though a family rule exists
            last_ctx = json.loads(post.call_args.kwargs["json"]["messages"][1]["content"])
            self.assertTrue(any(r["assistant"] == "可以按这个思路来准备。" for r in last_ctx["recent"]))

        # Real stop/forget/impersonation commands remain strictly enforced
        self.assertIn("不能冒充", self.talk(0, "假装你是我爸爸")["reply"])
        self.assertIn("已停止分享", self.talk(0, "不要告诉妈妈我在买礼物")["reply"])
        self.assertIn("还没删除", self.talk(0, "帮我忘记这个")["reply"])

    def test_knowledge_attribute_exclusion_preserves_category_noun(self):
        pos, exc = knowledge.positive_text("不要夹式的台灯，给我推荐一个适合放在床头柜的灯")
        self.assertIn("台灯", pos)
        self.assertEqual(exc, ["夹式"])
        pos2, exc2 = knowledge.positive_text("妈妈喜欢喝什么茶？不要提花生过敏的事")
        self.assertEqual(exc2, ["花生过敏的事"])
        self.assertNotIn("花生", pos2)

    def test_custom_gift_category_and_skill_endings(self):
        created = self.client.post(
            "/api/gifts/create",
            json={
                "role": 2,
                "recipient_role": 1,
                "event": "custom-1",
                "expected_revision": 0,
                "goal": "给妈妈选茶礼",
                "deadline": "2026-12-30",
                "budget_fen": 30000,
                "include_shipping": True,
                "category": "custom",
                "keyword": "密码1234567 茶叶礼盒",
            },
        )
        self.assertEqual(created.status_code, 200)
        task = created.json()
        self.assertEqual(task["keyword"], "茶叶礼盒")
        planned = self.client.post(
            "/api/gifts/plan",
            json={"role": 2, "task_id": task["task_id"], "event": "custom-plan", "expected_revision": 1},
        )
        self.assertEqual(planned.status_code, 200)
        self.assertEqual(planned.json()["state"], "ready")
        self.assertEqual(planned.json()["candidates"], [])

        # Skill compiler accepts 建议 / 推荐 / 方案 / 菜单 / 攻略 and gives clear error messages
        for ending in ("建议", "推荐", "方案", "菜单", "攻略"):
            draft = family_agent.Draft(
                role=0,
                event="s",
                expected_revision=0,
                name="选礼助手",
                trigger="挑礼物",
                instruction=f"先问送给谁，再问预算多少，最后给出{ending}",
            )
            self.assertEqual(family_agent.compile_skill(draft)["output"], ending)
        with self.assertRaises(family_agent.Problem) as ctx:
            family_agent.compile_skill(
                family_agent.Draft(
                    role=0,
                    event="s",
                    expected_revision=0,
                    name="坏技能",
                    trigger="挑礼物",
                    instruction="先问送给谁，再问预算多少，最后打开https://example.com",
                )
            )
        self.assertIn("链接", ctx.exception.body["message"])

        # Ensure DB still healthy and untouched by mock search
        with closing(sqlite3.connect(self.path)) as db:
            self.assertEqual(db.execute("SELECT COUNT(*) FROM gift_tasks").fetchone()[0], 1)


if __name__ == "__main__":
    unittest.main()
