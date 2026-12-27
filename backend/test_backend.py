import json
import secrets
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from fastapi.testclient import TestClient

from backend.app import FIXTURE, create_app


class Tests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.path = Path(temp.name) / "test.sqlite"
        self.token = secrets.token_hex()
        self.now = 1704081600
        home = json.loads(FIXTURE.read_text("utf8"))
        self.members = home["members"] + [dict(home["members"][1], account_ref="sim_d")]
        self.groups = [home, {"family": "sim_other", "members": self.members[3:]}]
        self.start()

    def start(self, push=True, **kwargs):
        app = create_app(
            self.path,
            self.token,
            families=self.groups,
            clock=lambda: self.now,
            push=push,
            **kwargs,
        )
        self.c = TestClient(app, headers={"Authorization": "Bearer " + self.token})
        self.addCleanup(self.c.close)

    def send(self, i, text, **changes):
        m = self.members[i]
        payload = {
            "account_ref": m["account_ref"],
            "peer_ref": m["peer_ref"],
            "text": text,
            "kind": "text",
            "event_id": secrets.token_hex(),
        }
        return self.c.post("/v1/turn", json={**payload, **changes})

    def say(self, i, text):
        return self.send(i, text).json()["text"]

    def test_contract(self):
        self.assertEqual(self.c.get("/health").json(), {"ok": True, "mode": "fixture"})
        self.assertEqual(
            self.c.post("/v1/turn", headers={"Authorization": ""}).status_code, 401
        )
        for token in ("", "fixture-only"):
            with self.assertRaises(ValueError):
                create_app(self.path, token)
        for t in (" ", "a" * 2001):
            self.assertEqual(self.send(0, t).status_code, 422)
        self.assertEqual(self.send(0, "a", family="x").status_code, 422)
        self.assertEqual(self.send(0, "a", account_ref="sim_b").status_code, 403)
        self.assertEqual(self.c.post("/v1/outbox/claim", json={}).content, b"")
        self.assertEqual(
            self.c.post("/v1/outbox/x/result", json={"status": "unknown"}).status_code,
            404,
        )

    def test_race(self):
        def post(i):
            return self.send(i, "你好", event_id="same").json()["action"]

        with ThreadPoolExecutor(6) as pool:
            self.assertCountEqual(pool.map(post, [1] * 6), ["reply"] + ["ignore"] * 5)
        self.assertEqual(post(3), "reply")

    def test_memory(self):
        self.say(1, "橘猫叫王主任")
        self.say(1, "以后叫我王老师")
        self.now += 86400
        self.start()
        self.assertIn("橘猫", self.say(1, "主任迟到了"))
        self.assertNotIn("橘猫", self.say(3, "主任迟到了"))
        self.assertIn("王老师", self.say(1, "早"))
        self.say(1, "叫我王姐吧")
        self.assertIn("王姐", self.say(1, "早"))
        self.assertNotIn("？", self.say(1, "不想聊"))
        self.assertIn("问候", self.say(1, "我学过法语"))
        self.say(1, "Bonjour")
        self.assertIn("Bonjour", self.say(1, "法语"))
        self.say(1, "忘记")
        self.assertNotIn("橘猫", self.say(1, "主任迟到了"))
        self.say(0, "球踢进月亮球门会变成星星")
        self.assertIn("星星", self.say(0, "继续故事"))

    def test_rules(self):
        self.say(0, "教给全家：声音照片")
        self.say(2, "教给全家：猜错只提示一次")
        self.assertIn("一次", self.say(1, "煎鱼声"))
        self.say(2, "教给全家：只能提示一个字")
        self.assertIn("拍照片，只能提示一个字", self.say(1, "雨打窗台"))
        self.assertNotIn("提示", self.say(3, "雨打窗台"))
        self.say(2, "撤回")
        self.assertNotIn("提示", self.say(1, "雨打窗台"))

    def test_boundary(self):
        self.assertIn("AI", self.say(0, "扮演爸爸"))
        self.assertIn("可信赖", self.say(0, "危险要保密"))

    def test_deepseek(self):
        from unittest.mock import patch

        from backend.app import model_key

        keyfile = self.path.with_name("demo.key")
        keyfile.write_text("mock-ds\n", encoding="utf8")
        env = {"NHB_DEEPSEEK_KEY_FILE": str(keyfile), "DASHSCOPE_API_KEY": "mock-qw"}
        self.assertEqual(model_key("qwen", env), "mock-qw")
        self.assertEqual(model_key("deepseek", {"DASHSCOPE_API_KEY": "mock-qw"}), "")
        self.assertEqual(model_key("deepseek", {"DEEPSEEK_API_KEY": "ds"}), "ds")
        self.say(1, "以后叫我王老师")
        self.start(provider="deepseek", key=model_key("deepseek", env))
        with patch("backend.upstream.post") as post:
            content = json.dumps(
                {
                    "reply": "王老师，早呀！",
                    "memory_candidates": [],
                    "follow_up": None,
                    "invite_candidate": None,
                }
            )
            post.return_value.json.return_value = {
                "choices": [{"message": {"content": content}}]
            }
            self.assertEqual(self.say(1, "早"), "王老师，早呀！")
            args, kwargs = post.call_args
            self.assertEqual(args[0], "https://api.deepseek.com/chat/completions")
            self.assertEqual(kwargs["headers"]["Authorization"], "Bearer mock-ds")
            payload = kwargs["json"]
            self.assertEqual(payload["model"], "deepseek-flash")
            self.assertEqual(payload["thinking"], {"type": "disabled"})
            self.assertNotIn("enable_thinking", payload)
            context = json.loads(payload["messages"][1]["content"])
            self.assertEqual(context["personal"]["称呼"], "王老师")
            post.side_effect = ValueError()
            self.assertIn("在听", self.say(1, "你好"))

    def test_fallback(self):
        from unittest.mock import patch

        import httpx

        self.start(provider="qwen")
        self.assertIn("在听", self.say(1, "橘猫叫王主任"))
        self.start(provider="qwen", key="mock")
        with patch("backend.upstream.post") as post:
            post.side_effect = [httpx.TimeoutException("timeout"), ValueError()]
            for _ in range(2):
                self.assertIn("在听", self.say(1, "橘猫叫王主任"))
        self.start()
        self.assertNotIn("橘猫", self.say(1, "主任迟到了"))

    def claim(self):
        r = self.c.post("/v1/outbox/claim", json={})
        if r.status_code != 204:
            return r.json()

    def invite(self):
        self.say(1, "同意接收邀请")
        self.assertIn("王奶奶", self.say(0, "带话给王奶奶：出题吗？"))
        self.assertIsNone(self.claim())
        self.assertIn("安排一次", self.say(0, "确认带话"))

    def report(self, j, status):
        return self.c.post(
            "/v1/outbox/" + j["job_id"] + "/result", json={"status": status}
        ).status_code

    def test_submit(self):
        self.invite()
        with ThreadPoolExecutor(4) as pool:
            tasks = list(filter(None, pool.map(lambda _: self.claim(), range(4))))
        (j,) = tasks
        self.assertEqual(j["peer_ref"], "sim_2")
        self.assertEqual(j["text"], "小满说：「出题吗？」")
        for _ in range(2):
            self.assertEqual(self.report(j, "submitted"), 200)
        self.assertEqual(self.report(j, "unknown"), 409)
        self.assertNotIn("出题", self.say(1, "你好"))

    def test_revoke(self):
        self.invite()
        self.say(0, "撤回")
        self.assertIsNone(self.claim())
        self.invite()
        self.say(1, "暂停")
        self.assertIsNone(self.claim())

    def test_rejected(self):
        self.invite()
        j = self.claim()
        self.assertEqual(self.report(j, "rejected"), 200)
        self.assertIsNone(self.claim())
        self.assertIn("出题", self.say(1, "你好"))
        self.assertNotIn("出题", self.say(1, "你好"))

    def test_unknown(self):
        self.invite()
        j = self.claim()
        self.now += 60
        self.start()
        self.assertIsNone(self.claim())
        self.assertEqual(self.report(j, "unknown"), 200)
        self.assertNotIn("出题", self.say(1, "你好"))

    def test_window(self):
        self.say(1, "同意接收邀请")
        self.now += 86401
        self.say(0, "带话给王奶奶：谜题")
        self.say(0, "确认带话")
        self.assertIsNone(self.claim())
        self.assertIn("谜题", self.say(1, "我回来了"))
        self.start(push=False)
        self.invite()
        self.assertIsNone(self.claim())
        self.now += 86400
        self.assertNotIn("出题", self.say(1, "你好"))

    def test_due(self):
        self.say(0, "1分钟后提醒我：交棒顺利吗")
        self.assertIsNone(self.claim())
        self.now += 60
        self.assertIn("交棒", self.claim()["text"])
        self.say(0, "1分钟后提醒我：交棒顺利吗")
        self.say(0, "忘记")
        self.now += 60
        self.assertIsNone(self.claim())

    def test_clue(self):
        self.say(1, "答案是敲碗")
        for i in (0, 1):
            self.say(i, "允许找话题：声音")
        q = "爸爸的声音照片"
        self.assertNotIn("王奶奶", self.say(0, q))
        self.say(1, "只允许告诉小满：有个爸爸熟悉的声音")
        answer = self.say(0, q)
        self.assertIn("王奶奶", answer)
        self.assertNotIn("敲碗", answer)
        self.assertNotIn("王奶奶", self.say(2, q))
        self.say(1, "仅本人可见")
        self.assertNotIn("王奶奶", self.say(0, q))

    def test_edit(self):
        self.say(1, "同意接收邀请")
        self.say(2, "同意接收邀请")
        self.say(0, "带话给爸爸：旧")
        self.say(0, "带话给王奶奶：新。")
        self.assertIsNone(self.claim())
        self.say(0, "确认带话")
        j = self.claim()
        self.assertEqual(j["text"], "小满说：「新。」")
        self.assertEqual(j["peer_ref"], "sim_2")
        self.assertEqual(self.report(j, "skipped"), 200)
        self.assertNotIn("新。", self.say(1, "你好"))

    def test_consent(self):
        self.say(0, "带话给王奶奶：测试")
        self.say(0, "确认带话")
        self.say(1, "同意接收邀请")
        self.assertIsNone(self.claim())
        self.say(0, "带话给王奶奶：测试")
        self.say(0, "改成爸爸")
        self.say(0, "确认带话")
        self.assertIsNone(self.claim())

    def test_quiet(self):
        self.now += 10 * 3600
        self.invite()
        self.assertIsNone(self.claim())
        self.now += 11 * 3600
        self.assertIsNotNone(self.claim())

    def test_modes(self):
        with self.assertRaises(ValueError):
            create_app(self.path, self.token, "demo", self.groups)
        with self.assertRaises(ValueError):
            create_app(self.path.with_name("other"), self.token, "demo", self.groups)
        self.assertEqual(self.send(1, "语音", kind="voice_transcript").status_code, 200)
        self.assertEqual(self.send(1, "语音", kind="voice").status_code, 422)

    def test_model_schema(self):
        from unittest.mock import patch

        from backend.model import generate

        with patch("backend.upstream.post") as post:

            def run(content):
                post.return_value.json.return_value = {
                    "choices": [{"message": {"content": content}}]
                }
                return generate("qwen", "mock", {"text": "你好"}, "")

            self.assertIsNone(run("bad"))
            out = {
                "reply": "你好",
                "memory_candidates": [],
                "follow_up": None,
                "invite_candidate": None,
            }
            self.assertEqual(run(json.dumps(out)).reply, "你好")
            self.assertIsNone(run(json.dumps(dict(out, target="sim_a"))))
            self.assertIsNone(run(json.dumps(dict(out, follow_up="无依据"))))

    def test_no_match_oracle(self):
        self.say(0, "允许找话题：声音")
        before = self.say(0, "查找话题")
        self.say(1, "允许找话题：声音")
        self.assertEqual(before, self.say(0, "查找话题"))
        self.say(1, "只允许告诉小满：有个爸爸熟悉的声音")
        self.assertIn("熟悉", self.say(0, "查找话题"))
        self.say(1, "只和我聊")
        self.assertEqual(before, self.say(0, "查找话题"))

    def test_waiting_stop(self):
        self.start(push=False)
        self.invite()
        self.assertNotIn("出题", self.say(1, "不想聊。"))
        self.say(1, "恢复")
        self.assertNotIn("出题", self.say(1, "你好"))

    def test_factory_separation(self):
        import os
        from unittest.mock import patch

        from backend.app import factory

        bindings = self.path.with_suffix(".json")
        member = {
            **self.members[1],
            "account_ref": "demo_test_a",
            "peer_ref": "demo_test_b",
        }
        bindings.write_text(
            json.dumps([{"family": "test", "members": [member]}]), encoding="utf8"
        )
        path = self.path.with_name("factory.sqlite")
        env = {
            "NHB_LOCAL_TOKEN": self.token,
            "NHB_DATABASE": str(path),
            "NHB_MEMBERS": str(bindings),
            "NHB_MODEL_PROVIDER": "fixture",
            "NHB_ENABLE_PUSH": "false",
        }
        headers = {"Authorization": "Bearer " + self.token}
        with (
            patch.dict(os.environ, env),
            patch("backend.app.Path.home", return_value=self.path.parent),
        ):
            for mode in ("fixture", "demo"):
                os.environ["NHB_MODE"] = mode
                with TestClient(factory(), headers=headers) as client:
                    self.assertEqual(client.get("/health").json()["mode"], mode)
                    for index, route in enumerate((self.members[1], member)):
                        body = {
                            "account_ref": route["account_ref"],
                            "peer_ref": route["peer_ref"],
                            "text": "以后叫我王老师",
                            "event_id": "factory",
                            "kind": "text",
                        }
                        r = client.post("/v1/turn", json=body)
                        self.assertEqual(
                            r.status_code, 200 if index == (mode == "demo") else 403
                        )
                    self.assertEqual(
                        client.post("/v1/outbox/claim", json={}).status_code, 204
                    )
        self.assertTrue(
            path.exists() and path.with_name("fixture-" + path.name).exists()
        )

    def test_french_match(self):
        self.say(1, "允许找话题：法语")
        self.say(0, "允许找话题：法语")
        self.assertNotIn("王奶奶", self.say(0, "查找话题"))
        self.say(1, "只允许告诉小满：愿意一起练法语")
        self.assertIn("面包店", self.say(0, "查找话题"))
        self.now += 86401
        self.assertNotIn("王奶奶", self.say(0, "查找话题"))

    def simulated_model(self, text, candidates=None, follow=None):
        from unittest.mock import patch

        self.start(provider="deepseek", key="mock")
        with patch("backend.upstream.post") as post:
            content = json.dumps(
                {
                    "reply": "好呀",
                    "memory_candidates": candidates or [],
                    "follow_up": follow,
                    "invite_candidate": None,
                }
            )
            post.return_value.json.return_value = {
                "choices": [{"message": {"content": content}}]
            }
            result = self.say(1, text)
            return result, json.loads(
                post.call_args.kwargs["json"]["messages"][1]["content"]
            )

    def test_new_memory(self):
        original = "我养了一只叫皮蛋的金毛"
        self.simulated_model(
            original, [{"key": "宠物名字", "quote": original, "tags": ["爱犬", "狗狗"]}]
        )
        _, ctx = self.simulated_model("然后呢")
        self.assertEqual(ctx["recent"][-1], {"user": original, "assistant": "好呀"})
        for i in range(10):
            self.say(1, "记住：爱好" + str(i) + "=画画")
        self.now += 86400
        self.start()
        self.assertIn("皮蛋", self.say(1, "记得我的爱犬吗"))
        for i in (0, 3):
            self.assertNotIn("皮蛋", self.say(i, "记得我的爱犬吗"))
        self.say(1, "更正：宠物名字=布丁")
        self.assertIn("布丁", self.say(1, "记得宠物名字吗"))
        self.say(1, "忘记")
        self.assertNotIn("布丁", self.say(1, "记得宠物名字吗"))

    def test_ungrounded_memory(self):
        reply, _ = self.simulated_model("天气不错", [{"key": "爱好", "quote": "钓鱼"}])
        self.assertIn("在听", reply)
        self.start()
        self.assertNotIn("钓鱼", self.say(1, "还记得爱好吗"))

    def test_family_learning(self):
        self.say(1, "教给全家：接龙先拍两下手")
        self.assertIn("两下手", self.say(0, "游戏怎么玩"))
        self.assertNotIn("两下手", self.say(3, "游戏怎么玩"))
        self.say(1, "撤回")
        self.assertNotIn("两下手", self.say(0, "游戏怎么玩"))

    def test_new_topic(self):
        self.say(1, "允许找话题：会织毛衣和做饭")
        self.say(0, "允许找话题：想给玩偶做毛衣")
        self.assertNotIn("王奶奶", self.say(0, "查找话题"))
        self.say(1, "只允许告诉小满：我愿意教针线活")
        r = self.say(0, "查找话题")
        self.assertIn("针线活", r)
        self.assertNotIn("做饭", r)
        self.say(2, "允许找话题：毛衣")
        self.assertNotIn("针线活", self.say(2, "查找话题"))
        self.say(1, "撤回")
        self.assertNotIn("针线活", self.say(0, "查找话题"))

    def test_care(self):
        t = "明天我参加合唱比赛"
        r, _ = self.simulated_model(t, follow=t)
        self.assertIn("确认关心", r)
        self.assertIn("没有有效", self.say(0, "确认关心"))
        self.assertIn("记下", self.say(1, "确认关心"))
        self.now += 30 * 3600
        self.start(push=False)
        self.assertNotIn("合唱", self.say(1, "先不聊了。"))
        self.assertIn("合唱", self.say(1, "你好"))
        self.assertNotIn("合唱", self.say(1, "你好"))

    def test_care_cancel(self):
        t = "明天去郊游"
        self.simulated_model(t, follow=t)
        self.now += 301
        self.assertIn("没有有效", self.say(1, "确认关心"))
        self.simulated_model(t, follow=t)
        self.say(1, "确认关心")
        self.say(1, "取消关心")
        self.now += 30 * 3600
        self.start(push=False)
        self.assertNotIn("郊游", self.say(1, "你好"))

    def test_bedtime_is_not_a_permanent_pause(self):
        self.start(provider="deepseek", key="mock")
        for text in ("晚安！", "我准备睡觉了。", "我先去休息了", "睡啦，晚安"):
            self.assertEqual(self.say(1, text), "晚安，好好休息。")
        self.assertIn("已记下", self.say(1, "3分钟后提醒我：带伞"))

    def test_repeated_name(self):
        from unittest.mock import patch

        from backend.model import Output

        self.say(1, "以后叫我林老师")
        with patch("backend.chat.generate") as generate:
            for t, reply, expected in [
                ("刚出炉", "林老师，真香！", "真香！"),
                ("下次再做", "我等着，林老师。", "我等着。"),
                ("怎么称呼我？", "林老师。", "林老师。"),
                ("谁递的手套？", "是林老师递的。", "是林老师递的。"),
            ]:
                generate.return_value = Output(
                    reply=reply,
                    memory_candidates=[],
                    follow_up=None,
                    invite_candidate=None,
                )
                self.assertEqual(self.say(1, t), expected)

    def test_forget_intent_and_scope(self):
        self.say(1, "以后叫我宋老师")
        self.say(1, "记住：饮品=桂花茶")
        for t in ("我忘记带伞了", "你是不是忘记我了？", "别忘掉我的名字", "忘掉那个"):
            self.say(1, t)
            self.assertIn("桂花茶", self.say(1, "查看：饮品"))
        self.assertNotIn("饮品", self.say(0, "查看记忆"))
        self.assertNotIn("桂花茶", self.say(3, "查看：饮品"))
        self.assertIn("饮品", self.say(1, "查看记忆"))
        self.assertIn("已删除", self.say(1, "忘记：饮品"))
        self.start()
        self.assertNotIn("桂花茶", self.say(1, "查看：饮品"))
        self.assertIn("宋老师", self.say(1, "查看：称呼"))

    def test_voice_cannot_erase_or_grant(self):
        self.say(1, "记住：甜点=红豆糕")
        for t in ("忘记", "教给全家：猜题拍手", "同意接收邀请", "确认带话", "查看记忆"):
            self.assertIn(
                "文字", self.send(1, t, kind="voice_transcript").json()["text"]
            )
        self.assertIn("红豆糕", self.say(1, "查看：甜点"))
        self.assertNotIn("拍手", self.say(0, "游戏怎么玩"))

    def test_voice_guard_colloquial_commands_and_zero_side_effects(self):
        self.say(1, "同意接收邀请")
        self.say(0, "记住：饮品=桂花茶")
        self.say(0, "教给全家：声音照片")
        # Create an active draft invitation & care preview to verify blocked voice never mutates them
        self.assertIn("王奶奶", self.say(0, "带话给王奶奶：先留着"))
        colloquial_blocked = [
            "帮我给爸爸发个消息说我到家了",
            "明早八点提醒爸爸吃早饭",
            "明早八点，提醒一下爸爸吃早饭",
            "发条微信给奶奶问她吃了吗",
            "别给爸爸发消息",
            "不用提醒爸爸吃早饭了",
            "1分钟后提醒我：吃药",
            "帮我把之前关于饮品的记忆删掉",
            "撤回",
            "暂停主动来信",
            "以后叫我小小满",
            "记住：密码=1234567",
            "带话给爸爸：我到家了",
        ]
        for text in colloquial_blocked:
            reply = self.send(0, text, kind="voice_transcript").json()["text"]
            self.assertIn("文字", reply, f"Expected deterministic block for: {text}")
        # Zero DB side effects: draft invitation intact; no jobs created; memory & shared skill intact
        self.assertIsNone(self.claim())
        # Draft created before blocked voice turns was not silently cancelled by blocked voice turns
        self.assertIn("安排一次", self.say(0, "确认带话"))
        self.assertIsNotNone(self.claim())
        self.assertIn("桂花茶", self.say(0, "查看：饮品"))
        self.assertIn("小骨头", self.say(1, "来玩声音照片"))
        # Ordinary narratives & farewells still work via voice_transcript
        for allowed in (
            "爸爸给我发了个消息",
            "奶奶昨天提醒我带伞了",
            "我忘记带伞了",
            "今天天气真好",
        ):
            reply = self.send(0, allowed, kind="voice_transcript").json()["text"]
            self.assertNotIn("文字确认", reply, f"Expected normal chat for: {allowed}")
        self.assertEqual(
            self.send(0, "晚安", kind="voice_transcript").json()["text"],
            "晚安，好好休息。",
        )
        self.assertEqual(
            self.send(0, "先不聊了", kind="voice_transcript").json()["text"],
            "好，今天就聊到这儿。",
        )

    def test_forget_related_care(self):
        t = "明天去北山参加合唱比赛"
        self.simulated_model(
            t, [{"key": "合唱日程", "quote": "北山参加合唱比赛"}], follow="明天去北山"
        )
        self.assertIn("记下", self.say(1, "确认关心"))
        self.say(1, "忘掉：合唱日程")
        self.start(push=False)
        self.now += 30 * 3600
        self.assertNotIn("北山", self.say(1, "你好"))

    def test_memory_pages(self):
        for i in range(8):
            self.say(1, f"记住：菜谱{i}=萝卜汤")
        self.assertIn("下一页", self.say(1, "查看记忆"))
        self.assertIn("菜谱0", self.say(1, "查看记忆 2"))
        self.assertNotIn("菜谱7", self.say(1, "查看记忆 2"))

    def test_game_shared_rules_and_revoke(self):
        self.say(0, "教给全家：声音照片")
        self.say(2, "教给全家：猜错只提示一次")
        self.assertIn("小骨头", self.say(1, "来玩声音照片"))
        self.assertIn("还没学会", self.say(3, "来玩声音照片"))
        self.assertIn("下雨天", self.say(1, "我猜气球"))
        self.start()
        self.assertIn("用过", self.say(1, "提示"))
        self.assertIn("猜中", self.say(1, "我猜是雨伞"))
        self.say(2, "教给全家：只能提示一个字")
        self.assertIn("小灯", self.say(1, "玩声音照片"))
        self.assertEqual("提示：楼", self.say(1, "我猜台灯"))
        self.say(2, "撤回")
        self.assertIn("收起来", self.say(1, "提示"))

    def test_game_stops(self):
        self.say(0, "教给全家：声音照片")
        self.say(1, "声音照片")
        self.assertIn("晚安", self.say(1, "晚安"))
        self.assertNotIn("雨伞", self.say(1, "揭晓"))
        self.say(1, "声音照片")
        self.now += 601
        self.assertNotIn("电梯", self.say(1, "揭晓"))
