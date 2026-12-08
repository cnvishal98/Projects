"""Hand-checked NMCI breakdown cases (07.02 / 07.01 / 07.03 'Feedstock Impacts', 14.26-14.28)."""

from __future__ import annotations

import pandas as pd
import pytest

from engine import nmci_breakdown as nb

IDX0 = dict(idx_gross=0.0, idx_fs_wo=0.0, idx_fs=0.0, idx_cc_wo=0.0, idx_cc=0.0, idx_forex=0.0, idx_final=0.0)


def _rows(quarters, n_act, **per_q):
    out = []
    for i, q in enumerate(quarters):
        r = dict(key="A", quarter=q, actualised=i < n_act, price_validation=0, price_oc=10.0, actual_price_oc=10.0,
                 churn_coc=False, wap_oc=0.0, cpe_price_oc=0.0, override_price_oc=0.0, price_source="Index Applied on Pre. Quarter Price",
                 oc_to_eur_prev=0.5, price_index_model=False, pyq3="FY25-Q3", forecast_price=10.0, fx=1.0, **IDX0)
        for k, v in per_q.items():
            r[k] = v[i]
        out.append(r)
    return pd.DataFrame(out)


def _lines(quarters, **per_q):
    base = dict(base_price=10.0, base_spend=1000.0, cur_price=10.0, cur_volume=100.0, cur_spend=1000.0, nmci=0.0,
                direct_fx=0.0, embedded_fx=0.0)
    return pd.DataFrame([dict(key="A", quarter=q, **{k: per_q.get(k, [v] * len(quarters))[i] for k, v in base.items()})
                         for i, q in enumerate(quarters)])


def _get(res, q, part):
    return float(res.set_index("quarter").at[q, f"nmci_{part}"])


def test_parts_add_up_to_nmci():
    Q = ["FY26-Q1", "FY26-Q2", "FY26-Q3"]
    res = nb.qoq(_lines(Q, nmci=[5.0, -7.0, 3.0]), _rows(Q, 2, idx_gross=[0.0, 0.0, 0.02]))
    assert (res[nb.COLS].sum(axis=1) - pd.Series([5.0, -7.0, 3.0])).abs().max() < 1e-9


def test_qoq_breakdown():
    Q = ["FY26-Q1", "FY26-Q2", "FY26-Q3"]
    rows = _rows(Q, 2, idx_gross=[0, 0, 0.02], idx_fs=[0, 0, 0.03], idx_fs_wo=[0, 0, 0.03], idx_cc_wo=[0, 0, 0.01],
                 idx_cc=[0, 0, 0.015], idx_forex=[0, 0, 0.005])
    lines = _lines(Q, cur_price=[10, 11, 10], embedded_fx=[0, 2, 5], direct_fx=[0, 1, 0], nmci=[0, -103, 0])
    r = nb.qoq(lines, rows)
    assert _get(r, "FY26-Q2", "actualization") == pytest.approx((10 - 11) * 100 - 1 - 2)   # t < base quarter
    assert _get(r, "FY26-Q3", "actualization") == 0
    assert _get(r, "FY26-Q3", "gross_feedstock") == pytest.approx(-10 * 0.02 * 100)
    assert _get(r, "FY26-Q3", "net_feedstock") == pytest.approx(-10 * 0.03 * 100 + 20)
    # blueprint quirk: the -1 covers the whole IF, so the override part is -(P x fs x V - Gross - Net)
    assert _get(r, "FY26-Q3", "feedstock_override") == pytest.approx(-(30 + 20 + 10))
    assert _get(r, "FY26-Q3", "conversion") == pytest.approx(-10)
    assert _get(r, "FY26-Q3", "conversion_override") == pytest.approx(-15 + 10)
    assert _get(r, "FY26-Q3", "forex") == pytest.approx(-5 - 5)


def test_qoq_price_index_model_and_zero_spend():
    Q = ["FY26-Q1", "FY26-Q2"]
    rows = _rows(Q, 1, idx_gross=[0, 0.02], price_index_model=[True, True])
    assert _get(nb.qoq(_lines(Q, nmci=[0, 9]), rows), "FY26-Q2", "gross_feedstock") == 0
    assert _get(nb.qoq(_lines(Q, nmci=[0, 9]), rows), "FY26-Q2", "others") == 9
    rows = _rows(Q, 1, idx_gross=[0, 0.02])
    assert _get(nb.qoq(_lines(Q, base_spend=[0, 0]), rows), "FY26-Q2", "gross_feedstock") == 0


