"""Temporary App for front-end integration, synthetic catalog only."""

from pathlib import Path
from tempfile import TemporaryDirectory

import uvicorn

from .mobile import build


def main():
    with TemporaryDirectory(prefix="tuantuan-demo-") as tmp:
        app = build(Path(tmp) / "demo.sqlite", demo_catalog=True)
        uvicorn.run(app, host="127.0.0.1", port=0, access_log=False)


if __name__ == "__main__":
    main()
