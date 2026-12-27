# 团团生日选礼 · E1–E3 离线样例 v1

[gifts.v1.json](gifts.v1.json) 仅用于隔离的前端开发和测试，包含 20 组独立请求与响应。尚未注册真实路由。应用首页不引用本文件，不加入静态白名单或离线缓存。测试页面常驻「模拟商品，无法购买」，不得跳转或付款。

## 接入方法

测试工具从磁盘载入 JSON，传入页面测试的模拟网络层，按场景 id 指定下一条结果。一个路径可以有多种响应，数组顺序不代表服务端自动迁移。以下 Node 片段以项目根目录为工作目录。

```js
import { readFileSync } from 'node:fs';
const data = JSON.parse(readFileSync('docs/团团接口约定/gifts.v1.json', 'utf8'));
const byId = new Map(data.scenarios.map(s => [s.id, s]));
const { method, path, request, status, response } = byId.get('plan');
```

每条记录的 method 为 POST，path 为同源路径，request 和 response 为对象，status 为整数 HTTP 状态。请求头为 `X-NHB: 1` 和 `Content-Type: application/json`，响应头为 `Cache-Control: no-store` 和 `Content-Type: application/json`。仅测试层用 fixture_image 字符串代替合成图像输入。真实上传格式留待 E2 联调，禁止把本机文件路径、远程链接或模拟标识当作真实上传。

## 演示步骤

| 操作顺序 | 前端期望 |
|---|---|
| create → plan | 爸爸创建 300 元含运费任务，要求充电、排除夹式、偏好暖光与实体按键。E 在 B 前，F 供电未知，单列待确认 |
| analyze → confirm | 奶奶单独确认小底座偏好。只允许本次排序，不授权解释、外部搜索或共享照片。取消分析时不调用 confirm，保留原排名 |
| revise → trace | 爸爸刷新，B 在 E 前。展示商品自身特点，不显示房间描述、事实来源或隐藏的评分项 |
| open_disabled | 测试层模拟直接请求仍被拒绝，页面不提供可点购买按钮 |
| revoke → invalidated → stale → replan | 奶奶撤回，爸爸查询得到版本 4，立即清空候选。旧版本打开请求被拒绝。重算为版本 5，恢复 E 在 B 前 |
| empty → cancel | 预算降至 100 元，无结果时由用户决定是否调整，取消后清空卡片 |
| price_changed | 独立分支，从版本 3 模拟 B 涨价至 319 元，只展示 E，禁止打开旧链接 |
| waiting → answer | 另一个任务。爸爸只见等待提示，奶奶通过邀请选择跳过，不回传答案原文 |
| compare、image_error | 本人确认同一株植物与图片顺序后查看差异。模糊图提示重拍或手填 |
| denied、search_error | 第三人查询被拒绝。模拟搜索不可用时只允许手动重试 |

## 字段、状态和最小披露

- role 与 recipient_role、target_role 均为演示角色整数，0 小满、1 奶奶、2 爸爸。服务端按实际身份和授权裁剪。任务由爸爸操作，奶奶只能处理本人心愿、照片和分配的邀请。切人或页面退出清空任务、图像和暂存结果。
- task_id、candidate_id、analysis_id、wish_id、invitation_id、asset_ids 中的元素均为不透明字符串。不得把当前页的角色或 ID 当作授权证明。父端不知道奶奶的心愿 ID，奶奶的接口也不返回惊喜计划。
- 写请求含字符串 event 与非负整数 expected_revision，新增资源从 0 开始。重复事件原样复用，换内容必须换事件。revision 按资源独立计数，confirm 从对应分析版本开始。查询 status 和 trace 不写数据。页面仅接收当前角色、当前资源、有效版本和当前请求的结果，旧响应丢弃。cursor 为字符串或 null，null 表示起点或无下一页。
- 金额为整数分，currency 为 CNY。日期按 timezone 解读，时间戳带 UTC 偏移。shipping_fen 为本样例的零运费，未来未知可为 null，未知时不宣称总价达标。候选 sku、title、source 为字符串，reasons 为可公开字符串列表。image_url 和 url 为 null 时不加载、不导航。模拟候选的 open_enabled 固定为 false。
- 任务 state 支持 draft、waiting、ready、replan_required、no_match、cancelled。心愿为 active 或 revoked，邀请为 skipped。candidates 是至多三项的可推荐数组，pending 只展示未核实项，空数组表示没有条目。创建时 missing 为空表示必填字段齐全。视觉 observations 是可见描述，unknown 是未确认字段，questions 仅供本人确认。
- 错误体含字符串 code、message 与布尔 retryable。403 拒绝访问或禁止跳转，409 版本过旧或价格变动须刷新，422 重新选择输入，503 允许稍后重试。未识别的错误默认禁止跳转。此文件所有响应都标有 mode=fixture，未做真实搜索、支付、视觉理解或手机页面验证。
