# 微信接入层状态记录（bridge/STATUS.md）

最后更新：2026-12-26 00:07  
负责人：反重力（微信接入层）  
边界声明：本轮夜间迭代仅修改 `bridge/`，只用虚构 `sim_*` 数据，未连接微信、未读取 `.local/`、未重启服务或变更环境、未改接口协议和其他目录。

## 0. 夜间迭代记录（分段计时 / 边界回归修复 / 离线性能回放）

### 0.1 做了什么与如何实现
1. **微信延迟排查、脱敏分段计时与可观测边界**（`bridge/src/index.ts`、`bridge/src/inbound.ts`、`bridge/src/client.ts`）：
   - 改用单调时钟 `performance.now()`，在入站脱敏日志 `detail` 中记录 7 项分段耗时（均不含正文、真实账号与令牌）：
     - `corr_wait_ms`：OpenClaw 内部 `message_received → before_dispatch` 等待耗时；
     - `normalize_route_ms`：入站归一化 + 私有路由查找耗时；
     - `backend_headers_ms` / `backend_parse_ms` / `backend_ms`：`POST /v1/turn` 首包响应头、JSON 解析与后端总耗时；
     - `bridge_total_ms` / `bridge_overhead_ms`：桥接总耗时及扣除后端后的纯桥接开销。
   - **不必要等待排查**：确认 `bridge/` 入站热路径无同步磁盘 I/O、无二次排队、无超时重试，纯桥接开销在离线回放中 `p95 = 0.08ms`；`EventDedupeGuard` 增加 `maxEntries = 5000` 上限防止长时运行内存增长。
   - **明确可观测范围**：`bridge/` 可直接观测 `message_received → before_dispatch` 与 `/v1/turn` 往返；**不可直接观测**微信手机到腾讯 iLink 长轮询 `getUpdates` 的上游延迟，以及 `before_dispatch` 返回后 `openclaw-weixin` 调 `sendMessage` 到手机渲染的下游延迟。
2. **边界回归与真实 Bug 修复**（`bridge/src/normalize.ts`、`bridge/src/inbound.ts`、`bridge/src/index.ts`、`bridge/src/test/bridge.test.ts`）：
   - **发现并修复 Bug 1（无转写语音/超长文本重复提示）**：此前 `local_reply` 分支早于 `EventDedupeGuard` 返回，若同一 `event_id` 的无转写语音（`"[语音]"`）或超 2000 字消息被并发/重复投递，会多次回复文字提示。现已将 `eventId` 透传到 `local_reply` 并接入 `EventDedupeGuard` 去重（同 `event_id` 仅提示 1 次，新 `event_id` 仍正常提示）。
   - **发现并修复 Bug 2（空正文语音事件关联键缺失）**：`index.ts` 的 `buildCorrelationKey` 此前在 `content` 为空时直接返回 `null`；现允许在存在 `timestamp` 时仍可关联 `message_received → before_dispatch` 的稳定 `event_id`。
   - **慢请求重放回归**：验证慢请求超时后并发重放、超时后重放均被 `EventDedupeGuard` 静默吸收（`{ handled: true }`），后端仅收到 1 次请求、无双发。
3. **可重复离线性能回放**（`bridge/src/perf.ts`、`bridge/package.json` 新增 `npm --prefix bridge run perf`）：
   - 纯离线运行：90 条三成员虚构正常轮次（模拟 `0ms / 15ms / 35ms` 三档后端延迟）+ 30 条重复事件 + 6 条无转写语音（含 12 条并发/顺序重放）+ 3 条慢超时事件（含 6 条重放），自动校验 `doubleRepliesDetected === 0` 且 `logLeakDetected === false` 并输出分位统计。

### 0.2 测试步骤与实际结果（离线模拟）
在项目根目录依次运行：
```powershell
npm --prefix bridge run typecheck
npm --prefix bridge test
npm --prefix bridge run replay
npm --prefix bridge run perf
```
- `typecheck`：**通过**（0 errors）
- `test`：**18 pass, 0 fail**（3 suites，含新增的无转写语音/超长文本重复提示抑制、分段计时脱敏字段校验、离线性能回放断言）
- `replay`：**通过**（`sim_a/sim_1(小满), sim_b/sim_2(王奶奶), sim_c/sim_3(爸爸); outbox=submitted/rejected/skipped/unknown; timeoutCalls=1; unknownSendAttempts=1`）
- `perf`：**通过**（`backendNormalCalls=90`、`backendTimeoutCalls=3`、`doubleRepliesDetected=0`、`logLeakDetected=false`）：

