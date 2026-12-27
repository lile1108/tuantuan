"""Private HTTPS accounts, single-use family invitations and membership lifecycle."""

import hashlib
import hmac
import json
import re
import secrets
import threading
import unicodedata

from fastapi import HTTPException, Request
from fastapi.responses import JSONResponse
from starlette.concurrency import run_in_threadpool

from .app import transaction
from .identity import LIMIT, Principal, current

COOKIE = "__Host-tt_session"
TTL = 7 * 86400
KDF_GATE = threading.BoundedSemaphore(2)
PUBLIC = {"register", "login", "logout", "me"}
ACTIONS = PUBLIC | {
    "password",
    "logout-all",
    "create",
    "invite",
    "revoke",
    "join",
    "remove",
    "leave",
    "transfer",
    "preview",
}


def migrate(db):
    for sql in [
        """CREATE TABLE IF NOT EXISTS login_accounts(id TEXT PRIMARY KEY,username TEXT UNIQUE NOT NULL,
      salt BLOB NOT NULL,password BLOB NOT NULL,display TEXT NOT NULL)""",
        """CREATE TABLE IF NOT EXISTS login_sessions(digest TEXT PRIMARY KEY,account TEXT NOT NULL,expires REAL NOT NULL)""",
        """CREATE TABLE IF NOT EXISTS login_attempts(subject TEXT PRIMARY KEY,until REAL,n INTEGER)""",
        """CREATE TABLE IF NOT EXISTS households(id TEXT PRIMARY KEY,name TEXT,admin TEXT,revision TEXT)""",
        """CREATE TABLE IF NOT EXISTS household_users(account TEXT PRIMARY KEY,family TEXT,member INTEGER UNIQUE)""",
        """CREATE TABLE IF NOT EXISTS household_invites(id TEXT PRIMARY KEY,family TEXT,digest TEXT UNIQUE,
      expires REAL,state TEXT,created REAL)""",
    ]:
        db.execute(sql)


def fail(status, reason):
    raise HTTPException(status, reason)


def token():
    return secrets.token_urlsafe(32)


def digest(value):
    return hashlib.sha256(value.encode()).hexdigest()


def password_hash(password, salt):
    with KDF_GATE:
        return hashlib.scrypt(
            password.encode(), salt=salt, n=32768, r=8, p=3, maxmem=67108864, dklen=32
        )


def field(data, key, minimum=1, maximum=32):
    s = data.get(key)
    if (
        not isinstance(s, str)
        or not minimum <= len(s) <= maximum
        or not s.strip()
        or not s.isprintable()
    ):
        fail(422, "INVALID_FIELD")
    return s


def label(data, key):
    value = unicodedata.normalize("NFC", field(data, key, 1, 24).strip())
    if not re.fullmatch(r"[\w\-· ]{1,24}", value):
        fail(422, "INVALID_NAME")
    return value


def limit(db, subjects, now):
    with transaction(db) as conn:
        conn.execute("DELETE FROM login_attempts WHERE until<=?", (now,))
        for subject, maximum in subjects:
            old = conn.execute(
                "SELECT n FROM login_attempts WHERE subject=?", (subject,)
            ).fetchone()
            if old and old[0] >= maximum:
                fail(429, "TRY_LATER")
            conn.execute(
                """INSERT INTO login_attempts VALUES(?,?,1)
            ON CONFLICT(subject) DO UPDATE SET n=n+1""",
                (subject, now + 300),
            )


def account(db, sid, now):
    return db.execute(
        """SELECT a.*,u.member,u.family,h.name,h.admin,h.revision FROM login_sessions s
      JOIN login_accounts a ON a.id=s.account LEFT JOIN household_users u ON u.account=a.id
      LEFT JOIN households h ON h.id=u.family WHERE s.digest=? AND s.expires>?""",
        (sid, now),
    ).fetchone()


def rows(db, family):
    return db.execute(
        """SELECT m.id,m.name,m.account,m.peer,m.role FROM members m
      JOIN household_users u ON m.id=u.member AND m.family=u.family WHERE m.family=? ORDER BY m.id""",
        (family,),
    ).fetchall()


def describe(db, user, now):
    if not user:
        return {"authenticated": False}
    res = {
        "authenticated": True,
        "username": user["username"],
        "display": user["display"],
        "family": None,
    }
    if user["family"]:
        roster = rows(db, user["family"])
        admin = user["id"] == user["admin"]
        res["family"] = {
            "name": user["name"],
            "is_admin": admin,
            "revision": user["revision"],
            "role": next(i for i, r in enumerate(roster) if r["id"] == user["member"]),
            "members": [
                {
                    "role": i,
                    "id": r["id"],
                    "name": r["name"],
                    "admin": r["role"] == "owner",
                }
                for i, r in enumerate(roster)
            ],
        }
        if admin:
            res["invites"] = [
                dict(r)
                for r in db.execute(
                    """SELECT id,expires FROM household_invites
            WHERE family=? AND state='open' AND expires>?""",
                    (user["family"], now),
                )
            ]
    return res


