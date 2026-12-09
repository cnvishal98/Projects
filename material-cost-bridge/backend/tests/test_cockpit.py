"""Buyer input at 5 Key level: price precedence, exceptions, overrides and file uploads (made-up values only)."""

from __future__ import annotations

import os

import pytest

from app import master as m
from app.cockpit import Cockpit, InputError

K1, K2, K3 = "G1-S1-KG-DDP-EUR", "G2-S1-KG-FCA-USD", "G3-S2-PC-FCA-EUR"


def key(k, buyer, cls):
    g, s, u, inc, oc = k.split("-")
    return (k, g, s, u, inc, oc, f"desc {g}", "Net A", "PT A", "PC A", inc, buyer, "", "", "BU", "Country A",
            f"Site {s}", "Supplier 1", cls)


@pytest.fixture
def ck(tmp_path):
    db = m.MasterDB(path=tmp_path / "master.sqlite")
    db.write("five_key", [key(K1, "Buyer 1", "TOP GLI"), key(K2, "Buyer 2", "TAIL GLI"), key(K3, "Buyer 1", "TOP GLI")],
             "t", "full")
    # Aug-26: actuals to FY26-Q2; Oct-26: actuals to FY26-Q3
    db.write("actuals", [("Aug-26", K1, "FY26-Q2", 10, 5.0, 50, 5.0, 50)], "t", "full", "Aug-26")
    db.write("cpe", [("Aug-26", K2, "FY26-Q4", 2.0)], "t", "full", "Aug-26")
    db.write("actuals", [("Oct-26", K1, "FY26-Q2", 10, 5.0, 50, 5.0, 50),
                         ("Oct-26", K1, "FY26-Q3", 10, 6.0, 60, 6.0, 60)], "t", "full", "Oct-26")
    db.write("cpe", [("Oct-26", K1, "FY27-Q1", 9.0)], "t", "full", "Oct-26")
    return Cockpit(db)


def test_quarters_and_precedence(ck):
    v = ck.view("Oct-26")
    assert v["actualised"] == ["FY26-Q2", "FY26-Q3"]
    assert v["forecast"] == ["FY26-Q4", "FY27-Q1", "FY27-Q2", "FY27-Q3", "FY27-Q4"]
    rows = {r["key"]: r for r in v["rows"]}
    r1 = rows[K1]
    # Aug-26 forecast FY26-Q4 at 5.0 (its last actual); the previous cycle's price comes before the last actual
    assert r1["src"] == ["Actual", "Actual", "Previous cycle", "CPE", "Previous cycle", "Previous cycle", "Previous cycle"]
    assert r1["price"] == [5.0, 6.0, 5.0, 9.0, 5.0, 5.0, 5.0]
    # K2 has no actuals in Oct-26; the Aug-26 CPE for FY26-Q4 carries over as the previous cycle's price
    r2 = rows[K2]
    assert r2["src"][2] == "Previous cycle" and r2["price"][2] == 2.0
    assert r2["src"][3:] == ["Previous cycle"] * 4
    assert rows[K3]["src"][2:] == ["Missing"] * 5 and "missing" in rows[K3]["flags"]
    assert v["previous_cycle"] == "Aug-26"


def test_exceptions_and_kpis(ck):
    v = ck.view("Oct-26", qoq_limit=0.2)
    r1 = next(r for r in v["rows"] if r["key"] == K1)
    assert "qoq" in r1["flags"]                      # 5 -> 9 is +80 %
    k = {x["name"]: x["lines"] for x in v["kpis"]}
    assert k["Total lines"] == 3 and k["Top lines"] == 2 and k["Tail lines"] == 1
    assert k["Recent actual volume"] == 1 and k["No recent actual volume"] == 2 and k["Missing price"] == 1
    # FY27-Q1: Aug-26 had 5.0 (carried), Oct-26 has the CPE 9.0: +80 %
    assert "coc" in r1["flags"]
    assert ck.view("Oct-26", coc_limit=0.9)["kpis"][6]["lines"] == 0


