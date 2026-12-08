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


def load(db, tmp_path, name, raw, mode="auto", cycle=None):
    p = tmp_path / name
    p.write_bytes(raw)
    return m.load_file(db, name, p, mode, cycle, lambda _: None)


def five_key_rows(*rows):
    head = ["5 Key", "Network", "PT", "PC", "UOM", "Incoterm", "Buyer", "GLI Code", "Description",
            "Net Productivity Level 1", "Net Productivity Level 2", "BU", "Country", "Site", "Site Code", "Supplier",
            "GLI Classification", "Incoterm Code", "OC", "Check"]
    return book({"5 Key - New": [head, *rows]})


def test_five_key_workbook(db, tmp_path):
    assert load(db, tmp_path, "5key.xlsx", FIVE_KEY) == ["gli", "five_key"]       # Sheet 1 and Mapping are skipped
    p = db.page("five_key")
    assert p["total"] == 2                                                         # the 'All' total row is skipped
    r = p["rows"][0]
    assert r["key"] == K1 and r["gli_code"] == "100001_S" and r["site_code"] == "STX001" and r["oc"] == "EUR"
    assert r["net_productivity_l1"] == "Region A" and r["net_productivity_l2"] == "Cluster A1"
    assert {x["buyer"] for x in p["rows"]} == {"Buyer 1", "Buyer 2"}               # no e-mail addresses stored
    assert db.page("five_key", q="palm")["total"] == 1


def test_five_key_creates_missing_masters_but_never_overwrites(db, tmp_path):
    load(db, tmp_path, "site.xlsx", SITE)                       # STX001 / STX002 with their proper names
    load(db, tmp_path, "5key.xlsx", FIVE_KEY)                   # GLI 100002_S is not in its GLI Master sheet
    gli = {r["gli_code"]: r for r in db.page("gli")["rows"]}
    assert gli["100001_S"]["interspec_code"] == "100000000001"   # from the GLI Master sheet
    assert gli["100002_S"]["network"] == "Fats" and gli["100002_S"]["pc"] == "Palm - EU"   # created from the 5 Key rows
    new = five_key_rows(["300003_S-STX009-Tonnes-DDP-EUR", "Dairy", "Milk", "Whey - EU", "Tonnes", "DDP", "b@example.com",
                         "300003_S", "whey", "Region C", "Cluster C1", "Region C", "Country C", "Site 9", "STX009", None,
                         "TOP GLI", "DDP", "EUR", None],
                        [K1, "Dairy", "Milk", "Skim - EU", "Tonnes", "DDP", "a@example.com", "100001_S", "skim powder",
                         "Region A", "Cluster A1", "Region A", "Country A", "Renamed site", "STX001", None, "TOP GLI", "DDP", "EUR", None])
    load(db, tmp_path, "5key-inc.xlsx", new, mode="incremental")
    sites = {r["site_code"]: r for r in db.page("site")["rows"]}
    assert sites["STX009"]["name"] == "Site 9" and sites["STX009"]["country"] == "Country C"     # added
    assert sites["STX001"]["name"] == "Site 1"                                                  # not overwritten
    assert db.page("five_key")["total"] == 3                    # incremental: K2 kept, K1 updated, one key added
    assert db.page("gli", q="300003_S")["total"] == 1


def test_full_load_replaces_master(db, tmp_path):
    load(db, tmp_path, "5key.xlsx", FIVE_KEY)
    one = five_key_rows([K1, "Dairy", "Milk", "Skim - EU", "Tonnes", "DDP", "a@example.com", "100001_S", "skim powder",
                         "Region A", "Cluster A1", "Region A", "Country A", "Site 1", "STX001", None, "TOP GLI", "DDP", "EUR", None])
    load(db, tmp_path, "5key-full.xlsx", one, mode="full")
    assert db.page("five_key")["total"] == 1


