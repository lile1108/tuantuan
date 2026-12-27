"""Measure synthetic semantic calls separately from the front door and language model."""

import json
import os
import statistics
import time

from backend import semantic
from backend.codex_checks.retrieval_v3 import ROOT
from backend.codex_checks.test_sparse import setup, store


def benchmark():
    start = time.perf_counter()
    encoder = semantic.load(os.environ["NHB_BGE_DIR"])
    if encoder is None:
        raise SystemExit("Local encoder unavailable")
    result = {"cold_init_ms": round((time.perf_counter() - start) * 1000, 2)}
    for n in [12, 48]:
        db = setup()
        for i in range(n):
            store(db, 1, "居家物品" + str(i), "海蓝色小灯与红色编织袋", i + 1)
        times = []
        for _ in range(31):
            start = time.perf_counter()
            encoder.rank(db, 1, "屋里放着哪些东西")
            times.append((time.perf_counter() - start) * 1000)
        db.close()
        result[str(n)] = {
            "first_ms": round(times[0], 2),
            "p50_ms": round(statistics.median(times[1:]), 2),
            "p95_ms": round(sorted(times[1:])[28], 2),
        }
    print(result)
    (ROOT / "latency.json").write_text(json.dumps(result, indent=2), encoding="utf8")


if __name__ == "__main__":
    benchmark()
