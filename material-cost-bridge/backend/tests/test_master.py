"""5 Key master and transaction data: reading Anaplan page exports into the database (made-up values only)."""

from __future__ import annotations

import io
import os
import time

import pytest
from openpyxl import Workbook

from app import master as m

K1, K2 = "100001_S-STX001-Tonnes-DDP-EUR", "100002_S-STX002-Piece 000-FCA-USD"


def book(sheets: dict[str, list[list]]) -> bytes:
    wb = Workbook()
    wb.remove(wb.active)
    for name, rows in sheets.items():
        ws = wb.create_sheet(name)
        for r in rows:
            ws.append(r)
    buf = io.BytesIO()
    wb.save(buf)
    return buf.getvalue()


FIVE_KEY = book({
    "Sheet 1": [["", "Network"], ["OLD-CODE-1", "x"]],
    "5 Key - New": [
        ["5 Key", "Network", "PT", "PC", "UOM", "Incoterm", "Buyer", "GLI Code", "Description",
         "Net Productivity Level 1", "Net Productivity Level 2", "BU", "Country", "Site", "Site Code", "Supplier",
         "GLI Classification", "Incoterm Code", "OC", "Check"],
        ["All", None, None, None, None, None, None, None, None, None, None, None, None, None, None, None, None, None, None, None],
        [K1, "Dairy", "Milk", "Skim - EU", "Tonnes", "Delivered Duty Paid", "person.one@example.com", "100001_S",
         "skim powder", "Region A", "Cluster A1", "Region A", "Country A", "Site 1", "STX001", None, "TOP GLI", "DDP", "EUR", None],
        [K2, "Fats", "Oils", "Palm - EU", "Piece 000", "Free carrier", "person.two@example.com", "100002_S",
         "palm blend", "Region B", "Cluster B1", "Region B", "Country B", "Site 2", "STX002", None, "TAIL GLI", "FCA", "USD", None],
    ],
    "Mapping": [["Old GLI Code", "New GLI Code"], ["REAL-1", "100001_S"]],
    "GLI Master": [[None, "Code", "Description", "Network", "PT", "PC", "Market", "Category", "Interspec Code", "Interspec Description"],
                   ["100001_S", "100001_S", "skim powder", "Dairy", "Milk", "Skim - EU", "Europe", "Raw materials", 100000000001, "Skim"]],
})
SITE = book({"Sheet 1": [["", "Site Code", "Name", "Country", "BU"], ["Site 1", "STX001", "Site 1", "Country A", "Region A"],
                         ["Site 2", "STX002", "Site 2", "Country B", "Region B"]]})
