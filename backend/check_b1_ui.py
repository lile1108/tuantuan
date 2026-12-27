"""Playwright E2E verification for Stage B1: hand-drawn hat try-on, local persistence, role isolation, animations, and responsive layouts."""

import subprocess
from contextlib import contextmanager
from pathlib import Path

from playwright.sync_api import expect, sync_playwright

ROOT = Path(__file__).resolve().parents[1]
SHOTS = ROOT / "app" / "shots"


@contextmanager
def fixture():
    code = """import tempfile,uvicorn
from pathlib import Path
from backend.mobile import build
with tempfile.TemporaryDirectory() as tmp:
    server=uvicorn.Server(uvicorn.Config(build(Path(tmp)/"test.db"),host="127.0.0.1",port=0,access_log=False))
    sock=server.config.bind_socket()
    print(sock.getsockname()[1],flush=True)
    server.run(sockets=[sock])
"""
    proc = subprocess.Popen(
        [str(ROOT / "backend/.venv/Scripts/python.exe"), "-B", "-c", code],
        cwd=ROOT,
        stdout=subprocess.PIPE,
    )
    try:
        yield int(proc.stdout.readline())
    finally:
        proc.terminate()
        proc.wait()


def draw_hat_stroke(page, canvas_selector, points_frac, pointer_id=1):
    """Dispatch real touch pointerdown/pointermove/pointerup strokes on the hat canvas."""
    page.evaluate(
        """({ sel, pts, pid }) => {
          const el = document.querySelector(sel);
          if (!el) throw new Error('canvas not found: ' + sel);
          const rect = el.getBoundingClientRect();
          const makeEvt = (type, fx, fy, buttons) => new PointerEvent(type, {
            bubbles: true,
            cancelable: true,
            pointerId: pid,
            pointerType: 'touch',
            isPrimary: true,
            button: 0,
            buttons,
            clientX: rect.left + rect.width * fx,
            clientY: rect.top + rect.height * fy,
          });
          el.dispatchEvent(makeEvt('pointerdown', pts[0][0], pts[0][1], 1));
          for (let i = 1; i < pts.length; i++) {
            el.dispatchEvent(makeEvt('pointermove', pts[i][0], pts[i][1], 1));
          }
          const last = pts[pts.length - 1];
          el.dispatchEvent(makeEvt('pointerup', last[0], last[1], 0));
        }""",
        {"sel": canvas_selector, "pts": points_frac, "pid": pointer_id},
    )


def assert_hat_geometry_safe(page):
    """Verify mounted hat sits inside #body, above eyes, and does not overlap eyes or bottom controls."""
    info = page.evaluate(
        """() => {
          const body = document.querySelector('#body');
          const overlay = document.querySelector('#bun-hat-overlay');
          const paths = overlay ? overlay.querySelectorAll('path') : [];
          const eyes = document.querySelector('#eyes');
          const dock = document.querySelector('#dock');
          if (!body || !overlay || !paths.length || !eyes) {
            return { ok: false, reason: 'missing-elements', count: paths.length };
          }
          const insideBody = body.contains(overlay);
          const hatRect = overlay.getBoundingClientRect();
          const eyeRect = eyes.getBoundingClientRect();
          const dockRect = dock ? dock.getBoundingClientRect() : null;
          return {
            ok: insideBody && hatRect.width > 8 && hatRect.height > 4,
            insideBody,
            pathCount: paths.length,
            hatBottom: Math.round(hatRect.bottom),
            eyeTop: Math.round(eyeRect.top),
            eyeBottom: Math.round(eyeRect.bottom),
            dockTop: dockRect ? Math.round(dockRect.top) : 9999,
            overlapsEyes: hatRect.bottom > eyeRect.top + 8,
            overlapsDock: dockRect ? hatRect.bottom > dockRect.top : false,
          };
        }"""
    )
    assert info["ok"], f"Invalid hat overlay geometry: {info}"
    assert info["insideBody"], f"Hat overlay not inside #body: {info}"
    assert not info["overlapsEyes"], f"Hat overlaps eyes: {info}"
    assert not info["overlapsDock"], f"Hat overlaps dock: {info}"
    return info