def test_filters_and_paging(ck):
    v = ck.view("Oct-26", filters={"buyer": "Buyer 1"})
    assert v["total"] == 2 and {r["key"] for r in v["rows"]} == {K1, K3}
    assert v["options"]["buyer"] == ["Buyer 1", "Buyer 2"]
    assert ck.view("Oct-26", exception="missing")["total"] == 1
    assert ck.view("Oct-26", source="CPE")["total"] == 1
    assert ck.view("Oct-26", q="g2")["rows"][0]["key"] == K2
    assert len(ck.view("Oct-26", limit=1)["rows"]) == 1


def test_overrides_win_and_can_be_removed(ck):
    ch = ck.save_overrides("Oct-26", [{"key": K3, "quarter": "FY27-Q2", "price": "1,5"}], "supplier letter", "Ann")
    assert ch == [{"key": K3, "quarter": "FY27-Q2", "old": None, "new": 1.5}]
    r3 = next(r for r in ck.view("Oct-26")["rows"] if r["key"] == K3)
    assert r3["src"][2:] == ["Missing", "Missing", "Override", "Previous quarter", "Previous quarter"]
    assert r3["price"][4:] == [1.5, 1.5, 1.5] and "override" in r3["flags"]
    # same value again: nothing changes; empty: removed
    assert ck.save_overrides("Oct-26", [{"key": K3, "quarter": "FY27-Q2", "price": 1.5}], "x", "Ann") == []
    ck.save_overrides("Oct-26", [{"key": K3, "quarter": "FY27-Q2", "price": ""}], "back", "Ann")
    assert "override" not in next(r for r in ck.view("Oct-26")["rows"] if r["key"] == K3)["flags"]


def test_override_errors(ck):
    with pytest.raises(InputError, match="reason"):
        ck.save_overrides("Oct-26", [{"key": K1, "quarter": "FY27-Q1", "price": 1}], " ", "Ann")
    with pytest.raises(InputError, match="not a forecast quarter"):
        ck.save_overrides("Oct-26", [{"key": K1, "quarter": "FY26-Q3", "price": 1}], "r", "Ann")
    with pytest.raises(InputError, match="not in the 5 Key master"):
        ck.save_overrides("Oct-26", [{"key": "nope", "quarter": "FY27-Q1", "price": 1}], "r", "Ann")
    with pytest.raises(InputError, match="above zero"):
        ck.save_overrides("Oct-26", [{"key": K1, "quarter": "FY27-Q1", "price": -1}], "r", "Ann")


def test_upload_long_and_wide(ck):
    long = f"5 Key\tQuarter\tOverride price\n{K1}\tQ2 FY27\t7,25\n".encode()
    assert ck.parse_upload("Oct-26", "o.txt", long) == [{"key": K1, "quarter": "Q2 FY27", "price": "7,25", "_row": 2}]
    ck.save_overrides("Oct-26", ck.parse_upload("Oct-26", "o.txt", long), "file", "Ann")
    assert next(r for r in ck.view("Oct-26")["rows"] if r["key"] == K1)["price"][4] == 7.25
    head, rows = ck.export_rows("Oct-26")
    assert "FY27-Q2 Override price" in head and len(rows) == 3
    wide = ("5 Key,FY27-Q3 Forecast price,FY27-Q3 Override price\n" f"{K2},2,3.5\n").encode()
    assert ck.parse_upload("Oct-26", "w.csv", wide) == [{"key": K2, "quarter": "FY27-Q3", "price": "3.5", "_row": 2}]


