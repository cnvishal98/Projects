"""Full model run from raw data only: nothing is taken from Anaplan.

Per cycle, in order (each cycle uses the previous cycle's snapshot, 05.10 / 05.11 / 05.03):
    00.05 exchange rates        engine/fx.py
    04.03 GLI type, Top / Tail  engine/gli.py
    cost model index            given per cycle x key x quarter (table cost_model_index), not calculated here
    06.02 embedded factors      engine/embedded.py
    16.01 / 05.03 weighted-average prices   engine/wap.py
    04.02 Forecast Engine       engine/forecast.py
    code churn + price validation (here), then impact-ready rows for 07.01 - 07.03 (engine/impacts.py)

Pure: a dict of DataFrames in, a DataFrame out. Tables and columns: INPUTS (required) and OPTIONAL.
"""

from __future__ import annotations

import numpy as np
import pandas as pd

from engine import embedded, fx as fxm, gli, impacts, wap as wapm
from engine.forecast import FP, forecast_cycle
from engine.impacts import month_ord, quarter_index, quarter_label

INPUTS: dict[str, list[str]] = {
    # parameters (01.01 / 01.02 per cycle)
    "cycles": ["cycle", "cycle_month", "actualised_quarters", "heavy", "consider_gli_code_churn", "snapshot_only",
               "apply_price_validation", "model_logic"],
    "currencies": ["currency", "eu_segment"],
    "fx": ["cycle", "currency", "quarter", "avg_eur", "end_eur", "avg_usd", "end_usd"],
    # master data
    "keys": ["key", "material_code", "material", "category", "site", "country", "country_code", "uom", "payment_term",
             "oc", "lc", "supplier", "supplier_code", "market", "pam_key", "creation_date", "purchase_commodity",
             "muc", "gli_excluded"],
    "gli_parameters": ["category", "percentage"],
    # transactions
    "actuals": ["key", "quarter", "actual_volume", "actual_spend_oc", "actual_spend_eur"],
    "forecast_volume": ["cycle", "key", "quarter", "forecast_volume"],
    "cpe_prices": ["cycle", "key", "quarter", "cpe_price_oc"],
    "overrides": ["cycle", "key", "quarter", "override_price_oc"],
    "snapshot_first_cycle": ["key", "quarter", "price_oc", "volume", "source", "gli_type"],
    # cost model index: the quarter's price movement from the cost model, given as data (not calculated here).
    # A key with a row in the cycle counts as having a cost model. feedstock / conversion / forex are the index's
    # parts for the NMCI breakdown (blank = 0; what they don't cover shows as Others).
    "cost_model_index": ["cycle", "key", "quarter", "index", "feedstock", "conversion", "forex"],
    # embedded exposure (06.02)
    "embedded_exposure": ["cycle", "embedded_key", "currency", "quarter", "exposure_pct"],
    # validation (03.10 - 03.12, 02.10 / 02.11)
    "validation_limits": ["table", "country", "group", "coc_min", "coc_max", "nmci_min", "nmci_max"],
    "deviation_bands": ["category", "min_dev", "max_dev"],
}
OPTIONAL: dict[str, list[str]] = {
    "approvals": ["cycle", "key", "quarter", "approved"],   # legacy: the planning app no longer uses approvals
    "gli_overrides": ["cycle", "country", "material_code", "classification"],
}
ATTRS = ["material", "category", "site", "country", "supplier", "payment_term", "uom", "org_currency", "local_currency"]
IDX_PARTS = ["idx_fs", "idx_cc", "idx_forex", "idx_final"]
INDEX_PARTS = {"feedstock": "idx_fs", "conversion": "idx_cc", "forex": "idx_forex", "index": "idx_final"}
BREAKDOWN_IN = ["price_oc", "actual_price_oc", "cpe_price_oc", "override_price_oc", "oc_to_eur_prev", "pyq3", *IDX_PARTS]
TRACE = ["price_source", "forecast_price_rmpm", "net_index", "final_net_index", "embedded_factor", "forecast_price",
         "prev_price_oc", "coc_movement", "qoq_movement", "nmci_pre_validation", "coc_outlier", "nmci_outlier", "approved",
         "gli_tier", "gli_status", "wap_oc", "latest4q_price_oc"]


