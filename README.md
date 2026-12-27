# 团团 — 有记忆、有温度的家庭智能体

**一家人共同养大一个 AI 伙伴，每个人都能决定自己的记忆怎样被使用。**

[项目说明书 PDF](docs/项目介绍/团团-有记忆有温度的家庭智能体.pdf) · [快速启动](#快速启动) · [三分钟体验](#三分钟体验) · [技术架构](#技术架构) · [开发与测试](#开发与测试)

> 微派「我爱你」黑客松作品。仓库内的“奶黄包”、`NHB` 和 `naihuangbao` 是早期项目名，部分协议、缓存键和脚本沿用这些名字。

<p align="center">
  <img src="docs/first-visit-v44.png" width="29%" alt="小屋里的团团，可以摸脸、拉手、语音聊天">
  <img src="docs/ui-v30/growth-390.png" width="29%" alt="成长页，管理本领与记忆">
  <img src="docs/ui-v30/family-390.png" width="29%" alt="家庭页，查看家庭活动、留言和选礼">
</p>

## 为什么做团团

我曾经问 AI，“为什么我能听懂我女朋友说的那句‘我不生气’，你却听不懂？”

它的回答大意是，它见过很多人说这句话，却没有经历过我们俩一起经历的事。那一刻我意识到，有时一句回答听起来很有道理，却说不到人心里，缺的可能就是两个人都记得的那段过去。

我想把这个问题放到一个家庭里。奶奶有自己的拿手菜，爸爸有哄孩子睡觉的小游戏，孩子给家里的东西起了只有他们才懂的名字。如果这些经验能一点点留在同一个 AI 伙伴身上，每家的团团就会慢慢有自己的说话习惯和本领。

这里还有一个更难的问题。**一家人怎样共享一个团团，又不用共享所有私聊？** 团团把“自己记住”“允许为某次任务使用”和“主动分享给家人”分开处理。比如，奶奶可以让爸爸选礼时用上她的一条偏好，同时保留说出这条偏好时的整段谈话。

## 快速启动

第一次建议使用独立试用版。它用虚构家庭和本地规则回复，不需要模型密钥、微信账号、云服务器或前端构建工具。试用数据保存在临时目录，停止服务后不保留。请只填写虚构内容。

### Windows PowerShell

准备 Git 和 Python 3.11。私有仓库需要先取得访问权限。

~~~powershell
git clone https://github.com/lile1108/tuantuan.git
cd tuantuan
py -3.11 -m venv backend/.venv
$py = ".\backend\.venv\Scripts\python.exe"
& $py -m pip install -r backend/requirements.txt
& $py -B -m uvicorn backend.trial:factory --factory --host 127.0.0.1 --port 8808 --workers 1 --no-access-log
~~~

### macOS 或 Linux

~~~bash
git clone https://github.com/lile1108/tuantuan.git
cd tuantuan
python3.11 -m venv backend/.venv
source backend/.venv/bin/activate
python -m pip install -r backend/requirements.txt
python -B -m uvicorn backend.trial:factory --factory --host 127.0.0.1 --port 8808 --workers 1 --no-access-log
~~~

浏览器打开 **[http://127.0.0.1:8808/](http://127.0.0.1:8808/)**。看到“小满”和团团的小屋即可开始。用页面左下角的键盘输入文字。按 Ctrl+C 停止。此模式按浏览器 Cookie 分配临时家庭，请用同一浏览器切换角色，用另一个独立浏览器配置文件模拟第二位访客。

> 离线试用用于看交互、成员权限和家庭任务。要体验自由对话、语音识别和角色朗读，请看[接入真实模型与语音](#接入真实模型与语音)。不要直接双击打开 index.html。

## 三分钟体验

| 时间 | 试一试 | 看什么 |
| --- | --- | --- |
| 0:00–0:30 | 在小屋揉脸、拉手、拖动身体再松开 | 手脚、铃铛跟着动，触摸和录音有各自的入口 |
| 0:30–1:00 | 用键盘输入“记住：爱好=画画”，再问“查看记忆” | 切换到爸爸，检查两个成员的记忆是否分开 |
| 1:00–2:30 | 用爸爸的身份进入家庭选礼，给王奶奶选阅读灯。切换到奶奶授权一条偏好，再回爸爸视角刷新 | 对比授权前、授权后和撤回后的候选顺序 |
| 2:30–3:00 | 给家人留一条时空口袋消息，切换到接收者打开 | 查看接收对象、回复和撤回规则 |

完整步骤和演示条件见[演示手册](docs/项目介绍/演示手册.md)。截图来自不同迭代的虚构家庭，具体文案以当前运行版本为准。

## 团团能做什么

### 让一次聊天成为下一次关心的起点

- **小屋互动**　可以打字、按住说话或切换点按录音。角色有独立音色和二维骨骼动画。复杂模式适合需要比较、分步解释和继续追问的问题。
- **个人记忆**　按成员保留称呼、偏好和生活细节。可以查看、更正或忘记。检索时结合近期对话、家庭叫法和相关概念。
- **家庭本领**　把一个方法拆成两到四个问题，自己试跑后邀请家人使用。对方可以暂停、继续或跳题。教方法的人不会自动获得使用者的答案。
- **跨时间陪伴**　用时空口袋留下指定对象的文字或原声。用声音照片、回忆卡和共同绘制的帽子积累家庭作品。

设想奶奶最近学做红烧肉，也愿意让爸爸知道。爸爸正愁周末给孩子做什么，团团可以给他一个开口的理由，“要不要问问你妈，这次她是怎么把糖色炒好的？”我们希望促成的是爸爸主动打来的那通电话。当前实现支持授权话题匹配、指定分享和本领邀请。这段对话是设计示例，未授权的私聊不能自动转述。

### 给奶奶挑一件真的用得上的礼物

爸爸的条件是预算 300 元、能充电、不要夹式。奶奶的床头柜小，希望灯座别占地方。她可以决定这个偏好能否用于这次选礼，以及是否允许解释原因。

| 奶奶的选择 | 爸爸看到的结果 | 背后的规则 |
| --- | --- | --- |
| 尚未授权 | 159 元的大底座按键款排在前面 | 先按爸爸的条件筛选 |
| 仅允许参与排序 | 199 元的小底座款升到第一位 | 可以调整顺序，不返回聊天原文 |
| 撤回授权 | 刷新后旧候选清空，重新筛选时大底座款回到首位 | 旧结果依赖的授权已经失效 |

价格来自模拟目录。选礼页和聊天卡片可提供京东、淘宝、什么值得买的搜索入口。点击后由第三方平台处理搜索，价格与库存以平台为准。项目不代付、不下单。搜索词过滤仍可能遗漏姓名或地址，跳转前请核对关键词。

**任务可以分次完成。** 复杂对话在服务器后台生成，换到其他页面后能回来查看进度。选礼工作台另行保存任务和家人祝福。信息不全时可以补充条件。未来希望在双方许可下，等奶奶下次聊到夜读时自然询问插座位置，再回到爸爸的任务里更新建议。跨多次聊天自主追问和反馈尚未完整实现。

## 技术架构

~~~mermaid
flowchart TD
    P["手机浏览器 PWA"] --> M["FastAPI 手机接口"]
    W["微信 ClawBot"] --> B["TypeScript / OpenClaw 接入层"]
    B --> C["对话与消息接口"]
    M --> C
    M --> F["家庭任务与授权检查"]
    C --> R["成员记忆检索与对话规则"]
    F --> D[("SQLite 分库存储")]
    R --> D
    R --> L["对话模型或离线规则"]
    M --> V["语音识别与合成"]
    M --> J["复杂对话后台任务"]
    J --> L
    J --> D
    J -->|"WebSocket 推送或 HTTP 轮询"| P
~~~

| 层次 | 主要实现 | 职责 |
| --- | --- | --- |
| 移动端 | 原生 JavaScript、HTML、CSS、Canvas、Service Worker | 小屋、成长、家庭、回忆，触摸动画与静态资源缓存 |
| 身份与家庭 | FastAPI、Pydantic、SQLite | 正式账号、建家、邀请、成员权限和授权版本 |
| 记忆检索 | 关键词、中文本地稀疏概念向量、可选 BGE | 先限定成员范围，再查找相关信息，必要时返回空结果 |
| 对话 | DeepSeek、结构化输出校验、离线规则 | 普通聊天、复杂回答、记忆候选和原话依据检查 |
| 家庭协作 | 授权记录、任务依赖、状态与版本检查 | 选礼、技能、共创、留言与撤回 |
| 语音 | MediaRecorder、Web Audio、FFmpeg、云端 ASR/TTS | 采集、兼容性回退、转写、合成和播放 |
| 微信 | TypeScript、OpenClaw、ClawBot | 入站消息转换、身份路由、待发任务领取和投递结果回传 |

### 一条消息怎样被处理

1. **先确认身份。** 正式模式通过服务端会话确定成员及家庭。演示模式允许切换虚构角色，不能用来验证现实身份。
2. **再取相关记忆。** 近期对话帮助理解“上次那个”，家庭词典和本地检索处理不同说法。模型只能看到这次任务可用的资料。
3. **生成与校验。** 模型组织回复并提取候选事实。服务端检查结构、原文依据和权限，处理更正、删除与授权失效。模型不决定谁能查看、转达或接收消息。
4. **持续交付结果。** 复杂问题以事件编号去重，后台任务保存进度。评委端用 WebSocket 订阅对应任务，连接失败后轮询同一个任务，避免重新生成。任务结果保留有时间限制，服务重启后不保证继续运行。

### 为什么默认检索不强制安装向量模型

例如“床头柜放不下”和“底座占地方”没有完全相同的关键词。默认方案用本地概念表和词项权重辅助匹配，适合小规模家庭资料。可选的本机 BGE 编码器用于补充同义改写的候选。

在 [46 道虚构问题开发集](docs/retrieval-v3/README.md) 上，默认方案在 20 道应该留空的问题中全部留空。加入 BGE 后，前五条结果的宏平均召回率从 73.08% 提高到 96.15%，同时有一道无关题取回了记忆。家庭场景里，误用一条记忆也有代价，因此保留轻量默认值。该结果是开发集对比，不能当作线上准确率。

### 录音与朗读

浏览器优先使用 MediaRecorder。在支持的环境中并行保留 PCM 采样，原生录音为空或失败时，可将同一次采样转换成 16 kHz 单声道 WAV。正常情况下只提交一份录音。普通模式可开启转写核对，涉及敏感操作的识别结果需确认。复杂模式先把转写文字放入输入框。

评委版将合成的 WAV 转为 48 kbps MP3，转码不可用时回退原格式。只有固定触摸台词会提前准备。聊天回复和录音不进入 Service Worker 的静态缓存。双录音引擎已有模拟回归，实际表现仍与手机型号、浏览器和授权状态有关。

## 运行模式与数据边界

下表端口为推荐示例。各模式独立启动，两个使用 8808 的服务不能同时绑定同一个地址。

| 场景 | Uvicorn 工厂 | 数据与要求 |
| --- | --- | --- |
| 首次试用 | `backend.trial:factory` | 8808，单进程，虚构家庭、临时数据库、无云模型 |
| 本机开发 | `backend.mobile:factory` | 8796，可切换演示成员，记录在 `.local/pwa-fixture.sqlite3` |
| 正式账号 | `backend.mobile:account_factory` | 需要可信 HTTPS 和同源请求，家庭库为 `.local/households.sqlite3` |
| 私人手机预览 | `backend.phone:account_factory` | 8797，依赖本机 Tailscale Serve 和受信任的身份头 |
| 评委体验 | `backend.judge:factory` | 8808，访客分库、真实模型、限额和临时有效期 |
| 微信后端 | `backend.app:factory` | 8787，另行配置令牌、数据库与消息接入层 |

### 接入真实模型与语音

以下命令以 Windows 为例，从仓库根目录执行。模型服务会产生费用；仅需体验交互时直接使用离线模式。

1. 对话密钥由 `backend.mobile` 和 `backend.judge` 从本机 `.local/deepseek.key` 读取。手动创建该文件，内容只写密钥。评委版启动访客会话时需要它。本机开发版缺少它时使用离线对话。
2. 安装 FFmpeg 并确认 `ffmpeg -version` 可用。语音可使用 `.local/dashscope.key` 或进程环境变量 `DASHSCOPE_API_KEY`。下面的示例假定密钥已单独配置。
3. 在新终端设置需要的开关并启动本机开发版。配置改变后重启对应进程。

~~~powershell
$py = ".\backend\.venv\Scripts\python.exe"
$env:NHB_VOICE_ENABLED = "1"
$env:NHB_ASR_PROVIDER = "dashscope"
$env:NHB_TTS_PROVIDER = "dashscope"
$env:NHB_TTS_VOICE = "Bella"
$env:NHB_GIFT_DEMO = "1"
& $py -B -m uvicorn backend.mobile:factory --factory --host 127.0.0.1 --port 8796 --no-access-log
~~~

打开 [本机开发版](http://127.0.0.1:8796/)。不要把可自由切换身份的本机开发版直接开放到互联网。

| 配置 | 用途 |
| --- | --- |
| `NHB_ASR_MODEL`、`NHB_TTS_MODEL` | 覆盖语音模型。默认 DashScope 识别使用 qwen3-asr-flash，新版合成音色使用 qwen3-tts-flash |
| `NHB_TTS_VOICE` | 默认角色音色，可在支持的音色中切换 |
| `NHB_RETRIEVAL` | 本机移动端检索策略，默认 hybrid，可选 ranked 或 legacy |
| `NHB_BGE_DIR` | 可选本地语义模型目录，需要 NumPy、ONNX Runtime、tokenizers 和匹配的模型文件，见 [semantic.py](backend/semantic.py) |
| `NHB_GIFT_DEMO` | 设为 1 使用模拟商品目录。评委版固定使用演示目录 |
| `NHB_WECHAT_LINKS` | 正式账号微信绑定开关，默认关闭 |
| `TT_JUDGE_HOST` | 评委版允许访问的主机名，使用非标准端口时包含端口，不含协议与路径 |

[环境变量样例](.env.example) 同时包含微信后端的配置。不同启动工厂读取的配置不同，不会自动把样例文件载入进程。

### 评委版部署注意事项

要运行完整评委环境，先安装 WebSocket 支持，配置好模型和语音密钥。下方示例使用本机地址，不会创建公网入口。

~~~powershell
$py = ".\backend\.venv\Scripts\python.exe"
& $py -m pip install websockets
$env:TT_JUDGE_HOST = "127.0.0.1:8808"
& $py -B -m uvicorn backend.judge:factory --factory --host 127.0.0.1 --port 8808 --workers 1 --no-proxy-headers --no-access-log --ws-max-size 1024
~~~

- 外部体验通过独立 HTTPS 反向代理转发至本机 8808。配置实际的 `TT_JUDGE_HOST`，保留 Host、Origin 和 WebSocket 升级头。当前前端针对本机 8808、Tailscale 8443 和临时 Cloudflare 域名选择 WebSocket，其他入口可用轮询。
- 单进程最多保留 24 个临时访客空间。闲置 30 分钟后可回收，重启会清空。当前评委服务按启动日的本地午夜截止，模型和语音等指定接口每访客合计 90 次、进程合计 500 次，包含部分状态与固定语音请求。计数不能代替供应商费用上限。
- 使用独立测试密钥和有限预算。公开入口可能被任何拿到链接的人访问。不要导入真实家庭数据库、微信路由或私人通话。比赛后关闭公网转发。
- 微信桥接层独立运行，详见[接入说明](bridge/README.md)和[接口契约](contracts/README.md)。离线样例不能连接真实微信。模拟回复、渠道接受、接收端看到消息分别验收。

## 开发与测试

前端无需 npm 构建。建议 Node.js 24 和 Python 3.11。以下命令在仓库根目录运行，PowerShell 示例使用项目虚拟环境。

~~~powershell
$py = ".\backend\.venv\Scripts\python.exe"
node --test app/*.test.mjs
& $py -B -m unittest discover -s backend -t . -p "test_*.py"
& $py -B -m backend.check_judge
~~~

微信接入层使用单独的 TypeScript 工程。只运行手机端不需要安装它。

~~~powershell
npm --prefix bridge ci
npm --prefix bridge test
~~~

浏览器回归额外依赖 Playwright 和本机 Microsoft Edge。以下检查使用测试输入，不要求访客提供真实录音。

~~~powershell
& $py -m pip install playwright
& $py -B -m app.check_dual_recorder
& $py -B -m backend.check_rig
~~~

本次整理仓库时，前端 96 项、后端 192 项、桥接层 18 项自动测试通过，评委版 WebSocket 结果读取和跨访客拒绝检查通过。上述结果不等同于真实手机全机型或微信端到端验收。

修改前端静态资源时，同时更新 `app/sw.js` 的缓存版本和对应测试，再执行 `python -B -m backend.refresh_trial_cache` 刷新资源指纹。服务端静态文件采用白名单，新增文件要同步检查 `backend/mobile.py` 和离线缓存清单。

### 主要接口

| 接口 | 用途 |
| --- | --- |
| `POST /api/auth/me` | 确认正式账号会话。试用模式返回 404 并初始化访客 Cookie，前端据此进入演示家庭 |
| `POST /api` | 读取状态、聊天和处理基础操作 |
| `POST /api/voice/capabilities` | 返回语音能力、支持的音色和限制 |
| `POST /api/voice/transcribe` | 上传录音并转写 |
| `POST /api/voice/clip`、`POST /api/voice/speak` | 播放固定台词或朗读与当前成员及事件绑定的回复 |
| `POST /api/complex/jobs` | 创建复杂对话任务 |
| `POST /api/complex/jobs/{status,list,cancel}` | 分别查询进度、恢复任务列表或取消任务 |
| `WS /api/complex/watch` | 评委版订阅当前访客有权读取的任务 |

移动端 POST 使用同源请求和 `X-NHB: 1`。敏感操作还会检查会话及家庭版本。更多字段见[家庭接口约定](docs/团团接口约定/README.md)。

## 代码地图

~~~text
app/                         手机网页与前端测试
  main.js                    页面、导航和对话
  family_features.js         家庭、技能、选礼和账号交互
  plush_rig.js               角色骨骼、触摸与回弹
  recorder.js                录音状态机与 PCM 兜底
  complex_chat.js            复杂对话与进度恢复
backend/                     Python 服务和测试
  mobile.py / trial.py       应用入口与临时访客隔离
  judge.py / phone.py        评委入口与私网入口
  accounts.py / identity.py  账号、会话与成员身份
  knowledge.py / recall.py   记忆检索和存储
  family_agent.py            家庭任务与依赖检查
  gift_planner.py            选礼条件和候选排序
  complex_chat.py            后台生成、恢复与取消
  voice_service.py           识别和合成服务
  codex_checks/              权限、资产及检索回归
bridge/                      微信接入、消息投递和离线测试
contracts/                   HTTP 契约和虚构成员
docs/                        产品、技术方案、实验与演示材料
~~~

## 常见问题

**打开后只能得到固定回复？** 检查启动入口。trial 固定离线。mobile 需要本地对话密钥。云模型超时也可能触发简短兜底回复。

**手机能打开页面，录音却失败？** 先确认 HTTPS、浏览器麦克风权限和语音配置。点“查看诊断”检查录音引擎、采样数量、音频大小和上传状态。零字节表示本地没有生成有效音频。分享诊断前请检查是否含个人信息。

**换个浏览器后家庭不见了？** 评委版通过访客 Cookie 关联临时家庭。隐私窗口、新浏览器、会话过期或服务重启都会影响访问。需要长期保存时使用正式账号环境。

**页面刚更新，手机还在显示旧功能？** 先联网关闭旧页面再重新打开，检查 Service Worker 版本与文件指纹。不要直接清除站点数据，清除 Cookie 会丢失当前试用家庭。

**微信消息是否已经送到？** 渠道接受仅说明发送请求已被接收。真实投递需在接收设备确认。正式账号绑定、主动推送及设备兼容性以单独验收结果为准。

## 进一步阅读

- [项目说明书 Markdown](docs/项目介绍/团团-有记忆有温度的家庭智能体.md) / [可编辑 Word 版本](docs/项目介绍/团团-有记忆有温度的家庭智能体.docx)
- [产品需求 V0.4](docs/01-产品需求.md) / [早期技术方案](docs/02-技术方案.md) / [家庭创新阶段技术方案](docs/07-团团创新阶段技术方案.md)
- [检索实验与取舍](docs/retrieval-v3/README.md) / [演示手册](docs/项目介绍/演示手册.md)
- [手机端说明](app/README.md) / [后端说明](backend/README.md) / [微信桥接](bridge/README.md)

早期文档保留了项目演进过程。启动命令和演示范围优先参考本页与当前代码。

## 贡献与使用

提交变更前请说明涉及的成员、权限、数据流及验证方式。涉及家庭共享时至少验证授权、拒绝、撤回和跨成员隔离。测试请使用虚构资料，提交前检查差异中没有凭据、个人身份、数据库、二维码或原始录音。

当前仓库未指定开源许可证。如需公开分发、二次使用角色素材或接入第三方服务，请先确认相应授权与服务条款。
