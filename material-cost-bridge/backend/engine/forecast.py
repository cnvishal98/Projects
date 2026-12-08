"""Forecast Engine (Anaplan 04.02): forecast price per key x quarter for one cycle.

Replicates the four steps documented in docs/anaplan_logic.md:
  1. price source   2. base price (Forecast Price RMPM)   3. index uplift (Final Net index)
  4. final forecast price (incl. embedded factor)
plus CC Volume. Price validation needs the COC NMCI, so it lives in engine/pipeline.py.

Pure function: DataFrames in, DataFrame out. Prices are in original (purchase) currency.

Input `grid`: one row per key x quarter of the cycle, every quarter present, with columns
    key, quarter, actualised, category, gli_tier, gli_status, has_cost_model, oc_eq_lc,
    actual_price_oc, latest4q_price_oc, cpe_price_oc, override_price_oc, wap_0503_oc, wap_1601_oc,
    final_index, price_index (14.18 Price Index, optional), emb_factor_coc, actual_volume, forecast_volume,
    prev_price_oc, prev_source            (previous cycle snapshot, 05.10 / 05.03)
"""

from __future__ import annotations

import numpy as np
import pandas as pd

from engine.impacts import quarter_index

ACT = "Actualized Price"
OVR = "Overrides"
CPE = "CPE"
PCP = "Previous Cycle Price"
PCWAP = "PC Weighted Average Price"
PQA = "PQ Actualized Price"
PCODE = "Previous Code Price"
MISSING = "Missing Price"
PREQ = "Pre. Quarter Price"
IDXPREQ = "Index Applied on Pre. Quarter Price"
ROLLOVER = "Price Rollover"
SOURCES = [ACT, OVR, CPE, PCP, PCWAP, PQA, PCODE, IDXPREQ, PREQ, MISSING]

PACK, FF, FOOD, FP = "Packaging", "F&F", "Food Ingredients", "Finished Products"

OUT = ["key", "quarter", "actualised", "base_quarter", "price_source", "forecast_price_rmpm", "net_index",
       "final_net_index", "embedded_factor", "forecast_price", "cc_volume", "prev_price_oc", "coc_movement", "qoq_movement"]


def _n(s: pd.Series) -> np.ndarray:
    return pd.to_numeric(s, errors="coerce").fillna(0.0).to_numpy(float)


def _b(s: pd.Series) -> np.ndarray:
    return s.fillna(False).astype(bool).to_numpy()


