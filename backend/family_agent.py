"""App collaboration and bounded, versioned multi-turn skills."""

import hashlib
import json
import re
import secrets
from typing import Literal

from pydantic import Field

from . import family_media, identity, knowledge, live_providers
from .agent_routes import (
    Problem,
    Read,
    Role,
    Task,
    Write,
    get_task,
    invalid,
    scope_target,
    stale,
)
from .voice_guard import classify_voice_transcript


class Invite(Task):
    target_role: identity.Target
    kind: Literal["blessing", "photo", "audio"]
    confirmed: bool


class Answer(Write):
    invitation_id: str
    decision: Literal["submit", "skip", "decline", "revoke"]
    text: str = Field(default="", max_length=160)
    asset_id: str = Field(default="", max_length=100)


class Draft(Write):
    name: str = Field(min_length=1, max_length=32)
    trigger: str = Field(min_length=2, max_length=40)
    instruction: str = Field(min_length=6, max_length=220)
    skill_id: str = ""


class Match(Role):
    text: str = Field(min_length=1, max_length=100)


class Suggest(Role):
    text: str = Field(min_length=6, max_length=220)
    confirmed: bool


def suggest(b, key):
    if not b.confirmed or unsafe(b.text):
        raise invalid()
    if not key:
        raise Problem("MODEL_UNAVAILABLE", 503, "请使用分步教学。")
    try:
        response = live_providers.request(
            "api.deepseek.com",
            "/chat/completions",
            {
                "model": "deepseek-flash",
                "thinking": {"type": "disabled"},
                "max_tokens": 360,
                "response_format": {"type": "json_object"},
                "messages": [
                    {
                        "role": "system",
                        "content": '只输出 JSON 对象，且仅包含 name、trigger、instruction 三个字符串字段，不要添加其他键（如 结尾 或 type）。将需求整理成2至4个简短问题和一个结尾。示例：{"name":"周末计划","trigger":"周末去哪","instruction":"先问想去哪里，再问想和谁去，最后生成计划"}。不要写“问题一”“问题二”或冒号。结尾只能是故事、计划、总结、清单、建议、推荐、方案、菜单、攻略之一。不支持聊天记录、个人隐私、联系他人、外部操作或敏感信息请求，遇到此类请求输出空对象 {}。',
                    },
                    {"role": "user", "content": b.text},
                ],
            },
            key,
        )
        obj = json.loads(response["choices"][0]["message"]["content"])
        if not isinstance(obj, dict) or set(obj) != {"name", "trigger", "instruction"}:
            raise invalid()
        draft = Draft(role=b.role, event="preview", expected_revision=0, **obj)
        return {**obj, "definition": compile_skill(draft)}
    except Problem:
        raise
    except (OSError, KeyError, IndexError, TypeError, ValueError):
        raise Problem("MODEL_UNAVAILABLE", 503, "请使用分步教学。") from None


class Action(Write):
    skill_id: str
    action: Literal[
        "start",
        "reply",
        "skip",
        "pause",
        "resume",
        "stop",
        "publish",
        "accept",
        "decline",
        "revoke",
        "rollback",
    ]
    target_role: identity.Target | None = None
    text: str = Field(default="", max_length=180)
    turn: int | None = Field(default=None, ge=0)
    version: int | None = Field(default=None, ge=1)
    confirmed: bool = False


SCHEMAS = {
    "gifts/invite": Invite,
    "gifts/answer": Answer,
    "gifts/graph": Read,
    "skills/list": Role,
    "skills/match": Match,
    "skills/draft": Draft,
    "skills/action": Action,
}


