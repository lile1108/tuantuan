"""End-to-end Playwright check for Formal Family Accounts, Invites, Management & WeChat Link.

Run from the repository root:
    python -B -m app.check_accounts_ui

Uses temporary SQLite databases, synthetic accounts, synthetic OpenClaw identities, and a
per-context HTTPS TestClient bridge (no network, no .local/ access, no real WeChat or LLM).
"""

from __future__ import annotations

import re
import secrets
import tempfile
from pathlib import Path
from urllib.parse import urlsplit

from fastapi.testclient import TestClient
from playwright.sync_api import expect, sync_playwright

from backend import app as wx_app
from backend import mobile

ORIGIN = "https://127.0.0.1"
PASS = "synthetic-warm-kettle-2026"


class Bridge:
    def __init__(self, asgi_app):
        self.client = TestClient(asgi_app, base_url=ORIGIN)

    def close(self):
        self.client.close()

    def attach(self, context):
        def handle(route):
            req = route.request
            parsed = urlsplit(req.url)
            target = parsed.path + (f"?{parsed.query}" if parsed.query else "")
            headers = {}
            for k, v in req.headers.items():
                kl = k.lower()
                if kl in ("host", "content-length", "cookie"):
                    continue
                headers[k] = v
            if req.method == "POST":
                headers["Origin"] = ORIGIN
            raw_body = req.post_data_buffer or b""
            resp = self.client.request(req.method, target, headers=headers, content=raw_body)
            resp_headers = {
                k: v for k, v in resp.headers.items() if k.lower() not in ("set-cookie", "content-encoding", "content-length")
            }
            route.fulfill(status=resp.status_code, headers=resp_headers, body=resp.content)

        context.route(f"{ORIGIN}/**", handle)


def register_via_ui(page, username, display, password=PASS):
    page.goto(f"{ORIGIN}/?mode=account", wait_until="networkidle")
    expect(page.locator("#auth-tab-register")).to_be_visible()
    page.locator("#auth-tab-register").click()
    page.locator("#auth-username").fill(username)
    page.locator("#auth-display").fill(display)
    page.locator("#auth-password").fill(password)
    page.locator("#auth-password-confirm").fill(password)
    page.locator("#auth-submit-btn").click()


def check_no_overflow(page, label):
    ok = page.evaluate("() => document.documentElement.scrollWidth <= window.innerWidth + 1")
    assert ok, f"Horizontal overflow detected at {label}"


