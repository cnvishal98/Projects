"""Commodity index per cost model (Anaplan 14.04 - 14.21), for one cycle.

    14.18 Final Index = Price Index                       if the model's Price Index applicability is on
                      = Index Override                    else if an override is entered
                      = Feedstock + Conversion Cost + Feedstock Forex + Conversion Forex   otherwise

  Feedstock Index (14.09)      = sum over the model's feedstocks of  QoQ movement x weightage
                                 QoQ movement = override, else buyer input QoQ (Non-CRM), else the lagged
                                 movement of the monthly commodity price (Net if entered, else Gross) (14.23)
  Conversion Cost Index (14.15)= sum over components of  (override or country QoQ input, 14.24) x weightage
  Feedstock Forex (14.10)      = sum of  forex movement(model currency / feedstock currency, lag) x weightage
                                 x (1 + feedstock QoQ movement)
  Conversion Forex (14.14)     = same with the conversion component's currency and QoQ movement
  Feedstock / both forex parts count only if the model's applicability for them is on (14.03).
  The logistics index (14.16/14.17) is calculated in Anaplan but is NOT part of Total Index, so it is not used.

Lags. Commodity price movement uses 3-month windows; the window ends this many months before quarter end:
    No Lag 0, One Quarter 3, Quarter+1 4, Quarter+2 5, Two Quarters 6        (01.05 month parameters)
  movement(q) = avg(window q) / avg(window q-1) - 1   (0 if the earlier window averages 0)
Forex movement uses quarterly Final End rates R:
    No Lag R0/R1-1, One Quarter R1/R2-1, Two Quarters R2/R3-1,
    Quarter+1 (2R1+R2)/(2R2+R3)-1, Quarter+2 (2R2+R3)/(2R3+R4)-1        (Rn = n quarters back)
  Anaplan returns 0 for a division by zero; so does this module.

Pure: DataFrames in, DataFrame out.
"""

from __future__ import annotations

import numpy as np
import pandas as pd

from engine.fx import final_end_rate
from engine.impacts import quarter_index

PRICE_SHIFT = {"No Lag": 0, "One Quarter": 3, "Quarter+1": 4, "Quarter+2": 5, "Two Quarters": 6}
LAGS = list(PRICE_SHIFT)
OUT = ["model", "quarter", "feedstock_index", "conversion_index", "feedstock_forex", "conversion_forex",
       "total_index", "price_index", "final_index",
       # parts used by the NMCI breakdown (14.26 / 14.27): not gated by applicability, as in 14.18
       "gross_feedstock_index", "feedstock_index_wo", "conversion_index_wo"]


def month_ord(m: str) -> int:
    y, mm = str(m).split("-")[:2]
    return (int(y) % 100) * 12 + int(mm) - 1


def quarter_label(qi: int) -> str:
    return f"FY{qi // 4}-Q{qi % 4 + 1}"


