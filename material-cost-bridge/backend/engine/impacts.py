"""Cost impact engine: COC, YOY and QOQ impacts, replicating the Anaplan impact modules.

Source of the logic: the Anaplan model's impact modules (07.02 COC, 07.01 YOY, 07.03 QOQ),
as documented in docs/anaplan_logic.md. Anaplan behaviour is replicated exactly, including the
quirks listed in that document, so results can be matched to Anaplan line by line.

Sign convention (as in Anaplan): a POSITIVE impact is a SAVING (cost went down).
    base_spend - (price + volume) == current_spend      when no gating applies
    price == nmci + direct_fx + embedded_fx              always

Pure functions: DataFrames in, DataFrames out, no I/O.

Input: one row per cycle x key x quarter with these columns
    cycle            str    forecast cycle name
    key              str    the 5-key (any unique line identifier)
    currency         str    original currency (optional; FX for the comparison period is looked up
                            by currency x quarter, falling back to key x quarter if absent)
    quarter          str    'FY27-Q1' style label (also accepts '2027-Q1' / '2027Q1')
    actualised       bool   quarter is actualised in this cycle
    last_actualised  bool   the most recent actualised quarter
    actual_price     float  actual price, display currency (00.03)
    actual_volume    float  actual volume (00.03)
    actual_spend     float  actual spend, display currency (00.03)
    forecast_price   float  final forecast price, original currency (04.02)
    forecast_volume  float  forecast volume (00.04)
    display_fx       float  OC to EUR (00.05: End Rate to LC / AVG EUR[LC])
    fx               float  End Rate to LC (00.05 'Display Currency Exchange Rate.' for EUR), used for direct currency
    avg_eur_rate_lc  float  AVG EUR of the local currency (QOQ direct currency only)
    oc_eq_lc         bool   original currency equals local currency
    emb_factor_coc   float  06.03 COC embedded factor
    emb_factor_yoy   float  06.03 YOY embedded factor
    emb_factor_qoq   float  06.03 QOQ embedded factor
    price_validation int    1 = outlier without approval -> current price and spend set to 0
    churn_coc        bool   COC GLI code churn applies (flag on, not excluded, type COC, within deviation band)
    churn_yoy        bool   YOY GLI code churn applies (04.04 GLI Type - YOY, within deviation band)
    wap_price        float  weighted average price, display currency (16.01)
"""

from __future__ import annotations

import re

import numpy as np
import pandas as pd

IMPACTS = ["price", "volume", "direct_fx", "embedded_fx", "nmci"]
OUT_COLS = [
    "key", "quarter",
    "base_price", "base_volume", "base_spend",
    "cur_price", "cur_volume", "cur_spend",
    *IMPACTS, "unexplained", "excluded_spend",
]

_Q = re.compile(r"^(?:FY)?(\d{2,4})-?Q([1-4])$", re.I)


def quarter_index(label: str) -> int:
    """Ordinal for a quarter label, so PREVIOUS and 'same quarter last year' are arithmetic."""
    m = _Q.match(str(label).strip())
    if not m:
        raise ValueError(f"Quarter label not understood: {label!r} (expected e.g. 'FY27-Q1')")
    return int(m.group(1)) * 4 + int(m.group(2)) - 1


def quarter_label(qi: int) -> str:
    return f"FY{qi // 4}-Q{qi % 4 + 1}"


def month_ord(m: str) -> int:
    """Month 'YYYY-MM' as an ordinal (months since year 2000)."""
    y, mm = str(m).split("-")[:2]
    return (int(y) % 100) * 12 + int(mm) - 1


def _num(s: pd.Series) -> np.ndarray:
    return pd.to_numeric(s, errors="coerce").fillna(0.0).to_numpy(dtype=float)


def _flag(s: pd.Series) -> np.ndarray:
    return s.fillna(False).astype(bool).to_numpy()


def _div(a: np.ndarray, b: np.ndarray) -> np.ndarray:
    out = np.zeros_like(a, dtype=float)
    np.divide(a, b, out=out, where=b != 0)
    return out


def current_values(rows: pd.DataFrame) -> pd.DataFrame:
    """Current price / volume / spend (display currency), shared by all three modules.

    Price  = 0 if Price Validation <> 0; actual price if actualised; else forecast price x display FX
    Volume = actual volume if actualised, else forecast volume (04.02 CC Volume; never zeroed)
    Spend  = 0 if Price Validation <> 0; actual spend if actualised; else volume x price
    `excluded_spend` keeps the spend a validated line would have had (not an Anaplan line item; for reporting).
    """
    df = rows.copy()
    act = _flag(df["actualised"])
    pv = _num(df["price_validation"]) != 0
    fp = _num(df["forecast_price"]) * _num(df["display_fx"])
    price = np.where(act, _num(df["actual_price"]), fp)
    df["cur_volume"] = np.where(act, _num(df["actual_volume"]), _num(df["forecast_volume"]))
    spend = np.where(act, _num(df["actual_spend"]), df["cur_volume"] * price)
    df["cur_price"] = np.where(pv, 0.0, price)
    df["cur_spend"] = np.where(pv, 0.0, spend)
    df["excluded_spend"] = np.where(pv, spend, 0.0)
    df["qi"] = df["quarter"].map(quarter_index)
    return df