def migrate(db):
    for sql in [
        """CREATE TABLE IF NOT EXISTS task_nodes(id TEXT PRIMARY KEY,task TEXT,kind TEXT,
        target INTEGER,state TEXT,revision INTEGER,body TEXT,asset TEXT,started REAL,updated REAL)""",
        """CREATE TABLE IF NOT EXISTS task_dependencies(task TEXT,node TEXT PRIMARY KEY)""",
        """CREATE TABLE IF NOT EXISTS family_steps(resource TEXT,step TEXT,at REAL,version INTEGER)""",
        """CREATE TRIGGER IF NOT EXISTS task_cleanup AFTER UPDATE OF state ON gift_tasks
        WHEN NEW.state IN ('cancelled','expired') BEGIN
        UPDATE task_nodes SET body='',asset='',state='closed',revision=revision+1 WHERE task=NEW.id;
        DELETE FROM task_dependencies WHERE task=NEW.id; END""",
        """CREATE TABLE IF NOT EXISTS taught_skills(id TEXT PRIMARY KEY,family TEXT,author INTEGER,
        target INTEGER,state TEXT,revision INTEGER,version INTEGER,tried INTEGER)""",
        """CREATE TABLE IF NOT EXISTS skill_versions(skill TEXT,version INTEGER,definition TEXT,PRIMARY KEY(skill,version))""",
        """CREATE TABLE IF NOT EXISTS skill_sessions(skill TEXT,member INTEGER,turn INTEGER,state TEXT,
        answers TEXT,PRIMARY KEY(skill,member))""",
    ]:
        db.execute(sql)


def inbox(db, me):
    return [
        dict(r)
        for r in db.execute(
            """SELECT n.id AS invitation_id,n.kind,n.revision,n.state,g.deadline
    FROM task_nodes n JOIN gift_tasks g ON n.task=g.id
    WHERE n.target=? AND g.family=? AND n.state IN ('waiting','submitted')""",
            (me["id"], me["family"]),
        )
    ]


def media_allowed(db, folder, asset, owner, creator, now):
    if not asset:
        return True
    if not db.execute(
        "SELECT 1 FROM media_assets WHERE id=? AND owner=?", (asset, owner["id"])
    ).fetchone():
        return False
    try:
        for who in (owner, creator):
            family_media.authorize_media_read(db, folder, who, asset, now=now)
    except family_media.FamilyMediaError:
        return False
    return True


def graph(db, me, task, people, folder, now):
    nodes = []
    parts = []
    for n in db.execute(
        "SELECT * FROM task_nodes WHERE task=? ORDER BY started", (task["id"],)
    ).fetchall():
        state = n["state"]
        if state == "submitted":
            owner = people.get(n["target"])
            if not owner or not media_allowed(db, folder, n["asset"], owner, me, now):
                state = "revoked"
                db.execute(
                    "UPDATE task_nodes SET state=?,asset='',body='',revision=revision+1,updated=? WHERE id=?",
                    (state, now, n["id"]),
                )
                db.execute("DELETE FROM task_dependencies WHERE node=?", (n["id"],))
            elif db.execute(
                "SELECT 1 FROM task_dependencies WHERE task=? AND node=?",
                (task["id"], n["id"]),
            ).fetchone():
                parts.append(
                    {"kind": n["kind"], "text": n["body"], "asset_id": n["asset"]}
                )
        nodes.append(
            {
                "kind": n["kind"],
                "state": state,
                "started": n["started"],
                "updated": now if state != n["state"] else n["updated"],
            }
        )
    events = [
        dict(x)
        for x in db.execute(
            "SELECT step,at,version FROM family_steps WHERE resource=? ORDER BY rowid",
            (task["id"],),
        )
    ]
    sources = [
        dict(r)
        for r in db.execute(
            """SELECT DISTINCT k.source_kind,k.key FROM gift_deps d
        JOIN knowledge_items k ON k.id=d.wish WHERE d.task=? AND k.explain=1 AND k.state='active'
        AND k.expires>? AND k.family=? AND k.target=? AND k.owner=?""",
            (task["id"], now, me["family"], me["id"], task["recipient"]),
        )
    ]
    return {
        "task_id": task["id"],
        "revision": task["revision"],
        "state": task["state"],
        "sources": sources,
        "nodes": nodes,
        "events": events,
        "card": {"title": "生日快乐", "parts": parts} if parts else None,
    }


