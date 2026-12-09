"""The calculation runs on the Data screen's tables (app/from_master.py), filled here from the made-up demo data."""

from __future__ import annotations

from pathlib import Path

import pandas as pd
import pytest

from app import from_master
from app.master import MasterDB
from app.service import Dataset
from engine import pipeline

DEMO = Path(__file__).resolve().parents[2] / "samples" / "beverages"
RATE = {"avg_eur": "AVG EUR", "end_eur": "END EUR", "avg_usd": "AVG USD", "end_usd": "END USD"}


def demo_master(tmp_path: Path) -> MasterDB:
    """A Data screen database holding the demo: 5 Keys, sites, GLIs and, per calculated cycle, its actuals, CPE,
    forecast volume and rates."""
    r = {n: pd.read_csv(DEMO / f"{n}.csv", dtype=str, keep_default_na=False) for n in
         ["keys", "actuals", "cpe_prices", "forecast_volume", "fx", "cycles"]}
    db = MasterDB(path=tmp_path / "master.sqlite")
    k = r["keys"]
    site_code = k["site"].str.split(" ").str[0]
    db.write("site", sorted({(s, n.partition(" ")[2], c, "", "") for s, n, c in zip(site_code, k["site"], k["country"])}), "test", "full")
    db.write("gli", sorted({(m, d.partition(" ")[2], "", "", "", mk, cat, "", "") for m, d, mk, cat in
                            zip(k["material_code"], k["material"], k["market"], k["category"])}), "test", "full")
    db.write("five_key", [(key, m, s, u, pt, oc, "", "", "", "", "", "", "", "", "", c, "", sup, "") for key, m, s, u, pt, oc, c, sup in
                          zip(k["key"], k["material_code"], site_code, k["uom"], k["payment_term"], k["oc"], k["country"], k["supplier"])],
             "test", "full")
    qs = sorted(set(r["actuals"]["quarter"]) | set(r["forecast_volume"]["quarter"]), key=from_master._qi)
    for _, c in r["cycles"].iterrows():
        if c["snapshot_only"] == "True":
            continue
        cyc, n = c["cycle"], int(c["actualised_quarters"])
        a = r["actuals"][r["actuals"]["quarter"].isin(qs[:n])]
        db.write("actuals", [(cyc, x.key, x.quarter, float(x.actual_volume), 0.0, float(x.actual_spend_oc), 0.0,
                              float(x.actual_spend_eur)) for x in a.itertuples()], "test", "full", cyc)
        for name, src, col in [("cpe", "cpe_prices", "cpe_price_oc"), ("volume", "forecast_volume", "forecast_volume")]:
            d = r[src][r[src]["cycle"] == cyc]
            db.write(name, [(cyc, x.key, x.quarter, float(getattr(x, col))) for x in d.itertuples()], "test", "full", cyc)
        f = r["fx"][r["fx"]["cycle"] == cyc]
        db.write("fx_currency", [(cyc, x.currency, RATE[col], x.quarter, float(getattr(x, col))) for x in f.itertuples()
                                 for col in RATE], "test", "full", cyc)
    return db


def settings() -> dict[str, pd.DataFrame]:
    return {n: pd.read_csv(DEMO / f"{n}.csv", dtype=str, keep_default_na=False) for n in from_master.SETTINGS}


def test_no_cycle_until_volume_and_rates_are_loaded(tmp_path):
    assert from_master.build(MasterDB(path=tmp_path / "m.sqlite"), settings()) is None


@pytest.fixture(scope="module")
def built(tmp_path_factory):
    db = demo_master(tmp_path_factory.mktemp("md"))
    return db, from_master.build(db, settings())


def test_inputs_have_every_table_and_column(built):
    _, t = built
    for name, cols in pipeline.INPUTS.items():
        assert name in t and set(cols) <= set(t[name].columns), name
    assert list(t["cycles"]["cycle"]) == [from_master.OPENING, "Feb-26", "Aug-26", "Oct-26"]
    assert t["cycles"]["snapshot_only"].tolist() == [True, False, False, False]


def test_calculation_runs_and_reconciles(built):
    _, t = built
    rows = pipeline.run(t)
    assert set(rows["cycle"]) == {from_master.OPENING, "Feb-26", "Aug-26", "Oct-26"}   # the app hides the made-up opening
    out = pd.DataFrame(Dataset(rows, source="test", is_demo=False, model_run=True).lines("coc", "Oct-26", "Aug-26"))
    parts = out[["volume", "direct_fx", "embedded_fx", "nmci", "unexplained"]].sum(axis=1)   # price = nmci + embedded + the rest, in unexplained
    assert ((out["cur_spend"] - out["base_spend"] + parts).abs() < 0.01).all()   # saving = positive
    assert out["cur_spend"].sum() > 0


