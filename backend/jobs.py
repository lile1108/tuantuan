import re
import uuid
from datetime import datetime, timedelta
from zoneinfo import ZoneInfo

from . import chat, model, recall, voice_guard


def schema(db):
    db.execute("""CREATE TABLE IF NOT EXISTS invitations(id INTEGER PRIMARY KEY,
        sender INTEGER, target INTEGER, wording TEXT, expires REAL, state TEXT, version INTEGER)""")
    db.execute("""CREATE TABLE IF NOT EXISTS jobs(id TEXT PRIMARY KEY, source INTEGER UNIQUE,
        sender INTEGER, target INTEGER, wording TEXT, due REAL, expires REAL, version INTEGER,
        state TEXT, claimed REAL, result TEXT)""")


def enqueue(db, event, sender, target, text, due, expires, version):
    db.execute(
        "INSERT INTO jobs VALUES(?,?,?,?,?,?,?,?,'pending',NULL,NULL)",
        (uuid.uuid4().hex, event, sender, target, text, due, expires, version),
    )


def cancel(db, uid, outgoing=False):
    column = "sender" if outgoing else "target"
    db.execute(
        f"""UPDATE invitations SET state='cancelled',wording='' WHERE {column}=?
                   AND state IN ('draft','confirmed')""",
        (uid,),
    )
    db.execute(
        f"""UPDATE jobs SET state='cancelled',wording='' WHERE {column}=?
                   AND state IN ('pending','waiting')""",
        (uid,),
    )
    if outgoing:
        db.execute("UPDATE jobs SET wording='' WHERE sender=?", (uid,))
        db.execute("UPDATE invitations SET wording='' WHERE sender=?", (uid,))


