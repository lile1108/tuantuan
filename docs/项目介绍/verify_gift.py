"""Reproduce the jury example on an isolated, fictional household."""

import json
import sys
from pathlib import Path
from tempfile import TemporaryDirectory

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))
from fastapi.testclient import TestClient

from backend.mobile import build


def main():
    scenarios = json.loads((ROOT / "docs/团团接口约定/gifts.v1.json").read_text("utf8"))
    samples = {x["id"]: x["request"] for x in scenarios["scenarios"]}
    with (
        TemporaryDirectory() as tmp,
        TestClient(
            build(Path(tmp) / "demo.db", demo_catalog=True, clock=lambda: 1750000000.0),
            headers={"X-NHB": "1"},
        ) as client,
    ):

        def post(path, body, status=200):
            result = client.post("/api/" + path, json=body)
            if result.status_code != status:
                raise AssertionError((path, result.status_code))
            return result.json()

        def rank(result, order):
            actual = [row["sku"] for row in result["candidates"]]
            if actual != order:
                raise AssertionError(actual)

        task = post("gifts/create", samples["create"])["task_id"]
        base = {"role": 2, "task_id": task}
        rank(
            post("gifts/plan", dict(base, expected_revision=1, event="plan")),
            ["E", "B"],
        )
        print("1. 爸爸筛选模拟阅读灯，大底座按键款 E 在前，小底座款 B 在后。")
        grant = dict(samples["confirm"], expected_revision=0)
        grant.pop("analysis_id")
        wish = post("wishes/confirm", grant)
        revised = post(
            "gifts/revise",
            dict(base, event="revise", expected_revision=2, refresh_preferences=True),
        )
        rank(revised, ["B", "E"])
        if any(word in str(revised) for word in (wish["wish_id"], "small_base")):
            raise AssertionError("internal preference leaked")
        print("2. 奶奶只授权本次排序，刷新后 B 排第一。响应不含心愿编号和条件键。")
        post("gifts/status", dict(base, role=0), 403)
        print("3. 小满尝试读取爸爸的任务，被拒绝（403）。")
        post(
            "wishes/revoke",
            dict(
                samples["revoke"],
                wish_id=wish["wish_id"],
                expected_revision=wish["revision"],
            ),
        )
        invalid = post("gifts/status", base)
        rank(invalid, [])
        post(
            "gifts/open",
            dict(base, event="stale", candidate_id="item-B", expected_revision=3),
            409,
        )
        print("4. 奶奶撤回后旧候选清空，旧版本操作被拒绝（409）。")
        rank(
            post(
                "gifts/plan",
                dict(base, expected_revision=invalid["revision"], event="again"),
            ),
            ["E", "B"],
        )
        print(
            "5. 重新筛选，排序恢复为 E、B。全程使用模拟目录，没有请求外部商品或微信。"
        )


if __name__ == "__main__":
    main()