def principal(path, sid, revision, clock):
    with transaction(path) as db:
        user = account(db, sid, clock())
        if not user:
            fail(401, "LOGIN_REQUIRED")
        if not user["family"]:
            fail(403, "JOIN_REQUIRED")
        if revision != user["revision"]:
            fail(409, "REFRESH_FAMILY")
        roster = rows(db, user["family"])
        role = next(i for i, r in enumerate(roster) if r["id"] == user["member"])
        specs = tuple(
            {
                "account_ref": r["account"],
                "peer_ref": r["peer"],
                "member": r["name"],
                "role": r["role"],
            }
            for r in roster
        )
        return Principal(sid, user["member"], role, specs, revision, clock)


def session(db, uid, now, sid):
    raw = token()
    db.execute("DELETE FROM login_sessions WHERE digest=? OR expires<=?", (sid, now))
    db.execute(
        "INSERT INTO login_sessions VALUES(?,?,?)", (digest(raw), uid, now + TTL)
    )
    response = JSONResponse(describe(db, account(db, digest(raw), now), now))
    response.set_cookie(
        COOKIE,
        raw,
        secure=True,
        httponly=True,
        samesite="strict",
        max_age=TTL,
        path="/",
    )
    return response


def signin(path, action, data, sid, now, client):
    username = field(data, "username", 3, 40).lower()
    if not re.fullmatch("[a-z0-9][a-z0-9_.-]{2,39}", username):
        fail(422, "INVALID_USERNAME")
    password = field(data, "password", 6, 128)
    subject = "login:" + digest(username)
    limit(path, [(subject, 8), ("ip:" + digest(client), 60)], now)
    with transaction(path) as db:
        old = db.execute(
            "SELECT * FROM login_accounts WHERE username=?", (username,)
        ).fetchone()
    salt = old["salt"] if old else secrets.token_bytes(16)
    hashed = password_hash(password, salt)
    with transaction(path) as db:
        record = db.execute(
            "SELECT * FROM login_accounts WHERE username=?", (username,)
        ).fetchone()
        if action == "register":
            if record:
                fail(409, "USERNAME_UNAVAILABLE")
            uid = token()
            db.execute(
                "INSERT INTO login_accounts VALUES(?,?,?,?,?)",
                (uid, username, salt, hashed, label(data, "display")),
            )
        else:
            if not record or not hmac.compare_digest(record["password"], hashed):
                fail(401, "INVALID_LOGIN")
            uid = record["id"]
        db.execute("DELETE FROM login_attempts WHERE subject=?", (subject,))
        return session(db, uid, now, sid)


def add_member(db, user, family, owner):
    if user["family"]:
        fail(409, "ALREADY_JOINED")
    roster = rows(db, family)
    if len(roster) >= LIMIT:
        fail(409, "FAMILY_FULL")
    if any(r["name"].casefold() == user["display"].casefold() for r in roster):
        fail(409, "DISPLAY_IN_USE")
    member = db.execute(
        """INSERT INTO members(family,name,role,account,peer) VALUES(?,?,?,?,?)""",
        (
            family,
            user["display"],
            "owner" if owner else "member",
            "acct_" + token(),
            "peer_" + token(),
        ),
    ).lastrowid
    db.execute(
        "INSERT INTO household_users VALUES(?,?,?)", (user["id"], family, member)
    )
    db.execute("UPDATE households SET revision=? WHERE id=?", (token(), family))


