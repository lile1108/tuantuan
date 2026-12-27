"""Private PWA with distinct account and three-role demo factories. No WeChat routes."""

import json
import os
import secrets
import time
from pathlib import Path
from typing import Literal

import httpx
from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import FileResponse, JSONResponse, Response
from pydantic import BaseModel, ConfigDict, Field
from starlette.concurrency import run_in_threadpool
from starlette.middleware.trustedhost import TrustedHostMiddleware

from . import (
    accounts,
    agent_routes,
    complex_chat,
    family_agent,
    family_media,
    family_routes,
    gift_planner,
    identity,
    knowledge,
    live_providers,
    memory_care,
    search_links,
    wechat_link,
)
from .app import FIXTURE, create_app, transaction
from .model import APP_FALLBACK, APP_NAME, LENGTH_FALLBACK
from .voice_service import MAX_AUDIO_BYTES, VoiceError, VoiceService
from .voice_service import from_env as voice_from_env

ROOT = Path(__file__).resolve().parents[1]
FILES = {
    "index.html",
    "main.js",
    "style.css",
    "room.svg",
    "room-empty.png",
    "plush_rig.js",
    "voice.js",
    "recorder.js",
    "voice_player.js",
    "hat_studio.js",
    "family_features.js",
    "complex_chat.js",
    "manifest.webmanifest",
    "sw.js",
    "icon-192.png",
    "icon-512.png",
}
MEMBERS = json.loads(FIXTURE.read_text("utf8"))["members"]


