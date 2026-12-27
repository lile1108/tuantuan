# 奶黄包后端 · 黑客松 Demo

## 12 月 26 日版体验

在维护窗口先关闭本项目旧网关和后端，确认 18899、8787 已空闲。保留原库与登录状态。项目根目录运行 `.\bridge\scripts\demo-openclaw.cmd demo-backend`，确认 8787 的 /health 为 demo 后，在另一终端运行 `.\bridge\scripts\demo-openclaw.cmd demo-gateway`。等待微信监听启动。不要连接样例服务。启动时会自动新增 care_sources 和 sound_rounds 两张表。无需重建数据库。

- 发「查看记忆」列出本人的主题，每页六项。「查看：饮品」显示该项。「忘记：饮品」删该项和关联检索词，清空本人近期上下文，取消同一来源的待发关怀和字面匹配的提醒。独立授权的共享内容用「撤回」处理。单独发「忘记」仍然会清空全部个人记忆，请谨慎使用。
- 两名家庭成员分别发「教给全家：声音照片」「教给全家：猜错只提示一次」。第三人发「来玩声音照片」，用「我猜气球」「提示」「揭晓」体验一轮。可用「换一题」「不玩了」。也可以将提示改为「教给全家：只能提示一个字」。新规则从下一轮起生效。
- 说「我准备睡觉了」只结束本轮。暂停主动联系仍用「暂停主动来信」。

## 升级版体验与限制

从项目根运行 ` .\backend\.venv\Scripts\python.exe -B -m backend.smoke --joint --ephemeral ` 可启动一次三人离线验收。需要已编译的 bridge/dist。服务退出后不会保留虚构数据。正式服务仍使用原端口和下方启动方式，首次启动会增加 search_hints 表，无需重建库。

| 体验 | 虚构输入和预期 |
| --- | --- |
| 长期记忆 | 真实模型可从「我养了一只叫皮蛋的金毛」建议主题和关联词，程序只保存有本轮原文依据的候选。离线可用「记住：宠物名字=皮蛋」「更正：宠物名字=布丁」「还记得宠物名字吗」。同主题覆盖，原有「忘记」会清空本人全部记忆和分享。 |
| 教学 | 「教你：接龙=先拍两下手」只给本人使用。「教给全家：接龙先拍两下手」明确分享给全家，最近五项进入家庭技能。「撤回」会撤掉本人全部分享并取消待发任务。 |
| 家庭联系 | 王奶奶发「允许找话题：织毛衣」，小满发「允许找话题：玩偶毛衣」。王奶奶另发「只允许告诉小满：我会针线活」，小满发「查找话题」才可看到指定原话。授权有效期 24 小时，实际带话仍需独立确认。 |
| 关怀 | 「明天参加接力比赛」可触发时间预览。支持明天、后天和明确的星期几，默认当地 18 点，每人同一预定时刻只建一项。在五分钟内下一条发「确认关心」才入队。「取消关心」取消未发送的关怀。关闭推送时等本人回来，过期即结束。「先不聊了」只结束当前交流，「暂停主动来信」另行暂停。 |

模型输入包含本人最近八轮对话和最多五条个人记忆。涉及共享规则时不保存助手回复，避免撤回后从历史回复再次引入。SQLite 按称呼、主题、连续两字重合与新近程度排序，模型生成的标签只用于个人检索。家庭匹配仅比较授权片段的重合词，可能误配或漏配。尚无向量库、人格自动演化或独立展示后台。

在项目根目录运行以下 PowerShell 命令。后端只读进程环境。Python 3.11，单进程，无需另装 SQLite。仅用成人测试者及虚构内容。

## 安装和离线验收

~~~powershell
python -m venv backend/.venv
$py = ".\backend\.venv\Scripts\python.exe"
& $py -m pip install -r backend/requirements.txt
& $py contracts/stub.py --check
& $py -m unittest -v backend.test_backend
& $py -m backend.smoke
~~~