def test_transaction_data_is_loaded_per_cycle(db, tmp_path):
    with pytest.raises(m.LoadError, match="no open cycle"):
        load(db, tmp_path, "actual.xlsx", ACTUAL)
    load(db, tmp_path, "actual.xlsx", ACTUAL, cycle="Oct-26")
    load(db, tmp_path, "actual.xlsx", ACTUAL, cycle="Aug-26")
    a = db.page("actuals", cycle="Oct-26")["rows"]
    assert a == [{"cycle": "Oct-26", "key": K1, "quarter": "FY25-Q1", "volume": 2.0, "oc_price": 10.0, "oc_spend": 20.0,
                  "eur_price": 10.0, "eur_spend": 20.0}]                              # all-zero rows are not stored
    t = {x["name"]: x for x in db.tables()}
    assert t["actuals"]["rows"] == 2 and t["actuals"]["by_cycle"] == {"Aug-26": 1, "Oct-26": 1}
    # CPE names its cycle in the file: it must match the cycle picked
    with pytest.raises(m.LoadError, match="current cycle is Aug-26"):
        load(db, tmp_path, "cpe.xlsx", CPE, cycle="Aug-26")
    load(db, tmp_path, "cpe.xlsx", CPE, cycle="Oct-26")
    assert {(x["key"], x["quarter"], x["cpe_price_oc"]) for x in db.page("cpe")["rows"]} == {
        (K1, "FY26-Q4", 11.5), (K2, "FY27-Q1", 3.25)}


def test_incremental_transaction_load(db, tmp_path):
    load(db, tmp_path, "cpe.xlsx", CPE, cycle="Oct-26")
    upd = book({"Sheet 1": [["Oct 26 Cycle", "OC Price", None, None, None, None, None, None],
                            ["", "Network", "PT", "PC", "Description", "Country", "Q4 FY26", "Q1 FY27"],
                            [K1, "Dairy", "Milk", "Skim - EU", "skim powder", "Country A", 0, 12.0]]})
    load(db, tmp_path, "cpe-upd.xlsx", upd, mode="incremental", cycle="Oct-26")
    rows = {(x["key"], x["quarter"]): x["cpe_price_oc"] for x in db.page("cpe")["rows"]}
    assert rows == {(K1, "FY27-Q1"): 12.0, (K2, "FY27-Q1"): 3.25}        # K1 replaced as a whole, K2 kept
    load(db, tmp_path, "cpe-full.xlsx", upd, mode="full", cycle="Oct-26")
    assert db.page("cpe")["total"] == 1


RATES = book({"Sheet 1": [["", "", "", "Q1 FY25", "Q2 FY25", "FY25"],
                          *[[f"{c} Cycle", ccy, rt, *v, 0] for c in ("Aug 26", "Oct 26") for ccy, rt, v in (
                              ("EUR", "AVG EUR", (1, 1)), ("EUR", "END EUR", (1, 1)),
                              ("USD", "AVG EUR", (1.1, 1.2)), ("USD", "END EUR", (1.05, 1.15)), ("USD", "AVG USD", (1, 1)),
                              ("GBP", "AVG EUR", (0.85, 0.8)), ("GBP", "END EUR", (0.86, 0.9)))]]})
SITE_CCY = book({"Sheet 1": [["", "Site Code", "Name", "Country", "BU", "Currency"], ["Site 1", "STX001", "Site 1", "Country A", "Region A", ""],
                             ["Site 2", "STX002", "Site 2", "Country B", "Region B", "GBP"]]})


def test_rates_at_5_key_are_calculated(db, tmp_path):
    with pytest.raises(m.LoadError, match="no open cycle"):
        load(db, tmp_path, "rates.xlsx", RATES)
    with pytest.raises(m.LoadError, match="no rates for the current cycle, Dec-26"):
        load(db, tmp_path, "rates.xlsx", RATES, cycle="Dec-26")
    load(db, tmp_path, "5key.xlsx", FIVE_KEY)
    load(db, tmp_path, "site.xlsx", SITE_CCY)                         # K2's site uses GBP; K1's site has none: LC = OC
    assert load(db, tmp_path, "rates.xlsx", RATES, cycle="Oct-26") == ["fx_currency"]
    assert db.page("fx_currency", cycle="Oct-26")["total"] == 14 and db.page("fx_currency", cycle="Aug-26")["total"] == 0
    m.recalc_fx(db, lambda _: None)
    r = {(x["key"], x["rate_type"]): x for x in db.page("fx_key", cycle="Oct-26")["rows"]}
    assert r[(K1, "oc_to_eur")]["FY25-Q1"] == 1 and r[(K1, "end_rate_to_lc")]["FY25-Q2"] == 1
    assert r[(K2, "end_rate_to_lc")]["FY25-Q1"] == pytest.approx(0.86 / 1.05)           # END EUR[LC] / END EUR[OC]
    assert r[(K2, "lc_to_eur")]["FY25-Q2"] == pytest.approx(1 / 0.8)                     # 1 / AVG EUR[LC]
    assert r[(K2, "oc_to_eur")]["FY25-Q1"] == pytest.approx(0.86 / 1.05 / 0.85)
    assert r[(K2, "oc_to_eur_no_triangulation")]["FY25-Q2"] == pytest.approx(1 / 1.2)   # 1 / AVG EUR[OC]
    assert {x["name"]: x for x in db.tables()}["fx_key"]["by_cycle"] == {"Oct-26": 2}