def test_yoy_base_actualization_and_feedstock():
    Q = ["FY25-Q1", "FY25-Q2", "FY25-Q3", "FY25-Q4", "FY26-Q1"]
    rows = _rows(Q, 5, idx_final=[0, 0, 0, 0, 0.1], idx_gross=[0, 0, 0, 0, 0.1])
    lines = _lines(Q, cur_price=[10, 10, 10, 10, 12])
    r = nb.yoy(lines, rows)
    # C4 = (P[t-1] x (1 + index[t]) - P[t]) x V = (11 - 12) x 100; C1-C3 = 0 (flat history)
    assert _get(r, "FY26-Q1", "base_actualization") == pytest.approx(-100)
    assert _get(r, "FY26-Q1", "gross_feedstock") == pytest.approx(-10 * 0.1 * 100)   # -PY price x (prod - 1) x V


def test_yoy_base_actualization_skips_a_missing_quarter():
    Q = ["FY25-Q1", "FY25-Q2", "FY25-Q3", "FY25-Q4", "FY26-Q1"]
    rows = _rows(Q, 5, idx_final=[0, 0, 0, 0.05, 0.1])
    lines = _lines(Q, cur_price=[10, 10, 10, 0, 12], cur_volume=[100, 100, 100, 0, 100])
    r = nb.yoy(lines, rows)
    # spend[t-1] = 0 -> C4 uses P[t-2] x R(1) x R(0); C3 = 0 because spend[t-1] = 0
    assert _get(r, "FY26-Q1", "base_actualization") == pytest.approx((10 * 1.05 * 1.1 - 12) * 100)


def test_coc_baseline_and_cumulative_factors():
    Q = ["FY26-Q1", "FY26-Q2", "FY26-Q3", "FY26-Q4"]
    cur = _rows(Q, 2, idx_gross=[0, 0, 0.02, 0.01], idx_cc_wo=[0, 0, 0.004, 0.002])
    prev = _rows(Q, 1, forecast_price=[10, 11, 11, 11], idx_final=[0, 0, 0.05, 0.02], idx_gross=[0, 0, 0.04, 0.03],
                 idx_cc_wo=[0, 0, 0.009, 0.002])
    lines = _lines(Q, cur_price=[5, 5, 5, 5], cur_volume=[100, 100, 100, 200])
    r = nb.coc(lines, cur, prev)
    # Find Base Quarter = previous quarter (FY26-Q2): previous-cycle price 11 (snapshot) vs actual 10, in OC
    assert _get(r, "FY26-Q3", "baseline") == pytest.approx((11 - 10) * 1.05 * 100 * 0.5)
    assert _get(r, "FY26-Q4", "baseline") == pytest.approx((11 - 10) * 1.05 * 1.02 * 200 * 0.5)
    assert _get(r, "FY26-Q3", "gross_feedstock") == 0                         # 0 in the base quarter
    cf = 1.04 * 1.03 - 1.02 * 1.01
    assert _get(r, "FY26-Q4", "gross_feedstock") == pytest.approx(cf * 200 * 5)
    assert _get(r, "FY26-Q4", "conversion") == pytest.approx((1.009 * 1.002 - 1.004 * 1.002) * 200 * 5)


def test_coc_cpe_base_quarter():
    Q = ["FY26-Q1", "FY26-Q2", "FY26-Q3", "FY26-Q4"]
    src = ["Actualized Price", "Actualized Price", "CPE", "Index Applied on Pre. Quarter Price"]
    cur = _rows(Q, 2, price_source=src, cpe_price_oc=[0, 0, 9, 0], idx_cc_wo=[0, 0, 0, 0.004])
    prev = _rows(Q, 1, idx_final=[0, 0, 0.05, 0.02], idx_cc_wo=[0, 0, 0, 0.009])
    r = nb.coc(_lines(Q, nmci=[0, 0, 4, 0]), cur, prev)
    assert _get(r, "FY26-Q3", "baseline") == 0                                # CPE base quarter: no baseline at BQ
    assert _get(r, "FY26-Q4", "baseline") == 0                                # prices equal at FBQ = BQ
    assert _get(r, "FY26-Q4", "conversion") == pytest.approx(round(1.009 - 1.004, 2) * 100 * 10)   # d = 1: ROUND(.., 2)
