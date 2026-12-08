"""Planning workspace: cycle workflow, file loads, planner edits, price validation and audit (made-up demo data)."""

from __future__ import annotations

import pandas as pd
import pytest

from app import workspace
from app.service import DataError
from app.workspace import Denied, FileStore, MemoryStore, Workspace


@pytest.fixture(scope="module")
def base():
    return Workspace(MemoryStore())


@pytest.fixture(autouse=True)
def roles_on(monkeypatch):
    """Role checks are off in the app for now; these tests keep the rules working for when sign-in arrives."""
    monkeypatch.setattr(workspace, "ENFORCE_ROLES", True)


def test_roles_off_lets_anyone_edit(w, monkeypatch):
    monkeypatch.setattr(workspace, "ENFORCE_ROLES", False)
    row = {"cycle": "Oct-26", "feedstock": "Industrial CO2", "quarter": "FY27-Q1", "qoq": "0.03"}
    w.upsert("commodity_buyer_input", row, "why", "x", "viewer")
    w.act("Oct-26", "lock", "x", "viewer")
    assert w.state_of("Oct-26") == "locked"


@pytest.fixture
def w(base):
    """A fresh copy of the seeded workspace (seeding runs the model, so it is done once)."""
    s = MemoryStore()
    s.tables = dict(base.store.tables)
    s.docs = {k: base.store.read_doc(k, None) for k in base.store.docs}
    return Workspace(s)


def _price(w, key, q, cycle="Oct-26"):
    r = w.dataset().rows
    return float(r[(r.cycle == cycle) & (r.key == key) & (r.quarter == q)]["forecast_price"].iloc[0])


def test_seeded_states(w):
    st = {c["cycle"]: c["state"] for c in w.info()["cycles"]}
    assert st == {"Nov-25": "closed", "Feb-26": "closed", "Aug-26": "closed", "Oct-26": "open"}
    assert w.dataset().is_demo


def test_buyer_edit_recalculates_and_is_audited(w):
    ov = w.tables["overrides"].iloc[0]
    before = _price(w, ov["key"], ov["quarter"])
    w.upsert("overrides", {"cycle": "Oct-26", "key": ov["key"], "quarter": ov["quarter"],
                           "override_price_oc": str(float(ov["override_price_oc"]) * 1.5)}, "supplier letter", "ann", "buyer")
    assert _price(w, ov["key"], ov["quarter"]) == pytest.approx(before * 1.5)
    a = w.audit()[0]
    assert a["action"] == "edit" and a["user"] == "ann" and a["reason"] == "supplier letter"
    assert a["changes"]["override_price_oc"]["old"] == ov["override_price_oc"]


def test_edit_rules(w):
    row = {"cycle": "Oct-26", "feedstock": "Industrial CO2", "quarter": "FY27-Q1", "qoq": "0.03"}
    with pytest.raises(Denied):
        w.upsert("commodity_buyer_input", row, "why", "x", "viewer")
    with pytest.raises(DataError, match="reason"):
        w.upsert("commodity_buyer_input", row, " ", "x", "buyer")
    with pytest.raises(DataError, match="not a number"):
        w.upsert("commodity_buyer_input", {**row, "qoq": "abc"}, "why", "x", "buyer")
    with pytest.raises(Denied, match="Closed"):
        w.upsert("commodity_buyer_input", {**row, "cycle": "Aug-26"}, "why", "x", "buyer")
    w.upsert("commodity_buyer_input", row, "why", "x", "buyer")
    w.delete_row("commodity_buyer_input", row, "typo", "x", "buyer")
    assert w.audit()[0]["action"] == "delete_row"


def test_load_preview_and_accept(w):
    fv = w.tables["forecast_volume"]
    mine = fv[fv.cycle == "Oct-26"].copy()
    mine.loc[mine.index[0], "forecast_volume"] = "123"
    mine = mine.iloc[:-1]
    raw = mine.to_csv(index=False).encode()
    # Oct-26 is open: the preview shows the changes and the load is accepted
    p = w.preview("forecast_volume", "fv.csv", raw, "dan", "data")
    assert p["counts"]["changed"] == 1 and p["counts"]["removed"] == 1 and p["error_count"] == 0
    w.accept(p["id"], "dan", "data")
    # Aug-26 is closed: a load into it is shown with the reason and refused
    aug = fv[fv.cycle == "Aug-26"].copy()
    aug.loc[aug.index[0], "forecast_volume"] = "123"
    p = w.preview("forecast_volume", "fv.csv", aug.to_csv(index=False).encode(), "dan", "data")
    assert p["error_count"] >= 1
    with pytest.raises(DataError):
        w.accept(p["id"], "dan", "data")
    # bad file: unknown key and a text volume
    bad = mine.head(2).copy()
    bad.loc[bad.index[0], "key"] = "NOPE"
    bad.loc[bad.index[1], "forecast_volume"] = "lots"
    errs = w.preview("forecast_volume", "bad.csv", bad.to_csv(index=False).encode(), "dan", "data")["errors"]
    assert any("not a number" in e for e in errs) and any("key not in" in e for e in errs)
    with pytest.raises(DataError, match="missing columns"):
        w.preview("forecast_volume", "x.csv", b"cycle,key\nOct-26,A\n", "dan", "data")
    with pytest.raises(Denied):
        w.preview("forecast_volume", "fv.csv", raw, "ann", "buyer")
    # master data loads any time
    k = w.tables["gli_parameters"].copy()
    k.loc[k.index[0], "percentage"] = "0.75"
    p = w.preview("gli_parameters", "g.csv", k.to_csv(index=False).encode(), "mo", "admin")
    assert p["counts"] == {"added": 0, "changed": 1, "removed": 0, "unchanged": len(k) - 1, "rows": len(k)}
    w.accept(p["id"], "mo", "admin")
    assert w.tables["gli_parameters"].iloc[0]["percentage"] == "0.75"
    assert w.audit()[0]["action"] == "load"


