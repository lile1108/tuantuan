import asyncio
import hashlib
import hmac
import json
import os
import sqlite3
import time
from contextlib import asynccontextmanager, closing, contextmanager
from pathlib import Path
from typing import Literal

from fastapi import FastAPI, Response
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, Field, field_validator
from starlette.exceptions import HTTPException

from . import chat, identity, jobs, model, sound_game

FIXTURE = Path(__file__).resolve().parents[1] / "contracts/fixtures.json"
ERRORS = {
    401: "unauthorized",
    403: "unbound",
    404: "not_found",
    409: "conflict",
    422: "invalid",
    503: "unavailable",
}


class Empty(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)


class Turn(Empty):
    account_ref: str = Field(pattern=r"^\S+$")
    peer_ref: str = Field(pattern=r"^\S+$")
    event_id: str = Field(pattern=r"^\S+$")
    kind: Literal["text", "voice_transcript"]
    text: str = Field(min_length=1, max_length=2000)

    @field_validator("text", mode="before")
    @classmethod
    def clean(cls, value):
        return value.strip() if isinstance(value, str) else value


class Result(Empty):
    status: Literal["submitted", "rejected", "skipped", "unknown"]


@contextmanager
def transaction(path):
    with closing(sqlite3.connect(path, timeout=9)) as db, db:
        db.row_factory = sqlite3.Row
        db.execute("BEGIN IMMEDIATE")
        identity.check_transaction(db)
        yield db


def initialize(path, mode, families):
    seen = set()
    for group in families:
        if (
            not group["family"].strip()
            or group["family"] in seen
            or not group["members"]
        ):
            raise ValueError("missing or duplicate family")
        seen.add(group["family"])
        for member in group["members"]:
            if set(member) != {"account_ref", "peer_ref", "member", "role"} or not all(
                isinstance(x, str) and x.strip() == x and x for x in member.values()
            ):
                raise ValueError("use local member aliases only")
    families = [{"family": g["family"], "members": g["members"]} for g in families]
    with transaction(path) as db:
        db.execute("CREATE TABLE IF NOT EXISTS config(mode TEXT, bindings TEXT)")
        bindings = json.dumps(families, sort_keys=True)
        chat.schema(db)
        jobs.schema(db)
        sound_game.schema(db)
        old = db.execute("SELECT * FROM config").fetchone()
        if old:
            if tuple(old) != (mode, bindings):
                raise ValueError("mode or bindings changed, use a fresh database")
            return
        db.execute("INSERT INTO config VALUES (?,?)", (mode, bindings))
        db.execute("""CREATE TABLE members(id INTEGER PRIMARY KEY, family TEXT, name TEXT,
            role TEXT, account TEXT, peer TEXT, last REAL, paused INTEGER DEFAULT 0,
            willing INTEGER DEFAULT 0, UNIQUE(account,peer))""")
        db.execute("""CREATE TABLE turns(id INTEGER PRIMARY KEY, owner INTEGER, event TEXT,
            at REAL, body TEXT, reply TEXT, UNIQUE(owner,event))""")
        for group in families:
            for m in group["members"]:
                pair = m["account_ref"], m["peer_ref"]
                if any(
                    not x.strip() or x.startswith("sim_") != (mode == "fixture")
                    for x in pair
                ):
                    raise ValueError("invalid route")
                db.execute(
                    "INSERT INTO members(family,name,role,account,peer) VALUES(?,?,?,?,?)",
                    (group["family"], m["member"], m["role"], *pair),
                )