def _q_end_month(qi: int) -> int:
    return (qi // 4) * 12 + (qi % 4) * 3 + 2


def price_movement(monthly: dict[int, float], qi: int, lag: str) -> float:
    """14.23 'Final Price QOQ' (or 'Gross QOQ' on gross prices) for one quarter. monthly: month ordinal -> price."""
    if lag not in PRICE_SHIFT:
        return 0.0
    s = PRICE_SHIFT[lag]

    def window(q):
        end = _q_end_month(q) - s
        return sum(monthly.get(m, 0.0) for m in (end - 2, end - 1, end)) / 3

    prev = window(qi - 1)
    return window(qi) / prev - 1 if prev != 0 else 0.0


def forex_movement(rate: dict[int, float], qi: int, lag: str) -> float:
    """14.10 / 14.14 'Forex Movement' for one quarter. rate: quarter index -> exchange rate."""
    R = lambda n: rate.get(qi - n, 0.0)  # noqa: E731

    def ratio(a, b):
        return a / b - 1 if b != 0 else 0.0

    if lag == "No Lag":
        return ratio(R(0), R(1))
    if lag == "One Quarter":
        return ratio(R(1), R(2))
    if lag == "Two Quarters":
        return ratio(R(2), R(3))
    if lag == "Quarter+1":
        return ratio(2 * R(1) + R(2), 2 * R(2) + R(3))
    if lag == "Quarter+2":
        return ratio(2 * R(2) + R(3), 2 * R(3) + R(4))
    return 0.0


def _b(v) -> bool:
    return str(v).strip().lower() in ("true", "1", "yes", "y", "t")


def _f(v) -> float:
    try:
        x = float(v)
        return 0.0 if np.isnan(x) else x
    except (TypeError, ValueError):
        return 0.0


def model_index(*, quarters: list[str], models: pd.DataFrame, model_feedstocks: pd.DataFrame, commodities: pd.DataFrame,
                commodity_prices: pd.DataFrame, buyer_input: pd.DataFrame, model_conversion: pd.DataFrame,
                conversion_cost: pd.DataFrame, price_index: pd.DataFrame, overrides: pd.DataFrame,
                fx: pd.DataFrame, currencies: pd.DataFrame) -> pd.DataFrame:
    """Final Index per model x quarter for ONE cycle (all inputs already filtered to that cycle).

    overrides: model, quarter, item, value  -- item = a feedstock name (14.09 Override QoQ % Movement),
               a conversion component (14.15 Override), or 'Final Index' (14.18 Index Override)."""
    qis = [quarter_index(q) for q in quarters]
    eu = dict(zip(currencies["currency"], currencies["eu_segment"].astype(str).str.upper().eq("EU")))
    com = commodities.set_index("feedstock")

    prices: dict[str, dict[int, float]] = {}
    gross_prices: dict[str, dict[int, float]] = {}
    for f, d in commodity_prices.groupby("feedstock"):
        net = pd.to_numeric(d["net"], errors="coerce").fillna(0.0)
        gross = pd.to_numeric(d["gross"], errors="coerce").fillna(0.0)
        prices[f] = dict(zip(d["month"].map(month_ord), np.where(net != 0, net, gross)))
        gross_prices[f] = dict(zip(d["month"].map(month_ord), gross))
    buyer = {(r.feedstock, quarter_index(r.quarter)): _f(r.qoq) for r in buyer_input.itertuples()}
    conv = {(r.component, r.country, quarter_index(r.quarter)): _f(r.qoq) for r in conversion_cost.itertuples()}
    pidx = {(r.model, quarter_index(r.quarter)): _f(r.index) for r in price_index.itertuples()}
    ovr = {(r.model, quarter_index(r.quarter), str(r.item)): _f(r.value) for r in overrides.itertuples()}

    rate_cache: dict[tuple, dict[int, float]] = {}

    def xrate(model_ccy: str, other_ccy: str) -> dict[int, float]:
        k = (model_ccy, other_ccy)
        if k not in rate_cache:
            region = eu.get(model_ccy, True)
            a = final_end_rate(fx, model_ccy, region)
            b = final_end_rate(fx, other_ccy, region)
            rate_cache[k] = {quarter_index(q): (a.get(q, 0.0) / b.get(q, 0.0) if b.get(q, 0.0) else 0.0) for q in a.index}
        return rate_cache[k]

    # Look-ups built once (not per model and quarter): commodity type and currency, each model's feedstock and
    # conversion lines as plain tuples.
    com_type = {f: str(t) for f, t in zip(com.index, com["type"])}
    com_ccy = {f: c for f, c in zip(com.index, com["currency"])} if "currency" in com.columns else {}

    def lines(df: pd.DataFrame, cols: list[str]) -> dict[str, list[dict]]:
        out: dict[str, list[dict]] = {}
        for r in df[["model", *[c for c in cols if c in df.columns]]].to_dict("records"):
            out.setdefault(r["model"], []).append(r)
        return out

    fs_by = lines(model_feedstocks, ["feedstock", "weightage", "lag", "currency"])
    cc_by = lines(model_conversion, ["component", "weightage", "lag", "currency"])
    fs_prep = {}
    for mdl, fl in fs_by.items():
        out = []
        for f in fl:
            kind = com_type.get(f["feedstock"], "EA")
            ccy = com_ccy.get(f["feedstock"]) if kind.upper() == "EA" and f["feedstock"] in com_type else (f.get("currency") or "")
            out.append((str(f["feedstock"]), f["feedstock"], _f(f["weightage"]), str(f["lag"]), kind.upper().startswith("NON"), ccy))
        fs_prep[mdl] = out
    cc_prep = {mdl: [(str(c["component"]), c["component"], _f(c["weightage"]), str(c["lag"]), c.get("currency") or "")
                     for c in cl] for mdl, cl in cc_by.items()}

    rows = []
    for m in models.itertuples():
        appl = {c: _b(getattr(m, c, False)) for c in ("feedstock", "feedstock_forex", "conversion_forex", "price_index")}
        fs = fs_prep.get(m.model, [])
        cc = cc_prep.get(m.model, [])
        for qi in qis:
            fi = ffx = ci = cfx = gfi = fwo = cwo = 0.0
            for name, feed, w, lag, non, f_ccy in fs:
                o = ovr.get((m.model, qi, name), 0.0)
                if non:
                    base = gross = buyer.get((feed, qi), 0.0)
                else:
                    base = price_movement(prices.get(feed, {}), qi, lag)
                    gross = price_movement(gross_prices.get(feed, {}), qi, lag)
                mv = o if o != 0 else base
                fi += mv * w
                fwo += base * w          # 14.09 'Final QOQ Movement - without Override with Wgt.'
                gfi += gross * w         # 14.09 'QOQ Movement based on Gross Price with Wgt.'
                ffx += forex_movement(xrate(m.currency, f_ccy), qi, lag) * w * (1 + mv) if f_ccy else 0.0
            for name, comp, w, lag, c_ccy in cc:
                o = ovr.get((m.model, qi, name), 0.0)
                raw = conv.get((comp, m.country, qi), 0.0)
                mv = o if o != 0 else raw
                ci += mv * w
                cwo += raw * w           # 14.15 'Final QOQ Movement - without Override with Wgt.'
                cfx += forex_movement(xrate(m.currency, c_ccy), qi, lag) * w * (1 + mv) if c_ccy else 0.0
            fi = fi if appl["feedstock"] else 0.0
            ffx = ffx if appl["feedstock_forex"] else 0.0
            cfx = cfx if appl["conversion_forex"] else 0.0
            total = fi + ci + ffx + cfx
            p = pidx.get((m.model, qi), 0.0) if appl["price_index"] else 0.0
            io = ovr.get((m.model, qi, "Final Index"), 0.0)
            final = p if appl["price_index"] else (io if io != 0 else total)
            rows.append((m.model, quarter_label(qi), fi, ci, ffx, cfx, total, p, final, gfi, fwo, cwo))
    return pd.DataFrame(rows, columns=OUT)