def test_rates_file_at_5_key_level_is_skipped(db, tmp_path):
    log = []
    p = tmp_path / "fx.xlsx"
    p.write_bytes(FX)
    assert m.load_file(db, "fx.xlsx", p, cycle="Oct-26", say=log.append) == ["skipped"]
    assert "calculated" in log[-1] and db.page("fx_key")["total"] == 0


def test_country_gives_the_local_currency(db, tmp_path):
    from app.currencies import currency_of
    assert currency_of("Germany") == "EUR" and currency_of(" india ") == "INR" and currency_of("Country A") is None


def test_unknown_workbook_is_refused(db, tmp_path):
    with pytest.raises(m.LoadError, match="no sheet looks like"):
        load(db, tmp_path, "x.xlsx", book({"Sheet": [["a", "b"], [1, 2]]}))


def test_old_layout_is_rebuilt(tmp_path):
    import sqlite3
    con = sqlite3.connect(tmp_path / "old.sqlite")
    con.execute("CREATE TABLE md_meta (version integer)")
    con.execute("INSERT INTO md_meta VALUES (1)")
    con.execute("CREATE TABLE md_actuals (key text)")
    con.commit()
    con.close()
    db = m.MasterDB(path=tmp_path / "old.sqlite")
    assert "cycle" in [r[1] for r in db._q("PRAGMA table_info(md_actuals)")]


def test_first_layout_without_version_is_rebuilt(tmp_path):
    import sqlite3
    con = sqlite3.connect(tmp_path / "v1.sqlite")             # the first layout had no md_meta table
    con.execute("CREATE TABLE md_tables (name text PRIMARY KEY, rows integer, source text, loaded_at text)")
    con.execute("CREATE TABLE md_actuals (key text, quarter text)")
    con.commit()
    con.close()
    db = m.MasterDB(path=tmp_path / "v1.sqlite")
    assert "cycle" in [r[1] for r in db._q("PRAGMA table_info(md_actuals)")]
    assert db.checks() and db.tables()


def test_load_through_the_api():
    os.environ["MCB_STORE"] = "memory"
    from fastapi.testclient import TestClient
    from app.main import app
    c = TestClient(app)
    r = c.post("/api/master/import", files=[("files", ("site.xlsx", SITE)), ("files", ("cpe.xlsx", CPE))],
               data={"mode": "full", "cycle": "Oct-26"})
    assert r.status_code == 200, r.text
    for _ in range(100):
        j = c.get("/api/master/job").json()
        if not j["running"]:
            break
        time.sleep(0.1)
    assert j["error"] is None, j
    ov = c.get("/api/master").json()
    t = {x["name"]: x["rows"] for x in ov["tables"]}
    assert t["site"] == 2 and t["cpe"] == 2 and "Oct-26" in ov["cycles"]
    assert c.get("/api/master/cpe?limit=1&cycle=Oct-26").json()["total"] == 2
    assert c.get("/api/master/cpe?cycle=Aug-26").json()["total"] == 0
    assert c.get("/api/master/fx_rates").status_code == 404
    d = c.get("/api/download/master/site?format=xlsx")
    assert d.status_code == 200 and d.content[:2] == b"PK"
    assert c.post("/api/master/import", files=[("files", ("a.csv", b"x"))]).status_code == 400


def test_rate_check_is_per_cycle(db, tmp_path):
    load(db, tmp_path, "5key.xlsx", FIVE_KEY)
    load(db, tmp_path, "actual.xlsx", ACTUAL, cycle="Oct-26")
    load(db, tmp_path, "rates.xlsx", RATES, cycle="Aug-26")              # rates only for another cycle
    m.recalc_fx(db, lambda _: None)
    rate = lambda: next(c for c in db.checks() if "exchange rates" in c["title"])  # noqa: E731
    assert rate()["status"] == "issue" and rate()["examples"] == [f"Oct-26: {K1}"]
    load(db, tmp_path, "rates.xlsx", RATES, cycle="Oct-26")
    m.recalc_fx(db, lambda _: None)
    assert rate()["status"] == "ok"


def test_reads_do_not_wait_for_a_load(db, tmp_path):
    import threading
    load(db, tmp_path, "5key.xlsx", FIVE_KEY)
    got = []
    with db.tx():                                                    # a load holding the write connection
        t = threading.Thread(target=lambda: got.append(db.page("five_key")["total"]))
        t.start()
        t.join(timeout=5)
    assert got == [2]