def _fx_lookup(cur: pd.DataFrame, src: pd.DataFrame, shift: int, name: str) -> np.ndarray:
    """FX of the comparison period. FX belongs to a currency, so look it up by currency x quarter
    when a currency column exists (a new key in a known currency still gets its rate).
    Missing rate (start of the timeline) -> current rate, i.e. no FX movement."""
    by = "currency" if "currency" in cur.columns and "currency" in src.columns else "key"
    fx = src[[by, "qi", "fx"]].drop_duplicates([by, "qi"]).copy()
    fx["qi"] += shift
    m = cur[[by, "qi", "fx"]].merge(fx.rename(columns={"fx": name}), on=[by, "qi"], how="left")
    return np.where(m[name].isna(), _num(m["fx"]), _num(m[name]))


def _finish(df, pp, pv, ps, price, volume, direct, embedded) -> pd.DataFrame:
    """Price Validation <> 0 zeroes Price, Direct, Embedded and NMCI (not Volume: in every module the
    Volume impact is computed from the zeroed current spend/price instead)."""
    ok = _num(df["price_validation"]) == 0
    df["base_price"], df["base_volume"], df["base_spend"] = pp, pv, ps
    df["price"] = np.where(ok, price, 0.0)
    df["volume"] = volume
    df["direct_fx"] = np.where(ok, direct, 0.0)
    df["embedded_fx"] = np.where(ok, embedded, 0.0)
    df["nmci"] = df["price"] - (df["direct_fx"] + df["embedded_fx"])
    df["unexplained"] = df["base_spend"] - df["price"] - df["volume"] - df["cur_spend"]
    return df[OUT_COLS].sort_values(["key", "quarter"], key=lambda s: s.map(quarter_index) if s.name == "quarter" else s).reset_index(drop=True)


def plain(df: pd.DataFrame) -> pd.DataFrame:
    """Category columns (how the pipeline stores repeated text) back to plain text for the calculations."""
    cat = [c for c in df.columns if isinstance(df[c].dtype, pd.CategoricalDtype)]
    return df.astype({c: object for c in cat}) if cat else df


def coc(current: pd.DataFrame, previous: pd.DataFrame, *, pre_validation: bool = False) -> pd.DataFrame:
    """07.02 COC impact: current cycle vs previous cycle, same key and quarter.

    pre_validation=True gives the 'a' line items used by price validation (Forecast Pricea, NMCIa):
    no Price Validation, and the impact formulas without the code churn branch (the base price still
    uses the weighted-average price for churn keys, as Previous Cycle Price does)."""
    current = plain(current)
    previous = plain(previous)
    if pre_validation:
        current = current.assign(price_validation=0)
    cur = current_values(current)
    prv_all = current_values(previous.assign(price_validation=0))
    prv = prv_all[["key", "qi", "forecast_price", "display_fx", "cur_volume"]]
    prv = prv.rename(columns={"forecast_price": "snap_fp", "display_fx": "snap_dfx", "cur_volume": "snap_vol"})
    df = cur.merge(prv, on=["key", "qi"], how="left")
    df["prev_fx"] = _fx_lookup(cur, prv_all, 0, "prev_fx")

    act = _flag(df["actualised"])
    last = _flag(df["last_actualised"])
    churn_q = _flag(df["churn_coc"]) & ~act             # WAP base price and churn volume: forecast quarters only
    churn = np.zeros(len(df), bool) if pre_validation else churn_q
    use_snap = ~act | last                              # snapshot for last actualised + forecast quarters
    snap_price = _num(df["snap_fp"]) * _num(df["snap_dfx"])
    snap_vol = _num(df["snap_vol"])

    pp = np.where(churn_q, _num(df["wap_price"]), np.where(use_snap, snap_price, _num(df["actual_price"])))
    pv = np.where(use_snap, snap_vol, _num(df["actual_volume"]))
    ps = np.where(use_snap, pp * pv, _num(df["actual_spend"]))
    cp, cv, cs = df["cur_price"].to_numpy(), df["cur_volume"].to_numpy(), df["cur_spend"].to_numpy()

    gate = np.where(churn, (pp == 0) | (cp == 0), (ps == 0) | (cs == 0))
    price = np.where(gate, 0.0, (pp - cp) * cv)
    either_zero = (ps == 0) | (cs == 0)
    volume = np.where(churn, -cs - price, np.where(either_zero, ps - cs, (pv - cv) * pp))

    oc_lc = _flag(df["oc_eq_lc"])
    fx, prev_fx = _num(df["fx"]), _num(df["prev_fx"])
    direct = np.where(gate | oc_lc, 0.0, _div(cs, fx) * (prev_fx - fx))
    embedded = np.where(gate | ~oc_lc, 0.0, cs * _num(df["emb_factor_coc"]) * -1.0)

    return _finish(df, pp, pv, ps, price, volume, direct, embedded)


