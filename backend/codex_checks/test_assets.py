"""Offline contract between the PWA entry point, imports, cache and mobile server."""

import re
import tempfile
import unittest
from html.parser import HTMLParser
from pathlib import Path
from urllib.parse import urljoin, urlsplit

from fastapi.testclient import TestClient

from backend.mobile import FILES, build

MIME = {
    ".html": {"text/html"},
    ".js": {"text/javascript", "application/javascript"},
    ".css": {"text/css"},
    ".webmanifest": {"application/manifest+json"},
    ".svg": {"image/svg+xml"},
    ".png": {"image/png"},
    ".webp": {"image/webp"},
    ".avif": {"image/avif"},
    ".jpg": {"image/jpeg"},
    ".jpeg": {"image/jpeg"},
    ".woff2": {"font/woff2"},
}


class Shell(HTMLParser):
    def __init__(self):
        super().__init__()
        self.refs = set()

    def handle_starttag(self, tag, attrs):
        for key, value in attrs:
            is_resource = key in ("src", "poster") or (
                key == "href" and tag in ("link", "image", "use")
            )
            if is_resource and value and not value.startswith("#"):
                self.refs.add(value)


def references(ext, response):
    if ext == ".html":
        html = Shell()
        html.feed(response.text)
        return html.refs
    if ext == ".webmanifest":
        manifest = response.json()
        return [manifest["start_url"], *(i["src"] for i in manifest["icons"])]
    if ext == ".css":
        return re.findall(
            r"""(?:url\(\s*["']?|@import\s+["'])([^#\s"')][^\s"')]*)""", response.text
        )
    if ext == ".js":
        # Literal module imports and SW registration only. API fetches are not assets.
        return re.findall(
            r"""(?:\bfrom\s+|\bimport\s*\(?\s*|\.register\(\s*)["']([^"']+)["']""",
            response.text,
        )
    return []


class AppAssets(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        tmp = tempfile.TemporaryDirectory()
        cls.addClassCleanup(tmp.cleanup)
        cls.client = TestClient(build(Path(tmp.name) / "assets.sqlite"))
        cls.addClassCleanup(cls.client.close)

    def test_offline_import_graph(self):
        sw = self.client.get("/sw.js")
        self.assertEqual(sw.status_code, 200)
        cache = re.search(r"\bPRECACHE_URLS\s*=\s*\[([^\]]+)\]", sw.text)
        self.assertIsNotNone(cache, "Update parser if the SW manifest format changed")
        cached = set(re.findall(r"""["']([^"']+)["']""", cache[1]))
        self.assertIn("/", cached)
        self.assertNotIn("/sw.js", cached)
        visited = set()
        pending = cached | {"/sw.js"}
        while pending:
            url = pending.pop()
            if url in visited:
                continue
            visited.add(url)
            asset = url.removeprefix("/") or "index.html"
            self.assertIn(asset, FILES, f"Missing server allowlist entry for {url}")
            r = self.client.get(url)
            self.assertEqual(r.status_code, 200, url)
            self.assertTrue(r.content, url)
            ext = Path(asset).suffix.lower()
            self.assertIn(ext, MIME, f"Add MIME expectation for {asset}")
            self.assertIn(r.headers["content-type"].split(";")[0], MIME[ext], url)
            self.assertEqual(r.headers["cache-control"], "no-cache", url)
            for ref in references(ext, r):
                target = urlsplit(urljoin(url, ref))
                self.assertFalse(target.scheme or target.netloc, (url, ref))
                path = target.path
                if path != "/sw.js":
                    self.assertIn(path, cached, f"{url} references uncached {path}")
                pending.add(path)

    def test_nonpublic_paths_are_excluded(self):
        for path in (
            "/README.md",
            "/STATUS.md",
            "/mobile.png",
            "/voice.test.mjs",
            "/shots/a2-320-idle.png",
            "/.local/demo.env",
            "/main.js.bak",
        ):
            with self.subTest(path=path):
                self.assertEqual(self.client.get(path).status_code, 404)

    def test_app_csp_supports_local_preview(self):
        headers = self.client.get("/").headers
        directives = {}
        for directive in headers["content-security-policy"].split(";"):
            if directive.strip():
                key, *sources = directive.split()
                directives[key] = set(sources)
        self.assertEqual(headers["x-frame-options"], "DENY")
        for key in ("frame-ancestors", "object-src", "base-uri"):
            self.assertEqual(directives[key], {"'none'"})
        for key in ("default-src", "script-src", "connect-src", "worker-src"):
            self.assertEqual(directives.get(key, directives["default-src"]), {"'self'"})
        for key in ("media-src", "img-src"):
            self.assertEqual(directives[key], {"'self'", "blob:"})