def forecast_cycle(grid: pd.DataFrame, heavy: bool) -> pd.DataFrame:
    g = grid.copy()
    g["qi"] = g["quarter"].map(quarter_index)
    g = g.sort_values(["qi", "key"]).reset_index(drop=True)
    quarters = sorted(g["qi"].unique())
    act_q = sorted(g.loc[_b(g["actualised"]), "qi"].unique())
    fc_q = [q for q in quarters if q not in act_q]
    base_qi = fc_q[0] if fc_q else None

    keys = sorted(g["key"].unique())
    kpos = {k: i for i, k in enumerate(keys)}
    n = len(keys)
    prev_fp = np.zeros(n)                     # PREVIOUS(Forecast Price)
    prev_src = np.array([""] * n, dtype=object)
    prev_l4q = np.zeros(n)                    # previous quarter's latest-4Q actual price
    out = []

    for qi in quarters:
        d = g[g["qi"] == qi].copy()
        idx = d["key"].map(kpos).to_numpy()
        pfp, psrc, pl4q = prev_fp[idx], prev_src[idx], prev_l4q[idx]

        act = _b(d["actualised"])
        cat = d["category"].astype(str).to_numpy()
        pack = cat == PACK
        top = d["gli_tier"].astype(str).to_numpy() == "Top"
        tail = ~top
        new = d["gli_status"].astype(str).to_numpy() == "New"
        cm = _b(d["has_cost_model"])
        cpe, ovr = _n(d["cpe_price_oc"]), _n(d["override_price_oc"])
        wap = np.where(top & new, _n(d["wap_0503_oc"]), _n(d["wap_1601_oc"]))   # 04.02 Weighted Average Price
        pqa = _n(d["latest4q_price_oc"])                                       # PQ Actualized (carried forward)
        prev_price = _n(d["prev_price_oc"])
        is_base = qi == base_qi

        # ---------- step 1: price source ----------
        if heavy:
            if is_base:
                rule = np.select(
                    [cpe != 0, prev_price != 0,
                     pack & tail & new & (wap != 0), pack & tail & ~new & (pqa != 0),
                     pack & top & new & cm & (wap != 0), pack & top & ~new & (pqa != 0),
                     pl4q != 0],
                    [CPE, PCP, PCWAP, PQA, PCODE, PQA, PQA], default=MISSING)
            else:
                rule = np.select(
                    [(cpe != 0) & ~pack, (prev_price != 0) & ~np.isin(cat, [PACK, FF, FOOD]), psrc == MISSING, cm],
                    [CPE, PCP, MISSING, IDXPREQ], default=PREQ)
            src = np.where(act, ACT, np.where(ovr != 0, OVR, rule))
        else:
            # non-heavy cycle: the previous cycle's source (05.03) for every quarter, actualised ones included
            src = d["prev_source"].fillna("").astype(str).to_numpy()

        # ---------- step 2: base price (Forecast Price RMPM), original currency ----------
        if heavy:
            rmpm = np.select(
                [src == ACT, src == OVR, src == CPE, np.isin(src, [PCODE, PCWAP]), src == PQA, np.isin(src, [PREQ, IDXPREQ]), src == PCP],
                [_n(d["actual_price_oc"]), ovr, cpe, wap, pl4q, pfp, prev_price], default=0.0)
        else:
            rmpm = prev_price                    # 05.10 snapshot price, every quarter

        # ---------- step 3: index uplift ----------
        net = np.where(cm, _n(d["final_index"]), 0.0)
        pack_ok = (is_base & np.isin(src, [PCP, PQA])) | (is_base & top & (src == PCODE)) | \
                  (is_base & tail & (src == PCWAP)) | (~is_base & (src == IDXPREQ))
        price_index = _n(d["price_index"]) if "price_index" in d else np.zeros(len(d))
        pack_ok &= ~(tail & (price_index == 0))
        # Actualized is not in the zero list: actualised quarters carry the index too (display only:
        # impacts use actual prices there, and PREVIOUS(Forecast Price) starts from the base quarter)
        fni = np.where(np.isin(src, [CPE, OVR, ROLLOVER, MISSING]), 0.0, np.where(~pack, net, np.where(pack_ok, net, 0.0)))

        # ---------- step 4: final forecast price ----------
        f = _n(d["emb_factor_coc"])
        emb = np.where(_b(d["oc_eq_lc"]) & (f != 1), 1.0 - f, 1.0)
        up = rmpm * (1 + fni)
        tail_pack_case = pack & tail & ((is_base & np.isin(src, [PCP, PQA, PCWAP])) | (~is_base & (src == IDXPREQ)))
        fp = np.select(
            [np.isin(src, [OVR, CPE]),
             np.isin(cat, [FF, FOOD]) & is_base,
             ~pack & np.isin(src, [PCP, PQA, PREQ, IDXPREQ]),
             tail_pack_case],
            [rmpm, rmpm, up / emb, up / emb], default=up)

        vol = np.where(act, _n(d["actual_volume"]), _n(d["forecast_volume"]))
        coc = np.divide(fp, prev_price, out=np.zeros_like(fp), where=prev_price != 0) - np.where(prev_price != 0, 1, 0)
        qoq = np.divide(fp, pfp, out=np.zeros_like(fp), where=pfp != 0) - np.where(pfp != 0, 1, 0)

        out.append(pd.DataFrame({
            "key": d["key"].to_numpy(), "quarter": d["quarter"].to_numpy(), "actualised": act, "base_quarter": is_base,
            "price_source": src, "forecast_price_rmpm": rmpm, "net_index": net, "final_net_index": fni,
            "embedded_factor": emb, "forecast_price": fp, "cc_volume": vol, "prev_price_oc": prev_price,
            "coc_movement": coc, "qoq_movement": qoq,
        }))
        prev_fp[idx], prev_src[idx], prev_l4q[idx] = fp, src, _n(d["latest4q_price_oc"])

    return pd.concat(out, ignore_index=True)[OUT]