class Action(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    role: identity.Actor
    action: Literal["state", "talk", "share", "remove", "unteach", "voice"]
    text: str = Field(default="", max_length=2000)
    item: int = Field(default=0, ge=0, le=2147483647)
    event: str = Field(default="", max_length=80, pattern="^[a-zA-Z0-9-]*$")


class ClipRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    name: str = Field(max_length=20)
    voice: str = Field(max_length=60)


class SpeakRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    role: identity.Actor
    event: str = Field(min_length=1, max_length=80, pattern="^[a-zA-Z0-9-]+$")
    reply_id: str = Field(min_length=1, max_length=80)
    voice: str = Field(default="", max_length=60)


def build(path, key="", voice_service: VoiceService | None = None, clock=time.time,
          *, retrieval="hybrid", demo_catalog=False, vision=None, catalog=None, account_mode=False, wechat_enabled=False):
    members = identity.Directory() if account_mode else MEMBERS
    if retrieval not in ("legacy","ranked","hybrid"):
        raise ValueError("unknown App retrieval mode")
    token = secrets.token_urlsafe(32)

    def on_conversation(db, member, turn_id):
        # Only a persisted conversation has content. Fallback and private
        # "don't remember" turns must not affect later reminders.
        row = db.execute(
            "SELECT body FROM turns WHERE id=? AND owner=?", (turn_id, member["id"])
        ).fetchone()
        if row and row["body"]:
            memory_care.mark_topic_discussed(db, dict(member), row["body"], clock())

    core = create_app(
        path,
        token,
        families=[] if account_mode else None,
        provider="deepseek" if key else "fixture",
        key=key,
        on_conversation=on_conversation,
        assistant_name=APP_NAME,
        retrieve=lambda db, member, text: knowledge.select(db, member, text, retrieval),
        on_memory=knowledge.index if retrieval == "hybrid" else None,
    )
    vs = voice_service if voice_service is not None else VoiceService()
    media_dir = family_media.default_media_dir(path)
    media_dir.mkdir(parents=True, exist_ok=True)
    app = FastAPI(openapi_url=None)
    app.add_middleware(
        TrustedHostMiddleware, allowed_hosts=["localhost", "127.0.0.1", "testserver"]
    )
    with transaction(path) as db:
        db.execute("""CREATE TABLE IF NOT EXISTS album(id INTEGER PRIMARY KEY AUTOINCREMENT,
        owner INTEGER,body TEXT,at INTEGER,event TEXT, UNIQUE(owner,event))""")
        family_media.migrate(db, now=clock())
        memory_care.migrate(db)
        knowledge.migrate(db)
        agent_routes.migrate(db)
        family_agent.migrate(db)
        complex_chat.migrate(db)
        if account_mode:
            accounts.migrate(db)
            wechat_link.migrate(db)

    @app.middleware("http")
    async def protect(request: Request, call_next):
        origin = request.headers.get("origin")
        if request.method == "POST" and (
            request.headers.get("x-nhb") != "1"
            or (origin and origin != str(request.base_url).rstrip("/"))
        ):
            from fastapi.responses import Response

            return Response(status_code=403)
        response = await call_next(request)
        response.headers["X-Frame-Options"] = "DENY"
        response.headers["Content-Security-Policy"] = (
            "default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; "
            "style-src 'self' 'unsafe-inline'; media-src 'self' blob:; img-src 'self' blob:"
        )
        response.headers["Cache-Control"] = (
            "no-store" if request.method == "POST" else "no-cache"
        )
        return response

    @app.get("/assets/{asset_path:path}")
    def nested_asset(asset_path: str):
        return asset("assets/" + asset_path)

    @app.get("/{asset}")
    @app.get("/")
    def asset(asset: str = "index.html"):
        if asset not in FILES:
            raise HTTPException(404)
        path = ROOT / "app" / asset
        if not path.is_file() or not path.resolve().is_relative_to((ROOT / "app").resolve()):
            raise HTTPException(404)
        mime = {
            "js": "text/javascript",
            "webmanifest": "application/manifest+json",
            "svg": "image/svg+xml",
            "webp": "image/webp",
            "avif": "image/avif",
            "woff2": "font/woff2",
        }.get(asset.split(".")[-1])
        return FileResponse(path, media_type=mime)

    @app.post("/api/voice/capabilities")
    async def voice_capabilities():
        return {**vs.capabilities(), "assistantName": APP_NAME, "apiVersion": 1}

    @app.post("/api/voice/transcribe")
    async def voice_transcribe(request: Request):
        raw_role = request.headers.get("x-nhb-role", "").strip()
        event_id = request.headers.get("x-nhb-event", "").strip()
        try:
            role_idx = int(raw_role)
        except ValueError:
            return JSONResponse(
                {"code": "INVALID_REQUEST", "retryable": False}, status_code=422
            )

        buf = bytearray()
        async for chunk in request.stream():
            buf.extend(chunk)
            if len(buf) > MAX_AUDIO_BYTES:
                return JSONResponse(
                    {"code": "AUDIO_TOO_LARGE", "retryable": False}, status_code=413
                )
        try:
            # Keep ffmpeg and the synchronous provider off the event loop. Starlette
            # propagates the authenticated principal ContextVar to this worker.
            return await run_in_threadpool(
                vs.transcribe,
                role_idx,
                event_id,
                bytes(buf),
                request.headers.get("content-type", ""),
            )
        except VoiceError as err:
            return JSONResponse(err.to_dict(), status_code=err.status)

    @app.post("/api/voice/clip")
    def voice_clip(body: ClipRequest):
        try:
            audio, mime = vs.clip(body.name, body.voice)
        except VoiceError as err:
            return JSONResponse(err.to_dict(), status_code=err.status)
        return Response(content=audio, media_type=mime)

    @app.post("/api/voice/speak")
    def voice_speak(body: SpeakRequest):
        try:
            audio_bytes, mime = vs.speak(
                body.role, body.event, body.reply_id, body.voice
            )
        except VoiceError as err:
            return JSONResponse(err.to_dict(), status_code=err.status)
        return Response(
            content=audio_bytes,
            media_type=mime,
            headers={"Cache-Control": "no-store"},
        )

    family_routes.register_family_routes(app, path, media_dir, members, clock=clock)
    agent_routes.register(app,path,members,clock,
        gift_planner.DemoCatalog() if demo_catalog else catalog,vision,media_dir,skill_key=key)
    complex_chat.register(app, path, members, clock, key=key, retrieval=retrieval, voice_service=vs)

    @app.post("/api")
    async def api(body: Action, request: Request):
        member = members[body.role]
        text = body.text.strip()
        action = body.action
        reply = ""
        reply_id = ""
        links = []
        if action in ("talk", "voice", "share") and (not text or not body.event):
            raise HTTPException(422)
        if action in ("talk", "voice"):
            with transaction(path) as db:
                m_row = db.execute(
                    "SELECT * FROM members WHERE account=? AND peer=?",
                    (member["account_ref"], member["peer_ref"]),
                ).fetchone()
                prov_reply = (
                    family_routes.answer_hat_provenance_if_asked(db, dict(m_row), text, clock())
                    if m_row
                    else None
                )
            if prov_reply is not None:
                reply = prov_reply
                reply_id = vs.bind_reply(body.role, body.event, reply)
            else:
                async with httpx.AsyncClient(
                    transport=httpx.ASGITransport(app=core), base_url="http://localhost"
                ) as c:
                    r = await c.post(
                        "/v1/turn",
                        headers={"Authorization": "Bearer " + token},
                        json={
                            "account_ref": member["account_ref"],
                            "peer_ref": member["peer_ref"],
                            "event_id": "app-" + body.event,
                            "kind": "voice_transcript" if action == "voice" else "text",
                            "text": text,
                        },
                    )
                    if r.status_code != 200:
                        raise HTTPException(503)
                    reply = r.json().get("text", "这条已经收到啦。")
                    if reply:
                        reply_id = vs.bind_reply(body.role, body.event, reply)
                        links = search_links.build_chat_search_cards(
                            text,
                            reply,
                            user_agent=request.headers.get("user-agent", ""),
                            fallback=reply in (APP_FALLBACK, LENGTH_FALLBACK),
                        )
        with transaction(path) as db:
            m = db.execute(
                "SELECT * FROM members WHERE account=? AND peer=?",
                (member["account_ref"], member["peer_ref"]),
            ).fetchone()
            uid = m["id"]
            if action == "share":
                if len(text) > 160:
                    raise HTTPException(422)
                db.execute(
                    "INSERT OR IGNORE INTO album(owner,body,at,event) VALUES(?,?,?,?)",
                    (uid, text, int(time.time()), body.event),
                )
            if action == "remove":
                db.execute("DELETE FROM album WHERE id=? AND owner=?", (body.item, uid))
            if action == "unteach":
                db.execute(
                    """UPDATE grants SET active=0,value='',original='' WHERE owner=? AND purpose IN
                 (SELECT purpose FROM grants WHERE version=? AND owner=? AND target=? AND active
                 AND (purpose IN ('game','hint') OR purpose LIKE 'skill:%'))""",
                    (uid, body.item, uid, uid),
                )
            album = db.execute(
                """SELECT a.id,s.name,a.body,a.at,a.owner=? AS mine FROM album a
              JOIN members s ON s.id=a.owner WHERE s.family=? ORDER BY a.id DESC""",
                (uid, m["family"]),
            )
            learned = db.execute(
                """SELECT g.version AS id,s.name,g.value AS body,g.owner=? AS mine FROM grants g
              JOIN members s ON s.id=g.owner WHERE s.family=? AND g.target=? AND g.active AND
              (g.expires IS NULL OR g.expires>?) AND (g.purpose IN ('game','hint') OR g.purpose LIKE 'skill:%')
              ORDER BY g.version DESC""",
                (uid, m["family"], uid, time.time()),
            )
            facts = db.execute(
                "SELECT topic,value FROM memories WHERE owner=? ORDER BY source DESC",
                (uid,),
            )
            return {
                "reply": reply,
                "reply_id": reply_id,
                "links": links,
                "fallback": reply in (APP_FALLBACK, LENGTH_FALLBACK),
                "live": bool(key),
                "members": [x["member"] for x in members],
                "album": [dict(x) for x in album],
                "learned": [dict(x) for x in learned],
                "facts": [dict(x) for x in facts],
            }

    if account_mode:
        wechat_link.install(app,path,clock,enabled=wechat_enabled)
        accounts.install(app, path, clock)
    return app


def factory(*, account_mode=False):
    vision,catalog=live_providers.configured(ROOT)
    keyfile = ROOT / ".local" / "deepseek.key"
    path = ROOT / ".local" / ("households.sqlite3" if account_mode else "pwa-fixture.sqlite3")
    path.parent.mkdir(exist_ok=True)
    return build(
        path,
        keyfile.read_text("utf-8-sig").strip() if keyfile.is_file() else "",
        voice_service=voice_from_env(ROOT),
        vision=vision,catalog=catalog,account_mode=account_mode,
        wechat_enabled=os.getenv("NHB_WECHAT_LINKS")=="1",
        retrieval=os.environ.get("NHB_RETRIEVAL","hybrid"),
        demo_catalog=os.environ.get("NHB_GIFT_DEMO") == "1",
    )


def account_factory():
    return factory(account_mode=True)
