"""Forecast Engine (04.02) rules and the full pipeline on the made-up beverages data."""

import glob
import os

import pandas as pd
import pytest

from engine import forecast as F
from engine import impacts, pipeline

Q = ["FY26-Q1", "FY26-Q2", "FY26-Q3", "FY26-Q4"]   # Q1-Q2 actual, Q3 base, Q4 later


def grid(n_act=2, **kw):
    rows = []
    for i, q in enumerate(Q):
        r = dict(key="K1", quarter=q, actualised=i < n_act, category="Food Ingredients", gli_tier="Top", gli_status="Existing",
                 has_cost_model=True, oc_eq_lc=False, actual_price_oc=10.0 if i < n_act else 0, latest4q_price_oc=10.0 if i < n_act else 0,
                 cpe_price_oc=0.0, override_price_oc=0.0, wap_0503_oc=0.0, wap_1601_oc=0.0, final_index=0.02,
                 emb_factor_coc=0.0, actual_volume=100.0, forecast_volume=100.0, prev_price_oc=0.0, prev_source="")
        for k, v in kw.items():
            r[k] = v[i] if isinstance(v, list) else v
        rows.append(r)
    return pd.DataFrame(rows)


def run(g, heavy=True):
    return F.forecast_cycle(g, heavy).set_index("quarter")


def test_actualised_quarters_use_actuals():
    e = run(grid())
    assert e.loc["FY26-Q1", "price_source"] == F.ACT and e.loc["FY26-Q1", "forecast_price_rmpm"] == 10.0
    # blueprint: Actualized is not in the Final Net index zero list, so the index applies (display only)
    assert e.loc["FY26-Q1", "forecast_price"] == pytest.approx(10.0 * 1.02)


@pytest.mark.parametrize("kw,expected", [
    (dict(cpe_price_oc=[0, 0, 11.0, 0], prev_price_oc=9.0), F.CPE),
    (dict(prev_price_oc=9.0), F.PCP),
    (dict(category="Packaging", gli_tier="Tail", gli_status="New", wap_1601_oc=8.0), F.PCWAP),
    (dict(category="Packaging", gli_tier="Tail"), F.PQA),
    (dict(category="Packaging", gli_status="New", wap_0503_oc=8.0), F.PCODE),
    (dict(category="Packaging", gli_status="New", has_cost_model=False), F.PQA),   # Top+New without cost model falls to rule 4
    (dict(), F.PQA),
    (dict(latest4q_price_oc=0.0), F.MISSING),
])
def test_base_quarter_source_priority(kw, expected):
    assert run(grid(**kw)).loc["FY26-Q3", "price_source"] == expected


def test_override_beats_everything_in_forecast_quarters():
    e = run(grid(override_price_oc=[0, 0, 12.5, 0], cpe_price_oc=[0, 0, 11.0, 0], prev_price_oc=9.0))
    assert e.loc["FY26-Q3", "price_source"] == F.OVR and e.loc["FY26-Q3", "forecast_price"] == 12.5


@pytest.mark.parametrize("kw,expected", [
    (dict(cpe_price_oc=[0, 0, 0, 11.0]), F.CPE),
    (dict(category="Packaging", cpe_price_oc=[0, 0, 0, 11.0]), F.IDXPREQ),   # CPE not for Packaging in later quarters
    (dict(category="Finished Products", prev_price_oc=9.0), F.PCP),
    (dict(prev_price_oc=9.0), F.IDXPREQ),                                    # Food Ingredients skip Previous Cycle Price later
    (dict(has_cost_model=False), F.PREQ),
    (dict(latest4q_price_oc=0.0), F.MISSING),                                # previous quarter Missing -> Missing
])
def test_later_quarter_source(kw, expected):
    assert run(grid(**kw)).loc["FY26-Q4", "price_source"] == expected