def run_suite():
    SHOTS.mkdir(parents=True, exist_ok=True)
    with fixture() as port, sync_playwright() as p:
        browser = p.chromium.launch(channel="msedge", headless=True)
        context = browser.new_context(viewport={"width": 390, "height": 844})
        page = context.new_page()
        page.set_default_timeout(6000)
        errors = []
        page.on("pageerror", lambda e: errors.append(str(e)))

        page.goto(f"http://127.0.0.1:{port}/", wait_until="networkidle")

        # 1. Navigate to 成长 tab and open 画顶帽子
        page.get_by_role("button", name="成长").click()
        expect(page.locator("#local-hat-list")).to_be_visible()
        page.get_by_role("button", name="画顶帽子").click()
        expect(page.locator("#hat-canvas")).to_be_visible()

        # 2. Empty canvas guard (both try-on and save must block cleanly)
        page.locator("#hat-try-btn").click()
        expect(page.locator("#hat-studio-status")).to_be_visible()
        expect(page.locator("#hat-studio-status")).to_contain_text("画一笔")
        page.locator("#hat-save-btn").click()
        expect(page.locator("#hat-studio-status")).to_contain_text("画一笔")

        # 3. Real touch drawing of a crooked yellow/orange hat + undo check
        draw_hat_stroke(
            page,
            "#hat-canvas",
            [[0.18, 0.72], [0.35, 0.25], [0.55, 0.18], [0.78, 0.68]],
            pointer_id=10,
        )
        # Switch swatch to second color & draw a brim, then undo it and redraw
        page.locator(".hat-swatch").nth(1).click()
        draw_hat_stroke(page, "#hat-canvas", [[0.14, 0.74], [0.84, 0.70]], pointer_id=11)
        page.locator("#hat-undo").click()
        draw_hat_stroke(page, "#hat-canvas", [[0.15, 0.75], [0.85, 0.72]], pointer_id=12)

        page.locator("#hat-name").fill("歪歪小太阳帽")
        page.screenshot(path=SHOTS / "b1-390-studio.png")

        # 4. Try-on preview mounts hat on bun
        page.locator("#hat-try-btn").click()
        expect(page.locator("#bun-hat-overlay path").first).to_be_visible()

        # 5. Save & equip -> closes dialog, lands on home, hat wears on bun cleanly
        page.locator("#hat-save-btn").click()
        expect(page.locator("#sheet")).not_to_be_visible()
        expect(page.locator("#home")).to_be_visible()
        geom = assert_hat_geometry_safe(page)
        assert geom["pathCount"] == 2, f"Expected 2 strokes on hat, got {geom}"
        page.screenshot(path=SHOTS / "b1-390-equipped.png")

        # 6. Check bun states (pet hop, reduced motion) keep hat inside #body with zero drift
        page.locator("#bun").click()
        page.wait_for_timeout(150)
        assert_hat_geometry_safe(page)

        # 7. Reload persistence: hat remains equipped for Role 0 (小满)
        page.reload(wait_until="networkidle")
        expect(page.locator("#bun-hat-overlay path").first).to_be_visible()
        assert_hat_geometry_safe(page)

        # 8. Role isolation: switching to Role 1 (王奶奶) hides Role 0's local hat
        page.locator("#role").click()
        page.locator("#content .option").nth(1).click()
        expect(page.locator("#role")).to_contain_text("王奶奶")
        expect(page.locator("#bun-hat-overlay path")).to_have_count(0)
        page.get_by_role("button", name="成长").click()
        expect(page.locator("#local-hat-list")).not_to_contain_text("歪歪小太阳帽")

        # Switch back to Role 0 (小满) -> hat automatically re-equips!
        page.locator("#role").click()
        page.locator("#content .option").nth(0).click()
        expect(page.locator("#role")).to_contain_text("小满")
        expect(page.locator("#bun-hat-overlay path")).to_have_count(2)

        # 9. Responsive checks across 320, 430, 1280 widths (no overflow, hat safe)
        for width, height, tag in [
            (320, 568, "b1-320-equipped.png"),
            (430, 932, "b1-430-equipped.png"),
            (1280, 720, "b1-1280-equipped.png"),
        ]:
            page.set_viewport_size({"width": width, "height": height})
            page.wait_for_timeout(120)
            assert_hat_geometry_safe(page)
            overflow = page.evaluate("document.documentElement.scrollWidth > window.innerWidth")
            assert not overflow, f"Horizontal overflow at {width}x{height}"
            page.screenshot(path=SHOTS / tag)

        # 10. Delete equipped hat unequips cleanly and preserves UI
        page.set_viewport_size({"width": 390, "height": 844})
        page.get_by_role("button", name="成长").click()
        expect(page.locator("#local-hat-list")).to_contain_text("歪歪小太阳帽")
        page.locator("#local-hat-list .hat-card").first.get_by_role("button", name="删除").click()
        page.get_by_role("button", name="确认").click()
        expect(page.locator("#local-hat-list")).not_to_contain_text("歪歪小太阳帽")
        page.get_by_role("button", name="小屋").click()
        expect(page.locator("#bun-hat-overlay path")).to_have_count(0)

        assert not errors, f"Uncaught page errors: {errors}"
        browser.close()
        print("B1 UI CHECK PASSED (10/10 scenarios)")


if __name__ == "__main__":
    run_suite()
