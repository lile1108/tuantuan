"""Multi-role Playwright E2E verification for Stages B2, B3, C1, C2, C3, and D1.

Drives real clicks, pointer drawing, file upload, dual browser contexts, authorization checks,
revocation cascades, quiet companionship mode, and mobile viewport screenshots.
"""

import struct
import subprocess
import sys
import tempfile
import zlib
from contextlib import contextmanager
from pathlib import Path

from playwright.sync_api import expect, sync_playwright

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from backend.check_b1_ui import draw_hat_stroke
from backend.check_v1_ui import MOCK_RECORDER_SCRIPT

SHOTS = ROOT / "app" / "shots"

WAV_OVERRIDE = r"""
(() => {
  window.__mockRec.actualMimeType = 'audio/wav';
  window.__mockRec.supportedMimes = ['audio/wav'];
  window.__mockRec.permissionState = 'granted';
  localStorage.setItem('nhb_rec_notice_v4', '1');
})();
"""


def _write_temp_png(path: Path, rgb: tuple[int, int, int]) -> Path:
    w, h = 64, 64

    def chunk(tag: bytes, payload: bytes) -> bytes:
        return (
            struct.pack(">I", len(payload))
            + tag
            + payload
            + struct.pack(">I", zlib.crc32(tag + payload) & 0xFFFFFFFF)
        )

    ihdr = struct.pack(">IIBBBBB", w, h, 8, 2, 0, 0, 0)
    raw = b"".join(b"\x00" + bytes(rgb) * w for _ in range(h))
    data = (
        b"\x89PNG\r\n\x1a\n"
        + chunk(b"IHDR", ihdr)
        + chunk(b"IDAT", zlib.compress(raw))
        + chunk(b"IEND", b"")
    )
    path.write_bytes(data)
    return path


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


def switch_to_role(page, idx: int, expected_name: str):
    page.locator("#role").click()
    page.locator("#content .option").nth(idx).click()
    expect(page.locator("#role")).to_contain_text(expected_name)


