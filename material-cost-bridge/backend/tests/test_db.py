"""PostgreSQL storage. Runs only when MCB_TEST_DATABASE_URL points at a database these tests may wipe."""

import os
import threading

import pytest

from app import service
from app.workspace import Workspace

URL = os.environ.get("MCB_TEST_DATABASE_URL")
pytestmark = pytest.mark.skipif(not URL, reason="MCB_TEST_DATABASE_URL not set")


@pytest.fixture()
def store():
    from app.db import PostgresStore
    s = PostgresStore(URL)
    s.clear()
    yield s
    s.conn.close()


def fresh():
    from app.db import PostgresStore
    return PostgresStore(URL)


def qoq_row(w):
    t = w.tables["commodity_buyer_input"]
    r = t[t["cycle"] == "Oct-26"].iloc[-1]
    return {"cycle": "Oct-26", "feedstock": r["feedstock"], "quarter": r["quarter"]}, r["qoq"]


def test_seed_and_reload_give_the_same_workspace(store):
    w = Workspace(store)
    again = Workspace(fresh())
    assert again.tables.keys() == w.tables.keys()
    for n in w.tables:
        assert again.tables[n].equals(w.tables[n]), n
    assert again.cycle_state == w.cycle_state
    assert again.dataset().rows.shape == w.dataset().rows.shape


def test_an_edit_and_its_audit_survive_a_restart(store):
    w = Workspace(store)
    key, old = qoq_row(w)
    w.upsert("commodity_buyer_input", {**key, "qoq": "0.0321"}, "supplier letter", "Bea", "buyer")
    w2 = Workspace(fresh())
    t = w2.tables["commodity_buyer_input"]
    hit = t[(t["cycle"] == key["cycle"]) & (t["feedstock"] == key["feedstock"]) & (t["quarter"] == key["quarter"])]
    assert hit["qoq"].iloc[0] == "0.0321"
    a = w2.audit(10)
    assert a[0]["user"] == "Bea" and a[0]["reason"] == "supplier letter"


def test_a_refused_change_leaves_the_database_unchanged(store):
    w = Workspace(store)
    key, old = qoq_row(w)
    with pytest.raises(service.DataError):
        w.upsert("commodity_buyer_input", {**key, "qoq": "0.5"}, "", "Bea", "buyer")      # no reason
    w2 = Workspace(fresh())
    t = w2.tables["commodity_buyer_input"]
    assert (t["qoq"] == "0.5").sum() == 0
    assert w2.audit(10) == []


def test_a_failure_halfway_rolls_back_every_write(store, monkeypatch):
    w = Workspace(store)
    key, old = qoq_row(w)

    def boom(*a, **kw):
        raise RuntimeError("database went away")
    monkeypatch.setattr(w, "_audit", boom)          # fails after the table was written
    with pytest.raises(RuntimeError):
        w.upsert("commodity_buyer_input", {**key, "qoq": "0.0777"}, "test", "Bea", "buyer")
    w2 = Workspace(fresh())
    t = w2.tables["commodity_buyer_input"]
    assert (t["qoq"] == "0.0777").sum() == 0       # the table write was rolled back with the rest
    assert (w.tables["commodity_buyer_input"]["qoq"] == "0.0777").sum() == 0   # and memory re-read


def test_two_people_saving_at_once_both_land(store):
    w = Workspace(store)
    t = w.tables["commodity_buyer_input"]
    rows = t[t["cycle"] == "Oct-26"].tail(2).to_dict("records")
    errs = []

    def save(r, v, who):
        try:
            w.upsert("commodity_buyer_input", {"cycle": r["cycle"], "feedstock": r["feedstock"], "quarter": r["quarter"],
                                               "qoq": v}, "parallel", who, "buyer")
        except Exception as e:  # noqa: BLE001
            errs.append(e)
    th = [threading.Thread(target=save, args=(rows[0], "0.011", "A")),
          threading.Thread(target=save, args=(rows[1], "0.022", "B"))]
    [x.start() for x in th]
    [x.join() for x in th]
    assert not errs
    w2 = Workspace(fresh())
    vals = set(w2.tables["commodity_buyer_input"]["qoq"])
    assert {"0.011", "0.022"} <= vals
    assert {a["user"] for a in w2.audit(10)} == {"A", "B"}