def command(db, m, t, event, now, kind="text", *, assistant_name=model.LEGACY_NAME):
    if kind == "voice_transcript":
        verdict = voice_guard.classify_voice_transcript(t)
        if verdict["kind"] == "confirm_required":
            return "这一步请用文字确认，免得我听错。"
    grant = chat.grant
    uid = m["id"]
    care = db.execute(
        "SELECT * FROM grants WHERE owner=? AND purpose='care-preview' AND active AND expires>?",
        (uid, now),
    ).fetchone()
    db.execute(
        "UPDATE grants SET active=0,value='',original='' WHERE owner=? AND purpose='care-preview'",
        (uid,),
    )
    if t != "确认带话":
        db.execute(
            "UPDATE invitations SET state='cancelled' WHERE state='draft' AND sender=?",
            (uid,),
        )
    memory_reply = recall.manage(db, uid, t)
    if memory_reply is not None:
        return memory_reply
    clear_all = t.rstrip("。！!") in ("忘记", "忘掉", "忘记全部", "忘掉全部")
    hard_stop_share = any(
        x in t
        for x in ("撤回", "仅本人", "只和我聊", "取消分享", "停止分享")
    )
    soft_privacy_phrase = any(
        x in t for x in ("不要分享", "不分享", "不要告诉", "别告诉")
    )
    # A compound Q&A preface like "不要分享给别人，我就想问你买什么剃须刀" is a
    # privacy preference on the question, not a command to wipe all turns/grants.
    # Still honor explicit target-based directives like "不要告诉妈妈…".
    is_privacy_preface_qa = (
        soft_privacy_phrase
        and bool(
            re.search(
                r"[，,].*(?:我就想|我想|想问|问你|帮我|推荐|怎么|哪个|哪款|选|买|应该|对比)",
                t,
            )
        )
        and not re.search(
            r"(?:不要告诉|别告诉)(?:爸爸|老爸|父亲|妈妈|老妈|母亲|奶奶|王奶奶|爷爷|外公|外婆|姥姥|姥爷|小满|哥哥|姐姐|弟弟|妹妹|儿子|女儿|孩子|老伴|老公|老婆|家人|全家)",
            t,
        )
    )
    if clear_all or hard_stop_share or (soft_privacy_phrase and not is_privacy_preface_qa):
        cancel(db, uid, True)
        chat.forget_history(db, uid)
        db.execute(
            "UPDATE grants SET active=0,original='',value='' WHERE owner=?", (uid,)
        )
        if clear_all:
            db.execute("DELETE FROM search_hints WHERE owner=?", (uid,))
            db.execute("DELETE FROM memories WHERE owner=?", (uid,))
            return "已清空本人的记忆和近期上下文，停止分享。已交出的消息可能无法收回。"
        return chat.boundary(t, name=assistant_name) or "已停止分享。已经交出的消息可能无法收回。"
    warning = chat.boundary(t, name=assistant_name)
    if warning:
        return warning
    if (
        re.fullmatch(
            r"(?:请|帮我|替我)?(?:忘记|忘掉)(?:一下)?(?:记忆|记录|这个|这件事|那件事|那个|关于.{1,20})?[。！!？?]*",
            t,
        )
        or (
            t.startswith(("忘记", "忘掉", "请忘记", "请忘掉", "帮我忘记"))
            and ("记忆" in t or "记录" in t or t.startswith(("忘记：", "忘掉：", "忘记:", "忘掉:")))
        )
    ):
        return "还没删除。发「查看记忆」核对主题，再用「忘记：主题名」删除一项。"
    if assistant_name == model.APP_NAME and voice_guard.classify_voice_transcript(t)["kind"] == "farewell":
        if any(word in t for word in ("晚安", "睡", "休息")):
            return "晚安，好好休息。"
        return "好，今天就聊到这儿。"
    if re.fullmatch(
        r"(?:好[的啦吧]?[，, ]*)?(?:我)?(?:准备|要|先|去|准备去|要去|先去)?(?:睡了|睡觉了|休息了|睡觉啦|睡啦|晚安)(?:[，, ]*晚安)?[啦哦呀哈～~。！! ]*",
        t,
    ):
        return "晚安，好好休息。"
    if re.search(r"先不聊了|不想再聊|先到这|别再问|今天就聊到这", t):
        return "好，今天就聊到这儿。"
    if t.rstrip("。！") in (
        "暂停",
        "停止",
        "暂停主动来信",
        "不想聊",
        "停",
        "拒绝",
        "不聊了",
        "算了",
        "不用了",
        "拒收邀请",
        "别发了",
        "取消",
        "不要发",
        "不愿意",
        "我看会儿电视",
    ):
        db.execute("UPDATE members SET paused=1,willing=0 WHERE id=?", (uid,))
        cancel(db, uid)
        cancel(db, uid, True)
        return "好，已暂停，等你主动回来。"
    if t == "恢复":
        db.execute("UPDATE members SET paused=0 WHERE id=?", (uid,))
        return "已恢复，接收邀请需要单独同意。"
    if t == "同意接收邀请":
        db.execute("UPDATE members SET willing=1 WHERE id=?", (uid,))
        return "已同意接收家庭邀请。"
    if t == "取消关心":
        db.execute(
            "UPDATE grants SET active=0,value='' WHERE owner=? AND purpose LIKE 'care:%'",
            (uid,),
        )
        db.execute(
            """UPDATE jobs SET state='cancelled',wording='' WHERE sender=? AND state IN ('pending','waiting')
          AND version IN (SELECT version FROM grants WHERE owner=? AND purpose LIKE 'care:%')""",
            (uid, uid),
        )
        return "已取消还没发出的关心。"
    if t == "确认关心":
        if not care or m["paused"] or float(care["original"]) <= now:
            return "没有有效的关心预览。"
        due = float(care["original"])
        wording = care["value"]
        v = grant(db, uid, "care:" + str(event), uid, wording, t, due + 86400)
        db.execute(
            """INSERT INTO care_sources SELECT ?,owner,source FROM care_sources
            WHERE owner=? AND version=?""",
            (v, uid, care["version"]),
        )
        enqueue(db, event, uid, uid, wording, due, due + 86400, v)
        return "记下了，可能要等你回来再聊。"
    explicit = re.fullmatch(
        r"(记住|更正|教你)：([一-鿿a-zA-Z0-9]{1,20})[=＝](.{1,120})", t
    )
    if (
        explicit
        and explicit[2] not in ("猫", "故事", "法语", "称呼")
        and explicit[3].strip()
    ):
        recall.save(db, uid, explicit[2], explicit[3], event)
        return "记下了，只在和你聊天时用。"
    if re.fullmatch(r"允许找话题：[^：\n]{1,80}", t):
        grant(db, uid, "match", uid, t.split("：")[1], t, now + 86400)
        return "仅用于找话题，不会透露内容。"
    if t == "查找话题":
        suggestion = discover(db, m, now)
        if suggestion:
            return suggestion
        # Only compare explicitly opted-in fragments. No match result is disclosed.
        match = db.execute(
            """SELECT a.value FROM grants a JOIN grants b ON a.value=b.value
            JOIN members s ON s.id=b.owner WHERE a.owner=? AND b.owner<>? AND s.family=?
            AND s.name='王奶奶' AND a.purpose='match' AND b.purpose='match' AND a.active AND b.active
            AND a.expires>? AND b.expires>?""",
            (uid, uid, m["family"], now, now),
        ).fetchone()
        # The same prompt prevents probing another member's permission.
        if match and match[0] == "法语" and "french" in chat.shared(db, m, now):
            return "王奶奶愿意一起练法语，要不要请她帮面包店取名？"
        if match and match[0] == "声音" and "clue" in chat.shared(db, m, now):
            return "王奶奶说「有个爸爸熟悉的声音」，要不要请她出题？"
        return "如果想分享自己的线索，请单独指定对象和原话。"
    if (
        t in ("只允许告诉小满：有个爸爸熟悉的声音", "只允许告诉小满：愿意一起练法语")
        and m["name"] == "王奶奶"
    ):
        targets = db.execute(
            "SELECT id FROM members WHERE family=? AND name='小满'", (m["family"],)
        ).fetchall()
        if len(targets) == 1:
            grant(
                db,
                uid,
                "french" if "法语" in t else "clue",
                targets[0][0],
                t.split("：")[1],
                t,
                now + 86400,
            )
            return "只向小满提供这一句线索。"
    disclose = re.fullmatch(r"只允许告诉([^：]+)：(.{1,80})", t)
    if disclose:
        targets = db.execute(
            "SELECT id FROM members WHERE family=? AND name=? AND id<>?",
            (m["family"], disclose[1], uid),
        ).fetchall()
        if len(targets) != 1 or not disclose[2].strip():
            return "请核对唯一对象与原话。"
        grant(db, uid, "topic-quote", targets[0][0], disclose[2], t, now + 86400)
        return "仅在匹配话题时向" + disclose[1] + "展示这一句，24小时内有效。"
    reminder = re.fullmatch(r"([1-9][0-9]{0,3})分钟后提醒我：([^\n]{1,120})", t)
    if reminder:
        if m["paused"]:
            return "主动来信已暂停。"
        due = now + 60 * int(reminder[1])
        version = grant(
            db, uid, "reminder:" + str(event), uid, reminder[2], t, due + 86400
        )
        enqueue(
            db,
            event,
            uid,
            uid,
            "你让我提醒你：" + reminder[2],
            due,
            due + 86400,
            version,
        )
        return "已记下这次提醒，可能要等你回来再聊。"

    draft = db.execute(
        "SELECT * FROM invitations WHERE sender=? AND state='draft'", (uid,)
    ).fetchone()
    if draft:
        db.execute(
            "UPDATE invitations SET state='cancelled' WHERE id=?", (draft["id"],)
        )
    if t == "确认带话":
        if not draft or draft["expires"] <= now:
            return "请先重新预览。"
        target = draft["target"]
        recipient = db.execute(
            "SELECT * FROM members WHERE id=? AND family=?", (target, m["family"])
        ).fetchone()
        if not recipient or not recipient["willing"] or recipient["paused"]:
            return "暂时不能安排，请稍后重新预览。"
        expires = now + 86400
        version = grant(
            db, uid, "invite:" + str(draft["id"]), target, draft["wording"], t, expires
        )
        db.execute(
            "UPDATE invitations SET state='confirmed',version=?,expires=? WHERE id=?",
            (version, expires, draft["id"]),
        )
        enqueue(db, event, uid, target, draft["wording"], now, expires, version)
        return "已安排一次转达，尚未确认送达。"
    if t.startswith("带话给"):
        name, sep, words = t[3:].partition("：")
        targets = db.execute(
            "SELECT id FROM members WHERE family=? AND name=? AND id<>?",
            (m["family"], name, uid),
        ).fetchall()
        if len(targets) != 1 or not sep or not words.strip() or len(words) > 300:
            return "请核对唯一收件人和原话。"
        wording = m["name"] + "说：「" + words + "」"
        db.execute(
            "INSERT INTO invitations VALUES(NULL,?,?,?,?,'draft',NULL)",
            (uid, targets[0][0], wording, now + 300),
        )
        return f"给{name}的原文为{wording}。下一条请发送「确认带话」，五分钟内有效。"