def key_row(i):
    return [f"{i}_S-STX001-Tonnes-DDP-EUR", "Dairy", "Milk", "Skim - EU", "Tonnes", "DDP", "a@example.com", f"{i}_S", "skim",
            "Region A", "Cluster A1", "Region A", "Country A", "Site 1", "STX001", None, "TOP GLI", "DDP", "EUR", None]


def test_the_app_decides_full_or_update(db, tmp_path):
    log = []
    run = lambda name, raw: m.load_file(db, name, (tmp_path / name).write_bytes(raw) and tmp_path / name, say=log.append)  # noqa: E731
    run("a.xlsx", five_key_rows(*[key_row(i) for i in range(40)]))
    assert db.page("five_key")["total"] == 40 and "first load" in log[-1]
    run("b.xlsx", five_key_rows(*[key_row(i) for i in range(5)], key_row(99)))       # a few changes: an update
    assert db.page("five_key")["total"] == 41 and "update" in log[-1] and "1 new" in log[-1]
    run("c.xlsx", five_key_rows(*[key_row(i) for i in range(1, 41)]))                # the whole extract again: full
    assert db.page("five_key")["total"] == 40 and "full load" in log[-1] and "2 not in the file were removed" in log[-1]
    assert db.page("five_key", q="99_S")["total"] == 0 and db.page("five_key", q="40_S")["total"] == 1


def test_api_loads_transaction_data_into_the_current_cycle():
    os.environ["MCB_STORE"] = "memory"
    from fastapi.testclient import TestClient
    from app.main import app, current_cycle
    c = TestClient(app)
    cur = c.get("/api/master").json()["current_cycle"]
    assert cur and cur == current_cycle()
    assert c.post("/api/master/import", files=[("files", ("actual.xlsx", ACTUAL))]).status_code == 200
    for _ in range(100):
        j = c.get("/api/master/job").json()
        if not j["running"]:
            break
        time.sleep(0.1)
    assert j["error"] is None, j
    assert c.get(f"/api/master/actuals?cycle={cur}").json()["total"] == 1


def test_forecast_volume_in_both_layouts(db, tmp_path):
    with_row = book({"Sheet 1": [["", "Volume", "Volume", "Volume"], ["", "Q1 FY26", "Q2 FY26", "FY26"],
                                 [K1, 5, 0, 5], [K2, 1.5, 2, 3.5], ["All", 6.5, 2, 8.5]]})
    with pytest.raises(m.LoadError, match="no open cycle"):
        load(db, tmp_path, "vol.xlsx", with_row)
    assert load(db, tmp_path, "vol.xlsx", with_row, cycle="Oct-26") == ["volume"]
    rows = {(x["key"], x["quarter"]): x["volume"] for x in db.page("volume", cycle="Oct-26")["rows"]}
    assert rows == {(K1, "FY26-Q1"): 5, (K2, "FY26-Q1"): 1.5, (K2, "FY26-Q2"): 2}     # zeros, years and totals left out
    flat = book({"Sheet 1": [["5 Key", "Q1 FY26", "Q2 FY26"], [K2, 0, 0]]})          # only K2, now all zero
    assert load(db, tmp_path, "forecast volume.xlsx", flat, cycle="Oct-26") == ["volume"]
    assert {x["key"] for x in db.page("volume", cycle="Oct-26")["rows"]} == {K1}      # an update: K1 kept, K2 cleared


def test_forecast_volume_cycle_template(db, tmp_path):
    tpl = book({"Sheet 1": [["Oct 26 Cycle", "Final Volume", None, None, None, None, None, None],
                            ["", "Network", "PT", "PC", "Description", "Country", "Q4 FY26", "Q1 FY27"],
                            [K1, "Dairy", "Milk", "Skim - EU", "skim powder", "Country A", 10, 0],
                            [K2, "Fats", "Oils", "Palm - EU", "palm blend", "Country B", 0, 4.5]]})
    with pytest.raises(m.LoadError, match="current cycle is Aug-26"):
        load(db, tmp_path, "vol.xlsx", tpl, cycle="Aug-26")
    assert load(db, tmp_path, "vol.xlsx", tpl, cycle="Oct-26") == ["volume"]
    assert {(x["key"], x["quarter"], x["volume"]) for x in db.page("volume")["rows"]} == {
        (K1, "FY26-Q4", 10), (K2, "FY27-Q1", 4.5)}
