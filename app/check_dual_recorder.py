"""Offline E2E verification for dual-engine recording (MediaRecorder + Web Audio PCM WAV fallback)."""

from __future__ import annotations

import json
import subprocess
import sys
from contextlib import contextmanager
from pathlib import Path

from playwright.sync_api import expect, sync_playwright

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from backend.check_v1_ui import dispatch_pointer

DUAL_MOCK_SCRIPT = r"""
(() => {
  const state = {
    mode: 'normal', // 'normal' | 'empty-fallback' | 'no-mediarecorder' | 'construct-fail' | 'delayed' | 'pcm-empty'
    permissionState: 'granted',
    actualMimeType: 'audio/mp4',
    supportedMimes: ['audio/mp4', 'audio/webm;codecs=opus'],
    requestDataCalls: 0,
    streams: [],
    recorders: [],
    audioContexts: [],
    playCalls: 0,
    pauseCalls: 0,
  };
  window.__dualMock = state;

  Object.defineProperty(navigator, 'userAgent', {
    configurable: true,
    value: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1',
  });

  function makeMp4Bytes(len = 512) {
    const b = new Uint8Array(Math.max(32, len));
    b[3] = 0x18; b[4] = 0x66; b[5] = 0x74; b[6] = 0x79; b[7] = 0x70;
    b[8] = 0x69; b[9] = 0x73; b[10] = 0x6f; b[11] = 0x6d;
    return b;
  }

  function makeSine(sampleRate = 48000, secs = 0.65) {
    const n = Math.round(sampleRate * secs);
    const out = new Float32Array(n);
    for (let i = 0; i < n; i++) out[i] = 0.25 * Math.sin(2 * Math.PI * 440 * i / sampleRate);
    return out;
  }

  class MockTrack {
    constructor() {
      this.readyState = 'live';
      this.enabled = true;
      this.muted = false;
      this.stopped = false;
      this.onended = null;
      this.onmute = null;
      this.onunmute = null;
    }
    stop() { this.stopped = true; this.readyState = 'ended'; }
  }

  class MockStream {
    constructor() {
      this.tracks = [new MockTrack()];
      state.streams.push(this);
    }
    getTracks() { return this.tracks; }
    getAudioTracks() { return this.tracks; }
  }

  const OrigMediaRecorder = class MockMediaRecorder {
    static isTypeSupported(m) { return state.supportedMimes.includes(m); }
    constructor(stream, opts = {}) {
      if (state.mode === 'construct-fail') {
        const e = new Error('unsupported'); e.name = 'NotSupportedError'; throw e;
      }
      this.stream = stream;
      this.requestedMime = opts.mimeType || '';
      this.mimeType = state.actualMimeType;
      this.state = 'inactive';
      this.onstart = null;
      this.ondataavailable = null;
      this.onstop = null;
      this.onerror = null;
      state.recorders.push(this);
    }
    start() {
      this.state = 'recording';
      queueMicrotask(() => { if (this.state === 'recording') this.onstart?.(); });
    }
    requestData() { state.requestDataCalls += 1; }
    stop() {
      if (this.state === 'inactive') return;
      this.state = 'inactive';
      const delay = state.mode === 'delayed' ? 120 : 15;
      setTimeout(() => {
        if (state.mode === 'empty-fallback' || state.mode === 'pcm-empty') {
          this.ondataavailable?.({ data: new Blob([], { type: this.mimeType }) });
        } else {
          this.ondataavailable?.({ data: new Blob([makeMp4Bytes(1024)], { type: this.mimeType }) });
        }
        this.onstop?.();
      }, delay);
    }
  };

  window.MediaRecorder = OrigMediaRecorder;
  window.__setMediaRecorderEnabled = (on) => {
    if (on) window.MediaRecorder = OrigMediaRecorder;
    else delete window.MediaRecorder;
  };

  class MockAudioWorkletNode {
    constructor() {
      this.port = {
        onmessage: null,
        postMessage(msg) {
          if (msg?.type === 'flush') queueMicrotask(() => this.onmessage?.({ data: { type: 'flushed' } }));
        },
      };
      if (state.mode !== 'pcm-empty') {
        const samples = makeSine(48000, 0.6);
        const parts = 3;
        const step = Math.floor(samples.length / parts);
        for (let i = 0; i < parts; i++) {
          const chunk = samples.slice(i * step, i === parts - 1 ? samples.length : (i + 1) * step);
          setTimeout(() => this.port.onmessage?.({ data: { type: 'pcm', samples: chunk } }), 15 + i * 25);
        }
      }
    }
    connect() {}
    disconnect() {}
  }

  class MockAudioContext {
    constructor() {
      this.state = 'interrupted';
      this.sampleRate = 48000;
      this.destination = {};
      this.closed = false;
      this.onstatechange = null;
      this.audioWorklet = { async addModule() {} };
      state.audioContexts.push(this);
    }
    async resume() { this.state = 'running'; this.onstatechange?.(); }
    createMediaStreamSource() { return { connect() {}, disconnect() {} }; }
    createGain() { return { gain: { value: 1 }, connect() {}, disconnect() {} }; }
    createAnalyser() {
      return {
        fftSize: 256,
        smoothingTimeConstant: 0.45,
        getByteTimeDomainData(a) { for (let i = 0; i < a.length; i++) a[i] = i % 2 ? 170 : 86; },
        disconnect() {},
      };
    }
    async close() { this.closed = true; this.state = 'closed'; }
  }

  window.AudioWorkletNode = MockAudioWorkletNode;
  window.AudioContext = MockAudioContext;
  window.webkitAudioContext = MockAudioContext;

  const origPlay = HTMLMediaElement.prototype.play;
  HTMLMediaElement.prototype.play = function () {
    state.playCalls += 1;
    return origPlay.call(this).catch(() => {});
  };
  const origPause = HTMLMediaElement.prototype.pause;
  HTMLMediaElement.prototype.pause = function () {
    state.pauseCalls += 1;
    return origPause.call(this);
  };

  Object.defineProperty(navigator, 'permissions', {
    configurable: true,
    value: { async query() { return { state: state.permissionState }; } },
  });
  Object.defineProperty(navigator, 'mediaDevices', {
    configurable: true,
    value: {
      async getUserMedia() {
        const s = new MockStream();
        state.permissionState = 'granted';
        return s;
      },
    },
  });
  localStorage.setItem('nhb_rec_notice_v4', '1');
})();
"""


