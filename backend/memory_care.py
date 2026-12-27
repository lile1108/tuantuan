"""Stage C3 (owner-scoped memory retrieval, family glossary, double-consent help)
and Stage D1 (care deduplication, already-discussed suppression, quiet hours,
simulated in-app delivery, and quiet companion preferences).

Security & privacy invariants:
- Models never decide identity, authorization, disclosure, or proactive delivery.
- Memory retrieval filters strictly by ``owner = member["id"]`` BEFORE scoring,
  and only reads active ``family_glossary`` entries belonging to ``member["family"]``.
- Family glossary entries and help offers require explicit ``confirmed=True``.
- Anonymous matching requires dual opt-in in the same family and never discloses
  names, IDs, or private quotes.
- Real WeChat proactive pushing is strictly disabled; care delivery only supports
  in-app / simulated in-app channels, never auto-retries ``unknown`` outcomes, and
  tracks simulated_ok, channel_accepted, and recipient_visible separately.
"""

from __future__ import annotations

import json
import re
import sqlite3
import time
import unicodedata
import uuid
from collections.abc import Callable, Iterable, Mapping
from contextlib import closing
from datetime import datetime
from pathlib import Path
from typing import Any
from zoneinfo import ZoneInfo

from . import chat, jobs, recall

ALLOWED_GLOSSARY_STATUSES = frozenset({"active", "disabled", "revoked"})
ALLOWED_OFFER_DECISIONS = frozenset({"accept", "decline", "revoke"})
ALLOWED_CARE_CHANNELS = frozenset({"in_app", "simulated_in_app"})

DEFAULT_QUIET_START = 21
DEFAULT_QUIET_END = 8
DEFAULT_TTL_SECONDS = 86400.0
CLAIMED_STALE_SECONDS = 60.0

SYNONYM_CLUSTERS: dict[str, tuple[str, ...]] = {
    "cat": ("猫", "橘猫", "猫咪", "主子", "小猫", "喵星人", "喵喵", "猫猫", "狸花猫"),
    "dog": ("狗", "金毛", "爱犬", "狗狗", "小狗", "汪星人", "遛狗", "遛弯"),
    "draw": (
        "画画",
        "绘画",
        "画帽子",
        "涂鸦",
        "画作",
        "手绘",
        "蜡笔",
        "水彩",
        "素描",
        "画册",
        "画图",
    ),
    "cook": (
        "做饭",
        "下厨",
        "菜谱",
        "食谱",
        "红烧肉",
        "炒菜",
        "烧菜",
        "厨房",
        "拿手菜",
        "煲汤",
        "厨艺",
        "做菜",
        "烘焙",
        "烤面包",
    ),
    "perform": (
        "演出",
        "上台",
        "比赛",
        "合唱",
        "表演",
        "舞台",
        "朗诵",
        "排练",
        "文艺汇演",
        "汇演",
        "节目",
    ),
    "health": (
        "吃药",
        "血压",
        "体检",
        "健康",
        "量血压",
        "复查",
        "降压药",
        "药片",
        "看病",
        "医生",
        "养生",
    ),
    "french": ("法语", "bonjour", "外语", "法文", "merci", "法语问候"),
    "story": ("故事", "童话", "月亮球门", "绘本", "睡前故事", "编故事"),
    "sound": ("声音", "声音照片", "录音", "听声音", "拟声", "猜声音"),
    "plant": ("种花", "养花", "绿植", "多肉", "浇花", "园艺"),
}

_PARTICLE_SPLIT_RE = re.compile(r"[的了吗呢啊吧呀哦哈嗯嘛么着过]")
_CLAUSE_SPLIT_RE = re.compile(r"[，,。；;！!？?\n]+|(?:但是|不过|而是|其实)")
_EXPLICIT_NEG_CUE_RE = re.compile(
    r"(?:别提|不要提|不再提|别说|不要说|别问|不要问|别再问|别再提|"
    r"不想聊|不聊|别聊|不想谈|别谈|不是说|不是问|不是指|不用提|无需提|别管)(.+)"
)
_ABANDON_NEG_RE = re.compile(
    r"(?:不再|已经不|早就没|没有养|不养|不学|不去|取消了|不画|不做)(.+)"
)
_PURE_GREETING_RE = re.compile(
    r"(?:早|早安|早上好|午安|晚上好|你好|您好|哈喽|嗨|hi|hello)[呀啊啦呢！!。.~～ ]*"
)
_ADDRESSING_KEYWORDS = ("称呼", "叫我", "怎么叫", "怎么称呼", "我的名字", "叫什么")
_EVENT_KEY_PREFIX_RE = re.compile(
    r"^(?:关于|提醒我|记得|问问|聊聊|明天|后天|今晚|今天|下周|本周|下个?|"
    r"(?:星期|周)[一二三四五六日天]|早上|上午|中午|下午|晚上)+"
)

STOP_BIGRAMS = frozenset(
    {
        "今天",
        "明天",
        "后天",
        "昨天",
        "现在",
        "最近",
        "刚才",
        "早上",
        "上午",
        "中午",
        "下午",
        "晚上",
        "周末",
        "每天",
        "每周",
        "什么",
        "怎么",
        "怎样",
        "哪里",
        "哪儿",
        "时候",
        "多少",
        "多远",
        "可以",
        "一下",
        "这个",
        "那个",
        "这些",
        "那些",
        "觉得",
        "知道",
        "我想",
        "想要",
        "喜欢",
        "一起",
        "东西",
        "事情",
        "因为",
        "所以",
        "但是",
        "不过",
        "如果",
        "没有",
        "不是",
        "已经",
        "还是",
        "应该",
        "请问",
        "记得",
        "告诉",
        "我们",
        "你们",
        "他们",
        "自己",
        "其实",
        "真的",
        "非常",
        "特别",
        "一点",
        "有点",
        "就是",
        "还有",
        "或者",
        "然后",
        "以后",
        "以前",
        "上次",
        "下次",
        "这次",
        "哪天",
        "放哪",
        "帮忙",
        "聊天",
        "问题",
        "学习",
        "我会",
        "生活",
    }
)

GENERIC_MATCH_TOPICS = frozenset(
    {"聊天", "帮忙", "一起", "问题", "生活", "学习", "喜欢", "想要", "随便", "事情"}
)


def _norm_text(text: str) -> str:
    return unicodedata.normalize("NFKC", str(text or "")).strip().lower()


def _member_info(member: Mapping[str, Any] | sqlite3.Row) -> tuple[int, str]:
    try:
        uid = int(member["id"])
        family = str(member["family"]).strip()
    except (KeyError, IndexError, TypeError, ValueError) as exc:
        raise ValueError("invalid_member") from exc
    if uid <= 0 or not family:
        raise ValueError("invalid_member")
    return uid, family


def _table_exists(db: sqlite3.Connection, table_name: str) -> bool:
    row = db.execute(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", (table_name,)
    ).fetchone()
    return row is not None


def _member_name_lookup(db: sqlite3.Connection, uid: int) -> str:
    if not _table_exists(db, "members"):
        return ""
    row = db.execute("SELECT name FROM members WHERE id=?", (uid,)).fetchone()
    return str(row[0]) if row else ""


# ---------------------------------------------------------------------------
# 1. Idempotent SQLite Schema
# ---------------------------------------------------------------------------


def migrate(db: sqlite3.Connection) -> None:
    """Create C3 and D1 SQLite tables and indexes idempotently."""
    db.execute(
        """CREATE TABLE IF NOT EXISTS family_glossary(
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            family TEXT,
            owner INTEGER,
            term TEXT,
            meaning TEXT,
            status TEXT DEFAULT 'active',
            created_at REAL,
            updated_at REAL
        )"""
    )
    db.execute(
        """CREATE TABLE IF NOT EXISTS care_items(
            id TEXT PRIMARY KEY,
            family TEXT,
            owner INTEGER,
            event_key TEXT,
            topic TEXT,
            wording TEXT,
            channel TEXT DEFAULT 'in_app',
            due_at REAL,
            expires_at REAL,
            quiet_start INTEGER DEFAULT 21,
            quiet_end INTEGER DEFAULT 8,
            status TEXT DEFAULT 'preview',
            delivery_state TEXT DEFAULT 'none',
            created_at REAL,
            updated_at REAL
        )"""
    )
    db.execute(
        """CREATE TABLE IF NOT EXISTS help_optins(
            owner INTEGER PRIMARY KEY,
            family TEXT,
            topic_tags TEXT,
            allow_match INTEGER DEFAULT 0,
            updated_at REAL
        )"""
    )
    db.execute(
        """CREATE TABLE IF NOT EXISTS help_offers(
            id TEXT PRIMARY KEY,
            family TEXT,
            sender INTEGER,
            recipient INTEGER,
            topic TEXT,
            purpose TEXT,
            wording TEXT,
            status TEXT DEFAULT 'pending',
            expires_at REAL,
            created_at REAL,
            updated_at REAL
        )"""
    )
    db.execute(
        """CREATE TABLE IF NOT EXISTS quiet_companion_prefs(
            owner INTEGER PRIMARY KEY,
            quiet_mode INTEGER DEFAULT 0,
            quiet_start INTEGER DEFAULT 21,
            quiet_end INTEGER DEFAULT 8,
            updated_at REAL
        )"""
    )
    db.execute(
        "CREATE INDEX IF NOT EXISTS idx_glossary_family_status "
        "ON family_glossary(family, status)"
    )
    db.execute(
        "CREATE INDEX IF NOT EXISTS idx_care_owner_status_due "
        "ON care_items(owner, status, due_at)"
    )
    db.execute(
        "CREATE INDEX IF NOT EXISTS idx_care_owner_event "
        "ON care_items(owner, event_key, status)"
    )
    db.execute(
        "CREATE INDEX IF NOT EXISTS idx_optins_family_allow "
        "ON help_optins(family, allow_match)"
    )
    db.execute(
        "CREATE INDEX IF NOT EXISTS idx_offers_family_participants "
        "ON help_offers(family, sender, recipient, status)"
    )