def yoy(cycle_rows: pd.DataFrame) -> pd.DataFrame:
    """07.01 YOY impact: each quarter vs the same quarter one year earlier, same cycle."""
    cycle_rows = plain(cycle_rows)
    cur = current_values(cycle_rows)
    py = cur[["key", "qi", "cur_price", "cur_volume", "cur_spend", "wap_price"]].copy()
    py["qi"] += 4
    py = py.rename(columns={"cur_price": "py_price", "cur_volume": "py_vol", "cur_spend": "py_spend", "wap_price": "py_wap"})
    df = cur.merge(py, on=["key", "qi"], how="left")
    df["py_fx"] = _fx_lookup(cur, cur, 4, "py_fx")

    churn = _flag(df["churn_yoy"])
    pyv, py_cp, py_cs = _num(df["py_vol"]), _num(df["py_price"]), _num(df["py_spend"])
    pp = np.where(churn, _num(df["py_wap"]), py_cp)
    ps = np.where(churn, pp * pyv, py_cs)
    cp, cv, cs = df["cur_price"].to_numpy(), df["cur_volume"].to_numpy(), df["cur_spend"].to_numpy()

    price = np.where(np.where(churn, (pp == 0) | (cp == 0), (ps == 0) | (cs == 0)), 0.0, (pp - cp) * cv)
    either_zero = (ps == 0) | (cs == 0)
    volume = np.where(churn, -(cs - price), np.where(either_zero, ps - cs, (pyv - cv) * pp))

    # currency gates look at the PY quarter's own current price / spend, not the churn (WAP) base
    fx_gate = np.where(churn, (py_cp == 0) | (cp == 0), (py_cs == 0) | (cs == 0))
    oc_lc = _flag(df["oc_eq_lc"])
    fx = _num(df["fx"])
    direct = np.where(fx_gate | oc_lc, 0.0, _div(cs, fx) * (_num(df["py_fx"]) - fx))
    embedded = np.where(fx_gate | ~oc_lc, 0.0, cs * _num(df["emb_factor_yoy"]))   # no -1 in 07.01

    return _finish(df, pp, pyv, ps, price, volume, direct, embedded)


def qoq(cycle_rows: pd.DataFrame) -> pd.DataFrame:
    """07.03 QOQ impact: each quarter vs PREVIOUS quarter, same cycle."""
    cycle_rows = plain(cycle_rows)
    cur = current_values(cycle_rows)
    pq = cur[["key", "qi", "cur_price", "cur_volume", "cur_spend"]].copy()
    pq["qi"] += 1
    pq = pq.rename(columns={"cur_price": "pq_price", "cur_volume": "pq_vol", "cur_spend": "pq_spend"})
    df = cur.merge(pq, on=["key", "qi"], how="left")
    df["pq_fx"] = _fx_lookup(cur, cur, 1, "pq_fx")

    pp, pv, ps = _num(df["pq_price"]), _num(df["pq_vol"]), _num(df["pq_spend"])
    cp, cv, cs = df["cur_price"].to_numpy(), df["cur_volume"].to_numpy(), df["cur_spend"].to_numpy()

    gate = (ps == 0) | (cs == 0)
    price = np.where(gate, 0.0, (pp - cp) * cv)
    volume = (pv - cv) * pp                              # no zero-spend fallback in 07.03

    oc_lc = _flag(df["oc_eq_lc"])
    fx = _num(df["fx"])
    cs_oc = _div(cs, _num(df["display_fx"]))             # current spend in original currency
    direct = np.where(gate | oc_lc, 0.0, _div(cs_oc * (_num(df["pq_fx"]) - fx), _num(df["avg_eur_rate_lc"])))
    embedded = np.where(gate | ~oc_lc, 0.0, cs_oc * _num(df["emb_factor_qoq"]) * _num(df["display_fx"]))   # x OC to EUR

    return _finish(df, pp, pv, ps, price, volume, direct, embedded)


def summarise(lines: pd.DataFrame) -> dict:
    """Totals and waterfall steps (saving-positive, as in Anaplan).

    Waterfall: Base spend, then each impact subtracted (a saving lowers cost), then
    'Unexplained' (code churn, new keys in QOQ, actual spend != price x volume),
    landing on Current spend. Price is not a step: it equals NMCI + Direct FX + Embedded FX.
    """
    t = {c: float(lines[c].sum()) for c in ["base_spend", "cur_spend", *IMPACTS, "unexplained"]}
    steps = [
        {"step": "Base", "value": t["base_spend"], "total": True},
        {"step": "Volume", "value": -t["volume"]},
        {"step": "NMCI", "value": -t["nmci"]},
        {"step": "Direct FX", "value": -t["direct_fx"]},
        {"step": "Embedded FX", "value": -t["embedded_fx"]},
        {"step": "Unexplained", "value": -t["unexplained"]},
        {"step": "Current", "value": t["cur_spend"], "total": True},
    ]
    return {"totals": t, "steps": steps}