def main():
    tmpdir = tempfile.TemporaryDirectory()
    shots = Path(tmpdir.name) / "shots"
    shots.mkdir(exist_ok=True)
    with tempfile.TemporaryDirectory() as tmp:
        db_path = Path(tmp) / "households.sqlite3"
        wx_db_path = Path(tmp) / "wx.sqlite3"
        now = [1760000000.0]
        asgi = mobile.build(
            db_path, account_mode=True, wechat_enabled=True, clock=lambda: now[0]
        )
        wx_token = secrets.token_hex(16)
        wx_client = TestClient(
            wx_app.create_app(wx_db_path, wx_token, clock=lambda: now[0], link_store=db_path),
            headers={"Authorization": "Bearer " + wx_token},
        )
        bridges = []
        errors = []
        try:
            with sync_playwright() as pw:
                browser = pw.chromium.launch(channel="msedge")

                def new_user_page(width=390, height=844):
                    ctx = browser.new_context(viewport={"width": width, "height": height})
                    br = Bridge(asgi)
                    bridges.append(br)
                    br.attach(ctx)
                    pg = ctx.new_page()
                    pg.on("pageerror", lambda e: errors.append(str(e)))
                    return ctx, pg, br

                # 1. Login / Register responsive checks (zero demo leak)
                ctx_a, page_a, _ = new_user_page(390, 844)
                page_a.goto(f"{ORIGIN}/?mode=account", wait_until="networkidle")
                expect(page_a.locator("#auth-gate")).to_be_visible()
                expect(page_a.locator("#home")).to_be_hidden()
                body_text = page_a.locator("#auth-gate").inner_text()
                assert "演示家庭" not in body_text and "小满" not in body_text
                for w, h in [(320, 568), (430, 932), (1280, 800), (390, 844)]:
                    page_a.set_viewport_size({"width": w, "height": h})
                    check_no_overflow(page_a, f"login-{w}")
                page_a.screenshot(path=shots / "auth-390-login.png")

                page_a.locator("#auth-tab-register").click()
                page_a.screenshot(path=shots / "auth-390-register.png")

                # 2. Alice registers -> onboarding -> creates family
                page_a.locator("#auth-username").fill("alice.home")
                page_a.locator("#auth-display").fill("Alice")
                page_a.locator("#auth-password").fill(PASS)
                page_a.locator("#auth-password-confirm").fill(PASS)
                page_a.locator("#auth-submit-btn").click()

                expect(page_a.locator("#create-family-name")).to_be_visible()
                check_no_overflow(page_a, "onboard-390")
                page_a.screenshot(path=shots / "auth-390-onboard.png")

                page_a.locator("#create-family-name").fill("春天之家")
                page_a.locator("#create-family-submit").click()

                expect(page_a.locator("#home")).to_be_visible()
                expect(page_a.locator("#role")).to_contain_text("Alice")
                assert "王奶奶" not in page_a.locator("#shell").inner_text()

                # 3. Alice opens Family tab and generates single-use invite code
                page_a.locator("nav button").nth(2).click()
                expect(page_a.locator(".desk-people")).to_be_visible()
                expect(page_a.locator("#acct-create-invite-btn")).to_be_visible()
                page_a.locator("#acct-create-invite-btn").click()
                expect(page_a.locator("#acct-invite-once")).to_be_visible()
                invite_code = page_a.locator("#acct-invite-once code").inner_text().strip()
                assert 40 <= len(invite_code) <= 64, invite_code
                check_no_overflow(page_a, "family-admin-390")
                page_a.locator("#acct-invite-once").scroll_into_view_if_needed()
                page_a.evaluate("() => { const n = document.getElementById('notice'); if (n) n.hidden = true; }")
                page_a.screenshot(path=shots / "auth-390-family-admin.png")

                # 4. Bob registers -> previews invite (no roster!) -> confirms -> joins
                ctx_b, page_b, _ = new_user_page(390, 844)
                register_via_ui(page_b, "bob.home", "Bob")
                expect(page_b.locator("#onboard-tab-join")).to_be_visible()
                page_b.locator("#onboard-tab-join").click()
                page_b.locator("#join-invite-code").fill(invite_code)
                page_b.locator("#invite-preview-btn").click()
                expect(page_b.locator("#invite-preview-card")).to_be_visible()
                expect(page_b.locator("#invite-preview-card")).to_contain_text("春天之家")
                assert "Alice" not in page_b.locator("#invite-preview-card").inner_text()
                expect(page_b.locator("#invite-join-submit")).to_be_disabled()
                page_b.screenshot(path=shots / "auth-390-invite-preview.png")
                page_b.locator("#invite-join-confirmed").check()
                expect(page_b.locator("#invite-join-submit")).to_be_enabled()
                page_b.locator("#invite-join-submit").click()
                expect(page_b.locator("#home")).to_be_visible()
                expect(page_b.locator("#role")).to_contain_text("Bob")

                # 5. Carol & Daria join -> 4 members (role=3 works!)
                for expected_count, (uname, disp) in enumerate([("carol.home", "Carol"), ("daria.home", "Daria")], start=2):
                    page_a.get_by_role("button", name="刷新名单").click()
                    expect(page_a.locator("#acct-members-card")).to_contain_text(f"{expected_count}/12 人")
                    expect(page_a.locator("#acct-invite-once")).to_be_hidden()
                    page_a.locator("#acct-create-invite-btn").click()
                    expect(page_a.locator("#acct-invite-once code")).to_be_visible()
                    code = page_a.locator("#acct-invite-once code").inner_text().strip()
                    ctx_x, pg_x, _ = new_user_page(390, 844)
                    register_via_ui(pg_x, uname, disp)
                    pg_x.locator("#onboard-tab-join").click()
                    pg_x.locator("#join-invite-code").fill(code)
                    pg_x.locator("#invite-preview-btn").click()
                    expect(pg_x.locator("#invite-preview-card")).to_be_visible()
                    pg_x.locator("#invite-join-confirmed").check()
                    pg_x.locator("#invite-join-submit").click()
                    expect(pg_x.locator("#home")).to_be_visible()
                    if uname == "carol.home":
                        ctx_c, page_c = ctx_x, pg_x
                    else:
                        ctx_d, page_d = ctx_x, pg_x

                # Daria (role=3) shares a memory card and views Family tab
                page_d.locator("nav button").nth(2).click()
                expect(page_d.locator("#acct-members-card")).to_contain_text("4/12 人")
                expect(page_d.locator("#acct-create-invite-btn")).to_be_hidden()
                page_d.get_by_role("button", name="管理成员").click()
                expect(page_d.locator("#acct-leave-family-btn")).to_be_visible()

                # 6. Alice refreshes, verifies 4/12, transfers admin to Bob
                page_a.locator("nav button").nth(2).click()
                page_a.get_by_role("button", name="刷新名单").click()
                expect(page_a.locator("#acct-members-card")).to_contain_text("4/12 人")
                public_shots = Path(__file__).resolve().parents[1] / "docs" / "ui-v28"
                public_shots.mkdir(exist_ok=True)
                expect(page_a.locator("#acct-invite-once")).to_be_hidden()
                page_a.evaluate("document.querySelector('#notice').hidden = true")
                page_a.screenshot(path=public_shots / "family-admin-390.png")
                page_a.get_by_role("button", name="管理成员").click()
                bob_row = page_a.locator(".acct-member-row", has_text="Bob")
                bob_row.get_by_role("button", name="转让管理权").click()
                expect(page_a.locator("#sheet")).to_be_visible()
                page_a.locator("#sheet").get_by_role("button", name="确认").click()
                expect(page_a.locator("#acct-create-invite-btn")).to_be_hidden()
                expect(page_a.locator("#acct-leave-family-btn")).to_be_visible()

                # 7. Bob opens Account Settings -> stale revision triggers automatic 409 REFRESH_FAMILY sync -> reopens as admin -> WeChat Link flow
                page_b.locator("#role").click()
                expect(page_b.locator("#sheet")).to_be_visible()
                page_b.locator("#sheet").get_by_role("button", name="绑定微信（跨端个人记忆）").click()
                # Automatic 409 REFRESH_FAMILY closes stale modal & refreshes Bob to new admin revision!
                expect(page_b.locator("#sheet")).to_be_hidden()
                page_b.locator("#role").click()
                expect(page_b.locator("#sheet")).to_contain_text("管理员")
                page_b.locator("#sheet").get_by_role("button", name="绑定微信（跨端个人记忆）").click()
                expect(page_b.locator("#wx-start-btn")).to_be_disabled()
                page_b.locator("#wx-start-confirmed").check()
                page_b.locator("#wx-start-btn").click()
                expect(page_b.locator("#wx-command-text")).to_be_visible()
                wx_cmd = page_b.locator("#wx-command-text").inner_text().strip()
                page_b.evaluate("() => { const n = document.getElementById('notice'); if (n) n.hidden = true; }")
                page_b.screenshot(path=shots / "auth-390-wechat-link.png")

                # Simulate synthetic OpenClaw WeChat private message returning 8-digit proof
                member_wx = mobile.MEMBERS[0]
                wx_resp = wx_client.post(
                    "/v1/turn",
                    json={
                        "account_ref": member_wx["account_ref"],
                        "peer_ref": member_wx["peer_ref"],
                        "event_id": "evt-wx-pair-ui-1",
                        "kind": "text",
                        "text": wx_cmd,
                    },
                )
                assert wx_resp.status_code == 200, wx_resp.text
                m_proof = re.search(r"复核码 (\d{8})", wx_resp.json()["text"])
                assert m_proof, wx_resp.json()
                proof = m_proof.group(1)

                page_b.locator("#wx-refresh-status-btn").click()
                expect(page_b.locator("#wx-proof-input")).to_be_visible()
                page_b.locator("#wx-proof-input").fill(proof)
                page_b.locator("#wx-proof-confirmed").check()
                page_b.locator("#wx-confirm-btn").click()
                expect(page_b.locator("#wx-linked-status")).to_be_visible()
                page_b.locator("#wx-unlink-btn").click()
                page_b.locator("#sheet").get_by_role("button", name="确认").click()
                expect(page_b.locator("#wx-start-btn")).to_be_visible()
                page_b.locator("#close").click()

                # 8. Bob removes Carol -> Carol receives 401 and returns to login screen (no demo fallback)
                page_b.locator("nav button").nth(2).click()
                expect(page_b.locator("#acct-create-invite-btn")).to_be_visible()
                page_b.get_by_role("button", name="管理成员").click()
                carol_row = page_b.locator(".acct-member-row", has_text="Carol")
                carol_row.get_by_role("button", name="移除").click()
                page_b.locator("#sheet").get_by_role("button", name="确认").click()
                expect(page_b.locator("#acct-members-card")).to_contain_text("3/12 人")

                page_c.locator("nav button").nth(2).click()
                expect(page_c.locator("#auth-gate")).to_be_visible()
                expect(page_c.locator("#auth-tab-login")).to_be_visible()

                # 9. Daria receives 409 REFRESH_FAMILY after Carol removal -> refreshes cleanly -> leaves family
                page_d.locator("#acct-leave-family-btn").click()
                page_d.locator("#sheet").get_by_role("button", name="确认").click()
                expect(page_d.locator("#acct-members-card")).to_contain_text("3/12 人")
                page_d.locator("#acct-leave-family-btn").click()
                page_d.locator("#sheet").get_by_role("button", name="确认").click()
                expect(page_d.locator("#auth-gate")).to_be_visible()
                expect(page_d.locator("#auth-tab-login")).to_be_visible()

                # 10. Bob logs out
                page_b.locator("#role").click()
                page_b.locator("#sheet").get_by_role("button", name="退出当前设备").click()
                expect(page_b.locator("#auth-gate")).to_be_visible()

                for ctx in (ctx_a, ctx_b, ctx_c, ctx_d):
                    ctx.close()
                browser.close()
        finally:
            for br in bridges:
                br.close()
            wx_client.close()
        assert not errors, f"Page errors: {errors}"
        print("PASS formal accounts, onboarding, invites, 4-member family mgmt, transfer, remove, leave, logout & wechat link UI")


if __name__ == "__main__":
    main()
