"""Weighted-average prices (Anaplan 16.01 Weighted Average Price, 05.03 Avg Price at PAM 5 Key Top), for one cycle.

Both work on the PAM 5 key (the Interspec / Basepack key): keys that share it are pooled, which is how a new
material code inherits the price history of the code it replaces (code churn).

16.01, per PAM key x quarter:
    Spend in OC = actualised quarter (this cycle): sum of actual OC spend, else sum of the previous cycle's
                  snapshot spend (05.10 price x 05.11 volume)
    Volume      = sum of actual volume with non-zero spend; if that is 0, the previous cycle's snapshot volume
                  (lines with a price)
    WAP in OC   = Spend in OC / Volume
    WAP (EUR)   = actual EUR spend / Volume if non-zero, else WAP in OC x OC to EUR of the previous cycle
05.03, per PAM key x quarter, from the previous cycle's snapshot:
    New keys (previous-cycle GLI type New):  sum of price x volume / sum of volume
    otherwise: the price of the most recently created key in the PAM key (among keys with a price)
04.02 Weighted Average Price = 05.03 for Top + New keys, else 16.01 WAP in OC.
"""

from __future__ import annotations

import numpy as np
import pandas as pd


def _div(a, b):
    a, b = np.asarray(a, float), np.asarray(b, float)
    out = np.zeros_like(a)
    np.divide(a, b, out=out, where=b != 0)
    return out


def wap_1601(keys: pd.DataFrame, actuals: pd.DataFrame, actualised: set[str], snap: pd.DataFrame,
             quarters: list[str], oc_to_eur_prev: pd.DataFrame) -> pd.DataFrame:
    """keys: key, pam_key. actuals (this cycle's actualised quarters only): key, quarter, actual_volume,
    actual_spend_oc, actual_spend_eur. snap (previous cycle): key, quarter, price_oc, volume.
    oc_to_eur_prev: key, quarter, oc_to_eur (previous cycle). Returns key, quarter, wap_oc, wap_eur."""
    grid = keys[["key", "pam_key"]].merge(pd.DataFrame({"quarter": quarters}), how="cross")
    g = (grid.merge(actuals[["key", "quarter", "actual_volume", "actual_spend_oc", "actual_spend_eur"]], on=["key", "quarter"], how="left")
             .merge(snap[["key", "quarter", "price_oc", "volume"]], on=["key", "quarter"], how="left")).fillna(0.0)
    g["act_q"] = g["quarter"].isin(actualised)
    g["snap_spend"] = g["price_oc"] * g["volume"]
    g["nz_vol"] = np.where(g["actual_spend_oc"] != 0, g["actual_volume"], 0.0)
    g["snap_nz_vol"] = np.where(g["price_oc"] != 0, g["volume"], 0.0)
    p = g.groupby(["pam_key", "quarter"]).agg(act_spend=("actual_spend_oc", "sum"), snap_spend=("snap_spend", "sum"),
                                               nz=("nz_vol", "sum"), snz=("snap_nz_vol", "sum"), eur=("actual_spend_eur", "sum"),
                                               act_q=("act_q", "first")).reset_index()
    spend = np.where(p["act_q"], p["act_spend"], p["snap_spend"])
    vol = np.where(p["nz"] != 0, p["nz"], p["snz"])
    p["wap_oc"] = _div(spend, vol)
    p["wap_eur_raw"] = _div(p["eur"], vol)
    out = grid.merge(p[["pam_key", "quarter", "wap_oc", "wap_eur_raw"]], on=["pam_key", "quarter"], how="left")
    out = out.merge(oc_to_eur_prev[["key", "quarter", "oc_to_eur"]], on=["key", "quarter"], how="left").fillna(0.0)
    out["wap_eur"] = np.where(out["wap_eur_raw"] != 0, out["wap_eur_raw"], out["wap_oc"] * out["oc_to_eur"])
    return out[["key", "quarter", "wap_oc", "wap_eur"]]


def top_avg_0503(keys: pd.DataFrame, snap: pd.DataFrame) -> pd.DataFrame:
    """keys: key, pam_key, creation_date. snap (previous cycle): key, quarter, price_oc, volume, gli_type.
    Returns key, quarter, top_avg_oc (the PAM key's value, repeated on each key)."""
    k = keys[["key", "pam_key", "creation_date"]].copy()
    k["cd"] = pd.to_datetime(k["creation_date"], errors="coerce")
    s = snap[["key", "quarter", "price_oc", "volume", "gli_type"]].merge(k[["key", "pam_key", "cd"]], on="key", how="inner")
    # Rank by creation date among the PAM key's codes that HAVE a previous-cycle price in the quarter (assumption:
    # a new code with no price yet must not hide the price of the code it replaces).
    priced = s["price_oc"] != 0
    s["rank"] = s["cd"].where(priced).groupby([s["pam_key"], s["quarter"]]).rank(ascending=False, method="first")
    new = s["gli_type"].astype(str).eq("New")
    s["top_new"] = np.where(new, s["price_oc"] * s["volume"], 0.0)
    s["top_exist"] = np.where(s["rank"] == 1, s["price_oc"], 0.0)
    s["vol_exist"] = np.where((s["top_exist"] != 0) & s["gli_type"].astype(str).eq("Existing"), 1.0, 0.0)
    s["vol_top"] = np.where(new & (s["top_new"] != 0), s["volume"], 0.0)
    p = s.groupby(["pam_key", "quarter"])[["top_new", "top_exist", "vol_exist", "vol_top"]].sum().reset_index()
    p["top_avg_oc"] = np.where(p["top_new"] != 0, _div(p["top_new"], p["vol_top"]), _div(p["top_exist"], p["vol_exist"]))
    return k[["key", "pam_key"]].merge(p[["pam_key", "quarter", "top_avg_oc"]], on="pam_key", how="inner")[["key", "quarter", "top_avg_oc"]]
