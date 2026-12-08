"""GLI identification and Top/Tail classification (Anaplan 04.03, 04.04, 04.05, 03.01, 03.02), for one cycle.

Works on Country-GLI (country + material code). Months are ordinals (year*12 + month); the inputs here are
quarterly, so a quarter's volume counts from its first month.

GLI type (04.03):
    Actual introductory month   = first month with actual volume in the previous year, else in the current year
    Forecast introductory month = first month with forecast volume (this cycle) in the current year, else next year
    Previous-cycle month        = Previous Heavy Cycle Month, if the previous cycle had volume (current or next year)
    Final timestamp             = earlier of (actual, else forecast) and previous-cycle month
    Start month                 = Final timestamp, capped at the current month
    GLI Type (COC)              = New if  new_gli_after < Start month <= current month;  Existing if a start
                                  month exists; blank otherwise
    GLI Type YOY (per quarter)  = New from the start quarter to start quarter + 3
Top / Tail (04.03, 04.05, 03.01, 03.02), within Country x Network:
    Segregated spend (EUR) = Feb/May-type cycles: previous year's actual spend;
                             Aug/Oct-type: current-year Q1+Q2 actuals + Q3+Q4 of the segregation cycle's snapshot
    Cumulative value       = running total in descending spend order (0 for a GLI that is New-YOY in the base quarter)
    Top if New-YOY in the base quarter, OR cumulative value < total x Percentage(network), OR it is the first GLI
    past that line, OR it has no segregated spend but has forecast volume.  Tail otherwise.  An override wins.
"""

from __future__ import annotations

import numpy as np
import pandas as pd

from engine.impacts import quarter_index


