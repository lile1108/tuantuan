"""Optional all-local Chinese sentence encoder. No download or user-vector cache."""

import hashlib
import logging
from functools import lru_cache
from pathlib import Path

REVISION = "75c43b069aac4d136ba6bc1122f995fedcfd2781"
DIGESTS = {
    "model_quantized.onnx": "15b717c382bcb518ba457b93ea6850ede7f4f1cd8937454aa06972366cd19bcc",
    "tokenizer.json": "48cea5d44424912a6fd1ea647bf4fe50b55ab8b1e5879c3275f80e339e8fae26",
}
MAX_FACTS = 48


class Encoder:
    def __init__(self, folder):
        import numpy as np
        import onnxruntime as ort
        from tokenizers import Tokenizer

        self.np = np
        files = {}
        for name, expected in DIGESTS.items():
            data = (Path(folder) / name).read_bytes()
            if hashlib.sha256(data).hexdigest() != expected:
                raise ValueError("unexpected model build")
            files[name] = data
        self.tokenizer = Tokenizer.from_str(files["tokenizer.json"].decode())
        self.tokenizer.enable_truncation(max_length=128)
        self.tokenizer.enable_padding()
        options = ort.SessionOptions()
        options.intra_op_num_threads = 2
        options.inter_op_num_threads = 1
        self.session = ort.InferenceSession(
            files["model_quantized.onnx"], options, providers=["CPUExecutionProvider"]
        )

    def encode(self, texts):
        items = self.tokenizer.encode_batch(texts)
        np = self.np
        inputs = {
            key: np.asarray([getattr(item, attr) for item in items], dtype=np.int64)
            for key, attr in [
                ("input_ids", "ids"),
                ("attention_mask", "attention_mask"),
                ("token_type_ids", "type_ids"),
            ]
        }
        vec = self.session.run(["last_hidden_state"], inputs)[0][:, 0, :]
        return vec / np.maximum(np.linalg.norm(vec, axis=1, keepdims=True), 1e-12)

    def rank(self, db, uid, text):
        rows = list(
            db.execute(
                """SELECT topic,value FROM memories WHERE owner=? AND topic!='称呼'
          ORDER BY source DESC,topic LIMIT ?""",
                (uid, MAX_FACTS + 1),
            )
        )
        if not rows or len(rows) > MAX_FACTS:
            return []
        vectors = self.encode([text] + [f"{k}：{v}" for k, v in rows])
        scores = vectors[1:] @ vectors[0]
        return sorted(
            ((float(score), k, v) for score, (k, v) in zip(scores, rows)), reverse=True
        )


@lru_cache(maxsize=1)
def load(folder):
    try:
        return Encoder(folder)
    except Exception:  # noqa: BLE001 - isolate native runtime errors; never log input
        logging.getLogger(__name__).warning(
            "local semantic encoder unavailable; using sparse retrieval"
        )
        return None