ACTUAL = book({"Sheet 1": [
    ["", "Volume", "Volume", "OC Price", "OC Price", "OC Spend", "OC Spend", "EUR Price", "EUR Price", "EUR Spend", "EUR Spend"],
    ["", "Q1 FY25", "Q2 FY25", "Q1 FY25", "Q2 FY25", "Q1 FY25", "Q2 FY25", "Q1 FY25", "Q2 FY25", "Q1 FY25", "Q2 FY25"],
    [K1, 2, 0, 10, 0, 20, 0, 10, 0, 20, 0],
    [K2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
]})
CPE = book({"Sheet 1": [["Oct 26 Cycle", "OC Price", None, None, None, None, None, None],
                        ["", "Network", "PT", "PC", "Description", "Country", "Q4 FY26", "Q1 FY27"],
                        [K1, "Dairy", "Milk", "Skim - EU", "skim powder", "Country A", 11.5, 0],
                        [K2, "Fats", "Oils", "Palm - EU", "palm blend", "Country B", 0, 3.25]]})
FX = book({"Sheet 1": [["", "", "Aug 26 Cycle", "Aug 26 Cycle", "Oct 26 Cycle", "Oct 26 Cycle"],
                       ["", "", "Q1 FY25", "Q2 FY25", "Q1 FY25", "Q2 FY25"],
                       *[[k, t, 1.0 if k == K1 else 0.9, 1.0 if k == K1 else 0.91, 1.0 if k == K1 else 0.92, 1.0 if k == K1 else 0.93]
                         for k in (K1, K2) for t in ("OC to EUR", "LC to EUR", "Display Currency Exchange Rate",
                                                     "OC to EUR(w/o Triangulation)", "End Rate to LC")]]})


@pytest.fixture
def db(tmp_path):
    return m.MasterDB(path=tmp_path / "master.sqlite")


def load(db, tmp_path, name, raw):
    p = tmp_path / name
    p.write_bytes(raw)
    return m.import_file(db, name, p, lambda _: None)


def test_five_key_workbook(db, tmp_path):
    assert load(db, tmp_path, "5key.xlsx", FIVE_KEY) == ["five_key", "gli"]       # Sheet 1 and Mapping are skipped
    p = db.page("five_key")
    assert p["total"] == 2
    r = p["rows"][0]
    assert r["key"] == K1 and r["gli_code"] == "100001_S" and r["site_code"] == "STX001" and r["oc"] == "EUR"
    assert r["net_productivity_l1"] == "Region A" and r["net_productivity_l2"] == "Cluster A1"
    assert {x["buyer"] for x in p["rows"]} == {"Buyer 1", "Buyer 2"}               # no e-mail addresses stored
    assert db.page("gli")["rows"][0]["interspec_code"] == "100000000001"
    assert db.page("five_key", q="palm")["total"] == 1


def test_site_actuals_cpe(db, tmp_path):
    load(db, tmp_path, "site.xlsx", SITE)
    load(db, tmp_path, "actual.xlsx", ACTUAL)
    load(db, tmp_path, "cpe.xlsx", CPE)
    assert db.page("site")["total"] == 2
    a = db.page("actuals")["rows"]
    assert a == [{"key": K1, "quarter": "FY25-Q1", "volume": 2.0, "oc_price": 10.0, "oc_spend": 20.0,
                  "eur_price": 10.0, "eur_spend": 20.0}]                            # all-zero rows are not stored
    c = db.page("cpe")["rows"]
    assert {(x["cycle"], x["key"], x["quarter"], x["cpe_price_oc"]) for x in c} == {
        ("Oct-26", K1, "FY26-Q4", 11.5), ("Oct-26", K2, "FY27-Q1", 3.25)}
    t = {x["name"]: x["rows"] for x in db.tables()}
    assert t["site"] == 2 and t["actuals"] == 1 and t["cpe"] == 2
    # next cycle's CPE file adds that cycle; reloading a cycle replaces only that cycle
    load(db, tmp_path, "cpe-dec.xlsx", book({"Sheet 1": [
        ["Dec 26 Cycle", "OC Price", None, None, None, None, None, None],
        ["", "Network", "PT", "PC", "Description", "Country", "Q1 FY27", "Q2 FY27"],
        [K1, "Dairy", "Milk", "Skim - EU", "skim powder", "Country A", 12.0, 12.5]]}))
    assert {x["name"]: x["rows"] for x in db.tables()}["cpe"] == 4
    load(db, tmp_path, "cpe2.xlsx", CPE)
    cyc = [x["cycle"] for x in db.page("cpe")["rows"]]
    assert sorted(cyc) == ["Dec-26", "Dec-26", "Oct-26", "Oct-26"]


def test_fx_stores_each_rate_pattern_once(db, tmp_path):
    load(db, tmp_path, "fx.xlsx", FX)
    assert db.page("fx_key")["total"] == 2
    rows = db.page("fx_key")["rows"]                     # expanded again: one row per key and rate type
    assert len(rows) == 8
    k2 = next(r for r in rows if r["key"] == K2 and r["rate_type"] == "oc_to_eur")
    assert k2["Aug-26 FY25-Q1"] == 0.9 and k2["Oct-26 FY25-Q2"] == 0.93
    assert len(db._x("SELECT DISTINCT rate_set FROM md_fx_rates").fetchall()) == 8   # 2 patterns × 4 rate types
    csv = m.to_csv_bytes(db, "fx_key").decode("utf-8-sig").splitlines()
    assert csv[0] == "key,rate_type,Aug-26 FY25-Q1,Aug-26 FY25-Q2,Oct-26 FY25-Q1,Oct-26 FY25-Q2" and len(csv) == 9


def test_unknown_workbook_is_refused(db, tmp_path):
    with pytest.raises(m.ImportError_, match="no sheet looks like"):
        load(db, tmp_path, "x.xlsx", book({"Sheet": [["a", "b"], [1, 2]]}))


def test_import_through_the_api():
    os.environ["MCB_STORE"] = "memory"
    from fastapi.testclient import TestClient
    from app.main import app
    c = TestClient(app)
    r = c.post("/api/master/import", files=[("files", ("site.xlsx", SITE)), ("files", ("cpe.xlsx", CPE))])
    assert r.status_code == 200, r.text
    for _ in range(100):
        j = c.get("/api/master/job").json()
        if not j["running"]:
            break
        time.sleep(0.1)
    assert j["error"] is None, j
    t = {x["name"]: x["rows"] for x in c.get("/api/master").json()["tables"]}
    assert t["site"] == 2 and t["cpe"] == 2
    assert c.get("/api/master/cpe?limit=1").json()["total"] == 2
    assert c.get("/api/master/fx_rates").status_code == 404
    d = c.get("/api/download/master/site?format=xlsx")
    assert d.status_code == 200 and d.content[:2] == b"PK"
    assert c.post("/api/master/import", files=[("files", ("a.csv", b"x"))]).status_code == 400