def test_price_validation_and_lock(w):
    # the switch is on for Oct-26: prices outside the limits are listed (read-only) and left out of the bridge
    out = w.flags("Oct-26")
    assert out["validation_on"] and out["flags"]
    assert all(f["coc_outlier"] or f["nmci_outlier"] for f in out["flags"])
    assert w.dataset().rows.query("cycle == 'Oct-26'").price_validation.sum() > 0
    f0 = out["flags"][0]
    with pytest.raises(Denied):
        w.act("Oct-26", "lock", "b", "buyer")
    w.act("Oct-26", "lock", "fp", "fpa")
    with pytest.raises(Denied):
        w.upsert("overrides", {"cycle": "Oct-26", "key": f0["key"], "quarter": f0["quarter"], "override_price_oc": "1"}, "x", "b", "buyer")
    w.act("Oct-26", "unlock", "fp", "fpa")
    w.upsert("overrides", {"cycle": "Oct-26", "key": f0["key"], "quarter": f0["quarter"], "override_price_oc": "1"}, "x", "b", "buyer")
    w.act("Oct-26", "lock", "fp", "fpa")
    w.act("Oct-26", "close", "fp", "fpa")
    assert w.state_of("Oct-26") == "closed"
    frozen = _price(w, f0["key"], f0["quarter"])
    k = w.tables["gli_parameters"].copy()
    k["percentage"] = "0.5"
    w.accept(w.preview("gli_parameters", "g.csv", k.to_csv(index=False).encode(), "mo", "admin")["id"], "mo", "admin")
    assert _price(w, f0["key"], f0["quarter"]) == frozen              # closed cycle keeps its frozen numbers


def test_old_stages_read_as_open(w):
    cs = w.store.read_doc("cycle_state", {})
    cs["Oct-26"]["state"] = "validation"
    w.store.write_doc("cycle_state", cs)
    assert w.state_of("Oct-26") == "open"


def test_new_cycle_needs_data_before_calculation(w):
    with pytest.raises(Denied):
        w.new_cycle("Dec-26", "2026-12", 7, None, "b", "buyer")
    out = w.new_cycle("Dec-26", "2026-12", 7, "Oct-26", "fp", "fpa")
    assert out["copied"]["commodity_buyer_input"] > 0
    assert w.state_of("Dec-26") == "open" and "Dec-26" not in w.dataset().cycles
    with pytest.raises(DataError, match="no data yet"):
        w.act("Dec-26", "lock", "fp", "fpa")
    for n in ("forecast_volume", "fx", "commodity_prices"):
        df = w.tables[n]
        p = w.preview(n, f"{n}.csv", df[df.cycle == "Oct-26"].assign(cycle="Dec-26").to_csv(index=False).encode(), "d", "admin")
        assert p["counts"]["added"] == p["counts"]["rows"] and not p["errors"], p["errors"]
        w.accept(p["id"], "d", "admin")
    assert "Dec-26" in w.dataset().cycles                              # calculated as soon as its data is in


def test_file_store_round_trip(tmp_path, base):
    s = FileStore(tmp_path)
    s.tables = dict(base.store.tables)
    for n, t in s.tables.items():
        s.write_table(n, pd.read_csv(__import__("io").StringIO(t), dtype=str, keep_default_na=False))
    s.write_doc("cycle_state", base.store.read_doc("cycle_state", {}))
    s.write_doc("meta", base.store.read_doc("meta", {}))
    w1 = Workspace(s)
    w1.act("Oct-26", "lock", "fp", "fpa")
    w2 = Workspace(FileStore(tmp_path))
    assert w2.state_of("Oct-26") == "locked" and w2.audit()[0]["action"] == "cycle"
