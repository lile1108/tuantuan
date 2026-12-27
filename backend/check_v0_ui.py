"""Playwright verification for Stage V0: A1.1 bug fixes, preparing/timeout states, persistent errors, and diagnostics."""

import json
import subprocess
import sys
from contextlib import contextmanager
from pathlib import Path

from playwright.sync_api import expect, sync_playwright

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

SHOTS = ROOT / "app" / "shots"

ASYNC_MOCK_SPEECH_SCRIPT = r"""
(() => {
  const mock = {
    recognitions: [],
    utterances: [],
    autoStartOnCall: true,
    nextStartError: null,
    activeRec: null,
    cancelledSpeech: 0,
  };
  window.__mockVoice = mock;

  class MockSpeechRecognition {
    constructor() {
      this.lang = '';
      this.continuous = true;
      this.interimResults = true;
      this.maxAlternatives = 1;
      this.started = false;
      this.stopped = false;
      this.aborted = false;
      this.active = false;
      this.onstart = null;
      this.onaudiostart = null;
      this.onresult = null;
      this.onerror = null;
      this.onend = null;
      mock.recognitions.push(this);
    }
    start() {
      if (mock.nextStartError) {
        const err = new Error(mock.nextStartError.message || 'blocked');
        err.name = mock.nextStartError.name || 'NotAllowedError';
        mock.nextStartError = null;
        throw err;
      }
      this.started = true;
      mock.activeRec = this;
      if (mock.autoStartOnCall) {
        this.active = true;
        if (typeof this.onstart === 'function') this.onstart();
      }
    }
    stop() {
      this.stopped = true;
      this.active = false;
      if (mock.activeRec === this) mock.activeRec = null;
    }
    abort() {
      this.aborted = true;
      this.active = false;
      if (mock.activeRec === this) mock.activeRec = null;
    }
  }

  class MockUtterance {
    constructor(text) {
      this.text = text;
      this.lang = '';
      this.voice = null;
      this.volume = 1;
      this.rate = 1;
      this.onstart = null;
      this.onend = null;
      this.onerror = null;
    }
  }

  const mockSynth = {
    getVoices() {
      return [{ name: 'Mock ZH', lang: 'zh-CN' }];
    },
    speak(u) {
      mock.utterances.push(u);
      queueMicrotask(() => {
        if (typeof u.onstart === 'function') u.onstart();
      });
    },
    cancel() {
      mock.cancelledSpeech += 1;
    },
    resume() {},
  };

  window.SpeechRecognition = MockSpeechRecognition;
  window.webkitSpeechRecognition = MockSpeechRecognition;
  window.SpeechSynthesisUtterance = MockUtterance;
  Object.defineProperty(window, 'speechSynthesis', {
    configurable: true,
    value: mockSynth,
  });

  window.__fireRecStart = (index = -1) => {
    const rec = index < 0 ? mock.recognitions[mock.recognitions.length + index] : mock.recognitions[index];
    if (!rec) return;
    rec.active = true;
    rec.onstart?.();
  };

  window.__emitFinal = (text) => {
    const rec = mock.recognitions[mock.recognitions.length - 1];
    rec.onresult?.({ resultIndex: 0, results: [{ isFinal: true, 0: { transcript: text } }] });
    rec.active = false;
    if (mock.activeRec === rec) mock.activeRec = null;
    rec.onend?.();
  };

  window.__emitEndOnly = () => {
    const rec = mock.recognitions[mock.recognitions.length - 1];
    rec.active = false;
    if (mock.activeRec === rec) mock.activeRec = null;
    rec.onend?.();
  };

  window.__emitRecError = (code) => {
    const rec = mock.recognitions[mock.recognitions.length - 1];
    rec.active = false;
    if (mock.activeRec === rec) mock.activeRec = null;
    rec.onerror?.({ error: code });
    rec.onend?.();
  };

  window.__finishSpeak = (index = -1) => {
    const u = index < 0 ? mock.utterances[mock.utterances.length + index] : mock.utterances[index];
    u?.onend?.();
  };
})();
"""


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