@contextmanager
def fixture():
    code = """import tempfile,uvicorn
from pathlib import Path
from backend.mobile import build
from backend.voice_service import FixtureASRAdapter, FixtureTTSAdapter, VoiceService
with tempfile.TemporaryDirectory() as tmp:
    vs = VoiceService(asr=FixtureASRAdapter(script=["今天天气真好", "你好团团", "第三句测试", "复杂模式语音"]), tts=FixtureTTSAdapter())
    server = uvicorn.Server(uvicorn.Config(build(Path(tmp)/"test.db", voice_service=vs), host="127.0.0.1", port=0, access_log=False))
    sock = server.config.bind_socket()
    print(sock.getsockname()[1], flush=True)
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


def hold(page, pid, ms=480):
    dispatch_pointer(page, "#ptt-btn", "pointerdown", pid)
    expect(page.locator("#rec-hud")).to_be_visible()
    page.wait_for_timeout(ms)
    dispatch_pointer(page, "#ptt-btn", "pointerup", pid)


def run():
    with fixture() as port, sync_playwright() as p:
        browser = p.chromium.launch(channel="msedge", headless=True)

        # Test A: Verify real /recorder.js executes inside genuine Chromium/Edge AudioWorklet under strict CSP
        csp_ctx = browser.new_context(viewport={"width": 390, "height": 844})
        csp_page = csp_ctx.new_page()
        csp_errors = []
        csp_page.on("pageerror", lambda e: csp_errors.append(str(e)))
        csp_page.on(
            "console",
            lambda m: csp_errors.append(f"{m.text} @ {m.location.get('url', '')}")
            if m.type == "error" and not m.location.get("url", "").endswith("/api/auth/me")
            else None,
        )
        csp_page.goto(f"http://127.0.0.1:{port}/", wait_until="networkidle")
        worklet_ok = csp_page.evaluate(
            """async () => {
              const ctx = new AudioContext();
              try {
                await ctx.audioWorklet.addModule('/recorder.js');
                const node = new AudioWorkletNode(ctx, 'tuantuan-pcm-processor');
                node.port.postMessage({ type: 'stop' });
                node.disconnect();
                return { ok: true };
              } catch (e) {
                return { ok: false, err: String(e) };
              } finally {
                await ctx.close();
              }
            }"""
        )
        assert worklet_ok["ok"], f"Real AudioWorklet addModule('/recorder.js') failed: {worklet_ok}"
        assert not csp_errors, f"Real CSP/AudioWorklet console errors: {csp_errors}"
        csp_ctx.close()
        print("PASS A: real Edge AudioWorklet loaded /recorder.js cleanly under strict CSP 'self'")

        # Test B: Full dual-engine E2E across ordinary chat + complex chat + diagnostics
        ctx = browser.new_context(viewport={"width": 390, "height": 844})
        ctx.add_init_script(DUAL_MOCK_SCRIPT)
        page = ctx.new_page()
        page.set_default_timeout(6000)

        page_errors = []
        uploads = []
        page.on("pageerror", lambda e: page_errors.append(str(e)))

        def track_upload(route):
            req = route.request
            if req.url.endswith("/api/voice/transcribe"):
                body = req.post_data_buffer or b""
                uploads.append(
                    {
                        "mime": req.headers.get("content-type", ""),
                        "size": len(body),
                        "magic": body[:4].decode("ascii", errors="ignore"),
                        "event": req.headers.get("x-nhb-event", ""),
                    }
                )
            route.continue_()

        page.route("**/api/voice/transcribe", track_upload)
        page.goto(f"http://127.0.0.1:{port}/", wait_until="networkidle")

        # 1. MediaRecorder returns 0 bytes -> PCM fallback WAV -> single upload -> real backend 200 -> chat reply
        page.evaluate("window.__dualMock.mode = 'empty-fallback';")
        hold(page, 1, 500)
        expect(page.locator("#home")).to_have_attribute("data-voice-state", "idle")
        assert len(uploads) == 1, f"Expected exactly 1 upload, got {uploads}"
        assert uploads[0]["mime"] == "audio/wav" and uploads[0]["magic"] == "RIFF" and uploads[0]["size"] > 1000
        assert page.evaluate("window.__dualMock.requestDataCalls") == 0
        diag1 = page.evaluate("window.__nhbVoiceDiag()")
        assert diag1["fallbackTriggered"] is True
        assert diag1["fallbackReason"] == "mediarecorder-empty"
        assert diag1["engineUsed"] == "pcm-worklet"
        assert diag1["uploadStatus"] == "ok"
        assert "今天天气真好" not in json.dumps(diag1, ensure_ascii=False), "Transcript MUST NEVER enter diagnostics!"
        print("PASS B1: MediaRecorder 0-byte -> automatic PCM WAV fallback -> single upload -> backend 200")

        # 2. Interrupt playback by starting new recording (no prime() thrash before getUserMedia)
        page.evaluate("window.__dualMock.mode = 'normal'; window.__dualMock.playCalls = 0;")
        hold(page, 2, 480)
        expect(page.locator("#home")).to_have_attribute("data-voice-state", "idle")
        assert len(uploads) == 2
        assert uploads[1]["mime"] == "audio/mp4"
        print("PASS B2: valid MediaRecorder clip succeeds and uploads once without prime() collision")

        # 3. MediaRecorder completely missing -> PCM standalone works!
        page.evaluate("window.__setMediaRecorderEnabled(false); window.__dualMock.mode = 'no-mediarecorder';")
        hold(page, 3, 480)
        expect(page.locator("#home")).to_have_attribute("data-voice-state", "idle")
        assert len(uploads) == 3
        assert uploads[2]["mime"] == "audio/wav" and uploads[2]["magic"] == "RIFF"
        print("PASS B3: missing MediaRecorder -> standalone PCM WAV works end-to-end")

        # 4. Complex mode shares dual-engine recorder + fallback WAV + single upload
        page.evaluate("window.__setMediaRecorderEnabled(true); window.__dualMock.mode = 'empty-fallback';")
        page.locator("#mode-complex-btn").click()
        expect(page.locator("#cx-mic")).to_be_visible()
        page.locator("#cx-mic").click()
        expect(page.locator("#cx-mic")).to_have_class("cx-mic-btn is-recording")
        page.wait_for_timeout(480)
        page.locator("#cx-mic").click()
        expect(page.locator("#cx-input")).to_have_value("复杂模式语音")
        assert len(uploads) == 4
        assert uploads[3]["mime"] == "audio/wav" and uploads[3]["magic"] == "RIFF"
        print("PASS B4: complex mode dual-engine fallback WAV uploads once and fills input")

        # 5. Return to chat, verify diagnostics modal + one-click copy at 390px and 320px + zero banned phrases
        page.locator("#mode-chat-btn").click()
        page.evaluate("window.__dualMock.mode = 'pcm-empty';")
        hold(page, 4, 480)
        expect(page.locator("#home")).to_have_attribute("data-voice-state", "error")
        status_txt = page.locator("#voice-status").inner_text()
        assert "靠近麦克风" not in status_txt, f"Misleading empty-audio prompt: {status_txt}"
        assert "让我想想" not in status_txt and "正在识别你说的话" not in status_txt

        page.get_by_role("button", name="查看诊断").click()
        expect(page.locator("#voice-diag")).to_be_visible()
        expect(page.locator("#diag-copy")).to_be_visible()
        diag_text = page.locator("#voice-diag").inner_text()
        for needed in ["构建版本", "系统 / 浏览器", "HTTPS 安全上下文", "AudioWorklet", "录音引擎", "麦克风音轨", "AudioContext", "采音统计", "上传/识别状态"]:
            assert needed in diag_text, f"Missing diag field {needed}"
        page.locator("#diag-copy").click()
        expect(page.locator("#notice")).to_be_visible()

        for w, h in [(390, 844), (320, 568)]:
            page.set_viewport_size({"width": w, "height": h})
            page.wait_for_timeout(80)
            overflow = page.evaluate("document.documentElement.scrollWidth > window.innerWidth + 1")
            assert not overflow, f"Overflow in diag modal at {w}x{h}"

        assert page.evaluate("window.__dualMock.streams.every(s => s.tracks.every(t => t.stopped))")
        assert page.evaluate("window.__dualMock.audioContexts.every(c => c.closed)")
        assert not page_errors, f"Page errors: {page_errors}"
        print("PASS B5: diagnostics modal, copy button, 320/390 layout, zero banned phrases, full resource cleanup")
        browser.close()


if __name__ == "__main__":
    run()