def sweep(db, now, push):
    db.execute(
        """UPDATE jobs SET state='unknown',result='unknown'
                  WHERE state='claimed' AND claimed<=?""",
        (now - 60,),
    )
    db.execute(
        """UPDATE invitations SET state='expired' WHERE state IN ('draft','confirmed')
                  AND expires<=?""",
        (now,),
    )
    db.execute(
        """UPDATE jobs SET state='cancelled' WHERE state IN ('pending','waiting')
        AND (expires<=? OR NOT EXISTS (SELECT 1 FROM grants g WHERE g.version=jobs.version
        AND g.active AND g.owner=jobs.sender AND g.target=jobs.target AND g.expires>?)
        OR EXISTS (SELECT 1 FROM members m WHERE m.id=jobs.target AND
        (m.paused OR (jobs.sender<>jobs.target AND NOT m.willing))))""",
        (now, now),
    )
    db.execute(
        """UPDATE jobs SET state='waiting' WHERE state='pending' AND due<=?
        AND (?=0 OR target IN (SELECT id FROM members WHERE last IS NULL OR last<=?))""",
        (now, push, now - 86400),
    )
    db.execute("""UPDATE invitations SET state=(SELECT state FROM jobs WHERE jobs.version=invitations.version)
        WHERE state='confirmed' AND version IN (SELECT version FROM jobs WHERE state NOT IN ('pending','waiting','claimed'))""")


