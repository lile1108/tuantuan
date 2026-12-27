"""Offline mobile regression for passive playback and deliberate microphone use.

From project root: python -X utf8 -B -m app.check_passive_playback
Playwright uses only a temporary demo, synthetic speech and a mock recorder.
"""

from playwright.sync_api import expect, sync_playwright

from backend.check_turn_ui import WAV_RECORDER_OVERRIDE, fixture
from backend.check_v1_ui import MOCK_RECORDER_SCRIPT, dispatch_pointer
from backend.voice_service import make_silent_wav

ORB = """el => {
  const style = getComputedStyle(el);
  const {x,y,width,height} = el.getBoundingClientRect();
  return [style.backgroundColor, style.backgroundImage, style.color, style.boxShadow,
    el.className, el.getAttribute('aria-label'), el.getAttribute('aria-pressed'),
    el.disabled, document.getElementById('ptt-caption').textContent, x,y,width,height];
}"""


def check(browser, port, mode):
    context = browser.new_context(
        viewport={"width": 390, "height": 844}, has_touch=True
    )
    context.add_init_script(
        MOCK_RECORDER_SCRIPT
        + WAV_RECORDER_OVERRIDE
        + f"localStorage.setItem('nhb_rec_input_mode_v1', '{mode}');"
        + "localStorage.setItem('nhb_read_aloud_v1','1');"
        + "localStorage.setItem('nhb_rec_notice_v4','1');"
    )
    if mode == "continuous":
        context.add_init_script("""
        localStorage.setItem('nhb_legacy_voice_v1','1');
        localStorage.setItem('nhb_voice_notice_v2','1');
        window.starts=0;
        window.SpeechRecognition = class {
          start(){window.rec=this;window.starts++;this.onstart()}
          abort(){}
          stop(){}
        };
        """)
    page = context.new_page()
    errors = []
    page.on("pageerror", lambda err: errors.append(str(err)))
    audio = make_silent_wav(3400)
    for route in ("speak", "clip"):
        page.route(
            "**/api/voice/" + route,
            lambda r: r.fulfill(body=audio, content_type="audio/wav"),
        )
    page.goto(f"http://127.0.0.1:{port}/", wait_until="networkidle")
    mic = page.locator("#ptt-btn")
    home = page.locator("#home")
    idle = mic.evaluate(ORB)
    if mode == "continuous":
        page.tap("#convo")
        page.evaluate("""()=>{const result=[{transcript:'你好呀'}];result.isFinal=true;
                 rec.onresult({resultIndex:0,results:[result]})}""")
    elif mode == "hold":
        page.tap("#bun")
    else:
        page.tap("#type")
        page.fill("#input", "你好呀")
        page.click("#send")
    expect(home).to_have_attribute("data-voice-state", "speaking")
    page.wait_for_timeout(300)
    for selector in ("#voice-status", "#turn-actions", "#rec-hud", "#rec-cancel"):
        expect(page.locator(selector)).to_be_hidden()
    assert page.evaluate("window.__mockRec.getUserMediaCalls") == 0
    if mode == "continuous":
        expect(page.locator("#convo-ctrl")).to_have_text("暂停")
        page.tap("#convo-ctrl")
        expect(home).to_have_attribute("data-voice-state", "paused")
        assert page.evaluate("starts") == 1
    else:
        playing = mic.evaluate(ORB)
        assert playing == idle, (idle, playing)
        if mode == "hold":
            dispatch_pointer(page, "#ptt-btn", "pointerdown")
        else:
            mic.tap()
        expect(page.locator("#rec-hud")).to_be_visible()
        expect(mic).to_have_attribute("aria-pressed", "true")
        assert page.evaluate("window.__mockRec.getUserMediaCalls") == 1
        if mode == "hold":
            dispatch_pointer(page, "#ptt-btn", "pointermove", dy=-125)
            expect(mic).to_have_attribute("aria-label", "松手取消本次录音")
            dispatch_pointer(page, "#ptt-btn", "pointerup", dy=-125)
        else:
            page.tap("#rec-cancel")
        expect(page.locator("#rec-hud")).to_be_hidden()
        expect(mic).to_have_attribute("aria-pressed", "false")
    assert not errors, errors
    context.close()
    print("PASS", mode)


if __name__ == "__main__":
    with fixture(["测试"]) as port, sync_playwright() as pw:
        browser = pw.chromium.launch(channel="msedge")
        try:
            for mode in ("hold", "tap", "continuous"):
                check(browser, port, mode)
        finally:
            browser.close()