def run_suite(capture_shots=True):
    SHOTS.mkdir(parents=True, exist_ok=True)
    with fixture() as port, sync_playwright() as p:
        browser = p.chromium.launch(channel="msedge", headless=True)
        context = browser.new_context(viewport={"width": 390, "height": 844})
        context.add_init_script("localStorage.setItem('nhb_legacy_voice_v1', '1');")
        context.add_init_script(ASYNC_MOCK_SPEECH_SCRIPT)
        page = context.new_page()
        page.set_default_timeout(5000)

        errors = []
        api_calls = []
        page.on("pageerror", lambda e: errors.append(str(e)))

        def track_api(route):
            body = json.loads(route.request.post_data or "{}")
            api_calls.append(body)
            route.continue_()

        page.route("**/api", track_api)
        page.goto(f"http://127.0.0.1:{port}/", wait_until="networkidle")

        def voice_calls():
            return [c for c in api_calls if c.get("action") == "voice"]

        def rec_count():
            return page.evaluate("window.__mockVoice.recognitions.length")

        def utt_count():
            return page.evaluate("window.__mockVoice.utterances.length")

        # 1. A1.1 Defect #1: Spoken commands must be blocked with zero voice POST; ordinary narrative still chats
        page.get_by_role("button", name="开始对话").click()
        expect(page.locator("#sheet")).to_be_visible()
        expect(page.locator("#content")).to_contain_text("语音识别")
        page.get_by_role("button", name="确认并开始对话").click()
        expect(page.locator("#home")).to_have_attribute("data-voice-state", "listening")

        blocked_utterances = [
            "帮我给爸爸发个消息说我到家了",
            "明早八点提醒爸爸吃早饭",
            "明早八点，提醒一下爸爸吃早饭",
            "发条微信给奶奶说我一会儿过去",
            "别给爸爸发消息",
            "不用提醒爸爸吃早饭了",
            "帮我把之前关于橘猫的记忆删掉",
        ]
        for idx, text in enumerate(blocked_utterances):
            before = len(voice_calls())
            page.evaluate("t => window.__emitFinal(t)", text)
            expect(page.locator("#sheet")).to_be_visible()
            expect(page.locator("#content")).to_contain_text(text)
            expect(page.locator("#content")).to_contain_text("影响范围")
            expect(page.locator("#home")).to_have_attribute("data-voice-state", "paused")
            assert len(voice_calls()) == before, f"Blocked utterance must NOT POST voice: {text}"
            if capture_shots and idx == 0:
                page.screenshot(path=SHOTS / "v0-390-confirm-preview.png")
            page.get_by_role("button", name="先不执行，留在小屋").click()
            expect(page.locator("#sheet")).not_to_be_visible()
            assert len(voice_calls()) == before, f"Cancel must leave zero POST voice: {text}"
            page.get_by_role("button", name="继续对话").click()
            expect(page.locator("#home")).to_have_attribute("data-voice-state", "listening")

        # Ordinary narratives mentioning family & messages/reminders must still chat normally
        for narrative in ["爸爸给我发了个消息", "奶奶昨天提醒我带伞了"]:
            before = len(voice_calls())
            page.evaluate("t => window.__emitFinal(t)", narrative)
            expect(page.locator("#home")).to_have_attribute("data-voice-state", "speaking")
            assert len(voice_calls()) == before + 1, f"Narrative should chat normally: {narrative}"
            assert voice_calls()[-1]["text"] == narrative
            page.evaluate("window.__finishSpeak()")
            expect(page.locator("#home")).to_have_attribute("data-voice-state", "listening")
        print("PASS 1: spoken commands intercepted before POST; ordinary narratives chat normally")

        # 2. A1.1 Defect #2: Mute during farewell enters resting cleanly on BOTH normal & failed-request paths
        # 2a. Normal farewell muted during speaking
        recs_before = rec_count()
        page.evaluate("window.__emitFinal('晚安')")
        expect(page.locator("#home")).to_have_attribute("data-voice-state", "speaking")
        farewell_utt_idx = utt_count() - 1
        page.locator("#audio").click()
        expect(page.locator("#audio")).to_have_attribute("aria-pressed", "false")
        expect(page.locator("#home")).to_have_attribute("data-session", "off")
        expect(page.locator("#home")).to_have_attribute("data-voice-state", "idle")
        expect(page.locator("#home")).to_have_attribute("data-resting", "true")
        # Late onend from muted farewell utterance must NOT reopen mic
        page.evaluate("idx => window.__finishSpeak(idx)", farewell_utt_idx)
        page.wait_for_timeout(450)
        assert rec_count() == recs_before, "Stale muted farewell onend must NOT reopen mic"

        # 2b. Failed request local fallback farewell muted during speaking
        page.locator("#audio").click()  # turn sound back on
        expect(page.locator("#audio")).to_have_attribute("aria-pressed", "true")
        page.evaluate(
            """() => {
              const orig = window.fetch.bind(window);
              window.__origFetchV0 = orig;
              window.fetch = (url, opts) => {
                if (typeof url === 'string' && url.endsWith('/api') && opts?.body) {
                  const body = JSON.parse(opts.body);
                  if (body.action === 'voice' && body.text === '晚安') {
                    return Promise.reject(new Error('network down'));
                  }
                }
                return orig(url, opts);
              };
            }"""
        )
        page.get_by_role("button", name="开始对话").click()
        expect(page.locator("#home")).to_have_attribute("data-voice-state", "listening")
        recs_before_fail_gn = rec_count()
        page.evaluate("window.__emitFinal('晚安')")
        expect(page.locator("#bubble")).to_contain_text("晚安，好好休息")
        expect(page.locator("#home")).to_have_attribute("data-voice-state", "speaking")
        fallback_utt_idx = utt_count() - 1
        page.locator("#audio").click()
        expect(page.locator("#home")).to_have_attribute("data-session", "off")
        expect(page.locator("#home")).to_have_attribute("data-voice-state", "idle")
        expect(page.locator("#home")).to_have_attribute("data-resting", "true")
        page.evaluate("idx => window.__finishSpeak(idx)", fallback_utt_idx)
        page.wait_for_timeout(450)
        assert rec_count() == recs_before_fail_gn, "Stale fallback farewell onend must NOT reopen mic"
        page.evaluate("window.fetch = window.__origFetchV0;")

        # 2c. Normal chat muted during speaking still pauses without resting and keeps text
        page.locator("#audio").click()  # turn sound back on
        page.get_by_role("button", name="开始对话").click()
        expect(page.locator("#home")).to_have_attribute("data-voice-state", "listening")
        page.evaluate("window.__emitFinal('今天阳光真暖和')")
        expect(page.locator("#home")).to_have_attribute("data-voice-state", "speaking")
        page.locator("#audio").click()
        expect(page.locator("#home")).to_have_attribute("data-voice-state", "paused")
        expect(page.locator("#home")).to_have_attribute("data-resting", "false")
        expect(page.locator("#bubble")).not_to_be_empty()
        page.get_by_role("button", name="结束对话").click()
        print("PASS 2: farewell mute enters resting on normal & failure paths; normal chat mute preserved")

        # 3. Preparing state vs listening, cancel during preparing, startup timeout, early silent end, persistent error
        page.evaluate("window.__mockVoice.autoStartOnCall = false;")

        # 3a. Preparing stays in preparing until real onstart arrives, and can be cancelled
        page.get_by_role("button", name="开始对话").click()
        expect(page.locator("#home")).to_have_attribute("data-voice-state", "preparing")
        expect(page.locator("#voice-status")).to_contain_text("准备")
        if capture_shots:
            page.screenshot(path=SHOTS / "v0-390-preparing.png")
        preparing_idx = rec_count() - 1
        page.get_by_role("button", name="结束对话").click()
        expect(page.locator("#home")).to_have_attribute("data-voice-state", "idle")
        # Late onstart from cancelled preparing recognition must be ignored
        page.evaluate("idx => window.__fireRecStart(idx)", preparing_idx)
        page.wait_for_timeout(150)
        expect(page.locator("#home")).to_have_attribute("data-voice-state", "idle")

        # 3b. Delayed onstart promotes preparing -> listening
        page.get_by_role("button", name="开始对话").click()
        expect(page.locator("#home")).to_have_attribute("data-voice-state", "preparing")
        page.evaluate("window.__fireRecStart()")
        expect(page.locator("#home")).to_have_attribute("data-voice-state", "listening")
        page.get_by_role("button", name="结束对话").click()

        # 3c. Early silent end before onstart (iOS PWA silent exit) -> persistent error
        page.get_by_role("button", name="开始对话").click()
        expect(page.locator("#home")).to_have_attribute("data-voice-state", "preparing")
        page.evaluate("window.__emitEndOnly()")
        expect(page.locator("#home")).to_have_attribute("data-voice-state", "error")
        expect(page.locator("#voice-error-actions")).to_be_visible()
        expect(page.locator("#voice-error-actions")).to_contain_text("打字")
        expect(page.locator("#voice-error-actions")).to_contain_text("诊断")

        # 3d. Startup timeout -> persistent error with retry & typing fallback (use short timeout override for fast test)
        page.evaluate("window.__nhbStartTimeoutMs = 150;")
        page.get_by_role("button", name="重试语音").click()
        expect(page.locator("#home")).to_have_attribute("data-voice-state", "preparing")
        page.wait_for_timeout(300)
        expect(page.locator("#home")).to_have_attribute("data-voice-state", "error")
        expect(page.locator("#voice-status")).to_contain_text("超时")
        expect(page.locator("#voice-error-actions")).to_be_visible()
        if capture_shots:
            page.screenshot(path=SHOTS / "v0-390-error-actions.png")
            page.set_viewport_size({"width": 320, "height": 568})
            page.wait_for_timeout(120)
            page.screenshot(path=SHOTS / "v0-320-error-actions.png")
            page.set_viewport_size({"width": 390, "height": 844})
            page.wait_for_timeout(100)
        page.evaluate("delete window.__nhbStartTimeoutMs;")

        # 3e. Permission denied -> persistent error with re-auth guidance and stays visible until user acts
        page.evaluate("window.__mockVoice.autoStartOnCall = true;")
        page.get_by_role("button", name="重试语音").click()
        expect(page.locator("#home")).to_have_attribute("data-voice-state", "listening")
        page.evaluate("window.__emitRecError('not-allowed')")
        expect(page.locator("#home")).to_have_attribute("data-voice-state", "error")
        expect(page.locator("#voice-status")).to_contain_text("麦克风权限")
        expect(page.locator("#voice-error-actions")).to_contain_text("授权")
        page.wait_for_timeout(500)
        expect(page.locator("#home")).to_have_attribute("data-voice-state", "error")
        print("PASS 3: preparing/listening split, cancel, timeout, early-end, and persistent errors verified")

        # 4. Collapsible diagnostic panel: fields, privacy (zero transcript/audio), and one-click clear
        page.locator("#voice-error-actions").get_by_role("button", name="查看诊断").click()
        expect(page.locator("#sheet")).to_be_visible()
        diag = page.locator("#voice-diag")
        expect(diag).to_be_visible()
        diag_text = diag.text_content()
        for expected_field in [
            "构建版本",
            "运行模式",
            "安全上下文",
            "语音能力",
            "录音格式",
            "最近失败阶段",
            "脱敏错误码",
            "not-allowed",
        ]:
            assert expected_field in diag_text, f"Diagnostic panel missing '{expected_field}': {diag_text}"
        # Strict privacy: transcripts must NEVER appear in diagnostics or web storage
        for sensitive in ["帮我给爸爸发个消息说我到家了", "爸爸给我发了个消息", "今天阳光真暖和"]:
            assert sensitive not in diag_text, f"Transcript leaked into diagnostics: {sensitive}"
        storage_dump = page.evaluate("JSON.stringify([localStorage, sessionStorage])")
        assert "not-allowed" not in storage_dump, "Diagnostics must be memory-only, not stored in Web Storage"
        assert "帮我给爸爸发个消息" not in storage_dump
        if capture_shots:
            page.screenshot(path=SHOTS / "v0-390-diagnostics.png")

        # One-click clear resets in-memory failure stage, error code, and event log
        page.locator("#diag-clear").click()
        cleared_text = page.locator("#voice-diag").text_content()
        assert "not-allowed" not in cleared_text, f"Clear did not wipe error code: {cleared_text}"
        assert "暂无记录" in cleared_text or "无" in cleared_text
        page.locator("#close").click()
        print("PASS 4: collapsible diagnostic panel, privacy invariants, and one-click clear verified")

        # 5. Unsupported browser shows persistent error + typing fallback + records capability error
        u_ctx = browser.new_context(viewport={"width": 390, "height": 844})
        u_ctx.add_init_script(
            "localStorage.setItem('nhb_legacy_voice_v1', '1');"
            "delete window.SpeechRecognition; delete window.webkitSpeechRecognition;"
        )
        upage = u_ctx.new_page()
        upage.on("pageerror", lambda e: errors.append(str(e)))
        upage.goto(f"http://127.0.0.1:{port}/", wait_until="networkidle")
        upage.get_by_role("button", name="开始对话").click()
        expect(upage.locator("#sheet")).to_be_visible()
        upage.locator("#close").click()
        expect(upage.locator("#home")).to_have_attribute("data-voice-state", "error")
        expect(upage.locator("#voice-error-actions")).to_be_visible()
        u_ctx.close()
        print("PASS 5: unsupported browser keeps persistent error and typing path after closing sheet")

        assert not errors, f"Page errors detected: {errors}"
        print("ALL V0 VERIFICATION TESTS PASSED")
        browser.close()


if __name__ == "__main__":
    run_suite()