def test_final_price_formulas():
    # Food Ingredients base quarter: no index; later Index on Pre. Quarter: x (1 + index) / embedded factor
    e = run(grid(oc_eq_lc=True, emb_factor_coc=0.05))
    assert e.loc["FY26-Q3", "forecast_price"] == pytest.approx(10.0)
    assert e.loc["FY26-Q4", "forecast_price"] == pytest.approx(10.0 * 1.02 / 0.95)
    # non-Packaging Previous Cycle Price in base quarter (Finished Products): x (1 + index) / embedded factor
    e = run(grid(category="Finished Products", prev_price_oc=9.0, oc_eq_lc=True, emb_factor_coc=0.05))
    assert e.loc["FY26-Q3", "forecast_price"] == pytest.approx(9.0 * 1.02 / 0.95)
    # Packaging Top, later quarter Index on Pre. Quarter: x (1 + index), no embedded factor
    e = run(grid(category="Packaging", oc_eq_lc=True, emb_factor_coc=0.05))
    assert e.loc["FY26-Q3", "forecast_price"] == pytest.approx(10.0 * 1.02)
    assert e.loc["FY26-Q4", "forecast_price"] == pytest.approx(10.0 * 1.02 * 1.02)
    # Packaging Tail with Index on Pre. Quarter: divided by embedded factor; index only if 14.18 Price Index <> 0
    e = run(grid(category="Packaging", gli_tier="Tail", oc_eq_lc=True, emb_factor_coc=0.05, price_index=0.03))
    assert e.loc["FY26-Q4", "forecast_price"] == pytest.approx(e.loc["FY26-Q3", "forecast_price"] * 1.02 / 0.95)
    e = run(grid(category="Packaging", gli_tier="Tail", oc_eq_lc=True, emb_factor_coc=0.05))
    assert e.loc["FY26-Q4", "final_net_index"] == 0
    assert e.loc["FY26-Q4", "forecast_price"] == pytest.approx(e.loc["FY26-Q3", "forecast_price"] / 0.95)
    # embedded factor of exactly 1 is ignored (would divide by zero)
    e = run(grid(oc_eq_lc=True, emb_factor_coc=1.0))
    assert e.loc["FY26-Q4", "embedded_factor"] == 1.0
    # index only when a cost model is mapped
    e = run(grid(category="Packaging", has_cost_model=False))
    assert e.loc["FY26-Q3", "final_net_index"] == 0


def test_non_heavy_cycle_keeps_previous_source_and_snapshot_price():
    e = run(grid(prev_price_oc=[0, 0, 9.0, 9.5], prev_source=["", "", F.CPE, F.IDXPREQ]), heavy=False)
    assert e.loc["FY26-Q3", "price_source"] == F.CPE and e.loc["FY26-Q3", "forecast_price"] == 9.0
    assert e.loc["FY26-Q4", "price_source"] == F.IDXPREQ and e.loc["FY26-Q4", "forecast_price"] == pytest.approx(9.5 * 1.02)
    # actualised quarters also keep the previous cycle's source in a non-heavy cycle
    e = run(grid(prev_price_oc=9.0, prev_source=F.PCP), heavy=False)
    assert e.loc["FY26-Q1", "price_source"] == F.PCP and e.loc["FY26-Q1", "forecast_price_rmpm"] == 9.0


def test_base_quarter_packaging_rules_need_a_price():
    # Tail + New without a weighted-average price falls through to the latest-4Q rule
    e = run(grid(category="Packaging", gli_tier="Tail", gli_status="New"))
    assert e.loc["FY26-Q3", "price_source"] == F.PQA


def test_latest4q_is_latest_nonzero_actual_price_in_window():
    qs = ["FY25-Q1", "FY25-Q2", "FY25-Q3", "FY25-Q4", "FY26-Q1", "FY26-Q2"]
    a = pd.DataFrame({"key": "K", "quarter": qs[:5], "actual_price_oc": [5.0, 6.0, 7.0, 0.0, 0.0]})
    r = pipeline.latest4q(a, qs, n_act=5).set_index("quarter")["latest4q_price_oc"]
    assert r["FY25-Q1"] == 0                     # before the last-4 window
    assert r["FY25-Q3"] == 7.0 and r["FY25-Q4"] == 7.0 and r["FY26-Q2"] == 7.0   # zero quarters carry the last price


