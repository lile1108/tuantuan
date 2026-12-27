"""Mobile HTTPS bridge. A generated stream is the only input; never use a hardware mic."""

import argparse
import base64
import tempfile
from pathlib import Path

from app.check_accounts_ui import (
    Bridge,
    expect,
    mobile,
    register_via_ui,
    sync_playwright,
)
from backend.voice_service import (
    FixtureASRAdapter,
    FixtureTTSAdapter,
    VoiceService,
    make_silent_wav,
)


def main(cloud=False, webm=False):
    live = mobile.voice_from_env(mobile.ROOT) if cloud else None
    wav = live.clip("pet0", "Bella")[0] if live else make_silent_wav(2300, 16000)
    adapter = live._asr if live else FixtureASRAdapter()
    assert adapter
    service = VoiceService(asr=adapter, tts=FixtureTTSAdapter())
    with tempfile.TemporaryDirectory() as tmp, sync_playwright() as pw:
        db = Path(tmp) / "account.sqlite"
        bridge = Bridge(mobile.build(db, voice_service=service, account_mode=True))
        browser = pw.chromium.launch(channel="msedge")
        try:
            context = browser.new_context(
                viewport={"width": 390, "height": 844},
                has_touch=True,
                is_mobile=True,
                service_workers="block",
            )
            bridge.attach(context)
            page = context.new_page()
            page.set_default_timeout(7000)
            page.add_init_script(
                """
            delete Navigator.prototype.serviceWorker;
            window.streams=0;
            navigator.mediaDevices.getUserMedia=async()=>{
              streams++;
              const audio=new AudioContext();
              await audio.resume();
              const sample=Uint8Array.from(atob('DATA'),ch=>ch.charCodeAt(0));
              const source=audio.createBufferSource();
              source.buffer=await audio.decodeAudioData(sample.buffer);
              const dest=audio.createMediaStreamDestination();
              source.connect(dest);source.start(audio.currentTime+.15);
              return dest.stream;
            };
            const original=navigator.permissions.query.bind(navigator.permissions);
            navigator.permissions.query=async d=>d.name==='microphone'?{state:'granted'}:original(d);
            """.replace("DATA", base64.b64encode(wav).decode())
            )
            if webm:
                page.add_init_script("""const supports=MediaRecorder.isTypeSupported.bind(MediaRecorder);
                MediaRecorder.isTypeSupported=t=>!t.includes('mp4') && supports(t)""")
            events = []
            recognised = []
            errors = []
            page.on("pageerror", lambda exc: errors.append(str(exc)))

            def record(r):
                if r.url.endswith("/api") and r.request.method == "POST":
                    body = r.request.post_data_json
                    if body.get("action") == "voice":
                        recognised.append("摸" in body["text"] or "芽" in body["text"])
                if r.url.endswith(("/transcribe", "/speak")):
                    events.append(
                        (
                            r.url.split("/")[-1],
                            r.status,
                            r.request.headers.get("content-type"),
                        )
                    )

            page.on("response", record)
            register_via_ui(page, "demo.user", "Tester")
            page.fill("#create-family-name", "Voice lab")
            page.click("#create-family-submit")
            expect(page.locator("#home")).to_be_visible()
            page.wait_for_timeout(550)
            mic = page.locator("#ptt-btn")
            mic.click()
            expect(page.locator("#sheet")).to_be_visible()
            assert page.evaluate("streams") == 0
            page.get_by_text("我知道了，开启录音", exact=True).click()
            expect(page.locator("#sheet")).to_be_hidden()
            page.wait_for_timeout(350)

            def appearance():
                return mic.evaluate(
                    "e=>[getComputedStyle(e).backgroundImage,getComputedStyle(e).backgroundColor,e.innerHTML,document.getElementById('ptt-caption').textContent]"
                )

            idle = appearance()
            box = mic.bounding_box()
            page.mouse.move(box["x"] + box["width"] / 2, box["y"] + box["height"] / 2)
            page.mouse.down()
            page.wait_for_selector("#ptt-btn.is-recording")
            page.evaluate("""() => {
              window.pendingHints = [];
              new MutationObserver(() => {
                const text = document.getElementById('home').innerText;
                if (/正在识别你说的话|让我想想/.test(text)) pendingHints.push(true);
              }).observe(document.getElementById('home'), {subtree:true,childList:true,characterData:true});
            }""")
            page.wait_for_timeout(3100)
            page.mouse.up()
            page.wait_for_selector(
                "#home[data-voice-state=speaking],#home[data-voice-state=error]",
                timeout=26000,
            )
            print(events, page.get_attribute("#home", "data-voice-state"))
            if page.get_attribute("#home", "data-voice-state") == "error":
                print(page.inner_text("#voice-status"))
            assert [e[:2] for e in events] == [("transcribe", 200), ("speak", 200)]
            assert page.evaluate("streams") == 1
            assert not page.evaluate("pendingHints")
            if cloud:
                assert recognised == [True], "did not recognise the generated phrase"
            assert idle == appearance(), (idle, appearance())
            assert not errors, errors
            assert not page.locator("#rec-cancel").is_visible()
            print(
                "PASS browser capture, transcription, fixture reply, playback and steady mic"
            )
        finally:
            browser.close()
            bridge.close()


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--cloud", action="store_true")
    parser.add_argument("--webm", action="store_true")
    args = parser.parse_args()
    main(args.cloud, args.webm)