def create_app(
    path,
    token,
    mode="fixture",
    families=None,
    clock=time.time,
    push=False,
    provider="fixture",
    key="",
    zone="Asia/Shanghai",
    on_conversation=None,
    assistant_name=model.LEGACY_NAME,
    retrieve=None,
    on_memory=None,
    link_store=None,
    route_file=None,
):
    from . import wechat_link

    route_hash = hashlib.sha256(Path(route_file).read_bytes()).digest() if route_file else None

    if link_store is not None and (Path(link_store).resolve()==Path(path).resolve() or
            (mode=="demo") != (route_file is not None)):
        raise ValueError("Separate account database and correct route mode required")
    if provider not in ("fixture", "qwen", "deepseek"):
        raise ValueError("invalid model")
    if (
        token != token.strip()
        or not token.strip()
        or token.strip() == "fixture-only"
        or mode not in ("fixture", "demo")
    ):
        raise ValueError("check NHB_LOCAL_TOKEN and NHB_MODE")
    if mode == "demo" and (not families or clock is not time.time):
        raise ValueError("demo needs explicit bindings and real time")
    if families is None:
        data = json.loads(FIXTURE.read_text("utf8"))
        families = [{"family": data["family"], "members": data["members"]}]
    initialize(path, mode, families)
    jobs.allowed(clock(), zone)

    async def timer():
        while True:
            try:
                await asyncio.to_thread(tick)
            except sqlite3.OperationalError:
                pass
            await asyncio.sleep(5)

    def tick():
        with transaction(path) as db:
            jobs.sweep(db, clock(), push)

    @asynccontextmanager
    async def lifespan(app):
        task = asyncio.create_task(timer())
        try:
            yield
        finally:
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)

    app = FastAPI(openapi_url=None, lifespan=lifespan)

    def error(code):
        return JSONResponse({"error": ERRORS[code]}, status_code=code)

    @app.middleware("http")
    async def guard(request, call_next):
        if request.url.path != "/health" and not hmac.compare_digest(
            request.headers.get("authorization", "").encode(),
            ("Bearer " + token).encode(),
        ):
            return error(401)
        try:
            return await call_next(request)
        except Exception:  # noqa: BLE001 - never expose request details
            return error(503)

    @app.exception_handler(RequestValidationError)
    async def invalid(request, exc):
        return error(422)

    @app.exception_handler(HTTPException)
    async def failure(request, exc):
        return error(exc.status_code if exc.status_code in ERRORS else 404)

    @app.get("/health")
    def health():
        return {"ok": True, "mode": mode}

    @app.post("/v1/turn")
    def turn(body: Turn):
        budget = 14.5 if model.is_complex_request(body.text) else 9.5
        deadline = time.monotonic() + budget
        with transaction(path) as db:
            member = db.execute(
                "SELECT * FROM members WHERE account=? AND peer=?",
                (body.account_ref, body.peer_ref),
            ).fetchone()
            if not member:
                return error(403)
            now = clock()
            owner = member["id"]
            row = db.execute(
                "INSERT OR IGNORE INTO turns(owner,event,at) VALUES(?,?,?)",
                (owner, body.event_id, now),
            )
            if not row.rowcount:
                return {"action": "ignore"}
            if link_store is not None:
                linked=wechat_link.handle(link_store,route_file,db,member,body,clock,provider,key,deadline,route_hash)
                if linked is not None:
                    return linked
            elif wechat_link.reserved(body.text):
                return {"action":"reply","text":"此入口未启用微信绑定。请在正式账号页面查看。"}
            jobs.sweep(db, now, push)
            db.execute("UPDATE members SET last=? WHERE id=?", (now, owner))
            t = body.text
            reply = jobs.command(db, member, t, row.lastrowid, now, body.kind, assistant_name=assistant_name)
            if on_memory and body.kind == "text" and t.startswith(("记住：", "更正：", "教你：")):
                on_memory(db, owner, row.lastrowid)
            if reply is not None:
                sound_game.end(db, owner)
            else:
                reply = sound_game.play(db, member, t, now)
            if reply is None:
                reply = chat.converse(
                    db, member, t, row.lastrowid, now, provider, key, deadline,
                    name=assistant_name, retrieve=retrieve,
                )
                if on_memory:
                    on_memory(db, owner, row.lastrowid)
                if isinstance(reply, tuple):
                    reply, follow = reply
                    if (
                        follow
                        and follow in t
                        and not member["paused"]
                        and not any(
                            x in t
                            for x in (
                                "不用",
                                "不要",
                                "不想",
                                "别",
                                "取消",
                                "改期",
                                "下下",
                                "上周",
                                "上星期",
                                "不参加",
                                "不去",
                            )
                        )
                    ):
                        reply += jobs.preview(
                            db, owner, follow, now, zone, row.lastrowid
                        )
                # Optional mobile hook shares the transaction with the accepted turn.
                # Replays, intercepted commands and game actions never reach it.
                if on_conversation is not None:
                    on_conversation(db, member, row.lastrowid)
                if not any(x in t for x in ("停", "拒绝", "不", "别", "教给", "咱俩")):
                    waiting = jobs.pickup(db, clock(), push, zone, owner)
                    if waiting:
                        reply = reply + "\n" + waiting
            return {"action": "reply", "text": reply}

    @app.post("/v1/outbox/claim")
    def claim(body: Empty):
        with transaction(path) as db:
            return jobs.pickup(db, clock(), push, zone) or Response(status_code=204)

    @app.post("/v1/outbox/{job_id}/result")
    def result(job_id: str, body: Result):
        with transaction(path) as db:
            code = jobs.report(db, job_id, body.status, clock(), push)
            if code:
                return error(code)
            return {"ok": True}

    return app


def model_key(provider, env):
    if provider == "deepseek":
        path = env.get("NHB_DEEPSEEK_KEY_FILE")
        if path:
            return Path(path).read_text(encoding="utf-8-sig").strip()
        return env.get("DEEPSEEK_API_KEY", "").strip()
    if provider == "qwen":
        return env.get("DASHSCOPE_API_KEY", "")
    return ""


def factory():
    env = os.environ
    mode = env.get("NHB_MODE", "fixture")
    root = Path.home() / ".nhb"
    root.mkdir(exist_ok=True)
    base = Path(env.get("NHB_DATABASE", root / "demo.sqlite3"))
    path = base.with_name("fixture-" + base.name) if mode == "fixture" else base
    path.parent.mkdir(parents=True, exist_ok=True)
    families = (
        json.loads(Path(env["NHB_MEMBERS"]).read_text("utf-8-sig"))
        if mode == "demo"
        else None
    )
    provider = env.get("NHB_MODEL_PROVIDER", "fixture")
    links=env.get("NHB_WECHAT_LINKS")=="1" and mode=="demo"
    private=Path(__file__).resolve().parents[1]/".local"
    return create_app(
        path,
        env.get("NHB_LOCAL_TOKEN", ""),
        mode,
        families,
        zone=env.get("NHB_TIMEZONE", "Asia/Shanghai"),
        provider=provider,
        key=model_key(provider, env),
        push=env.get("NHB_ENABLE_PUSH") == "true",
        link_store=private/"households.sqlite3" if links else None,
        route_file=Path(env.get("NHB_WECHAT_ROUTE_FILE",private/"routes.json")) if links else None,
    )
