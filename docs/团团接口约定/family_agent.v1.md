# E4–E5 App 联调说明

[请求样例](family_agent.v1.json) 中 TASK、INVITE、SKILL 用本次响应替换。全部同源 POST JSON、X-NHB: 1，沿用现有 role。写入时每次操作生成新的 event，同次重试复用。403 清除不可见内容，409 刷新再决定，422 引导改写。切人、切后台清空临时显示和异步回调，禁止缓存接口或答案。所有测试先用临时库，勿重启手机服务。

## E4 协作

1. /api/gifts/create 返回 task_id。创建草稿后即可发邀请，不依赖商品源。/api/gifts/invite 使用当前任务 revision。仅发起人能邀请，目标不能是本人或收礼人，confirmed 必须通过本人确认。kind 为 blessing、audio 或 photo。同一任务每人每类只邀一次。返回 invitation_id、state、revision，邀请版本与任务版本独立。
2. /api/gifts/list 原有 tasks 外增加 invitations，只有当前成员待回应及已提交的邀请。含 invitation_id、kind、revision、state、deadline（Unix 秒）。不显示惊喜对象、预算和选礼内容。只在 App 拉取，不发微信。
3. 用现有 answerInvitation 请求 /api/gifts/answer，expected_revision 取邀请版本。waiting 可 skip、decline 或 submit。文字祝福传 text，最多 160 字。audio 支持改文字，photo 仅接受图片。媒体传 asset_id，必须本人拥有且发起人已有读取权，提交前再次确认用于本次卡片，不顺带扩大原媒体权限。submitted 可 revoke。非 submit 不传正文或素材。退出页面可静默不答。
4. /api/gifts/graph 仅发起人可读。返回 task_id、revision、state、nodes（kind、state、started、updated）、events（step、at、version）、sources（仅可解释的 key 和 source_kind）和 card。card 为 null 时不展示成品，否则按 title 和 parts 渲染只读预览。parts 有 kind、text 和 asset_id，audio 若返回 text 优先文字。媒体按已有鉴权流程读取。撤回或过期后刷新清除旧预览，不保存副本。节点状态可为 waiting、submitted、skipped、declined、revoked、closed。另请求 /api/agent/trace 查看筛选事件。禁止展示原始响应或推理。
5. 任务取消或过期会关闭节点。刷新、重新进入和切回前台都重新请求。网络中断时保留退出入口，不展示过期素材。无需真实商品或外链。

## E5 教学

- 可选 /api/skills/suggest 传 role、text（6–220 字）、confirmed=true。明确同意把本次教学描述发给 DeepSeek 后才请求。返回 name、trigger、instruction、definition，仅预览。无模型 503 或不支持时改用手填。不提交会话答案、其他家人资料或历史。临时演示服默认不启用模型。
- /api/skills/draft 新建 expected_revision=0。修订传 skill_id 和当前 revision，会立即停用旧授权并清空答题进度，事先提醒。instruction 用中文逗号分隔 2–4 个问句，每句以问、先问、再问、接着问或然后问开始，最后生成故事、计划、总结或清单。示例「先问今天最开心的事，再问明天想做什么，最后生成故事」。
- /api/skills/list 传 role，返回 skills。每项含 skill_id、mine、state、revision、version、definition（name、trigger、questions、output、exit、permissions），作者另有 tried。只有当前使用者看到自己的 turn、progress、question 或 result。所有变更使用新响应中的 revision。列表不泄露他人回答。
- /api/skills/action 传 role、skill_id、event、expected_revision、action。作者 draft 阶段先 start 试跑。初始 turn=0，此后每轮传上次返回的 turn，不能拿 revision 代替。reply 加 text，skip 跳过，pause、resume、stop 控制进度。progress 为 running、paused、stopped 或 done。完成至少一次含有效答案的试跑后 publish，额外传 target_role 和本人确认的 confirmed=true，状态变为 offered。
- 被邀请者可 accept 或 decline，接受后 active 可 start。任一方 revoke 立即清掉答案。作者 rollback 传历史 version，会生成新的草稿版本，须重新试跑和授权。revision 是权限及定义变更序号，version 是定义版本，turn 是使用者会话步数。
- /api/skills/match 传 role、text，返回 skills。只召回已接受技能，多个时询问，不自动执行。exit=true 优先退出，运行中的会话需另发 stop。答案不用于教学或聊天记忆。故事等输出为本地模板。