| 指标（ms） | count | min | avg | p50 | p95 | p99 | max |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `normalize_route_ms` | 90 | 0.00 | 0.01 | 0.01 | 0.03 | 0.24 | 0.24 |
| `backend_headers_ms` | 90 | 0.66 | 25.40 | 29.89 | 48.80 | 53.24 | 53.24 |
| `backend_parse_ms` | 90 | 0.04 | 0.12 | 0.11 | 0.23 | 0.69 | 0.69 |
| `backend_ms` | 90 | 0.71 | 25.52 | 30.10 | 48.98 | 53.59 | 53.59 |
| `bridge_total_ms` | 90 | 0.74 | 25.57 | 30.13 | 49.04 | 53.64 | 53.64 |
| `bridge_overhead_ms` | 90 | 0.02 | 0.05 | 0.04 | 0.08 | 0.51 | 0.51 |
| `duplicate_swallow_ms` | 48 | 0.01 | 0.02 | 0.02 | 0.03 | 0.04 | 0.04 |
| `voice_local_reply_ms` | 6 | 0.01 | 0.03 | 0.01 | 0.12 | 0.12 | 0.12 |

### 0.3 待真机验证项（离线模拟不代替真机送达）
1. 真机微信环境下观察新日志中的 `corr_wait_ms` 与 `backend_ms`，对比手机端体感延迟，分离「后端模型耗时」与「微信通道上下行耗时」。
2. 真机发无转写语音与有转写语音，核实手机端仅收到 1 次对应提示/回复且无默认助手补答。
3. 真机第二测试账号授权后的独立出站投递（分别核实渠道接受 `submitted` 与接收端手机实际可见）。

---

## 0.2 新版更新前检查与网关就绪检查说明（无敏感信息）

### 0.1 本轮编译与离线回放结果
- `npm --prefix bridge run typecheck` → **通过**（0 errors）
- `npm --prefix bridge run build` → **通过**（已生成最新 `bridge/dist/index.js`、`inbound.js`、`normalize.js`、`outbox.js`、`replay.js`）
- `npm --prefix bridge run replay` → **通过**：
  `PASS: 3-member offline replay verified (sim_a/sim_1(小满), sim_b/sim_2(王奶奶), sim_c/sim_3(爸爸); outbox=submitted/rejected/skipped/unknown; timeoutCalls=1; unknownSendAttempts=1).`

### 0.2 `demo-gateway` 加载路径与凭据隔离核对（静态代码核查，未读取 `.local/`）
1. **插件入口与激活路径**：
   - `bridge/package.json` 声明 `"main": "./dist/index.js"` 与 `"openclaw": { "extensions": ["./dist/index.js"] }`，与最新编译产物一致；
   - `bridge/openclaw.plugin.json` 声明 `"id": "naihuangbao-bridge"` 与 `"activation": { "onStartup": true }`，确保网关启动即同步注册 `message_received` 与 `before_dispatch` 钩子。
2. **启动脚本路径与状态隔离**（`bridge/scripts/demo-openclaw.ps1`）：
   - 通过 `$PSScriptRoot\..\..` 解析仓库根，不依赖当前工作目录；
   - 强制锁定 `$env:OPENCLAW_STATE_DIR` 与 `$env:OPENCLAW_CONFIG_PATH` 到独立演示目录，不读写个人 `~/.openclaw`；
   - `demo-gateway` 固定监听独立端口 `18899`，不与个人网关端口冲突。
3. **凭据与数据隔离**：
   - `Import-DemoEnv` 仅将配置注入当前子进程作用域（`Process` 级别），退出即销毁，不打印任何密钥值、账号或路径内容；
   - `bridge/` 代码仅消费本机桥接变量（`NHB_MODE`、`NHB_API`、`NHB_LOCAL_TOKEN`、`NHB_ROUTES`、`NHB_ENABLE_PUSH`、`NHB_PROBE_ONLY`），不读取、不转发、不记录任何模型 API Key；
   - `bridge/src/config.ts` 与 `bridge/src/routes.ts` 强制限制：`NHB_API` 仅允许本机回环地址，`demo` 模式拒绝 `fixture-only` 口令、拒绝 `8790` 端口、拒绝 `sim_*` 代号，默认 `NHB_ENABLE_PUSH=false`。

