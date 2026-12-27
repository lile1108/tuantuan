"""Run against the current source in a temporary fictional family. No external calls."""

import json
import tempfile
from pathlib import Path

from playwright.sync_api import sync_playwright

from app.check_accounts_ui import ORIGIN, Bridge
from backend.demo_seed import seed_demo_database
from backend.mobile import build

OUT = Path(__file__).resolve().parents[1] / "docs" / "验收v28"


def main():
    out = OUT.parent / "验收v29"
    out.mkdir(exist_ok=True)
    with tempfile.TemporaryDirectory() as tmp, sync_playwright() as pw:
        db = Path(tmp) / "showcase.sqlite3"
        seed_demo_database(db)
        bridge = Bridge(build(db, demo_catalog=True))
        browser = pw.chromium.launch(channel="msedge")
        context = browser.new_context(
            viewport={"width": 390, "height": 844},
            is_mobile=True,
            has_touch=True,
            service_workers="block",
        )
        bridge.attach(context)
        page = context.new_page()
        page.set_default_timeout(3500)
        page.add_init_script("delete Navigator.prototype.serviceWorker")
        errors = []
        page.on("pageerror", lambda exc: errors.append(str(exc)))
        page.goto(ORIGIN + "/", wait_until="networkidle")
        version = "v29" if "v29" in bridge.client.get("/voice.js").text else "v28"
        rows = []

        def check(name):
            metrics = page.locator("#page").evaluate("""p=>({
              overflow: p.scrollWidth-p.clientWidth,
              height: p.scrollHeight,
              controls: [...p.querySelectorAll('button')].filter(b=>b.offsetWidth>0).length,
              outside: [...p.querySelectorAll('button')].filter(b=>b.offsetWidth>0 && (b.getBoundingClientRect().left < -1 || b.getBoundingClientRect().right>innerWidth+1)).length
            })""")
            rows.append({"screen": name, "width": width, **metrics})

        for width, height in [(320, 640), (390, 844), (430, 932)]:
            page.set_viewport_size({"width": width, "height": height})
            for index, screen in [(1, "growth"), (2, "family")]:
                page.locator("nav button").nth(index).click()
                page.wait_for_timeout(380)
                check(screen)
                if width == 390:
                    page.screenshot(path=out / f"{version}-{screen}.png")
                if version in ("v28","v29"):
                    keys = page.locator("#page button[data-open]:visible").evaluate_all(
                        "els=>[...new Set(els.map(e=>e.dataset.open))]"
                    )
                    assert keys, screen
                    for key in keys:
                        page.locator(
                            f'#page button[data-open="{key}"]:visible'
                        ).first.click()
                        page.wait_for_selector("#page .desk-back:visible")
                        check(screen + "-" + key)
                        page.locator("#page .desk-back:visible").first.click()
                        page.wait_for_selector(
                            f'#page button[data-open="{key}"]:visible'
                        )
        browser.close()
        bridge.close()
        (out / f"{version}-layout.json").write_text(
            json.dumps(rows, indent=2, ensure_ascii=False), encoding="utf8"
        )
        failures = [r for r in rows if r["overflow"] > 1 or r["outside"]]
        print(version, len(rows), "views", failures)
        assert not errors, errors
        assert not failures


if __name__ == "__main__":
    main()