def test_api(tmp_path, monkeypatch):
    monkeypatch.setenv("MCB_STORE", "memory")
    from fastapi.testclient import TestClient
    from app import main
    main._md.clear()
    db, _ = main.master()
    db.write("five_key", [key(K1, "Buyer 1", "TOP GLI")], "t", "full")
    db.write("actuals", [("Zzz-30", K1, "FY30-Q1", 1, 4.0, 4, 4.0, 4)], "t", "full", "Zzz-30")
    c = TestClient(main.app)
    assert c.get("/api/cockpit").json()["cycles"][0]["cycle"] == "Zzz-30"
    v = c.get("/api/cockpit/Zzz-30?buyer=Buyer%201").json()
    assert v["total"] == 1 and v["editable"]
    r = c.post("/api/cockpit/Zzz-30/overrides", json={"rows": [{"key": K1, "quarter": "FY30-Q2", "price": 5}],
                                                       "reason": "test"}, headers={"X-User": "Ann"})
    assert r.json()["changed"] == 1
    assert c.get("/api/audit").json()[0]["table"] == "override_price"
    assert c.get("/api/download/cockpit/Zzz-30?format=csv").status_code == 200
    up = c.post("/api/cockpit/Zzz-30/upload", files={"file": ("o.csv", f"5 Key,Quarter,Override price\n{K1},FY30-Q3,6\n")},
                data={"reason": "file"})
    assert up.json()["changed"] == 1
    assert c.get(f"/api/cockpit/Zzz-30/key?key={K1}").json()["overrides"][0]["by"] == "Ann"
    r = c.post("/api/cockpit/Zzz-30/review", json={"keys": [K1], "reviewed": True}, headers={"X-User": "Ann"})
    assert r.json()["changed"] == 1 and c.get("/api/audit").json()[0]["action"] == "review"
    # the Excel download loads straight back (it has an 'About' sheet before the data)
    import io
    from openpyxl import load_workbook
    r = c.get("/api/download/cockpit/Zzz-30?format=xlsx&edit=1")   # hosted Edit in Excel: same grid, editing notes
    assert "edit-in-excel" in r.headers["content-disposition"]
    assert "Bring back from Excel" in str([x.value for x in load_workbook(io.BytesIO(r.content)).worksheets[0]["B"]])
    wb = load_workbook(io.BytesIO(c.get("/api/download/cockpit/Zzz-30?format=xlsx").content))
    ws = wb["Buyer input"]
    col = [x.value for x in ws[1]].index("FY30-Q4 Override price") + 1
    ws.cell(row=2, column=col, value="8,5")
    buf = io.BytesIO()
    wb.save(buf)
    up = c.post("/api/cockpit/Zzz-30/upload", files={"file": ("b.xlsx", buf.getvalue())}, data={"reason": "file"})
    j = up.json()
    assert (j["changed"], j["read"], j["changes"][0]["new"]) == (1, 3, 8.5)
    p = c.post("/api/cockpit/Zzz-30/preview", json={"rows": [{"key": K1, "quarter": "FY30-Q4", "price": 9}]}).json()
    assert p["changes"] == 1 and p["keys"][0]["after"][-1] == 9.0
    cells = c.get("/api/cockpit/Zzz-30/cells?quarters=FY30-Q4&buyer=Buyer%201").json()
    assert cells["keys"][0]["price"] == [8.5]
    main._md.clear()


