"""No real user data, provider or persisted embeddings required."""

import os
import unittest
from unittest.mock import Mock, patch

from backend import knowledge, semantic
from backend.codex_checks.test_sparse import setup, store

ME = {"id": 1, "family": "synthetic", "name": "test"}


class Privacy(unittest.TestCase):
    def setUp(self):
        self.db = setup()
        self.addCleanup(self.db.close)
        store(self.db, 1, "纸杯", "书架旁边", 1)
        store(self.db, 2, "纸杯", "隐私标记", 2)
        store(self.db, 1, "瓷碗", "食物柜", 3)
        store(self.db, 1, "称呼", "旅人", 4)
        flag = patch.dict(os.environ, {"NHB_BGE_DIR": "synthetic"})
        flag.start()
        self.addCleanup(flag.stop)

    def test_negation_does_not_invoke_encoder(self):
        with patch.object(semantic, "load") as load:
            self.assertEqual(knowledge.select(self.db, ME, "别提纸杯"), {})
            self.assertEqual(
                knowledge.select(self.db, ME, "不再提纸杯，只说瓷碗"),
                {"瓷碗": "食物柜"},
            )
            self.assertEqual(knowledge.select(self.db, ME, "不要问我瓷碗"), {})
            load.assert_not_called()

    def test_scope_and_erasure_before_encoding(self):
        encoder = object.__new__(semantic.Encoder)
        encoder.encode = Mock(side_effect=RuntimeError("stop after capture"))
        for expected in ("纸杯：书架旁边", "纸杯：床下"):
            with self.assertRaises(RuntimeError):
                encoder.rank(self.db, 1, "询问")
            self.assertEqual(
                set(encoder.encode.call_args.args[0]),
                {"询问", "瓷碗：食物柜", expected},
            )
            store(self.db, 1, "纸杯", "床下", 5)
        self.db.execute("DELETE FROM memories WHERE owner=1")
        self.assertEqual(encoder.rank(self.db, 1, "询问"), [])
        self.assertEqual(encoder.encode.call_count, 2)

    def test_budget_cap(self):
        for i in range(semantic.MAX_FACTS):
            store(self.db, 1, f"事物{i}", "叶子", i + 10)
        encoder = object.__new__(semantic.Encoder)
        self.assertEqual(encoder.rank(self.db, 1, "询问"), [])

    def test_fallback_and_margin(self):
        with patch.object(semantic, "load") as load:
            rank = load.return_value.rank
            rank.side_effect = RuntimeError("failure")
            with self.assertLogs("backend.knowledge", level="WARNING"):
                self.assertEqual(knowledge.select(self.db, ME, "火星"), {})
            rank.side_effect = None
            rank.return_value = [(0.71, "纸杯", "书架旁边"), (0.70, "瓷碗", "食物柜")]
            self.assertEqual(knowledge.select(self.db, ME, "火星"), {})
            rank.return_value = [(0.32, "纸杯", "书架旁边")]
            self.assertEqual(knowledge.select(self.db, ME, "火星"), {})

    def test_broken_model_does_not_open_network(self):
        with (
            patch("socket.socket.connect") as network,
            self.assertLogs("backend.semantic", level="WARNING"),
        ):
            semantic.load.cache_clear()
            self.assertIsNone(semantic.load("missing-local-model"))
            network.assert_not_called()


if __name__ == "__main__":
    unittest.main()
