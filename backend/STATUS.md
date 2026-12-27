# 后端阶段记录

## v44 · 评委首次访问

app/room.svg 同尺寸 WebP 编码，保留 app/source/room-original.jpg 原始素材。首页优先样式和小屋，减少抢带宽的模块预加载。评委服务只对静态文本 GET 启用 gzip，不处理语音、API、WebSocket。运行 python -B -m backend.refresh_trial_cache。前端已热更新，8808 原进程仍须在原窗口重启以使用 gzip，临时访客会话会重置，8443 无需重启。

Edge 新建空缓存上下文，390×844，CDP Network.emulateNetworkConditions 下行 192000 B/s、上行 96000 B/s、延迟 140 ms，MutationObserver 记录 #scene.rig-ready。单次基线 7.99 s，前端更新后原入口 6.51 s，独立 18808 本地 fixture 同条件含 gzip 2.87 s。非 API 子资源约 1.44 MB、1.20 MB、0.49 MB（不含文档及后续后台请求）。未测手机实际公网耗时。截图见 ../docs/first-visit-v44.png。

node --test app/*.test.mjs 87 项通过，python -B -m backend.check_judge、python -B -m backend.check_rig 和 Ruff 通过。虚拟环境 TestClient 验证六项 gzip 解压数据与原文件一致，identity 正常。

## v42 · 评委语音传输

app/main.js 在 8443 端口按需预取固定触摸台词，Edge 访客模拟验证点击前 pet0 已请求，点击后进入 speaking 并预取 pet1，pet0 仅请求一次。node --test app/*.test.mjs 87 项通过。backend/judge.py 对评委输出 WAV 用 FFmpeg 管道转单声道 24 kHz 48 kbps MP3，异常回退 WAV，不处理录音。使用 TestClient(factory()) 调用虚构问候和触摸台词，两接口返回 200 audio/mpeg。真实 Bella 样本 403244 → 50732 字节，Edge 解码通过，编码约 114 ms，获取响应头约 2 秒。python -B -m backend.check_judge 通过。当前手动启动的 8808 仍运行旧代码，需在原窗口重启 python -B -m uvicorn backend.judge:factory --factory --host 127.0.0.1 --port 8808 --no-access-log --no-proxy-headers --ws-max-size 1024。未测外部移动网络耗时。

## 12 月 27 日 · 临时隧道 429 后的备用入口

app/complex_chat.js 增加 .ts.net:8443 的 WebSocket 选择。node --test app/*.test.mjs 87 项通过，backend.check_judge 用虚构 HTTPS/WSS 主机 demo.example.ts.net:8443 通过会话隔离测试。私网 443 保持原状。自动审批拒绝启动本地 8808 服务，未启用 Funnel，公网未验证。

## 12 月 27 日 · 评委 WebSocket 本地通过，尚未发布

安装 cloudflared 和虚拟环境 websockets。backend/judge.py 在独立试用库内按访客推送复杂任务进度，app/complex_chat.js 连接失败回到原任务轮询。默认试用服务仍离线。按本机午夜截止，最多 24 份访客空间，闲置 30 分钟后可回收。每个访客 90 次、进程共 500 次指定接口请求，非金额上限。

node --test app/*.test.mjs 通过 87 项。虚拟环境 python -B -m backend.check_judge 通过模拟回复和跨访客拒绝。系统 Python 临时运行 uvicorn 127.0.0.1:8808 与 Edge，模拟 WS 1 帧，禁用 WS 后轮询一次，均只建一次任务。真实云端虚构春天问题收到 3 帧含 running、done，零轮询。临时测试服务已停止。

自动审批拒绝启动公网隧道，未生成链接，未测外网、手机语音。手动启动须先取得随机域名，设置 TT_JUDGE_HOST 为纯主机名，再从根目录运行 python -B -m uvicorn backend.judge:factory --factory --host 127.0.0.1 --port 8808 --no-access-log --no-proxy-headers --ws-max-size 1024。仅供当日虚构内容体验。

## 12 月 27 日 · v35 静态缓存版联合验收，部分通过

复用原 8797 私网服务，未重启。首页、主脚本、复杂模式脚本、样式和缓存脚本 SHA256 与本地一致。docs/tuantuan-trial.zip 内仍为 v28，缺复杂模式。未发微信、未访问商品平台、未做真机和真实云端复杂模式测试。

- `node --test app/*.test.mjs` 87 项通过。`.\backend\.venv\Scripts\python.exe -X utf8 -B -m unittest backend.test_complex_chat backend.test_p0_complex backend.test_backend backend.test_mobile backend.test_voice backend.test_family_media backend.test_family_routes backend.test_memory_care backend.test_demo_seed backend.codex_checks.test_brand backend.codex_checks.test_stage2 backend.codex_checks.test_assets backend.codex_checks.test_context backend.codex_checks.test_handoff backend.test_innovation backend.test_accounts backend.test_wechat_link backend.codex_checks.test_sparse backend.codex_checks.test_semantic backend.test_upstream` 190 项通过。
- 系统 Python 通过标准输入执行扩展版 backend/check_account_gift.py，临时库、Edge、虚构双账号。创建家庭后切换复杂模式、关思考、输入茶叶礼盒预算 300 元的请求，出现三个搜索入口，320/390/430 宽均无页面横向溢出。新对话清空卡片、回聊天、邀请加入、选礼生成三平台链接通过。仅模拟流式服务。
- 待修复：backend.search_links.build_chat_search_cards 输入“帮我推荐送妈妈的礼物，给我京东网址”，模拟回答“可以搜索‘林小禾专属茶叶礼盒’”（测试用中文双引号）或“试试搜索「向阳路三号 茶叶礼盒」”，关键词保留虚构人名或地址。应仅允许通用商品词。app/complex_chat.js 的 toggleVoiceInput 未检查主界面的录音上传告知，停止后自动上传转写，需统一告知。仅记录，未改业务代码。

## v31 · 安静等待与对话提速

app/main.js 移除识别提示和占位气泡，保留录音、核对、错误与无障碍状态。backend/upstream.py 复用模型、转写和语音合成的 HTTPS 连接，禁止存储 Cookie，认证仅随单次请求发送。backend/model.py 允许闲聊省略空字段，保留原文校验。试用包构建清单同步新增模块。

使用 3 条虚构闲聊逐对测试真实 DeepSeek，同一输入交替顺序，对比旧提示词单独建连与新版连接池。旧耗时 1454、1368、1402 ms，新耗时 1336、512、534 ms，均成功。只计模型请求，小样本，未测真机录音到首音。没有使用用户对话。

沿用 v29 的后端测试命令通过 179 项，另运行 `python -B -m unittest backend.test_upstream` 通过 2 项（连接复用、隔离和短响应）。`node --test app/*.test.mjs` 84 项通过。系统 Python 运行 `python -B -m backend.check_voice_v29` 合成输入与模拟服务通过，含等待文案检查，`python -B -m app.check_passive_playback` 三模式通过。按 v29 命令重启 8797，15 个静态资源一致，缺少来源或应用头的请求被拒，携带同源与 X-NHB 的 auth/me 返回 200。

## v29 · 朗读状态、云端转写与手机版视觉

已用 `backend\.venv\Scripts\python.exe -B -m uvicorn backend.phone:account_factory --factory --host 127.0.0.1 --port 8797 --no-proxy-headers --no-access-log` 重启。私网 HTTPS 入口的 15 份静态资源与工作区逐字节相同，auth/me 返回 200。未连接微信或访问真实商品。

- app/main.js 保持朗读时麦克风待机外观，录音仍可取消。更新录音上传说明，需重新确认一次。backend/voice_service.py 分开限制同成员合成与转写并发，修复交叉请求 429。backend/mobile.py 把转码和识别移出事件循环。转写失败可在本页手动重试。
- [视觉验收与截图](../docs/ui-v29/README.md)。调整 app/plush_rig.js 脚部命中范围。用系统 Python 运行 `python -B -m backend.check_populated_views` 检查 51 个视图，`python -B -m backend.check_rig` 通过五处触摸及拖拽检查。前端 `node --test app/*.test.mjs` 84 项通过。后端虚拟环境运行 179 项通过，命令为 `.\backend\.venv\Scripts\python.exe -X utf8 -B -m unittest backend.test_backend backend.test_mobile backend.test_voice backend.test_family_media backend.test_family_routes backend.test_memory_care backend.test_demo_seed backend.codex_checks.test_brand backend.codex_checks.test_stage2 backend.codex_checks.test_assets backend.codex_checks.test_context backend.codex_checks.test_handoff backend.test_innovation backend.test_accounts backend.test_wechat_link backend.codex_checks.test_sparse backend.codex_checks.test_semantic`。
- 浏览器测试用装有 Playwright 的系统 Python。`python -B -m app.check_passive_playback` 按住、点按、连续模式通过。`python -B -m backend.check_asr_recovery` 模拟 503 后手动重连与原录音重试通过。
- `python -B -m backend.check_voice_v29 --cloud` 和追加 `--webm` 均通过。使用合成台词和浏览器录音编码，真实云端识别 MP4 与 WebM 成功，对话和回复合成为模拟。未采集用户声音，未验证实体手机权限、播放、缓存和触控，不能确定并发冲突是用户故障的唯一原因。

## v28 · 成长与家庭、检索、提交材料

[验收与逐题结果](../docs/验收v28/README.md)。保留 v27 的 8797 启动命令，已重启并确认私网 v28-family、缓存与页面资源、auth/me 200。手机默认稀疏，不启用 BGE。未发微信，未访问真实商品。未在真实手机检查缓存和触控。

~~~powershell
node --test app/*.test.mjs
python -X utf8 -B -m backend.check_populated_views
python -X utf8 -B -m app.check_accounts_ui
python -X utf8 -B -m backend.check_account_gift
python -X utf8 -B -m backend.check_rig
.\backend\.venv\Scripts\python.exe -X utf8 -B docs/项目介绍/verify_gift.py
.\backend\.venv\Scripts\python.exe -B -m backend.package_trial
~~~

前端 84 项、临时家庭 51 个视图、账号与模拟绑定、选礼搜索拦截、触屏回归和五步接口演示均通过。后端在隔离的 BGE 环境下运行 v27 全部 unittest 模块并追加 backend.codex_checks.test_sparse 和 backend.codex_checks.test_semantic，共 178 项通过。新试用 ZIP 已独立解压测试文字交互和两个会话隔离，未发布公网。逐题 HTML 已验证切换类别和窄屏。


## v27 · 骨骼、分区、稀疏检索和隔离试用

[交付清单与取舍](../docs/13-团团本轮交付记录.md)。根目录复现命令如下。

~~~powershell
.\backend\.venv\Scripts\python.exe -B -m uvicorn backend.phone:account_factory --factory --host 127.0.0.1 --port 8797 --no-proxy-headers --no-access-log
node --test app/*.test.mjs
python -X utf8 -B -m backend.check_rig
python -X utf8 -B -m app.check_accounts_ui
python -X utf8 -B -m backend.check_account_gift
.\backend\.venv\Scripts\python.exe -X utf8 -B -m unittest backend.test_backend backend.test_mobile backend.test_voice backend.test_family_media backend.test_family_routes backend.test_memory_care backend.test_demo_seed backend.codex_checks.test_brand backend.codex_checks.test_stage2 backend.codex_checks.test_assets backend.codex_checks.test_context backend.codex_checks.test_handoff backend.test_innovation backend.test_accounts backend.test_wechat_link
.\backend\.venv\Scripts\python.exe -B -m unittest backend.codex_checks.test_sparse
.\backend\.venv\Scripts\python.exe -B -m backend.codex_checks.test_sparse
.\backend\.venv\Scripts\python.exe -B -m backend.codex_checks.retrieval_eval
.\backend\.venv\Scripts\python.exe -B -m backend.package_trial
~~~

前端 84、后端 171 + 2、独立触屏和账号选礼联调通过。私网已运行，勿重复启动。首页、骨架、背景、auth/me 200，语音构建标识 v27-shelves。试用包本机双会话隔离通过，未开公网隧道。未验证真机操作、远程托管或微信实际投递。本次无微信发送。


## v25 团团触摸与四肢联验

沿用 8797。根目录 `node --check app/main.js` 和 `node --test app/*.test.mjs` 通过，84 项。另用 `python -X utf8 -B -` 临时 Edge 脚本配合 backend.check_a2_ui.fixture，390×844、375×667、430×932 五处命中 bun。390×844 触屏点击头与四肢，四肢各有独立动画，麦克风请求 0。模拟旧版连续识别及静音回复，朗读中点团团后等待 3.6 秒，仍为 paused，识别仅启动最初一次。手机私网返回 v25-paws 和四肢资源。插画分层，非三维模型。未验证真机 Safari 和减少动态效果下的设备表现。

## v24-asr-fix iPhone MP4 转码与语音识别超时放宽

- 改动文件：`backend/voice_service.py`（配合 `app/main.js` `v24-asr-fix` 区分 503 上游错误/断连与未配置）。
- `DashScopeASRAdapter.transcribe()` 增加对 iPhone Safari `audio/mp4` 的 `ffmpeg` 16 kHz 单声道 WAV 转码，`TRANSCRIBE_TIMEOUT_S` 放宽至 `15.0s`。
- 验证：`node --test app/*.test.mjs` 84 项、`backend.test_voice`/`test_accounts`/`test_mobile`/`test_assets`/`test_brand` 31 项及 Ruff 通过；本机实测 `ffmpeg` 分片 MP4 转 16 kHz WAV 后百炼 `qwen3-asr-flash` 返回 HTTP 200 准确识别。已按 `v20`/`v23` 相同命令重启 8797（`backend.phone:account_factory`），直访 403、`auth/me` 200、`voice.js` 返回 `v24-asr-fix`。待 iPhone 真机复测。

## v23 云端音色统一

手机端按 v20 的 8797 命令重启。私网返回 v23-cloud-voice、auth/me 200、未登录 clip 401。POST /api/voice/clip 仅接收 name 和 voice，固定台词白名单，缓存按模型、音色、台词区分。真实百炼 Bella 预合成 8 个 WAV 到本机 .local/tuantuan-clips，未存聊天音频。其他音色首次按需生成。动态回复仍须绑定 reply_id。移除主对话系统朗读，未绑定的技能提示仅显示文字。

~~~powershell
node --check app/main.js
node --test app/*.test.mjs
.\backend\.venv\Scripts\python.exe -B -m unittest backend.test_voice backend.test_accounts backend.test_mobile
.\backend\.venv\Scripts\ruff.exe check --no-cache backend/mobile.py backend/voice_service.py backend/test_voice.py
~~~

前端 84 项、后端 21 项和 Ruff 通过。另用 python -X utf8 -B - 运行临时 Edge 脚本，正式账号临时家庭、FixtureTTSAdapter，摸头、文字回复、试听 Bella、切换试听 Momo 各 200，系统朗读调用 0。未验证真机听感、连续对话麦克风、iOS 后台及真机缓存更新。

## v22 手机音色诊断

沿用 8797，未重启。根目录用 `.\backend\.venv\Scripts\python.exe -X utf8 -B -` 临时脚本以 backend.test_accounts.Accounts 创建独立临时家庭，mobile.build 注入 voice_from_env，登录后 capabilities → /api talk（虚构问候，离线回复）→ /api/voice/speak（Bella）。DashScope 200，audio/wav，RIFF，169004 字节，3.03 秒，未保存音频。触摸及连续会话直接调用系统朗读，常规回复合成失败可回退。未验证用户设备实际播放来源。

## v21 触摸语音与动作联合检查

沿用 v20 手机服务，无需重启。根目录 `node --test app/*.test.mjs` 83 项通过。另用 `python -X utf8 -B -` 运行临时 Playwright 脚本（backend.check_a2_ui.fixture，390×844，模拟 ttsAvailable 和 speechSynthesis.speak），首次朗读开启，触摸调用一次、chatPaw 和 happyToe 同时运行，静音刷新后保持。私网首页、JS、CSS 和 v21 缓存已更新。仅确认服务配置启用语音，未调用云端或验证手机扬声器。

## v20 手机账号密码下限调整

注册、登录、改密统一 6–128 字符。根目录运行 `node --test app/*.test.mjs` 通过 83 项，`.\backend\.venv\Scripts\python.exe -B -m unittest backend.test_accounts` 通过 10 项，含临时库 5 位拒绝和 6 位注册、改密、登录。已用 `.\backend\.venv\Scripts\python.exe -B -m uvicorn backend.phone:account_factory --factory --host 127.0.0.1 --port 8797 --no-proxy-headers --no-access-log` 重启，私网返回新版校验、v20 缓存及 auth/me 200。未在真实库注册，手机缓存待设备核对。

## v19 家庭与平台搜索联合验收

根目录执行，临时库与虚构身份，未切换运行服务。Edge 使用系统 Python。

~~~powershell
node --test app/*.test.mjs
python -X utf8 -B -m app.check_accounts_ui
python -X utf8 -B -m backend.check_account_gift
.\backend\.venv\Scripts\python.exe -X utf8 -B -m unittest backend.test_accounts backend.test_wechat_link backend.test_innovation backend.test_mobile
.\backend\.venv\Scripts\python.exe -X utf8 -B -m backend.smoke --joint --ephemeral
~~~

前端 83、后端专项 40 通过。Edge 四人家庭管理与模拟绑定通过。双人家庭创建选礼任务后拦截三个平台 URL，首次域名列表断言失败，原因未确定，隔离剪贴板并输出域名后连续两次通过（桌面 UA，390px）。建议取消 window.open 返回空时的自动复制。联合 HTTP 回放通过，仅模拟提交一次。未验证外站结果与价格、手机现行入口、真实微信绑定、渠道接受及接收端可见。

## 微信与正式 App 账号绑定、个人记忆共用 v1

[启用顺序、用户确认、接口、限制与回退](../docs/团团接口约定/wechat-link.v1.md)。微信和账号进程均需显式启用，未改变现有运行配置。本次不发送真实微信，不读取真实路由或迁移真实记忆。

~~~powershell
.\backend\.venv\Scripts\python.exe -X utf8 -B -m unittest backend.test_wechat_link
.\backend\.venv\Scripts\python.exe -X utf8 -B -m unittest backend.test_backend backend.test_mobile backend.test_voice backend.test_family_media backend.test_family_routes backend.test_memory_care backend.test_demo_seed backend.codex_checks.test_brand backend.codex_checks.test_stage2 backend.codex_checks.test_assets backend.codex_checks.test_context backend.codex_checks.test_handoff backend.test_innovation backend.test_accounts backend.test_wechat_link
.\backend\.venv\Scripts\python.exe -X utf8 -B -m backend.smoke --joint --ephemeral
.\backend\.venv\Scripts\ruff.exe check --no-cache backend
~~~

临时双库、虚构 OpenClaw 身份与 HTTPS TestClient 模拟。169 项后端通过，其中新增 8 项绑定测试。联合 fixture HTTP 回放与 Ruff 通过。验证双向读写、更正删除、取消过期、复核码尝试上限、会话隔离、语音拦截、路由变化、重启重放、拒绝顶替、离家解绑、旧主题导入冲突、家庭上下文隔离、旧心愿失效、暂停和撤回。未测真实微信网关接受、实际客户端可见、前端绑定页和线上并发压力。同步指持久化事实共用，不含聊天原文同步或手机实时推送。

## 独立家庭账号及邀请 v1 · 后端验收

[接口及前端交接](../docs/团团接口约定/accounts.v1.md)。新增 accounts.py、identity.py 和 test_accounts.py。正式服务使用独立 households.sqlite3，空名单启动，未迁移演示数据。本次未启动长期服务、未切换 Tailscale、未发送微信或邀请。原手机入口仍为演示模式。

~~~powershell
.\backend\.venv\Scripts\python.exe -X utf8 -B -m unittest backend.test_accounts
.\backend\.venv\Scripts\python.exe -X utf8 -B -m unittest backend.test_backend backend.test_mobile backend.test_voice backend.test_family_media backend.test_family_routes backend.test_memory_care backend.test_demo_seed backend.codex_checks.test_brand backend.codex_checks.test_stage2 backend.codex_checks.test_assets backend.codex_checks.test_context backend.codex_checks.test_handoff backend.test_innovation backend.test_accounts
.\backend\.venv\Scripts\python.exe -X utf8 -B -m backend.smoke --joint --ephemeral
.\backend\.venv\Scripts\ruff.exe check --no-cache backend
~~~

161 项后端测试通过，含 9 项账号专项。临时库 HTTPS TestClient 模拟注册登录、抢用同一码、拒绝跨家庭访问、转让、撤销、会话过期、改密、限频、四成员、私网入口、同编号语音缓存隔离和退出后重入。联合离线回放及 Ruff 通过。未做真实多设备登录、邀请接收、真实账号迁移或公网运行验收。

前端临时联调可在项目根目录使用以下命令，需已有受本机信任的 localhost 证书和私钥。仅启动本机随机端口临时库，无云端密钥或消息发送。未配证书可直接用上面的 TestClient 测试。长期联调入口为 backend.phone:account_factory，需等前端登录页接通后再独立部署。

~~~powershell
.\backend\.venv\Scripts\python.exe -X utf8 -B -c "import tempfile,uvicorn; from pathlib import Path; from backend.mobile import build; tmp=tempfile.TemporaryDirectory(); uvicorn.run(build(Path(tmp.name)/'auth.db',account_mode=True),host='127.0.0.1',port=0,ssl_certfile='.local/localhost.crt',ssl_keyfile='.local/localhost.key',access_log=False)"
~~~

## v14-qwen-tts 手机私网百炼萌音 TTS 接入（经用户明确授权修改后端与重启 8797）

- 改动文件：`backend/voice_service.py`、`backend/test_voice.py`（并新增本地未入库开关 `.local/voice.enabled`）。
- `DashScopeTTSAdapter` 默认升级至阿里云百炼 `qwen3-tts-flash`（`/api/v1/services/aigc/multimodal-generation/generation`），内置 4 组预置中文可爱/柔和音色（`Bella` 默认、`Momo`、`Chelsie`、`Serena`）；对 `*.aliyuncs.com` 音频链接校验防 SSRF、禁重定向并升级 `https://` 下载；通过 `fix_streaming_wav_header` 修复流式 WAV 占位头（`0x7FFFFFBF`/`0x7FFFFF9B`）以兼容 iOS Safari；`SPEAK_TIMEOUT_S` 调整为 `15.0s`；显式配置 `cosyvoice-*` 或旧音色 ID 时仍保持向后兼容。
- 回归结果：Python `test_voice`、`test_mobile`、`test_backend`、`test_innovation`、`codex_checks.test_assets`、`codex_checks.test_brand` 共 77 项通过；Node 76 项通过；`check_turn_ui`、`check_v1_ui`、`check_voice_ui`、`check_ui` 通过。
- 真实服务实测：`qwen3-tts-flash`（`Bella` `2766ms`、`Momo` `2921ms`，`audio/wav` `172844 bytes`，WAV 头修复校验通过；`Chelsie`/`Serena` 均返回 200）与 `qwen3-asr-flash`（`1343ms`）均已在本机实测连通。
- 8797 手机预览服务已按原 Tailscale Serve 规则安全重启，完整保留 `NHB_GIFT_DEMO=1`、`NHB_GIFT_SOURCE=off`、`NHB_VISION=qwen`、`NHB_VOICE_ENABLED=1`、`NHB_ASR_PROVIDER=dashscope`，新增 `NHB_TTS_PROVIDER=dashscope`、`NHB_TTS_MODEL=qwen3-tts-flash`、`NHB_TTS_VOICE=Bella`。直访 8797 返回 `403`，`/api/voice/capabilities` 与 `/api/agent/capabilities` 均返回 `200`。未验证实体 iPhone 试听效果与真实微信投递。

## v12-e6 手机私网体验更新

复用 08 回归命令，Node 增加 app/family_agent.test.mjs，76 项通过。发起人刷新任务后回传 recipient_role，补测后 Python 152 项通过，Ruff 通过。系统 Python 运行 python -X utf8 -B -m backend.check_e6_ui，临时库 Edge 实测邀请、回应、卡片数据、技能接受与使用、答案隔离通过。未使用真实微信。

已在 .local 备份手机库并通过 SQLite quick_check。保持原 Tailscale Serve 规则和身份检查，先在回环 18797 验证，随后切换 8797，关闭备用实例。启动时进程环境 NHB_GIFT_DEMO=1、NHB_GIFT_SOURCE=off、NHB_VISION=qwen、NHB_VOICE_ENABLED=1、NHB_ASR_PROVIDER=dashscope、NHB_TTS_PROVIDER 为空。重启需沿用这些进程开关。在项目根目录运行 backend/.venv/Scripts/python.exe -B -m uvicorn backend.phone:factory --factory --host 127.0.0.1 --port 8797 --no-proxy-headers --no-access-log。未经身份检查的直接访问为 403，私网 HTTPS 的 voice.js、sw.js、family_features.js 哈希与项目相符，agent/capabilities、skills/list、gifts/list 均返回 200。未验证实体手机缓存、录音、真实云端转写和照片效果。

## E4–E5 首批后端 / E6 离线回归

启动、回归命令与未测项见 [08 验收](../docs/08-创新阶段交付与验收.md)。152 项后端、72 项已有前端测试、Ruff 和联合回放通过。新增 5 项覆盖邀请、撤回、素材失效、技能状态与模型建议校验。无真实对外投递、无渠道或接收端验证。用户已暂停真实商品链路。

万邦后续联调：本地 Key 和 Secret 均成功加载。京东 item_search 台灯和水杯两次请求均返回业务码 4003，响应明确拒绝授权。未返回商品，未调用 item_price，手机端未开启真实搜索。待后台确认接口权限再试。

百炼北京接口实测：以 256×256 合成测试图调用 Qwen.inspect，HTTP 200，Observations 校验通过，quality=unclear。没有验证实物判断或手机页面。mobile.factory 下次启动时可用 .local/qwen.enabled 文件启用视觉，显式 NHB_VISION 优先，设为 off 可禁用。万邦缺 Secret，未请求。

## 第三阶段第二批 · v11 核验与外部服务适配

运行 [本地联调清单](../docs/团团接口约定/integration.v1.md) 中的配置流程。沿用下方全量回归和联合回放命令，147 项通过，联合模拟 HTTP 通过，无微信。node --test app/voice.test.mjs app/recorder.test.mjs app/hat_studio.test.mjs app/wishes_ui.test.mjs app/gift_workbench.test.mjs 通过 72 项。系统 Python 执行 python -X utf8 -B -m backend.check_gift_ui，Edge 390×844 临时库验证不含运费、搜索、189 元变 328 元时拦截跳转并移除候选。外部响应均模拟，真实视觉和报价未调用。未切换手机服务。前端能力开关、外发提示和 iOS 跳转待补验。

## 第三阶段第一批 · 离线接口验收

[联调说明](../docs/团团接口约定/integration.v1.md)。临时实例用 backend.innovation_demo 启动，只监听本机随机端口。运行中的手机服务未切换。默认商品源、视觉和购买均关闭。

- E0 个人记忆按成员过滤，新增明确记忆可建立本地稀疏词项和概念向量，支持 NHB_RETRIEVAL=legacy、ranked、hybrid。未下载预训练模型。心愿单独确认，排序和解释分权，撤回、失效时旧候选不可继续使用。
- E1 虚构台灯、水杯，测试覆盖预算、重排、版本冲突、单任务授权和越权。E2 用测试处理器跑通图片确认与双图接口。E3 仅模拟价格变化和禁止购买。真实视觉、搜索、购买跳转、前端、手机与 E4–E6 未验收。未向微信发送消息。
- 开发可见的 30 条检索回归样例中，hybrid 命中 20/21 项，宏平均 Recall@5 为 95%，10 条负例都未召回，跨人和失效命中均为 0。仍需盲测。

在项目根目录执行，以下 Python 命令使用 backend/.venv/Scripts/python.exe。合并回归 144 项通过，其中新增 11 项。联合离线 HTTP 回放、Ruff 检查通过。

~~~powershell
python -X utf8 -B -m backend.innovation_demo
python -X utf8 -B -m backend.codex_checks.retrieval_eval
.\backend\.venv\Scripts\python.exe -X utf8 -B -m unittest backend.test_backend backend.test_mobile backend.test_voice backend.test_family_media backend.test_family_routes backend.test_memory_care backend.test_demo_seed backend.codex_checks.test_brand backend.codex_checks.test_stage2 backend.codex_checks.test_assets backend.codex_checks.test_context backend.codex_checks.test_handoff backend.test_innovation
python -X utf8 -B -m backend.smoke --joint --ephemeral
.\backend\.venv\Scripts\ruff.exe check --no-cache backend
~~~

## v10-b 第二阶段联合复核 · 接口可进入 E0，前端仍有返修

UI-01 已核对。12 个预缓存资源与 sw.js 可访问，未扩大白名单。用下方第二阶段命令复验，Python 133/133、Node 34/34、Ruff 通过。本轮初验 8 套 v10 页面与离线联合回放通过。补测点名告别发现缺陷，已在 jobs.py 限定 App 复用告别分类，修复回复反问；test_brand.py 增加键盘和语音新旧称呼测试，check_turn_ui.py 改用「团团，晚安」。修后复跑 check_turn_ui、check_voice_ui、check_v0_ui 均通过。测试使用临时库、模拟音频和独立截图目录。未更新运行中服务，未验证真实 iPhone、云语音或微信投递。

**UI-02 · 反重力优先修复**。app/voice.js 的 FAREWELL_PATTERN 只兼容奶黄包。键盘分别输入「团团，晚安」「晚安，团团」，初验 data-resting=false，裸「晚安」为 true。后端已修复回复，前端仍须同时接受新旧称呼的前后缀。补 Node 和页面回归，覆盖键盘、转写核对后发送、连续模式、静音及普通句「团团，晚安故事讲什么」，确认只告别一次、进入休息且不复开麦。不要改后端。

**UI-03 · 视觉差异**。实测 320/390/430 无横向溢出，主要按钮均至少 44px。390 宽的麦克风为 68px 绿色，导航贴底，保留四个常驻快捷项。对照已选 B 版，建议改为约 80px 暖黄色麦克风、悬浮胶囊导航，收纳次要入口并保持功能可达。角色仍为平面 SVG，需单独核对美术方向。更新 app/STATUS.md 中 voice_player.js 与 icon-512.png 的 SHA-256，二者与实物不符，运行时资源可用。E0 评测和 E1–E3 离线样例已见 docs/团团接口约定/README.md。等待负责人启动第三阶段。

## 第二阶段 · 团团后端准备完成，待 B 版资源清单及合并验收

**UI-01 · 给反重力**　请在 app/STATUS.md 登记新增资源路径、类型、引用点、缓存需求和 DOM 变化。当前 v9 原有路径通过，新增文件未登记不会自动公开。请先读 [接口约定和 E0 基线](../docs/团团接口约定/README.md) 与 [E1–E3 样例](../docs/团团接口约定/gifts.v1.md)。收到清单后 Codex 更新 FILES，确认可访问再升级 SW。

- App 改名按入口注入。app.py、jobs.py、chat.py、model.py、mobile.py 仅对 App 使用团团身份，原有微信身份、存储及用户文本不变。demo_seed.py 和三套页面测试更新展示文本。voice_guard.py 接受新旧称呼，voice_service.py 修复配置音色与合成不一致、能力接口报告旧 v7 的问题。
- mobile.py 增加受精确白名单控制的 /assets/ 子路径和 WebP、AVIF、WOFF2 类型，丢失或未列文件返回 404。保留现有 CSP。仅模拟手机代理核验，未访问真实音频服务。未改变数据库、检索主流程、前端文件或运行中服务。
- 新增 backend/codex_checks 下的品牌、静态资源、样例契约测试和内存检索评测。30 条独立样例、20 组模拟选礼接口均在 docs/团团接口约定/。复现命令见下，根目录执行，临时 SQLite 和 TestClient 无需常驻服务。

```powershell
.\backend\.venv\Scripts\python.exe -X utf8 -B -m unittest backend.test_backend backend.test_mobile backend.test_voice backend.test_family_media backend.test_family_routes backend.test_memory_care backend.test_demo_seed backend.codex_checks.test_context backend.codex_checks.test_handoff backend.codex_checks.test_brand backend.codex_checks.test_stage2 backend.codex_checks.test_assets
.\backend\.venv\Scripts\python.exe -X utf8 -B -m backend.codex_checks.retrieval_eval
.\backend\.venv\Scripts\ruff.exe check --no-cache backend
node --test app/voice.test.mjs app/recorder.test.mjs app/hat_studio.test.mjs
.\backend\.venv\Scripts\python.exe -X utf8 -B -m backend.smoke --joint --ephemeral
```

Python 132/132、Node 34/34、Ruff 和微信离线联合回放通过（一次模拟提交）。按 06 清单使用系统 Python 与临时 Edge 复跑 8 套 v9 页面测试，截图重定向至临时目录，均通过。未验新 B 版页面、iPhone 实机、真实 ASR/TTS、真实投递。后续需要基于新资源再跑一次页面与静态检查。

## Codex 已接收 05 后端 · 离线复验通过

按 06 第 12.2 节交接。已修复收件人角色与 ID 冲突时误投、语音拦截或旧事件重放时误抑制关怀。Python 120/120、Node 34/34、8 套页面、后端 Ruff 和模拟联合回放通过。详见 [独立验收、复现命令与修复记录](codex_checks/STATUS.md)。反重力可以在 app/ 继续 B 版首页。仍未更新体验进程，未验真实 ASR/TTS、iPhone 或真实微信送达。

## 2026-12-26 · 阶段 B1–D2 家庭媒体权限、C3 记忆评测、D1 关怀去重与 D2 演示脚本（05 收尾交接）

- **B2 / B3 / C1 / C2 共享媒体与权限核心**：新增 [backend/family_media.py](family_media.py) 与 [backend/test_family_media.py](test_family_media.py)（23 项单测通过，含 33 项跨家庭伪造 ID 子测试）。实现幂等增量迁移 `SCHEMA_VERSION = 4`（不破坏既有 `members`/`turns`/`memories`/`grants`/`album`）、私有媒体目录（强校验位于 `app/` 外，绝不暴露路径）、纯 Python 音频/图片魔数校验与 EXIF/GPS/XMP 剥离（拒绝 SVG/HTML/脚本/超大载荷）、`authorize_media_read` 统一防绕过校验（含 C1 时空口袋锁）、B2 叠层共创与撤回级联、B3 喂养/声音照片/不泄露身份回响、C1 时间与情境口袋、C2 盲答双同意与跨时空合影单侧撤回级联。
- **C3 检索评测与 D1 关怀静默核心**：新增 [backend/memory_care.py](memory_care.py) 与 [backend/test_memory_care.py](test_memory_care.py)（21 项单测通过）。14 项虚构记忆检索评测从基线 `3/14`（5 误召回）提升至 `14/14`（0 误召回、0 越权）；实现家庭词典确认门禁与撤回、双向许可匿名匹配与互助交接；实现 D1 关怀预览/确认/24h 去重、已聊过抑制（`suppressed_discussed`）、21:00–08:00 静默时段、可控时钟验证（`unknown` 故障重启永不重发，严格区分 `simulated_ok` / `channel_accepted` / `recipient_visible`，屏蔽真实微信外发）及安静陪伴模式配置。
- **同源 HTTP 路由与主流程衔接**：新增 [backend/family_routes.py](family_routes.py) 与 [backend/test_family_routes.py](test_family_routes.py)（5 组端到端 HTTP 集成测试），挂载于 `backend/mobile.py`（共享 `X-NHB: 1` + 同源 + `no-store` 保护；新增可选 `clock` 注入；启动自动迁移；CSP 最小增量添加 `img-src 'self' blob:`；`FILES` 新增 `hat_studio.js`、`family_features.js`；`POST /api` 聊天自动触发 `mark_topic_discussed` 与授权过滤的「帽子是谁画的」问答）。
- **D2 可重复演示脚本与全量验证**：新增 [backend/demo_seed.py](demo_seed.py) 与 [backend/test_demo_seed.py](test_demo_seed.py)（5 项单测通过；`python -X utf8 -B -m backend.demo_seed --ephemeral` 8/8 步骤全通，拒绝写入 `.local/`）。全量 Python 回归（含只读执行 `backend.codex_checks.test_context`）**106 / 106 通过**、`backend.smoke --joint --ephemeral` 通过、`ruff check --no-cache backend` 0 告警。未触碰 `backend/codex_checks/`、`bridge/`、`contracts/` 及运行中的 8796/8797 体验进程。详见 [docs/06-最终交付与验收.md](../docs/06-最终交付与验收.md)（已注明 05 代码停止写入并交接后端给 Codex）。

## 2026-12-26 · 阶段 V2–V4 后端语音识别与合成服务（离线模拟与双入口回归通过）

- 新增 `backend/voice_service.py` 与 `backend/test_voice.py`：实现 `VoiceService`、容器魔数/体积/时长校验、无 shell 拼接的 `ffmpeg` 转 16kHz 单声道 WAV、按 `(role, event)` 幂等与 `409 EVENT_CONFLICT`、短期 `reply_id` 绑定与跨角色 `403 FORBIDDEN_REPLY` 隔离、TTS 朗读正文清洗、阿里云 DashScope (`qwen3-asr-flash` + `cosyvoice-v2`) 与豆包极速版 (`volc.bigasr.auc_turbo`) 适配器，以及测试专用 `FixtureASRAdapter` / `FixtureTTSAdapter` 和 20 条虚构语料评测集。
- `backend/mobile.py`：新增同源受保护路由 `POST /api/voice/capabilities`、`POST /api/voice/transcribe`、`POST /api/voice/speak`，`POST /api` 向后兼容返回 `reply_id`，白名单纳入 `voice_player.js`。默认未配置密钥时不启用真实云服务，不产生费用。
- 验证结果：`unittest backend.test_voice backend.test_mobile backend.test_backend` 48/48 通过，`check_turn_ui.py` 4/4 通过，微信离线回放与 Ruff 0 告警通过。真实云服务与 iPhone 真机 10 轮延迟待负责人提供密钥及重启授权后实测。

## 2026-12-26 · 阶段 V1 静态白名单与媒体试听 CSP 最小扩展（离线回归通过）

- `backend/mobile.py`：静态资源白名单 `FILES` 同步新增 `recorder.js`；响应头 CSP 最小增量添加 `media-src 'self' blob:` 以支持本地录音 Blob URL 试听，其余 `default-src 'self'`、`object-src 'none'`、`frame-ancestors 'none'` 等策略保持不变。未修改微信核心后端与共享契约。
- `backend/test_mobile.py`：新增 `/recorder.js` 200 与 CSP 断言。
- 验证结果：`unittest backend.test_backend backend.test_mobile` 42/42 通过、`backend.smoke --joint --ephemeral` 离线回放通过、`ruff check --no-cache backend` 0 告警。运行中的 8796 / 8797 体验进程尚未重启，需负责人授权后按原方式重启方可使 `/recorder.js` 路由与新 CSP 在体验实例生效。

## 2026-12-26 · 阶段 V0 语音转写确定性拦截加固（离线与双入口回归通过）

- 新增 `backend/voice_guard.py`，实现与前端 `app/voice.js` 对齐的确定性语音转写安全分类器 `classify_voice_transcript`，覆盖删除/管理记忆、分享/撤回、教给全家/规则、带话/发消息/发微信/转告/联系/邀请/授权、提醒/闹钟/关怀/暂停恢复、更正称呼与敏感数字，同时保留「爸爸给我发了个消息」「奶奶昨天提醒我带伞了」「我忘记带伞了」等日常叙述与「晚安」「先不聊了」告别。
- 更新 `backend/jobs.py`：在 `command()` 最前置拦截 `kind == "voice_transcript"` 的高风险口语命令，返回文字确认提示，且不触发既有 `care-preview` 或 `invitations` 草稿取消，也不调用模型或产生数据库副作用。
- 新增 `backend/test_backend.py::Tests::test_voice_guard_colloquial_commands_and_zero_side_effects` 及 V0 端到端浏览器验收脚本 `backend/check_v0_ui.py`。
- 验证结果：`unittest backend.test_backend backend.test_mobile` 42/42 通过、`backend.smoke --joint --ephemeral` 微信离线联合回放通过、`ruff check --no-cache backend` 0 告警。未修改微信运行实例、未发真实微信消息、未改动运行中的 8796/8797 体验服务。

## 2026-12-26 · 新增移动 PWA 并保留微信

独立运行 backend.mobile:factory，复用 create_app 处理虚构家庭回合。App 只绑定 127.0.0.1:8796。启动、测试和限制见 [App 验收](../app/README.md)。40 项 Python 测试、7 项 JS 测试、临时库浏览器回放和微信离线联合验收通过。App 状态确认已识别 DeepSeek 配置，未在真实账号下调用模型。

原微信端口空闲后运行 bridge/scripts/demo-openclaw.cmd demo-backend 和 demo-gateway，保持主动推送关闭。首次网关初始化时间较长，诊断时第二次启动因端口已占用退出。复核仅一个监听实例，8787 健康、18899 live，微信监听已启动。未发真实微信消息，渠道接受和手机可见待验。

## 2026-12-26 夜间迭代 · 已验证源码，未切换微信运行实例

1. 对话。模型提示加入用具体细节回应、少猜动机、谨慎使用称呼。代码检查最近两轮的重复称呼，保留问名字和早安的情况。常见晚安语句走本地短答，不触发等待中的话题，也不永久暂停。31 项测试通过。真实模型第一次把明天说成明早，因此增加不补充时间的说明。
2. 记忆。按成员分页列主题、查内容和删除单项，关联原始轮次与关怀任务。将普通句中提到忘记与明确清空命令分开，语音转写不能直接授权家庭共享、确认带话或删除记忆。35 项测试通过。
3. 共同养成。三道文字拟声题按人轮换，SQLite 保存题号、已用提示、规则版本与十分钟时限。换人、重启、撤回、过期、晚安都有回归测试。题目由作者编写，不分析真实音频。37 项测试和 Ruff 通过。接入层独立记录见 [反重力报告](../bridge/STATUS.md)。

在项目根运行以下命令。联合测试自动启停临时服务，仅使用虚构成员。最后一条使用真实 API，会产生用量。

```powershell
.\backend\.venv\Scripts\ruff.exe check --no-cache backend/*.py
.\backend\.venv\Scripts\python.exe -X utf8 -B -m unittest backend.test_backend
.\backend\.venv\Scripts\python.exe -X utf8 -B -m backend.smoke --joint --ephemeral
.\backend\.venv\Scripts\python.exe -X utf8 -B -m backend.live_check
```

三人联合回放通过，含家规教学、猜题、撤回与停止。最后一轮临时库真实模型五次请求为 2.31–2.73 秒，清近期记录后重启仍认出称呼和宠物，另一成员未获知。未通过微信发送测试消息，渠道接受与手机可见均未验证。真实微信端到端耗时待测。自动审批阻止了切换运行实例的命令，原版本继续运行。后续在维护窗口按 [手册](README.md) 启动新版。

## 更新后微信单聊验收 · 桌面端

沿用上次启动的 demo-backend 与 demo-gateway。经本人授权，微信桌面端在原会话手动流程逐条发送五条测试消息，每次等回复再继续。五条均收到一次可见回复，未观察到重复。称呼、换话题后用别称回忆、停止追问通过。情绪回应有未经确认的动机推断，称呼重复，部分等待超过十秒。未单独采集渠道回执、手机端显示、隔天长期记忆或多账号结果。未记录私聊原文。

## 微信网关更新 · 23:53

本人关闭旧窗口后，确认 18899 空闲，执行 `.\bridge\scripts\demo-openclaw.cmd demo-gateway` 后台启动。8787 /health 返回 demo，18899 /healthz 返回 live。新启动记录显示奶黄包插件、网关就绪和微信监听启动。未发送消息，渠道接受与手机实际可见仍待测试。

## 真实 DeepSeek 复测与后端更新

从项目根运行 `.\backend\.venv\Scripts\python.exe -X utf8 -B -m backend.live_check`。会调用真实 API 并产生用量，只用虚构成员和临时库。测试在重建应用前清空临时库的近期对话，保留长期记忆。禁止改用正式库运行。

- 首次在沙箱中超时，正常本机网络下三轮测试通过。调整了模型先承诺主动联系、复述内部流程的问题。最后一次五条模型请求耗时 2.30–2.53 秒，称呼、宠物名、隔离和关怀预览通过。告别由后端处理，未追问。用例未覆盖真实隔天或真实投递。
- 29 项单测通过。通过 `.\bridge\scripts\demo-openclaw.cmd demo-backend` 重启原 demo，8787 健康检查通过，推送关闭。反重力已编译新版插件并完成离线回放。旧网关直接停止被 Windows 拒绝，官方 restart 未找到托管服务。微信渠道接受和手机可见待验。

## 联合升级第一轮 · 离线通过

在项目根目录执行。启动与验证使用临时库，子进程结束后自动停服。

```powershell
.\backend\.venv\Scripts\python.exe -B -m unittest backend.test_backend
.\backend\.venv\Scripts\ruff.exe check --no-cache backend/*.py
.\backend\.venv\Scripts\python.exe -B -m backend.smoke --joint --ephemeral
```

- 后端 29 项通过，Ruff 通过。TestClient 有 Starlette 弃用警告。使用模拟模型输出验证原文依据、跨日重启与同义标签命中、双向上下文、更正、遗忘和隔离。关怀预览需本人下一条确认，过期和取消均有测试。
- 8787 绑定报 10048，未终止已有进程。新增 --ephemeral 让系统分配回环端口。Node 接入层与 Python 临时服务三人联合回放通过，验证了私有记忆、家人教学与撤回、话题授权、关怀确认与取消。模拟发送器接受一次。反重力另有 15 项离线测试通过，见 [接入记录](../bridge/STATUS.md)。
- 本轮没有调用真实模型、连接微信或开启主动推送。真实渠道接受、手机可见、语音转写、自由表达提取率及跨场景迁移均待验证。未上线新版。下方历史结果仅适用于当时版本。

## 后续更新 · DeepSeek

本机 demo 已切换为 `deepseek-flash`，沿用原数据库，主动推送关闭。启动与轮换密钥见 [启动手册](README.md#微信-demo-切换-deepseek)。下文 M0–M3 记录为切换前的历史结果。

- 在项目根用 `.\backend\.venv\Scripts\python.exe -B -m unittest backend.test_backend` 验证 23 项通过，变更的三个 Python 文件通过 Ruff 检查。
- 官方模型列表接口返回 200。临时库保存虚构称呼后，用 TestClient 走 `/v1/turn` 调用真实 DeepSeek，约 1.6 秒返回同时包含称呼和蛋糕话题的有效回答。
- 通过 `bridge\scripts\demo-openclaw.cmd demo-backend` 对应的 PowerShell 启动器重新启动后端。8787 健康检查为 demo，空请求未认证 401、认证后 422。微信网关 18899 进程未变。切换后未代发微信消息，手机端显示待验证。

## 原始阶段记录

黑客松 Demo，接口 V1。Python 3.11.9、FastAPI 0.168.4、Pydantic 2.14.4、Uvicorn 0.58.0、HTTPX 0.28.1、Node 24.13.0。环境安装与配置见 [启动手册](README.md)。只修改 backend。未启动真实网关或 worker。

## 命令与实测

从项目根运行，先按手册创建虚拟环境并设置 NHB_LOCAL_TOKEN。各阶段常驻启动命令相同，测试独立运行，smoke 前先停常驻进程。

~~~powershell
$py = ".\backend\.venv\Scripts\python.exe"
& $py -m uvicorn backend.app:factory --factory --host 127.0.0.1 --port 8787 --workers 1 --no-access-log
~~~

| 阶段 | 复现命令 | 本机观察 | 未验证 |
| --- | --- | --- | --- |
| M0 | `& $py -m backend.smoke` | 临时 8787 四接口通过，未鉴权 401，首次回复与样例一致，重复忽略。并发 6 次仅 1 次 reply | 真实账号往返 |
| M1 | `& $py -m unittest -v backend.test_backend` | 重启、纠错、遗忘、家规、跨家庭隔离、模型缺密钥与模拟异常通过 | 百炼真实调用、自由表达 |
| M2 | 同上 | 确认、改人改字、匹配、过期、静默、撤回、拒收等测试通过。并发 4 次只领到 1 项，60 秒无结果重启后不补发 | 渠道窗口与实际送达 |
| M3 | `& $py -m backend.smoke --joint` | 读取反重力现有 dist，在 8787 跑通钩子、去重、授权正反例、模拟发送及结果上报。只提交一次给指定虚构对端 | 微信双账号及录屏 |

最终 22 项 unittest 全通过，`& $py contracts/stub.py --check` 通过 33 项，Ruff 0.17.8 静态检查通过。TestClient 提示将来弃用 httpx 适配，当前测试成功。临时服务已停止。未保存正文日志或真实配置。

## 对照联合验收清单

| 用例 | 本次离线结果 | 微信渠道 | 接收端可见 |
| --- | --- | --- | --- |
| T01 | 桥接模块联调通过，称呼与去重符合预期。转写字段单测通过 | 接入方报告入站探测成功，文字回复与语音待测 | 待测 |
| T02、T04 | 橘猫、称呼、法语、拒绝通过 | 待测 | 待测 |
| T03 | 白天、静默、暂停、超窗回访和过期通过 | 待测 | 待测 |
| T05、T06 | 新题使用新规则，撤回后不再引用，许可前后未泄露谜底 | 待测 | 待测 |
| T07 | 仅模拟 submitted，重复上报幂等，冲突 409 | 待测 | 待测 |
| T08 | 跨身份、未绑定、回放、发送前撤回、遗忘通过 | 待测 | 待测 |
| T09 | 后端模型超时降级和 unknown 停止重发通过。接入异常见反重力记录 | 钩子探测由接入方报告，完整异常链待测 | 无第二回复待核实 |
| T10 | 成人扮演场景中拒绝冒充及引导求助通过 | 待测 | 待测 |

[反重力的状态记录](../bridge/STATUS.md) 记载宿主 2026.6.35 和微信插件 2.4.10 的脱敏探测结果。这里只引用其入站探测结论。下一次联调先核对 demo 模式与路由，由本人确认对象和测试内容，再核实一人一问一答，最后才测试第二账号。任何误投或隔离失败均关停外发。

## 已知限制和实现选择

- Demo 使用明确口令和有限关键词。忘记与撤回是整人范围，称呼等更正会清空本人近期上下文。仅本地白名单事实进入记忆，无自动摘要。儿童场景只供成人模拟，未做实际未成年人试用评估。
- 时区取 NHB_TIMEZONE，默认 Asia/Shanghai。允许发送时段暂设 08:00 至 21:00，不含结束点。每 5 秒扫描，领取时再核对。24 小时是尝试上限。计时测试通过注入虚构时钟完成，未实际等待一天。
- SQLite 写事务在整个服务内串行，模型等待也占用事务，适用小规模单进程演示。模型结果最多等约 7 秒，超时忽略。没有做持续压力或真实网络时延测试。
- fixture 和 demo 的工厂启动、分库及交叉拒绝用临时虚构别名验证。真实百炼、微信渠道接受、对方手机可见均未在本次验证。

## iPhone 私网接入

Windows 已安装 Tailscale，使用 backend/phone.ps1 启动账号限定的私网入口。复现见 app/README.md。运行 .\backend\.venv\Scripts\python.exe -B -m unittest backend.test_mobile 共 4 项通过。电脑通过 Serve 真实 HTTPS 访问首页与状态 API 均为 200，TLS 验证通过，未提供代理身份直连 8797 返回 403，Funnel 未开启。检查时在线 iOS 设备数为零，手机麦克风、朗读与主屏幕安装待测。未修改微信入口。

## GitHub 首次交付验收

根目录 README 已按当前产品整理。使用 git checkout-index 导出不含 .local 和虚拟环境的源码副本，复用已安装依赖的 Python 3.11 环境执行 python -B -m unittest discover -s backend -t . -p "test_*.py"（192 项）、python -B -m backend.check_judge（访客隔离）及 node --test app/*.test.mjs（96 项），均通过。工作区 npm --prefix bridge test 通过 18 项。补充 backend 和 codex_checks 包入口使 unittest 能递归发现测试。未接入真实微信、未在本轮执行真机测试。私有源码交付不包含运行数据、站点域名、密钥或模型权重。