NUMERIC = {"actual_volume", "actual_spend_oc", "actual_spend_eur", "forecast_volume", "cpe_price_oc", "override_price_oc",
           "price_oc", "volume", "avg_eur", "end_eur", "avg_usd", "end_usd", "index", "feedstock", "conversion", "forex",
           "exposure_pct", "percentage", "coc_min", "coc_max", "nmci_min", "nmci_max", "min_dev", "max_dev",
           "actualised_quarters"}


def _coerce(df: pd.DataFrame) -> pd.DataFrame:
    """Numeric columns to numbers (blank = 0), so tables read as text work as well as typed ones."""
    df = df.copy()
    for c in df.columns:
        if c in NUMERIC:
            df[c] = pd.to_numeric(df[c], errors="coerce").fillna(0.0)
    return df


def _bool(s: pd.Series) -> pd.Series:
    if s.dtype == bool:
        return s
    return s.astype(str).str.strip().str.lower().isin(["true", "1", "yes", "y", "t"])


def _num(df: pd.DataFrame, cols: list[str]) -> pd.DataFrame:
    df[cols] = df[cols].apply(pd.to_numeric, errors="coerce").fillna(0.0)
    return df


def latest4q(actuals: pd.DataFrame, quarters: list[str], n_act: int) -> pd.DataFrame:
    """00.03 'CC - Latest 4 Q Price' for one cycle:
        IF Last 4 Actuals AND OC Price <> 0 THEN OC Price ELSE PREVIOUS('CC - Latest 4 Q Price')
    i.e. the most recent non-zero actual OC price within the cycle's last 4 actualised quarters,
    carried forward into the forecast quarters (0 before that window)."""
    window = set(quarters[max(0, n_act - 4):n_act])
    a = actuals[["key", "quarter", "actual_price_oc"]].copy()
    a["actual_price_oc"] = pd.to_numeric(a["actual_price_oc"], errors="coerce").fillna(0.0)
    grid = pd.MultiIndex.from_product([sorted(a["key"].unique()), quarters], names=["key", "quarter"]).to_frame(index=False)
    g = grid.merge(a, on=["key", "quarter"], how="left")
    g["qi"] = g["quarter"].map(quarter_index)
    g = g.sort_values(["key", "qi"])
    v = g["actual_price_oc"].where(g["quarter"].isin(window) & (g["actual_price_oc"].fillna(0) != 0))
    g["latest4q_price_oc"] = v.groupby(g["key"]).ffill().fillna(0.0)
    return g[["key", "quarter", "latest4q_price_oc"]]


def _previous_year_q3(cyc: pd.Series) -> str:
    """01.01 'Previous Year Q3' (an entered parameter in Anaplan). Default: Q3 of the year before the cycle month."""
    v = str(cyc.get("previous_year_q3", "") or "").strip()
    if v and v.lower() != "nan":
        return v
    return f"FY{int(str(cyc['cycle_month'])[2:4]) - 1}-Q3"


def _segregation_basis(cyc: pd.Series) -> str:
    v = str(cyc.get("segregation_basis", "") or "").strip()
    if v and v.lower() != "nan":
        return v
    m = int(str(cyc["cycle_month"]).split("-")[1])
    return "previous_year" if m in (2, 5) else ("h1_actual_h2_snapshot" if m in (8, 10) else "none")


