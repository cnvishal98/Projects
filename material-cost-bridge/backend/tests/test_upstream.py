"""Hand-checked tests for the modules rebuilt from raw data (formerly Anaplan inputs):
00.05 FX, 14.xx index, 06.02/06.03 embedded factors, 16.01 / 05.03 weighted-average prices, 04.03 GLI."""

from __future__ import annotations

import pandas as pd
import pytest

from engine import embedded, fx, gli, index, wap

Q4 = ["FY26-Q1", "FY26-Q2", "FY26-Q3", "FY26-Q4"]


def _fx(rows):
    return pd.DataFrame(rows, columns=["currency", "quarter", "avg_eur", "end_eur", "avg_usd", "end_usd"])


# ---------------- 00.05 exchange rates ----------------

def test_key_rates_end_rate_and_oc_to_eur():
    rates = _fx([("EUR", "FY26-Q1", 1, 1, 0.9, 0.9), ("TRY", "FY26-Q1", 50, 52, 45, 47), ("USD", "FY26-Q1", 1.1, 1.2, 1, 1)])
    keys = pd.DataFrame({"key": ["A", "B"], "oc": ["USD", "TRY"], "lc": ["TRY", "TRY"]})
    r = fx.key_rates(keys, rates).set_index("key")
    # A: bought in USD, local TRY -> End Rate to LC = 52 / 1.2 TRY per USD; OC to EUR = that / AVG EUR[TRY]
    assert r.at["A", "end_rate_to_lc"] == pytest.approx(52 / 1.2)
    assert r.at["A", "oc_to_eur"] == pytest.approx(52 / 1.2 / 50)
    assert r.at["B", "end_rate_to_lc"] == 1.0 and r.at["B", "oc_to_eur"] == pytest.approx(1 / 50)


# ---------------- 14.xx index ----------------

def test_price_movement_lags():
    # monthly price = month ordinal, so a 3-month window average is its middle month
    monthly = {m: float(m) for m in range(300, 340)}
    q = 26 * 4 + 1                                       # FY26-Q2: months 315..317 (end month 317)
    assert index.price_movement(monthly, q, "No Lag") == pytest.approx(316 / 313 - 1)
    assert index.price_movement(monthly, q, "One Quarter") == pytest.approx(313 / 310 - 1)
    assert index.price_movement(monthly, q, "Quarter+1") == pytest.approx(312 / 309 - 1)
    assert index.price_movement(monthly, q, "Two Quarters") == pytest.approx(310 / 307 - 1)
    assert index.price_movement({}, q, "No Lag") == 0.0          # division by zero -> 0, as in Anaplan


def test_forex_movement_lags():
    R = {10: 1.0, 9: 2.0, 8: 4.0, 7: 5.0, 6: 8.0}               # quarter -> rate
    assert index.forex_movement(R, 10, "No Lag") == pytest.approx(1 / 2 - 1)
    assert index.forex_movement(R, 10, "One Quarter") == pytest.approx(2 / 4 - 1)
    assert index.forex_movement(R, 10, "Two Quarters") == pytest.approx(4 / 5 - 1)
    assert index.forex_movement(R, 10, "Quarter+1") == pytest.approx((2 * 2 + 4) / (2 * 4 + 5) - 1)
    assert index.forex_movement(R, 10, "Quarter+2") == pytest.approx((2 * 4 + 5) / (2 * 5 + 8) - 1)


def _index_inputs(**over):
    base = dict(
        quarters=["FY26-Q1", "FY26-Q2"],
        models=pd.DataFrame([dict(model="M", country="X", currency="EUR", feedstock=True, conversion_cost=True,
                                  feedstock_forex=True, conversion_forex=False, price_index=False)]),
        model_feedstocks=pd.DataFrame([dict(model="M", feedstock="Al", weightage=0.5, lag="No Lag", currency="USD")]),
        commodities=pd.DataFrame([dict(feedstock="Al", type="EA", currency="USD")]),
        commodity_prices=pd.DataFrame([dict(feedstock="Al", month=f"2026-{m:02d}", gross=100 if m <= 3 else 110, net=0)
                                       for m in range(1, 7)] +
                                      [dict(feedstock="Al", month=f"2025-{m:02d}", gross=100, net=0) for m in range(10, 13)]),
        buyer_input=pd.DataFrame(columns=["feedstock", "quarter", "qoq"]),
        model_conversion=pd.DataFrame([dict(model="M", component="Energy", weightage=0.1, currency="", lag="No Lag")]),
        conversion_cost=pd.DataFrame([dict(component="Energy", country="X", quarter="FY26-Q2", qoq=0.05)]),
        price_index=pd.DataFrame(columns=["model", "quarter", "index"]),
        overrides=pd.DataFrame(columns=["model", "quarter", "item", "value"]),
        fx=_fx([("EUR", q, 1, 1, 0.9, 0.9) for q in ["FY25-Q4", "FY26-Q1", "FY26-Q2"]] +
               [("USD", "FY25-Q4", 1.1, 1.1, 1, 1), ("USD", "FY26-Q1", 1.1, 1.1, 1, 1), ("USD", "FY26-Q2", 1.0, 1.0, 1, 1)]),
        currencies=pd.DataFrame({"currency": ["EUR", "USD"], "eu_segment": ["EU", "Non EU"]}),
    )
    base.update(over)
    return base