def test_overrides_from_buyer_input_reach_the_calculation(built):
    db, _ = built
    from app.cockpit import Cockpit
    Cockpit(db)   # creates the override table
    key = db._q("SELECT key, quarter FROM md_volume WHERE cycle = 'Oct-26' LIMIT 1")[0]
    with db.tx() as s:
        s.ex("INSERT INTO md_bi_override VALUES (?, ?, ?, ?, ?, ?, ?)", ("Oct-26", key[0], key[1], 123.0, "test", "t", "now"))
    t = from_master.build(db, settings())
    rows = pipeline.run(t)
    r = rows[(rows["cycle"] == "Oct-26") & (rows["key"] == key[0]) & (rows["quarter"] == key[1])].iloc[0]
    assert r["price_source"] == "Overrides" and abs(r["forecast_price"] - 123.0) < 1e-9


def test_workspace_switches_to_the_data_screen(built, tmp_path):
    """Once a Data screen cycle can be calculated, every screen's numbers come from it; the demo is no longer used."""
    from app.workspace import MemoryStore, Workspace
    db, _ = built
    empty = MasterDB(path=tmp_path / "empty.sqlite")
    w = Workspace(MemoryStore(), master=lambda: empty)
    assert not w.on_master and w.dataset().meta()["is_demo"]           # nothing loaded: the demo
    w = Workspace(MemoryStore(), master=lambda: db)
    assert w.on_master
    m = w.dataset().meta()
    assert m["source"] == "Data screen" and not m["is_demo"] and m["cycles"] == ["Feb-26", "Aug-26", "Oct-26"]
    cyc = {c["cycle"]: c for c in w.info()["cycles"]}
    assert cyc["Oct-26"]["state"] == "open" and cyc["Aug-26"]["state"] == "open" and cyc["Opening"]["snapshot_only"]
    assert [r["label"] for r in cyc["Oct-26"]["readiness"]] == ["Forecast volume", "Exchange rates", "CPE prices"]


def test_totals_for_the_screens_add_up(built):
    """The screens get totals from the server (a large dataset never goes to the browser line by line)."""
    _, t = built
    ds = Dataset(pipeline.run(t), source="test", is_demo=False, model_run=True)
    lines = pd.DataFrame(ds.lines("coc", "Oct-26", "Aug-26"))
    tot = ds.agg("coc", "Oct-26", "Aug-26")["rows"][0]
    assert abs(tot["cur_spend"] - lines["cur_spend"].sum()) < 0.01 and abs(tot["nmci"] - lines["nmci"].sum()) < 0.01
    by_cat = ds.agg("coc", "Oct-26", "Aug-26", by=["category"])
    assert by_cat["total"] == lines["category"].nunique()
    assert abs(sum(r["volume"] for r in by_cat["rows"]) - lines["volume"].sum()) < 0.01
    top = ds.agg("coc", "Oct-26", "Aug-26", by=["material"], metric="change", top=3)["rows"]
    assert len(top) == 3
    assert ds.agg("coc", "Oct-26", "Aug-26", by=["key"], cap=5)["keys_omitted"]
    key = lines["key"].iloc[0]
    one = ds.agg("coc", "Oct-26", "Aug-26", by=["key", "quarter"], filters={"key": [key]})["rows"]
    assert {r["key"] for r in one} == {key} and "price_source" in one[0]


def test_lock_and_close_a_data_screen_cycle(built):
    """Closing freezes the Data screen cycle's numbers; the demo's cycle states are not touched."""
    from app.workspace import MemoryStore, Workspace
    db, _ = built
    w = Workspace(MemoryStore(), master=lambda: db)
    before = w.dataset().agg("coc", "Oct-26", "Aug-26")["rows"][0]["cur_spend"]
    w.act("Oct-26", "lock", "tester", "fpa")
    w.act("Oct-26", "close", "tester", "fpa")
    assert w.state_of("Oct-26") == "closed" and "Oct-26" in w.store.read_doc("frozen_md", {})
    assert w.store.read_doc("cycle_state", {}).get("Oct-26", {}).get("state") == "open"     # the demo's own state
    w._ds = None
    assert abs(w.dataset().agg("coc", "Oct-26", "Aug-26")["rows"][0]["cur_spend"] - before) < 0.01


