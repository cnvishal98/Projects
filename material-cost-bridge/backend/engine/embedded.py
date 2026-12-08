"""Embedded currency factors (Anaplan 06.02 Embedded Exposure % -> 06.03 Embedded Exposure Factor), for one cycle.

Exposure % is entered per embedded key x embedded currency x quarter (06.02). With
    END rate to LC     = 1 if embedded currency = LC else END EUR[LC] / END EUR[embedded currency]
    Average rate to EUR = END rate to LC / AVG EUR[LC]
each factor is summed over the embedded currencies of the key:
    COC (original / local display, used by 04.02) = Exposure % / ERL x (ERL - ERL[previous cycle])
    COC (EUR display, used by 07.02)              = Exposure % / ARE x (ARE - ARE[previous cycle])
    YOY                                           = Exposure % x (ERL[same quarter last year] - ERL) / ERL
    QOQ                                           = Exposure % x (ERL[previous quarter] - ERL) / ERL
COC is (new - old) while YOY / QOQ are (old - new); 07.02 multiplies by -1, so all three use one sign in the
impacts (this settles what looked like a sign inconsistency).

Embedded key (00.01): Finished Products  country code - GLI code - supplier code;
                      otherwise          country code - purchase commodity code - MUC code.
"""

from __future__ import annotations

import numpy as np
import pandas as pd

from engine.impacts import quarter_index

OUT = ["embedded_key", "quarter", "coc_oc", "coc_eur", "yoy", "qoq"]


def embedded_key(keys: pd.DataFrame) -> pd.Series:
    fp = keys["category"].astype(str).str.upper().eq("FINISHED PRODUCTS")
    a = keys["country_code"].astype(str) + "-" + keys["material_code"].astype(str) + "-" + keys["supplier_code"].astype(str)
    b = keys["country_code"].astype(str) + "-" + keys["purchase_commodity"].astype(str) + "-" + keys["muc"].astype(str)
    return pd.Series(np.where(fp, a, b), index=keys.index)


def _rates(fx: pd.DataFrame) -> pd.DataFrame:
    r = fx[["currency", "quarter", "end_eur", "avg_eur"]].copy()
    r["qi"] = r["quarter"].map(quarter_index)
    return r


def factors(exposure: pd.DataFrame, key_lc: pd.DataFrame, fx: pd.DataFrame, fx_prev: pd.DataFrame | None) -> pd.DataFrame:
    """exposure: embedded_key, currency, quarter, exposure_pct (this cycle).
    key_lc: embedded_key, lc (one local currency per embedded key). fx / fx_prev: this / previous cycle's rates."""
    if exposure.empty:
        return pd.DataFrame(columns=OUT)
    e = exposure.merge(key_lc.drop_duplicates("embedded_key"), on="embedded_key", how="inner")
    e["qi"] = e["quarter"].map(quarter_index)
    e["exp"] = pd.to_numeric(e["exposure_pct"], errors="coerce").fillna(0.0)

    def erl_are(rates: pd.DataFrame, shift: int = 0) -> tuple[np.ndarray, np.ndarray]:
        r = rates.copy()
        r["qi"] += shift
        emb = e[["currency", "qi"]].merge(r[["currency", "qi", "end_eur"]], on=["currency", "qi"], how="left")["end_eur"]
        loc = e[["lc", "qi"]].merge(r.rename(columns={"currency": "lc"})[["lc", "qi", "end_eur", "avg_eur"]], on=["lc", "qi"], how="left")
        emb, end_lc, avg_lc = (s.fillna(0.0).to_numpy(float) for s in (emb, loc["end_eur"], loc["avg_eur"]))
        same = (e["currency"] == e["lc"]).to_numpy()
        erl = np.where(same, 1.0, np.divide(end_lc, emb, out=np.zeros_like(end_lc), where=emb != 0))
        are = np.divide(erl, avg_lc, out=np.zeros_like(erl), where=avg_lc != 0)
        return erl, are

    cur = _rates(fx)
    erl, are = erl_are(cur)
    erl_py, _ = erl_are(cur, 4)        # rate of the same quarter last year, moved onto this quarter
    erl_pq, _ = erl_are(cur, 1)
    if fx_prev is not None and len(fx_prev):
        erl_pc, are_pc = erl_are(_rates(fx_prev))
    else:
        erl_pc, are_pc = np.zeros_like(erl), np.zeros_like(are)

    x = e["exp"].to_numpy(float)
    ok = (erl != 0) & (erl_pc != 0)
    e["coc_oc"] = np.where(ok, np.divide(x, erl, out=np.zeros_like(x), where=erl != 0) * (erl - erl_pc), 0.0)
    ok = (are != 0) & (are_pc != 0)
    e["coc_eur"] = np.where(ok, np.divide(x, are, out=np.zeros_like(x), where=are != 0) * (are - are_pc), 0.0)
    e["yoy"] = np.divide(x * (erl_py - erl), erl, out=np.zeros_like(x), where=erl != 0)
    e["qoq"] = np.divide(x * (erl_pq - erl), erl, out=np.zeros_like(x), where=erl != 0)
    return e.groupby(["embedded_key", "quarter"], as_index=False)[["coc_oc", "coc_eur", "yoy", "qoq"]].sum()[OUT]