def test_money_coverage_missing_and_review(ck):
    db = ck.db
    # forecast volume: K1 in two quarters, K3 (no price) in one quarter -> missing with demand; K2 none
    db.write("volume", [("Oct-26", K1, "FY26-Q4", 10), ("Oct-26", K1, "FY27-Q1", 10), ("Oct-26", K3, "FY27-Q2", 4)],
             "t", "full", "Oct-26")
    v = ck.view("Oct-26")
    s = v["summary"]
    r1 = next(r for r in v["rows"] if r["key"] == K1)
    # K1 is EUR with actual spend = OC spend: rate 1. FY26-Q4 5.0 (previous cycle), FY27-Q1 9.0 (CPE)
    assert r1["fc_spend"] == 140.0
    assert r1["impact"] == (5 - 6) * 10 + (9 - 6) * 10        # against the latest actual price 6.0
    assert s["forecast_spend"] == 140.0
    assert s["coverage"] == {"priced": 2, "with_demand": 3, "pct": round(2 / 3, 4)}
    assert s["missing_demand"]["lines"] == 1 and s["missing_demand"]["not_valued"] == 1
    assert s["missing_nodemand"] == 0                           # K3 is missing in every quarter, with demand in one
    r3 = next(r for r in v["rows"] if r["key"] == K3)
    assert "missing_demand" in r3["flags"] and "pending" in r3["flags"]
    # an override fills K3's price: coverage complete, override impact 0 (nothing to compare with), reviewed
    ck.save_overrides("Oct-26", [{"key": K3, "quarter": "FY27-Q2", "price": 2}], "price list", "Ann")
    # override K1's CPE quarter: impact (8 - 9) x 10
    ck.save_overrides("Oct-26", [{"key": K1, "quarter": "FY27-Q1", "price": 8}], "deal", "Ann")
    s = ck.view("Oct-26")["summary"]
    assert s["override_impact"] == -10.0 and s["coverage"]["pct"] == 1.0 and s["missing_demand"]["lines"] == 0
    # review marks
    assert ck.set_review("Oct-26", [K2], True, "Ann") == [K2]
    r2 = next(r for r in ck.view("Oct-26")["rows"] if r["key"] == K2)
    assert "reviewed" in r2["flags"] and r2["reviewed_by"][0] == "Ann"
    assert ck.set_review("Oct-26", [K2], True, "Ann") == []
    ck.set_review("Oct-26", [K2], False, "Ann")
    assert ck.view("Oct-26", exception="reviewed")["total"] == 2    # K1 and K3 have overrides
    assert ck.view("Oct-26", sort="exposure")["rows"][0]["key"] in (K1, K2, K3)


def test_missing_exposure_ranked(ck):
    db = ck.db
    k4, k5 = "G4-S1-KG-DDP-EUR", "G5-S1-KG-DDP-EUR"
    db.write("five_key", [key(k4, "Buyer 1", "TOP GLI"), key(k5, "Buyer 1", "TAIL GLI")], "t", "incremental")
    # no actuals; a CPE price only from FY27-Q3: the earlier quarters are missing, valued at that CPE price
    db.write("cpe", [("Oct-26", k4, "FY27-Q3", 2.0), ("Oct-26", k5, "FY27-Q3", 50.0)], "t", "incremental", "Oct-26")
    db.write("volume", [("Oct-26", k4, "FY26-Q4", 100), ("Oct-26", k5, "FY26-Q4", 10), ("Oct-26", K2, "FY26-Q4", 1)],
             "t", "full", "Oct-26")
    v = ck.view("Oct-26", exception="missing_demand", sort="exposure")
    assert [r["key"] for r in v["rows"]] == [k5, k4, K3][:v["total"]]
    assert v["rows"][0]["exposure"] == 500.0 and v["rows"][1]["exposure"] == 200.0
    m = v["summary"]["missing_demand"]
    assert m["top"][0]["key"] == k5 and m["exposure"] == 700.0
    assert ck.view("Oct-26", exception="missing_nodemand")["total"] == 1      # K3: missing, no volume


def test_missing_valued_from_same_gli(ck):
    db = ck.db
    k6 = "G1-S9-KG-DDP-EUR"          # same GLI and unit as K1, no price of its own
    db.write("five_key", [key(k6, "Buyer 1", "TOP GLI")], "t", "incremental")
    db.write("volume", [("Oct-26", k6, "FY26-Q4", 5)], "t", "full", "Oct-26")
    r = next(r for r in ck.view("Oct-26", exception="missing_demand")["rows"] if r["key"] == k6)
    assert r["exposure_basis"] == "same GLI" and r["exposure"] == 30.0     # K1's latest EUR price 6.0 x 5


def test_key_level_qoq_coc(ck):
    r1 = next(r for r in ck.view("Oct-26")["rows"] if r["key"] == K1)
    # forecast 5, 9, 5, 5, 5 after the latest actual 6: largest move 5 -> 9; previous cycle 5 in every quarter
    assert r1["qoq_max"] == pytest.approx(0.8)
    assert r1["coc_pct"] == pytest.approx(29 / 25 - 1)
    assert r1["rate"][2:] == [1.0] * 5 and r1["fc_volume"] is None
    assert ck.view("Oct-26", sort="qoq")["rows"][0]["key"] == K1