def test_cycles_the_app_locked_open_again(built):
    """Locking is hidden for now: cycles the app itself locked on first sight are opened again; a chosen lock stays."""
    from app.workspace import MemoryStore, Workspace
    db, _ = built
    st = MemoryStore()
    sys_lock = {"state": "locked", "history": [{"time": "t", "user": "system", "to": "locked", "note": "from the Data screen"}]}
    chosen = {"state": "locked", "history": sys_lock["history"] + [{"time": "t", "user": "Ann", "to": "locked"}]}
    st.write_doc("cycle_state_md", {"Feb-26": chosen, "Aug-26": sys_lock})
    w = Workspace(st, master=lambda: db)
    cyc = {c["cycle"]: c["state"] for c in w.info()["cycles"]}
    assert cyc["Aug-26"] == "open" and cyc["Feb-26"] == "locked" and cyc["Oct-26"] == "open"


def test_results_carry_the_buyer(built):
    """Each result line carries its key's buyer from the 5 Key master, so Home and Reports can show one buyer's keys."""
    from app.workspace import MemoryStore, Workspace
    db, _ = built
    keys = sorted(k for (k,) in db._q("SELECT key FROM md_five_key"))
    mine = set(keys[: len(keys) // 2])
    with db.tx() as s:
        for k in mine:
            s.ex("UPDATE md_five_key SET buyer = ? WHERE key = ?", ("Buyer 1", k))
    ds = Workspace(MemoryStore(), master=lambda: db).dataset()
    assert set(ds.meta()["dimensions"]["buyer"]) == {"Buyer 1", "Unassigned"}
    lines = pd.DataFrame(ds.lines("coc", "Oct-26", "Aug-26"))
    one = ds.agg("coc", "Oct-26", "Aug-26", filters={"buyer": ["Buyer 1"]})["rows"][0]
    assert abs(one["cur_spend"] - lines[lines["key"].isin(mine)]["cur_spend"].sum()) < 0.01


def test_loaded_snapshot_becomes_the_opening(tmp_path):
    db = demo_master(tmp_path)
    t0 = from_master.build(db, settings())
    first = t0["cycles"]["cycle"].iloc[1]
    k, q = t0["forecast_volume"].iloc[0][["key", "quarter"]]
    db.write("snapshot", [("Nov-25", k, q, 123.0, 10.0)], "test", "full", "Nov-25")
    t = from_master.build(db, settings())
    assert list(t["cycles"]["cycle"])[:2] == ["Nov-25", first]
    assert t["cycles"]["cycle_month"].iloc[0] == "2025-11"
    s = t["snapshot_first_cycle"]
    fc = s[s["source"] == "Previous Cycle Price"]
    assert fc[["key", "quarter", "price_oc", "volume"]].values.tolist() == [[k, q, 123.0, 10.0]]
    assert set(pipeline.run(t)["cycle"]) == {"Nov-25", "Feb-26", "Aug-26", "Oct-26"}


def test_reports_compare_with_a_loaded_snapshot(tmp_path):
    """A loaded snapshot is a base for cycle on cycle in Reports (not a current cycle); the made-up opening is not shown."""
    from app.workspace import MemoryStore, Workspace
    db = demo_master(tmp_path)
    w = Workspace(MemoryStore(), master=lambda: db)
    assert "Opening" not in w.dataset().cycles
    k, q = from_master.build(db, settings())["forecast_volume"].iloc[0][["key", "quarter"]]
    db.write("snapshot", [("Nov-25", k, q, 123.0, 10.0)], "test", "full", "Nov-25")
    d = w.dataset()
    assert d.cycles[0] == "Nov-25" and d.snapshot_cycles == ["Nov-25"] and d.meta()["snapshot_cycles"] == ["Nov-25"]
    out = pd.DataFrame(d.lines("coc", "Feb-26", "Nov-25"))
    parts = out[["volume", "direct_fx", "embedded_fx", "nmci", "unexplained"]].sum(axis=1)
    assert ((out["cur_spend"] - out["base_spend"] + parts).abs() < 0.01).all()
    hit = out[(out["key"] == k) & (out["quarter"] == q)]
    assert len(hit) == 1 and hit["base_volume"].iloc[0] == 10.0
    with pytest.raises(Exception, match="snapshot"):
        d.frame("qoq", "Nov-25", None)
