"""Run the actual mobile page against synthetic upstream responses."""

import subprocess
import tempfile
from pathlib import Path

from playwright.sync_api import expect, sync_playwright

from backend.check_family_ui import ROOT, switch_to_role

SERVER = """
import sys,uvicorn
from pathlib import Path
from backend.mobile import build
from backend import live_providers as lp
def fake(host,path,*args):
    if "item_search" in path:
        return {"items":{"item":[{"title":"测试暖光充电式台灯 小底座","num_iid":"123456","price":"189"}]}}
    if "item_price" in path:
        return {"item":[{"sku_id":"123456","price":"328"}]}
    raise ValueError()
lp.request=fake
app=build(Path(sys.argv[1]),catalog=lp.JD("dummy","dummy"))
server=uvicorn.Server(uvicorn.Config(app,host="127.0.0.1",port=0,access_log=False))
sock=server.config.bind_socket()
print(sock.getsockname()[1],flush=True)
server.run(sockets=[sock])
"""


def main():
    with tempfile.TemporaryDirectory() as temp, sync_playwright() as pw:
        proc = subprocess.Popen(
            [
                str(ROOT / "backend/.venv/Scripts/python.exe"),
                "-X",
                "utf8",
                "-B",
                "-c",
                SERVER,
                str(Path(temp) / "test.db"),
            ],
            stdout=subprocess.PIPE,
        )
        try:
            port = int(proc.stdout.readline())
            browser = pw.chromium.launch(channel="msedge", headless=True)
            pg = browser.new_page(viewport={"width": 390, "height": 844})
            pg.set_default_timeout(5000)
            pg.context.route("https://**", lambda route: route.abort())
            pg.goto(f"http://127.0.0.1:{port}/", wait_until="networkidle")
            switch_to_role(pg, 2, "爸爸")
            pg.get_by_role("button", name="家庭").click()
            pg.locator("#open-gift-create-btn").click()
            pg.locator("#gift-create-include-shipping").uncheck()
            pg.locator("#gift-create-submit").click()
            pg.locator("#gift-plan-btn").click()
            card = pg.locator("#gift-candidates-list .gift-cand-card")
            expect(card).to_contain_text("测试暖光")
            with pg.expect_response("**/api/gifts/open") as r:
                card.locator("button").first.click()
            assert r.value.status == 409
            expect(card).to_have_count(0)
            assert len(pg.context.pages) == 1
            print("PASS mobile gift plan and blocked price jump")
            browser.close()
        finally:
            proc.terminate()
            proc.wait()


if __name__ == "__main__":
    main()