def detach(db, family, target, now):
    mid = target["member"]
    db.execute("DELETE FROM household_users WHERE member=?", (mid,))
    db.execute(
        "UPDATE members SET family=?,paused=1,willing=0 WHERE id=?",
        ("retired_" + token(), mid),
    )
    db.execute("DELETE FROM login_sessions WHERE account=?", (target["account"],))
    db.execute(
        "UPDATE media_grants SET revoked_at=? WHERE revoked_at IS NULL AND (owner=? OR target=?)",
        (now, mid, mid),
    )
    db.execute(
        "UPDATE media_assets SET deleted_at=? WHERE owner=? AND deleted_at IS NULL",
        (now, mid),
    )
    db.execute(
        "UPDATE creations SET deleted_at=? WHERE owner=? AND deleted_at IS NULL",
        (now, mid),
    )
    db.execute(
        "UPDATE creation_versions SET revoked_at=?,status='revoked' WHERE author=? AND revoked_at IS NULL",
        (now, mid),
    )
    db.execute(
        "UPDATE pockets SET revoked_at=?,status='revoked' WHERE sender=? OR recipient=?",
        (now, mid, mid),
    )
    db.execute("UPDATE sound_photos SET revoked_at=? WHERE owner=?", (now, mid))
    db.execute("UPDATE challenge_photos SET revoked_at=? WHERE owner=?", (now, mid))
    db.execute(
        "UPDATE composites SET revoked_at=? WHERE left_owner=? OR right_owner=?",
        (now, mid, mid),
    )
    db.execute("DELETE FROM challenge_answers WHERE member_id=?", (mid,))
    db.execute("DELETE FROM room_items WHERE owner=?", (mid,))
    db.execute("DELETE FROM help_optins WHERE owner=?", (mid,))
    db.execute("DELETE FROM help_offers WHERE sender=? OR recipient=?", (mid, mid))
    db.execute("UPDATE family_glossary SET status='revoked' WHERE owner=?", (mid,))
    db.execute(
        "UPDATE grants SET active=0,value='',original='' WHERE owner=? OR target=?",
        (mid, mid),
    )
    db.execute(
        "UPDATE knowledge_items SET state='revoked' WHERE owner=? OR target=?",
        (mid, mid),
    )
    db.execute(
        "UPDATE gift_tasks SET state='cancelled',results='{}',revision=revision+1 WHERE creator=? OR recipient=?",
        (mid, mid),
    )
    db.execute(
        "UPDATE task_nodes SET state='closed',body='',asset='',revision=revision+1 WHERE target=?",
        (mid,),
    )
    db.execute(
        "DELETE FROM task_dependencies WHERE node IN (SELECT id FROM task_nodes WHERE target=?)",
        (mid,),
    )
    db.execute(
        "DELETE FROM skill_sessions WHERE skill IN (SELECT id FROM taught_skills WHERE target=? OR author=?)",
        (mid, mid),
    )
    db.execute(
        "UPDATE taught_skills SET state='revoked',revision=revision+1 WHERE target=? OR author=?",
        (mid, mid),
    )
    for i, row in enumerate(rows(db, family)):
        db.execute(
            "UPDATE knowledge_items SET target_role=? WHERE family=? AND target=?",
            (i, family, row["id"]),
        )
    db.execute("UPDATE households SET revision=? WHERE id=?", (token(), family))
    db.execute(
        "UPDATE household_invites SET state='revoked' WHERE family=? AND state='open'",
        (family,),
    )


