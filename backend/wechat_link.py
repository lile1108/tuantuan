"""Opt-in OpenClaw private route pairing. No outbox or outbound network calls here."""

import hashlib
import hmac
import json
import re
import secrets
from pathlib import Path

from fastapi import HTTPException
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, Field

from . import chat, identity, knowledge, model, recall, voice_guard
from .app import transaction

WINDOW = 300
PREFIX = "绑定团团"
CONTROL = ("绑定团团", "解除绑定", "解绑团团", "团团绑定状态", "导入微信记忆")
NOTICE = "请在你自己的团团 App 发起绑定，只在本人微信私聊中操作。"
LOCAL_CONTROLS = {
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
    "恢复",
    "取消关心",
    "撤回",
    "取消分享",
    "仅本人",
    "只和我聊",
    "不要分享",
    "不分享",
    "不要告诉",
    "别告诉",
}


def fingerprint(*items):
    return hashlib.sha256(json.dumps(items, ensure_ascii=False).encode()).hexdigest()


def migrate(db):
    for sql in [
        """CREATE TABLE IF NOT EXISTS wx_pairs(
         member INTEGER PRIMARY KEY,session TEXT,code TEXT UNIQUE,expires REAL,route TEXT UNIQUE,
         proof TEXT,attempts INTEGER DEFAULT 0)""",
        """CREATE TABLE IF NOT EXISTS wx_links(
         member INTEGER PRIMARY KEY,route TEXT UNIQUE NOT NULL,created REAL NOT NULL)""",
        """CREATE TABLE IF NOT EXISTS wx_seen(event TEXT PRIMARY KEY)""",
        """CREATE TRIGGER IF NOT EXISTS wx_leave BEFORE DELETE ON household_users BEGIN
          DELETE FROM wx_pairs WHERE member=OLD.member;
          DELETE FROM wx_links WHERE member=OLD.member; END""",
        """CREATE TRIGGER IF NOT EXISTS wx_logout BEFORE DELETE ON login_sessions BEGIN
          DELETE FROM wx_pairs WHERE session=OLD.digest; END""",
    ]:
        db.execute(sql)