def test_sort_turned_round(ck):
    keys = [r["key"] for r in ck.view("Oct-26", sort="key")["rows"]]
    assert keys == sorted(keys)
    assert [r["key"] for r in ck.view("Oct-26", sort="key_rev")["rows"]] == keys[::-1]
    assert ck.view("Oct-26", sort="qoq_rev")["rows"][-1]["key"] == K1


def test_preview_saves_nothing(ck):
    ck.db.write("volume", [("Oct-26", K1, "FY26-Q4", 10), ("Oct-26", K3, "FY27-Q3", 2)], "t", "full", "Oct-26")
    p = ck.preview("Oct-26", [{"key": K1, "quarter": "FY26-Q4", "price": "7"},
                              {"key": K3, "quarter": "FY27-Q2", "price": "1,5"},
                              {"key": K3, "quarter": "FY27-Q1", "price": ""},          # no override there: no change
                              {"key": "nope", "quarter": "FY27-Q1", "price": "1"},
                              {"key": K1, "quarter": "FY27-Q2", "price": "abc"}])
    assert p["changes"] == 2 and p["error_count"] == 2 and p["unchanged"] == 1
    k = {x["key"]: x for x in p["keys"]}
    assert k[K1]["before"][0] == 5.0 and k[K1]["after"][0] == 7.0 and k[K1]["edited"][0]
    assert k[K1]["spend_after"] - k[K1]["spend_before"] == 20.0
    # K3: the override carries forward into FY27-Q3 and FY27-Q4 (downstream), and fills a quarter with demand
    assert k[K3]["downstream"] == [False, False, False, True, True] and p["downstream"] == 2
    assert k[K3]["spend_q_after"][3] == 3.0 and p["totals"]["spend_after"] - p["totals"]["spend_before"] == 23.0
    # nothing saved
    r3 = next(r for r in ck.view("Oct-26")["rows"] if r["key"] == K3)
    assert r3["src"][2:] == ["Missing"] * 5


def test_override_history_and_cells(ck):
    for price, why in (("2", "first"), ("3", "second"), ("", "back")):
        ck.save_overrides("Oct-26", [{"key": K3, "quarter": "FY27-Q1", "price": price}], why, "Ann")
    h = ck.key_detail("Oct-26", K3)["history"]
    assert [(x["old"], x["new"], x["reason"]) for x in sorted(h, key=lambda x: x["reason"])] == [
        (3.0, None, "back"), (None, 2.0, "first"), (2.0, 3.0, "second")]
    c = ck.cells("Oct-26", ["FY27-Q1", "FY26-Q1"], filters={"buyer": "Buyer 1"})
    assert c["quarters"] == ["FY27-Q1"] and {x["key"]: x["price"] for x in c["keys"]} == {K1: [9.0], K3: [0.0]}
    with pytest.raises(InputError):
        ck.cells("Oct-26", ["FY27-Q1"], limit=1)


def test_price_origin_traced(ck):
    rows = {r["key"]: r for r in ck.view("Oct-26")["rows"]}
    o1 = rows[K1]["origin"][2:]
    # FY26-Q4 from Aug-26, where it was K1's last actual (FY26-Q2); FY27-Q1 the CPE of Oct-26
    assert o1[0] == ["Actual", "FY26-Q2", "Aug-26"] or o1[0] == ("Actual", "FY26-Q2", "Aug-26")
    assert tuple(o1[1]) == ("CPE", "FY27-Q1", "Oct-26")
    assert rows[K1]["latest_q"] == "FY26-Q3"
    # K2: Aug-26's CPE for FY26-Q4, carried forward in Aug-26 and then taken over as the previous cycle's price
    assert all(tuple(x) == ("CPE", "FY26-Q4", "Aug-26") for x in rows[K2]["origin"][2:])
    ck.save_overrides("Oct-26", [{"key": K3, "quarter": "FY27-Q2", "price": 2}], "x", "Ann")
    r3 = next(r for r in ck.view("Oct-26")["rows"] if r["key"] == K3)
    assert r3["origin"][2] is None and tuple(r3["origin"][6]) == ("Override", "FY27-Q2", "Oct-26")