def run(t: dict[str, pd.DataFrame]) -> pd.DataFrame:
    """Run every cycle. Returns impact-ready rows (impacts.py input columns) plus attributes and TRACE columns."""
    t = {n: _coerce(df) for n, df in t.items()}
    cycles = t["cycles"].copy().reset_index(drop=True)
    for c in ("heavy", "consider_gli_code_churn", "snapshot_only", "apply_price_validation", "model_logic"):
        cycles[c] = _bool(cycles[c])

    keys = t["keys"].copy()
    keys["gli_excluded"] = _bool(keys["gli_excluded"])
    keys["oc_eq_lc"] = keys["oc"] == keys["lc"]
    keys["org_currency"], keys["local_currency"] = keys["oc"], keys["lc"]
    keys["embedded_key"] = embedded.embedded_key(keys)

    act_all = _num(t["actuals"].copy(), ["actual_volume", "actual_spend_oc", "actual_spend_eur"])
    act_all["actual_price_oc"] = np.divide(act_all["actual_spend_oc"], act_all["actual_volume"],
                                           out=np.zeros(len(act_all)), where=act_all["actual_volume"].to_numpy() != 0)
    act_all["actual_price_eur"] = np.divide(act_all["actual_spend_eur"], act_all["actual_volume"],
                                            out=np.zeros(len(act_all)), where=act_all["actual_volume"].to_numpy() != 0)
    quarters = sorted(set(act_all["quarter"]) | set(t["forecast_volume"]["quarter"]) | set(t["snapshot_first_cycle"]["quarter"]),
                      key=quarter_index)
    fx_all = _num(t["fx"].copy(), ["avg_eur", "end_eur", "avg_usd", "end_usd"])
    approvals = t.get("approvals", pd.DataFrame(columns=OPTIONAL["approvals"])).copy()
    approvals["approved"] = _bool(approvals["approved"])
    limits = t["validation_limits"].copy()
    limits["table"] = limits["table"].map(lambda v: f"{float(v):05.2f}" if str(v).replace(".", "", 1).isdigit() else str(v))
    limits["group"] = limits["group"].astype(str)
    limits["applicable"] = _bool(limits["applicable"]) if "applicable" in limits else True
    bands = t["deviation_bands"].copy()
    bands["category"] = bands["category"].astype(str)
    bands = bands.set_index("category")
    pct = dict(zip(t["gli_parameters"]["category"], pd.to_numeric(t["gli_parameters"]["percentage"], errors="coerce").fillna(0.0)))
    opt = {n: t.get(n, pd.DataFrame(columns=c)) for n, c in OPTIONAL.items()}

    def by_cycle(df: pd.DataFrame, name: str) -> pd.DataFrame:
        return df[df["cycle"] == name].drop(columns="cycle")

    cmi = t["cost_model_index"].copy()
    for c in INDEX_PARTS:
        cmi[c] = pd.to_numeric(cmi[c], errors="coerce").fillna(0.0) if c in cmi else 0.0

    def cycle_index(name: str) -> pd.DataFrame:
        """The cost model index per key x quarter for one cycle, with its NMCI-breakdown parts as idx_* columns."""
        i = by_cycle(cmi, name)[["key", "quarter", *INDEX_PARTS]].drop_duplicates(["key", "quarter"], keep="last")
        return i.rename(columns=INDEX_PARTS).assign(final_index=lambda d: d["idx_final"])

    # ---------- the first cycle's snapshot ----------
    first = cycles.iloc[0]
    snaps: dict[str, pd.DataFrame] = {}
    s0 = t["snapshot_first_cycle"].copy()
    s0 = _num(s0, ["price_oc", "volume"])
    s0["gli_type"] = s0["gli_type"].fillna("Existing").astype(str).replace("nan", "Existing")
    kr0 = fxm.key_rates(keys, by_cycle(fx_all, first["cycle"]))
    s0 = s0.merge(kr0, on=["key", "quarter"], how="left").fillna({"oc_to_eur": 0.0, "end_rate_to_lc": 0.0, "avg_eur_lc": 0.0})
    s0["spend_eur"] = s0["price_oc"] * s0["oc_to_eur"] * s0["volume"]
    snaps[first["cycle"]] = s0
    prev_rows = _snapshot_rows(s0, first, keys, act_all, quarters, cycle_index(first["cycle"]))
    first_rows = prev_rows
    out = []
    # repeated text (key, quarter, attributes) is stored as categories: a large dataset needs a fraction of the memory
    cats = {"key": pd.Index(keys["key"].astype(str).unique()), "quarter": pd.Index(quarters),
            "cycle": pd.Index(cycles["cycle"].astype(str).unique()),
            **{c: pd.Index(keys[c].fillna("").astype(str).unique()) for c in ATTRS + ["market"] if c in keys}}

    for i, cyc in cycles.iterrows():
        name = cyc["cycle"]
        if i == 0 and bool(cyc["snapshot_only"]):
            continue
        prev = cycles.iloc[i - 1]
        snap = snaps[prev["cycle"]]
        n_act = int(cyc["actualised_quarters"])
        actualised = set(quarters[:n_act])
        base_q = quarters[n_act] if n_act < len(quarters) else None
        act = act_all[act_all["quarter"].isin(actualised)]
        fx_c, fx_p = by_cycle(fx_all, name), by_cycle(fx_all, prev["cycle"])
        kr, kr_p = fxm.key_rates(keys, fx_c), fxm.key_rates(keys, fx_p)
        fv = by_cycle(t["forecast_volume"], name)

        # ---------- 04.03 GLI type and Top / Tail ----------
        heavy_before = [month_ord(c["cycle_month"]) for _, c in cycles.iloc[:i].iterrows() if bool(c["heavy"])]
        prev_heavy = heavy_before[-1] if heavy_before else None
        nga = str(cyc.get("new_gli_after", "") or "")
        new_after = month_ord(nga) if nga and nga.lower() != "nan" else (prev_heavy if prev_heavy is not None else -10**6)
        seg_cycle = str(cyc.get("segregation_cycle", "") or "")
        g_key, g_kq = gli.classify(
            keys=keys, actuals=act, forecast_volume=fv, prev_snap=snap, seg_snap=snaps.get(seg_cycle),
            quarters=quarters, base_quarter=base_q, current_month=month_ord(cyc["cycle_month"]), prev_heavy_month=prev_heavy,
            new_gli_after=new_after, segregation_basis=_segregation_basis(cyc), percentage=pct,
            overrides=by_cycle(opt["gli_overrides"], name) if len(opt["gli_overrides"]) else None)

        # ---------- cost model index, 06.02 embedded factors, 16.01 / 05.03 weighted-average prices ----------
        idx = cycle_index(name)
        if not bool(cyc["model_logic"]):         # 04.02 Net Index = 0 when Model Logic is off
            idx["final_index"] = 0.0
        emb = embedded.factors(by_cycle(t["embedded_exposure"], name), keys[["embedded_key", "lc"]], fx_c, fx_p)
        w16 = wapm.wap_1601(keys, act, actualised, snap, quarters, kr_p)
        w05 = wapm.top_avg_0503(keys, snap)

        # ---------- 04.02 grid ----------
        base = keys[["key"]].merge(pd.DataFrame({"quarter": quarters}), how="cross")
        base["actualised"] = base["quarter"].isin(actualised)
        g = (base.merge(keys, on="key", how="left")
             .merge(g_key[["key", "gli_status", "gli_tier"]], on="key", how="left")
             .merge(g_kq, on=["key", "quarter"], how="left")
             .merge(act[["key", "quarter", "actual_price_oc", "actual_price_eur", "actual_volume", "actual_spend_eur"]], on=["key", "quarter"], how="left")
             .merge(latest4q(act, quarters, n_act), on=["key", "quarter"], how="left")
             .merge(fv, on=["key", "quarter"], how="left")
             .merge(by_cycle(t["cpe_prices"], name), on=["key", "quarter"], how="left")
             .merge(by_cycle(t["overrides"], name), on=["key", "quarter"], how="left")
             .merge(w16, on=["key", "quarter"], how="left")
             .merge(w05.rename(columns={"top_avg_oc": "wap_0503_oc"}), on=["key", "quarter"], how="left")
             .merge(idx[["key", "quarter", "final_index", *IDX_PARTS]], on=["key", "quarter"], how="left")
             .merge(emb.rename(columns={"coc_oc": "emb_factor_coc_oc", "coc_eur": "emb_factor_coc", "yoy": "emb_factor_yoy",
                                        "qoq": "emb_factor_qoq"}), on=["embedded_key", "quarter"], how="left")
             .merge(snap[["key", "quarter", "price_oc", "volume", "source"]].rename(
                 columns={"price_oc": "prev_price_oc", "volume": "prev_volume", "source": "prev_source"}), on=["key", "quarter"], how="left")
             .merge(kr, on=["key", "quarter"], how="left")
             .merge(kr_p[["key", "quarter", "oc_to_eur"]].rename(columns={"oc_to_eur": "oc_to_eur_prev"}), on=["key", "quarter"], how="left"))
        num = ["actual_price_oc", "actual_price_eur", "actual_volume", "actual_spend_eur", "latest4q_price_oc", "forecast_volume",
               "cpe_price_oc", "override_price_oc", "wap_oc", "wap_eur", "wap_0503_oc", "final_index",
               "emb_factor_coc_oc", "emb_factor_coc", "emb_factor_yoy", "emb_factor_qoq", "prev_price_oc", "prev_volume",
               "end_rate_to_lc", "oc_to_eur", "avg_eur_lc", "oc_to_eur_prev", *IDX_PARTS]
        g = _num(g, num)
        g["gli_status"] = g["gli_status"].fillna("").astype(str)
        g["gli_tier"] = g["gli_tier"].fillna("Tail").astype(str)
        g["gli_type_yoy"] = g["gli_type_yoy"].fillna(False).astype(bool)
        g["wap_1601_oc"] = g["wap_oc"]
        g["has_cost_model"] = g["key"].isin(set(idx["key"]))

        eng = forecast_cycle(g.assign(emb_factor_coc=g["emb_factor_coc_oc"]), heavy=bool(cyc["heavy"]))
        g = g.drop(columns=["actualised"]).merge(eng.drop(columns=["prev_price_oc"]), on=["key", "quarter"], how="left")
        g["pyq3"] = _previous_year_q3(cyc)
        rows = _impact_rows(g, name, n_act, quarters)

        # ---------- code churn (07.02 / 07.01) ----------
        # Applicable: Consider GLI Code Churn on, GLI not excluded, GLI Type New (COC) / New-YOY in the quarter (YOY).
        # Churn applies when NOT a deviation: Deviation % outside the 03.10 Min/Max band (one global band; a
        # per-category row is used if given, else 'All'). COC Deviation % = current price / (16.01 WAP in OC x
        # previous-cycle OC to EUR) - 1; YOY = current price / 16.01 WAP of the same quarter last year - 1; 0 if either is 0.
        cp_ = rows["_cur_price"].to_numpy(float)
        ref_coc = (g["wap_oc"] * g["oc_to_eur_prev"]).to_numpy(float)
        wy = rows[["key", "quarter"]].merge(
            g[["key", "quarter", "wap_eur"]].assign(quarter=lambda d: d["quarter"].map(lambda q: quarter_label(quarter_index(q) + 4))),
            on=["key", "quarter"], how="left")["wap_eur"].fillna(0.0).to_numpy(float)

        def deviation(ref):
            return np.where((ref != 0) & (cp_ != 0), np.divide(cp_, ref, out=np.zeros_like(cp_), where=ref != 0) - 1, 0.0)

        glob = bands.loc["All"] if "All" in bands.index else None
        lo = rows["category"].map(bands["min_dev"]).fillna(glob["min_dev"] if glob is not None else -np.inf).to_numpy(float)
        hi = rows["category"].map(bands["max_dev"]).fillna(glob["max_dev"] if glob is not None else np.inf).to_numpy(float)
        inside = lambda d: ~((d < lo) | (d > hi))  # noqa: E731
        on = bool(cyc["consider_gli_code_churn"]) & ~rows["gli_excluded"].to_numpy(bool)
        rows["churn_coc"] = on & (rows["gli_status"] == "New").to_numpy() & inside(deviation(ref_coc))
        rows["churn_yoy"] = on & rows["gli_type_yoy"].to_numpy(bool) & inside(deviation(wy))

        # ---------- price validation (04.02) ----------
        rows["price_validation"] = 0
        pre = impacts.coc(rows, prev_rows, pre_validation=True)[["key", "quarter", "nmci"]].rename(columns={"nmci": "nmci_pre_validation"})
        rows = rows.merge(pre, on=["key", "quarter"], how="left")
        rows = rows.merge(by_cycle(approvals, name), on=["key", "quarter"], how="left")
        rows["approved"] = rows["approved"].fillna(False).astype(bool)
        lim_grp = np.where(rows["category"] == FP, rows["market"].fillna(""), rows["category"])
        lim_tbl = np.where(rows["category"] == FP, "03.12", "03.11")
        L = pd.DataFrame({"table": lim_tbl, "country": rows["country"], "group": lim_grp}).merge(limits, on=["table", "country", "group"], how="left")
        # 02.01 Price Validation Applicability: cycle switch on AND (Finished Products: 02.11 Country x Market flag;
        # otherwise: 02.10 Country-PC flag AND Top GLI). Then forecast quarter; approval OR within the band -> 0, else 1.
        # CoC Movement % is 0 when there is no previous-cycle price, and is still tested against the band.
        is_fp = (rows["category"] == FP).to_numpy()
        flag = L["applicable"].fillna(True).astype(bool).to_numpy()
        applic = bool(cyc["apply_price_validation"]) & np.where(is_fp, flag, flag & (rows["gli_tier"] == "Top").to_numpy())
        rows["pv_applicable"] = applic
        fc = applic & ~rows["actualised"].to_numpy() & ~rows["approved"].to_numpy()
        cm_ = rows["coc_movement"].to_numpy()
        coc_out = fc & ((cm_ < L["coc_min"].fillna(-np.inf).to_numpy()) | (cm_ > L["coc_max"].fillna(np.inf).to_numpy()))
        nm = rows["nmci_pre_validation"].fillna(0).to_numpy()
        nmci_out = fc & ((nm < L["nmci_min"].fillna(-np.inf).to_numpy()) | (nm > L["nmci_max"].fillna(np.inf).to_numpy()))
        rows["coc_outlier"], rows["nmci_outlier"] = coc_out, nmci_out
        rows["price_validation"] = (coc_out | nmci_out).astype(int)

        out.append(_compact(rows.assign(snapshot_cycle=False), cats))   # stored compactly; the next cycle works on the plain rows
        prev_rows = rows
        # ---------- this cycle's snapshot (05.10 price, 05.11 volume, 05.03 source, GLI type) ----------
        snaps[name] = pd.DataFrame({
            "key": g["key"], "quarter": g["quarter"], "price_oc": g["forecast_price"], "volume": g["cc_volume"],
            "source": g["price_source"], "gli_type": g["gli_status"],
            "spend_eur": g["forecast_price"] * g["oc_to_eur"] * g["cc_volume"]})

    if bool(first["snapshot_only"]) and out:
        # the snapshot cycle itself, as a base for cycle on cycle only (it has no impacts of its own)
        attrs = [c for c in ATTRS + ["market"] if c in keys.columns]
        s = first_rows.merge(keys[["key", *attrs]], on="key", how="left").assign(cycle=first["cycle"], snapshot_cycle=True)
        out.insert(0, _compact(s, cats))
    res = pd.concat(out, ignore_index=True)
    res = res.drop(columns=[c for c in res.columns if c.startswith("_")])
    for c in res.columns:      # the other repeated text (price source, GLI tier, ...) as categories too
        if not isinstance(res[c].dtype, pd.CategoricalDtype) and pd.api.types.is_string_dtype(res[c]):
            res[c] = res[c].astype("category")
    return res


