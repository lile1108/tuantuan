# 团团 E0 心愿授权 v1 · 前端可按此开发

全部同源 POST JSON，X-NHB: 1。role 是当前演示角色，0 小满、1 奶奶、2 爸爸。只允许本人查看或操作自己创建的心愿。切换角色清空草稿、列表与旧请求。服务未更新返回 404 时隐藏功能或提示待升级，禁止假成功。样例见 wishes.v1.json。

- /api/wishes/list 请求 {"role":1}，响应 {"wishes":[],"sources":[],"options":[]}。sources 为本人当前可选记忆，字段 topic、source（整数原事件）、value，仅供本人核对。options 为可确认的规范条件，字段 key、label。wishes 仅返回本人当前有效项，每项有 wish_id、revision、key、label、value、state、scope、target_role、source_kind、expires_at、allow。source_kind 为 manual、memory 或 vision。
- /api/wishes/confirm 手动新增 expected_revision=0，选来源附 topic 和 source，必须同时提供。只确认本人勾选的规范条件，不共享原文。图片确认用 analysis_id 和对应 revision，不传 topic、source。暂支持 value=true，需明确 confirmed=true 和指定另一成员 target_role。scope 为 gift（期限内给该成员用于为本人选礼）或 one_gift（绑定指定成员当前唯一未结束的选礼，无法唯一定位返回 409）。expires_at 必须为未来带时区 ISO 时间。allow.ranking 必须为 true，explain 默认 false。external_search 与 share_image 本期仅允许 false。授权确认返回 wish_id、revision、state=active。相同 key 和收权人的新授权替代旧授权。
- /api/wishes/revoke 请求当前 role、wish_id、expected_revision、event。返回 wish_id、新 revision、state=revoked。撤回后重新拉取列表，清空相关预览。每次写操作 event 使用唯一字母数字短横线字符串，最长 80，同次重试不改变 event。重复已失效写入不复活。
- 未授权 403，过期、内容冲突或旧版本 409，字段错误 422。错误展示 message 或通用说明，不回显服务器异常。409 刷新后重试。当前仅为演示身份隔离。

