"""The calculation's inputs built from the Data screen's tables (app/master.py), so every screen runs on loaded data.

Mapping (Data screen -> calculation input):

    five_key + gli + site   keys            material = GLI code + description; payment term = Incoterm; LC = the site's
                                            currency, else its country's, else the OC (as for the rates at 5 Key);
                                            pam_key (WAP pool) = GLI · Site · UOM
    actuals                 actuals         actuals carry no cycle in the calculation: for each key and quarter the
                                            latest cycle's row is used
    volume                  forecast_volume
    cpe                     cpe_prices
    fx_currency             fx              rate types pivoted to avg_eur / end_eur / avg_usd / end_usd
    md_bi_override          overrides       the buyers' override prices (Buyer input)
    (derived)               cycles          one per loaded cycle with forecast volume and rates; actualised quarters =
                                            the quarters in its actuals; heavy, churn and price validation on
    (derived)               currencies      EU = euro and the other EU currencies

Before the first loaded cycle an "Opening" snapshot is built (it is not shown): the actual price and volume for the
actualised quarters, and for later quarters the first cycle's CPE price, else the latest actual price, with its forecast
volume. It is the "previous cycle" the first loaded cycle's forecast falls back on. When a previous cycle snapshot is
loaded for an earlier cycle (Data screen, table "snapshot"), the latest one is used instead: it gives the opening its name
and month, and its prices and volumes replace the made-up forecast part.

Settings that are not on the Data screen yet come from the Calculation inputs: GLI parameters, price limits,
deviation bands, embedded exposure and the cost model index (rows for other keys or cycles are simply not used).
"""

from __future__ import annotations

import re

import pandas as pd

from app.currencies import currency_of

OPENING = "Opening"
EU = {"EUR", "DKK", "SEK", "PLN", "CZK", "HUF", "RON", "BGN"}
SETTINGS = ["gli_parameters", "validation_limits", "deviation_bands", "embedded_exposure", "cost_model_index"]
RATE_COLS = {"AVG EUR": "avg_eur", "END EUR": "end_eur", "AVG USD": "avg_usd", "END USD": "end_usd"}
MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"]


def _month(cycle: str) -> tuple[int, int] | None:
    m = re.match(r"([A-Za-z]{3})-(\d{2})$", cycle or "")
    return (2000 + int(m.group(2)), MONTHS.index(m.group(1).lower()) + 1) if m and m.group(1).lower() in MONTHS else None


def _qi(q: str) -> int:
    m = re.match(r"FY(\d{2})-Q([1-4])$", q or "")
    return int(m.group(1)) * 4 + int(m.group(2)) - 1 if m else -1


def _frame(db, sql: str, cols: list[str]) -> pd.DataFrame:
    return pd.DataFrame(db._q(sql), columns=cols)


def stamp(db) -> tuple:
    """Changes whenever a Data screen table is loaded or an override is saved."""
    t = db._q("SELECT COALESCE(MAX(loaded_at), ''), COUNT(*), COALESCE(SUM(rows), 0) FROM md_tables")[0]
    try:
        o = db._q("SELECT COUNT(*), COALESCE(MAX(at), ''), COALESCE(SUM(price_oc), 0) FROM md_bi_override")[0]
    except Exception:  # noqa: BLE001  (no override table yet)
        o = (0, "", 0)
    return tuple(t) + tuple(o)


def buyers(db) -> dict[str, str]:
    """5 Key -> buyer label ("Buyer N"), for limiting screens to one buyer's keys."""
    return {k: b for k, b in db._q("SELECT key, buyer FROM md_five_key") if b}


def usable_cycles(db) -> list[str]:
    """Loaded cycles the calculation can run: forecast volume and exchange rates loaded, and a readable name."""
    vol = {r[0] for r in db._q("SELECT DISTINCT cycle FROM md_volume")}
    fx = {r[0] for r in db._q("SELECT DISTINCT cycle FROM md_fx_currency")}
    keys = db._q("SELECT COUNT(*) FROM md_five_key")[0][0]
    return sorted((c for c in vol & fx if _month(c)), key=_month) if keys else []