def _compact(df: pd.DataFrame, cats: dict[str, pd.Index]) -> pd.DataFrame:
    """Text columns with a fixed set of values as categories (the same categories in every cycle, so they stay
    categories when the cycles are put together)."""
    df = df.copy(deep=False)
    for c, values in cats.items():
        if c in df.columns and not isinstance(df[c].dtype, pd.CategoricalDtype) and pd.api.types.is_string_dtype(df[c]):
            v = df[c].fillna("").astype(str)
            extra = pd.Index(v.unique()).difference(values)
            df[c] = pd.Categorical(v, categories=values.append(extra) if len(extra) else values)
    return df


def _impact_rows(g: pd.DataFrame, cycle: str, n_act: int, quarters: list[str]) -> pd.DataFrame:
    act = g["actualised"].astype(bool)
    r = pd.DataFrame({
        "cycle": cycle, "key": g["key"], "quarter": g["quarter"], "actualised": act,
        "last_actualised": g["quarter"] == (quarters[n_act - 1] if n_act else None),
        "actual_price": np.where(act, g["actual_price_eur"], 0.0),
        "actual_volume": np.where(act, g["actual_volume"], 0.0),
        "actual_spend": np.where(act, g["actual_spend_eur"], 0.0),
        "forecast_price": g["forecast_price"], "forecast_volume": g["forecast_volume"],
        "display_fx": g["oc_to_eur"], "fx": g["end_rate_to_lc"], "avg_eur_rate_lc": g["avg_eur_lc"], "oc_eq_lc": g["oc_eq_lc"],
        "emb_factor_coc": g["emb_factor_coc"], "emb_factor_yoy": g["emb_factor_yoy"], "emb_factor_qoq": g["emb_factor_qoq"],
        "wap_price": g["wap_eur"],
    })
    for c in ATTRS + ["market", "gli_tier", "gli_status", "gli_type_yoy", "gli_excluded"]:
        if c in g:
            r[c] = g[c].to_numpy()
    for c in ["price_source", "forecast_price_rmpm", "net_index", "final_net_index", "embedded_factor", "prev_price_oc",
              "coc_movement", "qoq_movement", "wap_oc", "latest4q_price_oc"]:
        r[c] = g[c].to_numpy()
    r["price_oc"] = np.where(act, g["actual_price_oc"], g["forecast_price"])     # current price, original currency
    for c in BREAKDOWN_IN[1:]:
        r[c] = g[c].to_numpy()
    r["_cur_price"] = np.where(act, r["actual_price"], r["forecast_price"] * r["display_fx"])
    return r


