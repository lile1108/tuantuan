"""Local wire-format fixture for the two developers. No WeChat or model calls."""
from __future__ import annotations

import argparse
import json
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path


F = json.loads(Path(__file__).with_name("fixtures.json").read_text(encoding="utf-8"))
MEMBERS = {(m["account_ref"], m["peer_ref"]) for m in F["members"]}
KEY = "Bearer fixture-only"
RESULT = "/v1/outbox/" + F["claim"]["job_id"] + "/result"
STATUS = {"submitted", "rejected", "unknown", "skipped"}


class Stub:
    def __init__(self):
        self.seen = set()
        self.claimed = False
        self.result = None

    def route(self, method, path, auth="", body=None):
        if method == "GET" and path == "/health":
            return 200, {"ok": True, "mode": "fixture"}
        if auth != KEY:
            return 401, {"error": "unauthorized"}
        if method != "POST":
            return 404, {"error": "not_found"}
        if not isinstance(body, dict):
            return 422, {"error": "invalid"}
        if path == "/v1/turn":
            if (set(body) != set(F["turn"])
                    or not all(isinstance(v, str) and v.strip() for v in body.values())
                    or len(body["text"].strip()) > 2000
                    or body["kind"] not in {"text", "voice_transcript"}):
                return 422, {"error": "invalid"}
            pair = (body["account_ref"], body["peer_ref"])
            if pair not in MEMBERS:
                return 403, {"error": "unbound"}
            key = (*pair, body["event_id"])
            if key in self.seen:
                return 200, F["duplicate"]
            self.seen.add(key)
            return 200, F["reply"]
        if path == "/v1/outbox/claim":
            if body:
                return 422, {"error": "invalid"}
            if self.claimed:
                return 204, None
            self.claimed = True
            return 200, F["claim"]
        if path == RESULT:
            if (set(body) != {"status"} or not isinstance(body["status"], str)
                    or body["status"] not in STATUS):
                return 422, {"error": "invalid"}
            if not self.claimed or self.result not in (None, body["status"]):
                return 409, {"error": "conflict"}
            self.result = body["status"]
            return 200, {"ok": True}
        return 404, {"error": "not_found"}


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def handle_call(self):
        self.connection.settimeout(3)
        try:
            length = int(self.headers.get("Content-Length", 0))
            if not 0 <= length <= 32768:
                raise ValueError()
            payload = json.loads(self.rfile.read(length)) if length else None
            code, data = self.server.stub.route(
                self.command, self.path, self.headers.get("Authorization"), payload
            )
        except (ValueError, OSError, RecursionError):
            code, data = 422, {"error": "invalid"}
        raw = b"" if data is None else json.dumps(data, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        if code != 204:
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        if raw:
            self.wfile.write(raw)

    do_GET = handle_call
    do_POST = handle_call


def check():
    total = 0

    def verify(actual, expected):
        nonlocal total
        if actual != expected:
            raise AssertionError((actual, expected))
        total += 1

    app = Stub()
    turn, claim, sample = "/v1/turn", "/v1/outbox/claim", F["turn"]
    verify(len(MEMBERS), 3)
    verify(all(a.startswith("sim_") and p.startswith("sim_") for a, p in MEMBERS), True)
    verify((F["claim"]["account_ref"], F["claim"]["peer_ref"]) in MEMBERS, True)
    verify(app.route("GET", "/health"), (200, {"ok": True, "mode": "fixture"}))
    verify(app.route("POST", turn, "", sample)[0], 401)
    verify(app.route("POST", turn, KEY, {**sample, "peer_ref": "sim_2"})[0], 403)
    verify(app.route("POST", turn, KEY, {**sample, "family": "bad"})[0], 422)
    verify(app.route("POST", turn, KEY, {**sample, "text": " "})[0], 422)
    verify(app.route("POST", turn, KEY, sample), (200, F["reply"]))
    verify(app.route("POST", turn, KEY, sample), (200, F["duplicate"]))
    other = {**sample, "account_ref": "sim_b", "peer_ref": "sim_2", "kind": "voice_transcript"}
    verify(app.route("POST", turn, KEY, other), (200, F["reply"]))
    verify(app.route("POST", RESULT, KEY, F["result"])[0], 409)
    verify(app.route("POST", "/v1/outbox/absent/result", KEY, F["result"])[0], 404)
    for status in sorted(STATUS):
        s = Stub()
        verify(s.route("POST", claim, KEY, {}), (200, F["claim"]))
        verify(s.route("POST", claim, KEY, {}), (204, None))
        verify(s.route("POST", RESULT, KEY, {"status": status}), (200, {"ok": True}))
        verify(s.route("POST", RESULT, KEY, {"status": status}), (200, {"ok": True}))
        different = "unknown" if status != "unknown" else "submitted"
        verify(s.route("POST", RESULT, KEY, {"status": different})[0], 409)
    print(f"PASS: {total} local fixture checks. No WeChat or model calls.")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--check", action="store_true")
    mode.add_argument("--serve", action="store_true")
    args = parser.parse_args()
    if args.check:
        check()
    else:
        with HTTPServer(("127.0.0.1", 8790), Handler) as server:
            server.stub = Stub()
            print("Fixture only: http://127.0.0.1:8790 (Ctrl+C to stop)", flush=True)
            try:
                server.serve_forever()
            except KeyboardInterrupt:
                pass