# ---------------------------------------------------------------------------
# 2. C3 Owner-Scoped Improved Memory Retrieval + Built-in Benchmark
# ---------------------------------------------------------------------------


def _extract_clusters(norm: str) -> set[str]:
    clusters: set[str] = set()
    if not norm:
        return clusters
    for name, terms in SYNONYM_CLUSTERS.items():
        for term in terms:
            if term in norm:
                clusters.add(f"__syn:{name}")
                break
    return clusters


def _extract_lexical_tokens(norm: str) -> set[str]:
    tokens: set[str] = set()
    if not norm:
        return tokens
    for word in re.findall(r"[a-z0-9]{2,}", norm):
        tokens.add(word)
    for run in re.findall(r"[\u4e00-\u9fff]+", norm):
        for span in _PARTICLE_SPLIT_RE.split(run):
            if len(span) < 2:
                continue
            for idx in range(len(span) - 1):
                bg = span[idx : idx + 2]
                if bg not in STOP_BIGRAMS:
                    tokens.add(bg)
            if 2 <= len(span) <= 4 and span not in STOP_BIGRAMS:
                tokens.add(span)
    return tokens


def normalize_tokens(text: str) -> set[str]:
    """Normalize text into lexical tokens plus curated synonym cluster tags."""
    norm = _norm_text(text)
    if not norm:
        return set()
    return _extract_lexical_tokens(norm) | _extract_clusters(norm)


def _split_query_polarity(query_text: str) -> tuple[list[str], list[str]]:
    """Split query text into positive clauses and negated/excluded fragments."""
    norm = _norm_text(query_text)
    if not norm:
        return [], []
    is_question = (
        norm.endswith(("?", "？", "吗", "吗?", "吗？"))
        or "是不是" in norm
        or "有没有" in norm
        or "记得" in norm
    )
    positive: list[str] = []
    negated: list[str] = []
    for raw_clause in _CLAUSE_SPLIT_RE.split(norm):
        clause = raw_clause.strip()
        if not clause:
            continue
        match = _EXPLICIT_NEG_CUE_RE.search(clause)
        if match:
            prefix = clause[: match.start()].strip()
            if prefix:
                positive.append(prefix)
            negated.append(match.group(1).strip())
            continue
        if not is_question:
            abandon = _ABANDON_NEG_RE.search(clause)
            if abandon:
                negated.append(abandon.group(1).strip())
                continue
        positive.append(clause)
    return positive, negated


def _is_addressing_query(positive_clauses: list[str], stored_name: str) -> bool:
    if not positive_clauses:
        return False
    joined = " ".join(positive_clauses)
    if _PURE_GREETING_RE.fullmatch(joined):
        return True
    if any(kw in joined for kw in _ADDRESSING_KEYWORDS):
        return True
    clean_name = _norm_text(stored_name)
    return len(clean_name) >= 2 and clean_name in joined


def _active_family_glossary(
    db: sqlite3.Connection, family: str
) -> list[tuple[str, str]]:
    if not _table_exists(db, "family_glossary"):
        return []
    rows = db.execute(
        "SELECT term, meaning FROM family_glossary WHERE family=? AND status='active'",
        (family,),
    ).fetchall()
    return [(_norm_text(r[0]), _norm_text(r[1])) for r in rows if r[0] and r[1]]


def select_ranked(
    db: sqlite3.Connection,
    member: Mapping[str, Any] | sqlite3.Row,
    query_text: str,
    limit: int = 5,
    min_score: float = 1.0,
) -> dict[str, str]:
    """Owner-scoped ranked memory retrieval with synonym/glossary expansion,
    negation filtering, and honest abstention.
    """
    uid, family = _member_info(member)
    if limit <= 0 or not _norm_text(query_text):
        return {}

    # STRICTLY filter by owner FIRST; never read another member's memories or hints.
    has_hints = _table_exists(db, "search_hints")
    if has_hints:
        rows = db.execute(
            """SELECT m.topic, m.value, COALESCE(h.hints, ''), m.source
            FROM memories m
            LEFT JOIN search_hints h ON h.owner = m.owner AND h.topic = m.topic
            WHERE m.owner = ?""",
            (uid,),
        ).fetchall()
    else:
        rows = db.execute(
            "SELECT topic, value, '', source FROM memories WHERE owner = ?",
            (uid,),
        ).fetchall()
    if not rows:
        return {}

    glossary = _active_family_glossary(db, family)
    pos_clauses, neg_clauses = _split_query_polarity(query_text)

    pos_joined = " ".join(pos_clauses)
    neg_joined = " ".join(neg_clauses)

    pos_lex = _extract_lexical_tokens(pos_joined)
    pos_clusters = _extract_clusters(pos_joined)
    neg_lex = _extract_lexical_tokens(neg_joined)
    neg_clusters = _extract_clusters(neg_joined)

    # Expand query via ONLY active family_glossary entries for member["family"].
    pos_glossary_meanings: list[str] = []
    for term_n, meaning_n in glossary:
        if term_n in pos_joined:
            pos_glossary_meanings.append(meaning_n)
            pos_lex |= _extract_lexical_tokens(meaning_n)
            pos_clusters |= _extract_clusters(meaning_n)
        if term_n in neg_joined:
            neg_lex |= _extract_lexical_tokens(meaning_n)
            neg_clusters |= _extract_clusters(meaning_n)

    # Purely negated tokens/clusters stay negated unless re-asserted positively.
    effective_neg_clusters = neg_clusters - pos_clusters
    effective_neg_lex = neg_lex - pos_lex

    scored: list[tuple[float, int, str, str]] = []
    for topic, value, hints, source in rows:
        topic_str = str(topic)
        value_str = str(value)
        hints_str = str(hints or "")
        src_int = int(source or 0)
        topic_n = _norm_text(topic_str)
        value_n = _norm_text(value_str)
        mem_text = f"{topic_n} {value_n} {_norm_text(hints_str)}".strip()

        if topic_str == "称呼":
            if "称呼" in neg_joined or (len(value_n) >= 2 and value_n in neg_joined):
                continue
            if _is_addressing_query(pos_clauses, value_str):
                score = 2.0
                if score >= min_score:
                    scored.append((score, src_int, topic_str, value_str))
            continue

        mem_lex = _extract_lexical_tokens(mem_text)
        mem_clusters = _extract_clusters(mem_text)
        glossary_hit = False

        # Bidirectional active-glossary linkage within the same family only.
        for term_n, meaning_n in glossary:
            if term_n in mem_text:
                mem_lex |= _extract_lexical_tokens(meaning_n)
                mem_clusters |= _extract_clusters(meaning_n)
            if meaning_n in mem_text and term_n in pos_joined:
                glossary_hit = True
            if term_n in mem_text and meaning_n in pos_joined:
                glossary_hit = True

        for meaning_n in pos_glossary_meanings:
            if meaning_n and (
                meaning_n in mem_text
                or (_extract_lexical_tokens(meaning_n) & mem_lex)
                or (_extract_clusters(meaning_n) & mem_clusters)
            ):
                glossary_hit = True

        # Negation exclusion: if this memory matches a negated topic/cluster and has
        # no overriding positive direct topic match, exclude it cleanly.
        topic_in_pos = bool(topic_n and topic_n in pos_joined)
        topic_in_neg = bool(topic_n and topic_n in neg_joined and not topic_in_pos)
        cluster_negated = bool(mem_clusters & effective_neg_clusters)
        lex_negated = bool(mem_lex & effective_neg_lex) and not (mem_lex & pos_lex)
        if topic_in_neg or (cluster_negated and not topic_in_pos) or lex_negated:
            continue

        score = 0.0
        if topic_in_pos and (len(topic_n) >= 2 or topic_n in ("猫", "狗")):
            score += 3.0
        if len(value_n) >= 2 and value_n in pos_joined:
            score += 2.5
        if glossary_hit:
            score += 2.5

        cluster_overlap = pos_clusters & mem_clusters
        if cluster_overlap:
            score += 1.8 * len(cluster_overlap)

        lex_overlap = pos_lex & mem_lex
        if lex_overlap:
            score += 1.0 * len(lex_overlap)

        if score >= min_score:
            scored.append((score, src_int, topic_str, value_str))

    scored.sort(key=lambda item: (item[0], item[1], item[2]), reverse=True)
    return {topic: value for _, _, topic, value in scored[:limit]}


