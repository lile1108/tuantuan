# 团团个人记忆检索｜什么时候值得用向量模型

**结论**　保留升级后的本地稀疏检索作为默认值。对同义改写较多的试验家庭，提供可选的本机 BGE 语义补召回。它在本批改写题上多解决了 8 题，也给一个无关问题带回了个人记忆。尚未把它设为正式服务默认值，也没有安装依赖到服务虚拟环境。

## 1　用同一套题比较

先冻结 [46 条虚构问题](frozen.json)，再跑旧版、改代码、重跑。题库包括两个家庭、三个成员、同名跨家庭、同主题不同值、覆盖旧值和删除。开发过程中看过失败项，**属于开发挑战集，不能当独立盲测或线上准确率**。每份 JSON 均保存同一题库摘要、按题型统计和逐题错误。原有 E0 30 条作为回归集单独跑，升级后有、无语义模型均为 20 个正例全部找全、10 个负例均留空。

| 实测方案 | 宏平均 Recall@5 | 返回条目精度 | 应留空时确实留空 | 多余记忆条数 | 检索 P95 |
|---|---:|---:|---:|---:|---:|
| [原版稀疏混合](baseline.json) | 73.08% | 65.62% | 16/20 | 11 | 0.339 ms |
| [新版默认](sparse.json) | 73.08% | 91.30% | 20/20 | 2 | 0.289 ms |
| [新版加本机 BGE](hybrid.json) | 96.15% | 96.43% | 19/20 | 1 | 14.011 ms |

26 个正向问题涉及 28 个目标。每个问题的召回率先按目标数归一化，然后等权平均。精度按正确返回条数除以全部返回条数。每次还检查主题和值是否都存在于当前成员最新有效记录中，三轮均未检测到他人或已删除的值。下面采用更严格的全等计数，多返回一条也算错。

| 题型 | 原版 | 新版默认 | 新版加 BGE |
|---|---:|---:|---:|
| 直接点题 | 7/8 | 8/8 | 8/8 |
| 改写与间接询问 | 1/10 | 1/10 | 9/10 |
| 多主题或排除一个主题 | 3/6 | 6/6 | 6/6 |
| 明确拒谈 | 3/6 | 6/6 | 6/6 |
| 成员隔离与历史更正 | 8/8 | 8/8 | 8/8 |
| 无关问题 | 7/8 | 8/8 | 7/8 |

- “别谈台灯，早饭吃什么”原来会同时带回早餐和阅读灯。新版只给早餐。这个修复不依赖 BGE。
- “包裹通常送到哪儿”与“取件／快递放小区东门的丰巢”没有明显的字面重合，本机模型找到了该条。
- 模型未解决“每周三我怎么上班”。它还把“昨天的比赛结果”误配给“周日活动／打羽毛球”。这会增加无关上下文，故保留默认关闭。下一轮应单列时间、事件类型和公共知识负例，再用新留出题决定阈值。

## 2　实际改动与边界

1. [检索入口](../../backend/knowledge.py) 在检索前拆分正向与拒谈分句，完全拒谈直接返回空。混合句走稀疏路径，从正向候选减去明确排除主题和关联结果。单一明确主题优先，其余使用现有词法与倒排向量按名次融合。一般知识问句有额外的保守过滤。规则对复杂反问和省略句仍可能误判。
2. [本地语义编码器](../../backend/semantic.py) 只在设置模型目录且默认检索无结果或单主题存在多个候选时尝试。明确主题、多项组合已有候选、拒谈和已唯一命中的查询不需要语义补充。使用 CPU、量化 ONNX、512 维首位向量、L2 归一化和内积。最多取一条，要求最高分至少 0.50，且领先次名至少 0.07。已有多个候选时，只允许缩小原候选集合。这是工程门槛，不是置信概率。
3. **先按当前成员取数，再编码**。SQL 按服务端成员 ID 筛选，排除称呼。只读个人事实，不查询他人授权表，也不改变授权和撤回逻辑。每次推理重取当前事实，模型实例可复用，个人向量不持久化。删除或更正不会命中旧语义缓存。既有 SQLite 触发器继续删除旧稀疏词项、作废依赖的授权。独立测试还检查了同主题跨用户、称呼、删除与更正后实际进入编码器的内容。
4. **开销上限**。超过 48 条有效事实的成员整次回退稀疏检索，避免只编码最新片段却遗漏较老事实。文本截断为 128 个模型词元。权重不符、组件缺失、异常或分差不够时返回稀疏结果。语义模块无自动联网路径，日志不含查询、记忆和异常原文。原有对话大模型是否外发上下文由对话服务配置决定，不能据此称整个 App 完全离线。

[独立延迟测量](latency.json) 使用新进程，模型初始化约 338 ms。每档首次运行单列，其后 30 次测量。12 条时语义分支 P50/P95 为 14.24/15.35 ms，48 条时为 50.64/54.86 ms。上表是完整检索入口每题一次、模型已预热的样本分位，不能当作并发吞吐或手机整轮响应。没有测试并发写锁、陌生家庭或海量用户。若后续需要更大规模，应先测事务锁持有时间，再考虑按成员和事实版本做可删除的私有索引。

## 3　复现

在项目根目录 PowerShell 下执行。默认分支只需要项目原环境。所有测试使用内存库或临时库。

~~~powershell
.\backend\.venv\Scripts\python.exe -X utf8 -B -m backend.codex_checks.retrieval_v3 baseline sparse
.\backend\.venv\Scripts\python.exe -X utf8 -B -m backend.codex_checks.retrieval_eval
.\backend\.venv\Scripts\python.exe -X utf8 -B -m unittest backend.codex_checks.test_semantic backend.codex_checks.test_sparse backend.test_innovation backend.test_memory_care
~~~

本次 47 项通过，含新增 5 项语义门控及隔离测试。Ruff 检查通过。复测会覆盖同名报告文件。模型路径仅在试验进程设置，勿开启真实服务。已用本机 Python 的 numpy 2.4.6、onnxruntime 1.28.0、tokenizers 0.22.2 实测。首次复现可在单独测试环境安装相同版本。

~~~powershell
$env:NHB_BGE_DIR = Join-Path $env:TEMP 'tuantuan-bge-small-zh'
New-Item -ItemType Directory -Force $env:NHB_BGE_DIR | Out-Null
$revision = '75c43b069aac4d136ba6bc1122f995fedcfd2781'
$source = "https://huggingface.co/Xenova/bge-small-zh-v1.5/resolve/$revision"
curl.exe -fLSs "$source/tokenizer.json" -o (Join-Path $env:NHB_BGE_DIR 'tokenizer.json')
curl.exe -fLSs "$source/onnx/model_quantized.onnx" -o (Join-Path $env:NHB_BGE_DIR 'model_quantized.onnx')
python -X utf8 -B -m backend.codex_checks.retrieval_v3 hybrid
python -X utf8 -B -m backend.codex_checks.semantic_latency
python -X utf8 -B -m backend.codex_checks.retrieval_eval
Remove-Item Env:NHB_BGE_DIR
~~~

模型依据 [BAAI 中文 BGE 模型卡](https://huggingface.co/BAAI/bge-small-zh-v1.5)，采用 [Xenova 的 ONNX 转换版](https://huggingface.co/Xenova/bge-small-zh-v1.5/tree/75c43b069aac4d136ba6bc1122f995fedcfd2781)。模型文件 24,010,842 字节，词表 439,125 字节。文件在本机临时目录，未写入项目或发布包。加载前核对两份文件的 SHA-256，校验值见 semantic.py。复现时仅下载公开权重，不向模型仓库上传测试内容。
