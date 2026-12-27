"""End-to-end Playwright browser verification for Stage A1 continuous voice conversation."""

import json
import subprocess
from contextlib import contextmanager
from pathlib import Path

from playwright.sync_api import expect, sync_playwright

ROOT = Path(__file__).resolve().parents[1]

MOCK_SPEECH_SCRIPT = r"""
(() => {
  const mock = {
    recognitions: [],
    utterances: [],
    speakWhileListeningViolations: 0,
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
      this.active = true;
      mock.activeRec = this;
      if (typeof this.onstart === 'function') this.onstart();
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
      if (mock.activeRec && mock.activeRec.active) {
        mock.speakWhileListeningViolations += 1;
      }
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

  // Allow test to simulate document visibility changes cleanly
  let fakeHidden = false;
  Object.defineProperty(document, 'hidden', {
    configurable: true,
    get() {
      return fakeHidden;
    },
  });
  Object.defineProperty(document, 'visibilityState', {
    configurable: true,
    get() {
      return fakeHidden ? 'hidden' : 'visible';
    },
  });
  window.__setHidden = (val) => {
    fakeHidden = Boolean(val);
    document.dispatchEvent(new Event('visibilitychange'));
  };

  window.__emitFinal = (text, duplicate = false) => {
    const rec = mock.recognitions[mock.recognitions.length - 1];
    const items = [{ isFinal: true, 0: { transcript: text } }];
    rec.onresult?.({ resultIndex: 0, results: items });
    if (duplicate) {
      rec.onresult?.({ resultIndex: 0, results: items });
    }
    rec.active = false;
    if (mock.activeRec === rec) mock.activeRec = null;
    rec.onend?.();
  };

  window.__emitInterim = (text) => {
    const rec = mock.recognitions[mock.recognitions.length - 1];
    rec.onresult?.({
      resultIndex: 0,
      results: [{ isFinal: false, 0: { transcript: text } }],
    });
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

  window.__failSpeak = (code = 'synthesis-failed') => {
    const u = mock.utterances[mock.utterances.length - 1];
    u?.onerror?.({ error: code });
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


def run_suite():
    with fixture() as port, sync_playwright() as p:
        browser = p.chromium.launch(channel="msedge", headless=True)
        context = browser.new_context(viewport={"width": 390, "height": 844})
        context.add_init_script("localStorage.setItem('nhb_legacy_voice_v1', '1');")
        context.add_init_script(MOCK_SPEECH_SCRIPT)
        page = context.new_page()
        page.set_default_timeout(5000)

        errors = []
        api_calls = []
        page.on("pageerror", lambda e: errors.append(str(e)))

        def track_api(route):
            req = route.request
            body = json.loads(req.post_data or "{}")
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

        # 1. First-time disclosure gate + 3 continuous turns (no echo, no duplicate submit)
        page.get_by_role("button", name="开始对话").click()
        expect(page.locator("#sheet")).to_be_visible()
        assert rec_count() == 0, "Mic must NOT open before user confirms first-time disclosure"
        page.get_by_role("button", name="确认并开始对话").click()

        expect(page.locator("#home")).to_have_attribute("data-session", "continuous")
        expect(page.locator("#home")).to_have_attribute("data-voice-state", "listening")
        expect(page.locator("#audio")).to_have_attribute("aria-pressed", "true")
        assert rec_count() == 1

        turns = ["今天天气真好", "我刚才去公园散步了", "小区的橘猫晒太阳呢"]
        for i, text in enumerate(turns, start=1):
            before_utt = utt_count()
            page.evaluate("t => window.__emitInterim(t)", text[:3])
            expect(page.locator("#voice-status")).to_contain_text(text[:3])
            # Emit duplicate final result in same turn to verify dedup
            page.evaluate("t => window.__emitFinal(t, true)", text)
            expect(page.locator("#home")).to_have_attribute("data-voice-state", "speaking")
            assert utt_count() == before_utt + 1
            assert len(voice_calls()) == i, f"Expected {i} voice API calls, got {len(voice_calls())}"
            assert voice_calls()[-1]["event"], "Stable event ID required"
            assert page.evaluate("window.__mockVoice.speakWhileListeningViolations") == 0

            # End TTS -> after cooldown mic reopens automatically
            page.evaluate("window.__finishSpeak()")
            expect(page.locator("#home")).to_have_attribute("data-voice-state", "listening")
            assert rec_count() == i + 1

        assert len(voice_calls()) == 3, "Three continuous turns must produce exactly 3 submissions"
        print("PASS 1: disclosure gate + 3 continuous turns (no echo, no double submit)")

        # 2. Interrupt TTS & discard stale old utterance onend
        page.evaluate("window.__emitFinal('讲个笑话吧')")
        expect(page.locator("#home")).to_have_attribute("data-voice-state", "speaking")
        interrupted_utt_idx = utt_count() - 1
        rec_before_interrupt = rec_count()
        page.get_by_role("button", name="打断说话").click()
        expect(page.locator("#home")).to_have_attribute("data-voice-state", "listening")
        assert rec_count() == rec_before_interrupt + 1

        # Fire stale onend from the interrupted utterance -> must NOT create another recognizer
        page.evaluate("idx => window.__finishSpeak(idx)", interrupted_utt_idx)
        page.wait_for_timeout(450)
        assert rec_count() == rec_before_interrupt + 1, "Stale onend must not reopen mic"
        print("PASS 2: interrupt TTS + discard stale utterance onend")

        # 3. High-risk side-effect voice transcripts blocked with original text & impact preview
        calls_before_risky = len(api_calls)
        for risky_text in [
            "忘记全部",
            "教给全家声音照片",
            "带话给爸爸我今天很开心",
            "分享回忆卡给全家看",
        ]:
            page.evaluate("t => window.__emitFinal(t)", risky_text)
            expect(page.locator("#sheet")).to_be_visible()
            expect(page.locator("#content")).to_contain_text(risky_text)
            expect(page.locator("#content")).to_contain_text("影响范围")
            expect(page.locator("#home")).to_have_attribute("data-voice-state", "paused")
            assert len(api_calls) == calls_before_risky, f"Risky utterance '{risky_text}' must NOT auto-submit"
            page.get_by_role("button", name="先不执行，留在小屋").click()
            expect(page.locator("#sheet")).not_to_be_visible()
            page.get_by_role("button", name="继续对话").click()
            expect(page.locator("#home")).to_have_attribute("data-voice-state", "listening")
        print("PASS 3: high-risk side-effect commands require explicit confirmation")

        # 4. Goodnight farewell -> replies once, speaks once, enters resting, does NOT reopen mic
        recs_before_gn = rec_count()
        utts_before_gn = utt_count()
        voice_before_gn = len(voice_calls())
        page.evaluate("window.__emitFinal('晚安')")
        expect(page.locator("#home")).to_have_attribute("data-voice-state", "speaking")
        expect(page.locator("#bubble")).to_contain_text("晚安")
        assert len(voice_calls()) == voice_before_gn + 1
        assert utt_count() == utts_before_gn + 1
        page.evaluate("window.__finishSpeak()")
        expect(page.locator("#home")).to_have_attribute("data-session", "off")
        expect(page.locator("#home")).to_have_attribute("data-voice-state", "idle")
        expect(page.locator("#home")).to_have_attribute("data-resting", "true")
        page.wait_for_timeout(500)
        assert rec_count() == recs_before_gn, "Mic must NEVER reopen after goodnight"
        print("PASS 4: goodnight says goodbye once, rests, never reopens mic")

        # 5. Role switch during in-flight request discards late reply & clears cross-role state
        # Hold the old fetch promise deterministically even if abort is ignored by a slow stack.
        page.evaluate(
            """() => {
              const origFetch = window.fetch.bind(window);
              window.__origFetch = origFetch;
              window.__lateResolvers = [];
              window.fetch = (url, opts) => {
                if (typeof url === 'string' && url.endsWith('/api') && opts?.body) {
                  const parsed = JSON.parse(opts.body);
                  if (parsed.action === 'voice' && parsed.text === '迟到的测试消息') {
                    return new Promise((resolve) => {
                      window.__lateResolvers.push(() =>
                        resolve(
                          new Response(
                            JSON.stringify({
                              reply: '来自小满的迟到回复',
                              fallback: false,
                              live: false,
                              members: ['小满', '王奶奶', '爸爸'],
                              album: [],
                              learned: [],
                              facts: [],
                            }),
                            { status: 200, headers: { 'Content-Type': 'application/json' } },
                          ),
                        ),
                      );
                    });
                  }
                }
                return origFetch(url, opts);
              };
            }"""
        )

        page.get_by_role("button", name="开始对话").click()
        expect(page.locator("#home")).to_have_attribute("data-voice-state", "listening")
        page.evaluate("window.__emitFinal('迟到的测试消息')")
        expect(page.locator("#home")).to_have_attribute("data-voice-state", "thinking")
        utts_before_switch = utt_count()
        recs_before_switch = rec_count()

        # Switch role while request is still in flight
        page.locator("#role").click()
        page.locator("#content .option").nth(1).click()
        expect(page.locator("#role")).to_contain_text("王奶奶")
        expect(page.locator("#home")).to_have_attribute("data-session", "off")

        # Now deliver the late response from role 0 AFTER role 1 is active
        page.evaluate("window.__lateResolvers.forEach(fn => fn()); window.fetch = window.__origFetch;")
        page.wait_for_timeout(500)

        # Late reply from role 0 must be completely discarded
        assert utt_count() == utts_before_switch, "Late reply from previous role must not be spoken"
        assert rec_count() == recs_before_switch, "Late reply must not reopen mic"
        expect(page.locator("#bubble")).to_contain_text("听你讲故事")
        page.locator("#history").click()
        expect(page.locator("#content")).to_contain_text("聊过的话会暂时留在这里")
        page.locator("#close").click()
        print("PASS 5: role switch discards late reply and clears cross-role temporary state")

        # 6. Background/visibilitychange & leaving home tab both stop recording/TTS
        page.get_by_role("button", name="开始对话").click()
        expect(page.locator("#home")).to_have_attribute("data-voice-state", "listening")
        page.evaluate("window.__setHidden(true)")
        expect(page.locator("#home")).to_have_attribute("data-session", "off")
        expect(page.locator("#home")).to_have_attribute("data-voice-state", "idle")
        page.evaluate("window.__setHidden(false)")

        page.get_by_role("button", name="开始对话").click()
        expect(page.locator("#home")).to_have_attribute("data-voice-state", "listening")
        page.get_by_role("button", name="成长", exact=True).click()
        expect(page.locator("#home")).to_have_attribute("data-session", "off")
        page.get_by_role("button", name="小屋", exact=True).click()
        print("PASS 6: backgrounding and tab navigation cancel recording and end session")

        # 7. Degradation paths: no-speech retry cap, permission denied, auto-start blocked, TTS error, muted TTS, single-turn voice
        # 7a. Permission denied
        page.get_by_role("button", name="开始对话").click()
        expect(page.locator("#home")).to_have_attribute("data-voice-state", "listening")
        page.evaluate("window.__emitRecError('not-allowed')")
        expect(page.locator("#home")).to_have_attribute("data-voice-state", "error")
        expect(page.locator("#voice-status")).to_contain_text("麦克风权限")

        # 7b. No-speech capped (at most 1 retry, no infinite restart loop)
        recs_before_silent = rec_count()
        page.get_by_role("button", name="重试语音").click()
        expect(page.locator("#home")).to_have_attribute("data-voice-state", "listening")
        page.evaluate("window.__emitRecError('no-speech')")
        # Wait for the single allowed retry
        expect(page.locator("#home")).to_have_attribute("data-voice-state", "listening")
        page.evaluate("window.__emitRecError('no-speech')")
        expect(page.locator("#home")).to_have_attribute("data-voice-state", "paused")
        page.wait_for_timeout(700)
        assert rec_count() == recs_before_silent + 2, "no-speech must retry at most once then pause"

        # 7c. Browser blocks auto-restart after TTS -> graceful paused fallback
        page.get_by_role("button", name="继续对话").click()
        expect(page.locator("#home")).to_have_attribute("data-voice-state", "listening")
        page.evaluate("window.__emitFinal('今天买菜了吗')")
        expect(page.locator("#home")).to_have_attribute("data-voice-state", "speaking")
        page.evaluate("window.__mockVoice.nextStartError = { name: 'NotAllowedError', message: 'gesture required' }")
        page.evaluate("window.__finishSpeak()")
        expect(page.locator("#home")).to_have_attribute("data-voice-state", "paused")
        expect(page.locator("#voice-status")).to_contain_text("继续对话")

        # 7d. TTS error -> keeps text readable and transitions cleanly to paused
        page.get_by_role("button", name="继续对话").click()
        page.evaluate("window.__emitFinal('晚饭吃什么好')")
        expect(page.locator("#home")).to_have_attribute("data-voice-state", "speaking")
        page.evaluate("window.__failSpeak('synthesis-failed')")
        expect(page.locator("#home")).to_have_attribute("data-voice-state", "paused")
        expect(page.locator("#voice-status")).to_contain_text("朗读未成功")

        # 7e. TTS muted -> displays text without speaking, then resumes cleanly; "先不聊了" ends without reopening mic
        page.locator("#audio").click()
        expect(page.locator("#audio")).to_have_attribute("aria-pressed", "false")
        utts_before_muted = utt_count()
        page.get_by_role("button", name="继续对话").click()
        expect(page.locator("#home")).to_have_attribute("data-voice-state", "listening")
        page.evaluate("window.__emitFinal('今天读了一首诗')")
        expect(page.locator("#bubble")).to_contain_text("团团")
        assert utt_count() == utts_before_muted, "Muted TTS must not call speechSynthesis.speak"
        expect(page.locator("#home")).to_have_attribute("data-voice-state", "listening")

        recs_before_bye = rec_count()
        page.evaluate("window.__emitFinal('先不聊了')")
        expect(page.locator("#bubble")).to_contain_text("聊到这")
        expect(page.locator("#home")).to_have_attribute("data-session", "off")
        expect(page.locator("#home")).to_have_attribute("data-resting", "true")
        page.wait_for_timeout(500)
        assert rec_count() == recs_before_bye, "Mic must not reopen after 先不聊了"

        # 7f. Single-turn voice preview mode still uses action='voice'
        page.locator("#mic").click()
        expect(page.locator("#home")).to_have_attribute("data-session", "single")
        page.evaluate("window.__emitFinal('单轮语音测试')")
        expect(page.locator("#sheet")).to_be_visible()
        expect(page.locator("#input")).to_have_value("单轮语音测试")
        v_before_single = len(voice_calls())
        page.get_by_role("button", name="发送", exact=True).click()
        expect(page.locator("#sheet")).not_to_be_visible()
        assert len(voice_calls()) == v_before_single + 1
        assert voice_calls()[-1]["text"] == "单轮语音测试"
        print("PASS 7: degradation paths + single-turn voice preview preserved")

        # 8. Unsupported browser degrades gracefully to keyboard input
        unsupported_ctx = browser.new_context(viewport={"width": 390, "height": 844})
        unsupported_ctx.add_init_script(
            "localStorage.setItem('nhb_legacy_voice_v1', '1');"
            "delete window.SpeechRecognition; delete window.webkitSpeechRecognition;"
        )
        upage = unsupported_ctx.new_page()
        upage.on("pageerror", lambda e: errors.append(str(e)))
        upage.goto(f"http://127.0.0.1:{port}/", wait_until="networkidle")
        upage.get_by_role("button", name="开始对话").click()
        expect(upage.locator("#sheet")).to_be_visible()
        expect(upage.locator("#content")).to_contain_text("不支持语音识别")
        unsupported_ctx.close()
        print("PASS 8: unsupported SpeechRecognition degrades cleanly to keyboard")

        assert not errors, f"Page errors detected: {errors}"
        print("ALL A1 VOICE UI TESTS PASSED")
        browser.close()


if __name__ == "__main__":
    run_suite()