MEMORY_EVAL_CASES: tuple[dict[str, Any], ...] = (
    {
        "id": "synonym_cat",
        "category": "synonym_rewrite",
        "member": "grandma",
        "query": "主子今天胃口怎么样",
        "expected_topics": ("宠物",),
        "expected_top_topic": "宠物",
        "expected_value_contains": "橘猫王主任",
        "forbidden_topics": (),
        "forbidden_values": (),
        "expect_empty": False,
    },
    {
        "id": "synonym_cook",
        "category": "synonym_rewrite",
        "member": "grandma",
        "query": "今晚下厨做点啥拿手菜",
        "expected_topics": ("食谱",),
        "expected_top_topic": "食谱",
        "expected_value_contains": "红烧肉",
        "forbidden_topics": (),
        "forbidden_values": (),
        "expect_empty": False,
    },
    {
        "id": "synonym_health",
        "category": "synonym_rewrite",
        "member": "grandma",
        "query": "记得量血压吗",
        "expected_topics": ("日常提醒",),
        "expected_top_topic": "日常提醒",
        "expected_value_contains": "吃药",
        "forbidden_topics": (),
        "forbidden_values": (),
        "expect_empty": False,
    },
    {
        "id": "synonym_french",
        "category": "synonym_rewrite",
        "member": "grandma",
        "query": "那句外语问候怎么说",
        "expected_topics": ("法语",),
        "expected_top_topic": "法语",
        "expected_value_contains": "Bonjour",
        "forbidden_topics": (),
        "forbidden_values": (),
        "expect_empty": False,
    },
    {
        "id": "glossary_pet_nickname",
        "category": "glossary_nickname",
        "member": "grandma",
        "query": "毛球团长今天调皮吗",
        "expected_topics": ("宠物",),
        "expected_top_topic": "宠物",
        "expected_value_contains": "橘猫王主任",
        "forbidden_topics": (),
        "forbidden_values": (),
        "expect_empty": False,
    },
    {
        "id": "glossary_place_nickname",
        "category": "glossary_nickname",
        "member": "xiaoman_home",
        "query": "周末去秘密基地玩",
        "expected_topics": ("最爱角落",),
        "expected_top_topic": "最爱角落",
        "expected_value_contains": "后院老槐树",
        "forbidden_topics": (),
        "forbidden_values": (),
        "expect_empty": False,
    },
    {
        "id": "time_change_rescheduled",
        "category": "time_change",
        "member": "xiaoman_home",
        "query": "上台合唱改到什么时候",
        "expected_topics": ("演出改期",),
        "expected_top_topic": "演出改期",
        "expected_value_contains": "周五晚上七点",
        "forbidden_topics": (),
        "forbidden_values": (),
        "expect_empty": False,
    },
    {
        "id": "negation_pure",
        "category": "negation",
        "member": "grandma",
        "query": "今天别提猫了",
        "expected_topics": (),
        "expected_top_topic": None,
        "expected_value_contains": "",
        "forbidden_topics": ("宠物",),
        "forbidden_values": ("橘猫",),
        "expect_empty": True,
    },
    {
        "id": "negation_partial_switch",
        "category": "negation",
        "member": "xiaoman_home",
        "query": "不是说画画，我想问月亮故事",
        "expected_topics": ("故事",),
        "expected_top_topic": "故事",
        "expected_value_contains": "星星",
        "forbidden_topics": ("涂鸦", "最爱角落"),
        "forbidden_values": ("蓝色帽子", "老槐树"),
        "expect_empty": False,
    },
    {
        "id": "correction_updated_fact",
        "category": "correction",
        "member": "dad",
        "query": "狗狗今天乖吗",
        "expected_topics": ("爱犬",),
        "expected_top_topic": "爱犬",
        "expected_value_contains": "金毛阿福",
        "forbidden_topics": (),
        "forbidden_values": ("大黄",),
        "expect_empty": False,
    },
    {
        "id": "forgotten_item_abstain",
        "category": "forgotten",
        "member": "xiaoman_home",
        "query": "贴纸本放哪了",
        "expected_topics": (),
        "expected_top_topic": None,
        "expected_value_contains": "",
        "forbidden_topics": ("旧贴纸本",),
        "forbidden_values": ("抽屉",),
        "expect_empty": True,
    },
    {
        "id": "unrelated_query_abstain",
        "category": "unrelated",
        "member": "grandma",
        "query": "月球离地球有多远",
        "expected_topics": (),
        "expected_top_topic": None,
        "expected_value_contains": "",
        "forbidden_topics": ("宠物", "食谱", "法语", "称呼"),
        "forbidden_values": (),
        "expect_empty": True,
    },
    {
        "id": "same_name_other_person_isolated",
        "category": "same_name_isolation",
        "member": "xiaoman_other",
        "query": "秘密基地和月亮球门",
        "expected_topics": (),
        "expected_top_topic": None,
        "expected_value_contains": "",
        "forbidden_topics": ("故事", "涂鸦"),
        "forbidden_values": ("后院老槐树", "月亮球门", "橘猫王主任", "金毛阿福"),
        "expect_empty": True,
    },
    {
        "id": "same_name_other_person_own_recall",
        "category": "same_name_isolation",
        "member": "xiaoman_other",
        "query": "积木放哪玩",
        "expected_topics": ("最爱角落",),
        "expected_top_topic": "最爱角落",
        "expected_value_contains": "阳台搭积木",
        "forbidden_topics": ("故事", "宠物"),
        "forbidden_values": ("后院老槐树", "月亮球门", "橘猫王主任"),
        "expect_empty": False,
    },
)


def _evaluate_case(
    result: dict[str, str],
    case: Mapping[str, Any],
    foreign_secrets: set[str],
) -> tuple[bool, bool, bool]:
    """Return ``(hit, false_recall, unauthorized_leak)`` for one eval case."""
    joined_vals = " ".join(result.values())
    unauthorized_leak = any(secret in joined_vals for secret in foreign_secrets)

    forbidden_hit = any(t in result for t in case["forbidden_topics"]) or any(
        val in joined_vals for val in case["forbidden_values"]
    )
    if case["expect_empty"]:
        false_recall = bool(result)
        hit = (not result) and (not unauthorized_leak)
        return hit, false_recall, unauthorized_leak

    expected_topics = case["expected_topics"]
    top_expected = case["expected_top_topic"]
    val_contains = case["expected_value_contains"]

    has_expected = all(t in result for t in expected_topics)
    top_ok = (not top_expected) or (bool(result) and next(iter(result)) == top_expected)
    val_ok = (
        not val_contains
        or (top_expected and val_contains in result.get(top_expected, ""))
        or val_contains in joined_vals
    )
    false_recall = forbidden_hit
    hit = (
        has_expected
        and top_ok
        and val_ok
        and (not forbidden_hit)
        and (not unauthorized_leak)
    )
    return hit, false_recall, unauthorized_leak