smoke 独占 8787，自动启停，使用临时库和一次性口令。运行前先停同端口进程。若反重力已按 [接入说明](../bridge/README.md) 编译出 bridge/dist，使用 Node 24 运行两端联合验收。

~~~powershell
& $py -m backend.smoke --joint
~~~

它使用接入层的入站钩子、虚构路由、HTTP 客户端和出站处理器，发送器只记录内存结果。固定虚构时钟从白天开始，生成真实业务任务 ID。每次重新建空库，覆盖正常回复、去重、线索、确认、一次模拟提交和撤销。8790 的 driver 要求预置任务 ID，仅适用于 stub。

## 持续启动与重放

~~~powershell
$py = ".\backend\.venv\Scripts\python.exe"
$env:NHB_MODE = "fixture"
$env:NHB_MODEL_PROVIDER = "fixture"
$env:NHB_ENABLE_PUSH = "false"
$env:NHB_API = "http://127.0.0.1:8787"
$env:NHB_LOCAL_TOKEN = & $py -c "import secrets;print(secrets.token_hex(32))"
$env:NHB_DATABASE = Join-Path $HOME ".nhb/demo.sqlite3"
& $py -m uvicorn backend.app:factory --factory --host 127.0.0.1 --port 8787 --workers 1 --no-access-log
~~~

用 Ctrl+C 停止。初次自动建表并导入 [虚构成员](../contracts/fixtures.json)。虚构库文件名自动加 fixture- 前缀。重启沿用原路径。要从空白重新演示，停止服务后在 fixture 模式执行下面一行，再运行 uvicorn 命令。保留旧库，不重置真机数据。

~~~powershell
$env:NHB_DATABASE = Join-Path $HOME (".nhb/replay-" + [guid]::NewGuid() + ".sqlite3")
~~~

另一终端可执行 `Invoke-RestMethod http://127.0.0.1:8787/health`。联调进程需安全继承相同的 NHB_LOCAL_TOKEN、NHB_MODE、NHB_API、NHB_ENABLE_PUSH。新开终端不会自动继承。不要打印或提交口令。正式后端拒绝空口令与样例口令。字段、错误码、超时按 [接口 V1](../contracts/README.md)。

## 复现对话

每句话用新的 event_id，通过 /v1/turn 从对应成员发入。演示命令使用中文全角冒号。只支持下列受控表达及部分近义说法。

| 成员 | 顺序输入 | 检查 |
| --- | --- | --- |
| 王奶奶 | 以后叫我王老师 → 橘猫叫王主任 → 重启 → 主任迟到了 → 不想聊 | 接续猫的故事，随后安静 |
| 王奶奶 | 我学过法语 → Bonjour → 法语 | 请教并复用问候 |
| 小满 | 球踢进月亮球门会变成星星 → 继续故事 | 复用故事规则 |
| 小满、爸爸、王奶奶 | 小满发「教给全家：声音照片」，爸爸发「教给全家：猜错只提示一次」，再发「教给全家：只能提示一个字」，奶奶发「雨打窗台」 | 组合新规则 |
| 王奶奶、小满 | 双方分别发「允许找话题：声音」，小满发「查找话题」。奶奶再发「只允许告诉小满：有个爸爸熟悉的声音」，小满发「爸爸的声音照片」 | 匹配许可不透露线索。指定披露后才点名 |
| 王奶奶、小满 | 双方发「允许找话题：法语」，奶奶发「只允许告诉小满：愿意一起练法语」，小满发「查找话题」 | 可请奶奶起法语店名 |
| 王奶奶、小满 | 奶奶发「同意接收邀请」，小满发「带话给王奶奶：出一道声音谜题好吗？」，核对预览后下一条发「确认带话」 | 改人或改字须重发完整预览命令。禁发时等奶奶再发「你好」 |
| 任意成员 | 1分钟后提醒我：交棒顺利吗 → 暂停 → 恢复 | 暂停取消未领取任务，恢复后需重新同意接收邀请 |

