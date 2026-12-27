# 奶黄包微信接入层（bridge）

负责 OpenClaw 微信插件（`@tencent-weixin/openclaw-weixin`）的私聊入站接管、私有身份路由映射、本机 HTTP 转发（`/health`、`/v1/turn`）以及独立出站进程（`/v1/outbox/claim`、`/v1/outbox/{job_id}/result`）。

> 本目录只实现接入与投递逻辑，不包含模型调用与业务后端；业务后端位于 `backend/`，共用协议以 `contracts/README.md` 为准。

## 环境与版本

| 组件 | 当前实测版本 | 说明 |
| --- | --- | --- |
| Node.js | `v24.13.0` | `bridge/` 编译与离线测试通过 |
| npm | `11.6.2` | 锁文件 `bridge/package-lock.json` |
| TypeScript | `5.8.3` | `npm --prefix bridge run build` |
| `@tencent-weixin/openclaw-weixin` | `2.4.10` | 已安装并核对 `src/messaging/inbound.ts` 与 `src/channel.ts` 源码 |
| `openclaw`（独立演示宿主） | `2026.6.35 (c283867)` | 已安装至 `.local/openclaw-demo/runtime`（兼容 Node `v24.13.0`，不改动个人 `~/.openclaw`）。注：`openclaw@2026.12.20` 要求 `Node >=24.16.0`，演示环境锁定 `2026.6.35` |

## 快速安装与离线验证（不连接真实微信）

在项目根目录（`ai—AI`）运行：

```powershell
# 1. 安装依赖（已锁定 package-lock.json）
npm --prefix bridge install --no-audit --no-fund --legacy-peer-deps

# 2. 编译并运行全部离线测试（会自动拉起 python contracts/stub.py --serve 测试真实 HTTP 联调）
npm --prefix bridge test
```

单独运行离线驱动（需先在项目根目录启动 `python contracts/stub.py --serve`）：

```powershell
# 终端 A（项目根目录）
python contracts/stub.py --serve

# 终端 B（项目根目录）
npm --prefix bridge run driver
```

## 独立演示环境接入微信（不改个人日常配置）

**严格隔离原则**：始终通过 `OPENCLAW_STATE_DIR` 将演示网关状态放在 `./.local/openclaw-demo`（已在 `.gitignore` 忽略），禁止修改个人 `~/.openclaw`。

1. **独立演示宿主已就绪**（位于 `.local/openclaw-demo/runtime`，状态目录 `.local/openclaw-demo/state`，已预配置加载 `openclaw-weixin@2.4.10` 与 `naihuangbao-bridge@0.1.0`）：
   ```powershell
   # 检查版本与已启用插件
   powershell -ExecutionPolicy Bypass -File .\bridge\scripts\demo-openclaw.ps1 version
   powershell -ExecutionPolicy Bypass -File .\bridge\scripts\demo-openclaw.ps1 plugins
   ```
2. **本人扫码授权并先以探测模式启动**（`NHB_PROBE_ONLY=true`，仅记录脱敏字段是否存在，不转发业务、不外发）：
   ```powershell
   # 1) 本人扫码登录微信 ClawBot（严禁将二维码或令牌提交仓库）
   powershell -ExecutionPolicy Bypass -File .\bridge\scripts\demo-openclaw.ps1 login

   # 2) 启动探测模式网关
   powershell -ExecutionPolicy Bypass -File .\bridge\scripts\demo-openclaw.ps1 probe
   ```
   - 发一条测试私聊，核实脱敏日志中 `hasAccountId`、`hasConversationId`/`hasFrom`、`hasStableEventId` 均为 `true`，且未触发默认 Agent 补答。
   - **解绑与清理**：`powershell -ExecutionPolicy Bypass -File .\bridge\scripts\demo-openclaw.ps1 unbind`
3. **配置本机私有路由映射**（仅保存在 `./.local/routes.json`，严禁提交仓库）：
   ```json
   {
     "mode": "demo",
     "routes": [
       {
         "account_ref": "demo_acct_1",
         "peer_ref": "demo_peer_1",
         "channel": "openclaw-weixin",
         "account_id": "<本人授权后的真实 accountId>",
         "peer_id": "<真实对端 xxx@im.wechat>"
       }
     ]
   }
   ```
   - `demo` 模式禁止出现任何 `sim_*` 代号；`demo` 模式禁止连接 `8790` 或使用 `fixture-only` 口令。
4. **正式联调后端（8787）**：
   - 确认根目录 `.env` 中 `NHB_MODE=demo`、`NHB_API=http://127.0.0.1:8787`、`NHB_LOCAL_TOKEN=<非 fixture-only 的本地密钥>`、`NHB_ENABLE_PUSH=false`、`NHB_PROBE_ONLY=false`。
   - 先用单账号验证一条文字私聊只进一次 `before_dispatch`、只回一次预期文本。

## 独立出站进程（M2，默认关闭）

- 默认 `NHB_ENABLE_PUSH=false`，执行 `npm --prefix bridge run worker` 会被安全门禁直接拒绝退出。
- 仅在同时满足以下 5 项条件时才允许启动并尝试真实外发：
  1. `NHB_ENABLE_PUSH=true`
  2. `NHB_MODE=demo`
  3. 后端 `GET /health` 返回 `{"ok":true,"mode":"demo"}`
  4. `NHB_API` 为本机回环地址且非 `8790`
  5. `NHB_LOCAL_TOKEN` 非空且非 `fixture-only`，目标路由在白名单且不含 `sim_*`
- 调用方式：`OpenClawCliTransport` 使用 `child_process.execFile` 参数数组（`shell: false`）执行 `openclaw message send --channel openclaw-weixin --account <account_id> --target <peer_id> --message <text>`，绝不把消息正文拼进 shell 命令。
- 结果上报：`submitted` / `rejected` / `skipped` / `unknown`。结果不明或上报超时只重报同一状态，绝不重新发送微信消息。

## 停机、解绑与失败恢复

- **停机**：对独立出站进程与演示网关发送 `Ctrl+C`（`SIGINT` / `SIGTERM`），进程会在当前循环结束后安全退出。
- **立即禁发**：将 `.env` 中 `NHB_ENABLE_PUSH` 改回 `false` 并停止 `worker`，入站对话不受影响，主动邀请退回「等本人下次来信」。
- **账号解绑**：停止演示网关后，删除 `./.local/openclaw-demo` 与 `./.local/routes.json`，并在微信端移除对应 ClawBot 授权。
- **异常恢复**：
  - 后端超时（>12s）：回复固定繁忙提示，不自动重提 `/v1/turn`。
  - 403/401/未映射路由：静默接管 `{ handled: true }`，不暴露内部错误、不跌回默认 Agent。
  - 出站状态 `unknown`：停止该任务，人工核对接收端后再决定是否由真人跟进，严禁自动补发。
