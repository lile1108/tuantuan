"""One-day public demo. Only isolated trial databases are reachable."""

import asyncio
import os
import shutil
import subprocess
import time

import httpx
from starlette.middleware.gzip import GZipMiddleware
from starlette.websockets import WebSocket, WebSocketDisconnect

from . import mobile, trial


def compact_audio(audio, mime):
    """Encode only server-generated speech, never microphone uploads."""
    if not audio.startswith(b"RIFF") or audio[8:12] != b"WAVE":
        return audio, mime
    binary = shutil.which("ffmpeg")
    if not binary:
        return audio, mime
    try:
        result = subprocess.run(
            [
                binary,
                "-v",
                "error",
                "-nostdin",
                "-f",
                "wav",
                "-i",
                "pipe:0",
                "-ac",
                "1",
                "-ar",
                "24000",
                "-c:a",
                "libmp3lame",
                "-b:a",
                "48k",
                "-f",
                "mp3",
                "pipe:1",
            ],
            input=audio,
            capture_output=True,
            timeout=4,
            check=True,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
    except (OSError, subprocess.SubprocessError):
        return audio, mime
    if 256 < len(result.stdout) < len(audio):
        return result.stdout, "audio/mpeg"
    return audio, mime


class CompactVoice:
    def __init__(self, service):
        self.capabilities = service.capabilities
        self.bind_reply = service.bind_reply
        self.transcribe = service.transcribe
        self.service = service

    def clip(self, name, voice):
        return compact_audio(*self.service.clip(name, voice))

    def speak(self, role, event, reply_id, voice):
        return compact_audio(*self.service.speak(role, event, reply_id, voice))


class Judge:
    def __init__(self, live):
        self.host = os.environ.get("TT_JUDGE_HOST", "127.0.0.1:8808")
        self.origin = (
            "http://" if self.host == "127.0.0.1:8808" else "https://"
        ) + self.host
        self.live = live
        self.until = time.mktime((*time.localtime()[:3], 0, 0, 0, 0, 0, -1)) + 86400
        self.left = 500

    def options(self):
        if not self.live:
            return {}
        return {
            "key": (mobile.ROOT / ".local/deepseek.key").read_text("utf-8-sig").strip(),
            "voice_service": CompactVoice(mobile.voice_from_env(mobile.ROOT)),
        }

    def allowed(self, req):
        return (
            time.time() < self.until
            and req.headers.get("host") == self.host
            and req.url.path != "/api/complex/stream"
        )

    def reserve(self, slot, path):
        if path in (
            "/api",
            "/api/complex/jobs",
            "/api/voice/speak",
            "/api/voice/transcribe",
            "/api/voice/clip",
        ):
            if self.left <= 0 or slot.get("used", 0) >= 90:
                return False
            self.left -= 1
            slot["used"] = slot.get("used", 0) + 1
        return True

    async def watch(self, scope, receive, send, sessions):
        ws = WebSocket(scope, receive, send)
        slot = sessions.get(ws.cookies.get(trial.COOKIE))
        if (
            not self.allowed(ws)
            or ws.headers.get("origin") != self.origin
            or ws.url.path != "/api/complex/watch"
            or not slot
            or time.monotonic() - slot["at"] > trial.TTL
            or slot["busy"] >= 6
        ):
            return await ws.close(code=1008)
        slot["busy"] += 1
        try:
            await ws.accept()
            query = await asyncio.wait_for(ws.receive_json(), 6)
            if not isinstance(query, dict) or set(query) != {"job_id", "role"}:
                return await ws.close(code=1008)
            async with httpx.AsyncClient(
                transport=httpx.ASGITransport(app=slot["app"]),
                base_url="http://localhost",
            ) as client:
                last = None
                for _ in range(700):
                    r = await client.post(
                        "/api/complex/jobs/status", json=query, headers={"X-NHB": "1"}
                    )
                    if r.status_code != 200:
                        return await ws.close(code=1008)
                    snap = r.json()
                    if last != snap:
                        await ws.send_json(snap)
                        last = snap
                    if snap["status"] != "running":
                        break
                    await asyncio.sleep(0.2)
            await ws.close()
        except (TimeoutError, ValueError, WebSocketDisconnect, OSError):
            if ws.client_state.name == "CONNECTED":
                await ws.close(code=1008)
        finally:
            slot["busy"] -= 1


def build_judge(live):
    app = trial.factory(judge=Judge(live))
    compressed = GZipMiddleware(app, minimum_size=1024, compresslevel=5)

    async def serve(scope, receive, send):
        # Only static text assets. Keep cookies, API data and audio out of compression.
        if (
            scope["type"] == "http"
            and scope["method"] == "GET"
            and (
                scope["path"] == "/"
                or scope["path"].endswith(
                    (".js", ".css", ".html", ".svg", ".webmanifest")
                )
            )
        ):
            scope = dict(
                scope,
                extensions={
                    k: v
                    for k, v in scope.get("extensions", {}).items()
                    if k != "http.response.pathsend"
                },
            )
            return await compressed(scope, receive, send)
        return await app(scope, receive, send)

    return serve


def factory():
    return build_judge(True)


def fixture():
    return build_judge(False)