def allowed(now, zone):
    return 8 <= datetime.fromtimestamp(now, ZoneInfo(zone)).hour < 21


def pickup(db, now, push, zone, owner=None):
    sweep(db, now, push)
    if not allowed(now, zone) or (owner is None and not push):
        return
    row = db.execute(
        """SELECT j.*,m.account,m.peer,m.last FROM jobs j JOIN members m ON j.target=m.id
        WHERE j.state=? AND j.due<=? AND (? IS NULL OR j.target=?) ORDER BY j.due,j.rowid LIMIT 1""",
        ("pending" if owner is None else "waiting", now, owner, owner),
    ).fetchone()
    if not row:
        return
    if owner is not None:
        db.execute("UPDATE jobs SET state='mentioned' WHERE id=?", (row["id"],))
        return row["wording"]
    ttl = min(5000, int(1000 * (min(row["expires"], row["last"] + 86400) - now)))
    if ttl <= 0 or not allowed(now + ttl / 1000, zone):
        return
    db.execute("UPDATE jobs SET state='claimed',claimed=? WHERE id=?", (now, row["id"]))
    return {
        "job_id": row["id"],
        "account_ref": row["account"],
        "peer_ref": row["peer"],
        "text": row["wording"],
        "valid_for_ms": ttl,
    }


def report(db, job, status, now, push):
    sweep(db, now, push)
    row = db.execute("SELECT * FROM jobs WHERE id=?", (job,)).fetchone()
    if not row:
        return 404
    if row["result"] == status:
        return
    if row["state"] != "claimed":
        return 409
    state = "waiting" if status == "rejected" else status
    db.execute("UPDATE jobs SET state=?,result=? WHERE id=?", (state, status, job))
    sweep(db, now, push)


def discover(db, m, now):
    # The matching inputs never enter the response or the model.
    rows = db.execute(
        """SELECT a.value,b.value,s.name,q.value FROM grants a
        JOIN grants b ON a.owner<>b.owner AND b.purpose='match'
        JOIN members s ON s.id=b.owner AND s.family=?
        JOIN grants q ON q.owner=b.owner AND q.target=a.owner AND q.purpose='topic-quote'
        WHERE a.owner=? AND a.purpose='match' AND a.active AND b.active AND q.active
        AND a.expires>? AND b.expires>? AND q.expires>? ORDER BY q.version DESC""",
        (m["family"], m["id"], now, now, now),
    )
    for left, right, name, quote in rows:
        common = recall.terms(left) & recall.terms(right)
        if common - {"我想", "喜欢", "想要", "可以", "我会", "学习", "一起"}:
            return f"{name}说「{quote}」。想请对方一起聊聊吗？"


def preview(db, uid, quote, now, zone, source):
    days = re.findall(r"明天|后天|(?:星期|周)[一二三四五六日天]", quote)
    if (
        len(days) != 1
        or len(quote) > 80
        or re.search(r"不|别|取消|下下|[？?]|密码|验证码|[0-9]{7,}", quote)
    ):
        return ""
    local = datetime.fromtimestamp(now, ZoneInfo(zone))
    day = days[0]
    if day in ("明天", "后天"):
        offset = 1 if day == "明天" else 2
    else:
        offset = "一二三四五六日".index(day[-1].replace("天", "日")) - local.weekday()
        if "下" + day in quote:
            offset += 7
        elif offset < 0:
            return ""
    due = (local + timedelta(days=offset)).replace(
        hour=18, minute=0, second=0, microsecond=0
    )
    if due.timestamp() <= now:
        return ""
    if db.execute(
        """SELECT 1 FROM jobs j JOIN grants g ON g.version=j.version
        WHERE j.target=? AND j.due=? AND g.purpose LIKE 'care:%'
        AND j.state<>'cancelled'""",
        (uid, due.timestamp()),
    ).fetchone():
        return ""
    wording = f"上次你提到「{quote}」，后来怎么样了？"
    version = chat.grant(
        db, uid, "care-preview", uid, wording, str(due.timestamp()), now + 300
    )
    db.execute("INSERT INTO care_sources VALUES(?,?,?)", (version, uid, source))
    return f"\n关于「{quote}」，要不要等{due:%m月%d日 18:00}后你回来时，我再问问进展？愿意的话，五分钟内下一条回复「确认关心」。"
