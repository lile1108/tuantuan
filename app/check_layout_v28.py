"""Offline responsive UI regression using fictional demo data only."""

from pathlib import Path

from playwright.sync_api import expect, sync_playwright
from backend.check_a2_ui import fixture

SHOTS = Path(__file__).resolve().parents[1] / "docs" / "ui-v28"


def main():
    SHOTS.mkdir(exist_ok=True)
    with fixture() as port, sync_playwright() as pw:
        b = pw.chromium.launch(channel="msedge")
        p = b.new_page(
            viewport={"width": 390, "height": 844}, has_touch=True, is_mobile=True
        )
        errors = []
        p.on("pageerror", lambda error: errors.append(str(error)))
        p.set_default_timeout(3800)
        p.goto(f"http://127.0.0.1:{port}/", wait_until="networkidle")
        for w, h in [(390, 844), (320, 640), (430, 932)]:
            p.set_viewport_size(dict(width=w, height=h))
            for i, name in [(1, "growth"), (2, "family")]:
                p.locator("nav button").nth(i).click()
                p.wait_for_timeout(260)
                expect(p.locator(".desk-front")).to_be_visible()
                if w in (390, 320):
                    p.screenshot(path=SHOTS / f"{name}-{w}.png")
                links = p.locator("button[data-open]").evaluate_all(
                    "nodes=>nodes.map(n=>n.dataset.open)"
                )
                assert len(links) == len(set(links)) and len(links) >= 7
                for key in links:
                    p.click(f'[data-open="{key}"]')
                    expect(p.locator(".desk-detail:visible")).to_have_count(1)
                    expect(p.locator(f"#desk-{key}")).to_be_visible()
                    assert p.evaluate(
                        "document.getElementById('page').scrollWidth <= innerWidth+1"
                    ), (w, key)
                    if w == 390 and key in ("gift", "pocket", "hat", "skill"):
                        p.screenshot(path=SHOTS / f"{key}-{w}.png")
                    p.locator(".desk-back:visible").click()
                    expect(p.locator(".desk-front")).to_be_visible()
                print("PASS", w, name, len(links), flush=True)
        assert not errors, errors
        b.close()


if __name__ == "__main__":
    main()
