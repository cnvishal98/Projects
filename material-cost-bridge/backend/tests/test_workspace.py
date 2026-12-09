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
    row = {"cycle": "Oct-26", "key": "PKG-1001-GB03-TH-N90-GBP", "quarter": "FY27-Q1", "index": "0.03"}
    w.upsert("cost_model_index", row, "why", "x", "viewer")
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
    row = {"cycle": "Oct-26", "key": "PKG-1001-GB03-TH-N90-GBP", "quarter": "FY27-Q1", "index": "0.03"}
    with pytest.raises(Denied):
        w.upsert("cost_model_index", row, "why", "x", "viewer")
    with pytest.raises(DataError, match="reason"):
        w.upsert("cost_model_index", row, " ", "x", "data")
    with pytest.raises(DataError, match="not a number"):
        w.upsert("cost_model_index", {**row, "index": "abc"}, "why", "x", "data")
    with pytest.raises(Denied, match="Closed"):
        w.upsert("cost_model_index", {**row, "cycle": "Aug-26"}, "why", "x", "data")
    w.upsert("cost_model_index", row, "why", "x", "data")
    w.delete_row("cost_model_index", row, "typo", "x", "data")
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


def test_upgrade_never_deletes_user_data(tmp_path):
    """An older workspace missing a new input table keeps everything: its edits, its log and the Data screen database."""
    w = Workspace(FileStore(tmp_path))
    (tmp_path / "master.sqlite").write_bytes(b"loaded data")
    (tmp_path / "tables" / "cost_model_index.csv").unlink()           # as written by an older version
    before = {p.name for p in tmp_path.rglob("*") if p.is_file()} - {"cost_model_index.csv"}
    w2 = Workspace(FileStore(tmp_path))
    assert (tmp_path / "master.sqlite").read_bytes() == b"loaded data"
    assert before <= {p.name for p in tmp_path.rglob("*") if p.is_file()}
    assert len(w2.tables["cost_model_index"]) > 0                    # demo workspace: the demo rows are added


def test_clear_keeps_the_data_screen_database(tmp_path):
    s = FileStore(tmp_path)
    Workspace(s)
    (tmp_path / "master.sqlite").write_bytes(b"loaded data")
    s.clear()
    assert (tmp_path / "master.sqlite").exists() and not s.tables


def test_screens_do_not_wait_for_a_recalculation(w):
    """While a slow recalculation runs, the cycle list answers at once and the screens get the previous figures;
    the new figures replace them when the run is done."""
    import threading
    import time

    first = w.dataset()
    real, started, release = w._run, threading.Event(), threading.Event()

    def slow(*a, **kw):
        started.set()
        release.wait(10)
        return real(*a, **kw)

    w._run = slow
    n = iter(range(100))
    w._fp_extra = lambda t: str(next(n))  # the inputs differ each time (unchanged inputs reuse the figures)
    w._invalidate()                       # as after a data load or a saved override
    assert w.updating
    assert w.dataset(wait=False) is first  # previous figures at once, recalculation started in the background
    assert started.wait(5)
    t = time.perf_counter()
    w.info()
    w.cycle_state
    assert time.perf_counter() - t < 2    # not held up by the running calculation
    release.set()
    w._bg.join(10)
    assert not w.updating
    assert w.dataset(wait=False) is not first


def test_saved_figures_are_reused_after_a_restart(tmp_path):
    """Results are saved: a restart shows them at once without calculating; a change of inputs recalculates."""
    from app import results
    store = MemoryStore()
    w1 = Workspace(store)
    w1.saved = results.Saved(tmp_path)
    d1 = w1.dataset()
    lines = d1.frame("qoq", d1.cycles[-1], None)
    assert (tmp_path / "figures.pkl").exists() and len(list(tmp_path.glob("frame-*.pkl"))) == 1

    w2 = Workspace(store)                     # the app restarted
    w2.saved = results.Saved(tmp_path)
    calls = []
    real = w2._run
    w2._run = lambda *a, **kw: calls.append(1) or real(*a, **kw)
    d2 = w2.dataset(wait=False)
    assert d2.fingerprint == d1.fingerprint and len(d2.rows) == len(d1.rows)
    assert w2.dataset() is d2 and not calls  # checked against the inputs: still right, nothing calculated
    from app import service
    service._cache.clear()
    assert d2.frame("qoq", d1.cycles[-1], None).equals(lines)   # the comparison comes from disk too
    w2._fp_extra = lambda t: "changed"
    w2._invalidate()
    assert w2.dataset() is not d2 and calls == [1]


def test_calculation_in_a_worker_process(monkeypatch):
    from app import results
    w = Workspace(MemoryStore())
    t = w.model_tables()
    files = w._model_files(t)
    monkeypatch.setenv("MCB_CALC_PROCESS", "1")
    rows = results.calculate(files)
    monkeypatch.setenv("MCB_CALC_PROCESS", "0")
    assert rows.equals(results.calculate(files))
