# 第三阶段联调清单 · 后端本地代码

前端先读 wishes.v1.md 和 gifts.v1.md。在新的临时实例测试，旧手机服务尚未切换。沿用 X-NHB: 1 和同源 POST JSON。现有角色索引以页面 members 顺序为准。切人必须废弃异步旧结果。默认不开模拟商品，不会自动联网。演示模式全程展示「模拟商品，不可购买」。

## 路由与字段

### E2/E3 真实服务适配（优先于下方旧版开关说明）

本机双击 backend/配置选礼接口.cmd，隐藏输入，空行跳过，已有文件不覆盖。凭据明文保存在项目 .local/ 下，禁止共享。另一种方式是设置进程环境变量 DASHSCOPE_API_KEY、ONEBOUND_KEY、ONEBOUND_SECRET。不要发送密钥、请求 URL 或完整网络日志。

只在新建的测试进程启用。设置 NHB_VISION=qwen 开启千问北京地域 qwen3-vl-plus。NHB_GIFT_SOURCE=onebound 且 NHB_GIFT_DEMO 不为 1 时启用万邦京东搜索和查价。使用 backend.mobile:factory，重启前确认端口及配置。移除开关并重启即可关闭。backend.innovation_demo 永远使用模拟目录。调用可能收费，优先用虚构静物和测试任务。

前端待补：v11 尚未读取 /api/agent/capabilities。catalog_mode 新增 live。purchase_enabled=true 只允许通过 gifts/open 复核后由用户自行打开京东详情，禁止自动下单。iOS 若拦截异步 window.open，提供用户手点的二次链接，不得把调用窗口接口当作打开成功。拍照与两图对比确认框应标明本次图片发往阿里云百炼；关闭时直接引导手填。旧版本可能在请求后显示 503。

商品只传固定品类关键词或数字 SKU。标题是参数线索，不能证明库存。运费未知时含运费预算只进 pending。实测链接请取消勾选含运费，运费仍由用户核对。切换模式后重新筛选。仅接受 https://item.jd.com/数字.html，跳转前再查一次价格，价格变化 409，无法查价 503。未接真实支付。

进入页面先 POST /api/agent/capabilities，传 {"role":0}（替换为当前角色）。返回 version=1、catalog_mode（fixture 或 unavailable）、vision_available 和 purchase_enabled。旧服务 404 时隐藏未接入功能。fixture 只显示模拟结果，unavailable 保留草稿，vision_available 为 false 时引导手填，purchase_enabled 为 false 时不展示购买入口。

- 心愿 list、confirm、revoke 按 wishes.v1.md。手动确认使用 expected_revision=0，图片确认用返回的 analysis_id、revision 和 questions 中的 key。取消预览不发送 confirm。请求当前服务器时间之后的有效日期，不要直接复制样例日期。
- /api/gifts/create、plan、revise、cancel、status、open、/api/agent/trace 按 gifts.v1.json。另有 /api/gifts/list，传 role，返回自己发起的 tasks。create 类别 reading_lamp、bottle。required 可传 rechargeable、leakproof、mount_excluded 数组（clip 或 desk）。preferred 可传 warm_light、small_base、physical_button、lightweight、insulated。revise 中传修改字段，其他条件保留。instruction 支持简单预算调整和排除夹式，无法识别返回 422。优先发送结构化字段。
- 无授权时只使用发起人设置的条件，不能从收礼人的私人记忆直接读取。确认新偏好后主动 revise，撤回、过期、更正后重新拉取 status，replan_required 或旧版本冲突立即清空候选，不渲染旧缓存。active 权限只用于确认的收权人。scope=one_gift 仅绑定一个当前任务。
- /api/vision/analyze 传 role、event、expected_revision=0、purpose="gift"、processing_confirmed=true、save=false、image_b64（纯 base64）、mime。不要传 fixture_image。/api/vision/compare 传本人两张不同的 asset_ids，按旧到新顺序，same_object_confirmed=true 和 processing_confirmed=true。无处理器时返回 503 VISION_UNAVAILABLE，提供手动填写。禁止将模拟观察作为实际识别结果。
- 未配置商品源时 plan 返回 503 SEARCH_UNAVAILABLE，允许保存草稿和编辑心愿。模拟模式不提供购买链接，open 返回 403 FIXTURE_ONLY。暂勿把 gifts.v1.json 中仅供演示的流程当成全部已上线。

## 启动隔离联调

在根目录运行下列命令，退出后临时数据清除。只允许本机访问，不访问真实模型，不占用手机服务。启动后使用控制台显示的随机端口。

~~~powershell
.\backend\.venv\Scripts\python.exe -X utf8 -B -m backend.innovation_demo
~~~