def test_model_index_total_and_parts():
    r = index.model_index(**_index_inputs()).set_index("quarter")
    q2 = r.loc["FY26-Q2"]
    assert q2["feedstock_index"] == pytest.approx(0.10 * 0.5)          # +10% aluminium x 50%
    assert q2["conversion_index"] == pytest.approx(0.05 * 0.1)
    # forex: EUR model, USD feedstock, EU region -> END EUR(EUR)/END EUR(USD) = 1/1.0 vs 1/1.1
    assert q2["feedstock_forex"] == pytest.approx(((1 / 1.0) / (1 / 1.1) - 1) * 0.5 * 1.10)
    assert q2["final_index"] == pytest.approx(q2["feedstock_index"] + q2["conversion_index"] + q2["feedstock_forex"])
    assert r.loc["FY26-Q1", "feedstock_index"] == 0.0


def test_model_index_override_price_index_and_applicability():
    ov = pd.DataFrame([dict(model="M", quarter="FY26-Q2", item="Al", value=0.2),
                       dict(model="M", quarter="FY26-Q1", item="Final Index", value=0.07)])
    r = index.model_index(**_index_inputs(overrides=ov)).set_index("quarter")
    assert r.at["FY26-Q2", "feedstock_index"] == pytest.approx(0.2 * 0.5)    # QoQ override wins over the market
    assert r.at["FY26-Q1", "final_index"] == pytest.approx(0.07)             # Final Index override
    m = _index_inputs()["models"].assign(price_index=True, feedstock=False)
    pi = pd.DataFrame([dict(model="M", quarter="FY26-Q2", index=0.03)])
    r = index.model_index(**_index_inputs(models=m, price_index=pi)).set_index("quarter")
    assert r.at["FY26-Q2", "feedstock_index"] == 0.0                         # feedstock switched off
    assert r.at["FY26-Q2", "final_index"] == pytest.approx(0.03)             # price index replaces the build-up


# ---------------- 06.02 / 06.03 embedded factors ----------------

def test_embedded_factors():
    cur = _fx([("TRY", "FY25-Q2", 30, 30, 0, 0), ("TRY", "FY26-Q1", 40, 40, 0, 0), ("TRY", "FY26-Q2", 50, 50, 0, 0),
               ("USD", "FY25-Q2", 1, 1, 0, 0), ("USD", "FY26-Q1", 1, 1, 0, 0), ("USD", "FY26-Q2", 1, 1, 0, 0)])
    prev = cur.assign(end_eur=cur["end_eur"].where(cur["currency"] != "TRY", 45))
    exp = pd.DataFrame([dict(embedded_key="E", currency="USD", quarter="FY26-Q2", exposure_pct=0.5)])
    r = embedded.factors(exp, pd.DataFrame({"embedded_key": ["E"], "lc": ["TRY"]}), cur, prev).iloc[0]
    erl, erl_pc, erl_py, erl_pq = 50, 45, 30, 40              # TRY per USD
    assert r["coc_oc"] == pytest.approx(0.5 / erl * (erl - erl_pc))
    assert r["yoy"] == pytest.approx(0.5 * (erl_py - erl) / erl)
    assert r["qoq"] == pytest.approx(0.5 * (erl_pq - erl) / erl)


def test_embedded_key():
    k = pd.DataFrame({"category": ["Finished Products", "Packaging"], "country_code": ["DE", "DE"], "material_code": ["FP1", "P1"],
                      "supplier_code": ["S1", "S2"], "purchase_commodity": ["X", "CANS"], "muc": ["M", "MUC-CAN"]})
    assert list(embedded.embedded_key(k)) == ["DE-FP1-S1", "DE-CANS-MUC-CAN"]


# ---------------- 16.01 / 05.03 weighted-average prices ----------------

