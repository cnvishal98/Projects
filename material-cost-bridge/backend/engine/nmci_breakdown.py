"""NMCI breakdown: splits the NMCI of each key x quarter into its causes, replicating the 'Feedstock Impacts'
line items of the Anaplan impact modules (07.02 COC, 07.01 YOY, 07.03 QOQ) and the factor modules behind them
(14.26 Index % at 5 Key, 14.27 Index cumulative factors, 14.28 Base Actualization Impact).

Sign convention as everywhere: positive = saving. Every part is gated by "base spend = 0 or current spend = 0 -> 0",
and Others = NMCI - the sum of the named parts, so the parts always add up to NMCI.

Index parts per model x quarter (14.18 / 14.26), from engine/index.py:
    gross    Gross Feedstock Index       (gross commodity price movement x weight; buyer QoQ for non-market feedstocks)
    fs_wo    Feedstock Index w/o override (net price movement x weight)
    fs       Feedstock Index with override (and gated by the feedstock applicability)
    cc_wo    Conversion Cost Index w/o override;   cc  with override
    forex    Feedstock Forex + Conversion Forex;    final  14.18 Final Index
Models with a supplier Price Index get 0 for every factor, so their NMCI lands in Others / (Contract) Actualization.

COC (07.02), against the previous cycle (its index parts are the 05.03 snapshot), BQ = base quarter:
    Actualization           t < BQ:  (Pp - Pc) x Vc - Direct - Embedded
    Contract Actualization  t = BQ and CPE flag (CPE at BQ <> 0 and price source = Overrides): same formula
    Baseline                t > BQ, or t = BQ without a CPE base quarter:
                            (Pp_OC[FBQ] - Pc_OC[FBQ]) x PCF[t] x Vc x OC-to-EUR (previous cycle)
    Feedstock / conversion  t <> BQ:  CF[t] x Vc x Pc[FBQ] (minus the parts before it, see below)
    Forex in NMCI           t > BQ:   CF_forex[t] x Vc x Pc[FBQ] - Embedded
  FBQ ('Find Base Quarters' / 14.27 Base Quarter) = BQ if the base quarter has a CPE source or an override price;
      else Previous Year Q3 if the price in the previous quarter is 0; else the previous quarter.
  d = quarters from FBQ to t.  PCF (previous-cycle index cumulative factor) = prod over FBQ+1..t of
      (1 + previous cycle's Final Index), 0 if d <= 0.
  CF (d = 1..5) = prod over FBQ+1..t of (1 + previous cycle's part) - prod of (1 + this cycle's part); 0 otherwise.
      Conversion factors are ROUNDed to 2 decimals when d = 1 (as in the blueprint).
  Gross = CF_gross x ..;  Net = CF_fs_wo x .. - Gross;  Feedstock override = CF_fs x .. - Gross - Net;
  Conversion = CF_cc_wo x ..;  Conversion override = CF_cc x .. - Conversion.

YOY (07.01), against the same quarter last year:
    Base Actualization = C1 + C2 + C3 + C4 (14.28): the gap between each of the last four quarters' price and the
        price the quarter before would have reached with the index and FX movement, carried forward to t:
        R(k) = (1 + Final Index[t-k]) x ERL[t-k] / ERL[t-k-1]   (ERL = End Rate to LC)
        C(m), a = t - m (m = 3, 2, 1, 0 for C1..C4): 0 if spend[a] = 0 (C1-C3);
            spend[a-1] <> 0:  (P[a-1] x R(m) - P[a]) x R(m-1) .. R(0) x V[t]
            else spend[a-2] <> 0:  (P[a-2] x R(m+1) x R(m) - P[a]) x R(m-1) .. R(0) x V[t];  else 0
    Feedstock / conversion / forex = -1 x PY price x Y[t] x Vc (minus earlier parts as for COC; forex minus Embedded)
        with Y = prod over t-3..t of (1 + this cycle's part) - 1.

QOQ (07.03), against the previous quarter:
    Actualization           t < BQ:  (Pq-1 - Pq) x Vq - Direct - Embedded
    Contract Actualization  t = BQ and CPE flag
    Gross = -Pq-1 x gross[t] x Vq;  Net = -Pq-1 x fs[t] x Vq - Gross   (with override, as in the blueprint)
    Feedstock override = -(Pq-1 x fs[t] x Vq - Gross - Net)            (the -1 covers the whole IF, as in the blueprint)
    Conversion = -Pq-1 x cc_wo[t] x Vq;  Conversion override = -(Pq-1 x cc[t] x Vq) - Conversion
    Forex = -Pq-1 x forex[t] x Vq - Embedded;   all 0 for Price Index models.

Pure functions: DataFrames in, DataFrame out.
"""