def collaboration(db, me, b, now, people, members, folder):
    if isinstance(b, Answer):
        n = db.execute(
            """SELECT n.*,g.creator FROM task_nodes n JOIN gift_tasks g ON g.id=n.task
        WHERE n.id=? AND n.target=? AND g.family=?""",
            (b.invitation_id, me["id"], me["family"]),
        ).fetchone()
        if not n:
            raise Problem()
        if b.expected_revision != n["revision"] or n["state"] != (
            "submitted" if b.decision == "revoke" else "waiting"
        ):
            raise stale(n["revision"])
        tid = n["task"]
        state = {
            "skip": "skipped",
            "decline": "declined",
            "revoke": "revoked",
            "submit": "submitted",
        }[b.decision]
        if state == "submitted":
            if b.asset_id:
                if (
                    b.text
                    or n["kind"] == "blessing"
                    or n["creator"] not in people
                    or not media_allowed(
                        db, folder, b.asset_id, me, people[n["creator"]], now
                    )
                ):
                    raise Problem()
                mime = db.execute(
                    "SELECT mime FROM media_assets WHERE id=?", (b.asset_id,)
                ).fetchone()[0]
                if not mime.startswith("image/" if n["kind"] == "photo" else "audio/"):
                    raise invalid()
            elif not b.text.strip() or n["kind"] == "photo":
                raise invalid()
            db.execute("INSERT INTO task_dependencies VALUES(?,?)", (tid, n["id"]))
        elif b.text or b.asset_id:
            raise invalid()
        else:
            db.execute("DELETE FROM task_dependencies WHERE node=?", (n["id"],))
        rev = n["revision"] + 1
        db.execute(
            "UPDATE task_nodes SET state=?,revision=?,body=?,asset=?,updated=? WHERE id=?",
            (state, rev, b.text, b.asset_id, now, n["id"]),
        )
        iid = n["id"]
    else:
        task = get_task(db, me, b.task_id)
        if not isinstance(b, Invite):
            return graph(db, me, task, people, folder, now)
        tid = b.task_id
        target = scope_target(db, members, me, b.target_role)
        if not b.confirmed or target == task["recipient"]:
            raise Problem()
        if task["revision"] != b.expected_revision or task["state"] in (
            "cancelled",
            "expired",
        ):
            raise stale(task["revision"])
        if db.execute(
            "SELECT 1 FROM task_nodes WHERE task=? AND target=? AND kind=?",
            (tid, target, b.kind),
        ).fetchone():
            raise stale()
        iid = secrets.token_hex(16)
        state, rev = "waiting", 1
        db.execute(
            "INSERT INTO task_nodes VALUES(?,?,?,?,?,1,'','',?,?)",
            (iid, tid, b.kind, target, state, now, now),
        )
    db.execute("INSERT INTO family_steps VALUES(?,?,?,?)", (tid, state, now, rev))
    return {"invitation_id": iid, "state": state, "revision": rev}


def stop(text):
    return (
        text.strip() in {"停", "退出", "结束", "取消", "停止"}
        or classify_voice_transcript(text)["kind"] == "farewell"
    )


def unsafe(text):
    return re.search(
        r"密码|验证码|账号|支付|转账|删除|发给|发送|私聊|聊天记录|分享|授权|通讯录|住址|手机号|定位|身份证|打开|执行|上传|https?://|微信|全家聊天",
        text,
    )


def compile_skill(b):
    if not b.name.strip() or len(b.trigger.strip()) < 2 or stop(b.trigger):
        raise Problem("INVALID_REQUEST", 422, "请填写名称和至少2字的触发词，且不能使用停止词。")
    if unsafe(b.name + b.trigger + b.instruction):
        raise Problem("INVALID_REQUEST", 422, "技能描述不能包含链接、发送、分享、隐私或外部执行指令。")
    parts = [s.strip() for s in re.split("[，,；;。\\n]", b.instruction) if s.strip()]
    if not 3 <= len(parts) <= 5:
        raise Problem("INVALID_REQUEST", 422, "请用逗号分隔 2 到 4 个提问，以及 1 个结尾步骤。")
    questions = []
    for part in parts[:-1]:
        m = re.fullmatch(r"(?:先|再|然后|接着)?问(?:我|小满|爸爸|奶奶)?(.{2,40})", part)
        if not m:
            raise Problem("INVALID_REQUEST", 422, f"提问步骤请写成「先问……」「再问……」（当前：{part[:20]}）。")
        questions.append(m[1].rstrip("？?") + "？")
    last = re.fullmatch(
        r"(?:最后|然后|再)?(?:用两件事)?(?:生成|编|写|做|给出?|整理)(?:成)?(?:一[份个段套])?(?:睡前|周末|活动|礼物|晚餐|出行)?(故事|计划|总结|清单|建议|推荐|方案|菜单|攻略)",
        parts[-1],
    )
    if not last:
        raise Problem(
            "INVALID_REQUEST",
            422,
            "最后一步请写成「最后生成故事/计划/总结/清单/建议/推荐/方案/菜单/攻略」。",
        )
    return {
        "name": b.name.strip(),
        "trigger": b.trigger.strip(),
        "questions": questions,
        "output": last[1],
        "exit": "停止",
        "permissions": ["本次回答"],
    }


