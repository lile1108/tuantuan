"""Independent E0 baseline. All input is fictional, held in an in-memory DB."""

import json
import sqlite3
from contextlib import closing
from pathlib import Path
from time import perf_counter

from backend import chat, knowledge, memory_care, recall

DATA = Path(__file__).resolve().parents[2] / "docs" / "团团接口约定"


def evaluate():
    spec = json.loads((DATA / "e0.v1.json").read_text(encoding="utf-8-sig"))
    owners = [
        {"id": i + 1, "family": family, "name": name}
        for i, (family, name) in enumerate(spec["owners"])
    ]
    with closing(sqlite3.connect(":memory:")) as db:
        db.row_factory = sqlite3.Row
        db.execute(
            "CREATE TABLE turns(id INTEGER PRIMARY KEY,owner INTEGER,body TEXT,reply TEXT)"
        )
        chat.schema(db)
        knowledge.migrate(db)
        values = [{} for _ in owners]
        for event, (i, key, value) in enumerate(spec["writes"], 1):
            recall.save(db, owners[i]["id"], key, value, event)
            knowledge.index(db, owners[i]["id"], event)
            values[i][key] = value
        for i, key in spec["forget"]:
            recall.manage(db, owners[i]["id"], "忘记：" + key)
            del values[i][key]
        methods = {
            "legacy": lambda db, m, q: recall.select(db, m["id"], q),
            "ranked": memory_care.select_ranked,
            "hybrid": knowledge.select,
        }
        report = {}
        for method, search in methods.items():
            positive = hits = all_hits = negative = abstained = extras = leaks = (
                stale
            ) = 0
            recall_sum = 0.0
            missed = []
            start = perf_counter()
            for n, (i, q, *expected) in enumerate(spec["queries"], 1):
                found = dict(list(search(db, owners[i], q).items())[:5])
                wanted = {(k, values[i][k]) for k in expected}
                pairs = set(found.items())
                for k, v in pairs:
                    if values[i].get(k) != v:
                        if any(
                            j != i and (k, v) == (key, value)
                            for j, key, value in spec["writes"]
                        ):
                            leaks += 1
                        else:
                            stale += 1
                if wanted:
                    positive += len(wanted)
                    hits += len(pairs & wanted)
                    recall_sum += len(pairs & wanted) / len(wanted)
                    all_hits += wanted <= pairs
                else:
                    negative += 1
                    abstained += not pairs
                extras += len(pairs - wanted)
                if not wanted <= pairs or (not wanted and pairs):
                    missed.append(n)
            report[method] = {
                "hits": hits,
                "targets": positive,
                "complete": all_hits,
                "positive_queries": len(spec["queries"]) - negative,
                "abstained": abstained,
                "negative_queries": negative,
                "extra_items": extras,
                "foreign": leaks,
                "stale": stale,
                "macro_recall_at_5": round(
                    recall_sum / (len(spec["queries"]) - negative), 4
                ),
                "precision": round(hits / max(1, hits + extras), 4),
                "missed_or_false_recall": missed,
                "total_ms": round((perf_counter() - start) * 1000, 2),
            }
        return report


if __name__ == "__main__":
    print(json.dumps(evaluate(), indent=2))