def manage(path, action, data, sid, revision, now, client):
    if action in ("register", "login"):
        return signin(path, action, data, sid, now, client)
    if action in ("preview", "join", "password"):
        limit(path, [(action + ":" + sid, 12)], now)
    with transaction(path) as db:
        user = account(db, sid, now)
        if action == "me":
            return describe(db, user, now)
        if action in ("logout", "logout-all"):
            if action == "logout-all" and user:
                db.execute("DELETE FROM login_sessions WHERE account=?", (user["id"],))
            else:
                db.execute("DELETE FROM login_sessions WHERE digest=?", (sid,))
            response = JSONResponse({"authenticated": False})
            response.delete_cookie(
                COOKIE, path="/", secure=True, httponly=True, samesite="strict"
            )
            return response
        if not user:
            fail(401, "LOGIN_REQUIRED")
        family = user["family"]
        admin = user["id"] == user["admin"]
        if action == "password":
            old = field(data, "password", 6, 128)
            new = field(data, "new_password", 6, 128)
            if not hmac.compare_digest(
                user["password"], password_hash(old, user["salt"])
            ):
                fail(401, "INVALID_LOGIN")
            salt = secrets.token_bytes(16)
            db.execute(
                "UPDATE login_accounts SET salt=?,password=? WHERE id=?",
                (salt, password_hash(new, salt), user["id"]),
            )
            db.execute("DELETE FROM login_sessions WHERE account=?", (user["id"],))
            return session(db, user["id"], now, sid)
        if action == "create":
            family = token()
            db.execute(
                "INSERT INTO households VALUES(?,?,?,?)",
                (family, label(data, "name"), user["id"], token()),
            )
            add_member(db, user, family, True)
        elif action in ("preview", "join"):
            code = field(data, "code", 40, 64)
            invite = db.execute(
                """SELECT i.*,h.name FROM household_invites i JOIN households h ON h.id=i.family
             WHERE digest=? AND state='open' AND expires>?""",
                (digest(code), now),
            ).fetchone()
            if not invite or user["family"]:
                fail(409, "INVITE_UNAVAILABLE")
            if action == "preview":
                return {"name": invite["name"], "expires": invite["expires"]}
            if data.get("confirmed") is not True:
                fail(422, "CONFIRM_REQUIRED")
            add_member(db, user, invite["family"], False)
            db.execute(
                "UPDATE household_invites SET state='used' WHERE id=?", (invite["id"],)
            )
        else:
            if not family or (not admin and action != "leave"):
                fail(403, "ADMIN_REQUIRED")
            if revision != user["revision"]:
                fail(409, "REFRESH_FAMILY")
            if action == "invite":
                if (
                    len(rows(db, family)) >= LIMIT
                    or db.execute(
                        "SELECT count(*) FROM household_invites WHERE family=? AND state='open' AND expires>?",
                        (family, now),
                    ).fetchone()[0]
                    >= LIMIT
                ):
                    fail(409, "INVITE_LIMIT")
                raw = token()
                iid = token()
                db.execute(
                    "INSERT INTO household_invites VALUES(?,?,?,?,'open',?)",
                    (iid, family, digest(raw), now + 86400, now),
                )
                return {"id": iid, "code": raw, "expires": now + 86400}
            if action == "revoke":
                if not db.execute(
                    "UPDATE household_invites SET state='revoked' WHERE family=? AND id=? AND state='open'",
                    (family, field(data, "id", 1, 64)),
                ).rowcount:
                    fail(409, "INVITE_UNAVAILABLE")
            else:
                if data.get("confirmed") is not True:
                    fail(422, "CONFIRM_REQUIRED")
                mid = user["member"] if action == "leave" else data.get("member_id")
                if type(mid) is not int or not 0 < mid < 2**63:
                    fail(422, "INVALID_MEMBER")
                target = db.execute(
                    "SELECT * FROM household_users WHERE family=? AND member=?",
                    (family, mid),
                ).fetchone()
                if not target or target["account"] == user["admin"]:
                    fail(403, "CANNOT_CHANGE_OWNER")
                if action == "transfer":
                    db.execute(
                        "UPDATE households SET admin=?,revision=? WHERE id=?",
                        (target["account"], token(), family),
                    )
                    db.execute(
                        "UPDATE members SET role=CASE WHEN id=? THEN 'owner' ELSE 'member' END WHERE family=?",
                        (mid, family),
                    )
                    db.execute(
                        "UPDATE household_invites SET state='revoked' WHERE family=? AND state='open'",
                        (family,),
                    )
                elif action in ("remove", "leave"):
                    detach(db, family, target, now)
                else:
                    fail(404, "UNKNOWN_ACTION")
        return describe(db, account(db, sid, now), now)


def install(app, path, clock):
    @app.post("/api/auth/{action}")
    async def auth(action: str, request: Request):
        if action not in ACTIONS:
            fail(404, "UNKNOWN_ACTION")
        buf = bytearray()
        async for chunk in request.stream():
            if len(buf) + len(chunk) > 4096:
                fail(413, "TOO_LARGE")
            buf.extend(chunk)
        try:
            data = json.loads(buf or b"{}")
            if not isinstance(data, dict):
                fail(422, "INVALID_INPUT")
            return await run_in_threadpool(
                manage,
                path,
                action,
                data,
                digest(request.cookies.get(COOKIE, "")),
                request.headers.get("x-nhb-family"),
                clock(),
                request.client.host if request.client else "local",
            )
        except (UnicodeError, ValueError, RecursionError):
            fail(422, "INVALID_INPUT")

    @app.middleware("http")
    async def gate(request, call_next):
        if request.method != "POST":
            return await call_next(request)
        if (
            request.url.scheme != "https"
            or request.headers.get("x-nhb") != "1"
            or request.headers.get("origin") != str(request.base_url).rstrip("/")
        ):
            return JSONResponse(
                {"detail": "ORIGIN_REQUIRED"},
                403,
                headers={"Cache-Control": "no-store"},
            )
        if request.url.path.startswith("/api/auth/"):
            return await call_next(request)
        try:
            ctx = await run_in_threadpool(
                principal,
                path,
                digest(request.cookies.get(COOKIE, "")),
                request.headers.get("x-nhb-family"),
                clock,
            )
        except HTTPException as err:
            return JSONResponse(
                {"detail": err.detail},
                err.status_code,
                headers={"Cache-Control": "no-store"},
            )
        marker = current.set(ctx)
        try:
            return await call_next(request)
        finally:
            current.reset(marker)