class Intent(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    confirmed: bool = False
    proof: str = Field(default="", max_length=20)


def cleanup(db, now):
    db.execute("DELETE FROM wx_pairs WHERE expires<=?", (now,))


def install(app, path, clock, *, enabled):
    @app.post("/api/wechat/{action}")
    def control(action: str, body: Intent):
        actor = identity.current.get()
        if not actor:
            raise HTTPException(401, "LOGIN_REQUIRED")
        uid = actor.member
        with transaction(path) as db:
            now = clock()
            cleanup(db, now)
            link = db.execute(
                "SELECT created FROM wx_links WHERE member=?", (uid,)
            ).fetchone()
            pending = db.execute(
                "SELECT * FROM wx_pairs WHERE member=? AND session=?",
                (uid, actor.session),
            ).fetchone()
            if action == "status":
                return {
                    "enabled": enabled,
                    "linked": bool(link),
                    "linked_at": link[0] if link else None,
                    "pending": ("proof" if pending["route"] else "wechat")
                    if pending
                    else None,
                    "expires": pending["expires"] if pending else None,
                }
            if action == "cancel":
                db.execute(
                    "DELETE FROM wx_pairs WHERE member=? AND session=?",
                    (uid, actor.session),
                )
                return {"cancelled": True}
            if action not in ("start", "confirm", "unlink"):
                raise HTTPException(404, "UNKNOWN_ACTION")
            if not body.confirmed:
                raise HTTPException(422, "CONFIRM_REQUIRED")
            if action == "unlink":
                db.execute("DELETE FROM wx_links WHERE member=?", (uid,))
                db.execute("DELETE FROM wx_pairs WHERE member=?", (uid,))
                return {"linked": False}
            if not enabled:
                raise HTTPException(503, "WECHAT_LINKS_DISABLED")
            if link:
                raise HTTPException(409, "ALREADY_LINKED")
            if action == "start":
                code = secrets.token_urlsafe(18)
                db.execute("DELETE FROM wx_pairs WHERE member=?", (uid,))
                db.execute(
                    "INSERT INTO wx_pairs(member,session,code,expires) VALUES(?,?,?,?)",
                    (uid, actor.session, fingerprint(code), now + WINDOW),
                )
                return {"command": PREFIX + " " + code, "expires": now + WINDOW}
            if not pending or not pending["proof"]:
                raise HTTPException(409, "PAIR_UNAVAILABLE")
            if not hmac.compare_digest(
                pending["proof"], fingerprint(pending["code"], body.proof)
            ):
                if pending["attempts"] >= 4:
                    db.execute("DELETE FROM wx_pairs WHERE member=?", (uid,))
                else:
                    db.execute(
                        "UPDATE wx_pairs SET attempts=attempts+1 WHERE member=?", (uid,)
                    )
                return JSONResponse({"detail": "PROOF_INVALID"}, status_code=422)
            if not db.execute(
                "INSERT OR IGNORE INTO wx_links VALUES(?,?,?)",
                (uid, pending["route"], now),
            ).rowcount:
                raise HTTPException(409, "ALREADY_LINKED")
            db.execute("DELETE FROM wx_pairs WHERE member=?", (uid,))
            return {"linked": True, "linked_at": now}


def route_id(account, peer, route_file, expected=None):
    if route_file is None:
        if not account.startswith("sim_") or not peer.startswith("sim_"):
            raise ValueError("fixture route required")
        return fingerprint("fixture", account, peer)
    raw = Path(route_file).read_bytes()
    if expected and hashlib.sha256(raw).digest() != expected:
        raise ValueError("restart both services after routing changes")
    cfg = json.loads(raw.decode("utf-8-sig"))
    matches = [
        r
        for r in cfg["routes"]
        if r["account_ref"] == account and r["peer_ref"] == peer
    ]
    if cfg["mode"] != "demo" or len(matches) != 1:
        raise ValueError("route unavailable")
    row = matches[0]
    if (
        row["channel"] != "openclaw-weixin"
        or not row["account_id"]
        or not row["peer_id"]
    ):
        raise ValueError("route unavailable")
    return fingerprint("wechat", row["account_id"], row["peer_id"])


def reserved(text):
    return text.strip().startswith(CONTROL) or bool(
        re.search(r"绑定团团\s+[\w-]{24}|复核码\s*[:：]?\s*\d{8}", text)
    )


def pair(db, route, text):
    match = re.fullmatch(r"绑定团团\s+([\w-]{24})", text)
    if not match:
        return NOTICE
    code = fingerprint(match[1])
    proof = f"{secrets.randbelow(10**8):08d}"
    if db.execute("SELECT 1 FROM wx_pairs WHERE route=?", (route,)).fetchone():
        return "已有待确认绑定，请先解除或等待过期。"
    changed = db.execute(
        """UPDATE wx_pairs SET route=?,proof=? WHERE code=? AND route IS NULL""",
        (route, fingerprint(code, proof), code),
    )
    if not changed.rowcount:
        return "绑定请求无效或已过期，请在本人 App 重新发起。"
    return f"将与本人 App 共用个人长期记忆。复核码 {proof}，仅填入你自己刚发起绑定的 App，请勿发给他人。若非本人操作，请发「解绑团团」。"


def handle(
    path,
    route_file,
    source,
    wx_member,
    body,
    clock,
    provider,
    key,
    deadline,
    route_hash,
):
    """Called after the bridge token, preconfigured sender and event have been checked."""
    if not Path(path).is_file():
        raise RuntimeError("account store unavailable")
    route = route_id(body.account_ref, body.peer_ref, route_file, route_hash)
    text = body.text.strip()
    if text.rstrip("。！") in LOCAL_CONTROLS:
        return None
    with transaction(path) as db:
        now = clock()
        cleanup(db, now)
        event = fingerprint(route, body.event_id)
        user = db.execute(
            """SELECT m.* FROM wx_links w JOIN household_users u ON u.member=w.member
            JOIN members m ON m.id=u.member AND m.family=u.family WHERE w.route=?""",
            (route,),
        ).fetchone()
        if not user and not reserved(text):
            if db.execute("SELECT 1 FROM wx_seen WHERE event=?", (event,)).fetchone():
                return {"action": "ignore"}
            return None
        if not db.execute("INSERT OR IGNORE INTO wx_seen VALUES(?)", (event,)).rowcount:
            return {"action": "ignore"}
        if reserved(text) and body.kind != "text":
            reply = "身份绑定和导入只接受本人文字确认。"
        elif text in ("解绑团团", "解除绑定"):
            db.execute("DELETE FROM wx_pairs WHERE route=?", (route,))
            db.execute("DELETE FROM wx_links WHERE route=?", (route,))
            reply = "已断开跨端记忆。App 内已保存的记忆仍保留。"
        elif text == "团团绑定状态":
            reply = "已绑定，正在使用本人 App 的个人记忆。" if user else "尚未绑定。"
        elif text.startswith(PREFIX):
            reply = "已绑定，请先解绑。" if user else pair(db, route, text)
        elif not user or reserved(text) and not text.startswith("导入微信记忆"):
            reply = NOTICE
        else:
            reply = personal(
                db,
                user,
                source,
                wx_member,
                text,
                body.kind,
                event,
                now,
                provider,
                key,
                deadline,
            )
        return {"action": "reply", "text": reply}


def personal(
    db, user, source, wx_member, text, kind, event, now, provider, key, deadline
):
    uid = user["id"]
    if kind != "text" and (
        voice_guard.classify_voice_transcript(text)["kind"] == "confirm_required"
        or text.startswith(("记住", "更正", "教你", "忘记", "忘掉", "查看"))
    ):
        return "请用文字确认这项操作。"
    warning = chat.boundary(text, name=model.APP_NAME)
    if warning:
        return warning
    if text.startswith(("忘记", "忘掉", "查看", "你记住了什么")):
        return (
            recall.manage(db, uid, text)
            or "请用「忘记：主题」删除一项，全部清空请在 App 操作。"
        )
    if text.startswith(
        ("教给", "分享", "提醒", "授权", "带话", "转达", "确认", "撤回")
    ):
        return "这里仅同步本人记忆，家庭操作请在对应入口确认。"
    if voice_guard.classify_voice_transcript(text)["kind"] == "farewell":
        return "好，先聊到这里，回头见。"
    row = db.execute(
        "INSERT INTO turns(owner,event,at) VALUES(?,?,?)", (uid, "wx-" + event, now)
    )
    turn = row.lastrowid
    explicit = re.fullmatch(
        r"(记住|更正|教你)[：:]([一-鿿a-zA-Z0-9]{1,20})[=＝](.{1,120})", text
    )
    if text.startswith("导入微信记忆"):
        match = re.fullmatch(r"导入微信记忆[：:]([^\n]{1,30})", text)
        if not match:
            return "请用「导入微信记忆：主题」，每次只复制本人一项。"
        topic = match[1].strip()
        old = source.execute(
            "SELECT value FROM memories WHERE owner=? AND topic=?",
            (wx_member["id"], topic),
        ).fetchone()
        if not old:
            return "原微信记忆中没有该主题。"
        if db.execute(
            "SELECT 1 FROM memories WHERE owner=? AND topic=?", (uid, topic)
        ).fetchone():
            return "App 已有同名主题，未覆盖。"
        value = old[0]
    elif explicit:
        topic, value = explicit[2], explicit[3].strip()
    elif text.startswith(("记住：", "教你：", "更正：")):
        return "请用「记住：主题=内容」。"
    else:
        result = chat.converse(
            db,
            user,
            text,
            turn,
            now,
            provider,
            key,
            deadline,
            name=model.APP_NAME,
            retrieve=knowledge.select,
            personal_only=True,
        )
        knowledge.index(db, uid, turn)
        return result[0] if isinstance(result, tuple) else result
    if not value or re.search(
        r"密码|验证码|身份证|手机号|[0-9]{7,}|别记|不要记|不想记", topic + value
    ):
        return "没有写入这条记忆。"
    recall.save(db, uid, topic, value, turn)
    knowledge.index(db, uid, turn)
    return (
        "已记到你的 App 个人记忆里。"
        if explicit
        else "已复制这一项，原微信记录独立保留。"
    )
