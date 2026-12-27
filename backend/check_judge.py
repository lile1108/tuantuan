from starlette.testclient import TestClient
from starlette.websockets import WebSocketDisconnect
from .judge import fixture


def main():
    url = "http://127.0.0.1:8808"
    with TestClient(fixture(), base_url=url) as c:
        c.headers.update({"Origin":url, "X-NHB":"1"})
        assert c.post("/api/auth/me", json={}).status_code == 404 and c.cookies
        r = c.post("/api/complex/jobs",json={"role":0,"event":"test-1","text":"hello"})
        assert r.is_success, r.status_code
        query = {"role":0,"job_id":r.json()["job_id"]}
        def watch():
            with c.websocket_connect("ws://127.0.0.1:8808/api/complex/watch") as ws:
                ws.send_json(query)
                while True:
                    snap = ws.receive_json()
                    assert snap["job_id"] == query["job_id"]
                    if snap["status"] != "running":
                        assert snap["status"] == "done" and snap["content"]
                        return
        watch()
        c.cookies.clear()
        assert c.post("/api/auth/me", json={}).status_code == 404 and c.cookies
        try:
            watch()
        except WebSocketDisconnect as e:
            assert e.code == 1008
        else:
            raise AssertionError("visitor isolation")
        print("PASS WebSocket result, cross-visitor denial")


if __name__ == "__main__":
    main()

