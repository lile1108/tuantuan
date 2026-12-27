# 反重力任务单

**职责**　微信 ClawBot 接入、独立的 TypeScript 插件、出站进程、离线模拟与真机记录。只写 `bridge/`。接口以 [共用约定](../contracts/README.md) 为准。后端由 Codex 开发。

## M0　与后端并行，先确认接入路径

- 使用 Node.js 24 和 TypeScript。在 `bridge/` 自建依赖清单和锁文件。先用本地测试驱动模拟微信事件，执行 `python contracts/stub.py --serve` 时工作目录为项目根。只用 fixture 中的虚构身份。
- 实现 `normalize → POST /v1/turn → reply / ignore`。在离线驱动中捕获回复，不挂接真实微信。覆盖重复消息、无身份、403、非法响应和超时。
- 使用独立演示环境验证 [腾讯微信插件](https://github.com/Tencent/openclaw-weixin) 和 [OpenClaw 消息钩子](https://docs.openclaw.ai/plugins/hooks/messages)。记录实际验证过的 Node、宿主、微信插件版本，不改个人日常助手配置。

**完成标准**　模拟事件只回复一次。由账号本人授权后，验证一条真实微信文字只进入一次钩子、只得到一次预期回复。没有账号时记录阻塞点，继续离线开发。

## M1　接管私聊，避免串号

- 仅处理白名单内的微信私聊。核实 `accountId`、会话对端和稳定来源消息 ID 的实际来源。不能假定 `senderId` 一定存在，也不把系统随机生成的 ID 当作供应商消息 ID。优先检查 [腾讯入站实现](https://github.com/Tencent/openclaw-weixin/blob/main/src/messaging/inbound.ts)。
- 通过本机私有映射把真实会话转换成 `account_ref + peer_ref`。无身份时不查记忆、不转发；无可靠去重键时只做无副作用的通道探测，禁止跨人发送。公开文档里只记录字段是否存在。
- 验证 `before_dispatch` 在当前版本实际触发。回复用 `{handled:true,text:reply}`，忽略用 `{handled:true}`。错误也显式处理，避免跌回默认 Agent 或双发。禁用无关工具和任意命令执行。若未接管，停止真实消息联调，排查版本或运行模式。
- 有可信语音转写就走 `voice_transcript`。无转写时请对方用文字。敲碗声在亲友之间直接发送，不要求模型听懂。

## M2　主动消息与失败保护

- 单独启动发送进程，默认关闭真实外发。只有明确开启、服务为 demo 模式、收件人路由在白名单且使用真实联调配置时才可尝试。模拟代号永不能映射到真实用户。
- 验证当前插件能否通过 [OpenClaw 消息命令](https://docs.openclaw.ai/cli/message) 或宿主出站能力明确选择渠道、收件人账号和对端。实测前保持关闭。不能使用最近一次发言人的账号代发。
- 只在准备好马上发送时领取一项，遵守失效时间。上报 submitted、rejected、skipped 或 unknown。发送结果不明时只可重报结果，不得重新发送。使用参数数组调用，不把消息拼成 shell 命令。

**完成标准**　模拟出站四种结果分别验证。真人授权测试时记录接收端是否实际可见。通道不支持独立出站时与 Codex 验证「等下次来信」。

## M3　演示保障

提供 `bridge/README.md`、`bridge/STATUS.md`，列出安装、版本、启动、停机、账号解绑、失败恢复和脱敏证据。演练 [三分钟脚本](../docs/04-联调验收.md)，可备份只含虚构内容的录屏。每项区分离线、真机、未验证。
