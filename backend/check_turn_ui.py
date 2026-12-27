"""Playwright E2E verification for Stages V2–V4: transcribe, review, one-say-one-answer, TTS & lip-sync."""

import json
import subprocess
import sys
from contextlib import contextmanager
from pathlib import Path

from playwright.sync_api import expect, sync_playwright

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from backend.check_v1_ui import MOCK_RECORDER_SCRIPT, dispatch_pointer

SHOTS = ROOT / "app" / "shots"

WAV_RECORDER_OVERRIDE = r"""
(() => {
  window.__mockRec.actualMimeType = 'audio/wav';
  window.__mockRec.supportedMimes = ['audio/wav'];
  window.__mockRec.permissionState = 'granted';
  localStorage.setItem('nhb_rec_notice_v4', '1');
})();
"""


@contextmanager
def fixture(script_lines):
    lines_json = json.dumps(script_lines, ensure_ascii=False)
    code = f"""import json,tempfile,uvicorn
from pathlib import Path
from backend.mobile import build
from backend.voice_service import FixtureASRAdapter, FixtureTTSAdapter, VoiceService
with tempfile.TemporaryDirectory() as tmp:
    vs = VoiceService(asr=FixtureASRAdapter(script={lines_json}), tts=FixtureTTSAdapter())
    server=uvicorn.Server(uvicorn.Config(build(Path(tmp)/"test.db", voice_service=vs),host="127.0.0.1",port=0,access_log=False))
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


def hold_gesture(page, pid, hold_ms=420):
    dispatch_pointer(page, "#ptt-btn", "pointerdown", pid)
    expect(page.locator("#rec-hud")).to_be_visible()
    page.wait_for_timeout(hold_ms)
    dispatch_pointer(page, "#ptt-btn", "pointerup", pid)


def run_suite():
    SHOTS.mkdir(parents=True, exist_ok=True)
    transcripts = [
        "今天天气真好",
        "小区的橘猫王主任晒太阳呢",
        "我刚才去公园散步了",
        "帮我给爸爸发个消息说我到家了",
        "我今天画了一顶小帽子",
        "团团，晚安",
    ]
    with fixture(transcripts) as port, sync_playwright() as p:
        browser = p.chromium.launch(channel="msedge", headless=True)
        context = browser.new_context(viewport={"width": 390, "height": 844})
        context.add_init_script(MOCK_RECORDER_SCRIPT)
        context.add_init_script(WAV_RECORDER_OVERRIDE)
        page = context.new_page()
        page.set_default_timeout(6000)

        errors = []
        transcribe_calls = []
        voice_chat_calls = []
        speak_calls = []
        page.on("pageerror", lambda e: errors.append(str(e)))

        def track_api(route):
            url = route.request.url
            if url.endswith("/api/voice/transcribe"):
                transcribe_calls.append(route.request.headers.get("x-nhb-event", ""))
            elif url.endswith("/api/voice/speak"):
                speak_calls.append(json.loads(route.request.post_data or "{}"))
            elif url.endswith("/api"):
                body = json.loads(route.request.post_data or "{}")
                if body.get("action") == "voice":
                    voice_chat_calls.append(body)
            route.continue_()

        page.route("**/api**", track_api)
        page.goto(f"http://127.0.0.1:{port}/", wait_until="networkidle")

        # Turn ON audio so TTS /api/voice/speak runs
        page.locator("#audio").click()
        expect(page.locator("#audio")).to_have_attribute("aria-pressed", "true")
        expect(page.locator("#ptt-btn")).to_contain_text("松开发送")

        # 1. V3 passing gate: 3 independent press-and-hold gestures -> 3 transcribe, 3 voice chat, <=3 speak, ZERO auto-mic reopen!
        for i in range(1, 4):
            rec_before = page.evaluate("window.__mockRec.recorders.length")
            hold_gesture(page, i)
            expect(page.locator("#bubble")).to_contain_text("团团")
            # Wait for turn to return cleanly to idle after TTS playback ends
            expect(page.locator("#home")).to_have_attribute("data-voice-state", "idle")
            assert len(transcribe_calls) == i
            assert len(voice_chat_calls) == i
            assert len(speak_calls) == i
            assert page.evaluate("window.__mockRec.recorders.length") == rec_before + 1
            if i == 1:
                page.screenshot(path=SHOTS / "v3-390-turn-reply.png")
            # Wait to verify NO automatic mic reopening!
            page.wait_for_timeout(5100 if i == 3 else 700)
            assert page.evaluate("window.__mockRec.recorders.length") == rec_before + 1, (
                "One-say-one-answer must NEVER auto-reopen microphone after turn ends"
            )
        print("PASS 1: 3 independent turns -> 3 transcribe, 3 voice chat, 3 speak, 5s quiet wait with zero auto-mic")

        # 2. V2/V3 risky spoken command intercepted -> preview modal, ZERO chat POST!
        chats_before_risky = len(voice_chat_calls)
        hold_gesture(page, 4)
        expect(page.locator("#sheet")).to_be_visible()
        expect(page.locator("#content")).to_contain_text("帮我给爸爸发个消息说我到家了")
        expect(page.locator("#content")).to_contain_text("影响范围")
        assert len(voice_chat_calls) == chats_before_risky, "Risky spoken command must NOT submit chat"
        page.screenshot(path=SHOTS / "v2-390-review.png")
        page.get_by_role("button", name="先不执行，留在小屋").click()
        expect(page.locator("#sheet")).not_to_be_visible()
        print("PASS 2: risky transcript intercepted after transcribe with zero chat POST")

        # 3. V2 explicit review mode + keyboard trigger + TTS failure never re-runs chat
        page.locator("#role").click()
        page.get_by_role("button", name="语音发送方式：普通句松开发送（高风险仍拦截）").click()
        page.locator("#close").click()
        expect(page.locator("#ptt-btn")).to_contain_text("松手核对")

        # Simulate /api/voice/speak returning 503 -> text stays readable, chat NOT re-submitted!
        page.route(
            "**/api/voice/speak",
            lambda r: r.fulfill(
                status=503,
                content_type="application/json",
                body=json.dumps({"code": "TTS_UPSTREAM_ERROR", "retryable": True}),
            ),
        )
        # Trigger via keyboard Enter on focused #ptt-btn!
        page.locator("#ptt-btn").focus()
        page.keyboard.press("Enter")
        expect(page.locator("#rec-hud")).to_be_visible()
        page.wait_for_timeout(420)
        page.keyboard.press("Enter")

        expect(page.locator("#sheet")).to_be_visible()
        expect(page.locator("#input")).to_have_value("我今天画了一顶小帽子")
        chats_before_edit = len(voice_chat_calls)
        page.locator("#input").fill("我今天画了一顶黄色小帽子")
        page.get_by_role("button", name="确认发送").click()
        expect(page.locator("#sheet")).not_to_be_visible()
        expect(page.locator("#home")).to_have_attribute("data-voice-state", "idle")
        assert len(voice_chat_calls) == chats_before_edit + 1
        assert voice_chat_calls[-1]["text"] == "我今天画了一顶黄色小帽子"
        page.unroute("**/api/voice/speak")
        print("PASS 3: always-review edit, keyboard activation, and TTS failure without chat retry verified")

        # 4. Goodnight farewell -> replies once, enters resting, never reopens mic
        page.locator("#role").click()
        page.get_by_role("button", name="语音发送方式：松手先核对文字").click()
        page.locator("#close").click()
        rec_before_gn = page.evaluate("window.__mockRec.recorders.length")
        hold_gesture(page, 6)
        expect(page.locator("#bubble")).to_contain_text("晚安")
        expect(page.locator("#home")).to_have_attribute("data-resting", "true")
        expect(page.locator("#home")).to_have_attribute("data-voice-state", "idle")
        page.wait_for_timeout(800)
        assert page.evaluate("window.__mockRec.recorders.length") == rec_before_gn + 1
        print("PASS 4: goodnight farewell enters resting cleanly with zero mic reopen")

        assert not errors, f"Page errors detected: {errors}"
        print("ALL V2-V4 TURN VOICE UI TESTS PASSED")
        browser.close()


if __name__ == "__main__":
    run_suite()