def test_movements_and_volume():
    e = run(grid(category="Finished Products", prev_price_oc=10.0, forecast_volume=[0, 0, 120.0, 130.0]))
    assert e.loc["FY26-Q3", "coc_movement"] == pytest.approx(0.02)
    assert e.loc["FY26-Q3", "cc_volume"] == 120 and e.loc["FY26-Q1", "cc_volume"] == 100


# ---------- full pipeline on the beverages sample ----------

@pytest.fixture(scope="module")
def bev():
    files = glob.glob(os.path.join(os.path.dirname(__file__), "..", "..", "samples", "beverages", "*.csv"))
    return pipeline.run({os.path.basename(f)[:-4]: pd.read_csv(f) for f in files})


def test_pipeline_cycles_and_validation(bev):
    assert list(bev["cycle"].unique()) == ["Feb-26", "Aug-26", "Oct-26"]
    v = bev[bev.price_validation == 1]
    assert len(v) and not v["actualised"].any() and not v["approved"].any()
    assert ((v["coc_outlier"]) | (v["nmci_outlier"])).all()


@pytest.mark.parametrize("mode", ["coc", "yoy", "qoq"])
def test_pipeline_reconciles_except_flagged(bev, mode):
    cur, prv = bev[bev.cycle == "Oct-26"], bev[bev.cycle == "Aug-26"]
    out = impacts.coc(cur, prv) if mode == "coc" else impacts.yoy(cur) if mode == "yoy" else impacts.qoq(cur)
    out = out.merge(cur[["key", "quarter", "price_validation", "churn_coc", "churn_yoy"]], on=["key", "quarter"])
    clean = (out.price_validation == 0) & ~out.churn_coc & ~out.churn_yoy & (out.base_spend != 0) & (out.cur_spend != 0)
    assert clean.sum() > 0.55 * len(out)
    assert (out[clean].unexplained.abs() < 0.05).all()          # actual spend is rounded to the cent
    fc = clean & out.quarter.isin(cur.loc[~cur.actualised, "quarter"].unique())
    assert (out[fc].unexplained.abs() < 0.01).all()             # forecast quarters reconcile exactly
    assert ((out.price - out.nmci - out.direct_fx - out.embedded_fx).abs() < 1e-6).all()


def _tables():
    files = glob.glob(os.path.join(os.path.dirname(__file__), "..", "..", "samples", "beverages", "*.csv"))
    return {os.path.basename(f)[:-4]: pd.read_csv(f) for f in files}


def test_price_validation_applicability(bev):
    # 01.01 Apply Price Validation off -> nothing checked in that cycle
    t = _tables()
    t["cycles"]["apply_price_validation"] = t["cycles"]["cycle"] != "Oct-26"
    oct_ = pipeline.run(t).query("cycle == 'Oct-26'")
    assert not oct_["pv_applicable"].any() and (oct_.price_validation == 0).all()
    assert bev[bev.cycle == "Oct-26"].price_validation.sum() > 0      # demo: switch on, a few prices flagged
    # with the switch on: Tail GLIs (not Finished Products) are never checked
    feb = bev[bev.cycle == "Feb-26"]
    assert not feb[(feb.gli_tier == "Tail") & (feb.category != "Finished Products")]["pv_applicable"].any()
    assert feb[feb.gli_tier == "Top"]["pv_applicable"].all()
    # 02.10 / 02.11 flag off -> not checked
    t = _tables()
    t["validation_limits"]["applicable"] = False
    assert (pipeline.run(t).price_validation == 0).all()


def test_model_logic_off_means_no_index():
    t = _tables()
    t["cycles"]["model_logic"] = False
    r = pipeline.run(t)
    assert (r["net_index"] == 0).all() and (r["final_net_index"] == 0).all()