### 0.3 无敏感信息的网关就绪检查清单（重启后由操作人核对）
待后端（含模型配置）更新并重启完成后，操作人重启 `demo-gateway` 时，按以下 5 项无敏感信息信号确认就绪（严禁在日志或截图中暴露令牌、微信号或正文）：
1. **后端健康检查**：`GET http://127.0.0.1:8787/health` 返回 `{"ok":true,"mode":"demo"}`。
2. **插件启动日志**：网关启动输出包含 `{"event":"plugin_register","status":"ready","detail":{"mode":"demo","probeOnly":false,"routeCount":<正整数>,"hasConfigError":false,"hasRouteError":false}}`。
3. **双插件激活确认**：网关日志出现 `http server listening (... naihuangbao-bridge, openclaw-weixin ...)` 与 `[gateway] ready`。
4. **微信通道监听**：日志出现 `weixin monitor started`，且无持续 `getUpdates` 报错。
5. **首条真机冒烟**：手机发一条受控测试文字，确认仅收到 1 条奶黄包回复、无默认助手双发，且控制台仅记录脱敏事件 `{"event":"turn","status":"replied","http_status":200,...}`。

---

## 0.5 上一轮离线加固摘要（语音 / 去重 / 超时 / 出站）

- **核查并补齐项**：
  1. **语音转写与无转写提示**（`bridge/src/normalize.ts`）：优先提取可信转写（即使原始正文带 `"[语音]"` 占位符也能采用 `voiceTranscript`）；识别空白包裹的 `"[语音]"` 与无转写语音并直接返回本地文字引导，超 2000 字转写不截断、不转发。
  2. **重复事件只回复一次**（`bridge/src/inbound.ts`、`bridge/src/index.ts`）：新增接入层并发/近期去重守卫 `EventDedupeGuard`（按 `account_ref + peer_ref + event_id`），在后端 `{"action":"ignore"}` 之外，同步拦截并发在途重复投递与超时后重复投递。
  3. **慢响应超时不双发**（`bridge/src/inbound.ts`、`bridge/src/client.ts`）：保持 12 秒超时仅返回单条繁忙提示且绝不自动重提 `/v1/turn`；配合 `EventDedupeGuard` 确保慢响应期间及超时后的重复事件均被静默吸收，不双发、不跌回默认 Agent。
  4. **投递结果不明不重试**（`bridge/src/outbox.ts`）：为 `OutboxProcessor` 增加 `sendTimeoutMs` 硬超时保护，发送卡死/异常/含糊一律记为 `unknown`，仅幂等重报 `/result`，绝不重新调用发送器。
  5. **离线自动化测试与三人虚构回放**（`bridge/src/replay.ts`、`bridge/src/test/bridge.test.ts`）：新增 `npm --prefix bridge run replay`，覆盖 `小满 (sim_a/sim_1)`、`王奶奶 (sim_b/sim_2)`、`爸爸 (sim_c/sim_3)` 全部场景及出站 4 种状态。

- **本轮验证命令与实际结果（均为离线模拟，未触碰真机与 `.local/`）**：
  ```powershell
  npm --prefix bridge run typecheck
  # 结果：通过（0 errors）

  npm --prefix bridge test
  # 结果：15 pass, 0 fail（3 suites，含 contracts/stub.py --serve 实测、语音边界、并发/超时去重、卡死出站 unknown 不重试与三人回放）

  npm --prefix bridge run replay
  # 结果：PASS: 3-member offline replay verified (sim_a/sim_1(小满), sim_b/sim_2(王奶奶), sim_c/sim_3(爸爸); outbox=submitted/rejected/skipped/unknown; timeoutCalls=1; unknownSendAttempts=1).

  python contracts/stub.py --check
  # 结果：PASS: 33 local fixture checks. No WeChat or model calls.
  ```

- **当前待真机验证项（未将离线模拟代替真机送达）**：
  1. 真机微信语音输入（有转写走 `voice_transcript` 与无转写提示文字引导）。
  2. 真机多轮记忆 / 后端超时场景下的单条回复与无默认助手补答复核。
  3. 真实第二测试账号授权后的独立出站投递（分别核实「渠道接受 `submitted`」与「接收端手机实际可见」；未授权前保持 `NHB_ENABLE_PUSH=false`）。

---

## 1. 环境与源码核查记录