from __future__ import annotations

import numpy as np
import pandas as pd

from engine.impacts import quarter_index

PARTS = ["actualization", "contract_actualization", "baseline", "base_actualization", "gross_feedstock", "net_feedstock",
         "feedstock_override", "conversion", "conversion_override", "forex", "others"]
COLS = [f"nmci_{p}" for p in PARTS]
IDX = ["idx_gross", "idx_fs_wo", "idx_fs", "idx_cc_wo", "idx_cc", "idx_forex", "idx_final"]
OVERRIDES = "Overrides"
CPE = "CPE"


class _Grid:
    """Key x quarter matrices on a contiguous quarter axis, so OFFSET / PREVIOUS are array shifts (0 outside)."""

    def __init__(self, keys: list[str], qis: list[int]):
        self.keys = keys
        self.q0, self.nq = min(qis), max(qis) - min(qis) + 1
        self.kpos = {k: i for i, k in enumerate(keys)}
        self.t = np.arange(self.q0, self.q0 + self.nq)[None, :].repeat(len(keys), 0)

    def mat(self, df: pd.DataFrame, col: str, fill=0.0) -> np.ndarray:
        a = np.full((len(self.keys), self.nq), fill, dtype=object if isinstance(fill, str) else float)
        d = df[df["key"].isin(self.kpos)]
        r = d["key"].map(self.kpos).to_numpy()
        c = d["quarter"].map(quarter_index).to_numpy() - self.q0
        ok = (c >= 0) & (c < self.nq)
        vals = d[col].to_numpy()
        if not isinstance(fill, str):
            vals = pd.to_numeric(d[col], errors="coerce").fillna(0.0).to_numpy(float)
        a[r[ok], c[ok]] = vals[ok]
        return a

    def at(self, a: np.ndarray, qi: np.ndarray) -> np.ndarray:
        """a[key, qi[key]] broadcast over quarters (qi: one quarter ordinal per key); 0 outside the axis."""
        c = qi - self.q0
        ok = (c >= 0) & (c < self.nq)
        v = np.zeros(len(self.keys), dtype=a.dtype)
        v[ok] = a[np.arange(len(self.keys))[ok], c[ok]]
        return v[:, None].repeat(self.nq, 1)

    def flat(self, mats: dict[str, np.ndarray], lines: pd.DataFrame) -> pd.DataFrame:
        r = lines["key"].map(self.kpos).to_numpy()
        c = lines["quarter"].map(quarter_index).to_numpy() - self.q0
        out = lines[["key", "quarter"]].copy()
        for n, m in mats.items():
            out[n] = m[r, c]
        return out


def shift(a: np.ndarray, k: int) -> np.ndarray:
    """Value k quarters earlier (OFFSET(x, -k)); 0 before the start of the timeline."""
    if k == 0:
        return a
    out = np.zeros_like(a)
    out[:, k:] = a[:, :-k]
    return out


def _z(cond, v):
    return np.where(cond, 0.0, v)


def _setup(lines: pd.DataFrame, rows: pd.DataFrame):
    keys = sorted(set(lines["key"]))
    qis = sorted({quarter_index(q) for q in pd.concat([lines["quarter"], rows["quarter"]])})
    G = _Grid(keys, qis)
    L = {c: G.mat(lines, c) for c in ["base_price", "base_spend", "cur_price", "cur_volume", "cur_spend", "nmci",
                                       "direct_fx", "embedded_fx"]}
    gate = (L["base_spend"] == 0) | (L["cur_spend"] == 0)
    return G, L, gate


def _base_quarter(rows: pd.DataFrame) -> int | None:
    fc = rows.loc[~rows["actualised"].astype(bool), "quarter"]
    return min(map(quarter_index, fc)) if len(fc) else None


def _key_flag(G: _Grid, rows: pd.DataFrame, col: str) -> np.ndarray:
    s = rows.drop_duplicates("key").set_index("key")[col].astype(bool)
    return np.array([bool(s.get(k, False)) for k in G.keys])[:, None].repeat(G.nq, 1)


