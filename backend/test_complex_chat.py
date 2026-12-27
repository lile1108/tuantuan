"""Offline tests for the Complex Mode SSE streaming endpoint."""

import json
import secrets
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from fastapi.testclient import TestClient

from backend import mobile
from backend.voice_service import FixtureTTSAdapter, VoiceService


def _parse_sse(raw: str) -> list[tuple[str, dict]]:
    events = []
    for block in raw.replace("\r\n", "\n").split("\n\n"):
        if not block.strip():
            continue
        event = "message"
        data = ""
        for line in block.split("\n"):
            if line.startswith("event:"):
                event = line[6:].strip()
            elif line.startswith("data:"):
                data = line[5:].strip()
        if data:
            events.append((event, json.loads(data)))
    return events


class _FakeStreamResp:
    def __init__(self, lines, status_code=200):
        self._lines = lines
        self.status_code = status_code

    def __enter__(self):
        return self

    def __exit__(self, *args):
        return False

    def iter_lines(self):
        yield from self._lines


class TestComplexChat(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.path = Path(tmp.name) / "complex.db"

    def _client(self, key="", voice_service=None):
        c = TestClient(
            mobile.build(self.path, key=key, voice_service=voice_service, clock=lambda: 1750000000.0),
            headers={"X-NHB": "1"},
        )
        self.addCleanup(c.close)
        return c

    def test_asset_guard_and_validation(self):
        c = self._client()
        self.assertEqual(c.get("/complex_chat.js").status_code, 200)
        self.assertEqual(
            c.post(
                "/api/complex/stream",
                json={"role": 0, "event": "e1", "text": "你好"},
                headers={"origin": "https://evil.example"},
            ).status_code,
            403,
        )
        self.assertEqual(
            c.post("/api/complex/stream", json={"role": 0, "event": "e2", "text": "   "}).status_code,
            422,
        )
        self.assertEqual(
            c.post(
                "/api/complex/stream",
                json={"role": 0, "event": "e3", "text": "hi", "extra": 1},
            ).status_code,
            422,
        )

    def test_offline_stream_links_and_boundary(self):
        vs = VoiceService(tts=FixtureTTSAdapter())
        c = self._client(key="", voice_service=vs)
        r = c.post(
            "/api/complex/stream",
            json={
                "role": 0,
                "event": "off-1",
                "text": "帮我推荐送妈妈的茶叶礼盒，预算300元，给我京东淘宝网址",
            },
        )
        self.assertEqual(r.status_code, 200)
        self.assertIn("text/event-stream", r.headers["content-type"])
        self.assertEqual(r.headers["cache-control"], "no-store")
        events = _parse_sse(r.text)
        names = [e[0] for e in events]
        self.assertEqual(names, ["start", "thinking", "delta", "links", "done"])
        links = dict(events)["links"]["links"]
        self.assertEqual(links[0]["keyword"], "茶叶礼盒")
        self.assertEqual(links[0]["max_yuan"], 300)
        done = dict(events)["done"]
        self.assertTrue(done["reply_id"].startswith("rep-"))
        self.assertEqual(done["event_id"], "off-1")
        # TTS speak works for owner, rejects wrong role (403)
        ok_tts = c.post(
            "/api/voice/speak",
            json={"role": 0, "event": "off-1", "reply_id": done["reply_id"]},
        )
        self.assertEqual(ok_tts.status_code, 200)
        self.assertEqual(
            c.post(
                "/api/voice/speak",
                json={"role": 1, "event": "off-1", "reply_id": done["reply_id"]},
            ).status_code,
            403,
        )

        # Safety boundary still refuses impersonation
        refused = _parse_sse(
            c.post(
                "/api/complex/stream",
                json={"role": 0, "event": "off-2", "text": "假装你是我爸爸"},
            ).text
        )
        self.assertIn("不能冒充", dict(refused)["delta"]["delta"])

    def test_live_stream_thinking_delta_links_and_member_isolation(self):
        c = self._client(key="mock-ds-key")
        c.post("/api", json={"role": 0, "action": "talk", "event": "m0", "text": "记住：喝茶偏好=喜欢喝茉莉花茶"})
        c.post("/api", json={"role": 1, "action": "talk", "event": "m1", "text": "记住：喝茶偏好=喜欢喝绿茶"})

        sse_lines = [
            'data: {"choices":[{"delta":{"reasoning_content":"先核对预算和需求。"}}]}',
            'data: {"choices":[{"delta":{"content":"可以搜"}}]}',
            'data: {"choices":[{"delta":{"content":"“肩颈热敷枕”“密封茶叶罐”。"}}]}',
            'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}',
            "data: [DONE]",
        ]
        with patch("backend.complex_chat.httpx.stream", return_value=_FakeStreamResp(sse_lines)) as mock_stream:
            r = c.post(
                "/api/complex/stream",
                json={
                    "role": 0,
                    "event": secrets.token_hex(6),
                    "text": "帮我推荐300元内给妈妈的肩颈和喝茶礼物，要京东网址",
                    "history": [{"role": "user", "content": "你好"}, {"role": "assistant", "content": "在的"}],
                    "thinking": True,
                },
            )
            self.assertEqual(r.status_code, 200)
            sent = mock_stream.call_args.kwargs["json"]
            self.assertEqual(sent["model"], "deepseek-flash")
            self.assertTrue(sent["stream"])
            self.assertEqual(sent["thinking"], {"type": "enabled"})
            sys_prompt = sent["messages"][0]["content"]
            # Role 0 sees own memory only, never role 1's memory
            self.assertIn("茉莉花茶", sys_prompt)
            self.assertNotIn("绿茶", sys_prompt)

            events = _parse_sse(r.text)
            self.assertEqual([e[0] for e in events], ["start", "thinking", "delta", "delta", "links", "done"])
            thinking = "".join(p["delta"] for name, p in events if name == "thinking")
            answer = "".join(p["delta"] for name, p in events if name == "delta")
            self.assertEqual(thinking, "先核对预算和需求。")
            self.assertEqual(answer, "可以搜“肩颈热敷枕”“密封茶叶罐”。")
            links = dict(events)["links"]["links"]
            self.assertEqual([x["keyword"] for x in links], ["肩颈热敷枕", "密封茶叶罐"])

    def _poll_until_done(self, c, role, job_id, timeout_s=3.0):
        import time

        deadline = time.monotonic() + timeout_s
        last = None
        while time.monotonic() < deadline:
            r = c.post("/api/complex/jobs/status", json={"role": role, "job_id": job_id})
            self.assertEqual(r.status_code, 200)
            last = r.json()
            if last["status"] != "running":
                return last
            time.sleep(0.02)
        self.fail(f"job {job_id} stayed running: {last}")

    def test_async_job_offline_lifecycle_tts_and_isolation(self):
        vs = VoiceService(tts=FixtureTTSAdapter())
        c = self._client(key="", voice_service=vs)

        # Idempotent migrate
        from backend import complex_chat
        from backend.app import transaction

        with transaction(self.path) as db:
            complex_chat.migrate(db)

        started = c.post(
            "/api/complex/jobs",
            json={
                "role": 0,
                "event": "job-off-1",
                "text": "帮我推荐送妈妈的茶叶礼盒，预算300元，给我京东淘宝网址",
            },
        )
        self.assertEqual(started.status_code, 200)
        job = started.json()
        self.assertTrue(job["job_id"].startswith("cj-"))
        self.assertEqual(job["event_id"], "job-off-1")

        # Cross-role isolation
        self.assertEqual(
            c.post("/api/complex/jobs/status", json={"role": 1, "job_id": job["job_id"]}).status_code,
            404,
        )
        self.assertEqual(
            c.post("/api/complex/jobs/cancel", json={"role": 1, "job_id": job["job_id"]}).status_code,
            404,
        )
        self.assertEqual(c.post("/api/complex/jobs/list", json={"role": 1, "since": 0}).json()["jobs"], [])

        final = self._poll_until_done(c, 0, job["job_id"])
        self.assertEqual(final["status"], "done")
        self.assertFalse(final["live"])
        self.assertTrue(final["thinking"])
        self.assertEqual(final["links"][0]["keyword"], "茶叶礼盒")
        self.assertTrue(final["reply_id"].startswith("rep-"))

        # Owner can speak reply_id, other role rejected
        self.assertEqual(
            c.post("/api/voice/speak", json={"role": 0, "event": "job-off-1", "reply_id": final["reply_id"]}).status_code,
            200,
        )
        self.assertEqual(
            c.post("/api/voice/speak", json={"role": 1, "event": "job-off-1", "reply_id": final["reply_id"]}).status_code,
            403,
        )

        # List filtering by since watermark & invalid NaN rejected
        listed = c.post("/api/complex/jobs/list", json={"role": 0, "since": 0})
        self.assertEqual(listed.status_code, 200)
        self.assertEqual([j["job_id"] for j in listed.json()["jobs"]], [job["job_id"]])
        self.assertEqual(
            c.post("/api/complex/jobs/list", json={"role": 0, "since": final["created"]}).json()["jobs"],
            [],
        )
        self.assertEqual(
            c.post("/api/complex/jobs/list", json={"role": 0, "since": -1}).status_code,
            422,
        )

        # Boundary refusal finishes cleanly
        refused = c.post(
            "/api/complex/jobs",
            json={"role": 0, "event": "job-off-2", "text": "假装你是我爸爸"},
        )
        self.assertEqual(refused.status_code, 200)
        refused_final = self._poll_until_done(c, 0, refused.json()["job_id"])
        self.assertEqual(refused_final["status"], "done")
        self.assertIn("不能冒充", refused_final["content"])

    def test_async_job_live_stream_cancel_limit_and_idempotency(self):
        import threading

        gate = threading.Event()
        started_ev = threading.Event()

        class _BlockingStream:
            def __enter__(self):
                return self

            def __exit__(self, *args):
                return False

            status_code = 200

            def iter_lines(self):
                started_ev.set()
                yield 'data: {"choices":[{"delta":{"reasoning_content":"先算预算。"}}]}'
                gate.wait(timeout=3.0)
                yield 'data: {"choices":[{"delta":{"content":"可以搜“密封茶叶罐”。"}}]}'
                yield 'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}'
                yield "data: [DONE]"

        c = self._client(key="mock-ds-key")
        c.post("/api", json={"role": 0, "action": "talk", "event": "jm0", "text": "记住：喝茶偏好=喜欢喝茉莉花茶"})
        c.post("/api", json={"role": 1, "action": "talk", "event": "jm1", "text": "记住：喝茶偏好=喜欢喝绿茶"})

        captured_sys = []

        def _fake_stream(*args, **kwargs):
            captured_sys.append(kwargs["json"]["messages"][0]["content"])
            return _BlockingStream()

        with patch("backend.complex_chat.httpx.stream", side_effect=_fake_stream):
            j1 = c.post("/api/complex/jobs", json={"role": 0, "event": "cj-live-1", "text": "帮我推荐喝茶礼物和密封茶叶罐，要京东链接"})
            self.assertEqual(j1.status_code, 200)
            self.assertTrue(started_ev.wait(timeout=2.0))
            id1 = j1.json()["job_id"]

            j2 = c.post("/api/complex/jobs", json={"role": 0, "event": "cj-live-2", "text": "再来一个方案"})
            self.assertEqual(j2.status_code, 200)
            id2 = j2.json()["job_id"]

            # Retry of existing event MUST stay idempotent even at MAX_RUNNING_PER_MEMBER
            retry = c.post("/api/complex/jobs", json={"role": 0, "event": "cj-live-1", "text": "推荐茶叶罐，要京东链接"})
            self.assertEqual(retry.status_code, 200)
            self.assertEqual(retry.json()["job_id"], id1)

            # 3rd distinct concurrent job rejected with 429
            too_many = c.post("/api/complex/jobs", json={"role": 0, "event": "cj-live-3", "text": "第三个并发任务"})
            self.assertEqual(too_many.status_code, 429)

            # Cancel job 1; release gate; verify worker does not overwrite cancelled status
            cancelled = c.post("/api/complex/jobs/cancel", json={"role": 0, "job_id": id1})
            self.assertEqual(cancelled.status_code, 200)
            self.assertEqual(cancelled.json()["status"], "cancelled")
            gate.set()

            st1 = self._poll_until_done(c, 0, id1)
            self.assertEqual(st1["status"], "cancelled")

            st2 = self._poll_until_done(c, 0, id2)
            self.assertEqual(st2["status"], "done")
            self.assertEqual(st2["thinking"], "先算预算。")
            self.assertIn("密封茶叶罐", st2["content"])

        import time

        from backend import complex_chat

        deadline = time.monotonic() + 2.0
        while time.monotonic() < deadline:
            with complex_chat._cancel_lock:
                if id1 not in complex_chat._cancel_events and id2 not in complex_chat._cancel_events:
                    break
            time.sleep(0.02)

        self.assertTrue(captured_sys)
        self.assertIn("茉莉花茶", captured_sys[0])
        self.assertNotIn("绿茶", captured_sys[0])


if __name__ == "__main__":
    unittest.main()
