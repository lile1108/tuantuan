"""Package an explicit allowlist only. No user data, operational scripts or live config."""

from zipfile import ZIP_DEFLATED, ZipFile

from .mobile import FILES, ROOT

MODULES = ["accounts", "agent_routes", "app", "chat", "complex_chat", "family_agent", "family_media", "family_routes", "gift_planner", "identity", "jobs", "knowledge", "live_providers", "memory_care", "mobile", "model", "recall", "search_links", "semantic", "sound_game", "trial", "upstream", "voice_guard", "voice_service", "wechat_link"]


def package():
    dest = ROOT / "docs" / "tuantuan-trial.zip"
    with ZipFile(dest, "w", compression=ZIP_DEFLATED) as z:
        for module in MODULES:
            name = f"backend/{module}.py"
            z.write(ROOT / name, name)
        for asset in sorted(FILES):
            name = f"app/{asset}"
            raw = (ROOT / name).read_bytes()
            if asset == "index.html":
                raw = raw.replace(
                    'class="wordmark">团团'.encode(), 'class="wordmark">试用版'.encode()
                )
            if asset == "main.js":
                raw = raw.replace(
                    "离线演示 · 可以试试称呼、教本领和声音照片。".encode(),
                    "临时试用 · 仅用虚构内容，勿填隐私。试试「记住：爱好=画画」。".encode(),
                )
                raw = raw.replace(b"readString(SOUND_KEY) !== '0'", b"false")
                raw += """
const trialChat = document.createElement('button');
trialChat.type = 'button';
trialChat.textContent = '跟团团聊聊';
trialChat.className = 'primary';
trialChat.onclick = () => compose();
$('ptt-btn').after(trialChat);
$('ptt-caption').after(element('small','试用版 · 仅限虚构内容，拖动团团试试'));
""".encode()
            if asset == "style.css":
                raw += b"""
#ptt-btn,#type,#ptt-caption,#audio,#mic,#convo,#convo-ctrl,#convo-end{display:none!important}
#talkbar button.primary{min-width:146px}
#tools{bottom:4cqh}
"""
            z.writestr(name, raw)
        for name in ("contracts/fixtures.json", "backend/requirements.txt"):
            z.write(ROOT / name, name)
        z.writestr("backend/__init__.py", "")
        z.writestr(
            "README.md",
            """# 团团临时试用版
Python 3.11+，在解压目录执行
```
pip install -r backend/requirements.txt
python -m uvicorn backend.trial:factory --factory --host 127.0.0.1 --port 8808 --no-access-log
```
打开 http://127.0.0.1:8808/ 。每个浏览器会话一组虚构成员，勿输入个人资料。
Render Web Service 用同一安装命令，启动命令如下。
```
uvicorn backend.trial:factory --factory --host 0.0.0.0 --port $PORT --workers 1 --no-access-log
```
只用于短时演示，无真实微信、云端模型、语音服务或支付。空闲 30 分钟后下一次请求清理，刷新重新进入。不要填入密钥。""",
        )
    print(dest.name, dest.stat().st_size)


if __name__ == "__main__":
    package()

