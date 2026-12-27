"""Owner-scoped retrieval with optional CPU-only local semantic fallback."""

import json
import logging
import math
import os
import re
from collections import Counter

from . import memory_care, recall

MODEL = "local-sparse-zh-v2"
# General household concepts. Only multi-character terms contribute.
CONCEPTS = (
    ("照明", "灯光", "阅读灯", "色温", "台灯", "暖光", "光线", "夜读"),
    ("桌面", "台面", "占地", "床头柜", "底座", "书桌", "摆放"),
    ("插座", "供电", "电源", "插电", "充电", "电池", "用电"),
    ("散步", "遛弯", "步行", "走路"),
    ("纺织", "手工", "布艺", "拼布", "织物", "针线", "缝纫"),
    ("饮品甜度", "加糖", "少糖", "无糖", "几分糖", "全糖", "甜的", "甜度"),
    ("早餐", "早饭", "早点"),
    ("忌口", "口味", "甜度", "偏好"),
    ("插花", "绿植", "园艺", "盆栽", "花草"),
    ("交通", "出行", "乘车", "坐车"),
    ("下厨", "烹饪", "做菜", "料理"),
)


def embed(text):
    features = {t: 1 for t in memory_care.normalize_tokens(text) if len(t) > 1}
    for words in CONCEPTS:
        if any(w in text for w in words):
            features["concept:" + words[0]] = 3
    norm = math.sqrt(sum(v * v for v in features.values())) or 1
    return {k: v / norm for k, v in features.items()}


def migrate(db):
    db.execute("""CREATE TABLE IF NOT EXISTS knowledge_vectors(
        owner INTEGER, topic TEXT, source INTEGER, model_id TEXT, vector TEXT,
        PRIMARY KEY(owner,topic))""")
    db.execute("""CREATE TABLE IF NOT EXISTS knowledge_terms(
        owner INTEGER, term TEXT, topic TEXT, weight REAL NOT NULL,
        PRIMARY KEY(owner,term,topic)) WITHOUT ROWID""")
    db.execute("""CREATE INDEX IF NOT EXISTS knowledge_terms_topic
                  ON knowledge_terms(owner,topic)""")
    db.execute("""CREATE TRIGGER IF NOT EXISTS clear_vector_terms
        AFTER DELETE ON knowledge_vectors BEGIN
          DELETE FROM knowledge_terms WHERE owner=OLD.owner AND topic=OLD.topic;
        END""")
    db.execute("""CREATE TABLE IF NOT EXISTS knowledge_items(
        id TEXT PRIMARY KEY, family TEXT, owner INTEGER, target INTEGER,target_role INTEGER,
        key TEXT, source_kind TEXT, topic TEXT, source INTEGER, scope TEXT, task TEXT,
        explain INTEGER, expires REAL, state TEXT, revision INTEGER, created REAL)""")
    db.execute("""CREATE INDEX IF NOT EXISTS knowledge_scope
        ON knowledge_items(family,owner,target,state,expires)""")
    db.execute("""CREATE TABLE IF NOT EXISTS knowledge_edges(
        item TEXT PRIMARY KEY, predecessor TEXT, relation TEXT)""")
    for op, ref in (("DELETE", "OLD"), ("INSERT", "NEW"), ("UPDATE", "OLD")):
        db.execute(f"""CREATE TRIGGER IF NOT EXISTS knowledge_clear_{op}
          AFTER {op} ON memories BEGIN
          DELETE FROM knowledge_vectors WHERE owner={ref}.owner AND topic={ref}.topic;
          UPDATE knowledge_items SET state='revoked',revision=revision+1
          WHERE owner={ref}.owner AND topic={ref}.topic AND source_kind='memory' AND state='active';
          END""")


def index(db, uid, source):
    for topic, value in db.execute(
        "SELECT topic,value FROM memories WHERE owner=? AND source=?", (uid, source)
    ):
        if topic != "称呼":
            features = embed(topic + " " + value)
            db.execute(
                "DELETE FROM knowledge_terms WHERE owner=? AND topic=?", (uid, topic)
            )
            db.execute(
                "INSERT OR REPLACE INTO knowledge_vectors VALUES(?,?,?,?,?)",
                (uid, topic, source, MODEL, json.dumps(features, ensure_ascii=False)),
            )
            db.executemany(
                "INSERT INTO knowledge_terms VALUES(?,?,?,?)",
                ((uid, term, topic, weight) for term, weight in features.items()),
            )


