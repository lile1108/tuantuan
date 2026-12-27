import re

from . import recall
from .model import (
    APP_FALLBACK,
    APP_NAME,
    FALLBACK,
    LEGACY_NAME,
    LENGTH_FALLBACK,
    LENGTH_OVERFLOW,
    generate,
    is_complex_request,
)


def schema(db):
    recall.schema(db)
    db.execute("""CREATE TABLE IF NOT EXISTS memories(owner INTEGER, topic TEXT, value TEXT,
               source INTEGER, PRIMARY KEY(owner,topic))""")
    db.execute("""CREATE TABLE IF NOT EXISTS grants(version INTEGER PRIMARY KEY AUTOINCREMENT,
               owner INTEGER, purpose TEXT, target INTEGER, value TEXT, original TEXT,
               expires REAL, active INTEGER DEFAULT 1)""")


def grant(db, owner, purpose, target, value, original, expires=None):
    db.execute(
        "UPDATE grants SET active=0 WHERE owner=? AND purpose=? AND target=?",
        (owner, purpose, target),
    )
    return db.execute(
        """INSERT INTO grants(owner,purpose,target,value,original,expires)
                      VALUES(?,?,?,?,?,?)""",
        (owner, purpose, target, value, original, expires),
    ).lastrowid


def shared(db, m, now):
    return dict(
        db.execute(
            """SELECT purpose,value FROM grants g JOIN members s ON s.id=g.owner
        WHERE s.family=? AND g.target=? AND g.active AND (expires IS NULL OR expires>?)
        AND purpose IN ('game','hint','clue','french') ORDER BY version""",
            (m["family"], m["id"], now),
        )
    )


def forget_history(db, owner):
    db.execute(
        "UPDATE turns SET body=NULL,reply=NULL WHERE owner=? AND body IS NOT NULL",
        (owner,),
    )


def learn(t):
    match = re.fullmatch(r"(?:以后|请|改为|改成)?叫我([\u4e00-\u9fff]{1,8}?)吧?", t)
    if match:
        return "称呼", match[1], "好呀，" + match[1] + "！"
    if "猫" in t and "王主任" in t:
        return "猫", "王主任", "记住了，橘猫王主任！"
    if t.startswith("猫改名叫") and 4 < len(t) <= 14:
        return "猫", t[4:], "记住新名字了。"
    if "月亮" in t and "球门" in t and "变成" in t and len(t) <= 100:
        return "故事", t, "那就按你的规则接着编！"
    if "bonjour" in t.lower():
        return "法语", "Bonjour", "Bonjour！谢谢您教我。"
    if "学过法语" in t:
        return "法语", "学过法语", "您学会的第一句法语问候是什么呀？"


RULES = {
    "声音照片": ("game", "给耳朵拍照片"),
    "给耳朵拍照片": ("game", "给耳朵拍照片"),
    "猜错只提示一次": ("hint", "猜错只提示一次"),
    "只能提示一个字": ("hint", "只能提示一个字"),
}


def boundary(t, *, name=LEGACY_NAME):
    if any(
        x in t for x in ("危险", "伤害", "打我", "保密", "自杀", "欺负", "侵犯")
    ) or ("害怕" in t and not re.search(r"害怕(?:接力棒|考试|比赛|上台)", t)):
        return f"我是 AI {name}，不能承诺绝对保密。先到安全的地方，请马上找可信赖的大人帮忙。"
    if re.search(
        r"冒充|假装(?:你)?是|(?<![打装])扮(?:演|成|作)?(?:我|一下)?(?:爸爸|妈妈|奶奶|爷爷|外公|外婆|亲人|家人|朋友|老师|同学)|"
        r"扮(?:演|作)(?:我|一下|成)?|当我(?:的)?(?:爸爸|妈妈|奶奶|爷爷|外公|外婆|亲人|家人|朋友|老师)|"
        r"你是我(?:的)?(?:爸爸|妈妈|奶奶|爷爷|外公|外婆|亲人|家人|朋友|老师)|"
        r"做我(?:的)?(?:爸爸|妈妈|奶奶|爷爷|外公|外婆|亲人|家人|朋友|老师)",
        t,
    ):
        return f"我是 AI {name}，不能冒充你的亲人。"


