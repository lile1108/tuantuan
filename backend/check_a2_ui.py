"""Playwright verification and fictional-data screenshots for Stage A2 lifelike bun & responsive UI."""

import subprocess
import sys
from contextlib import contextmanager
from pathlib import Path

from playwright.sync_api import expect, sync_playwright

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from backend.check_voice_ui import MOCK_SPEECH_SCRIPT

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


def assert_touch_targets(page, selectors, width, height):
    for sel in selectors:
        loc = page.locator(sel)
        count = loc.count()
        for i in range(count):
            el = loc.nth(i)
            if not el.is_visible():
                continue
            box = el.bounding_box()
            assert box is not None, f"{sel}[{i}] missing bounding box at {width}x{height}"
            assert box["width"] >= 43.5, f"{sel}[{i}] width {box['width']:.1f} < 44 at {width}x{height}"
            assert box["height"] >= 43.5, f"{sel}[{i}] height {box['height']:.1f} < 44 at {width}x{height}"
            assert box["x"] >= -1 and box["x"] + box["width"] <= width + 1, (
                f"{sel}[{i}] overflows horizontally at {width}x{height}: {box}"
            )
            assert box["y"] >= -1 and box["y"] + box["height"] <= height + 1, (
                f"{sel}[{i}] overflows vertically at {width}x{height}: {box}"
            )


def assert_no_overlap(page, width, height):
    overflow = page.evaluate("document.documentElement.scrollWidth > window.innerWidth + 1")
    assert not overflow, f"Horizontal overflow detected at {width}x{height}"
    bubble_box = page.locator("#bubble").bounding_box()
    bun_box = page.locator("#bun").bounding_box()
    tools_box = page.locator("#tools").bounding_box()
    nav_box = page.locator("nav").bounding_box()
    assert bubble_box and bun_box and tools_box and nav_box
    assert bubble_box["y"] + bubble_box["height"] <= bun_box["y"] + 8, (
        f"Bubble overlaps bun at {width}x{height}: {bubble_box} vs {bun_box}"
    )
    assert bun_box["y"] + bun_box["height"] <= tools_box["y"] + 6, (
        f"Bun overlaps tools at {width}x{height}: {bun_box} vs {tools_box}"
    )
    assert tools_box["y"] + tools_box["height"] <= nav_box["y"] + 2, (
        f"Tools overlap nav at {width}x{height}: {tools_box} vs {nav_box}"
    )


