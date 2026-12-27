# 奶黄包 · 移动端演示

浏览器访问 [小屋](http://127.0.0.1:8796/)。如果服务未运行，在项目根目录使用现有 Python 环境启动。

```powershell
.\backend\.venv\Scripts\python.exe -B -m uvicorn backend.mobile:factory --factory --host 127.0.0.1 --port 8796 --no-access-log
```

支持安装的浏览器可点左上角头像，选择「安装到桌面」。安装只添加本机应用入口，仍须运行 Python 服务。断网可打开已缓存的界面，无法同步家庭记录或调用模型。

## 一分钟体验

1. 小满点「教我本领」，选择「声音照片」，确认全家可以使用。
2. 点左上角切到爸爸，教「猜错只提示一次」。
3. 切到王奶奶，点「声音照片」，发「我猜气球」，再发「提示」。看奶黄包能否遵守家人教的规则。
4. 点「成长」查看每个人教的内容，点「回忆」写一张卡。预览并确认后，全家可见。切回发布者可以撤回。
5. 右上角打开朗读。点麦克风，识别完成后核对文字再发送。浏览器不支持时用左侧键盘。见 [语音说明](VOICE.md)。

## 数据边界

仅在本机演示，三个虚构身份都可以自由进入，角色切换不提供真实身份认证。不要输入私聊、真实身份和敏感信息。浏览器的语音识别可能使用网络服务。若本机已有 DeepSeek 配置，普通对话沿用后端上下文规则调用模型，否则使用固定离线规则。演示记录保存在被忽略的 .local/pwa-fixture.sqlite3，与微信数据库分开。共同回忆卡独立于个人记忆和微信授权，请在回忆页单独撤回。角色切换清空本次对话展示，不删除持久化记忆。

不能把这个演示服务直接暴露到公网。真机远程体验前需增加鉴权、按会话绑定成员、HTTPS 和设备授权。微信仍使用原启动脚本与原契约。

## 验收记录

```powershell
.\backend\.venv\Scripts\python.exe -X utf8 -B -m unittest backend.test_backend backend.test_mobile
node --test app/voice.test.mjs
.\backend\.venv\Scripts\python.exe -X utf8 -B -m backend.smoke --joint --ephemeral
python -X utf8 -B backend/check_ui.py
```

本机 40 项 Python 测试、7 项语音和缓存模拟测试、微信离线联合回放通过。最后一条依赖已安装 Playwright 的 Python 和 Edge，使用独立临时库。已检查 390×844 手机视图、1280×800 桌面视图，在 360×720 下通过家庭教学、猜题、回忆分享撤回、离线刷新。仅缓存 8 个静态资源。未验证手机安装、真实录音、语音音色、真实多设备登录或微信新消息投递。


## iPhone 私网入口

电脑与 iPhone 登录同一个 Tailscale 个人账号。用 Safari 访问 Serve 返回的 HTTPS 域名。只使用演示角色，勿输入私人信息。开启语音时允许麦克风和语音识别，识别文字确认后再发送，右上角打开朗读。浏览器语音服务与模型仍可能联网。

首次启动时在项目根执行 .\backend\phone.ps1。脚本在电脑回环地址 8797 创建独立的同账号入口，复用 App 演示库。若已有 Serve 规则，脚本会停下，避免覆盖。电脑睡眠或服务停止时不可对话。

Serve 的后台规则可能在重启后保留。若确认官方 tailscale serve status 仍指向 http://127.0.0.1:8797，仅需从项目根重启本地服务：

```powershell
.\backend\.venv\Scripts\python.exe -B -m uvicorn backend.phone:factory --factory --host 127.0.0.1 --port 8797 --no-proxy-headers --no-access-log
```

此端口仅信任本机反向代理的身份头，不能改成局域网监听。更换 Tailscale 账号或设备域名需重启该进程。停用时确认 443 仍为本项目独占，再运行 tailscale serve --https=443 off。禁止启用 Funnel。