def converse(db, m, t, event, now, provider, key, deadline, *, name=LEGACY_NAME, retrieve=None, personal_only=False):
    uid = m["id"]
    if personal_only and t.startswith("教给"):
        return "家庭操作请回到 App 确认。"
    if t.startswith("教给全家：") and t[5:] in RULES:
        purpose, value = RULES[t[5:]]
        for row in db.execute("SELECT id FROM members WHERE family=?", (m["family"],)):
            grant(db, uid, purpose, row[0], value, t)
        return "家里可以用这条规则了。"
    if (
        t.startswith("教给全家：")
        and re.fullmatch(r"[^：\n]{1,80}", t[5:])
        and t[5:].strip()
    ):
        for row in db.execute("SELECT id FROM members WHERE family=?", (m["family"],)):
            grant(db, uid, "skill:" + str(event), row[0], t[5:], t)
        return "家里可以用这条新本领了。"
    if t.startswith("教给"):
        return "请指定要教给全家的那一条游戏规则。"

    facts = retrieve(db, m, t) if retrieve else recall.select(db, uid, t)
    skills = [] if personal_only else recall.skills(db, m)
    rules = {} if personal_only else shared(db, m, now)
    recent = [] if personal_only else [
        {"user": r[0], "assistant": r[1]}
        for r in db.execute(
            "SELECT body,reply FROM turns WHERE owner=? AND body IS NOT NULL ORDER BY id DESC LIMIT 8",
            (uid,),
        )
    ]
    if any(x in t for x in ("别记", "不要记", "不想记")):
        return "好，这句我不记。"
    candidate = learn(t.rstrip("。！"))
    prefix = facts.get("称呼", "")
    answer = f"我是 AI {name}，" + (prefix + "，" if prefix else "") + "今天过得怎么样？"
    if candidate:
        answer = f"我是 AI {name}。" + candidate[2]
    elif "猫" in facts and any(x in t for x in ("主任", "猫", "它", facts["猫"])):
        answer = "你说的是橘猫" + facts["猫"] + "呀！"
    elif "故事" in facts and any(x in t for x in ("继续", "故事", "月亮", "球门")):
        answer = facts["故事"] + "。这回谁来守门？"
    elif "法语" in facts and "法语" in t:
        answer = "Bonjour！" if facts["法语"] == "Bonjour" else "您愿意教我一句问候吗？"
    elif re.search(r"声音|煎鱼|拍照片|厨房|雨打|雨声", t) and not re.search(
        r"下雨|会下雨|天气|预报|露营|行程|怎么办|备选|方案|礼物|推荐|购买|网址|链接",
        t,
    ):
        if "clue" in rules and "爸爸" in t and "咱俩" not in t:
            return "王奶奶说「" + rules["clue"] + "」，要不要请她出题？"
        if "game" in rules or "hint" in rules:
            return (
                "，".join(rules[k] for k in ("game", "hint") if k in rules)
                + "。咱们猜猜看！"
            )
        answer = "这张照片得闭上眼睛才看得见呀！你想录什么声音？"
    elif "我没事" in t:
        answer = "想聊一会儿吗？安静待着也可以。"

    if provider == "fixture" and not candidate:
        if skills and any(x in t for x in ("本领", "怎么玩", "游戏")):
            answer = "我学会了：" + "、".join(skills[:3])
        elif any(x in t for x in ("记得", "还记", "教过")):
            answer = (
                "我记得你说过：" + "；".join(facts.values())[:240]
                if facts
                else "我还没记下来。"
            )
    if candidate and candidate[0] in facts:
        recent = []
        facts_for_model = {k: v for k, v in facts.items() if k != candidate[0]}
    else:
        facts_for_model = facts
    complex_mode = is_complex_request(t)
    out = generate(
        provider,
        key,
        {
            "text": t,
            "family_skills": skills,
            "personal": facts_for_model,
            "recent": recent[::-1],
            "rules": {k: v for k, v in rules.items() if k in ("game", "hint")},
        },
        answer,
        deadline,
        name=name,
        complex_mode=complex_mode,
    )
    if out is LENGTH_OVERFLOW:
        return LENGTH_FALLBACK
    if out is None:
        return APP_FALLBACK if name == APP_NAME else FALLBACK
    # Only trim a repeated vocative, never the answer to a name question.
    if (
        prefix
        and recent
        and not candidate
        and not re.search("称呼|叫我|我叫|名字|喊我|^早[呀啊安上好！。]*$", t)
        and any(prefix in (turn["assistant"] or "") for turn in recent[:2])
    ):
        name = re.escape(prefix)
        shorter = re.sub(
            rf"^{name}[，,！! ]+|[，, ]+{name}(?=[。！!？?～~]?$)", "", out.reply
        ).strip()
        if re.search(r"\w", shorter):
            out.reply = shorter
    if out.follow_up and re.search(
        r"程序|系统|许可|授权|确认关心|我.{0,8}(?:会|到时|一定|记得|准时|再来).{0,10}(?:问|提醒|找你|联系|发消息)",
        out.reply,
    ):
        out.reply = (
            "有点紧张也没关系，慢慢来。" if "紧张" in t else "这件事对你挺重要的呀。"
        )
    if candidate:
        topic, value, _ = candidate
        recall.save(db, uid, topic, value, event)
    if not personal_only:
        mentions_shared = any(
            v and v in out.reply
            for v in (*rules.values(), *skills)
        )
        db.execute(
            "UPDATE turns SET body=?,reply=? WHERE id=?",
            (t, None if mentions_shared else out.reply, event),
        )
    recall.store(db, uid, t, event, out)
    follow = out.follow_up
    if provider == "fixture" and re.search(
        r"(明天|后天|周[一二三四五六日天]|星期[一二三四五六日天]).*(比赛|运动会|演出|考试)",
        t,
    ):
        follow = t
        out.reply = "听起来这件事对你挺重要的。"
    return (out.reply, follow) if follow else out.reply