def test_wap_1601_pools_pam_key():
    keys = pd.DataFrame({"key": ["OLD", "NEW"], "pam_key": ["P", "P"]})
    act = pd.DataFrame([dict(key="OLD", quarter="FY26-Q1", actual_volume=100, actual_spend_oc=1000, actual_spend_eur=500)])
    snap = pd.DataFrame([dict(key="OLD", quarter="FY26-Q2", price_oc=12, volume=50),
                         dict(key="NEW", quarter="FY26-Q2", price_oc=0, volume=30)])
    o2e = pd.DataFrame([dict(key=k, quarter=q, oc_to_eur=0.4) for k in ["OLD", "NEW"] for q in ["FY26-Q1", "FY26-Q2"]])
    r = wap.wap_1601(keys, act, {"FY26-Q1"}, snap, ["FY26-Q1", "FY26-Q2"], o2e).set_index(["key", "quarter"])
    assert r.at[("NEW", "FY26-Q1"), "wap_oc"] == pytest.approx(10)        # the new code inherits the old code's price
    assert r.at[("NEW", "FY26-Q1"), "wap_eur"] == pytest.approx(5)        # actual EUR spend / volume
    assert r.at[("OLD", "FY26-Q2"), "wap_oc"] == pytest.approx(12)        # snapshot spend / priced snapshot volume
    assert r.at[("OLD", "FY26-Q2"), "wap_eur"] == pytest.approx(12 * 0.4)


def test_top_avg_0503():
    keys = pd.DataFrame({"key": ["OLD", "NEW"], "pam_key": ["P", "P"], "creation_date": ["2019-01-01", "2026-05-01"]})
    snap = pd.DataFrame([dict(key="OLD", quarter="FY26-Q3", price_oc=9, volume=10, gli_type="Existing"),
                         dict(key="NEW", quarter="FY26-Q3", price_oc=0, volume=0, gli_type="")])
    r = wap.top_avg_0503(keys, snap).set_index("key")
    assert r.at["NEW", "top_avg_oc"] == 9           # newest code with a price -> the old code's price
    snap2 = pd.DataFrame([dict(key="OLD", quarter="FY26-Q3", price_oc=9, volume=10, gli_type="New"),
                          dict(key="NEW", quarter="FY26-Q3", price_oc=12, volume=30, gli_type="New")])
    r = wap.top_avg_0503(keys, snap2).set_index("key")
    assert r.at["NEW", "top_avg_oc"] == pytest.approx((90 + 360) / 40)   # New keys: volume-weighted


# ---------------- 04.03 GLI type and Top / Tail ----------------

def _gli(**over):
    keys = pd.DataFrame({"key": ["A", "B", "C", "N"], "country": "DE", "material_code": ["A", "B", "C", "N"], "category": "Packaging"})
    act = pd.DataFrame([dict(key=k, quarter=q, actual_volume=1, actual_spend_eur=s)
                        for k, s in [("A", 700), ("B", 200), ("C", 100)] for q in ["FY25-Q1"]])
    fv = pd.DataFrame([dict(key=k, quarter="FY26-Q3", forecast_volume=1) for k in "ABCN"])
    args = dict(keys=keys, actuals=act, forecast_volume=fv, prev_snap=None, seg_snap=None,
                quarters=["FY25-Q1", "FY26-Q1", "FY26-Q2", "FY26-Q3", "FY26-Q4", "FY27-Q1", "FY27-Q2"],
                base_quarter="FY26-Q1", current_month=26 * 12 + 1, prev_heavy_month=25 * 12 + 10,
                new_gli_after=25 * 12 + 10, segregation_basis="previous_year", percentage={"Packaging": 0.75})
    args.update(over)
    return gli.classify(**args)


def test_gli_type_and_top_tail():
    per_key, per_kq = _gli()
    r = per_key.set_index("key")
    # N has only forecast volume (FY26-Q3) -> start capped at the current month (Feb-26) -> New
    assert r.at["N", "gli_status"] == "New" and r.at["A", "gli_status"] == "Existing"
    # spend 700 / 200 / 100, threshold 75% of 1000: A (cum 700) Top; B is the first past the line -> Top; C Tail
    assert r.at["A", "gli_tier"] == "Top" and r.at["B", "gli_tier"] == "Top" and r.at["C", "gli_tier"] == "Tail"
    assert r.at["N", "gli_tier"] == "Top"                       # New in the base quarter -> Top
    y = per_kq[per_kq["key"] == "N"].set_index("quarter")["gli_type_yoy"]
    assert y["FY26-Q1"] and y["FY26-Q4"] and not y["FY27-Q1"]   # New for four quarters from the start quarter


def test_gli_override_wins():
    ov = pd.DataFrame({"country": ["DE"], "material_code": ["C"], "classification": ["top"]})
    r = _gli(overrides=ov)[0].set_index("key")
    assert r.at["C", "gli_tier"] == "Top"