def _snapshot_rows(snap: pd.DataFrame, cyc: pd.Series, keys: pd.DataFrame, act: pd.DataFrame, quarters: list[str],
                   idx: pd.DataFrame) -> pd.DataFrame:
    """Impact-input rows for the snapshot cycle, so the first real cycle has a COC base (and an index snapshot)."""
    n_act = int(cyc["actualised_quarters"])
    g = (snap.merge(keys[["key", "oc_eq_lc"]], on="key", how="left")
         .merge(idx[["key", "quarter", *IDX_PARTS]], on=["key", "quarter"], how="left").fillna({c: 0.0 for c in IDX_PARTS})
         .merge(act[["key", "quarter", "actual_price_eur", "actual_volume", "actual_spend_eur"]], on=["key", "quarter"], how="left")
         ).fillna({"actual_price_eur": 0, "actual_volume": 0, "actual_spend_eur": 0})
    a = g["quarter"].map(lambda q: quarters.index(q) < n_act)
    return pd.DataFrame({
        "key": g["key"], "quarter": g["quarter"], "actualised": a, "last_actualised": g["quarter"] == quarters[n_act - 1],
        "actual_price": np.where(a, g["actual_price_eur"], 0), "actual_volume": np.where(a, g["actual_volume"], 0),
        "actual_spend": np.where(a, g["actual_spend_eur"], 0), "forecast_price": g["price_oc"],
        "forecast_volume": g["volume"], "display_fx": g["oc_to_eur"], "fx": g["end_rate_to_lc"], "avg_eur_rate_lc": g["avg_eur_lc"],
        "oc_eq_lc": g["oc_eq_lc"], "emb_factor_coc": 0.0, "emb_factor_yoy": 0.0, "emb_factor_qoq": 0.0, "price_validation": 0,
        "churn_coc": False, "churn_yoy": False, "wap_price": 0.0, "price_oc": g["price_oc"],
        **{c: g[c] for c in IDX_PARTS},
    })