def _cpe(G: _Grid, rows: pd.DataFrame, bq: int):
    """CPE flag (CPE at BQ <> 0 and source = Overrides) and CPE Base Quarter (override at BQ <> 0 or source at BQ = CPE)."""
    src = G.mat(rows, "price_source", fill="")
    cpe_bq = G.at(G.mat(rows, "cpe_price_oc"), np.full(len(G.keys), bq))
    ovr_bq = G.at(G.mat(rows, "override_price_oc"), np.full(len(G.keys), bq))
    src_bq = G.at(src, np.full(len(G.keys), bq))
    flag = (cpe_bq != 0) & (src == OVERRIDES)
    cpe_base = (ovr_bq != 0) | (src_bq == CPE)
    return flag, cpe_base


def _finish(G, L, gate, parts: dict[str, np.ndarray], lines: pd.DataFrame) -> pd.DataFrame:
    m = {f"nmci_{p}": _z(gate, parts.get(p, 0.0) * np.ones_like(L["nmci"])) for p in PARTS if p != "others"}
    m["nmci_others"] = L["nmci"] - sum(m.values())
    return G.flat(m, lines)


# ---------------------------------------------------------------- COC (07.02) ----------------------------------------

def coc(lines: pd.DataFrame, current: pd.DataFrame, previous: pd.DataFrame) -> pd.DataFrame:
    """lines: impacts.coc output. current / previous: the two cycles' pipeline rows."""
    G, L, gate = _setup(lines, current)
    bq = _base_quarter(current)
    if bq is None:
        return _finish(G, L, gate, {}, lines)
    t = G.t
    pidx = _key_flag(G, current, "price_index_model")
    flag, cpe_base = _cpe(G, current, bq)
    pyq3 = quarter_index(str(current["pyq3"].dropna().iloc[0])) if "pyq3" in current and current["pyq3"].notna().any() else bq - 5
    pq = bq - 1

    # current price in OC (0 under price validation, as 07.02 Current Cycle Price)
    pv = G.mat(current, "price_validation")
    cur_oc = _z(pv != 0, G.mat(current, "price_oc"))
    fbq_k = np.where(cpe_base[:, 0], bq, np.where(G.at(cur_oc, np.full(len(G.keys), pq))[:, 0] == 0, pyq3, pq))
    fbq = fbq_k[:, None].repeat(G.nq, 1)
    d = t - fbq

    # previous cycle price in OC at FBQ (07.02 Previous Cycle Price, original currency)
    act = G.mat(current, "actualised") != 0
    last = t == pq
    churn = (G.mat(current, "churn_coc") != 0) & ~act
    prev_oc = np.where(churn, G.mat(current, "wap_oc"),
                       np.where(act & ~last, G.mat(current, "actual_price_oc"), G.mat(previous, "forecast_price")))
    pp_oc_f, pc_oc_f = G.at(prev_oc, fbq_k), G.at(cur_oc, fbq_k)
    pc_f = G.at(L["cur_price"], fbq_k)                     # Current Cycle Price (EUR) at FBQ

    def cum(a: np.ndarray) -> np.ndarray:                  # prod over FBQ+1..t of (1 + a)
        return np.cumprod(np.where(t > fbq, 1 + a, 1.0), axis=1)

    pni = G.mat(previous, "idx_final")
    pcf = _z(pidx | (d <= 0), cum(pni))

    def cf(part: str, round1: bool = False) -> np.ndarray:
        v = cum(G.mat(previous, part)) - cum(G.mat(current, part))
        if round1:
            v = np.where(d == 1, np.round(v, 2), v)
        return _z(pidx | (d <= 0) | (d > 5), v)

    vc = L["cur_volume"]
    base = vc * pc_f
    nmci_fx = (L["base_price"] - L["cur_price"]) * vc - L["direct_fx"] - L["embedded_fx"]
    at_bq = t == bq
    p = {}
    p["actualization"] = np.where(t < bq, nmci_fx, 0.0)
    p["contract_actualization"] = np.where(at_bq & flag, nmci_fx, 0.0)
    p["baseline"] = np.where((t > bq) | (at_bq & ~cpe_base), (pp_oc_f - pc_oc_f) * pcf * vc * G.mat(current, "oc_to_eur_prev"), 0.0)
    p["gross_feedstock"] = _z(at_bq, cf("idx_gross") * base)
    p["net_feedstock"] = _z(at_bq, cf("idx_fs_wo") * base - p["gross_feedstock"])
    p["feedstock_override"] = _z(at_bq, cf("idx_fs") * base - p["gross_feedstock"] - p["net_feedstock"])
    p["conversion"] = _z(at_bq, cf("idx_cc_wo", True) * base)
    p["conversion_override"] = _z(at_bq, cf("idx_cc", True) * base - p["conversion"])
    p["forex"] = np.where(t > bq, cf("idx_forex") * base - L["embedded_fx"], 0.0)
    return _finish(G, L, gate, p, lines)