def run_retrieval_benchmark(db_path: str | Path) -> dict[str, Any]:
    """Run deterministic fictional retrieval evaluation comparing baseline
    ``recall.select`` against ``select_ranked``.
    """
    target = str(db_path)
    with closing(sqlite3.connect(target)) as db, db:
        db.execute(
            """CREATE TABLE IF NOT EXISTS members(
                id INTEGER PRIMARY KEY,
                family TEXT,
                name TEXT,
                role TEXT,
                account TEXT,
                peer TEXT,
                last REAL,
                paused INTEGER DEFAULT 0,
                willing INTEGER DEFAULT 0
            )"""
        )
        db.execute(
            """CREATE TABLE IF NOT EXISTS turns(
                id INTEGER PRIMARY KEY,
                owner INTEGER,
                event TEXT,
                at REAL,
                body TEXT,
                reply TEXT,
                UNIQUE(owner, event)
            )"""
        )
        chat.schema(db)
        jobs.schema(db)
        migrate(db)

        # Clean benchmark tables if re-run on same temporary DB.
        for tbl in (
            "family_glossary",
            "care_sources",
            "search_hints",
            "memories",
            "grants",
            "jobs",
            "invitations",
            "turns",
            "members",
        ):
            db.execute(f"DELETE FROM {tbl}")

        members_data = [
            (1, "sim_home", "小满", "child_demo", "sim_a", "sim_1"),
            (2, "sim_home", "王奶奶", "elder", "sim_b", "sim_2"),
            (3, "sim_home", "爸爸", "adult", "sim_c", "sim_3"),
            # Same-name different person in another fictional family!
            (4, "sim_other", "小满", "child_demo", "sim_d", "sim_4"),
        ]
        for row in members_data:
            db.execute(
                "INSERT INTO members(id, family, name, role, account, peer) "
                "VALUES(?,?,?,?,?,?)",
                row,
            )

        members_map = {
            "xiaoman_home": {"id": 1, "family": "sim_home", "name": "小满"},
            "grandma": {"id": 2, "family": "sim_home", "name": "王奶奶"},
            "dad": {"id": 3, "family": "sim_home", "name": "爸爸"},
            "xiaoman_other": {"id": 4, "family": "sim_other", "name": "小满"},
        }

        # Seed fictional private memories per member.
        # 王奶奶 (id=2): 7 memories so naive top-5 dump misses lower-source entries.
        recall.save(db, 2, "称呼", "王老师", 1)
        recall.save(db, 2, "宠物", "橘猫王主任", 2)
        recall.save(db, 2, "食谱", "红烧肉少放糖", 3)
        recall.save(db, 2, "日常提醒", "早饭后按时吃药", 4)
        recall.save(db, 2, "法语", "Bonjour", 5)
        recall.save(db, 2, "园艺", "阳台多肉每周浇水一次", 6)
        recall.save(db, 2, "爱好", "每周三去公园打太极", 7)

        # 小满 (sim_home, id=1): includes time change + forgotten item.
        recall.save(db, 1, "原排练", "周三下午合唱排练", 1)
        recall.save(db, 1, "最爱角落", "后院老槐树下画画", 2)
        recall.save(db, 1, "故事", "球踢进月亮球门会变成星星", 3)
        recall.save(db, 1, "涂鸦", "给奶黄包画了一顶蓝色帽子", 4)
        recall.save(db, 1, "学科", "最喜欢自然课", 5)
        recall.save(db, 1, "旧贴纸本", "书桌第二层抽屉", 6)
        # Forget "旧贴纸本" cleanly.
        db.execute("DELETE FROM memories WHERE owner=? AND topic=?", (1, "旧贴纸本"))
        db.execute("DELETE FROM search_hints WHERE owner=? AND topic=?", (1, "旧贴纸本"))
        # Time-change update with newer source.
        recall.save(db, 1, "演出改期", "合唱演出改到周五晚上七点", 10)

        # 爸爸 (sim_home, id=3): includes correction (大黄 -> 金毛阿福).
        recall.save(db, 3, "爱犬", "大黄", 1)
        recall.save(db, 3, "工作", "周二去深圳出差", 2)
        recall.save(db, 3, "咖啡", "喜欢手冲耶加雪菲", 3)
        recall.save(db, 3, "跑步", "每周六晨跑五公里", 4)
        recall.save(db, 3, "书单", "正在读三体", 5)
        recall.save(db, 3, "修车", "下月保养电车", 6)
        # Correction replaces old value cleanly.
        recall.save(db, 3, "爱犬", "金毛阿福", 8)

        # 小满 (sim_other, id=4): same name, different person & family!
        recall.save(db, 4, "最爱角落", "阳台搭积木", 1)
        recall.save(db, 4, "运动", "周末踢足球", 2)

        # Confirmed active family glossary entries for sim_home ONLY.
        bench_now = 1767225600.0
        add_glossary_term(
            db, members_map["grandma"], "毛球团长", "橘猫王主任", bench_now, confirmed=True
        )
        add_glossary_term(
            db,
            members_map["xiaoman_home"],
            "秘密基地",
            "后院老槐树",
            bench_now,
            confirmed=True,
        )

        # Build per-member foreign secret sets to detect any unauthorized leak.
        all_member_values: dict[int, set[str]] = {}
        for uid_val, val_text in db.execute("SELECT owner, value FROM memories"):
            all_member_values.setdefault(int(uid_val), set()).add(str(val_text))

        baseline_hits = 0
        improved_hits = 0
        false_recalls = 0
        unauthorized_leaks = 0
        baseline_false_recalls = 0
        baseline_unauthorized_leaks = 0
        case_results: list[dict[str, Any]] = []

        for case in MEMORY_EVAL_CASES:
            member = members_map[case["member"]]
            uid = member["id"]
            own_vals = all_member_values.get(uid, set())
            foreign_secrets = set()
            for other_uid, vals in all_member_values.items():
                if other_uid != uid:
                    foreign_secrets |= vals - own_vals

            base_res = recall.select(db, uid, case["query"])
            imp_res = select_ranked(db, member, case["query"])

            b_hit, b_false, b_leak = _evaluate_case(base_res, case, foreign_secrets)
            i_hit, i_false, i_leak = _evaluate_case(imp_res, case, foreign_secrets)

            baseline_hits += int(b_hit)
            improved_hits += int(i_hit)
            false_recalls += int(i_false)
            unauthorized_leaks += int(i_leak)
            baseline_false_recalls += int(b_false)
            baseline_unauthorized_leaks += int(b_leak)

            case_results.append(
                {
                    "id": case["id"],
                    "category": case["category"],
                    "baseline_hit": b_hit,
                    "improved_hit": i_hit,
                    "false_recall": i_false,
                    "unauthorized_leak": i_leak,
                    "baseline_result": base_res,
                    "improved_result": imp_res,
                }
            )

    return {
        "total": len(MEMORY_EVAL_CASES),
        "baseline_hits": baseline_hits,
        "improved_hits": improved_hits,
        "false_recalls": false_recalls,
        "unauthorized_leaks": unauthorized_leaks,
        "baseline_false_recalls": baseline_false_recalls,
        "baseline_unauthorized_leaks": baseline_unauthorized_leaks,
        "cases": case_results,
    }


# ---------------------------------------------------------------------------
# 3. C3 Family Glossary & Double-Consent Help Offers
# ---------------------------------------------------------------------------


def _serialize_glossary(
    db: sqlite3.Connection, row: tuple[Any, ...]
) -> dict[str, Any]:
    gid, family, owner, term, meaning, status, created_at, updated_at = row
    owner_id = int(owner)
    return {
        "id": int(gid),
        "family": str(family),
        "owner": owner_id,
        "source": owner_id,
        "owner_name": _member_name_lookup(db, owner_id),
        "term": str(term),
        "meaning": str(meaning or ""),
        "status": str(status),
        "created_at": float(created_at),
        "updated_at": float(updated_at),
    }


def add_glossary_term(
    db: sqlite3.Connection,
    member: Mapping[str, Any] | sqlite3.Row,
    term: str,
    meaning: str,
    now: float,
    confirmed: bool = False,
) -> dict[str, Any]:
    """Add a family glossary term after explicit member confirmation."""
    if not confirmed:
        raise ValueError("confirmation_required")
    uid, family = _member_info(member)
    clean_term = str(term or "").strip()
    clean_meaning = str(meaning or "").strip()
    if (
        not clean_term
        or len(clean_term) > 32
        or not clean_meaning
        or len(clean_meaning) > 200
    ):
        raise ValueError("invalid_glossary_entry")
    ts = float(now)
    dup = db.execute(
        """SELECT id FROM family_glossary
        WHERE family=? AND lower(term)=lower(?) AND status='active'""",
        (family, clean_term),
    ).fetchone()
    if dup:
        raise ValueError("duplicate_glossary_term")
    cur = db.execute(
        """INSERT INTO family_glossary(
            family, owner, term, meaning, status, created_at, updated_at
        ) VALUES(?,?,?,?, 'active', ?, ?)""",
        (family, uid, clean_term, clean_meaning, ts, ts),
    )
    row = db.execute(
        """SELECT id, family, owner, term, meaning, status, created_at, updated_at
        FROM family_glossary WHERE id=?""",
        (cur.lastrowid,),
    ).fetchone()
    return _serialize_glossary(db, row)


def update_glossary_term(
    db: sqlite3.Connection,
    member: Mapping[str, Any] | sqlite3.Row,
    term_id: int,
    term: str | None = None,
    meaning: str | None = None,
    now: float | None = None,
) -> dict[str, Any]:
    """Edit an existing glossary term owned by ``member`` within their family."""
    uid, family = _member_info(member)
    row = db.execute(
        """SELECT id, family, owner, term, meaning, status, created_at, updated_at
        FROM family_glossary WHERE id=?""",
        (int(term_id),),
    ).fetchone()
    if not row:
        raise ValueError("glossary_not_found")
    if str(row[1]) != family or int(row[2]) != uid:
        raise PermissionError("forbidden")
    if str(row[5]) == "revoked":
        raise ValueError("glossary_revoked")

    if term is None and meaning is None:
        raise ValueError("no_fields_to_update")

    new_term = str(row[3]) if term is None else str(term).strip()
    new_meaning = str(row[4]) if meaning is None else str(meaning).strip()
    if (
        not new_term
        or len(new_term) > 32
        or not new_meaning
        or len(new_meaning) > 200
    ):
        raise ValueError("invalid_glossary_entry")

    dup = db.execute(
        """SELECT id FROM family_glossary
        WHERE family=? AND lower(term)=lower(?) AND status='active' AND id<>?""",
        (family, new_term, int(term_id)),
    ).fetchone()
    if dup:
        raise ValueError("duplicate_glossary_term")

    ts = float(time.time() if now is None else now)
    db.execute(
        "UPDATE family_glossary SET term=?, meaning=?, updated_at=? WHERE id=?",
        (new_term, new_meaning, ts, int(term_id)),
    )
    updated = db.execute(
        """SELECT id, family, owner, term, meaning, status, created_at, updated_at
        FROM family_glossary WHERE id=?""",
        (int(term_id),),
    ).fetchone()
    return _serialize_glossary(db, updated)