def build(db, settings: dict[str, pd.DataFrame]) -> dict[str, pd.DataFrame] | None:
    """All calculation inputs from the Data screen, or None when no cycle there can be calculated yet."""
    cycles = usable_cycles(db)
    if not cycles:
        return None

    # ----- keys -----
    fk = _frame(db, "SELECT key, gli_code, site_code, uom, incoterm_code, oc, description, country, site, supplier "
                    "FROM md_five_key", ["key", "gli_code", "site_code", "uom", "incoterm_code", "oc", "description",
                                         "country", "site", "supplier"])
    gli = _frame(db, "SELECT gli_code, description, market, category FROM md_gli", ["gli_code", "gli_desc", "market", "category"])
    site = _frame(db, "SELECT site_code, name, country, currency FROM md_site", ["site_code", "site_name", "site_country", "site_currency"])
    k = fk.merge(gli.drop_duplicates("gli_code"), on="gli_code", how="left").merge(site.drop_duplicates("site_code"), on="site_code", how="left")
    k = k.fillna("")
    country = k["site_country"].where(k["site_country"] != "", k["country"])
    lc = [sc or currency_of(c) or oc for sc, c, oc in zip(k["site_currency"], country, k["oc"])]
    desc = k["gli_desc"].where(k["gli_desc"] != "", k["description"])
    keys = pd.DataFrame({
        "key": k["key"], "material_code": k["gli_code"], "material": (k["gli_code"] + " " + desc).str.strip(),
        "category": k["category"].where(k["category"] != "", "Unassigned"),
        "site": (k["site_code"] + " " + k["site_name"].where(k["site_name"] != "", k["site"])).str.strip(),
        "country": country.where(country != "", "Unassigned"), "country_code": "", "uom": k["uom"],
        "payment_term": k["incoterm_code"], "oc": k["oc"], "lc": lc,
        "supplier": k["supplier"].where(k["supplier"] != "", "Unassigned"), "supplier_code": k["supplier"],
        "market": k["market"], "pam_key": k["gli_code"] + "-" + k["site_code"] + "-" + k["uom"], "creation_date": "",
        "purchase_commodity": "", "muc": "", "gli_excluded": False,
    }).drop_duplicates("key")
    known = set(keys["key"])

    # ----- transactions -----
    act = _frame(db, "SELECT cycle, key, quarter, volume, oc_spend, eur_spend FROM md_actuals",
                 ["cycle", "key", "quarter", "actual_volume", "actual_spend_oc", "actual_spend_eur"])
    act = act[act["key"].isin(known)]
    act_q = {c: sorted(set(g["quarter"]), key=_qi) for c, g in act.groupby("cycle")}
    act["_c"] = act["cycle"].map(lambda c: _month(c) or (0, 0))
    actuals = (act.sort_values("_c").drop_duplicates(["key", "quarter"], keep="last")
               .drop(columns=["cycle", "_c"]).reset_index(drop=True))
    vol = _frame(db, "SELECT cycle, key, quarter, volume FROM md_volume", ["cycle", "key", "quarter", "forecast_volume"])
    vol = vol[vol["key"].isin(known) & vol["cycle"].isin(cycles)]
    cpe = _frame(db, "SELECT cycle, key, quarter, cpe_price_oc FROM md_cpe", ["cycle", "key", "quarter", "cpe_price_oc"])
    cpe = cpe[cpe["key"].isin(known) & cpe["cycle"].isin(cycles)]
    try:
        ovr = _frame(db, "SELECT cycle, key, quarter, price_oc FROM md_bi_override", ["cycle", "key", "quarter", "override_price_oc"])
    except Exception:  # noqa: BLE001
        ovr = pd.DataFrame(columns=["cycle", "key", "quarter", "override_price_oc"])
    ovr = ovr[ovr["key"].isin(known) & ovr["cycle"].isin(cycles)]

    fxl = _frame(db, "SELECT cycle, currency, rate_type, quarter, rate FROM md_fx_currency", ["cycle", "currency", "rate_type", "quarter", "rate"])
    fxl = fxl[fxl["cycle"].isin(cycles) & fxl["rate_type"].isin(RATE_COLS)]
    fx = (fxl.pivot_table(index=["cycle", "currency", "quarter"], columns="rate_type", values="rate", aggfunc="last")
          .rename(columns=RATE_COLS).reset_index())
    for c in RATE_COLS.values():
        if c not in fx:
            fx[c] = 0.0
    fx = fx[["cycle", "currency", "quarter", *RATE_COLS.values()]].fillna(0.0)

    # ----- cycles: the quarters list the calculation uses starts at the earliest quarter seen -----
    quarters = sorted(set(actuals["quarter"]) | set(vol["quarter"]), key=_qi)
    pos = {q: i for i, q in enumerate(quarters)}

    def n_act(c: str) -> int:
        qs = act_q.get(c, [])
        return pos[qs[-1]] + 1 if qs and qs[-1] in pos else 0

    try:
        snaps = [c for c in {r[0] for r in db._q("SELECT DISTINCT cycle FROM md_snapshot")}
                 if _month(c) and _month(c) < _month(cycles[0])]
    except Exception:  # noqa: BLE001  (older database without the table)
        snaps = []
    loaded = max(snaps, key=_month) if snaps else None
    opening = loaded or OPENING
    y, m = _month(loaded or cycles[0])
    opening_month = f"{y}-{m:02d}" if loaded else f"{y - 1}-12" if m == 1 else f"{y}-{m - 1:02d}"
    rows = [{"cycle": opening, "cycle_month": opening_month, "actualised_quarters": n_act(cycles[0]), "heavy": True,
             "consider_gli_code_churn": True, "snapshot_only": True, "apply_price_validation": True, "model_logic": True,
             "segregation_cycle": ""}]
    for c in cycles:
        y, m = _month(c)
        rows.append({"cycle": c, "cycle_month": f"{y}-{m:02d}", "actualised_quarters": n_act(c), "heavy": True,
                     "consider_gli_code_churn": True, "snapshot_only": False, "apply_price_validation": True,
                     "model_logic": True, "segregation_cycle": ""})
    cyc = pd.DataFrame(rows)
    fx = pd.concat([fx[fx["cycle"] == cycles[0]].assign(cycle=opening), fx], ignore_index=True)

    # ----- the opening snapshot -----
    first = cycles[0]
    n0 = n_act(first)
    a0 = actuals[actuals["quarter"].isin(quarters[:n0])].copy()
    a0["price_oc"] = (a0["actual_spend_oc"] / a0["actual_volume"]).where(a0["actual_volume"] != 0, 0.0)
    a0 = a0[a0["price_oc"] != 0]
    snap_act = a0.assign(volume=a0["actual_volume"], source="Actualized Price", gli_type="Existing")[
        ["key", "quarter", "price_oc", "volume", "source", "gli_type"]]
    last = a0.sort_values("quarter", key=lambda s: s.map(_qi)).drop_duplicates("key", keep="last").set_index("key")["price_oc"]
    v1 = vol[(vol["cycle"] == first) & vol["quarter"].isin(quarters[n0:])][["key", "quarter", "forecast_volume"]]
    c1 = cpe[cpe["cycle"] == first].set_index(["key", "quarter"])["cpe_price_oc"]
    fc = v1.copy()
    idx = pd.MultiIndex.from_frame(fc[["key", "quarter"]])
    cp = pd.Series(c1.reindex(idx).to_numpy(), index=fc.index).fillna(0.0)
    fc["price_oc"] = cp.where(cp != 0, fc["key"].map(last).fillna(0.0))
    fc = fc.assign(volume=fc["forecast_volume"], source="Previous Cycle Price", gli_type="Existing")
    if loaded:   # the loaded snapshot's final forecast, for the quarters after the first cycle's actuals
        ls = pd.DataFrame(db._q("SELECT key, quarter, price_oc, volume FROM md_snapshot WHERE cycle = ?", (loaded,)),
                          columns=["key", "quarter", "price_oc", "volume"])
        cut = _qi(quarters[n0 - 1]) if n0 else -1
        ls = ls[ls["key"].isin(known) & (ls["quarter"].map(_qi) > cut)].fillna({"volume": 0.0})
        fc = ls.assign(source="Previous Cycle Price", gli_type="Existing")
    snap = pd.concat([snap_act, fc[fc["price_oc"] != 0][["key", "quarter", "price_oc", "volume", "source", "gli_type"]]],
                     ignore_index=True)

    currencies = sorted(set(fx["currency"]) | set(keys["oc"]) | set(keys["lc"]))
    out = {
        "cycles": cyc,
        "currencies": pd.DataFrame({"currency": currencies, "eu_segment": ["EU" if c in EU else "Non EU" for c in currencies]}),
        "fx": fx, "keys": keys, "actuals": actuals, "forecast_volume": vol, "cpe_prices": cpe, "overrides": ovr,
        "snapshot_first_cycle": snap,
    }
    for n in SETTINGS:
        df = settings[n]
        if "cycle" in df.columns:
            df = df[df["cycle"].isin(cycles)]
        if "key" in df.columns:
            df = df[df["key"].isin(known)]
        out[n] = df.reset_index(drop=True)
    return out
