"""Owner-scoped recall. Semantic labels are search hints only, never shared facts."""

import re


def schema(db):
    db.execute("""CREATE TABLE IF NOT EXISTS care_sources(
        version INTEGER PRIMARY KEY, owner INTEGER, source INTEGER)""")
    db.execute("""CREATE TABLE IF NOT EXISTS search_hints(
        owner INTEGER,topic TEXT,hints TEXT,PRIMARY KEY(owner,topic))""")


def skills(db, m):
    return [
        r[0]
        for r in db.execute(
            """SELECT value FROM grants g JOIN members s ON s.id=g.owner
        WHERE s.family=? AND g.target=? AND g.active AND g.purpose LIKE 'skill:%'
        ORDER BY version DESC LIMIT 5""",
            (m["family"], m["id"]),
        )
    ]


def terms(t):
    return {
        w[i : i + 2]
        for w in re.findall(r"[一-鿿a-z0-9]+", t.lower())
        for i in range(len(w) - 1)
    }


def select(db, uid, text):
    rows = db.execute(
        """SELECT topic,value,coalesce(hints,''),source FROM memories
        LEFT JOIN search_hints USING(owner,topic) WHERE owner=?""",
        (uid,),
    ).fetchall()
    query = terms(text)

    def rank(row):
        k, v, h, source = row
        return (
            k == "称呼",
            k in text,
            len(query & terms(k + " " + v + " " + h)),
            source,
        )

    return {r[0]: r[1] for r in sorted(rows, key=rank, reverse=True)[:5]}


def store(db, uid, text, event, out):
    if re.search(r"别记|不要记|不想记|密码|验证码|身份证|手机号|[0-9]{7,}", text):
        return
    for c in out.memory_candidates:
        if (
            c.key in ("称呼", "故事", "猫", "法语")
            or not c.quote.strip()
            or c.quote not in text
        ):
            continue
        save(db, uid, c.key, c.quote, event, c.tags)


def cancel_related(db, uid, source, value):
    # Link future care to the original turn. Also handle older literal reminders.
    versions = db.execute(
        """SELECT version FROM grants WHERE owner=? AND
        (purpose LIKE 'care:%' OR purpose LIKE 'reminder:%') AND
        (version IN (SELECT version FROM care_sources WHERE owner=? AND source=?)
        OR instr(value,?)>0)""",
        (uid, uid, source, value),
    ).fetchall()
    for row in versions:
        db.execute(
            "UPDATE grants SET active=0,original='',value='' WHERE version=?", (row[0],)
        )
        db.execute(
            """UPDATE jobs SET wording='',state=CASE WHEN state IN ('waiting','pending')
            THEN 'cancelled' ELSE state END WHERE version=?""",
            (row[0],),
        )


def manage(db, uid, text):
    page = re.fullmatch(r"(?:查看记忆|你记住了什么)[？?]?(?: ([1-9][0-9]{0,4}))?", text)
    if page:
        number = int(page[1] or 1)
        rows = db.execute(
            """SELECT topic FROM memories WHERE owner=? ORDER BY source DESC,topic
            LIMIT 7 OFFSET ?""",
            (uid, (number - 1) * 6),
        ).fetchall()
        if not rows:
            return "这一页还没有记忆。"
        more = f" 下一页发「查看记忆 {number + 1}」。" if len(rows) > 6 else ""
        return (
            "我记下了这些主题："
            + "、".join(row[0] for row in rows[:6])
            + "。发「查看："
            + rows[0][0]
            + "」看内容，或「忘记："
            + rows[0][0]
            + "」删这一项。"
            + more
        )
    cmd = re.fullmatch(r"(查看|忘记|忘掉)[：:]([^\n]{1,30})", text)
    if not cmd:
        return None
    topic = cmd[2].strip()
    row = db.execute(
        "SELECT value,source FROM memories WHERE owner=? AND topic=?", (uid, topic)
    ).fetchone()
    if not row:
        return "没找到这个主题。发「查看记忆」可以核对名称。"
    if cmd[1] == "查看":
        return topic + "：" + row[0]
    cancel_related(db, uid, row[1], row[0])
    db.execute("DELETE FROM memories WHERE owner=? AND topic=?", (uid, topic))
    db.execute("DELETE FROM search_hints WHERE owner=? AND topic=?", (uid, topic))
    db.execute("UPDATE turns SET body=NULL,reply=NULL WHERE owner=?", (uid,))
    return (
        "已删除「" + topic + "」并清空近期对话上下文。另行授权的分享需发「撤回」停止。"
    )


def save(db, uid, topic, value, event, tags=()):
    old = db.execute(
        "SELECT value,source FROM memories WHERE owner=? AND topic=?", (uid, topic)
    ).fetchone()
    if old and old[0] != value:
        cancel_related(db, uid, old[1], old[0])
        db.execute(
            "UPDATE turns SET body=NULL,reply=NULL WHERE owner=? AND id<>?",
            (uid, event),
        )
    hints = " ".join(x for x in tags if re.fullmatch("[一-鿿a-zA-Z0-9]{1,12}", x))
    db.execute(
        "INSERT OR REPLACE INTO memories VALUES(?,?,?,?)", (uid, topic, value, event)
    )
    db.execute("INSERT OR REPLACE INTO search_hints VALUES(?,?,?)", (uid, topic, hints))