def q_start_month(qi: int) -> int:
    return (qi // 4) * 12 + (qi % 4) * 3


def q_of_month(m: int) -> int:
    return (m // 12) * 4 + (m % 12) // 3


def classify(*, keys: pd.DataFrame, actuals: pd.DataFrame, forecast_volume: pd.DataFrame, prev_snap: pd.DataFrame | None,
             seg_snap: pd.DataFrame | None, quarters: list[str], base_quarter: str | None, current_month: int,
             prev_heavy_month: int | None, new_gli_after: int, segregation_basis: str,
             percentage: dict[str, float], overrides: pd.DataFrame | None = None) -> tuple[pd.DataFrame, pd.DataFrame]:
    """Returns (per key: key, country_gli, gli_status, gli_tier, segregated_spend, cumulative_value, gli_start_quarter)
    and (per key x quarter: key, quarter, gli_type_yoy)."""
    k = keys[["key", "country", "material_code", "category"]].copy()
    k["cg"] = k["country"].astype(str) + "-" + k["material_code"].astype(str)
    cy = current_month // 12
    year = lambda qi: qi // 4  # noqa: E731

    def months_with(df: pd.DataFrame, col: str) -> pd.DataFrame:
        d = df[pd.to_numeric(df[col], errors="coerce").fillna(0) != 0][["key", "quarter"]].merge(k[["key", "cg"]], on="key")
        d["qi"] = d["quarter"].map(quarter_index)
        return d

    act = months_with(actuals, "actual_volume")
    fc = months_with(forecast_volume, "forecast_volume")
    pv = months_with(prev_snap, "volume") if prev_snap is not None and len(prev_snap) else pd.DataFrame(columns=["cg", "qi"])

    def first_in(d: pd.DataFrame, years: list[int]) -> dict[str, int]:
        out = {}
        for y in years:                       # first year that has any volume wins
            s = d[d["qi"].map(year) == y].groupby("cg")["qi"].min()
            for cg, qi in s.items():
                out.setdefault(cg, q_start_month(int(qi)))
        return out

    a_intro = first_in(act, [cy - 1, cy])
    f_intro = first_in(fc, [cy, cy + 1])
    p_has = set(pv[pv["qi"].map(year).isin([cy, cy + 1])]["cg"]) if len(pv) else set()

    g = pd.DataFrame({"cg": sorted(k["cg"].unique())})
    g = g.merge(k.drop_duplicates("cg")[["cg", "country", "category"]], on="cg")
    starts, types, sq = [], [], []
    for cg in g["cg"]:
        af = a_intro.get(cg, f_intro.get(cg))
        pc = prev_heavy_month if (cg in p_has and prev_heavy_month is not None) else None
        final = min(af, pc) if af is not None and pc is not None else (af if af is not None else pc)
        start = None if final is None else min(final, current_month)
        starts.append(start)
        types.append("" if start is None else ("New" if new_gli_after < start <= current_month else "Existing"))
        sq.append(None if start is None else q_of_month(start))
    g["start"], g["gli_status"], g["start_qi"] = starts, types, sq

    # ---------- GLI Type YOY per quarter ----------
    qis = [quarter_index(q) for q in quarters]
    yoy = g[["cg", "start_qi"]].merge(pd.DataFrame({"quarter": quarters, "qi": qis}), how="cross")
    yoy["gli_type_yoy"] = yoy["start_qi"].notna() & (yoy["qi"] >= yoy["start_qi"].fillna(1e9)) & (yoy["qi"] <= yoy["start_qi"].fillna(-1e9) + 3)
    new_at_base = set(yoy[(yoy["quarter"] == base_quarter) & yoy["gli_type_yoy"]]["cg"]) if base_quarter else set()

    # ---------- segregated spend (04.05) ----------
    a = actuals.merge(k[["key", "cg"]], on="key")
    a["qi"] = a["quarter"].map(quarter_index)
    a["eur"] = pd.to_numeric(a["actual_spend_eur"], errors="coerce").fillna(0.0)
    if segregation_basis == "previous_year":
        seg = a[a["qi"].map(year) == cy - 1].groupby("cg")["eur"].sum()
    elif segregation_basis == "h1_actual_h2_snapshot":
        h1 = a[(a["qi"].map(year) == cy) & (a["qi"] % 4 < 2)].groupby("cg")["eur"].sum()
        h2 = pd.Series(dtype=float)
        if seg_snap is not None and len(seg_snap):
            s = seg_snap.merge(k[["key", "cg"]], on="key")
            s["qi"] = s["quarter"].map(quarter_index)
            h2 = s[(s["qi"].map(year) == cy) & (s["qi"] % 4 >= 2)].groupby("cg")["spend_eur"].sum()
        seg = h1.add(h2, fill_value=0.0)
    else:
        seg = pd.Series(dtype=float)
    g["seg"] = g["cg"].map(seg).fillna(0.0)

    fv = forecast_volume.merge(k[["key", "cg"]], on="key")
    fv = fv[fv["quarter"].map(quarter_index).map(year).isin([cy, cy + 1])]
    has_fc = set(fv[pd.to_numeric(fv["forecast_volume"], errors="coerce").fillna(0) != 0]["cg"])

    # ---------- cumulative ranking within country x network ----------
    g["rank"] = g.groupby(["country", "category"])["seg"].rank(ascending=False, method="min")
    g = g.sort_values(["country", "category", "rank", "cg"])
    g["cum"] = g.groupby(["country", "category"])["seg"].cumsum()
    g.loc[g["cg"].isin(new_at_base), "cum"] = 0.0
    mx = g.groupby(["country", "category"])["cum"].transform("max")
    g["cum_pct"] = np.divide(g["cum"], mx, out=np.zeros(len(g)), where=mx.to_numpy() != 0)
    pct = g["category"].map(percentage).fillna(0.0)
    thr = g.groupby(["country", "category"])["seg"].transform("sum") * pct
    border = (g["cum_pct"] > pct) & (g["seg"] != 0)
    g["border_rank"] = np.where(border, g["cum_pct"].where(border).groupby([g["country"], g["category"]]).rank(method="min"), 0)
    top = g["cg"].isin(new_at_base) | (g["cum"] < thr) | (g["border_rank"] == 1) | ((g["seg"] == 0) & g["cg"].isin(has_fc))
    g["gli_tier"] = np.where(top, "Top", "Tail")
    if overrides is not None and len(overrides):
        o = overrides.assign(cg=overrides["country"].astype(str) + "-" + overrides["material_code"].astype(str))
        o = dict(zip(o["cg"], o["classification"].astype(str).str.title()))
        g["gli_tier"] = [o.get(cg, t) if o.get(cg, "") in ("Top", "Tail") else t for cg, t in zip(g["cg"], g["gli_tier"])]

    per_key = k[["key", "cg"]].merge(g[["cg", "gli_status", "gli_tier", "seg", "cum", "start_qi"]], on="cg", how="left")
    per_key["gli_start_quarter"] = per_key["start_qi"].map(lambda v: "" if pd.isna(v) else f"FY{int(v) // 4}-Q{int(v) % 4 + 1}")
    per_key = per_key.rename(columns={"cg": "country_gli", "seg": "segregated_spend", "cum": "cumulative_value"}).drop(columns="start_qi")
    per_kq = k[["key", "cg"]].merge(yoy[["cg", "quarter", "gli_type_yoy"]], on="cg")[["key", "quarter", "gli_type_yoy"]]
    return per_key, per_kq
