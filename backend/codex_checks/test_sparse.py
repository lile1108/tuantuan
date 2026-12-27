"""Offline equivalence, legacy fallback, and ownership tests for the sparse index."""

import json
import sqlite3
import unittest
from timeit import repeat

from backend import chat, knowledge


def store(db, owner, topic, value, source):
    db.execute(
        "INSERT OR REPLACE INTO memories VALUES(?,?,?,?)", (owner, topic, value, source)
    )
    knowledge.index(db, owner, source)


def setup():
    db = sqlite3.connect(":memory:")
    chat.schema(db)
    knowledge.migrate(db)
    return db


def scan(db, query):
    hits = []
    for topic, value, raw in db.execute(
        """SELECT m.topic,m.value,v.vector FROM memories m
        JOIN knowledge_vectors v USING(owner,topic,source) WHERE m.owner=1 AND v.model_id=?""",
        (knowledge.MODEL,),
    ):
        v = json.loads(raw)
        score = sum(v.get(t, 0) * n for t, n in query.items())
        if score >= 0.23:
            hits.append((score, topic, value))
    return sorted(hits, reverse=True)[:10]


class SparseIndex(unittest.TestCase):
    def setUp(self):
        self.db = setup()
        self.addCleanup(self.db.close)

    def test_legacy_correct_delete_and_isolation(self):
        db = self.db
        store(db, 1, "饮料", "喜欢无糖", 1)
        store(db, 2, "饮料", "喜欢全糖", 2)
        q = knowledge.embed("几分糖")
        self.assertEqual(knowledge.sparse_matches(db, 1, q), scan(db, q))
        db.execute("UPDATE knowledge_vectors SET model_id='old' WHERE owner=1")
        before = db.total_changes
        self.assertEqual(knowledge.sparse_matches(db, 1, q)[0][2], "喜欢无糖")
        self.assertEqual(db.total_changes, before)
        store(db, 1, "饮料", "温水", 3)
        self.assertFalse(knowledge.sparse_matches(db, 1, q))
        db.execute("DELETE FROM memories WHERE owner=1")
        self.assertFalse(
            db.execute("SELECT 1 FROM knowledge_terms WHERE owner=1").fetchone()
        )
        self.assertEqual(knowledge.sparse_matches(db, 2, q)[0][2], "喜欢全糖")

    def test_no_cross_owner_or_nickname(self):
        store(self.db, 1, "称呼", "无糖", 1)
        store(self.db, 2, "饮料", "无糖", 2)
        self.assertFalse(knowledge.sparse_matches(self.db, 1, knowledge.embed("少糖")))


if __name__ == "__main__":
    db = setup()
    for i in range(1000):
        store(db, 1, f"物品{i}", "阅读灯" if i % 100 == 0 else f"收藏编号{i}", i + 1)
    q = knowledge.embed("夜读")
    assert knowledge.sparse_matches(db, 1, q) == scan(db, q)
    for name, fn in [
        ("scan", lambda: scan(db, q)),
        ("indexed", lambda: knowledge.sparse_matches(db, 1, q)),
    ]:
        print(name, round(min(repeat(fn, number=20, repeat=3)) * 50, 3), "ms / query")
    db.close()
