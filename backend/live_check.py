"""Opt-in real DeepSeek check, only synthetic turns in a disposable DB."""

import json
import secrets
import sqlite3
import tempfile
import time
from pathlib import Path

from fastapi.testclient import TestClient

from .app import FIXTURE, create_app, model_key
from .model import FALLBACK


def main():
    key = model_key("deepseek", {"NHB_DEEPSEEK_KEY_FILE": ".local/deepseek.key"})
    assert key
    token = secrets.token_hex()
    members = json.loads(FIXTURE.read_text("utf8"))["members"]
    with tempfile.TemporaryDirectory() as folder:
        path = Path(folder) / "check.db"

        def client():
            return TestClient(
                create_app(path, token, provider="deepseek", key=key),
                headers={"Authorization": "Bearer " + token},
            )

        def say(c, i, t):
            m = members[i]
            start = time.monotonic()
            r = c.post(
                "/v1/turn",
                json={
                    "account_ref": m["account_ref"],
                    "peer_ref": m["peer_ref"],
                    "text": t,
                    "kind": "text",
                    "event_id": secrets.token_hex(),
                },
            )
            r.raise_for_status()
            reply = r.json()["text"]
            print(round(time.monotonic() - start, 2), reply, flush=True)
            assert reply != FALLBACK
            return reply

        with client() as c:
            say(c, 1, "以后叫我林老师")
            say(
                c,
                1,
                "我养的那只金毛叫豆沙。今天蛋糕终于做成了，可惜回家只有我一个人吃。",
            )
        with sqlite3.connect(path) as db:
            assert db.execute(
                "SELECT count(*) FROM memories WHERE value LIKE '%豆沙%'"
            ).fetchone()[0]
            db.execute("UPDATE turns SET body=NULL,reply=NULL")
        db.close()
        with client() as c:
            answer = say(c, 1, "早呀，还记得怎么称呼我、我家狗狗叫什么吗？")
            assert "豆沙" in answer and "林老师" in answer
            assert "豆沙" not in say(c, 2, "我家的狗叫什么名字？")
            care = say(c, 1, "明天我有一场合唱比赛，有点紧张，想让你之后问问我。")
            assert "确认关心" in care and "我会问" not in care
            assert "？" not in say(c, 1, "先不聊了。")
        print("PASS synthetic live recall and isolation")


if __name__ == "__main__":
    main()
