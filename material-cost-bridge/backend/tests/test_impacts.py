"""Tests for the Anaplan-replica impact engine. Masked, made-up data only."""

import itertools
import random

import pandas as pd
import pytest

from engine.impacts import IMPACTS, coc, qoq, quarter_index, summarise, yoy

QUARTERS = [f"FY{y}-Q{q}" for y in (26, 27) for q in (1, 2, 3, 4)]


def row(cycle="Oct", key="Key 1", quarter="FY27-Q1", **kw):
    r = dict(
        cycle=cycle, key=key, quarter=quarter,
        actualised=False, last_actualised=False,
        actual_price=0.0, actual_volume=0.0, actual_spend=0.0,
        forecast_price=10.0, forecast_volume=100.0,
        display_fx=1.0, fx=1.0, avg_eur_rate_lc=1.0, oc_eq_lc=False,
        emb_factor_coc=0.0, emb_factor_yoy=0.0, emb_factor_qoq=0.0,
        price_validation=0, churn_coc=False, churn_yoy=False, wap_price=0.0,
    )
    r.update(kw)
    return r


def df(*rows):
    return pd.DataFrame(list(rows))


def one(out, key="Key 1", quarter="FY27-Q1"):
    return out[(out.key == key) & (out.quarter == quarter)].iloc[0]


# ---------- basics ----------

def test_quarter_index():
    assert quarter_index("FY27-Q1") - quarter_index("FY26-Q1") == 4
    assert quarter_index("FY27-Q1") - quarter_index("FY26-Q4") == 1
    assert quarter_index("2027Q3") == quarter_index("FY2027-Q3")
    with pytest.raises(ValueError):
        quarter_index("2027-03")


def test_coc_hand_calculated_and_saving_is_positive():
    prev = df(row(cycle="Sep", forecast_price=12.0, forecast_volume=90.0))
    cur = df(row(forecast_price=10.0, forecast_volume=100.0))
    r = one(coc(cur, prev))
    assert r.price == pytest.approx((12 - 10) * 100)        # price fell -> +200 saving
    assert r.volume == pytest.approx((90 - 100) * 12)       # volume rose -> -120 adverse
    assert r.base_spend - r.price - r.volume == pytest.approx(r.cur_spend)
    assert r.unexplained == pytest.approx(0)


def test_coc_direct_currency():
    prev = df(row(cycle="Sep", fx=1.10, display_fx=1.10))
    cur = df(row(fx=1.00, display_fx=1.00))
    r = one(coc(cur, prev))
    assert r.direct_fx == pytest.approx(1000 / 1.0 * (1.10 - 1.00))
    assert r.nmci == pytest.approx(r.price - r.direct_fx - r.embedded_fx)


def test_coc_embedded_only_when_oc_equals_lc_and_sign_flipped():
    prev = df(row(cycle="Sep"))
    cur = df(row(oc_eq_lc=True, emb_factor_coc=0.02, fx=0.9))
    r = one(coc(cur, prev))
    assert r.direct_fx == 0
    assert r.embedded_fx == pytest.approx(1000 * 0.02 * -1)


# ---------- gating and fallbacks ----------

def test_new_key_goes_to_volume():
    cur = df(row())
    r = one(coc(cur, df(row(cycle="Sep", key="Other"))))
    assert r.price == 0 and r.volume == pytest.approx(0 - 1000)
    assert r.unexplained == pytest.approx(0)


def test_price_validation_zeroes_current_spend_and_base_goes_to_volume():
    # blueprint: Current price/spend = 0 when validated; Volume is not gated, so it falls back to Base - 0
    prev = df(row(cycle="Sep", forecast_price=12.0))
    cur = df(row(price_validation=1), row(quarter="FY26-Q1", forecast_price=11.0))
    for out in (coc(cur, prev), yoy(cur)):
        r = one(out)
        assert r.cur_spend == 0 and r.cur_price == 0 and r.excluded_spend == pytest.approx(1000)
        assert r.price == 0 and r.direct_fx == 0 and r.embedded_fx == 0 and r.nmci == 0
        assert r.volume == pytest.approx(r.base_spend) and r.unexplained == pytest.approx(0)


def test_qoq_volume_not_gated_by_validation():
    cur = df(row(quarter="FY27-Q1", forecast_volume=80.0),
             row(quarter="FY27-Q2", forecast_volume=100.0, price_validation=1))
    r = one(qoq(cur), quarter="FY27-Q2")
    assert r.price == 0 and r.nmci == 0
    assert r.volume == pytest.approx((80 - 100) * 10)


def test_qoq_first_quarter_has_no_base():
    r = one(qoq(df(row(quarter="FY27-Q1"))))
    assert all(r[c] == 0 for c in IMPACTS)


# ---------- Anaplan quirks, replicated on purpose (see docs/anaplan_logic.md) ----------