def sparse_matches(db, uid, query):
    """Exact sparse dot product. Never materialize another owner's candidates."""
    if not query:
        return []
    matches = list(
        db.execute(
            """WITH hits AS (
          SELECT t.topic, SUM(t.weight*q.value) AS score
          FROM json_each(?) AS q CROSS JOIN knowledge_terms AS t
          WHERE t.owner=? AND t.term=q.key GROUP BY t.topic
          HAVING SUM(t.weight*q.value)>=0.23
        )
        SELECT h.score,m.topic,m.value FROM hits h
        JOIN memories m ON m.owner=? AND m.topic=h.topic
        JOIN knowledge_vectors v USING(owner,topic,source)
        WHERE v.model_id=?""",
            (json.dumps(query), uid, uid, MODEL),
        )
    )
    result = [tuple(row) for row in matches]
    # Legacy databases and manually imported facts need no write during a read.
    for topic, value in db.execute(
        """SELECT m.topic,m.value FROM memories m
        LEFT JOIN knowledge_vectors v ON v.owner=m.owner AND v.topic=m.topic
          AND v.source=m.source AND v.model_id=?
        WHERE m.owner=? AND m.topic!='称呼' AND v.owner IS NULL""",
        (MODEL, uid),
    ):
        features = embed(topic + " " + value)
        score = sum(features.get(k, 0) * weight for k, weight in query.items())
        if score >= 0.23:
            result.append((score, topic, value))
    return sorted(result, reverse=True)[:10]


_EXCLUDE = re.compile(
    r"(?:勿|不要|别|不用|无需|不再|不想|不需要|不愿意?|暂时不|先不|不)(?:再|去|继续)?(?:讨论|聊|谈|说|提|问|讲|管|考虑|回忆|推荐|涉及|透露|分享|显示|检索|告诉)|忘记|排除|跳过|不要|不想|不再提|不需要"
)
_BOUNDARY = re.compile(
    r"[，,。；;！!？?\n]+|(?:但是|不过|而是|只讲|只说|只聊|只想问|换个话题)"
)
_MULTI = re.compile(r"和|与|还有|以及|、|同时|另外|及|[，,；;]")


def positive_text(text):
    kept = []
    excluded = []
    for clause in _BOUNDARY.split(text):
        cue = _EXCLUDE.search(clause)
        if cue:
            after = clause[cue.end() :]
            cue_text = cue.group(0)
            # For attribute exclusions like "不要夹式的台灯", exclude the modifier
            # ("夹式") rather than blacklisting the core category noun ("台灯").
            mod = (
                re.fullmatch(r"(.{2,6}?)的(.{1,6})", after.strip())
                if not re.search(r"讨论|聊|谈|说|提|问|讲|管|考虑|回忆|涉及|透露|分享|显示|检索|告诉|忘记", cue_text)
                else None
            )
            if mod:
                excluded.append(mod.group(1))
                clause = clause[: cue.start()] + " " + mod.group(2)
            else:
                excluded.append(after)
                clause = clause[: cue.start()]
        kept.append(clause)
    return " ".join(kept).strip(), excluded


def select(db, member, text, mode="hybrid"):
    uid = member["id"]
    if mode == "legacy":
        return recall.select(db, uid, text)
    if mode == "ranked":
        return memory_care.select_ranked(db, member, text, limit=5)
    positive, excluded = positive_text(text)
    if not positive:
        return {}
    if excluded:
        # Never submit rejected topics to the encoder, including when a positive
        # clause accompanies them. Subtract topic and concept matches conservatively.
        blocked = " ".join(excluded)
        forbidden = (
            set(_candidates(db, member, blocked, blocked, "sparse"))
            if blocked.strip()
            else set()
        )
        allowed = _candidates(db, member, positive, positive, "sparse")
        return {
            k: v
            for k, v in allowed.items()
            if k not in forbidden and k not in blocked and v not in blocked
        }
    return _candidates(db, member, positive, text, mode)


def _candidates(db, member, positive, text, mode):
    uid = member["id"]
    ranked = memory_care.select_ranked(db, member, positive, limit=10)
    if re.search(r"为什么|原理|百科|怎么形成|历史起源", positive) and not re.search(
        "我|咱|家里|记得", positive
    ):
        return {}
    direct = {k: v for k, v in ranked.items() if len(k) >= 2 and k in positive}
    if direct and not _MULTI.search(text):
        return dict(list(direct.items())[:5])
    scores = Counter()
    values = dict(ranked)
    for rank, k in enumerate(ranked):
        scores[k] += 1 / (60 + rank)
    for rank, (_, k, v) in enumerate(sparse_matches(db, uid, embed(positive))):
        scores[k] += 1 / (60 + rank)
        values[k] = v
    sparse = {k: values[k] for k, _ in scores.most_common(5)}
    folder = os.environ.get("NHB_BGE_DIR", "").strip()
    if (
        mode == "sparse"
        or not folder
        or len(sparse) == 1
        or len(sparse) > 1
        and _MULTI.search(text)
    ):
        return sparse
    try:
        from . import semantic

        encoder = semantic.load(folder)
        if encoder is None:
            return sparse
        matches = encoder.rank(db, uid, positive)
    except Exception:  # noqa: BLE001 - isolate native runtime errors; never log input
        logging.getLogger(__name__).warning(
            "local semantic inference failed; using sparse retrieval"
        )
        return sparse
    if not matches:
        return sparse
    score, k, v = matches[0]
    if (
        score >= 0.50
        and score - (matches[1][0] if len(matches) > 1 else 0) >= 0.07
        and (not sparse or k in sparse)
    ):
        return {k: v}
    return sparse