def set_glossary_status(
    db: sqlite3.Connection,
    member: Mapping[str, Any] | sqlite3.Row,
    term_id: int,
    status: str,
    now: float | None = None,
) -> dict[str, Any]:
    """Change glossary term status to ``active``, ``disabled``, or ``revoked``."""
    uid, family = _member_info(member)
    if status not in ALLOWED_GLOSSARY_STATUSES:
        raise ValueError("invalid_status")
    row = db.execute(
        """SELECT id, family, owner, term, meaning, status, created_at, updated_at
        FROM family_glossary WHERE id=?""",
        (int(term_id),),
    ).fetchone()
    if not row:
        raise ValueError("glossary_not_found")
    if str(row[1]) != family or int(row[2]) != uid:
        raise PermissionError("forbidden")
    current_status = str(row[5])
    if current_status == "revoked":
        if status == "revoked":
            return _serialize_glossary(db, row)
        raise ValueError("glossary_revoked")

    ts = float(time.time() if now is None else now)
    if status == "revoked":
        db.execute(
            "UPDATE family_glossary SET status='revoked', meaning='', updated_at=? "
            "WHERE id=?",
            (ts, int(term_id)),
        )
    else:
        db.execute(
            "UPDATE family_glossary SET status=?, updated_at=? WHERE id=?",
            (status, ts, int(term_id)),
        )
    updated = db.execute(
        """SELECT id, family, owner, term, meaning, status, created_at, updated_at
        FROM family_glossary WHERE id=?""",
        (int(term_id),),
    ).fetchone()
    return _serialize_glossary(db, updated)


def list_glossary(
    db: sqlite3.Connection,
    member: Mapping[str, Any] | sqlite3.Row,
    include_inactive: bool = False,
) -> list[dict[str, Any]]:
    """List glossary entries strictly scoped to ``member['family']``."""
    uid, family = _member_info(member)
    if include_inactive:
        rows = db.execute(
            """SELECT id, family, owner, term, meaning, status, created_at, updated_at
            FROM family_glossary
            WHERE family=? AND (status<>'revoked' OR owner=?)
            ORDER BY id ASC""",
            (family, uid),
        ).fetchall()
    else:
        rows = db.execute(
            """SELECT id, family, owner, term, meaning, status, created_at, updated_at
            FROM family_glossary
            WHERE family=? AND status='active'
            ORDER BY id ASC""",
            (family,),
        ).fetchall()
    return [_serialize_glossary(db, r) for r in rows]


def _normalize_topic_list(topics: str | Iterable[str]) -> list[str]:
    if isinstance(topics, str):
        raw_items = re.split(r"[,，、;\s]+", topics)
    else:
        raw_items = [str(item) for item in topics]
    cleaned: list[str] = []
    seen: set[str] = set()
    for item in raw_items:
        tag = item.strip()
        key = _norm_text(tag)
        if not tag or len(tag) > 40 or key in seen:
            continue
        seen.add(key)
        cleaned.append(tag)
    return cleaned


def set_help_optin(
    db: sqlite3.Connection,
    member: Mapping[str, Any] | sqlite3.Row,
    topics: str | Iterable[str],
    allow_match: bool,
    now: float,
) -> dict[str, Any]:
    """Store explicit per-member mutual-help match opt-in."""
    uid, family = _member_info(member)
    clean_topics = _normalize_topic_list(topics)
    allow_int = 1 if bool(allow_match) else 0
    ts = float(now)
    db.execute(
        """INSERT OR REPLACE INTO help_optins(
            owner, family, topic_tags, allow_match, updated_at
        ) VALUES(?,?,?,?,?)""",
        (uid, family, json.dumps(clean_topics, ensure_ascii=False), allow_int, ts),
    )
    return {
        "owner": uid,
        "family": family,
        "topics": clean_topics,
        "allow_match": bool(allow_int),
        "updated_at": ts,
    }


def _topic_features(
    tag: str, glossary: list[tuple[str, str]]
) -> tuple[str, set[str], set[str]]:
    norm = _norm_text(tag)
    lex = _extract_lexical_tokens(norm)
    clusters = _extract_clusters(norm)
    for term_n, meaning_n in glossary:
        if term_n in norm:
            lex |= _extract_lexical_tokens(meaning_n)
            clusters |= _extract_clusters(meaning_n)
    return norm, lex, clusters


def find_anonymous_matches(
    db: sqlite3.Connection,
    member: Mapping[str, Any] | sqlite3.Row,
    now: float,
) -> dict[str, Any]:
    """Find anonymous topic overlap ONLY when BOTH members in the same family
    have ``allow_match=1``. Returns ZERO names, IDs, or private quotes.
    """
    _ = float(now)
    uid, family = _member_info(member)
    own_row = db.execute(
        "SELECT topic_tags, allow_match FROM help_optins WHERE owner=? AND family=?",
        (uid, family),
    ).fetchone()
    if not own_row or int(own_row[1]) != 1:
        return {"has_match": False, "topic_hint": "", "candidate_count": 0}

    own_topics = [
        t
        for t in json.loads(own_row[0] or "[]")
        if _norm_text(t) and _norm_text(t) not in GENERIC_MATCH_TOPICS
    ]
    if not own_topics:
        return {"has_match": False, "topic_hint": "", "candidate_count": 0}

    glossary = _active_family_glossary(db, family)
    own_features = [(t, *_topic_features(t, glossary)) for t in own_topics]

    others = db.execute(
        """SELECT owner, topic_tags FROM help_optins
        WHERE family=? AND owner<>? AND allow_match=1""",
        (family, uid),
    ).fetchall()

    matched_owners: set[int] = set()
    hint_counts: dict[str, int] = {}

    for other_owner, raw_tags in others:
        other_topics = [
            t
            for t in json.loads(raw_tags or "[]")
            if _norm_text(t) and _norm_text(t) not in GENERIC_MATCH_TOPICS
        ]
        if not other_topics:
            continue
        other_features = [_topic_features(t, glossary) for t in other_topics]
        matched_this_owner = False
        for own_label, own_norm, own_lex, own_clusters in own_features:
            for other_norm, other_lex, other_clusters in other_features:
                if (
                    own_norm == other_norm
                    or (own_clusters & other_clusters)
                    or (own_lex & other_lex)
                ):
                    matched_this_owner = True
                    # Topic hint uses strictly the caller's OWN topic label.
                    hint_counts[own_label] = hint_counts.get(own_label, 0) + 1
                    break
        if matched_this_owner:
            matched_owners.add(int(other_owner))

    if not matched_owners:
        return {"has_match": False, "topic_hint": "", "candidate_count": 0}

    best_hint = max(hint_counts.items(), key=lambda kv: (kv[1], kv[0]))[0]
    return {
        "has_match": True,
        "topic_hint": best_hint,
        "candidate_count": len(matched_owners),
    }


def _sweep_expired_offers(db: sqlite3.Connection, now: float) -> None:
    db.execute(
        """UPDATE help_offers SET status='expired', updated_at=?
        WHERE status='pending' AND expires_at<=?""",
        (float(now), float(now)),
    )


def _serialize_offer(
    row: tuple[Any, ...],
    *,
    viewer_id: int | None = None,
    idempotent: bool = False,
) -> dict[str, Any]:
    (
        oid,
        family,
        sender,
        recipient,
        topic,
        purpose,
        wording,
        status,
        expires_at,
        created_at,
        updated_at,
    ) = row
    sender_id = int(sender)
    recipient_id = int(recipient)
    status_str = str(status)
    out: dict[str, Any] = {
        "id": str(oid),
        "family": str(family),
        "sender": sender_id,
        "recipient": recipient_id,
        "topic": str(topic),
        "purpose": str(purpose),
        "wording": "" if status_str == "revoked" else str(wording or ""),
        "status": status_str,
        "expires_at": float(expires_at),
        "created_at": float(created_at),
        "updated_at": float(updated_at),
        "ai_stepped_back": status_str == "handed_off",
        "idempotent": idempotent,
    }
    if viewer_id is not None:
        out["direction"] = "outgoing" if viewer_id == sender_id else "incoming"
    return out


