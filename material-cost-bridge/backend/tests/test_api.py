"""API tests on the made-up beverages dataset."""

import io
import zipfile

from fastapi.testclient import TestClient

from app.main import app

c = TestClient(app)


def test_meta():
    m = c.get("/api/meta").json()
    assert m["is_demo"] and m["model_run"] and m["cycles"] == ["Nov-25", "Feb-26", "Aug-26", "Oct-26"] and m["snapshot_cycles"] == ["Nov-25"]
    assert m["quarters"][0] == "FY25-Q1" and "Packaging" in m["dimensions"]["category"]
    assert m["actualised"]["Oct-26"][-1] == "FY26-Q3"


def test_lines_reconcile_all_modes():
    for q in ("mode=coc&current=Oct-26&base=Aug-26", "mode=yoy&current=Oct-26", "mode=qoq&current=Oct-26"):
        r = c.get(f"/api/lines?{q}")
        assert r.status_code == 200
        ls = r.json()["lines"]
        assert ls and {"key", "site", "price_source", "nmci", "unexplained", "validation"} <= ls[0].keys()
        for l in ls:
            assert abs(l["price"] - l["nmci"] - l["direct_fx"] - l["embedded_fx"]) < 1e-4


def test_bad_requests():
    assert c.get("/api/lines?mode=coc&current=Oct-26").status_code == 400
    assert c.get("/api/lines?mode=coc&current=Oct-26&base=Oct-26").status_code == 400
    assert c.get("/api/lines?mode=yoy&current=Nope").status_code == 400


def test_upload_zip_validation_and_reset():
    tpl = c.get("/api/template.zip").content
    names = zipfile.ZipFile(io.BytesIO(tpl)).namelist()
    from engine import pipeline
    assert "keys.csv" in names and len(names) == len(pipeline.INPUTS) + len(pipeline.OPTIONAL)
    # a zip missing a file is refused with a clear message
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as z:
        z.writestr("keys.csv", "key\nA\n")
    r = c.post("/api/upload", files={"file": ("inputs.zip", buf.getvalue(), "application/zip")})
    assert r.status_code == 400 and "Missing file" in r.json()["detail"]
    r = c.post("/api/upload", files={"file": ("x.txt", b"hello", "text/plain")})
    assert r.status_code == 400
    # the template itself (a consistent slice of the demo) runs through the model
    r = c.post("/api/upload", files={"file": ("my-inputs.zip", tpl, "application/zip")})
    assert r.status_code == 200, r.text
    assert r.json()["model_run"] and not r.json()["is_demo"]
    assert c.post("/api/reset").json()["is_demo"]


def test_planning_endpoints():
    c.post("/api/reset")
    info = c.get("/api/workspace").json()
    assert [x["state"] for x in info["cycles"]][-1] == "open"
    t = {x["name"]: x for x in c.get("/api/tables").json()}
    assert t["overrides"]["kind"] == "planner" and t["overrides"]["rows"] > 0
    assert c.get("/api/tables/overrides?cycle=Oct-26").json()["total"] == t["overrides"]["rows"]
    row = {"cycle": "Oct-26", "key": "PKG-1001-GB03-TH-N90-GBP", "quarter": "FY27-Q1", "index": "0.03"}
    r = c.put("/api/tables/cost_model_index/row", json={"row": row, "reason": "x"}, headers={"x-role": "viewer"})
    assert r.status_code == 200          # roles are switched off for now
    r = c.put("/api/tables/cost_model_index/row", json={"row": {**row, "index": "0.04"}, "reason": "market view"},
              headers={"x-role": "buyer", "x-user": "ann"})
    assert r.status_code == 200, r.text
    assert c.get("/api/audit").json()[0]["user"] == "ann"
    r = c.post("/api/tables/gli_parameters/preview", files={"file": ("g.csv", b"category,percentage\nPackaging,0.8\n")},
               headers={"x-role": "admin"})
    assert r.status_code == 200 and r.json()["counts"]["removed"] >= 1
    assert c.post("/api/cycles/Oct-26/action", json={"action": "lock"}, headers={"x-role": "fpa"}).status_code == 200
    f = c.get("/api/cycles/Oct-26/flags").json()
    assert f["validation_on"] and f["flags"] and "status" not in f["flags"][0]
    assert c.post("/api/cycles/Oct-26/decide", json={}).status_code in (404, 405)    # no approvals any more
    c.post("/api/reset")


def test_no_demo_mode(monkeypatch):
    """Hosted app (MCB_NO_DEMO=1) with nothing on the Data screen: no demo figures, the workspace still answers."""
    from app import main
    monkeypatch.setattr(main, "NO_DEMO", True)
    assert c.get("/api/workspace").json()["no_data"] is True
    assert c.get("/api/meta").status_code == 409
    monkeypatch.setattr(main, "NO_DEMO", False)
    assert c.get("/api/workspace").json()["no_data"] is False
    assert c.get("/api/meta").status_code == 200