def run_suite():
    SHOTS.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory() as tmp_dir, fixture() as port, sync_playwright() as p:
        png_a = _write_temp_png(Path(tmp_dir) / "xiaoman.png", (245, 200, 91))
        png_b = _write_temp_png(Path(tmp_dir) / "grandma.png", (120, 175, 130))

        browser = p.chromium.launch(channel="msedge", headless=True)

        def make_role_page(role_idx: int, name: str):
            ctx = browser.new_context(viewport={"width": 390, "height": 844})
            ctx.add_init_script(MOCK_RECORDER_SCRIPT)
            ctx.add_init_script(WAV_OVERRIDE)
            pg = ctx.new_page()
            pg.set_default_timeout(7000)
            pg.goto(f"http://127.0.0.1:{port}/", wait_until="networkidle")
            if role_idx != 0:
                switch_to_role(pg, role_idx, name)
            return ctx, pg

        errors = []
        ctx0, p0 = make_role_page(0, "小满")
        ctx1, p1 = make_role_page(1, "王奶奶")
        ctx2, p2 = make_role_page(2, "爸爸")
        for pg in (p0, p1, p2):
            pg.on("pageerror", lambda e: errors.append(str(e)))

        # ================================================================
        # B2: 小满画帽子 -> 邀请王奶奶合画 -> 王奶奶加缎带 -> 小满戴上问来历 -> 撤回验证
        # ================================================================
        p0.get_by_role("button", name="成长").click()
        p0.get_by_role("button", name="画顶帽子").click()
        draw_hat_stroke(p0, "#hat-canvas", [[0.2, 0.72], [0.5, 0.22], [0.8, 0.72]], pointer_id=21)
        p0.locator("#hat-name").fill("小满太阳帽")
        p0.locator("#hat-save-btn").click()
        expect(p0.locator("#sheet")).not_to_be_visible()

        p0.get_by_role("button", name="成长").click()
        p0.locator("#local-hat-list .share-hat-btn").first.click()
        expect(p0.locator("#share-hat-target")).to_be_visible()
        p0.locator("#share-hat-target").select_option("1")
        p0.locator("#share-hat-confirm").click()
        expect(p0.locator("#shared-hat-list")).to_contain_text("小满太阳帽")

        # Role 1 (王奶奶) opens 成长, sees shared hat, clicks 帮TA加一笔, adds green ribbon layer
        p1.get_by_role("button", name="成长").click()
        expect(p1.locator("#shared-hat-list")).to_contain_text("小满太阳帽")
        p1.locator("#shared-hat-list").get_by_role("button", name="帮TA加一笔").click()
        expect(p1.locator("#hat-canvas")).to_be_visible()
        p1.locator(".hat-swatch").nth(2).click()
        draw_hat_stroke(p1, "#hat-canvas", [[0.25, 0.65], [0.75, 0.65]], pointer_id=22)
        p1.locator("#hat-name").fill("太阳帽·奶奶缎带")
        p1.locator("#hat-save-btn").click()
        expect(p1.locator("#shared-hat-list")).to_contain_text("太阳帽·奶奶缎带")
        p1.screenshot(path=SHOTS / "b2-390-cocreated.png")

        # Role 0 equips co-created version and asks "这顶帽子是谁画的？"
        p0.reload(wait_until="networkidle")
        p0.get_by_role("button", name="成长").click()
        expect(p0.locator("#shared-hat-list")).to_contain_text("太阳帽·奶奶缎带")
        co_card = p0.locator("#shared-hat-list .hat-card", has_text="太阳帽·奶奶缎带").first
        co_card.get_by_role("button", name="戴上").click()
        expect(co_card).to_contain_text("佩戴中")
        p0.get_by_role("button", name="小屋").click()
        p0.locator("#type").click()
        p0.locator("#input").fill("这顶帽子是谁画的？")
        p0.locator("#send").click()
        expect(p0.locator("#bubble")).to_contain_text("小满")
        expect(p0.locator("#bubble")).to_contain_text("王奶奶")

        # ================================================================
        # B3: 喂点心 + 真实录音声音照片 + 播放猜谜触发温暖回响 + 撤回
        # ================================================================
        p0.locator("#feed-chip").click()
        p0.locator("#content button", has_text="桂花糕").click()
        expect(p0.locator("#bubble")).to_contain_text("桂花糕")

        # Role 1 records a real-audio sound photo & shares
        p1.locator("#open-record-sp").click()
        p1.locator("#sp-rec-btn").click()
        p1.wait_for_timeout(350)
        p1.locator("#sp-rec-btn").click()
        expect(p1.locator("#sp-play-preview")).to_be_visible()
        p1.locator("#sp-title").fill("厨房煎鱼声")
        p1.locator("#sp-clue").fill("晚饭前滋滋香")
        p1.locator("#sp-answer").fill("煎鱼")
        p1.locator("#sp-story").fill("奶奶做红烧鱼")
        p1.locator("#sp-submit").click()
        expect(p1.locator("#sound-photo-list")).to_contain_text("厨房煎鱼声")

        # Role 0 plays & guesses -> Role 1 receives non-leaking usage feedback
        p0.get_by_role("button", name="成长").click()
        expect(p0.locator("#sound-photo-list")).to_contain_text("厨房煎鱼声")
        p0.locator("#sound-photo-list .fam-card", has_text="厨房煎鱼声").get_by_role("button", name="猜一猜/揭晓").click()
        p0.locator("#sp-guess-input").fill("煎鱼")
        p0.locator("#sp-guess-submit").click()
        expect(p0.locator("#sp-guess-result")).to_contain_text("煎鱼")
        p0.locator("#close").click()

        p1.reload(wait_until="networkidle")
        p1.get_by_role("button", name="成长").click()
        expect(p1.locator("#usage-feedback-list")).to_contain_text("派上用场啦")
        assert "小满" not in p1.locator("#usage-feedback-list").inner_text()

        # ================================================================
        # C1: 爸爸留时空口袋（情境口袋）-> 小满主动打开、回复 -> 爸爸撤回
        # ================================================================
        p2.get_by_role("button", name="家庭").click()
        p2.locator("#open-create-pocket").click()
        p2.locator("#pocket-recipient").select_option("0")
        p2.locator("#pocket-title").fill("上台加油小口袋")
        p2.locator("#pocket-body").fill("深呼吸，爸爸永远为你鼓掌！")
        p2.locator("#pocket-mode").select_option("situation")
        p2.locator("#pocket-situation").select_option("courage")
        p2.locator("#pocket-submit").click()
        expect(p2.locator("#pocket-sent")).to_contain_text("上台加油小口袋")

        # Role 0 opens situation pocket voluntarily
        p0.get_by_role("button", name="家庭").click()
        expect(p0.locator("#pocket-inbox")).to_contain_text("上台加油小口袋")
        assert "深呼吸" not in p0.locator("#pocket-inbox").inner_text()
        p0.locator("#pocket-inbox").get_by_role("button", name="我需要一点勇气").click()
        expect(p0.locator("#pocket-inbox")).to_contain_text("深呼吸，爸爸永远为你鼓掌！")
        p0.screenshot(path=SHOTS / "c1-390-pocket-opened.png")

        # Sender (Role 2) MUST NOT see "已打开" for situation pocket!
        p2.reload(wait_until="networkidle")
        p2.get_by_role("button", name="家庭").click()
        expect(p2.locator("#pocket-sent")).to_contain_text("已保存封存")
        assert "已打开" not in p2.locator("#pocket-sent").inner_text()

        # ================================================================
        # C2: 盲答默契题 -> 双方同意揭晓 -> 同龄照片 + 跨时空合影双确认 -> 回忆页展示 -> 单侧撤回
        # ================================================================
        p0.locator("#open-create-challenge").click()
        p0.locator("#new-ch-prompt").fill("你小时候最喜欢在哪里玩？")
        p0.locator("#create-ch-submit").click()
        expect(p0.locator("#ch-guess")).to_be_visible()
        p0.locator("#ch-guess").fill("大树下")
        p0.locator("#ch-answer").fill("阳台看星星")
        p0.locator("#ch-consent-reveal").check()
        p0.locator("#ch-save-answer").click()
        expect(p0.locator("#ch-revealed-box")).to_contain_text("你已保存回答")
        # Upload Role 0 photo and wait until it appears in the photo list
        p0.locator("#ch-photo-age").fill("10岁")
        p0.locator("#ch-photo-story").fill("小满在阳台")
        p0.locator("#ch-photo-file").set_input_files(str(png_a))
        p0.locator("#ch-upload-photo").click()
        expect(p0.locator(".fam-photo-card")).to_contain_text("小满在阳台")
        p0.locator("#close").click()

        # Role 1 answers & consents -> revealed! Uploads photo & creates composite
        p1.get_by_role("button", name="家庭").click()
        expect(p1.locator("#challenge-list")).to_contain_text("你小时候最喜欢在哪里玩？")
        p1.locator("#challenge-list").get_by_role("button", name="进入答题 / 合影").first.click()
        assert "阳台看星星" not in p1.locator("#ch-revealed-box").inner_text()
        p1.locator("#ch-guess").fill("操场")
        p1.locator("#ch-answer").fill("老院子槐树下")
        p1.locator("#ch-consent-reveal").check()
        p1.locator("#ch-save-answer").click()
        expect(p1.locator("#ch-revealed-box")).to_contain_text("阳台看星星")

        p1.locator("#ch-photo-age").fill("10岁那年")
        p1.locator("#ch-photo-story").fill("奶奶在老院子")
        p1.locator("#ch-photo-file").set_input_files(str(png_b))
        p1.locator("#ch-upload-photo").click()
        expect(p1.locator("#ch-create-composite")).to_be_visible()
        p1.locator("#ch-create-composite").click()
        expect(p1.locator("#content")).to_contain_text("等待另一位家人确认")
        p1.locator("#close").click()

        # Role 0 consents composite -> appears on Memory tab for Role 0 & 1, NOT Role 2!
        p0.reload(wait_until="networkidle")
        p0.get_by_role("button", name="家庭").click()
        p0.locator("#challenge-list").get_by_role("button", name="进入答题 / 合影").first.click()
        expect(p0.locator("#ch-consent-composite")).to_be_visible()
        p0.locator("#ch-consent-composite").click()
        expect(p0.locator("#content")).to_contain_text("已保存的跨时空合影")
        p0.locator("#close").click()

        p0.get_by_role("button", name="回忆", exact=True).click()
        expect(p0.locator("#memory-composites")).to_contain_text("小满")
        expect(p0.locator("#memory-composites")).to_contain_text("王奶奶")
        p0.screenshot(path=SHOTS / "c2-390-memory-composite.png")

        # Role 2 cannot see pairwise composite
        p2.get_by_role("button", name="回忆", exact=True).click()
        expect(p2.locator("#memory-composites")).to_have_count(0)

        # Single-side revoke by Role 1 removes composite from Role 0 Memory tab!
        p1.get_by_role("button", name="家庭", exact=True).click()
        p1.locator("#challenge-list").get_by_role("button", name="进入答题 / 合影").first.click()
        p1.locator(".fam-photo-card").get_by_role("button", name="撤回我的照片").click()
        p1.get_by_role("button", name="确认").click()
        p0.reload(wait_until="networkidle")
        p0.get_by_role("button", name="回忆", exact=True).click()
        expect(p0.locator("#memory-composites")).to_have_count(0)

        # ================================================================
        # C3 & D1: 家庭词典 + 关怀预览确认 + 安静陪伴模式
        # ================================================================
        p0.get_by_role("button", name="成长").click()
        p0.locator("#open-add-glossary").click()
        p0.locator("#gl-term").fill("小太阳")
        p0.locator("#gl-meaning").fill("小满的小名")
        p0.locator("#gl-submit").click()
        expect(p0.locator("#glossary-list")).to_contain_text("小太阳 = 小满的小名")

        p0.get_by_role("button", name="家庭").click()
        p0.locator("#toggle-quiet-companion").click()
        p0.get_by_role("button", name="小屋").click()
        expect(p0.locator("#home")).to_have_attribute("data-quiet-companion", "true")
        expect(p0.locator("#quiet-mode-banner")).to_be_visible()
        expect(p0.locator("#tools")).to_be_hidden()
        p0.screenshot(path=SHOTS / "d1-390-quiet-companion.png")

        # Exit quiet companion cleanly
        p0.locator("#exit-quiet-btn").click()
        expect(p0.locator("#home")).to_have_attribute("data-quiet-companion", "false")
        expect(p0.locator("#tools")).to_be_visible()

        # Revoke B2 hat share & verify clean reset
        p0.get_by_role("button", name="成长").click()
        p0.locator("#shared-hat-list .hat-card", has_text="小满太阳帽").first.get_by_role("button", name="撤回分享").click()
        p0.get_by_role("button", name="确认").click()
        expect(p0.locator("#shared-hat-list")).not_to_contain_text("太阳帽·奶奶缎带")

        assert not errors, f"Uncaught page errors: {errors}"
        ctx0.close()
        ctx1.close()
        ctx2.close()
        browser.close()
        print("FAMILY UI E2E CHECK PASSED (B2 + B3 + C1 + C2 + C3 + D1)")


if __name__ == "__main__":
    run_suite()
