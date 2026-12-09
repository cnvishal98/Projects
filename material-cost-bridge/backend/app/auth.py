"""Sign-in: email and password checked by Supabase Auth, then the app's own signed cookie.

On only when SUPABASE_URL and SUPABASE_ANON_KEY are set (the hosted app); the local app and the tests run without it.
Supabase holds the users (added in its dashboard, sign-ups turned off); the app never stores a password. After a
successful check the browser gets an HttpOnly cookie "email|expiry|signature" (HMAC-SHA256 with MCB_SESSION_SECRET),
sent with every request, so the screens, downloads and uploads need no changes. Roles are not enforced (owner's choice).
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import os
import secrets
import time
import urllib.error
import urllib.request

COOKIE = "mcb_session"
HOURS = 12
OPEN = ("/api/health", "/api/version", "/api/auth/")   # reachable without signing in

_fallback = secrets.token_hex(32)   # if MCB_SESSION_SECRET is missing: sessions end when the app restarts


class WrongPassword(Exception):
    pass


def enabled() -> bool:
    return bool(os.environ.get("SUPABASE_URL") and os.environ.get("SUPABASE_ANON_KEY"))


def _secret() -> bytes:
    return (os.environ.get("MCB_SESSION_SECRET") or _fallback).encode()


def _mac(text: str) -> str:
    return hmac.new(_secret(), text.encode(), hashlib.sha256).hexdigest()


def sign(email: str, now: float | None = None) -> str:
    """The cookie value for a signed-in email, valid for HOURS."""
    until = int((now or time.time()) + HOURS * 3600)
    body = base64.urlsafe_b64encode(email.encode()).decode().rstrip("=") + f".{until}"
    return f"{body}.{_mac(body)}"


def read(value: str | None, now: float | None = None) -> str | None:
    """The email in a valid, unexpired cookie; None otherwise."""
    if not value or value.count(".") != 2:
        return None
    b64, until, mac = value.split(".")
    if not hmac.compare_digest(mac, _mac(f"{b64}.{until}")):
        return None
    try:
        if int(until) < (now or time.time()):
            return None
        return base64.urlsafe_b64decode(b64 + "=" * (-len(b64) % 4)).decode()
    except (ValueError, UnicodeDecodeError):
        return None


def check_password(email: str, password: str) -> str:
    """Asks Supabase Auth; returns the user's email, or raises WrongPassword."""
    url = os.environ["SUPABASE_URL"].rstrip("/") + "/auth/v1/token?grant_type=password"
    key = os.environ["SUPABASE_ANON_KEY"]
    req = urllib.request.Request(url, data=json.dumps({"email": email, "password": password}).encode(),
                                 headers={"apikey": key, "Content-Type": "application/json"}, method="POST")
    try:
        with urllib.request.urlopen(req, timeout=15) as r:
            user = json.loads(r.read()).get("user") or {}
    except urllib.error.HTTPError as e:
        if e.code in (400, 401, 422):
            raise WrongPassword("Wrong email or password.") from None
        raise
    return str(user.get("email") or email).lower()


def is_open(path: str) -> bool:
    return not path.startswith("/api/") or any(path == p or (p.endswith("/") and path.startswith(p)) for p in OPEN)
