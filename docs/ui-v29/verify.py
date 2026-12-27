"""Run from project root using python -B docs/ui-v29/verify.py."""
import sys
from pathlib import Path
from tempfile import TemporaryDirectory

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from app import check_layout_v28 as layout
from app.check_accounts_ui import Bridge, ORIGIN, mobile, register_via_ui, sync_playwright


def verify(browser, root, account):
    bridge = Bridge(mobile.build(root / ("auth" if account else "demo"), account_mode=account))
    context = browser.new_context(viewport={"width":390, "height":844}, is_mobile=True, has_touch=True)
    try:
        bridge.attach(context)
        page = context.new_page()
        errors = []
        page.on("pageerror", lambda e: errors.append(str(e)))
        page.add_init_script("delete Navigator.prototype.serviceWorker")
        page.goto(ORIGIN + ("/?mode=account" if account else "/"), wait_until="networkidle")
        for width, height in [(390, 844), (320, 640), (430, 932)]:
            page.set_viewport_size({"width":width, "height":height})
            names = ["login"] if account else ["home", "growth", "family", "memories"]
            for index, name in enumerate(names):
                if not account:
                    page.locator("nav button").nth(index).click()
                page.wait_for_timeout(300)
                assert page.evaluate("document.documentElement.scrollWidth <= innerWidth"), (width, name)
                if width in (320, 390):
                    page.screenshot(path=layout.SHOTS / f"{name}-{width}.png")
            print("PASS", width, names)
        page.set_viewport_size({"width":390, "height":844})
        if account:
            register_via_ui(page, "test.user", "林溪")
            page.fill("#create-family-name", "春天之家")
            page.click("#create-family-submit")
            page.wait_for_selector("#home")
            page.click("#role")
        else:
            page.locator("nav button").nth(0).click()
            page.click("#type")
        page.wait_for_selector("dialog[open]")
        page.wait_for_timeout(400)
        page.screenshot(path=layout.SHOTS / ("settings-390.png" if account else "compose-390.png"))
        assert not errors, errors
    finally:
        context.close()
        bridge.close()


if __name__ == "__main__":
    layout.SHOTS = Path(__file__).resolve().parent
    with TemporaryDirectory() as folder, sync_playwright() as pw:
        browser = pw.chromium.launch(channel="msedge")
        for mode in (False, True):
            verify(browser, Path(folder), mode)
        browser.close()
    layout.main()
