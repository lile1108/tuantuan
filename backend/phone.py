"""Tailscale Serve only. Bind exclusively to 127.0.0.1 with --no-proxy-headers."""

import json
import os
import subprocess
from pathlib import Path

from starlette.responses import PlainTextResponse

from . import mobile


def owner_only(app, dns, login, *, allowed_logins=()):
    if not dns.endswith(".ts.net") or not login:
        raise ValueError("Missing Tailscale identity")
    allowed = {login, *(v.strip() for v in allowed_logins if v.strip())}

    @app.middleware("http")
    async def check(request, call_next):
        headers = request.headers
        origins = headers.getlist("origin")
        identities = headers.getlist("tailscale-user-login")
        if (
            request.client is None
            or request.client.host != "127.0.0.1"
            or len(identities) != 1
            or identities[0] not in allowed
            or headers.get("host") not in (dns, dns + ":443", "127.0.0.1:8797")
            or (origins and origins != ["https://" + dns])
            or (request.method == "POST" and not origins)
        ):
            return PlainTextResponse("Private demo", status_code=403)
        # Pass only a verified same-origin request to the inner application.
        request.scope["headers"] = [
            (k, v)
            for k, v in request.scope["headers"]
            if k not in (b"host", b"origin") and not k.startswith(b"tailscale-")
        ] + [(b"host", b"127.0.0.1:8797")]
        if origins:
            request.scope["headers"].append((b"origin", b"https://127.0.0.1:8797"))
            request.scope["scheme"] = "https"
        return await call_next(request)

    return app


def factory(*, account_mode=False):
    cli = Path(r"C:\Program Files\Tailscale\tailscale.exe")
    state = json.loads(
        subprocess.check_output([str(cli), "status", "--json"], timeout=10)
    )
    if state["BackendState"] != "Running":
        raise RuntimeError("Sign in to Tailscale first")
    node = state["Self"]
    return owner_only(
        mobile.account_factory() if account_mode else mobile.factory(),
        node["DNSName"].rstrip("."),
        state["User"][str(node["UserID"])]["LoginName"],
        allowed_logins=os.environ.get("NHB_FAMILY_LOGINS", "").split(",")
        if account_mode
        else (),
    )


def account_factory():
    return factory(account_mode=True)
