"""Run from the repository root with python -B -m app.check_window."""
from pathlib import Path
from playwright.sync_api import expect, sync_playwright
from backend.check_a2_ui import fixture


def main():
    shots = Path(__file__).parent / "shots"
    shots.mkdir(exist_ok=True)
    with fixture() as port, sync_playwright() as pw:
        browser = pw.chromium.launch(channel="msedge")
        page = browser.new_page()
        errors = []
        page.on("pageerror", lambda error: errors.append(str(error)))
        page.goto(f"http://127.0.0.1:{port}/", wait_until="networkidle")
        menu = page.locator("#extras summary")
        for w, h in [(320, 568), (430, 932), (390, 844)]:
            page.set_viewport_size({"width": w, "height": h})
            expect(page.locator("#bubble")).to_have_text("你回来啦！")
            page.screenshot(path=shots / f"window-{w}.png")
            menu.click()
            expect(page.locator("#feed-chip")).to_be_visible()
            assert page.locator("#quick").evaluate(
                "el => el.scrollWidth <= el.clientWidth && el.clientWidth >= 150"
            )
            page.screenshot(path=shots / "window-menu.png")
            menu.click()
        page.locator("#ptt-btn").click()
        expect(page.locator("#sheet")).to_be_visible()
        assert page.locator("#sheet").bounding_box()["height"] > 200
        page.screenshot(path=shots / "window-disclosure.png")
        page.locator("#close").click()
        for i in range(1, 4):
            page.locator("nav button").nth(i).click()
            expect(page.locator("#page h1")).to_be_visible()
            page.wait_for_load_state("networkidle")
            page.screenshot(path=shots / f"window-tab{i}.png")
        assert not errors, errors
        browser.close()
        print("PASS window, menu, disclosure and tabs")


if __name__ == "__main__":
    main()
