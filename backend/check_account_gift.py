"""Offline formal family to platform handoff. No outbound navigation."""
import tempfile
from pathlib import Path
from urllib.parse import urlsplit

from app.check_accounts_ui import (
    Bridge,
    expect,
    mobile,
    register_via_ui,
    sync_playwright,
)


def main():
    with tempfile.TemporaryDirectory() as tmp, sync_playwright() as pw:
        server = mobile.build(Path(tmp) / "family.sqlite3", account_mode=True)
        browser = pw.chromium.launch(channel="msedge")
        bridges = []
        try:
            def user(name):
                context = browser.new_context(viewport={"width": 390, "height": 844})
                bridge = Bridge(server)
                bridges.append(bridge)
                bridge.attach(context)
                page = context.new_page()
                page.set_default_timeout(5000)
                register_via_ui(page, name + ".test", name)
                return page

            a = user("Alice")
            a.fill("#create-family-name", "Spring")
            a.click("#create-family-submit")
            a.locator("nav button").nth(2).click()
            a.click("#acct-create-invite-btn")
            code = a.inner_text("#acct-invite-once code")
            b = user("Bob")
            b.click("#onboard-tab-join")
            b.fill("#join-invite-code", code.strip())
            b.click("#invite-preview-btn")
            b.check("#invite-join-confirmed")
            b.click("#invite-join-submit")
            expect(b.locator("#home")).to_be_visible()
            a.get_by_role("button", name="刷新名单").click()
            expect(a.locator("#acct-members-card")).to_contain_text("2/12")
            a.get_by_role("button", name="选礼", exact=True).click()
            a.click("#open-gift-create-btn")
            expect(a.locator("#gift-create-recipient")).to_contain_text("Bob")
            a.click("#gift-create-submit")
            expect(a.locator("#gift-platform-search-box")).to_be_visible()
            urls = [
                a.locator(f"#gift-search-{site}-btn").get_attribute("href")
                for site in ("jd", "smzdm", "taobao")
            ]
            print([urlsplit(u).hostname for u in urls], a.url.split("?")[0])
            assert [urlsplit(u).hostname for u in urls] == [
                "search.jd.com", "search.smzdm.com", "s.taobao.com"
            ]
            assert all(u and "Alice" not in u and "Bob" not in u for u in urls)
            for site in ("jd", "smzdm", "taobao"):
                loc = a.locator(f"#gift-search-{site}-btn")
                assert loc.get_attribute("target") == "_blank"
                assert loc.get_attribute("rel") == "noopener noreferrer"
            print("PASS family -> gift -> three real search anchor URLs")
        finally:
            browser.close()
            for bridge in bridges:
                bridge.close()


if __name__ == "__main__":
    main()