| 检查项 | 版本 / 结果 | 证据与结论 |
| --- | --- | --- |
| Node.js / npm | `v24.13.0` / `11.6.2` | `bridge/` 编译与 11 项离线测试全部通过 |
| Python | `3.11.9` | `python contracts/stub.py --check` 通过（33/33） |
| `@tencent-weixin/openclaw-weixin` | `2.4.10`（已安装至 `bridge/node_modules`） | 已直接核查 `src/messaging/inbound.ts` 与 `src/channel.ts` 源码 |
| `openclaw` 独立演示宿主 | **`2026.6.35 (c283867)`（已安装并验证）** | 安装于 `.local/openclaw-demo/runtime`（兼容 Node `v24.13.0`）；`plugins list` 已确认 `openclaw-weixin@2.4.10` 与 `naihuangbao-bridge@0.1.0` 均为 `enabled`；已核查 `before_dispatch` 与 `message_received` 源码 |

### `@tencent-weixin/openclaw-weixin@2.4.10` 源码核查关键发现

1. **稳定来源消息 ID（M1 关键）**：`src/messaging/inbound.ts` 中 `MessageSid` 由 `generateId("openclaw-weixin")` **本地随机生成**，不可用作去重键；真实供应商消息 ID（`msg.message_id` / `item.msg_id`）保存在 `MessageSidFull`。`bridge/src/normalize.ts` 已优先提取 `MessageSidFull` 并拒绝 `openclaw-weixin-*` / `openclaw-weixin:*` 随机 ID。
2. **身份字段（M1 关键）**：`weixinMessageToMsgContext` 设置 `AccountId`、`From`、`OriginatingTo`、`OriginatingChannel: "openclaw-weixin"`、`ChatType: "direct"`，**不设置 `SenderId`**。`normalize.ts` 已兼容 `conversationId` / `senderId` / `from` / `From` / `OriginatingTo`，绝不假设 `senderId` 必填。
3. **语音转写（M1 关键）**：`bodyFromItemList` 在语音含转写时把 `voice_item.text` 放入 `Body`；无转写时 `Body` 为占位符 `"[语音]"`。`normalize.ts` 已识别 `"[语音]"` 占位符并直接回复文字引导，不把占位符转发给后端。
4. **独立出站（M2 关键）**：`src/channel.ts` 中 `weixinPlugin.outbound.sendText` 支持显式传入 `accountId` 与 `to`（`xxx@im.wechat`），并通过磁盘持久化的 `contextToken` 发送。`OpenClawCliTransport` 强制显式传入 `--channel`、`--account`、`--target`、`--message`（参数数组，`shell: false`），不依赖默认账号或最近发言人推断。
5. **`OpenClaw 2026.6.35` 钩子分发机制核查**：`dispatch-DWWNWWU_.js` 会把 `ctx.MessageSidFull ?? ctx.MessageSid` 作为 `event.messageId` 传给 `message_received`，但传给 `before_dispatch` 的事件对象不含 `messageId`。`bridge/src/index.ts` 已同时注册 `message_received` 与 `before_dispatch`，通过短期内存关联表（30 秒 TTL）将稳定供应商 `event_id` 关联到 `before_dispatch`，并通过单元测试验证。

## 2. 阶段与联调用例状态（严格区分 离线模拟 / 渠道接受 / 真机可见）

| 阶段 / 用例 | 离线模拟 | 渠道接受（OpenClaw / WeChat） | 真机接收端可见 | 备注 |
| --- | --- | --- | --- | --- |
| M0：离线 `normalize -> /v1/turn -> reply/ignore` | **通过** | 待测 | 待测 | 实测 `contracts/stub.py --serve`（8790），首轮回复、重复事件 `ignore`、403/401/非法响应/超时均通过 |
| M0：真机首条单聊验证（T01） | **通过** | **通过（真机单聊已通）** | **通过（手机端可见，仅 1 条回复）** | 实测 `demo-backend`（8787）+ `demo-gateway`（18899）端到端往返：手机发改称呼消息，单次触发 `before_dispatch`，手机端只收到 1 条符合 AI 奶黄包身份的文字回复，无默认助手双发 |
| M1：私聊白名单、身份隔离、稳定 `event_id`、语音转写/无转写回退 | **通过** | **通过（文字私聊真机实测）** | **通过（文字）/ 待测（语音）** | 真机实测验证了 `message_received → before_dispatch` 关联真实供应商消息 ID 与 `.local/routes.json` 私有路由映射；语音真机待测 |
| M1：`before_dispatch` 实机接管与防双发（T09） | **通过** | **通过（真机实测接管）** | **通过（无默认助手补答）** | 探测模式与正式 `demo` 模式均确认仅由奶黄包回复，未跌回默认 Agent |
| M2：出站 4 种状态（`submitted`/`rejected`/`skipped`/`unknown`）与禁发门禁（T07/T08） | **通过** | 待测 | 待测 | 已验证默认禁发、禁连 8790、禁映射 `sim_*`、超时/缺路由记 `skipped`、上报重试不重发 |
| M2：真实双账号主动投递（T07） | 通过（模拟） | **待测（阻塞）** | **待测（阻塞）** | 默认保持 `NHB_ENABLE_PUSH=false`，需真人授权与明确确认后测试 |
| M3：文档、启动/停机/解绑/恢复说明与脱敏日志 | **通过** | 待测 | 待测 | `bridge/README.md` 与 `bridge/STATUS.md` 已就绪，真机录屏待实测后补充 |

