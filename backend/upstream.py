"""Reuse HTTPS connections without retaining cookies or per-request credentials."""
import atexit
from http.cookiejar import CookieJar, DefaultCookiePolicy
from threading import Lock

import httpx


class _NoCookies(DefaultCookiePolicy):
    def set_ok(self, cookie, request):
        return False


_lock = Lock()
_client = None


def _pool():
    global _client
    with _lock:
        if _client is None:
            _client = httpx.Client(
                cookies=CookieJar(policy=_NoCookies()),
                limits=httpx.Limits(
                    max_connections=32, max_keepalive_connections=12, keepalive_expiry=45
                ),
            )
            atexit.register(_client.close)
        return _client


def post(url, **kwargs):
    return _pool().post(url, **kwargs)


def get(url, **kwargs):
    return _pool().get(url, **kwargs)
