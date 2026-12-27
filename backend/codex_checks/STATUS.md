# Codex 第一阶段独立验收

**已接收后端，C01 和 C02 均已修复并通过离线复测。** 已读 06 第 12.2 节的停止写入声明，Codex 接管 backend/，反重力可以只在 app/ 开始第二阶段。反重力不需要处理下方历史失败项。手机和云端仍待验。

## 接收后复验 · 05 离线基线

- C01 在 family_routes.py 的共用收件人解析函数中校验目标角色与成员 ID 一致性。冲突返回 422，合法单字段及一致双字段保持可用。新增正向兼容测试。
- C02 移除 mobile.py 提交前的提醒状态更新。app.py 对首次进入普通对话的事件调用可选回调，移动端仅在同一事务内按本人和本轮 ID 读取已保存正文后更新关怀。回放、被拦截语音、请求失败、模型降级和不留存内容均保持排队。新增降级与不留存测试。微信入口未注册此回调。
- 复跑下方第二批命令，独立目录 17 项包含在 Python 120/120 中，Node 34/34。另执行 `.\backend\.venv\Scripts\ruff.exe check --no-cache backend` 通过、`.\backend\.venv\Scripts\python.exe -X utf8 -B -m backend.smoke --joint --ephemeral` 通过（一次模拟提交，没有真实微信）。
- 按 06 的脚本清单用系统 Python、Edge、临时库和随机回环端口运行 check_ui、check_voice_ui、check_a2_ui、check_v0_ui、check_v1_ui、check_turn_ui、check_b1_ui、check_family_ui 共 8 套，全部通过。以 runpy.run_module 运行各脚本，Page.screenshot 输出重定向至独立临时目录。浏览器测试期间补充了降级和不留存分支，最终后端由 120 项测试覆盖。未操作真实手机、密钥、运行中服务或微信。Starlette TestClient 提示 httpx 弃用，后续单独评估依赖迁移。

## 第二批 · 05 在途版本，等待反重力修复和 06 交接

修复前记录。本批新增 test_handoff.py 共 12 项，8 通过、4 失败。合并此前 test_context.py 共 15 项独立检查。与现有后端套件一起执行共 118 项，114 通过、4 失败。Node 34/34 通过，独立目录 Ruff 通过。以下为原始复现记录，最新结论见顶部。

### C01 · 阻塞 · 收件人标识不一致时应拒绝提交

- 复现用例为 Handoff.test_conflicting_pocket_recipient_is_rejected。在临时库取角色 1 的 self_id，角色 2 创建定时文字口袋，recipient_role 指向角色 0，recipient_id 指向角色 1。实际两人收件箱数量为 [0,1]，期望拒绝歧义且均为零。已验证进入另一个演示收件箱，未验证正文被播放或外发。当前 app/family_features.js 只发 recipient_role，尚无正常界面误投证据。
- 请检查 backend/family_routes.py 的 _resolve_target_id 和请求解析。两个字段同时提供时应验证指向同一成员或明确拒绝，写库或保存媒体前完成，明确返回 400、409 或 422。保留合法单字段请求。复核同一解析函数的作品、声音照片、照片授权、邀请和撤回路径，逐个确认是否存在相同风险。

### C02 · 高优先级 · 未生效的对话不应停掉未来关怀

目标文件为 backend/mobile.py 的 /api 入口。目前先在独立事务调用 mark_topic_discussed，再进入 /v1/turn 去重和语音判断。用虚构的「上台演讲」创建两小时后触发的 in_app 关怀，确认状态为 queued。以下三条路径均误变成 suppressed_discussed。

1. test_blocked_voice_cannot_cancel_care。发送带话语音，确认响应已要求文字确认，关怀仍被抑制。
2. test_replayed_message_cannot_cancel_new_care。先发文字，再创建关怀，重发相同 event 和原文字，旧消息影响了新关怀。
3. test_failed_turn_keeps_queued_care。模拟核心接口返回 503，重新打开同一临时库，错误状态仍存在。

建议只在核心确认当前事件为首次接受的有效对话后更新关怀，使用结构化处理结果，勿靠匹配回复文案判定。失败、重试、待确认命令不得变更关怀。保留正向对照 test_discussion_only_suppresses_current_owner，同一话题别人的对话不影响本人，自己的有效新对话应正常停止重复关怀。

### 复验命令

根目录执行。首条用于快速复测两个报告，第二条覆盖完整 Python 基线。仅 TestClient、虚构角色、临时数据库、合成音频、模拟 ASR/TTS 和模拟代理请求，无须启动常驻服务。

```powershell
.\backend\.venv\Scripts\python.exe -X utf8 -B -m unittest -v backend.codex_checks.test_handoff
.\backend\.venv\Scripts\python.exe -X utf8 -B -m unittest backend.test_backend backend.test_mobile backend.test_voice backend.test_family_media backend.test_family_routes backend.test_memory_care backend.test_demo_seed backend.codex_checks.test_context backend.codex_checks.test_handoff
node --test app/voice.test.mjs app/recorder.test.mjs app/hat_studio.test.mjs
.\backend\.venv\Scripts\ruff.exe check --no-cache backend/codex_checks
```

本批通过的覆盖包括手机代理请求及静态缓存清单、转写重试与角色隔离、朗读凭证重启失效、定时口袋临界时间和撤回、同题答案隔离、只读作品不能改画或转授、邀请和教学撤回、关怀按成员隔离。未触碰反重力的代码或测试记录。未验收真实设备、外部模型、真实渠道及 05 最终页面。尚未接收后端。

## 第一批 · 历史记录

状态为第一阶段，未接收后端。仅新增独立测试，未改旧版业务。启动方式为临时 SQLite、FastAPI TestClient 和 fixture，无常驻服务。

```powershell
.\backend\.venv\Scripts\python.exe -X utf8 -B -m unittest backend.codex_checks.test_context backend.test_mobile backend.test_memory_care
.\backend\.venv\Scripts\ruff.exe check --no-cache backend/codex_checks
```

本轮 28 项通过，其中新增 3 项。Ruff 通过。检查同主题不同角色的文字与语音上下文、遗忘后模型与响应清理、重放时只生成一次且只保存一条原回复。第一次运行误把重复请求当成必须返回原文，实际接口允许返回「这条已经收到啦。」。调整断言并检查数据库原回复。TestClient 有依赖弃用警告。尚未核验真实模型、真机、整套 05 页面或微信渠道。