## 3. 复现命令与实测结果

在项目根目录执行：

```powershell
# 1. 接口契约自检
python contracts/stub.py --check
# 实测结果：PASS: 33 local fixture checks. No WeChat or model calls.

# 2. 编译与全量离线测试（含拉起 contracts/stub.py --serve 实测）
npm --prefix bridge test
# 实测结果：11 pass, 0 fail (3 suites, ~1.5s)

# 3. 离线驱动端到端演示（启动 stub -> 运行 driver -> 停止 stub）
$p = Start-Process python -ArgumentList 'contracts/stub.py','--serve' -PassThru -NoNewWindow; Start-Sleep -Seconds 1; try { npm --prefix bridge run driver } finally { Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue }
# 实测结果：PASS: Offline driver verified M0/M1/M2 flows against contracts/stub.py (no real WeChat calls).

# 4. 两端联合验收（bridge/dist 真实对接 backend 8787，fixture 虚构身份）
& ".\backend\.venv\Scripts\python.exe" -m backend.smoke --joint
# 实测结果：PASS joint fixture 8787, one mock submission, no WeChat / PASS 8787 fixture HTTP
```

### 脱敏日志样例

**离线模拟（`driver.js` 实测）**：

```json
{"ts":"2026-12-25T12:15:55.902Z","event":"turn","status":"replied","account_ref":"sim_a","peer_ref":"sim_1","http_status":200,"duration_ms":8}
{"ts":"2026-12-25T12:15:55.910Z","event":"turn","status":"ignored_duplicate","account_ref":"sim_a","peer_ref":"sim_1","http_status":200,"duration_ms":4}
{"ts":"2026-12-25T12:15:55.920Z","event":"outbox_send","status":"submitted","job_id":"sim_job_001","account_ref":"sim_b","peer_ref":"sim_2","duration_ms":9,"http_status":200}
```

**真机微信入站探测（`OpenClaw 2026.6.35` + `@tencent-weixin/openclaw-weixin@2.4.10` + `NHB_PROBE_ONLY=true` 实测）**：

```json
{"ts":"2026-12-25T13:00:00.424Z","event":"inbound_probe","status":"probed_only","duration_ms":0,"detail":{"hasChannelId":true,"hasAccountId":true,"hasConversationId":true,"hasSenderId":false,"hasFrom":false,"hasMessageId":false,"hasVendorMessageId":true,"hasStableEventId":true,"isGroup":false,"hasContent":true,"isVoice":false,"hasVoiceTranscript":false}}
```

## 4. 未验证项与下一步待办

1. **已完成**：M0/M1/M2 离线全量测试、8787 两端联合验收（`backend.smoke --joint`）、独立演示宿主（`OpenClaw 2026.6.35` + `openclaw-weixin@2.4.10`）真机探测、以及 **T01 真机单聊文字收发与防双发验收**。
2. **真机语音输入（P1，可选）**：在手机微信发一条语音，分别观察有转写与无转写时是否正确走 `voice_transcript` 或回复文字引导。
3. **真机多轮记忆 / 重启续聊（T02 / T04）**：可在当前真机窗口继续测试「橘猫叫王主任 → 重启后端 → 主任迟到了 → 不想聊」以及「我学过法语 → Bonjour → 法语」。
4. **真机出站验证（T07，需第二测试账号与明确授权）**：当前 `NHB_ENABLE_PUSH=false` 保持关闭；如需测跨账号主动邀请，先确认第二个自愿测试账号与测试内容，再开启 `NHB_ENABLE_PUSH=true` 并分别记录「渠道接受（submitted）」与「接收端手机实际可见」；如只有一个账号，演示时按方案展示「真机单聊 + 本地多身份回放 + 等下次来信」。