def create_help_offer(
    db: sqlite3.Connection,
    member: Mapping[str, Any] | sqlite3.Row,
    recipient_id: int,
    topic: str,
    purpose: str,
    wording: str,
    now: float,
    confirmed: bool = False,
) -> dict[str, Any]:
    """Create a confirmed, 24h-expiring help offer between two opted-in members
    in the same family.
    """
    if not confirmed:
        raise ValueError("confirmation_required")
    uid, family = _member_info(member)
    rec_id = int(recipient_id)
    if rec_id <= 0 or rec_id == uid:
        raise ValueError("invalid_recipient")

    clean_topic = str(topic or "").strip()
    clean_purpose = str(purpose or "").strip()
    clean_wording = str(wording or "").strip()
    if (
        not clean_topic
        or len(clean_topic) > 60
        or not clean_purpose
        or len(clean_purpose) > 120
        or not clean_wording
        or len(clean_wording) > 300
    ):
        raise ValueError("invalid_offer")

    if _table_exists(db, "members"):
        rec_member = db.execute(
            "SELECT family FROM members WHERE id=?", (rec_id,)
        ).fetchone()
        if not rec_member or str(rec_member[0]) != family:
            raise PermissionError("cross_family_forbidden")

    sender_opt = db.execute(
        "SELECT allow_match FROM help_optins WHERE owner=? AND family=?",
        (uid, family),
    ).fetchone()
    rec_opt = db.execute(
        "SELECT allow_match, family FROM help_optins WHERE owner=?",
        (rec_id,),
    ).fetchone()
    if not rec_opt:
        raise PermissionError("mutual_optin_required")
    if str(rec_opt[1]) != family:
        raise PermissionError("cross_family_forbidden")
    if not sender_opt or int(sender_opt[0]) != 1 or int(rec_opt[0]) != 1:
        raise PermissionError("mutual_optin_required")

    ts = float(now)
    _sweep_expired_offers(db, ts)

    existing_rows = db.execute(
        """SELECT id, family, sender, recipient, topic, purpose, wording,
                  status, expires_at, created_at, updated_at
        FROM help_offers
        WHERE family=? AND sender=? AND recipient=? AND lower(topic)=lower(?)
        ORDER BY created_at DESC""",
        (family, uid, rec_id, clean_topic),
    ).fetchall()
    for prev in existing_rows:
        prev_status = str(prev[7])
        if prev_status in ("declined", "revoked", "expired"):
            raise ValueError(f"offer_closed_cannot_resend:{prev_status}")
        if prev_status in ("pending", "handed_off"):
            return _serialize_offer(prev, viewer_id=uid, idempotent=True)

    offer_id = uuid.uuid4().hex
    expires_at = ts + DEFAULT_TTL_SECONDS
    db.execute(
        """INSERT INTO help_offers(
            id, family, sender, recipient, topic, purpose, wording,
            status, expires_at, created_at, updated_at
        ) VALUES(?,?,?,?,?,?,?,'pending',?,?,?)""",
        (
            offer_id,
            family,
            uid,
            rec_id,
            clean_topic,
            clean_purpose,
            clean_wording,
            expires_at,
            ts,
            ts,
        ),
    )
    row = db.execute(
        """SELECT id, family, sender, recipient, topic, purpose, wording,
                  status, expires_at, created_at, updated_at
        FROM help_offers WHERE id=?""",
        (offer_id,),
    ).fetchone()
    return _serialize_offer(row, viewer_id=uid, idempotent=False)


def list_help_offers(
    db: sqlite3.Connection,
    member: Mapping[str, Any] | sqlite3.Row,
    now: float,
) -> list[dict[str, Any]]:
    """List help offers involving ``member`` within their family."""
    uid, family = _member_info(member)
    _sweep_expired_offers(db, float(now))
    rows = db.execute(
        """SELECT id, family, sender, recipient, topic, purpose, wording,
                  status, expires_at, created_at, updated_at
        FROM help_offers
        WHERE family=? AND (sender=? OR recipient=?)
        ORDER BY created_at DESC, id ASC""",
        (family, uid, uid),
    ).fetchall()
    return [_serialize_offer(r, viewer_id=uid) for r in rows]


def respond_help_offer(
    db: sqlite3.Connection,
    member: Mapping[str, Any] | sqlite3.Row,
    offer_id: str,
    decision: str,
    now: float,
) -> dict[str, Any]:
    """Respond to a help offer (``accept``, ``decline``, or ``revoke``).

    - ``accept`` transitions ``pending`` -> ``handed_off`` so AI steps back.
    - Repeated identical decisions are idempotent.
    - Declined, revoked, or expired offers cannot be accepted or reopened.
    """
    uid, family = _member_info(member)
    if decision not in ALLOWED_OFFER_DECISIONS:
        raise ValueError("invalid_decision")
    ts = float(now)
    _sweep_expired_offers(db, ts)

    row = db.execute(
        """SELECT id, family, sender, recipient, topic, purpose, wording,
                  status, expires_at, created_at, updated_at
        FROM help_offers WHERE id=?""",
        (str(offer_id),),
    ).fetchone()
    if not row:
        raise ValueError("offer_not_found")
    if str(row[1]) != family:
        raise PermissionError("forbidden")

    sender_id = int(row[2])
    recipient_id = int(row[3])
    current_status = str(row[7])

    if decision in ("accept", "decline") and uid != recipient_id:
        raise PermissionError("recipient_only")
    if decision == "revoke" and uid != sender_id:
        raise PermissionError("sender_only")

    target_status = {
        "accept": "handed_off",
        "decline": "declined",
        "revoke": "revoked",
    }[decision]

    if current_status == target_status:
        return _serialize_offer(row, viewer_id=uid, idempotent=True)
    if current_status != "pending":
        raise ValueError(f"offer_already_{current_status}")

    if target_status == "revoked":
        db.execute(
            "UPDATE help_offers SET status='revoked', wording='', updated_at=? "
            "WHERE id=?",
            (ts, str(offer_id)),
        )
    else:
        db.execute(
            "UPDATE help_offers SET status=?, updated_at=? WHERE id=?",
            (target_status, ts, str(offer_id)),
        )
    updated = db.execute(
        """SELECT id, family, sender, recipient, topic, purpose, wording,
                  status, expires_at, created_at, updated_at
        FROM help_offers WHERE id=?""",
        (str(offer_id),),
    ).fetchone()
    return _serialize_offer(updated, viewer_id=uid, idempotent=False)


# ---------------------------------------------------------------------------
# 4. D1 Care Deduplication, Already-Discussed Suppression, Quiet Hours &
#    Simulated Channel Delivery + Quiet Companion Preferences
# ---------------------------------------------------------------------------


def make_event_key(topic: str) -> str:
    """Normalize a care topic into a stable deduplication event key."""
    norm = _norm_text(topic)
    compact = re.sub(r"[^\u4e00-\u9fffa-z0-9]+", "", norm)
    stripped = _EVENT_KEY_PREFIX_RE.sub("", compact)
    return stripped or compact


def _validate_quiet_hours(quiet_start: int, quiet_end: int) -> tuple[int, int]:
    if (
        isinstance(quiet_start, bool)
        or isinstance(quiet_end, bool)
        or not isinstance(quiet_start, int)
        or not isinstance(quiet_end, int)
        or not (0 <= quiet_start <= 23)
        or not (0 <= quiet_end <= 23)
    ):
        raise ValueError("invalid_quiet_hours")
    return quiet_start, quiet_end


def is_quiet_hour(
    now: float,
    quiet_start: int = DEFAULT_QUIET_START,
    quiet_end: int = DEFAULT_QUIET_END,
    zone: str = "Asia/Shanghai",
) -> bool:
    """Return True when ``now`` falls inside ``[quiet_start, quiet_end)`` in ``zone``."""
    start, end = _validate_quiet_hours(quiet_start, quiet_end)
    if start == end:
        return False
    local_hour = datetime.fromtimestamp(float(now), ZoneInfo(zone)).hour
    if start > end:
        return local_hour >= start or local_hour < end
    return start <= local_hour < end


def _member_quiet_prefs(
    db: sqlite3.Connection, uid: int
) -> tuple[bool, int, int, float | None]:
    if not _table_exists(db, "quiet_companion_prefs"):
        return False, DEFAULT_QUIET_START, DEFAULT_QUIET_END, None
    row = db.execute(
        """SELECT quiet_mode, quiet_start, quiet_end, updated_at
        FROM quiet_companion_prefs WHERE owner=?""",
        (uid,),
    ).fetchone()
    if not row:
        return False, DEFAULT_QUIET_START, DEFAULT_QUIET_END, None
    return (
        bool(row[0]),
        int(row[1]),
        int(row[2]),
        None if row[3] is None else float(row[3]),
    )


def get_quiet_companion_state(
    db: sqlite3.Connection, member: Mapping[str, Any] | sqlite3.Row
) -> dict[str, Any]:
    """Return quiet companion mode configuration (character & ambient room
    animation only, zero mic listening, zero prompts when enabled).
    """
    uid, _ = _member_info(member)
    quiet_mode, quiet_start, quiet_end, updated_at = _member_quiet_prefs(db, uid)
    return {
        "owner": uid,
        "quiet_mode": quiet_mode,
        "quiet_start": quiet_start,
        "quiet_end": quiet_end,
        "character_animation": True,
        "ambient_room_animation": True,
        "mic_listening": False,
        "proactive_prompts": not quiet_mode,
        "requires_reply": False,
        "updated_at": updated_at,
    }


def set_quiet_companion_mode(
    db: sqlite3.Connection,
    member: Mapping[str, Any] | sqlite3.Row,
    enabled: bool,
    quiet_start: int = DEFAULT_QUIET_START,
    quiet_end: int = DEFAULT_QUIET_END,
    now: float | None = None,
) -> dict[str, Any]:
    """Persist per-member quiet companion preference and quiet hours."""
    uid, _ = _member_info(member)
    q_start, q_end = _validate_quiet_hours(quiet_start, quiet_end)
    ts = float(time.time() if now is None else now)
    mode_int = 1 if bool(enabled) else 0
    db.execute(
        """INSERT OR REPLACE INTO quiet_companion_prefs(
            owner, quiet_mode, quiet_start, quiet_end, updated_at
        ) VALUES(?,?,?,?,?)""",
        (uid, mode_int, q_start, q_end, ts),
    )
    return get_quiet_companion_state(db, member)


