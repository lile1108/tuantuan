"""Single worker, disposable visitor sandboxes. Never call the live factory here."""

import secrets
import tempfile
import time
from contextlib import asynccontextmanager
from pathlib import Path

from starlette.applications import Starlette
from starlette.requests import Request
from starlette.responses import PlainTextResponse

from .mobile import FILES, build

COOKIE = "tt_trial"
LIMIT = 24
TTL = 1800


def factory(*, judge=None):
    sessions = {}
    root = tempfile.TemporaryDirectory(prefix="tt-trial-")
    static = build(Path(root.name) / "static.sqlite")

    @asynccontextmanager
    async def lifespan(app):
        yield
        for slot in sessions.values():
            slot["folder"].cleanup()
        root.cleanup()

    life = Starlette(lifespan=lifespan)

    async def trial(scope, receive, send):
        if judge and scope["type"] == "websocket":
            return await judge.watch(scope, receive, send, sessions)
        if scope["type"] != "http":
            return await life(scope, receive, send)
        req = Request(scope)

        async def reject(code):
            await PlainTextResponse("Trial unavailable", status_code=code)(
                scope, receive, send
            )

        path = scope["path"]
        if judge and not judge.allowed(req):
            return await reject(403)
        asset = req.method == "GET" and (path == "/" or path[1:] in FILES)
        if not asset and not (
            req.method == "POST" and (path == "/api" or path.startswith("/api/"))
        ):
            return await reject(404)
        if not asset:
            host = req.headers.get("host", "")
            local = host in {"localhost:8808", "127.0.0.1:8808"}
            origin = ("http://" if local else "https://") + host
            if req.headers.get("x-nhb") != "1" or req.headers.get("origin") != origin:
                return await reject(403)
            if (
                "transfer-encoding" in req.headers
                or not req.headers.get("content-length", "").isdigit()
                or int(req.headers["content-length"]) > (5242880 if judge and path == "/api/voice/transcribe" else 65536)
            ):
                return await reject(413)
        now = time.monotonic()
        for key, item in list(sessions.items()):
            if now - item["at"] > TTL and not item["busy"]:
                sessions.pop(key)
                item["folder"].cleanup()
        sid = req.cookies.get(COOKIE, "")
        slot = None
        if not asset:
            if sid not in sessions:
                if path != "/api/auth/me":
                    return await reject(401)
                if len(sessions) >= LIMIT:
                    return await reject(503)
                sid = secrets.token_urlsafe(24)
                folder = tempfile.TemporaryDirectory(dir=root.name)
                sessions[sid] = {
                    "folder": folder,
                    "app": build(
                        Path(folder.name) / "visitor.sqlite", demo_catalog=True, **(judge.options() if judge else {})
                    ),
                    "at": now,
                    "busy": 0,
                    "count": 0,
                }
            slot = sessions[sid]
            if judge and not judge.reserve(slot, path):
                return await reject(429)
            if slot["count"] >= 1500:
                return await reject(429)
            slot["at"] = now
            slot["count"] += 1
            slot["busy"] += 1

        async def respond(message):
            if message["type"] == "http.response.start" and path == "/api/auth/me":
                secure = (
                    ""
                    if req.headers["host"] in {"localhost:8808", "127.0.0.1:8808"}
                    else "; Secure"
                )
                message["headers"].append(
                    (
                        b"set-cookie",
                        f"{COOKIE}={sid}; HttpOnly; Path=/; SameSite=Strict{secure}".encode(),
                    )
                )
            await send(message)

        headers = [
            (k, v)
            for k, v in scope["headers"]
            if k not in (b"host", b"origin", b"cookie")
            and not k.startswith(b"tailscale-")
        ]
        headers.append((b"host", b"localhost"))
        try:
            target = static if asset else slot["app"]
            await target(dict(scope, headers=headers), receive, respond)
        finally:
            if slot:
                slot["busy"] -= 1

    return trial