def finish(definition, answers):
    used = [s for s in answers if s]
    if not used:
        return "这次都跳过了，等你想聊再继续。"
    if definition["output"] == "故事":
        return (
            "夜里，团团把「"
            + "」和「".join(used)
            + "」装进小灯笼。风一吹，灯笼里的字变成了星星，一颗颗照亮回家的路。"
        )
    return (
        definition["output"]
        + "\n"
        + "\n".join(
            f"{q} {a}"
            for q, a in zip(definition["questions"], answers, strict=False)
            if a
        )
    )


def visible(db, me, sid):
    row = db.execute(
        """SELECT * FROM taught_skills WHERE id=? AND family=? AND
        (author=? OR (target=? AND state IN ('offered','active')))""",
        (sid, me["family"], me["id"], me["id"]),
    ).fetchone()
    if not row:
        raise Problem()
    return row


def describe(db, uid, row):
    sid = row["id"]
    d = json.loads(
        db.execute(
            "SELECT definition FROM skill_versions WHERE skill=? AND version=?",
            (sid, row["version"]),
        ).fetchone()[0]
    )
    info = {
        "skill_id": sid,
        "revision": row["revision"],
        "version": row["version"],
        "state": row["state"],
        "mine": uid == row["author"],
        "definition": d,
    }
    if info["mine"]:
        info["tried"] = bool(row["tried"])
    run = db.execute(
        "SELECT * FROM skill_sessions WHERE skill=? AND member=?", (sid, uid)
    ).fetchone()
    if run:
        answers = json.loads(run["answers"])
        info.update(turn=run["turn"], progress=run["state"])
        if run["state"] == "running":
            info["question"] = d["questions"][len(answers)]
        if run["state"] == "done":
            info["result"] = finish(d, answers)
    return info


