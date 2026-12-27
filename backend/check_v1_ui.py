"""Playwright E2E verification and fictional-data screenshots for Stage V1 real recording & local self-test."""

import json
import re
import subprocess
import sys
from contextlib import contextmanager
from pathlib import Path

from playwright.sync_api import expect, sync_playwright

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

SHOTS = ROOT / "app" / "shots"

MOCK_RECORDER_SCRIPT = r"""
(() => {
  const mock = {
    permissionState: 'prompt',
    getUserMediaCalls: 0,
    delayStream: false,
    pendingStreamResolvers: [],
    nextError: null,
    streams: [],
    recorders: [],
    audioContexts: [],
    revokedUrls: [],
    createdUrls: [],
    playCalls: 0,
    actualMimeType: 'audio/mp4',
    supportedMimes: ['audio/mp4', 'audio/webm;codecs=opus'],
    emitEmpty: false,
    delayFinalChunkMs: 25,
    chunkSize: 2048,
  };
  window.__mockRec = mock;

  // Deterministic short valid silent WAV generator so real HTMLAudioElement.play() succeeds
  function makeValidWavBytes(byteLen = 2048) {
    const dataLen = Math.max(400, byteLen);
    const buf = new ArrayBuffer(44 + dataLen);
    const view = new DataView(buf);
    const writeStr = (off, s) => { for (let i = 0; i < s.length; i++) view.setUint8(off + i, s.charCodeAt(i)); };
    writeStr(0, 'RIFF');
    view.setUint32(4, 36 + dataLen, true);
    writeStr(8, 'WAVE');
    writeStr(12, 'fmt ');
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);
    view.setUint16(22, 1, true);
    view.setUint32(24, 8000, true);
    view.setUint32(28, 16000, true);
    view.setUint16(32, 2, true);
    view.setUint16(34, 16, true);
    writeStr(36, 'data');
    view.setUint32(40, dataLen, true);
    return new Uint8Array(buf);
  }

  class MockTrack {
    constructor() {
      this.stopped = false;
      this.onended = null;
      this.onmute = null;
    }
    stop() { this.stopped = true; }
  }

  class MockStream {
    constructor() {
      this.tracks = [new MockTrack()];
      mock.streams.push(this);
    }
    getTracks() { return this.tracks; }
  }

  class MockMediaRecorder {
    static isTypeSupported(mime) {
      return mock.supportedMimes.includes(mime);
    }
    constructor(stream, opts = {}) {
      this.stream = stream;
      this.requestedMime = opts.mimeType || '';
      this.mimeType = mock.actualMimeType;
      this.state = 'inactive';
      this.onstart = null;
      this.ondataavailable = null;
      this.onstop = null;
      this.onerror = null;
      mock.recorders.push(this);
    }
    start() {
      this.state = 'recording';
      queueMicrotask(() => {
        if (this.state === 'recording') this.onstart?.();
      });
    }
    requestData() {}
    stop() {
      if (this.state === 'inactive') return;
      this.state = 'inactive';
      const finish = () => {
        if (!mock.emitEmpty) {
          const bytes = makeValidWavBytes(mock.chunkSize);
          const blob = new Blob([bytes], { type: this.mimeType || 'audio/wav' });
          this.ondataavailable?.({ data: blob });
        }
        this.onstop?.();
      };
      if (mock.delayFinalChunkMs > 0) {
        setTimeout(finish, mock.delayFinalChunkMs);
      } else {
        queueMicrotask(finish);
      }
    }
  }

  class MockAudioContext {
    constructor() {
      this.state = 'running';
      this.closed = false;
      mock.audioContexts.push(this);
    }
    createMediaStreamSource() {
      return { connect() {}, disconnect() {} };
    }
    createAnalyser() {
      return {
        fftSize: 256,
        smoothingTimeConstant: 0.45,
        getByteTimeDomainData(arr) {
          for (let i = 0; i < arr.length; i++) arr[i] = i % 2 === 0 ? 172 : 84;
        },
        disconnect() {},
      };
    }
    async resume() {}
    async close() { this.closed = true; }
  }

  window.MediaRecorder = MockMediaRecorder;
  window.AudioContext = MockAudioContext;
  window.webkitAudioContext = MockAudioContext;

  const origCreate = URL.createObjectURL.bind(URL);
  const origRevoke = URL.revokeObjectURL.bind(URL);
  URL.createObjectURL = (blob) => {
    const u = origCreate(blob);
    mock.createdUrls.push(u);
    return u;
  };
  URL.revokeObjectURL = (u) => {
    mock.revokedUrls.push(u);
    return origRevoke(u);
  };

  const origPlay = HTMLMediaElement.prototype.play;
  HTMLMediaElement.prototype.play = function () {
    mock.playCalls += 1;
    return origPlay.call(this).catch(() => {});
  };

  Object.defineProperty(navigator, 'permissions', {
    configurable: true,
    value: {
      async query() {
        return { state: mock.permissionState };
      },
    },
  });

  Object.defineProperty(navigator, 'mediaDevices', {
    configurable: true,
    value: {
      async getUserMedia() {
        mock.getUserMediaCalls += 1;
        if (mock.nextError) {
          const e = new Error(mock.nextError.message || 'err');
          e.name = mock.nextError.name;
          mock.nextError = null;
          throw e;
        }
        if (mock.delayStream) {
          return new Promise((resolve) => {
            mock.pendingStreamResolvers.push(() => resolve(new MockStream()));
          });
        }
        const s = new MockStream();
        mock.permissionState = 'granted';
        return s;
      },
    },
  });

  let fakeHidden = false;
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => fakeHidden });
  Object.defineProperty(document, 'visibilityState', {
    configurable: true,
    get: () => (fakeHidden ? 'hidden' : 'visible'),
  });
  window.__setHidden = (v) => {
    fakeHidden = Boolean(v);
    document.dispatchEvent(new Event('visibilitychange'));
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


def assert_touch_targets(page, selectors, width, height):
    for sel in selectors:
        loc = page.locator(sel)
        for i in range(loc.count()):
            el = loc.nth(i)
            if not el.is_visible():
                continue
            box = el.bounding_box()
            assert box is not None, f"{sel}[{i}] missing box at {width}x{height}"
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
    assert not overflow, f"Horizontal overflow at {width}x{height}"
    bubble_box = page.locator("#bubble").bounding_box()
    bun_box = page.locator("#bun").bounding_box()
    tools_box = page.locator("#tools").bounding_box()
    nav_box = page.locator("nav").bounding_box()
    assert bubble_box and bun_box and tools_box and nav_box
    assert bubble_box["y"] + bubble_box["height"] <= bun_box["y"] + 8
    assert bun_box["y"] + bun_box["height"] <= tools_box["y"] + 6
    assert tools_box["y"] + tools_box["height"] <= nav_box["y"] + 2


def dispatch_pointer(page, selector, event_type, pointer_id=1, dx=0, dy=0):
    page.evaluate(
        """([sel, type, pid, dx, dy]) => {
          const el = document.querySelector(sel);
          const rect = el.getBoundingClientRect();
          const cx = rect.left + rect.width / 2 + dx;
          const cy = rect.top + rect.height / 2 + dy;
          el.dispatchEvent(new PointerEvent(type, {
            bubbles: true,
            cancelable: true,
            pointerId: pid,
            pointerType: 'touch',
            isPrimary: true,
            button: 0,
            buttons: type === 'pointerup' || type === 'pointercancel' ? 0 : 1,
            clientX: cx,
            clientY: cy,
          }));
        }""",
        [selector, event_type, pointer_id, dx, dy],
    )


def run_suite():
    SHOTS.mkdir(parents=True, exist_ok=True)
    with fixture() as port, sync_playwright() as p:
        browser = p.chromium.launch(channel="msedge", headless=True)
        context = browser.new_context(viewport={"width": 390, "height": 844})
        context.add_init_script(MOCK_RECORDER_SCRIPT)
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

        # 1. Default V1 home screen: single main voice button, legacy continuous hidden, responsive 320/390/430/1280
        expect(page.locator("#ptt-btn")).to_be_visible()
        expect(page.locator("#convo")).to_be_hidden()
        expect(page.locator("#mic")).to_be_hidden()
        v1_idle_selectors = ["#role", "#audio", "#quick button", "#type", "#ptt-btn", "#history", "nav button"]
        for w, h in [(320, 568), (390, 844), (430, 932), (1280, 800)]:
            page.set_viewport_size({"width": w, "height": h})
            page.wait_for_timeout(100)
            assert_no_overlap(page, w, h)
            assert_touch_targets(page, v1_idle_selectors, w, h)
            if w == 320:
                page.screenshot(path=SHOTS / "v1-320-idle.png")
            elif w == 390:
                page.screenshot(path=SHOTS / "v1-390-idle.png")
        page.set_viewport_size({"width": 390, "height": 844})
        print("PASS 1: default V1 single-button layout & >=44x44 targets across 320/390/430/1280")

        # 2. First-time disclosure gate + first-time permission grant re-hold rule (zero upload)
        calls_before_rec = len(api_calls)
        dispatch_pointer(page, "#ptt-btn", "pointerdown", 1)
        expect(page.locator("#sheet")).to_be_visible()
        expect(page.locator("#content")).to_contain_text("自动上传音频转成文字")
        assert page.evaluate("window.__mockRec.getUserMediaCalls") == 0, "No getUserMedia before disclosure"
        page.get_by_role("button", name="我知道了，开启录音").click()
        expect(page.locator("#sheet")).not_to_be_visible()

        # First real press triggers permission prompt -> stops tracks & asks user to re-hold (never auto-records!)
        dispatch_pointer(page, "#ptt-btn", "pointerdown", 2)
        expect(page.locator("#voice-status")).to_contain_text("重新按住说话")
        expect(page.locator("#home")).to_have_attribute("data-voice-state", "idle")
        assert page.evaluate("window.__mockRec.recorders.length") == 0, "Must NOT auto-record on first grant"
        assert page.evaluate("window.__mockRec.streams.every(s => s.tracks.every(t => t.stopped))")
        print("PASS 2: V1 disclosure gate + first-grant re-hold without auto-recording")

        # 3. Full push-to-talk recording -> real level HUD -> release + normal lostpointercapture -> local playback & discard (ZERO upload!)
        dispatch_pointer(page, "#ptt-btn", "pointerdown", 3)
        expect(page.locator("#home")).to_have_attribute("data-voice-state", "listening")
        expect(page.locator("#rec-hud")).to_be_visible()
        expect(page.locator("#rec-meter")).to_be_visible()
        page.wait_for_timeout(450)
        page.screenshot(path=SHOTS / "v1-390-recording.png")

        # Release normally AND simulate browser firing lostpointercapture right after pointerup
        dispatch_pointer(page, "#ptt-btn", "pointerup", 3)
        dispatch_pointer(page, "#ptt-btn", "lostpointercapture", 3)
        expect(page.locator("#rec-preview")).to_be_visible()
        expect(page.locator("#rec-preview-meta")).to_contain_text("零上传")
        expect(page.locator("#rec-preview-meta")).to_contain_text("audio/mp4")
        assert len(api_calls) == calls_before_rec, "V1 local self-test must perform ZERO API uploads"
        assert page.evaluate("window.__mockRec.streams.every(s => s.tracks.every(t => t.stopped))")
        assert page.evaluate("window.__mockRec.audioContexts.every(c => c.closed)")
        assert_touch_targets(page, ["#rec-play-btn", "#rec-rerecord-btn", "#rec-discard-btn"], 390, 844)
        page.screenshot(path=SHOTS / "v1-390-preview.png")
        page.set_viewport_size({"width": 320, "height": 568})
        page.wait_for_timeout(100)
        assert_touch_targets(page, ["#rec-play-btn", "#rec-rerecord-btn", "#rec-discard-btn"], 320, 568)
        page.screenshot(path=SHOTS / "v1-320-preview.png")
        page.set_viewport_size({"width": 390, "height": 844})

        # Play locally & discard -> revokes Blob URL cleanly
        page.locator("#rec-play-btn").click()
        assert page.evaluate("window.__mockRec.playCalls >= 1")
        page.locator("#rec-discard-btn").click()
        expect(page.locator("#rec-preview")).to_be_hidden()
        assert page.evaluate("window.__mockRec.revokedUrls.length >= 1")
        print("PASS 3: hold-to-talk, real level HUD, normal lostpointercapture, local playback & discard (zero upload)")

        # 4. Slide up to cancel, slide back to resume, slide up again & release -> cancels cleanly
        dispatch_pointer(page, "#ptt-btn", "pointerdown", 4)
        expect(page.locator("#rec-hud")).to_be_visible()
        dispatch_pointer(page, "#ptt-btn", "pointermove", 4, 0, -70)
        expect(page.locator("#home")).to_have_class(re.compile(r"\brec-cancel-zone\b"))
        expect(page.locator("#rec-slide-tip")).to_have_text("松手取消")
        page.screenshot(path=SHOTS / "v1-390-slide-cancel.png")

        # Slide back down resumes recording
        dispatch_pointer(page, "#ptt-btn", "pointermove", 4, 0, -10)
        expect(page.locator("#rec-slide-tip")).to_have_text("上滑取消")
        # Slide up again & release -> cancels with zero preview clip
        dispatch_pointer(page, "#ptt-btn", "pointermove", 4, 0, -80)
        dispatch_pointer(page, "#ptt-btn", "pointerup", 4, 0, -80)
        expect(page.locator("#rec-hud")).to_be_hidden()
        expect(page.locator("#rec-preview")).to_be_hidden()
        expect(page.locator("#voice-status")).to_contain_text("上滑取消")
        assert page.evaluate("window.__mockRec.streams.every(s => s.tracks.every(t => t.stopped))")
        print("PASS 4: slide-up cancel and slide-back resume verified")

        # 5. Edge interruptions: rapid release (<350ms), delayed getUserMedia release, pointercancel, background, empty audio
        # 5a. Rapid release rejected
        dispatch_pointer(page, "#ptt-btn", "pointerdown", 5)
        expect(page.locator("#rec-hud")).to_be_visible()
        page.wait_for_timeout(60)
        dispatch_pointer(page, "#ptt-btn", "pointerup", 5)
        expect(page.locator("#home")).to_have_attribute("data-voice-state", "error")
        expect(page.locator("#voice-status")).to_contain_text("太短")
        expect(page.locator("#rec-preview")).to_be_hidden()

        # 5b. Release during delayed getUserMedia stops late tracks immediately
        page.evaluate("window.__mockRec.delayStream = true;")
        rec_before_late = page.evaluate("window.__mockRec.recorders.length")
        dispatch_pointer(page, "#ptt-btn", "pointerdown", 6)
        expect(page.locator("#home")).to_have_attribute("data-voice-state", "preparing")
        dispatch_pointer(page, "#ptt-btn", "pointerup", 6)
        page.evaluate("window.__mockRec.pendingStreamResolvers.forEach(fn => fn()); window.__mockRec.pendingStreamResolvers = []; window.__mockRec.delayStream = false;")
        page.wait_for_timeout(80)
        assert page.evaluate("window.__mockRec.recorders.length") == rec_before_late
        assert page.evaluate("window.__mockRec.streams.every(s => s.tracks.every(t => t.stopped))")

        # 5c. pointercancel cancels cleanly
        dispatch_pointer(page, "#ptt-btn", "pointerdown", 7)
        expect(page.locator("#rec-hud")).to_be_visible()
        dispatch_pointer(page, "#ptt-btn", "pointercancel", 7)
        expect(page.locator("#rec-hud")).to_be_hidden()
        expect(page.locator("#rec-preview")).to_be_hidden()

        # 5d. Backgrounding during recording cancels cleanly and releases mic
        dispatch_pointer(page, "#ptt-btn", "pointerdown", 8)
        expect(page.locator("#rec-hud")).to_be_visible()
        page.evaluate("window.__setHidden(true)")
        expect(page.locator("#rec-hud")).to_be_hidden()
        assert page.evaluate("window.__mockRec.streams.every(s => s.tracks.every(t => t.stopped))")
        page.evaluate("window.__setHidden(false)")

        # 5e. Empty audio rejected cleanly
        page.evaluate("window.__mockRec.emitEmpty = true;")
        dispatch_pointer(page, "#ptt-btn", "pointerdown", 9)
        expect(page.locator("#rec-hud")).to_be_visible()
        page.wait_for_timeout(420)
        dispatch_pointer(page, "#ptt-btn", "pointerup", 9)
        expect(page.locator("#home")).to_have_attribute("data-voice-state", "error")
        expect(page.locator("#voice-status")).to_contain_text("没有录到声音")
        page.evaluate("window.__mockRec.emitEmpty = false;")
        print("PASS 5: rapid tap, delayed permission release, pointercancel, background, and empty blob verified")

        # 6. Elder tap-to-record mode: tap start, independent cancel, tap start + tap end -> preview
        page.locator("#mode-chip").click()
        expect(page.locator("#ptt-btn")).to_contain_text("点按说话")
        page.locator("#ptt-btn").click()
        expect(page.locator("#rec-hud")).to_be_visible()
        expect(page.locator("#rec-cancel")).to_be_visible()
        assert_touch_targets(page, ["#ptt-btn", "#rec-cancel"], 390, 844)
        page.screenshot(path=SHOTS / "v1-390-tap-mode.png")
        page.locator("#rec-cancel").click()
        expect(page.locator("#rec-hud")).to_be_hidden()
        expect(page.locator("#rec-preview")).to_be_hidden()

        page.locator("#ptt-btn").click()
        expect(page.locator("#rec-hud")).to_be_visible()
        page.wait_for_timeout(450)
        page.locator("#ptt-btn").click()
        expect(page.locator("#rec-preview")).to_be_visible()
        # Role switch discards preview clip & revokes URL
        revoked_before_switch = page.evaluate("window.__mockRec.revokedUrls.length")
        page.locator("#role").click()
        page.locator("#content .option").nth(1).click()
        expect(page.locator("#rec-preview")).to_be_hidden()
        assert page.evaluate("window.__mockRec.revokedUrls.length") > revoked_before_switch
        print("PASS 6: elder tap-to-record mode, independent cancel, and role-switch cleanup verified")

        # 7. Distinct error mapping (device busy / permission denied) + zero audio in Web Storage
        page.evaluate("window.__mockRec.nextError = { name: 'NotReadableError', message: 'busy' };")
        page.locator("#ptt-btn").click()
        expect(page.locator("#home")).to_have_attribute("data-voice-state", "error")
        expect(page.locator("#voice-status")).to_contain_text("占用")
        expect(page.locator("#voice-error-actions")).to_contain_text("切换打字")

        storage_dump = page.evaluate("JSON.stringify([localStorage, sessionStorage])")
        assert "blob:" not in storage_dump and "RIFF" not in storage_dump
        post_rec_actions = [c.get("action") for c in api_calls[calls_before_rec:]]
        assert all(a == "state" for a in post_rec_actions), (
            f"V1 recording self-test must never upload or submit chat/voice: {post_rec_actions}"
        )
        print("PASS 7: distinct error mapping and zero persistent audio storage verified")

        assert not errors, f"Page errors detected: {errors}"
        print("ALL V1 REAL RECORDING & SELF-TEST UI TESTS PASSED")
        browser.close()


if __name__ == "__main__":
    run_suite()