def test_template_check_and_error_rows(ck):
    head, rows = ck.template_rows("Oct-26", filters={"buyer": "Buyer 1"})
    assert head[-1] == "Override price" and len(rows) == 2 * 5            # K1 and K3, five forecast quarters
    assert rows[1][6] == "FY27-Q1" and rows[1][7] == 9.0 and rows[1][8] == "CPE"
    ck.save_overrides("Oct-26", [{"key": K1, "quarter": "FY27-Q3", "price": 4}], "x", "Ann")
    # the filled template: empty = no change, 'remove' = back to calculated, errors carry the file row
    lines = ["\t".join(map(str, head))]
    fill = {("FY27-Q2", K1): "6,5", ("FY27-Q3", K1): "remove", ("FY27-Q4", K1): "abc", ("FY27-Q2", K3): "-1"}
    for r in rows:
        r = list(r)
        r[-1] = fill.get((r[6], r[0]), "")
        lines.append("\t".join(map(str, r)))
    lines.append(f"nope\t\t\t\t\t\tFY27-Q1\t\t\t\t\t2")
    parsed = ck.parse_upload("Oct-26", "t.txt", "\n".join(lines).encode())
    assert len(parsed) == 5
    p = ck.preview("Oct-26", parsed, max_errors=10_000, with_rows=True)
    assert p["changes"] == 2 and {(x["quarter"], x["price"]) for x in p["rows"]} == {("FY27-Q2", 6.5), ("FY27-Q3", "")}
    errs = {e["row"]: e for e in p["errors"]}
    assert set(errs) == {6, 9, 12} and errs[6]["value"] == "abc" and "Row 12" in errs[12]["error"]
    with pytest.raises(InputError, match="Row 6"):
        ck.save_overrides("Oct-26", parsed, "file", "Ann")
    # a download of the whole grid is not paged
    assert len(ck.export_rows("Oct-26", sort="key")[1]) == 3


def test_missing_data_is_none_and_zero_is_zero(ck):
    ck.db.write("volume", [("Oct-26", K1, "FY26-Q4", 0), ("Oct-26", K1, "FY27-Q1", 5)], "t", "full", "Oct-26")
    rows = {r["key"]: r for r in ck.view("Oct-26")["rows"]}
    r1, r3 = rows[K1], rows[K3]
    assert r1["vol"][2:4] == [0.0, 5] and r1["vol"][4] is None and r1["fc_volume"] == 5
    assert r3["fc_volume"] is None and r3["price"][:2] == [None, None] and r3["cpe"][3] is None
    assert r1["cpe"][3] == 9.0 and r1["status"] == "Recent actual volume" and r3["status"] == "No recent actual volume"
    assert rows[K3]["coc_pct"] is None