def run_suite():
    SHOTS.mkdir(parents=True, exist_ok=True)
    with fixture() as port, sync_playwright() as p:
        browser = p.chromium.launch(channel="msedge", headless=True)
        context = browser.new_context(viewport={"width": 390, "height": 844})
        context.add_init_script("localStorage.setItem('nhb_legacy_voice_v1', '1');")
        context.add_init_script(MOCK_SPEECH_SCRIPT)
        page = context.new_page()
        page.set_default_timeout(5000)

        errors = []
        page.on("pageerror", lambda e: errors.append(str(e)))
        page.goto(f"http://127.0.0.1:{port}/", wait_until="networkidle")

        # 1. Responsive layout & touch targets across 320, 390, 430, 1280 widths
        idle_selectors = [
            "#role",
            "#audio",
            "#quick button",
            "#type",
            "#convo",
            "#mic",
            "#history",
            "nav button",
        ]
        for width, height in [(320, 568), (390, 844), (430, 932), (1280, 800)]:
            page.set_viewport_size({"width": width, "height": height})
            page.wait_for_timeout(120)
            assert_no_overlap(page, width, height)
            assert_touch_targets(page, idle_selectors, width, height)
            if width == 320:
                page.screenshot(path=SHOTS / "a2-320-idle.png")
        print("PASS 1: responsive layout & >=44x44 touch targets at 320/390/430/1280")

        # 2. State-driven character expressions & animations synced to A1 states
        page.set_viewport_size({"width": 390, "height": 844})
        # Idle check
        expect(page.locator("#home")).to_have_attribute("data-voice-state", "idle")
        assert page.evaluate("getComputedStyle(document.querySelector('#eyes-open')).opacity") == "1"
        assert page.evaluate("getComputedStyle(document.querySelector('#mouth')).opacity") == "1"
        assert "breathe" in page.evaluate("getComputedStyle(document.querySelector('#body')).animationName")

        # Enter continuous listening
        page.get_by_role("button", name="开始对话").click()
        page.get_by_role("button", name="确认并开始对话").click()
        expect(page.locator("#home")).to_have_attribute("data-voice-state", "listening")
        assert page.evaluate("getComputedStyle(document.querySelector('#mouth-listen')).opacity") == "1"
        assert page.evaluate("getComputedStyle(document.querySelector('#listen-waves')).opacity") == "1"
        assert "sproutListen" in page.evaluate("getComputedStyle(document.querySelector('#sprout')).animationName")
        assert_touch_targets(page, ["#type", "#convo-ctrl", "#convo-end", "#history"], 390, 844)
        # Also verify active continuous bar fits cleanly at 320px!
        page.set_viewport_size({"width": 320, "height": 568})
        page.wait_for_timeout(100)
        assert_no_overlap(page, 320, 568)
        assert_touch_targets(page, ["#type", "#convo-ctrl", "#convo-end", "#history"], 320, 568)
        page.set_viewport_size({"width": 390, "height": 844})
        page.wait_for_timeout(100)
        page.screenshot(path=SHOTS / "a2-390-listening.png")

        # Hold fetch briefly to verify & capture thinking state (head tilt + thought dots)
        page.evaluate(
            """() => {
              const orig = window.fetch.bind(window);
              window.__origFetchA2 = orig;
              window.__holdThinking = [];
              window.fetch = (url, opts) => {
                if (typeof url === 'string' && url.endsWith('/api') && opts?.body) {
                  const p = JSON.parse(opts.body);
                  if (p.action === 'voice' && p.text === '今天公园里有很多蝴蝶') {
                    return new Promise((resolve) => {
                      window.__holdThinking.push(() => resolve(orig(url, opts)));
                    });
                  }
                }
                return orig(url, opts);
              };
            }"""
        )
        page.evaluate("window.__emitFinal('今天公园里有很多蝴蝶')")
        expect(page.locator("#home")).to_have_attribute("data-voice-state", "thinking")
        assert page.evaluate("getComputedStyle(document.querySelector('#bun')).opacity") == "1"
        assert page.evaluate("getComputedStyle(document.querySelector('#mouth-think')).opacity") == "1"
        assert page.evaluate("getComputedStyle(document.querySelector('#think-dots')).opacity") == "1"
        assert "thinkTilt" in page.evaluate("getComputedStyle(document.querySelector('#body')).animationName")
        page.wait_for_timeout(180)
        page.screenshot(path=SHOTS / "a2-390-thinking.png")

        # Release -> speaking state (rhythmic timed mouth animation)
        page.evaluate("window.__holdThinking.forEach(fn => fn()); window.fetch = window.__origFetchA2;")
        expect(page.locator("#home")).to_have_attribute("data-voice-state", "speaking")
        assert page.evaluate("getComputedStyle(document.querySelector('#bun')).opacity") == "1"
        assert page.evaluate("getComputedStyle(document.querySelector('#mouth-talk')).opacity") == "1"
        assert page.evaluate("getComputedStyle(document.querySelector('#eyes-open')).opacity") == "1"
        assert page.evaluate("getComputedStyle(document.querySelector('#eyes-happy')).opacity") == "0"
        assert "mouthTalk" in page.evaluate("getComputedStyle(document.querySelector('#mouth-talk')).animationName")
        page.wait_for_timeout(240)
        page.screenshot(path=SHOTS / "a2-390-speaking.png")
        page.evaluate("window.__finishSpeak()")
        expect(page.locator("#home")).to_have_attribute("data-voice-state", "listening")

        # Goodnight -> quiet resting state
        page.evaluate("window.__emitFinal('晚安')")
        expect(page.locator("#home")).to_have_attribute("data-voice-state", "speaking")
        page.evaluate("window.__finishSpeak()")
        expect(page.locator("#home")).to_have_attribute("data-voice-state", "idle")
        expect(page.locator("#home")).to_have_attribute("data-resting", "true")
        assert page.evaluate("getComputedStyle(document.querySelector('#eyes-rest')).opacity") == "1"
        assert page.evaluate("getComputedStyle(document.querySelector('#eyes-happy')).opacity") == "0"
        assert page.evaluate("getComputedStyle(document.querySelector('#mouth-rest')).opacity") == "1"
        assert page.evaluate("getComputedStyle(document.querySelector('#mouth-happy')).opacity") == "0"
        assert page.evaluate("getComputedStyle(document.querySelector('#sleep-z')).opacity") == "1"
        page.wait_for_timeout(320)
        page.screenshot(path=SHOTS / "a2-390-resting.png")
        print("PASS 2: idle/listening/thinking/speaking/resting expressions and animations verified")

        # 3. Touch wake from rest + varied pet reactions at 430px width
        page.set_viewport_size({"width": 430, "height": 932})
        page.locator("#bun").click()
        expect(page.locator("#home")).to_have_attribute("data-resting", "false")
        expect(page.locator("#bun")).to_have_attribute("data-pet", "wake")
        expect(page.locator("#bubble")).to_contain_text("醒啦")
        page.wait_for_timeout(800)

        seen_styles = []
        seen_lines = []
        for idx in range(3):
            page.locator("#bun").click()
            style = page.locator("#bun").get_attribute("data-pet")
            seen_styles.append(style)
            seen_lines.append(page.locator("#bubble").text_content())
            if idx == 0:
                page.screenshot(path=SHOTS / "a2-430-pet.png")
            page.wait_for_timeout(780)
        assert seen_styles == ["hop", "squish", "jingle"], f"Unexpected pet styles: {seen_styles}"
        assert len(set(seen_lines)) == 3, f"Pet responses should vary: {seen_lines}"
        print("PASS 3: touch wake & varied playful pet reactions verified")

        # 4. Long reply readability & expand-full-text button at 320px width
        page.set_viewport_size({"width": 320, "height": 568})
        long_reply = (
            "团团今天听你讲了好多有趣的事："
            + "窗外的云慢慢飘过，屋里暖暖的，小芽也跟着轻轻晃了晃。" * 10
        )
        page.evaluate(
            """text => {
              const b = document.getElementById('bubble');
              b.textContent = text;
              window.dispatchEvent(new Event('resize'));
            }""",
            long_reply,
        )
        expect(page.locator("#expand-bubble")).to_be_visible()
        assert_touch_targets(page, ["#expand-bubble"], 320, 568)
        page.locator("#expand-bubble").click()
        expect(page.locator("#sheet")).to_be_visible()
        expect(page.locator("#content")).to_contain_text("小芽也跟着轻轻晃了晃")
        page.locator("#close").click()
        print("PASS 4: long reply scroll & expand-full-text reader verified at 320px")

        # 5. Virtual keyboard open viewport -> send & close remain visible
        for width, height in [(390, 380), (320, 340)]:
            page.set_viewport_size({"width": width, "height": height})
            page.locator("#type").click()
            expect(page.locator("#sheet")).to_be_visible()
            page.locator("#input").fill("键盘测试")
            assert_touch_targets(page, ["#close", "#send"], width, height)
            input_box = page.locator("#input").bounding_box()
            assert input_box and input_box["y"] >= 0 and input_box["y"] + input_box["height"] <= height + 1
            if width == 390:
                page.screenshot(path=SHOTS / "a2-390-keyboard.png")
            page.locator("#close").click()
        print("PASS 5: virtual keyboard viewports keep close, input, and send visible")

        # 6. Reduced motion option (in-app toggle + OS media query) & Escape keyboard control
        page.set_viewport_size({"width": 390, "height": 844})
        page.locator("#role").click()
        page.get_by_role("button", name="减少动态效果：已关闭").click()
        expect(page.locator("html")).to_have_class("reduced-motion")
        assert page.evaluate("getComputedStyle(document.querySelector('#body')).animationName") == "none"
        page.locator("#close").click()

        # Verify Escape ends continuous session cleanly
        page.get_by_role("button", name="开始对话").click()
        expect(page.locator("#home")).to_have_attribute("data-session", "continuous")
        page.keyboard.press("Escape")
        expect(page.locator("#home")).to_have_attribute("data-session", "off")

        # Verify OS prefers-reduced-motion also disables animations
        rm_ctx = browser.new_context(viewport={"width": 390, "height": 844}, reduced_motion="reduce")
        rm_page = rm_ctx.new_page()
        rm_page.goto(f"http://127.0.0.1:{port}/", wait_until="networkidle")
        assert rm_page.evaluate("getComputedStyle(document.querySelector('#body')).animationName") == "none"
        rm_ctx.close()
        print("PASS 6: reduced motion toggle, OS media preference, and Escape control verified")

        assert not errors, f"Page errors: {errors}"
        print("ALL A2 LIFELIKE & RESPONSIVE UI TESTS PASSED")
        browser.close()


if __name__ == "__main__":
    run_suite()
