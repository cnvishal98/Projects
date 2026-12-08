"""Exchange rates (Anaplan 00.05 Exchange Rate / Exchage Rate @ 5Key).

Rates are stored per cycle x currency x quarter as *units of currency per 1 EUR* (END EUR, AVG EUR) and per
1 USD (END USD, AVG USD), as in 00.05. Everything else is derived:

    End Rate to LC  = 1 if OC = LC else END EUR[LC] / END EUR[OC]       (OC price -> LC price)
    OC to EUR       = End Rate to LC / AVG EUR[LC]                       (OC price -> EUR price)
    Final End rate  = END EUR if the currency region is EU, else END USD (14.10 / 14.14 / 16.01)

Pure: DataFrames in, DataFrames out.
"""

from __future__ import annotations

import numpy as np
import pandas as pd

RATE_COLS = ["avg_eur", "end_eur", "avg_usd", "end_usd"]


def _div(a, b):
    a, b = np.asarray(a, float), np.asarray(b, float)
    out = np.zeros_like(a)
    np.divide(a, b, out=out, where=b != 0)
    return out


def key_rates(keys: pd.DataFrame, fx: pd.DataFrame) -> pd.DataFrame:
    """Per key x quarter for ONE cycle's rates. keys: key, oc, lc. fx: currency, quarter, avg_eur, end_eur, ...
    Returns key, quarter, end_rate_to_lc, oc_to_eur, avg_eur_lc."""
    r = fx[["currency", "quarter", "avg_eur", "end_eur"]]
    k = keys[["key", "oc", "lc"]]
    quarters = pd.DataFrame({"quarter": pd.Series(sorted(r["quarter"].astype(str).unique()), dtype=object)})
    oc = r[["currency", "quarter", "end_eur"]].rename(columns={"currency": "oc", "end_eur": "end_eur_oc"})
    lc = r.rename(columns={"currency": "lc", "end_eur": "end_eur_lc", "avg_eur": "avg_eur_lc"})
    g = (k.merge(quarters, how="cross")
          .merge(oc, on=["oc", "quarter"], how="left")
          .merge(lc, on=["lc", "quarter"], how="left"))
    same = (g["oc"] == g["lc"]).to_numpy()
    erl = np.where(same, 1.0, _div(g["end_eur_lc"].fillna(0), g["end_eur_oc"].fillna(0)))
    g["end_rate_to_lc"] = erl
    g["oc_to_eur"] = _div(erl, g["avg_eur_lc"].fillna(0))
    g["avg_eur_lc"] = g["avg_eur_lc"].fillna(0.0)
    return g[["key", "quarter", "end_rate_to_lc", "oc_to_eur", "avg_eur_lc"]]


def final_end_rate(fx: pd.DataFrame, currency: str, region_eu: bool) -> pd.Series:
    """'Final End rate' of a currency by quarter, for one cycle: END EUR in the EU region, else END USD."""
    col = "end_eur" if region_eu else "end_usd"
    s = fx[fx["currency"] == currency].set_index("quarter")[col]
    return s.astype(float)