预览有效 5 分钟，邀请、匹配和线索许可有效 24 小时，个人提醒从到期起保留 24 小时。撤回或「仅本人可见」保守地撤销本人的全部共享与未发任务，清除近期上下文。「忘记」额外清空本人全部个人记忆。保留去重键，不建共享摘要。已领取消息可能在途，已送出的消息无法保证收回。

## 切换到 demo

[反重力记录](../bridge/STATUS.md) 使用 Node 24.13.0、OpenClaw 2026.6.35、微信插件 2.4.10。依照 [接入手册](../bridge/README.md) 的 login、probe 步骤，由本人授权并核验稳定来源 ID。真实映射仅在接入层。后端另在仓库外的 $HOME/.nhb/members.json 放 UTF-8 数组，仅填双方一致的本地代号。以下为结构示例。

~~~json
[{"family":"home_demo","members":[{"member":"王奶奶","role":"elder","account_ref":"demo_acct_1","peer_ref":"demo_peer_1"}]}]
~~~

停止 fixture，配置新的共享口令。两端分别设置同一组进程环境。绑定变动使用新库，禁止将 sim_ 代号带入 demo。

~~~powershell
$py = ".\backend\.venv\Scripts\python.exe"
$env:NHB_MODE = "demo"
$env:NHB_API = "http://127.0.0.1:8787"
$env:NHB_MEMBERS = Join-Path $HOME ".nhb/members.json"
$env:NHB_DATABASE = Join-Path $HOME ".nhb/demo.sqlite3"
$env:NHB_MODEL_PROVIDER = "fixture"
$env:NHB_ENABLE_PUSH = "false"
$env:NHB_PROBE_ONLY = "false"
$env:NHB_LOCAL_TOKEN = & $py -c "import secrets;print(secrets.token_hex(32))"
& $py -m uvicorn backend.app:factory --factory --host 127.0.0.1 --port 8787 --workers 1 --no-access-log
~~~

确认健康检查为 demo。本人确认测试对象与内容后，接入侧在共享相同配置的终端启动 `powershell -ExecutionPolicy Bypass -File .\bridge\scripts\demo-openclaw.ps1 gateway`。先测单人单条文字。不要将 fixture 服务接入微信。主动投递另行确认后两端才启用 NHB_ENABLE_PUSH=true 并重启，worker 按接入手册运行。禁发需停 worker 并将两端开关恢复 false 后重启。没有独立发送时，仍可在本人主动来信时回复等待中的有效话题。

## 微信 Demo 切换 DeepSeek

在项目根目录运行 `bridge\scripts\demo-openclaw.cmd demo-backend` 时，启动器读取本机的 `.local/demo.env`。使用以下设置，保留原有的成员映射、数据库路径及本地口令。

~~~dotenv
NHB_MODEL_PROVIDER=deepseek
NHB_DEEPSEEK_KEY_FILE=.local/deepseek.key
NHB_ENABLE_PUSH=false
~~~

密钥文件只放一行密钥。它位于被忽略的 `.local/` 内，后端启动时读取。不要打包或分享该目录。轮换密钥时替换文件内容并重启后端即可，微信网关无需重新登录。独立运行时如未设置文件路径，可使用进程变量 `DEEPSEEK_API_KEY`。

后端使用 `deepseek-flash`，关闭思考，要求 JSON 输出。普通对话会向 DeepSeek 发送当前消息、该成员最近最多 8 条输入、个人记忆和获准使用的游戏规则。请使用获授权的演示内容。模型建议不能直接写库、授权或发送邀请。调用超时或输出无法校验时会退回固定短答。

恢复离线规则时将 `NHB_MODEL_PROVIDER` 改为 `fixture` 并重启后端。原有 `qwen` 选项仍使用 `DASHSCOPE_API_KEY` 和 `qwen-plus`。