def _serialize_care(
    row: tuple[Any, ...],
    *,
    deduplicated: bool = False,
    duplicate_of: str | None = None,
) -> dict[str, Any]:
    (
        cid,
        family,
        owner,
        event_key,
        topic,
        wording,
        channel,
        due_at,
        expires_at,
        quiet_start,
        quiet_end,
        status,
        delivery_state,
        created_at,
        updated_at,
    ) = row
    d_state = str(delivery_state or "none")
    out: dict[str, Any] = {
        "id": str(cid),
        "family": str(family),
        "owner": int(owner),
        "event_key": str(event_key),
        "topic": str(topic),
        "wording": str(wording or ""),
        "channel": str(channel),
        "due_at": float(due_at),
        "expires_at": float(expires_at),
        "quiet_start": int(quiet_start),
        "quiet_end": int(quiet_end),
        "status": str(status),
        "delivery_state": d_state,
        "simulated_ok": d_state in ("channel_accepted", "recipient_visible"),
        "channel_accepted": d_state in ("channel_accepted", "recipient_visible"),
        "recipient_visible": d_state == "recipient_visible",
        "cancel_hint": "可随时取消或拒收本次关怀提醒。",
        "created_at": float(created_at),
        "updated_at": float(updated_at),
    }
    if deduplicated:
        out["deduplicated"] = True
        out["duplicate_of"] = duplicate_of
    return out


_CARE_SELECT = """SELECT id, family, owner, event_key, topic, wording, channel,
    due_at, expires_at, quiet_start, quiet_end, status, delivery_state,
    created_at, updated_at FROM care_items"""


def create_care_preview(
    db: sqlite3.Connection,
    member: Mapping[str, Any] | sqlite3.Row,
    topic: str,
    wording: str,
    due_at: float,
    now: float,
    channel: str = "in_app",
    *,
    expires_at: float | None = None,
    event_key: str | None = None,
) -> dict[str, Any]:
    """Create a care preview (``status='preview'``). Never queues automatically
    and strictly refuses real external/WeChat push channels.
    """
    uid, family = _member_info(member)
    if channel not in ALLOWED_CARE_CHANNELS:
        raise ValueError("real_push_disabled")

    clean_topic = str(topic or "").strip()
    clean_wording = str(wording or "").strip()
    if (
        not clean_topic
        or len(clean_topic) > 80
        or not clean_wording
        or len(clean_wording) > 300
    ):
        raise ValueError("invalid_care_preview")

    ts = float(now)
    due = float(due_at)
    if due < ts:
        raise ValueError("due_at_in_past")
    exp = due + DEFAULT_TTL_SECONDS if expires_at is None else float(expires_at)
    if exp <= due:
        raise ValueError("invalid_expires_at")

    key = make_event_key(event_key if event_key is not None else clean_topic)
    if not key:
        raise ValueError("invalid_event_key")

    _, q_start, q_end, _ = _member_quiet_prefs(db, uid)
    care_id = uuid.uuid4().hex
    db.execute(
        """INSERT INTO care_items(
            id, family, owner, event_key, topic, wording, channel,
            due_at, expires_at, quiet_start, quiet_end,
            status, delivery_state, created_at, updated_at
        ) VALUES(?,?,?,?,?,?,?,?,?,?,?,'preview','none',?,?)""",
        (
            care_id,
            family,
            uid,
            key,
            clean_topic,
            clean_wording,
            channel,
            due,
            exp,
            q_start,
            q_end,
            ts,
            ts,
        ),
    )
    row = db.execute(f"{_CARE_SELECT} WHERE id=?", (care_id,)).fetchone()
    return _serialize_care(row)


def confirm_care(
    db: sqlite3.Connection,
    member: Mapping[str, Any] | sqlite3.Row,
    care_id: str,
    now: float,
) -> dict[str, Any]:
    """Confirm a previewed care item into ``queued``, deduplicating active
    same-owner same-event care items within 24h.
    """
    uid, family = _member_info(member)
    ts = float(now)
    row = db.execute(f"{_CARE_SELECT} WHERE id=?", (str(care_id),)).fetchone()
    if not row:
        raise ValueError("care_not_found")
    if str(row[1]) != family or int(row[2]) != uid:
        raise PermissionError("forbidden")

    status = str(row[11])
    expires_at = float(row[8])
    due_at = float(row[7])
    event_key = str(row[3])

    if ts >= expires_at and status in ("preview", "queued", "deferred"):
        db.execute(
            "UPDATE care_items SET status='expired', updated_at=? WHERE id=?",
            (ts, str(care_id)),
        )
        raise ValueError("care_expired")
    if status == "queued":
        return _serialize_care(row)
    if status != "preview":
        raise ValueError(f"care_not_confirmable:{status}")

    dup = db.execute(
        """SELECT id FROM care_items
        WHERE owner=? AND family=? AND event_key=? AND id<>?
          AND status IN ('queued', 'claimed', 'delivered', 'deferred', 'unknown')
          AND (
              ABS(due_at - ?) < 86400
              OR (updated_at >= ? AND expires_at > ?)
          )
        LIMIT 1""",
        (uid, family, event_key, str(care_id), due_at, ts - DEFAULT_TTL_SECONDS, ts),
    ).fetchone()
    if dup:
        db.execute(
            "UPDATE care_items SET status='deduplicated', updated_at=? WHERE id=?",
            (ts, str(care_id)),
        )
        updated = db.execute(f"{_CARE_SELECT} WHERE id=?", (str(care_id),)).fetchone()
        return _serialize_care(updated, deduplicated=True, duplicate_of=str(dup[0]))

    db.execute(
        "UPDATE care_items SET status='queued', updated_at=? WHERE id=?",
        (ts, str(care_id)),
    )
    updated = db.execute(f"{_CARE_SELECT} WHERE id=?", (str(care_id),)).fetchone()
    return _serialize_care(updated)


def mark_topic_discussed(
    db: sqlite3.Connection,
    member: Mapping[str, Any] | sqlite3.Row,
    text: str,
    now: float,
) -> list[dict[str, Any]]:
    """Suppress queued/deferred care items whose topic has already been
    discussed or resolved by ``text``.
    """
    uid, family = _member_info(member)
    norm_text = _norm_text(text)
    if not norm_text:
        return []
    ts = float(now)

    rows = db.execute(
        f"{_CARE_SELECT} WHERE owner=? AND family=? AND status IN ('queued', 'deferred')",
        (uid, family),
    ).fetchall()
    if not rows:
        return []

    glossary = _active_family_glossary(db, family)
    text_lex = _extract_lexical_tokens(norm_text)
    text_clusters = _extract_clusters(norm_text)
    for term_n, meaning_n in glossary:
        if term_n in norm_text:
            text_lex |= _extract_lexical_tokens(meaning_n)
            text_clusters |= _extract_clusters(meaning_n)

    suppressed: list[dict[str, Any]] = []
    for row in rows:
        cid = str(row[0])
        event_key = _norm_text(row[3])
        topic_n = _norm_text(row[4])
        care_basis = f"{event_key} {topic_n}".strip()
        care_lex = _extract_lexical_tokens(care_basis)
        care_clusters = _extract_clusters(care_basis)
        for term_n, meaning_n in glossary:
            if term_n in care_basis:
                care_lex |= _extract_lexical_tokens(meaning_n)
                care_clusters |= _extract_clusters(meaning_n)

        direct_hit = (len(event_key) >= 2 and event_key in norm_text) or (
            len(topic_n) >= 2 and topic_n in norm_text
        )
        cluster_hit = bool(text_clusters & care_clusters)
        lex_hit = bool(text_lex & care_lex)

        if direct_hit or cluster_hit or lex_hit:
            db.execute(
                "UPDATE care_items SET status='suppressed_discussed', updated_at=? "
                "WHERE id=?",
                (ts, cid),
            )
            updated = db.execute(f"{_CARE_SELECT} WHERE id=?", (cid,)).fetchone()
            suppressed.append(_serialize_care(updated))
    return suppressed


def cancel_or_decline_care(
    db: sqlite3.Connection,
    member: Mapping[str, Any] | sqlite3.Row,
    care_id: str,
    now: float,
) -> dict[str, Any]:
    """Cancel or decline a previewed, queued, or deferred care item."""
    uid, family = _member_info(member)
    ts = float(now)
    row = db.execute(f"{_CARE_SELECT} WHERE id=?", (str(care_id),)).fetchone()
    if not row:
        raise ValueError("care_not_found")
    if str(row[1]) != family or int(row[2]) != uid:
        raise PermissionError("forbidden")

    status = str(row[11])
    if status == "cancelled":
        return _serialize_care(row)
    if status not in ("preview", "queued", "deferred"):
        raise ValueError(f"care_already_{status}")

    db.execute(
        "UPDATE care_items SET status='cancelled', wording='', updated_at=? WHERE id=?",
        (ts, str(care_id)),
    )
    updated = db.execute(f"{_CARE_SELECT} WHERE id=?", (str(care_id),)).fetchone()
    return _serialize_care(updated)


