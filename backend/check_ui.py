"""Browser smoke test for the dedicated local PWA, no real messages."""

import subprocess
from contextlib import contextmanager
from pathlib import Path

from playwright.sync_api import sync_playwright

root = Path(__file__).resolve().parents[1]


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
        [str(root / "backend/.venv/Scripts/python.exe"), "-B", "-c", code],
        cwd=root,
        stdout=subprocess.PIPE,
    )
    try:
        yield int(proc.stdout.readline())
    finally:
        proc.terminate()
        proc.wait()


with fixture() as port, sync_playwright() as p:
    browser = p.chromium.launch(channel="msedge", headless=True)
    page = browser.new_page(viewport={"width": 390, "height": 844})
    errors = []
    page.on("pageerror", lambda e: errors.append(str(e)))
    page.goto(f"http://127.0.0.1:{port}/", wait_until="networkidle")
    page.set_default_timeout(4500)
    print("page", page.title(), errors, page.locator("#role").text_content())
    if not (root / "app/icon-192.png").exists():
        icons = browser.new_page()
        art = page.locator("#bun").inner_html()
        for size in (192, 512):
            icons.set_viewport_size({"width": size, "height": size})
            icons.set_content(
                "<style>body{margin:0;background:#ffcd64}svg{width:90%;margin:8% 5%}</style>"
                + art
            )
            icons.screenshot(path=root / f"app/icon-{size}.png")
        icons.close()
        page.reload(wait_until="networkidle")
    page.screenshot(path=root / "app/mobile.png")
    page.set_viewport_size({"width": 1280, "height": 800})
    page.screenshot(path=root / "app/desktop.png")
    print(page.evaluate("navigator.serviceWorker.controller?.state"))
    print(
        page.evaluate(
            "caches.keys().then(async a=>Promise.all(a.map(async k=>(await(await caches.open(k)).keys()).map(r=>r.url))))"
        )
    )
    from playwright.sync_api import expect

    def button(name):
        page.get_by_role("button", name=name, exact=True).click()

    def switch(index):
        page.locator("#role").click()
        page.locator("#content .option").nth(index).click()
        expect(page.locator("#role")).to_contain_text(["小满", "王奶奶", "爸爸"][index])

    page.set_viewport_size({"width": 360, "height": 720})
    button("声音照片")
    button("教给全家，开始玩")
    expect(page.locator("#bubble")).to_contain_text("小骨头")
    switch(2)
    button("教我本领")
    button("猜错只提示一次")
    button("确认")
    expect(page.locator("#bubble")).to_contain_text("规则")
    switch(1)
    button("声音照片")
    button("猜一猜")
    page.locator("#input").fill("我猜气球")
    button("发送")
    expect(page.locator("#bubble")).to_contain_text("下雨天")
    button("成长")
    expect(page.locator("article")).to_have_count(2)
    button("家庭")
    expect(page.locator("article")).to_have_count(3)
    button("回忆")
    button("写一张回忆卡")
    page.locator("#input").fill("一起种薄荷")
    button("预览")
    button("确认")
    expect(page.locator("article")).to_contain_text("一起种薄荷")
    button("撤回")
    button("确认")
    expect(page.locator("article")).to_contain_text("第一张")
    page.context.set_offline(True)
    page.reload(wait_until="domcontentloaded")
    expect(page.locator("#bun")).to_be_visible()
    assert not errors, errors
    print("PASS family, game, album, offline shell")
    browser.close()