def test_edit_in_excel_picks_up_saves(ck, tmp_path):
    """The linked workbook: nothing until it is saved again; then only the override cells that changed, checked like an
    upload; a cleared cell takes the saved override off."""
    import io

    import pandas as pd
    from openpyxl import load_workbook

    from app import excel
    from app.excel_link import ExcelLink

    ck.save_overrides("Oct-26", [{"key": K1, "quarter": "FY27-Q2", "price": 7}], "seed", "Ann")
    head, rows = ck.export_rows("Oct-26")
    link = ExcelLink(tmp_path / "excel", open_files=False)
    out = link.start(ck, "Oct-26", excel.to_xlsx({"Buyer input": pd.DataFrame(rows, columns=head)}))
    path = tmp_path / "excel" / out["file"]
    assert link.changes(ck, "Oct-26") == {"active": True, "changed": False}

    bump = [0]

    def save(edit):
        bump[0] += 5
        wb = load_workbook(path)
        ws = wb["Buyer input"]
        cols = [x.value for x in ws[1]]
        r = {ws.cell(row=i, column=1).value: i for i in range(2, ws.max_row + 1)}
        edit(lambda k, h, v: setattr(ws.cell(row=r[k], column=cols.index(h) + 1), "value", v))
        buf = io.BytesIO()
        wb.save(buf)
        path.write_bytes(buf.getvalue())
        st = path.stat()
        os.utime(path, (st.st_atime, st.st_mtime + bump[0]))   # a later save, even on a coarse clock

    save(lambda put: put(K2, "FY27-Q3 Override price", 3.5))
    ch = link.changes(ck, "Oct-26")
    assert ch["changed"] and [(x["key"], x["quarter"], float(x["price"])) for x in ch["rows"]] == [(K2, "FY27-Q3", 3.5)]
    assert link.changes(ck, "Oct-26")["changed"] is False          # read once only
    save(lambda put: put(K1, "FY27-Q2 Override price", None))
    ch = link.changes(ck, "Oct-26")
    assert [(x["key"], x["quarter"], x["price"]) for x in ch["rows"]] == [(K1, "FY27-Q2", "")]
    link.stop("Oct-26")
    assert link.changes(ck, "Oct-26") == {"active": False}


def test_working_as_a_buyer(tmp_path, monkeypatch):
    """Working as a buyer: only that buyer's keys can change; a super user (no buyer) can change any key."""
    monkeypatch.setenv("MCB_STORE", "memory")
    from fastapi.testclient import TestClient
    from app import main
    main._md.clear()
    db, _ = main.master()
    db.write("five_key", [key(K1, "Buyer 1", "TOP GLI"), key(K2, "Buyer 2", "TAIL GLI")], "t", "full")
    db.write("actuals", [("Zzz-30", K1, "FY30-Q1", 1, 4.0, 4, 4.0, 4)], "t", "full", "Zzz-30")
    c = TestClient(main.app)
    assert c.get("/api/buyers").json()["buyers"] == ["Buyer 1", "Buyer 2"]
    row = lambda k: {"rows": [{"key": k, "quarter": "FY30-Q2", "price": 5}], "reason": "test"}  # noqa: E731
    r = c.post("/api/cockpit/Zzz-30/overrides", json=row(K2), headers={"X-User": "Ann", "X-Buyer": "Buyer 1"})
    assert r.status_code == 403 and "another buyer" in r.json()["detail"]
    r = c.post("/api/cockpit/Zzz-30/overrides", json=row(K1), headers={"X-User": "Ann", "X-Buyer": "Buyer 1"})
    assert r.json()["changed"] == 1 and c.get("/api/audit").json()[0]["user"] == "Ann (Buyer 1)"
    assert c.post("/api/cockpit/Zzz-30/review", json={"keys": [K2]}, headers={"X-Buyer": "Buyer 1"}).status_code == 403
    assert c.post("/api/cockpit/Zzz-30/overrides", json=row(K2), headers={"X-User": "Bo"}).json()["changed"] == 1
    main._md.clear()


def _snapshot_file(path, title, keys_prices, quarters=("Q4 FY26", "Q1 FY27")):
    from openpyxl import Workbook
    wb = Workbook()
    ws = wb.active
    ws.append([title, "Forecast price (OC)", None, "Forecast volume", None])
    ws.append(["5 Key", *quarters, *quarters])
    for k, p in keys_prices:
        ws.append([k, *p])
    ws.append(["All", 1, 1, 1, 1])
    wb.save(path)