# ---------------------------------------------------------------- YOY (07.01) ----------------------------------------

def yoy(lines: pd.DataFrame, rows: pd.DataFrame) -> pd.DataFrame:
    """lines: impacts.yoy output. rows: the cycle's pipeline rows."""
    G, L, gate = _setup(lines, rows)
    pidx = _key_flag(G, rows, "price_index_model")
    P, V, S = L["cur_price"], L["cur_volume"], L["cur_price"] * L["cur_volume"]
    idx, erl = G.mat(rows, "idx_final"), G.mat(rows, "fx")

    def R(k: int) -> np.ndarray:                            # growth from t-k-1 to t-k
        e1, e0 = shift(erl, k), shift(erl, k + 1)
        return (1 + shift(idx, k)) * np.divide(e1, e0, out=np.zeros_like(e1), where=e0 != 0)

    def C(m: int) -> np.ndarray:
        a = m
        carry = np.ones_like(P)
        for k in range(m):
            carry = carry * R(k)
        one = (shift(P, a + 1) * R(m) - shift(P, a)) * carry * V
        two = (shift(P, a + 2) * R(m + 1) * R(m) - shift(P, a)) * carry * V
        v = np.where(shift(S, a + 1) != 0, one, np.where(shift(S, a + 2) != 0, two, 0.0))
        return v if m == 0 else np.where(shift(S, a) == 0, 0.0, v)

    def y(part: str) -> np.ndarray:
        x = G.mat(rows, part)
        return _z(pidx, (1 + shift(x, 3)) * (1 + shift(x, 2)) * (1 + shift(x, 1)) * (1 + x) - 1)

    base = -1 * L["base_price"] * V
    p = {"base_actualization": C(3) + C(2) + C(1) + C(0)}
    p["gross_feedstock"] = base * y("idx_gross")
    p["net_feedstock"] = base * y("idx_fs_wo") - p["gross_feedstock"]
    p["feedstock_override"] = base * y("idx_fs") - p["gross_feedstock"] - p["net_feedstock"]
    p["conversion"] = base * y("idx_cc_wo")
    p["conversion_override"] = base * y("idx_cc") - p["conversion"]
    p["forex"] = base * y("idx_forex") - L["embedded_fx"]
    return _finish(G, L, gate, p, lines)


# ---------------------------------------------------------------- QOQ (07.03) ----------------------------------------

def qoq(lines: pd.DataFrame, rows: pd.DataFrame) -> pd.DataFrame:
    """lines: impacts.qoq output. rows: the cycle's pipeline rows."""
    G, L, gate = _setup(lines, rows)
    bq = _base_quarter(rows)
    t = G.t
    pidx = _key_flag(G, rows, "price_index_model")
    flag = _cpe(G, rows, bq)[0] & (t == bq) if bq is not None else np.zeros_like(t, bool)
    bq = bq if bq is not None else 10**9
    pq, vq = L["base_price"], L["cur_volume"]
    nmci_fx = (pq - L["cur_price"]) * vq - L["direct_fx"] - L["embedded_fx"]
    ix = {c: G.mat(rows, c) for c in IDX}
    p = {}
    p["actualization"] = np.where((t < bq) & ~flag, nmci_fx, 0.0)
    p["contract_actualization"] = np.where((t == bq) & flag, nmci_fx, 0.0)
    p["gross_feedstock"] = _z(pidx, -pq * ix["idx_gross"] * vq)
    p["net_feedstock"] = _z(pidx, -pq * ix["idx_fs"] * vq - p["gross_feedstock"])
    p["feedstock_override"] = _z(pidx, -(pq * ix["idx_fs"] * vq - p["gross_feedstock"] - p["net_feedstock"]))
    p["conversion"] = _z(pidx, -pq * ix["idx_cc_wo"] * vq)
    p["conversion_override"] = _z(pidx, -(pq * ix["idx_cc"] * vq) - p["conversion"])
    p["forex"] = _z(pidx, -pq * ix["idx_forex"] * vq - L["embedded_fx"])
    return _finish(G, L, gate, p, lines)
