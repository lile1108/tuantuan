"""Independent private fixture check; no provider or message delivery."""

from playwright.sync_api import expect, sync_playwright

from backend.check_family_ui import fixture, switch_to_role


def main():
    with fixture() as port, sync_playwright() as pw:
        browser = pw.chromium.launch(channel="msedge", headless=True)
        url = f"http://127.0.0.1:{port}"

        def page(role):
            p = browser.new_page(viewport={"width": 390, "height": 844})
            p.set_default_timeout(4500)
            p.goto(url, wait_until="networkidle")
            if role:
                switch_to_role(p, role, ["小满", "王奶奶", "爸爸"][role])
            return p

        def button(p, name):
            return p.get_by_role("button", name=name, exact=True)

        def post(route, **data):
            res = dad.request.post(
                url + "/api/" + route, headers={"X-NHB": "1"}, data=data
            )
            assert res.ok, (route, res.status)
            return res.json()

        dad = page(2)
        button(dad, "家庭").click()
        dad.locator("#open-gift-create-btn").click()
        dad.locator("#gift-create-recipient").select_option("1")
        dad.locator("#gift-create-submit").click()
        dad.locator("#open-gift-invite-btn").click()
        expect(dad.locator("#gift-invite-target option")).to_have_count(1)
        dad.locator("#gift-invite-confirmed").check()
        with dad.expect_response("**/api/gifts/invite") as inv:
            button(dad, "确认发出邀请").click()
        assert inv.value.ok
        child = page(0)
        button(child, "家庭").click()
        button(child, "回应祝福").click()
        child.locator("#gift-answer-text").fill("测试祝福")
        with child.expect_response("**/api/gifts/answer") as ans:
            button(child, "提交文字祝福").click()
        assert ans.value.ok
        tid = post("gifts/list", role=2)["tasks"][0]["task_id"]
        assert (
            post("gifts/graph", role=2, task_id=tid)["card"]["parts"][0]["text"]
            == "测试祝福"
        )
        assert not post("gifts/list", role=1)["invitations"]
        print("PASS collaboration")
        s = post(
            "skills/draft",
            role=2,
            expected_revision=0,
            event="draft",
            name="周末计划",
            trigger="周末去哪",
            instruction="先问想去哪，再问想和谁去，最后生成计划",
        )
        for i, action in enumerate(["start", "reply", "skip", "publish"]):
            post(
                "skills/action",
                role=2,
                expected_revision=1,
                event=f"step{i}",
                skill_id=s["skill_id"],
                action=action,
                turn=i,
                text="公园" if i == 1 else "",
                confirmed=True,
                target_role=0,
            )
        button(child, "成长").click()
        button(child, "接受技能").click()
        button(child, "开始使用").click()
        child.locator(".skill-reply-input").fill("测试海岛")
        with child.expect_response("**/api/skills/action"):
            button(child, "提交回答").click()
        expect(child.locator(".skill-question-text")).to_contain_text("和谁")
        child.locator(".skill-runner-box").get_by_text("跳过", exact=True).click()
        expect(child.locator("#skills-list")).to_contain_text("测试海岛")
        assert "测试海岛" not in str(post("skills/list", role=2))
        print("PASS skill trial, acceptance, answers and isolation")
        browser.close()


if __name__ == "__main__":
    main()
