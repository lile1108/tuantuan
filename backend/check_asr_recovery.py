"""Offline phone regression for lost capabilities and explicit upload retry."""

from playwright.sync_api import expect, sync_playwright

from backend.check_turn_ui import WAV_RECORDER_OVERRIDE, fixture, hold_gesture
from backend.check_v1_ui import MOCK_RECORDER_SCRIPT


def main():
    with fixture(["今天天气真好"]) as port, sync_playwright() as pw:
        browser = pw.chromium.launch(channel="msedge")
        page = browser.new_page(viewport={"width": 390, "height": 844})
        page.add_init_script(MOCK_RECORDER_SCRIPT + "\n" + WAV_RECORDER_OVERRIDE)
        page.add_init_script("localStorage.setItem('nhb_read_aloud_v1','0')")
        attempts, uploads, errors = [], [], []
        page.on("pageerror", lambda error: errors.append(str(error)))

        def route(request):
            url = request.request.url
            if url.endswith("/api/voice/capabilities"):
                attempts.append(True)
                if len(attempts) == 1:
                    return request.fulfill(status=503, body="{}")
            if url.endswith("/api/voice/transcribe"):
                uploads.append(request.request.headers["x-nhb-event"])
                if len(uploads) == 1:
                    return request.fulfill(
                        status=503, json={"code": "ASR_UPSTREAM_ERROR"}
                    )
            request.continue_()

        page.route("**/api**", route)
        page.goto(f"http://127.0.0.1:{port}/", wait_until="networkidle")
        hold_gesture(page, 1, 570)
        expect(page.locator("#rec-reconnect-btn")).to_be_visible()
        expect(page.locator("#rec-preview-meta")).to_contain_text("零上传")
        assert not uploads
        page.click("#rec-reconnect-btn")
        expect(page.locator("#rec-preview-meta")).not_to_contain_text("零上传")
        page.get_by_role("button", name="重试转写").click()
        expect(page.locator("#rec-preview")).to_be_hidden()
        expect(page.locator("#home")).to_have_attribute("data-voice-state", "idle")
        assert len(attempts) == 2 and len(uploads) == 2 and uploads[0] == uploads[1]
        assert not errors, errors
        browser.close()
        print(
            "PASS capabilities 503 -> local preview -> explicit reconnect -> 503 -> same-event ASR retry"
        )


if __name__ == "__main__":
    main()
