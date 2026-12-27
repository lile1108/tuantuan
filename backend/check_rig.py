"""Touch regression on an isolated mobile fixture, with microphone access stubbed."""

from playwright.sync_api import sync_playwright

from backend.check_a2_ui import fixture


def main():
    with fixture() as port, sync_playwright() as pw:
        browser = pw.chromium.launch(channel="msedge")
        page = browser.new_page(
            viewport={"width": 390, "height": 844}, has_touch=True, is_mobile=True
        )
        errors = []
        page.on("pageerror", lambda exc: errors.append(str(exc)))
        page.add_init_script("""window.micCount = 0;
          navigator.mediaDevices.getUserMedia = () => { micCount++; throw Error('mic'); };
          localStorage.setItem('nhb_read_aloud_v1','0');""")
        page.goto(f"http://127.0.0.1:{port}/", wait_until="networkidle")
        page.wait_for_selector("#scene.rig-ready canvas", timeout=6000)
        session = page.context.new_cdp_session(page)

        def touch(kind, x=0, y=0):
            points = [] if kind in ("touchEnd", "touchCancel") else [{"x": x, "y": y}]
            session.send(
                "Input.dispatchTouchEvent", {"type": kind, "touchPoints": points}
            )

        for part, x, y, dx, dy in (
            ("cheek", 130, 379, -38, 12),
            ("cheek", 262, 357, 31, -23),
            ("left", 165, 461, 40, -60),
            ("right", 310, 365, 51, -20),
            ("footL", 178, 505, -35, -45),
            ("footR", 271, 492, 34, -44),
            ("body", 222, 425, -37, -100),
            ("body", 194, 407, 1, 211),
        ):
            touch("touchStart", x, y)
            touch("touchMove", x + dx, y + dy)
            page.wait_for_timeout(270)
            got = page.get_attribute("#bun", "data-drag")
            assert got == part, (part, got)
            if dy == -100:
                assert page.evaluate(
                    "parseFloat(document.querySelector('#bun').style.getPropertyValue('--crown-y')) < -40"
                )
            touch("touchEnd")
            page.wait_for_timeout(650)
            assert not page.get_attribute("#bun", "data-drag")
            assert not page.get_attribute("#bun", "data-pet")
            assert page.evaluate(
                "Math.abs(parseFloat(document.querySelector('#bun').style.getPropertyValue('--crown-y'))) < 18"
            )
        touch("touchStart", 195, 420)
        touch("touchMove", 171, 310)
        touch("touchCancel")
        page.wait_for_timeout(250)
        assert not page.get_attribute("#bun", "data-drag")
        assert not page.locator("dialog[open]").count()
        assert page.evaluate("micCount") == 0
        assert not errors, errors
        print("PASS cheeks, hands, feet, lift, drag across mic, cancel and settle")
        browser.close()


if __name__ == "__main__":
    main()
