"""Generate integrity metadata only for allowlisted immutable trial resources."""

import hashlib
import json
import re
from pathlib import Path


def main():
    folder = Path(__file__).resolve().parents[1] / "app"
    sw = folder / "sw.js"
    code = sw.read_bytes().decode()
    paths = code.split("const PRECACHE_URLS = [", 1)[1].split("];", 1)[0]
    hashes = {
        route: hashlib.sha256((folder / route[1:]).read_bytes()).hexdigest()
        for route in re.findall(r"'(/[^']+)'", paths)
    }
    assert len(hashes) >= 10 and not any(k.startswith("/api") for k in hashes)
    updated = re.sub(
        r"const fingerprints = \{[^}]*\};",
        "const fingerprints = " + json.dumps(hashes, indent=2) + ";",
        code,
    )
    if updated != code:
        sw.write_bytes(updated.encode())


if __name__ == "__main__":
    main()