def skills(db, me, members, b, now):
    uid = me["id"]
    if not isinstance(b, Write):
        if isinstance(b, Match) and stop(b.text):
            return {"skills": [], "exit": True}
        rows = db.execute(
            """SELECT * FROM taught_skills WHERE family=? AND
        (author=? OR (target=? AND state IN ('offered','active'))) ORDER BY rowid DESC""",
            (me["family"], uid, uid),
        )
        items = [describe(db, uid, r) for r in rows]
        if isinstance(b, Match):
            query = knowledge.embed(b.text)

            def matches(trigger):
                return (
                    trigger in b.text
                    or sum(
                        v * query.get(k, 0) for k, v in knowledge.embed(trigger).items()
                    )
                    >= 0.65
                )

            items = [
                s
                for s in items
                if not s["mine"]
                and s["state"] == "active"
                and matches(s["definition"]["trigger"])
            ]
        return {"skills": items}
    sid = b.skill_id
    if sid:
        row = visible(db, me, sid)
        if row["revision"] != b.expected_revision:
            raise stale(row["revision"])
        author = row["author"] == uid
    elif not isinstance(b, Draft) or b.expected_revision != 0:
        raise invalid()
    if isinstance(b, Draft) or b.action == "rollback":
        if sid and not author:
            raise Problem()
        if isinstance(b, Draft):
            definition = json.dumps(compile_skill(b))
        else:
            old = db.execute(
                "SELECT definition FROM skill_versions WHERE skill=? AND version=?",
                (sid, b.version),
            ).fetchone()
            if not old:
                raise invalid()
            definition = old[0]
        if sid:
            version = row["version"] + 1
            db.execute(
                "UPDATE taught_skills SET target=NULL,state='draft',version=?,revision=revision+1,tried=0 WHERE id=?",
                (version, sid),
            )
            db.execute("DELETE FROM skill_sessions WHERE skill=?", (sid,))
        else:
            version = 1
            sid = secrets.token_hex(16)
            db.execute(
                "INSERT INTO taught_skills VALUES(?,?,?,NULL,'draft',1,1,0)",
                (sid, me["family"], uid),
            )
        db.execute(
            "INSERT INTO skill_versions VALUES(?,?,?)", (sid, version, definition)
        )
    elif b.action in ("publish", "accept", "decline", "revoke"):
        target = row["target"]
        if b.action == "publish":
            if (
                not author
                or row["state"] != "draft"
                or not row["tried"]
                or not b.confirmed
                or b.target_role is None
            ):
                raise Problem()
            target = scope_target(db, members, me, b.target_role)
            state = "offered"
        elif b.action in ("accept", "decline"):
            if author or row["state"] != "offered":
                raise Problem()
            state = "active" if b.action == "accept" else "declined"
        else:
            state = "revoked"
        db.execute(
            "UPDATE taught_skills SET state=?,target=?,revision=revision+1 WHERE id=?",
            (state, target, sid),
        )
        db.execute("DELETE FROM skill_sessions WHERE skill=?", (sid,))
        if not author and state != "active":
            return {"skill_id": sid, "state": state, "revision": row["revision"] + 1}
    else:
        if row["state"] != ("draft" if author else "active"):
            raise Problem()
        run = db.execute(
            "SELECT * FROM skill_sessions WHERE skill=? AND member=?", (sid, uid)
        ).fetchone()
        turn = run["turn"] if run else 0
        if (b.turn or 0) != turn:
            raise stale()
        answers = json.loads(run["answers"]) if run else []
        state = "running"
        if b.action == "stop" or stop(b.text):
            state, answers = "stopped", []
        elif b.action == "start":
            if run and run["state"] in ("running", "paused"):
                raise stale()
            answers = []
        elif not run or run["state"] != (
            "paused" if b.action == "resume" else "running"
        ):
            raise stale()
        elif b.action == "pause":
            state = "paused"
        elif b.action in ("reply", "skip"):
            if b.action == "reply" and not b.text.strip():
                raise invalid()
            answers.append(b.text.strip() if b.action == "reply" else "")
            if len(answers) == len(describe(db, uid, row)["definition"]["questions"]):
                state = "done"
                if author and any(answers):
                    db.execute("UPDATE taught_skills SET tried=1 WHERE id=?", (sid,))
        db.execute(
            "INSERT OR REPLACE INTO skill_sessions VALUES(?,?,?,?,?)",
            (sid, uid, turn + 1, state, json.dumps(answers)),
        )
    return describe(db, uid, visible(db, me, sid))


def dispatch(db, me, members, route, b, now, folder):
    uid = me["id"]
    if isinstance(b, Write):
        digest = hashlib.sha256((route + b.model_dump_json()).encode()).hexdigest()
        prior = db.execute(
            "SELECT * FROM agent_events WHERE owner=? AND event=?", (uid, b.event)
        ).fetchone()
        if prior:
            if prior["digest"] != digest:
                raise Problem("EVENT_CONFLICT", 409, "请更换事件编号。")
            if route.startswith("skills/"):
                current = describe(db, uid, visible(db, me, prior["resource"]))
            else:
                node = db.execute(
                    "SELECT id AS invitation_id,state,revision FROM task_nodes WHERE id=?",
                    (prior["resource"],),
                ).fetchone()
                if not node or node["state"] == "closed":
                    raise stale()
                current = dict(node)
            if current["revision"] != prior["revision"]:
                raise stale()
            return current
    if route.startswith("skills/"):
        result = skills(db, me, members, b, now)
    else:
        people = {
            r["id"]: dict(r)
            for r in db.execute("SELECT * FROM members WHERE family=?", (me["family"],))
        }
        result = collaboration(db, me, b, now, people, members, folder)
    if isinstance(b, Write):
        db.execute(
            "INSERT INTO agent_events VALUES(?,?,?,?,?)",
            (
                uid,
                b.event,
                digest,
                result.get("skill_id") or result["invitation_id"],
                result["revision"],
            ),
        )
    return result
