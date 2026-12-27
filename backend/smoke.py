"""Run a disposable fixture server on the agreed loopback port."""

import json
import os
import secrets
import subprocess
import sys
import tempfile
import threading
import time
from pathlib import Path

import httpx
import uvicorn

from .app import FIXTURE, create_app


def main():
    with tempfile.TemporaryDirectory() as temp:
        joint = "--joint" in sys.argv
        token = secrets.token_hex(32)
        app = create_app(
            Path(temp) / "smoke.sqlite", token, push=joint, clock=lambda: 1704081600
        )
        server = uvicorn.Server(
            uvicorn.Config(
                app,
                host="127.0.0.1",
                port=0 if "--ephemeral" in sys.argv else 8787,
                access_log=False,
            )
        )
        thread = threading.Thread(target=server.run)
        thread.start()
        try:
            for _ in range(100):
                if server.started:
                    break
                time.sleep(0.05)
            if not server.started:
                raise RuntimeError("Could not start temporary server")
            port = server.servers[0].sockets[0].getsockname()[1]
            sample = json.loads(FIXTURE.read_text("utf8"))
            with httpx.Client(
                base_url=f"http://127.0.0.1:{port}", trust_env=False
            ) as client:
                assert client.get("/health").json() == {"ok": True, "mode": "fixture"}
                assert client.post("/v1/turn", json={}).status_code == 401
                client.headers.update({"Authorization": "Bearer " + token})
                for expected in ("reply", "duplicate"):
                    assert (
                        client.post("/v1/turn", json=sample["turn"]).json()
                        == sample[expected]
                    )
                assert client.post("/v1/outbox/claim", json={}).status_code == 204
                assert (
                    client.post(
                        "/v1/outbox/x/result", json=sample["result"]
                    ).status_code
                    == 404
                )
                print(f"PASS {port} fixture HTTP")
            if joint:
                subprocess.run(
                    ["node", str(Path(__file__).with_name("joint.mjs"))],
                    check=True,
                    env={
                        **os.environ,
                        "NHB_TEST_SECRET": token,
                        "NHB_TEST_PORT": str(port),
                    },
                    timeout=30,
                )
        finally:
            server.should_exit = True
            thread.join()


if __name__ == "__main__":
    main()