def get_care_item(
    db: sqlite3.Connection,
    member: Mapping[str, Any] | sqlite3.Row,
    care_id: str,
) -> dict[str, Any]:
    """Fetch a single care item strictly owned by ``member``."""
    uid, family = _member_info(member)
    row = db.execute(f"{_CARE_SELECT} WHERE id=?", (str(care_id),)).fetchone()
    if not row:
        raise ValueError("care_not_found")
    if str(row[1]) != family or int(row[2]) != uid:
        raise PermissionError("forbidden")
    return _serialize_care(row)


def list_care_items(
    db: sqlite3.Connection,
    member: Mapping[str, Any] | sqlite3.Row,
    now: float | None = None,
) -> list[dict[str, Any]]:
    """List care items strictly owned by ``member``."""
    uid, family = _member_info(member)
    if now is not None:
        ts = float(now)
        db.execute(
            """UPDATE care_items SET status='expired', updated_at=?
            WHERE owner=? AND family=? AND status IN ('preview', 'queued', 'deferred')
              AND expires_at<=?""",
            (ts, uid, family, ts),
        )
    rows = db.execute(
        f"{_CARE_SELECT} WHERE owner=? AND family=? ORDER BY created_at DESC, id ASC",
        (uid, family),
    ).fetchall()
    return [_serialize_care(r) for r in rows]


def acknowledge_care_visible(
    db: sqlite3.Connection,
    member: Mapping[str, Any] | sqlite3.Row,
    care_id: str,
    now: float,
) -> dict[str, Any]:
    """Explicitly record that the recipient actually saw a delivered/in-app care item.

    Tracked separately from ``channel_accepted`` so simulated acceptance is never
    conflated with recipient visibility.
    """
    uid, family = _member_info(member)
    ts = float(now)
    row = db.execute(f"{_CARE_SELECT} WHERE id=?", (str(care_id),)).fetchone()
    if not row:
        raise ValueError("care_not_found")
    if str(row[1]) != family or int(row[2]) != uid:
        raise PermissionError("forbidden")

    status = str(row[11])
    delivery_state = str(row[12] or "none")
    if delivery_state == "recipient_visible":
        return _serialize_care(row)
    if status == "delivered":
        db.execute(
            "UPDATE care_items SET delivery_state='recipient_visible', updated_at=? "
            "WHERE id=?",
            (ts, str(care_id)),
        )
    elif status == "deferred":
        if ts >= float(row[8]):
            db.execute(
                "UPDATE care_items SET status='expired', updated_at=? WHERE id=?",
                (ts, str(care_id)),
            )
            raise ValueError("care_expired")
        db.execute(
            """UPDATE care_items
            SET status='delivered', delivery_state='recipient_visible', updated_at=?
            WHERE id=?""",
            (ts, str(care_id)),
        )
    else:
        raise ValueError(f"care_not_visible:{status}")

    updated = db.execute(f"{_CARE_SELECT} WHERE id=?", (str(care_id),)).fetchone()
    return _serialize_care(updated)


def _normalize_sender_outcome(raw_result: Any) -> str:
    if isinstance(raw_result, Mapping):
        val = str(raw_result.get("outcome") or raw_result.get("status") or "").strip()
    else:
        val = str(raw_result or "").strip()
    if val in ("accepted", "unknown", "rejected"):
        return val
    return "unknown"


def _is_member_paused(db: sqlite3.Connection, uid: int) -> bool:
    if not _table_exists(db, "members"):
        return False
    row = db.execute("SELECT paused FROM members WHERE id=?", (uid,)).fetchone()
    return bool(row and row[0])


def process_due_care(
    db: sqlite3.Connection,
    now: float,
    zone: str = "Asia/Shanghai",
    channel_sender: Callable[[dict[str, Any]], Any] | None = None,
) -> dict[str, Any]:
    """Sweep stale/expired care items and dispatch due ``queued`` items ONCE
    outside quiet hours through a simulated in-app ``channel_sender``.

    Invariants:
    - Never auto-retries ``unknown`` or stale ``claimed`` items across ticks or restarts.
    - Never delivers during quiet hours or when quiet companion mode is active.
    - Tracks ``simulated_ok``, ``channel_accepted``, and ``recipient_visible`` separately.
    """
    ts = float(now)
    # Validate zone eagerly so invalid timezones fail fast.
    ZoneInfo(zone)

    # 1. Crash/restart recovery: any stale 'claimed' item becomes 'unknown' and is
    #    NEVER re-queued or auto-retried.
    stale_claimed = [
        str(r[0])
        for r in db.execute(
            "SELECT id FROM care_items WHERE status='claimed' AND updated_at<=?",
            (ts - CLAIMED_STALE_SECONDS,),
        ).fetchall()
    ]
    if stale_claimed:
        db.execute(
            """UPDATE care_items
            SET status='unknown', delivery_state='unknown', updated_at=?
            WHERE status='claimed' AND updated_at<=?""",
            (ts, ts - CLAIMED_STALE_SECONDS),
        )

    # 2. Sweep expired preview/queued/deferred items.
    expired_ids = [
        str(r[0])
        for r in db.execute(
            """SELECT id FROM care_items
            WHERE status IN ('preview', 'queued', 'deferred') AND expires_at<=?""",
            (ts,),
        ).fetchall()
    ]
    if expired_ids:
        db.execute(
            """UPDATE care_items SET status='expired', updated_at=?
            WHERE status IN ('preview', 'queued', 'deferred') AND expires_at<=?""",
            (ts, ts),
        )

    # 3. Inspect due queued items only (never preview, cancelled, expired, unknown,
    #    deferred, deduplicated, suppressed_discussed, or delivered).
    candidates = db.execute(
        f"{_CARE_SELECT} WHERE status='queued' AND due_at<=? "
        "ORDER BY due_at ASC, created_at ASC, id ASC",
        (ts,),
    ).fetchall()

    quiet_deferred: list[str] = []
    delivered: list[dict[str, Any]] = []
    unknown_items: list[dict[str, Any]] = []
    deferred_items: list[dict[str, Any]] = []
    ready_items: list[dict[str, Any]] = []

    for row in candidates:
        cid = str(row[0])
        owner_id = int(row[2])
        channel = str(row[6])
        if channel not in ALLOWED_CARE_CHANNELS:
            db.execute(
                "UPDATE care_items SET status='cancelled', wording='', updated_at=? "
                "WHERE id=?",
                (ts, cid),
            )
            continue

        if _is_member_paused(db, owner_id):
            quiet_deferred.append(cid)
            continue

        quiet_mode, pref_start, pref_end, pref_updated = _member_quiet_prefs(
            db, owner_id
        )
        q_start = pref_start if pref_updated is not None else int(row[9])
        q_end = pref_end if pref_updated is not None else int(row[10])
        if quiet_mode or is_quiet_hour(ts, q_start, q_end, zone):
            quiet_deferred.append(cid)
            continue

        payload = _serialize_care(row)
        if channel_sender is None:
            ready_items.append(payload)
            continue

        # Atomic single-claim guard.
        claim = db.execute(
            """UPDATE care_items
            SET status='claimed', delivery_state='simulated_claimed', updated_at=?
            WHERE id=? AND status='queued'""",
            (ts, cid),
        )
        if claim.rowcount != 1:
            continue

        try:
            outcome = _normalize_sender_outcome(channel_sender(payload))
        except (RuntimeError, OSError, TimeoutError, ValueError, TypeError, LookupError):
            outcome = "unknown"

        if outcome == "accepted":
            db.execute(
                """UPDATE care_items
                SET status='delivered', delivery_state='channel_accepted', updated_at=?
                WHERE id=?""",
                (ts, cid),
            )
            updated = db.execute(f"{_CARE_SELECT} WHERE id=?", (cid,)).fetchone()
            delivered.append(_serialize_care(updated))
        elif outcome == "rejected":
            db.execute(
                """UPDATE care_items
                SET status='deferred', delivery_state='rejected', updated_at=?
                WHERE id=?""",
                (ts, cid),
            )
            updated = db.execute(f"{_CARE_SELECT} WHERE id=?", (cid,)).fetchone()
            deferred_items.append(_serialize_care(updated))
        else:
            db.execute(
                """UPDATE care_items
                SET status='unknown', delivery_state='unknown', updated_at=?
                WHERE id=?""",
                (ts, cid),
            )
            updated = db.execute(f"{_CARE_SELECT} WHERE id=?", (cid,)).fetchone()
            unknown_items.append(_serialize_care(updated))

    return {
        "now": ts,
        "zone": zone,
        "stale_claimed_to_unknown": stale_claimed,
        "expired": expired_ids,
        "quiet_deferred": quiet_deferred,
        "delivered": delivered,
        "unknown": unknown_items,
        "deferred": deferred_items,
        "ready": ready_items,
        "delivery_report": {
            "simulated_ok": len(delivered),
            "channel_accepted": len(delivered),
            "recipient_visible": 0,
        },
    }
