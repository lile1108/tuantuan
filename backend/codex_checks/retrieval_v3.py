"""A reproducible, fictional challenge. Keep the frozen file separate from live state."""

import hashlib
import json
import re
import sqlite3
from collections import Counter
from pathlib import Path
from statistics import median
from time import perf_counter

from backend import chat, knowledge, memory_care, recall
from backend.knowledge import embed, sparse_matches


def previous_select(db, member, text, mode="hybrid"):
    uid = member["id"]
    if mode == "legacy":
        return recall.select(db, uid, text)
    ranked = memory_care.select_ranked(db, member, text, limit=10)
    if mode == "ranked":
        return dict(list(ranked.items())[:5])
    # Vector expansion must not reintroduce negated subjects.
    if re.search("不想|别聊|不聊|不要|不说|忘记|排除|不谈|不提", text):
        return {
            k: v
            for k, v in list(ranked.items())[:5]
            if not re.search(
                r"(?:不想|别聊|不聊|不要|不说|忘记|排除|不谈|不提)[^，。！？,]{0,6}"
                + re.escape(k),
                text,
            )
        }
    query = embed(text)
    scores = Counter()
    values = dict(ranked)
    for rank, k in enumerate(ranked):
        scores[k] += 1 / (60 + rank)
    for rank, (_, k, v) in enumerate(sparse_matches(db, uid, query)):
        scores[k] += 1 / (60 + rank)
        values[k] = v
    return {k: values[k] for k, _ in scores.most_common(5)}


ROOT = Path(__file__).resolve().parents[2] / "docs" / "retrieval-v3"
GROUPS = {
    "direct": range(1, 9),
    "paraphrase": range(9, 19),
    "multi_exclude": range(19, 25),
    "negative": range(25, 31),
    "isolation_history": range(31, 39),
    "unrelated": range(39, 47),
}


def evaluate(mode, path=ROOT / "frozen.json"):
    source = path.read_bytes()
    spec = json.loads(source)
    db = sqlite3.connect(":memory:")
    db.row_factory = sqlite3.Row
    db.execute(
        "CREATE TABLE turns(id INTEGER PRIMARY KEY,owner INTEGER,body TEXT,reply TEXT)"
    )
    chat.schema(db)
    knowledge.migrate(db)
    start = perf_counter()
    for event, (i, k, v) in enumerate(spec["writes"], 1):
        recall.save(db, i + 1, k, v, event)
        knowledge.index(db, i + 1, event)
    for i, k in spec["forget"]:
        recall.manage(db, i + 1, "忘记：" + k)
    build = (perf_counter() - start) * 1000
    times = []
    rows = []
    for n, (i, text, *topics) in enumerate(spec["queries"], 1):
        family, name = spec["owners"][i]
        member = {"id": i + 1, "family": family, "name": name}
        valid = dict(
            db.execute("SELECT topic,value FROM memories WHERE owner=?", (i + 1,))
        )
        assert all(k in valid for k in topics)
        t = perf_counter()
        got = (previous_select if mode == "baseline" else knowledge.select)(
            db, member, text, mode
        )
        times.append((perf_counter() - t) * 1000)
        assert all(valid.get(k) == v for k, v in got.items()), (
            n,
            "foreign or stale value",
        )
        rows.append(
            {
                "id": n,
                "expected": topics,
                "got": list(got),
                "exact": set(got) == set(topics),
            }
        )
    db.close()
    pos = [r for r in rows if r["expected"]]
    hits = sum(len(set(r["expected"]) & set(r["got"])) for r in pos)
    total = sum(len(r["got"]) for r in rows)
    return {
        "sha256": hashlib.sha256(source).hexdigest(),
        "mode": mode,
        "queries": len(rows),
        "positive": len(pos),
        "abstained": sum(r["exact"] for r in rows if not r["expected"]),
        "hits": hits,
        "targets": sum(len(r["expected"]) for r in pos),
        "extras": total - hits,
        "recall": round(
            sum(
                len(set(r["expected"]) & set(r["got"])) / len(r["expected"])
                for r in pos
            )
            / len(pos),
            4,
        ),
        "precision": round(hits / max(1, total), 4),
        "groups": {
            k: sum(r["exact"] for r in rows if r["id"] in ids)
            for k, ids in GROUPS.items()
        },
        "build_ms": round(build, 2),
        "p50_ms": round(median(times), 3),
        "p95_ms": round(sorted(times)[int(0.95 * len(times))], 3),
        "errors": [r for r in rows if not r["exact"]],
    }


if __name__ == "__main__":
    import os
    import sys

    from backend import semantic

    for mode in sys.argv[1:] or ["baseline", "sparse"]:
        if mode not in ("baseline", "sparse", "hybrid"):
            raise SystemExit("Choose baseline, sparse, or hybrid")
        if mode == "hybrid" and not semantic.load(os.environ.get("NHB_BGE_DIR", "")):
            raise SystemExit("Set NHB_BGE_DIR and install optional dependencies first.")
        r = evaluate(mode)
        print(
            json.dumps(
                {k: v for k, v in r.items() if k != "errors"}, ensure_ascii=False
            )
        )
        (ROOT / (mode + ".json")).write_text(
            json.dumps(r, indent=2, ensure_ascii=False), encoding="utf8"
        )
