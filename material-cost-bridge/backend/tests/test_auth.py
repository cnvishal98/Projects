"""Sign-in (app/auth.py): off without SUPABASE_URL; with it, /api needs the session cookie."""

import pytest
from fastapi.testclient import TestClient

from app import auth
from app.main import app

ROW = {"cycle": "Oct-26", "key": "PKG-1001-GB03-TH-N90-GBP", "quarter": "FY27-Q1", "index": "0.05"}


@pytest.fixture
def on(monkeypatch):
    monkeypatch.setenv("SUPABASE_URL", "https://example.supabase.co")
    monkeypatch.setenv("SUPABASE_ANON_KEY", "anon")
    monkeypatch.setenv("MCB_SESSION_SECRET", "test-secret")

    def check(email, password):
        if password != "right":
            raise auth.WrongPassword("Wrong email or password.")
        return email.lower()
    monkeypatch.setattr(auth, "check_password", check)
    return TestClient(app)


def test_off_by_default():
    c = TestClient(app)
    assert c.get("/api/auth/me").json() == {"enabled": False, "email": None}
    assert c.get("/api/workspace").status_code == 200


def test_needs_sign_in(on):
    assert on.get("/api/workspace").status_code == 401
    assert on.get("/api/auth/me").json() == {"enabled": True, "email": None}
    assert on.get("/api/health").status_code == 200 and on.get("/api/version").status_code == 200
    assert on.post("/api/auth/login", json={"email": "a@x.com", "password": "wrong"}).status_code == 401
    r = on.post("/api/auth/login", json={"email": "A@x.com", "password": "right"})
    assert r.status_code == 200 and "httponly" in r.headers["set-cookie"].lower()
    assert on.get("/api/auth/me").json() == {"enabled": True, "email": "a@x.com"}
    assert on.get("/api/workspace").status_code == 200
    on.post("/api/auth/logout")
    assert on.get("/api/workspace").status_code == 401


def test_audit_uses_signed_in_email(on):
    on.post("/api/auth/login", json={"email": "ann@x.com", "password": "right"})
    r = on.put("/api/tables/cost_model_index/row", json={"row": ROW, "reason": "t"}, headers={"x-user": "someone else"})
    assert r.status_code == 200, r.text
    assert on.get("/api/audit").json()[0]["user"] == "ann@x.com"


def test_cookie_checks(monkeypatch):
    monkeypatch.setenv("MCB_SESSION_SECRET", "s1")
    v = auth.sign("ann@x.com", now=1000)
    assert auth.read(v, now=2000) == "ann@x.com"
    assert auth.read(v, now=1000 + auth.HOURS * 3600 + 1) is None          # expired
    assert auth.read(v.replace(v[-1], "0" if v[-1] != "0" else "1"), now=2000) is None   # tampered
    b64, until, mac = v.split(".")
    assert auth.read(f"{b64}.{int(until) + 99999}.{mac}", now=2000) is None   # expiry changed
    monkeypatch.setenv("MCB_SESSION_SECRET", "s2")
    assert auth.read(v, now=2000) is None                                    # other secret
    assert auth.read(None) is None and auth.read("junk") is None


def test_check_password_asks_supabase(monkeypatch):
    import io
    import json
    import urllib.error
    monkeypatch.setenv("SUPABASE_URL", "https://example.supabase.co/")
    monkeypatch.setenv("SUPABASE_ANON_KEY", "anon")
    seen = {}

    def ok(req, timeout):
        seen.update(url=req.full_url, key=req.headers.get("Apikey"), body=json.loads(req.data))
        return io.BytesIO(json.dumps({"user": {"email": "Ann@X.com"}}).encode())
    monkeypatch.setattr(auth.urllib.request, "urlopen", ok)
    assert auth.check_password("ann@x.com", "pw") == "ann@x.com"
    assert seen == {"url": "https://example.supabase.co/auth/v1/token?grant_type=password", "key": "anon",
                    "body": {"email": "ann@x.com", "password": "pw"}}

    def refused(req, timeout):
        raise urllib.error.HTTPError(req.full_url, 400, "Bad Request", {}, io.BytesIO(b"{}"))
    monkeypatch.setattr(auth.urllib.request, "urlopen", refused)
    with pytest.raises(auth.WrongPassword):
        auth.check_password("ann@x.com", "bad")

    def down(req, timeout):
        raise urllib.error.URLError("no route")
    monkeypatch.setattr(auth.urllib.request, "urlopen", down)
    with pytest.raises(OSError):          # the login endpoint turns this into 503 "could not be reached"
        auth.check_password("ann@x.com", "pw")
