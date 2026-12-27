"""Offline connection reuse and compact model response checks."""
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from threading import Thread

from . import upstream
from .model import Output


class TestUpstream(unittest.TestCase):
    def test_compact(self):
        short = Output.model_validate_json('{"reply":"好呀"}')
        self.assertEqual(short.memory_candidates, [])
        self.assertIsNone(short.follow_up)
        self.assertIsNone(short.invite_candidate)

    def test_no_cookie_or_auth_carryover(self):
        seen = []

        class Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def do_POST(self):
                seen.append((self.client_address, self.headers.get("Cookie"),
                             self.headers.get("Authorization")))
                self.send_response_only(204)
                self.send_header("Set-Cookie", "test=first; Path=/")
                self.end_headers()

            do_GET = do_POST

        with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
            thread = Thread(target=server.serve_forever, daemon=True)
            thread.start()
            try:
                url = f"http://127.0.0.1:{server.server_port}/"
                upstream.post(url, headers={"Authorization": "fixture"})
                upstream.get(url)
                self.assertEqual(seen[0][2], "fixture")
                self.assertEqual(seen[1], (seen[0][0], None, None))
            finally:
                server.shutdown()
                thread.join()