def test_yoy_new_key_goes_to_volume():
    # blueprint: 07.01 Price is gated on zero spend (the written summary had missed this)
    r = one(yoy(df(row())))
    assert r.price == 0 and r.volume == pytest.approx(-1000)
    assert r.unexplained == pytest.approx(0)


@pytest.mark.parametrize("mode", ["yoy", "qoq"])
def test_direct_fx_zero_when_oc_equals_lc(mode):
    cur = df(row(quarter="FY26-Q4", fx=1.2), row(quarter="FY26-Q1", fx=1.2),
             row(oc_eq_lc=True, fx=1.0, display_fx=1.0))
    r = one(yoy(cur) if mode == "yoy" else qoq(df(row(quarter="FY26-Q4", fx=1.2), row(oc_eq_lc=True, fx=1.0))))
    assert r.direct_fx == 0


def test_quirk_qoq_new_key_change_is_unexplained():
    # 07.03 Price is gated on zero spend and Volume has no fallback -> both 0
    cur = df(row(quarter="FY27-Q2"), row(key="Key 2", quarter="FY27-Q1"), row(key="Key 2", quarter="FY27-Q2"))
    r = one(qoq(cur), quarter="FY27-Q2")
    assert r.price == 0 and r.volume == 0
    assert r.unexplained == pytest.approx(-1000)


def test_fx_looked_up_by_currency_for_new_key():
    prev = df(row(cycle="Sep", key="Key 2", currency="GBP", fx=1.2))
    cur = df(row(currency="GBP", fx=1.1))
    r = one(coc(cur, prev))
    # a new key: Direct Currency is gated on zero spend, so no FX and no NMCI
    assert r.price == 0 and r.volume == pytest.approx(-1000)
    assert r.direct_fx == 0 and r.nmci == 0


def test_fx_rate_by_currency():
    prev = df(row(cycle="Sep", key="Key 1", currency="GBP", fx=1.2))
    cur = df(row(currency="GBP", fx=1.1))
    assert one(coc(cur, prev)).direct_fx == pytest.approx(1000 / 1.1 * (1.2 - 1.1))


def test_coc_code_churn_uses_wap_and_volume_rule():
    prev = df(row(cycle="Sep", forecast_price=9.0))
    cur = df(row(churn_coc=True, wap_price=11.0))
    r = one(coc(cur, prev))
    assert r.base_price == 11.0
    assert r.price == pytest.approx((11 - 10) * 100)
    assert r.volume == pytest.approx(-1000 - r.price)      # Anaplan: -Current Spend - Price Impact


def test_yoy_code_churn_volume_rule_differs_from_coc():
    cur = df(row(quarter="FY26-Q1"), row(churn_yoy=True))
    cur.loc[0, "wap_price"] = 11.0
    r = one(yoy(cur))
    assert r.volume == pytest.approx(-(1000 - r.price))    # Anaplan: -(Current Spend - Price Impact)


def test_actualised_quarter_uses_actuals():
    prev = df(row(cycle="Sep"))
    cur = df(row(actualised=True, actual_price=9.5, actual_volume=105, actual_spend=997.5))
    r = one(coc(cur, prev))
    assert (r.cur_price, r.cur_volume, r.cur_spend) == (9.5, 105, 997.5)
    assert r.base_price == pytest.approx(9.5)              # older actualised quarter -> actual price


# ---------- reconciliation on random clean data ----------

def random_cycle(cycle, seed, keys=6):
    rnd = random.Random(seed)
    return df(*[
        row(cycle=cycle, key=f"Key {k}", quarter=q,
            forecast_price=rnd.uniform(5, 15), forecast_volume=rnd.uniform(50, 500),
            display_fx=(f := rnd.uniform(0.8, 1.2)), fx=f, avg_eur_rate_lc=1 / f,
            oc_eq_lc=(k % 2 == 0), emb_factor_coc=rnd.uniform(-.03, .03),
            emb_factor_yoy=rnd.uniform(-.03, .03), emb_factor_qoq=rnd.uniform(-.03, .03))
        for k, q in itertools.product(range(keys), QUARTERS)
    ])


@pytest.mark.parametrize("mode", ["coc", "yoy", "qoq"])
def test_every_line_reconciles_without_gating(mode):
    cur, prev = random_cycle("Oct", 1), random_cycle("Sep", 2)
    out = {"coc": lambda: coc(cur, prev), "yoy": lambda: yoy(cur), "qoq": lambda: qoq(cur)}[mode]()
    assert len(out) == len(cur)
    has_base = out.base_spend != 0                          # lines with nothing to compare are covered by the quirk tests
    assert has_base.sum() >= len(out) / 2
    assert (out[has_base].unexplained.abs() < 0.01).all()
    assert ((out.price - out.nmci - out.direct_fx - out.embedded_fx).abs() < 1e-9).all()
    s = summarise(out)
    land = s["steps"][0]["value"] + sum(x["value"] for x in s["steps"][1:-1])
    assert land == pytest.approx(s["steps"][-1]["value"])
