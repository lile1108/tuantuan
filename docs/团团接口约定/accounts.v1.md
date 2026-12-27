# 正式账号与家庭邀请 v1 · 前端接入

当前为后端可联调版本。现有手机服务仍走演示入口，不得在正式入口回退到角色切换。与微信身份、演示家庭各自独立。每个账号当前只加入一个家庭，最多 12 人。注册与创建家庭分开，受邀者无需先建家。

## 服务入口

- backend.mobile:account_factory 用于受信任的本机 HTTPS 联调，backend.phone:account_factory 用于经过 Tailscale Serve 的私网联调。账号库存放于 .local/households.sqlite3，启动时没有预置角色。既有 backend.phone:factory 和 backend.mobile:factory 为演示入口。
- 手机账号入口保留 Tailscale 身份检查。默认仅设备所有者；如需其他 Tailscale 身份，由维护者在启动进程中设置 NHB_FAMILY_LOGINS，逗号分隔精确登录标识。仍须网络可达、获准访问私网及完成 App 登录。家庭邀请码不改变网络权限。不得直接向公网开放端口。
- 开发联调用临时库，示例启动命令见 backend/STATUS.md。用不同浏览器配置文件模拟不同账号，同一站点的 Cookie 通常在同一浏览器的标签页间共享。禁止把真实令牌或口令写到样例、截图、日志和 URL。

## 请求和会话

同源 HTTPS POST，Content-Type 为 application/json，携带 X-NHB: 1 以及浏览器自动设置的 Origin 和 Cookie。会话 Cookie 为 __Host-tt_session，Secure、HttpOnly、SameSite=Strict，绝对有效期 7 天。前端不保存密码、会话令牌、邀请码或他人的回答。调用 /api/auth/me 得到当前身份，绝不能在账号服务 401/403 或网络错误时回退到演示数据。部署配置需明确指定演示或正式模式。

- authenticated=false 展示登录、注册。true 且 family=null 提供创建家庭和输入邀请码。
- 已加入时 family 包含 name、is_admin、revision（不透明字符串）、role 和 members。成员条目包含 id（稳定成员编号）、role（从 0 开始的当前名单序号）、name、admin。管理员另有顶层 invites 数组，元素为 id 和 expires，过期时间为 Unix 秒。
- 所有家庭业务接口和管理写操作传 X-NHB-Family: 当前 family.revision。业务 JSON 的 role 必须为当前 family.role；裸音频等二进制头 X-NHB-Role 同理。target_role 等为当前名单内序号，移除或转让使用稳定 member_id。禁止用管理员身份代替其他用户发言。
- 401 清空登录状态。409 REFRESH_FAMILY 或 SESSION_CHANGED 重新拉 me，清掉旧页面、草稿目标、媒体 URL 和在途请求，重新选择接收人，不能自动重发。403 检查权限，422 检查字段，429 稍后再试。重登或切账号清理既有本地业务缓存。

## 路由

以下均以 /api/auth/ 为前缀。未标注请求体时发空 JSON 对象。默认响应为会话视图。

| 路径 | 请求字段 | 说明 |
|---|---|---|
| register | username、display、password | 用户名 3–40 位英文字母、数字、点、下划线或短横，首位字母或数字，忽略大小写。昵称 1–24 字。口令 6–128 字。注册后即登录 |
| login | username、password | 重新签发会话 |
| me | | 读取个人信息和最新成员名单 |
| password | password、new_password | 验证旧密码，撤销旧会话，仅当前设备重新登录 |
| logout、logout-all | | 退出当前设备或全部设备 |
| create | name | 家庭名 1–24 字，创建人成为管理员 |
| invite | | 仅管理员。返回 id、code、expires。只在此处展示一次 code，用户自行复制分享，24 小时有效，仅能成功使用一次 |
| revoke | id | 撤销未使用邀请 |
| preview | code | 登录后预览家庭名和过期时间，不消耗邀请码，不展示名单 |
| join | code、confirmed=true | 用户确认后原子加入。已入家、失效码、同名或满员均不能加入 |
| remove | member_id、confirmed=true | 管理员移除其他成员 |
| transfer | member_id、confirmed=true | 管理员转让管理权，旧邀请失效 |
| leave | confirmed=true | 普通成员退出。管理员须先转让。退出或被移除后所有设备会话失效，旧邀请码撤销，重新加入获得新成员身份 |

邀请码属于持有即可加入的凭证，仅私下交给预期家人。该版不含短信、邮件、第三方登录、忘记密码自助找回、注销或解散家庭。退出会撤销访问及一系列授权，不等于物理清除历史数据或删除对方设备已有副本。需要独立做数据保留和恢复策略。