def test_previous_cycle_snapshot_is_loaded_and_used(ck, tmp_path):
    f = tmp_path / "snap.xlsx"
    _snapshot_file(f, "Jun 26 Cycle | Snapshot", [(K3, [7.0, None, 100, 0])])
    assert m.load_file(ck.db, "snap.xlsx", f, cycle="Oct-26", say=lambda *_: None) == ["snapshot"]
    assert ck.db._q("SELECT cycle, key, quarter, price_oc, volume FROM md_snapshot") == [("Jun-26", K3, "FY26-Q4", 7.0, 100.0)]
    # Aug-26 is still the latest earlier cycle for Oct-26; a snapshot of Aug-26 replaces recalculating it
    assert ck.view("Oct-26")["previous_cycle"] == "Aug-26"
    _snapshot_file(f, "Aug 26 Cycle | Snapshot", [(K3, [7.0, 8.0, 100, 100]), (K1, [4.0, None, 1, 0])])
    m.load_file(ck.db, "snap.xlsx", f, cycle="Oct-26", say=lambda *_: None)
    rows = {r["key"]: r for r in ck.view("Oct-26")["rows"]}
    assert rows[K3]["src"][2:4] == ["Previous cycle", "Previous cycle"] and rows[K3]["price"][2:4] == [7.0, 8.0]
    assert rows[K1]["price"][2] == 4.0 and rows[K1]["origin"][2][0] == "Snapshot"
    assert rows[K2]["src"][2] == "Missing"            # not in the snapshot: the recalculated Aug-26 is not used any more
    # a snapshot must be of an earlier cycle, and must name it
    _snapshot_file(f, "Dec 26 Cycle | Snapshot", [(K3, [1, 1, 1, 1])])
    with pytest.raises(m.LoadError, match="earlier"):
        m.load_file(ck.db, "snap.xlsx", f, cycle="Oct-26", say=lambda *_: None)


def test_snapshot_sample_loads_back(ck, tmp_path):
    from app.cockpit import snapshot_sample
    snap, data = snapshot_sample(ck, "Oct-26")
    assert snap == "Aug-26"
    f = tmp_path / "sample.xlsx"
    f.write_bytes(data)
    m.load_file(ck.db, "sample.xlsx", f, cycle="Oct-26", say=lambda *_: None)
    keys = {r[0] for r in ck.db._q("SELECT key FROM md_snapshot WHERE cycle = 'Aug-26'")}
    assert K1 in keys and K3 not in keys             # K3 has no price, so it is not in the sample


def test_hosted_edit_in_excel_round_trip(ck):
    """Hosted Edit in Excel: the downloaded grid comes back through the upload check; existing overrides count as
    unchanged, an edited cell as one change, 'remove' takes an override off."""
    import io

    import pandas as pd
    from openpyxl import load_workbook

    from app import excel
    ck.save_overrides("Oct-26", [{"key": K1, "quarter": "FY27-Q2", "price": 7}], "seed", "Ann")
    head, rows = ck.export_rows("Oct-26")
    wb = load_workbook(io.BytesIO(excel.to_xlsx({"Buyer input": pd.DataFrame(rows, columns=head)})))
    ws = wb["Buyer input"]
    cols = [x.value for x in ws[1]]
    at = {ws.cell(row=i, column=1).value: i for i in range(2, ws.max_row + 1)}
    ws.cell(row=at[K2], column=cols.index("FY27-Q3 Override price") + 1, value=3.5)
    buf = io.BytesIO(); wb.save(buf)
    parsed = ck.parse_upload("Oct-26", "buyer-input-Oct-26-edit-in-excel.xlsx", buf.getvalue())
    p = ck.preview("Oct-26", parsed, with_rows=True)
    assert p["rows"] == [{"key": K2, "quarter": "FY27-Q3", "price": 3.5}] and p["unchanged"] == 1
    ws.cell(row=at[K1], column=cols.index("FY27-Q2 Override price") + 1, value="remove")
    buf = io.BytesIO(); wb.save(buf)
    p = ck.preview("Oct-26", ck.parse_upload("Oct-26", "e.xlsx", buf.getvalue()), with_rows=True)
    assert {"key": K1, "quarter": "FY27-Q2", "price": ""} in p["rows"]
