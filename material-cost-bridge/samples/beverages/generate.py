"""Generate a MADE-UP soft drinks / beverages dataset for the cost bridge.

Nothing here comes from any client or Anaplan model: materials, sites, suppliers, prices,
volumes, indices and FX are invented. Commodity paths are simulated, loosely shaped on public
market trends (e.g. aluminium firm, sugar and orange juice easing from 2024 highs).

    python samples/beverages/generate.py      -> writes the CSV inputs into samples/beverages/

Key = Material Code - Site Code - UOM - Payment Term - Org Currency.
FY = calendar year (Jan-Dec). Quarters FY25-Q1 .. FY27-Q4.
Cycles: Nov-25 (snapshot only, the previous cycle for Feb-26), Feb-26, Aug-26, Oct-26 (current); all heavy.

Written: master data, actuals, forecast volumes, FX rates, contract and override prices, the cost model index per
key x quarter (cost models are not built in the app for now, so their result is an input), embedded exposure %, the
first cycle's snapshot and parameters. Embedded factors, weighted-average prices and GLI Top/Tail are CALCULATED by
the engine (backend/engine/*). The cost model index is simulated here from made-up commodity paths.
"""

from __future__ import annotations

import csv
import random
from pathlib import Path

HERE = Path(__file__).parent
Q = [f"FY{y}-Q{q}" for y in (25, 26, 27) for q in (1, 2, 3, 4)]
SEASON = [0.86, 1.12, 1.22, 0.80]                     # soft drinks peak in summer
CYCLES = [  # name, month, actualised quarters, heavy cycle, consider GLI code churn, snapshot-only
    ("Nov-25", "2025-11", 3, True, True, True),
    ("Feb-26", "2026-02", 4, True, True, False),
    ("Aug-26", "2026-08", 6, True, True, False),      # Aug is a heavy cycle (owner)
    ("Oct-26", "2026-10", 7, True, True, False),
]
EU_CCY = {"EUR", "GBP", "PLN"}

# Commodity indices: true quarterly path FY25-Q1 .. FY27-Q4, unit, pass-through (linkage) share.
COST_MODELS = {
    "AL":    ("Aluminium (LME-style, USD/t)",     [2550, 2380, 2460, 2610, 2660, 2560, 2710, 2760, 2800, 2790, 2830, 2860], 0.55),
    "PET":   ("PET resin (USD/t)",                [1150, 1110, 1060, 1025, 1035, 1060, 1085, 1100, 1110, 1120, 1130, 1140], 0.60),
    "PE":    ("Polyethylene (USD/t)",             [1250, 1225, 1200, 1185, 1190, 1205, 1215, 1225, 1235, 1240, 1250, 1260], 0.50),
    "PAPER": ("Containerboard (index)",           [100, 99, 98, 97, 97.5, 98.5, 99.5, 100.5, 101, 102, 103, 104], 0.40),
    "GLASS": ("Glass / energy (index)",           [100, 104, 102, 101, 103, 106, 108, 107, 106, 105, 105, 106], 0.30),
    "SUGAR": ("Raw sugar (USc/lb)",               [19.5, 18.1, 16.6, 15.9, 15.1, 15.6, 16.3, 16.9, 17.1, 17.3, 17.5, 17.7], 0.70),
    "CORN":  ("Corn (USc/bu)",                    [470, 442, 421, 431, 446, 452, 461, 471, 476, 481, 486, 491], 0.50),
    "OJ":    ("Orange juice concentrate (USD/lb)", [4.6, 3.3, 2.7, 2.45, 2.5, 2.3, 2.2, 2.3, 2.4, 2.5, 2.55, 2.6], 0.80),
    "CO2":   ("CO2 / industrial gas (index)",     [100, 102, 103, 104, 106, 107, 109, 110, 111, 112, 113, 114], 0.30),
}

# EUR per unit of currency, true quarter-end path (the file stores units per EUR / per USD, as 00.05 does)
FX = {
    "EUR": [1.0] * 12,
    "USD": [0.930, 0.890, 0.860, 0.862, 0.852, 0.858, 0.861, 0.866, 0.870, 0.872, 0.874, 0.876],
    "GBP": [1.190, 1.180, 1.160, 1.168, 1.152, 1.158, 1.142, 1.150, 1.148, 1.146, 1.145, 1.144],
    "PLN": [0.232, 0.235, 0.234, 0.235, 0.236, 0.235, 0.236, 0.237, 0.237, 0.238, 0.238, 0.239],
    "TRY": [0.0270, 0.0232, 0.0213, 0.0203, 0.0195, 0.0187, 0.0180, 0.0173, 0.0166, 0.0160, 0.0154, 0.0148],
    "MXN": [0.0460, 0.0462, 0.0458, 0.0466, 0.0461, 0.0452, 0.0457, 0.0459, 0.0456, 0.0454, 0.0452, 0.0450],
}

SITES = {  # site code: (site name, country, local currency, country code)
    "DE01": ("Mönchengladbach plant", "Germany", "EUR", "DE"),
    "NL02": ("Rotterdam plant", "Netherlands", "EUR", "NL"),
    "GB03": ("Leeds plant", "United Kingdom", "GBP", "GB"),
    "PL04": ("Poznań plant", "Poland", "PLN", "PL"),
    "TR05": ("Izmir plant", "Türkiye", "TRY", "TR"),
    "MX06": ("Monterrey plant", "Mexico", "MXN", "MX"),
}

# material code, description, category, sub-category, UOM, cost model, EUR price per UOM, quarterly EUR spend per key, tier
MATERIALS = [
    ("PKG-1001", "Aluminium can 330ml", "Packaging", "Cans", "TH", "AL", 85.0, 1_400_000, "Top"),
    ("PKG-1002", "Aluminium can end 202", "Packaging", "Cans", "TH", "AL", 27.5, 520_000, "Top"),
    ("PKG-1003", "PET preform 25g", "Packaging", "PET", "TH", "PET", 44.0, 680_000, "Top"),
    ("PKG-1004", "PET preform 38g", "Packaging", "PET", "TH", "PET", 61.0, 610_000, "Top"),
    ("PKG-1005", "HDPE closure 28mm", "Packaging", "Closures", "TH", "PE", 9.2, 210_000, "Top"),
    ("PKG-1006", "Glass bottle 250ml", "Packaging", "Glass", "TH", "GLASS", 178.0, 240_000, "Tail"),
    ("PKG-1007", "Shrink film", "Packaging", "Secondary", "KG", "PE", 1.95, 120_000, "Tail"),
    ("PKG-1008", "Carton tray 24-pack", "Packaging", "Secondary", "TH", "PAPER", 285.0, 160_000, "Tail"),
    ("PKG-1009", "Wrap-around label", "Packaging", "Labels", "TH", "PAPER", 6.1, 90_000, "Tail"),
    ("PKG-1010", "Bag-in-box 10L", "Packaging", "Secondary", "EA", "", 1.55, 45_000, "Tail"),
    ("ING-2001", "Crystal sugar", "Food Ingredients", "Sweeteners", "KG", "SUGAR", 0.62, 1_150_000, "Top"),
    ("ING-2002", "HFCS 55", "Food Ingredients", "Sweeteners", "KG", "CORN", 0.55, 420_000, "Top"),
    ("ING-2003", "Orange juice concentrate", "Food Ingredients", "Juices", "KG", "OJ", 3.20, 360_000, "Top"),
    ("ING-2004", "Apple juice concentrate", "Food Ingredients", "Juices", "KG", "", 1.62, 140_000, "Tail"),
    ("ING-2005", "Citric acid", "Food Ingredients", "Acids", "KG", "", 1.38, 85_000, "Tail"),
    ("ING-2006", "CO2 liquid", "Food Ingredients", "Gases", "KG", "CO2", 0.18, 130_000, "Tail"),
    ("ING-2007", "Sucralose", "Food Ingredients", "Sweeteners", "KG", "", 38.0, 95_000, "Tail"),
    ("FF-3001", "Cola flavour concentrate", "F&F", "Flavours", "L", "", 45.0, 520_000, "Top"),
    ("FF-3002", "Lemon-lime flavour", "F&F", "Flavours", "L", "", 38.0, 230_000, "Top"),
    ("FF-3003", "Caramel colour", "F&F", "Colours", "KG", "", 2.60, 70_000, "Tail"),
    ("FP-4001", "Co-packed energy drink 250ml", "Finished Products", "Co-pack", "TH", "AL", 420.0, 640_000, "Top"),
    ("FP-4002", "Co-packed iced tea 500ml PET", "Finished Products", "Co-pack", "TH", "PET", 310.0, 380_000, "Top"),
]
PAYMENT_TERMS = ["N30", "N60", "N90"]
MARKETS = ["Retail", "On-trade"]



# Cost model recipe (14.06 feedstocks): feedstock, weightage, lag, commodity type, commodity currency.
# Models with a 14.18 'Price Index' (supplier price list) use it instead of the built index.
RECIPE = {
    "AL":    [("Aluminium", 0.55, "One Quarter", "EA", "USD")],
    "PET":   [("PET resin", 0.60, "Quarter+1", "EA", "USD")],
    "PE":    [("Polyethylene", 0.50, "One Quarter", "EA", "USD")],
    "PAPER": [("Containerboard", 0.40, "Two Quarters", "EA", "EUR")],
    "GLASS": [("Glass energy", 0.30, "One Quarter", "EA", "EUR")],
    "SUGAR": [("Raw sugar", 0.70, "No Lag", "EA", "USD")],
    "CORN":  [("Corn", 0.50, "Quarter+2", "EA", "USD")],
    "OJ":    [("Orange juice", 0.80, "One Quarter", "EA", "USD")],
    "CO2":   [("Industrial CO2", 0.30, "No Lag", "Non-CRM", "EUR")],   # no market price: buyer enters QoQ %
}
PRICE_INDEX_MODELS = {"PAPER", "GLASS"}
CONVERSION = [("Energy", 0.08, "No Lag"), ("Labour", 0.05, "No Lag")]       # 14.07 conversion components
MONTHS = [f"{y}-{m:02d}" for y in (2024, 2025, 2026, 2027) for m in range(1, 13)]


def month_index(m: str) -> int:          # 0 = 2025-01
    y, mm = m.split("-")
    return (int(y) - 2025) * 12 + int(mm) - 1


def monthly(path: list[float], mi: int) -> float:
    """True monthly value: linear between quarter mid-months, flat outside FY25-FY27."""
    x = (mi - 1) / 3                    # quarter position (mid-month of Q1 FY25 = 0)
    if x <= 0:
        return path[0] * (1 + 0.01 * x)  # gentle drift into 2024
    if x >= len(path) - 1:
        return path[-1]
    i = int(x)
    return path[i] + (path[i + 1] - path[i]) * (x - i)


def cost_model_index(keys, used, cprice, buyer, conv, pidx, fx_rows, lag_m) -> list[dict]:
    """The quarter-on-quarter cost model index per cycle x key x quarter, with its parts (a simple simulation:
    lagged 3-month average commodity price movement x weight, conversion inflation x weight, and the commodity's
    currency moving against the model's currency on the feedstock share). Models on a supplier price index give
    the index only."""
    px = {(r["cycle"], r["feedstock"], r["month"]): r["gross"] for r in cprice}
    bq = {(r["cycle"], r["feedstock"], r["quarter"]): r["qoq"] for r in buyer}
    cv = {(r["cycle"], r["component"], r["country"], r["quarter"]): r["qoq"] for r in conv}
    pi = {(r["cycle"], r["model"], r["quarter"]): r["index"] for r in pidx}
    end = {(r["cycle"], r["currency"], r["quarter"]): r["end_eur"] for r in fx_rows}
    months = {month_index(m): m for m in MONTHS}

    def avg(c, f, last):           # average gross price of the 3 months ending at month index `last`
        v = [px.get((c, f, months.get(x)), 0.0) for x in (last - 2, last - 1, last)]
        return sum(v) / 3

    by_model = {}
    for c, *_r in CYCLES:
        for cm, m, country, lc in used:
            f, w, lag, typ, ccy = RECIPE[cm][0]
            for i, q in enumerate(Q):
                if i == 0:
                    continue
                if cm in PRICE_INDEX_MODELS:
                    by_model[(c, m, q)] = (pi.get((c, m, q), 0.0), 0.0, 0.0, 0.0)
                    continue
                qend = i * 3 + 2 - lag_m[lag]
                if typ == "Non-CRM":
                    fs = w * bq.get((c, f, q), 0.0)
                else:
                    a1, a0 = avg(c, f, qend), avg(c, f, qend - 3)
                    fs = w * (a1 / a0 - 1) if a0 else 0.0
                cc = sum(cw * cv.get((c, comp, country, q), 0.0) for comp, cw, _l in CONVERSION)
                fx_mv = 0.0
                if ccy != lc:          # units of the model currency per unit of the commodity currency
                    r1 = end.get((c, lc, q), 0) / end.get((c, ccy, q), 1)
                    r0 = end.get((c, lc, Q[i - 1]), 0) / end.get((c, ccy, Q[i - 1]), 1)
                    fx_mv = w * (r1 / r0 - 1) if r0 else 0.0
                by_model[(c, m, q)] = (fs + cc + fx_mv, fs, cc, fx_mv)
    out = []
    for k in keys:
        if not k["_cm"]:
            continue
        for c, *_r in CYCLES:
            for q in Q:
                v = by_model.get((c, k["model"], q))
                if v and any(v):
                    out.append(dict(cycle=c, key=k["key"], quarter=q, index=round(v[0], 6), feedstock=round(v[1], 6),
                                    conversion=round(v[2], 6), forex=round(v[3], 6)))
    return out


def main():
    rnd = random.Random(2026)
    W = {}

    def put(name, rows, cols):
        W[name] = (cols, rows)

    # ---------- parameters ----------
    put("cycles.csv", [dict(cycle=c, cycle_month=m, actualised_quarters=n, heavy=h, consider_gli_code_churn=ch,
                            snapshot_only=so, apply_price_validation=True, model_logic=True,
                            segregation_cycle="Feb-26" if m[5:] in ("08", "10") else "")
                       for c, m, n, h, ch, so in CYCLES],
        ["cycle", "cycle_month", "actualised_quarters", "heavy", "consider_gli_code_churn", "snapshot_only",
         "apply_price_validation", "model_logic", "segregation_cycle"])
    put("currencies.csv", [dict(currency=c, eu_segment="EU" if c in EU_CCY else "Non EU") for c in FX],
        ["currency", "eu_segment"])
    put("gli_parameters.csv", [dict(category=c, percentage=0.8) for c in ["Packaging", "Food Ingredients", "F&F", "Finished Products"]],
        ["category", "percentage"])

    # ---------- keys ----------
    keys = []
    for code, desc, cat, sub, uom, cm, p_eur, spend, tier in MATERIALS:
        sites = rnd.sample(list(SITES), k=rnd.choice([2, 3, 4]))
        for site in sites:
            _, country, lc, cc = SITES[site]
            # USD-priced commodities sometimes bought in USD, else in local currency
            oc = "USD" if cm in ("AL", "SUGAR", "OJ") and lc != "EUR" and rnd.random() < 0.45 else lc
            terms = [rnd.choice(PAYMENT_TERMS)]
            if tier == "Top" and rnd.random() < 0.18:      # same material/site, second contract with other terms
                terms.append(rnd.choice([t for t in PAYMENT_TERMS if t != terms[0]]))
            sup = rnd.randint(1, 18)
            for t in terms:
                keys.append(dict(
                    key=f"{code}-{site}-{uom}-{t}-{oc}", material_code=code, material=f"{code} {desc}", category=cat,
                    site=f"{site} {SITES[site][0]}", country=country, country_code=cc, uom=uom, payment_term=t,
                    oc=oc, lc=lc, supplier=f"Supplier {sup:02d}", supplier_code=f"S{sup:03d}",
                    market=rnd.choice(MARKETS) if cat == "Finished Products" else "",
                    model=f"{cm}-{cc}" if cm else "", pam_key=f"PAM-{code}-{site}-{uom}",
                    creation_date=f"20{rnd.randint(15, 22)}-{rnd.randint(1, 12):02d}-15",
                    purchase_commodity=sub.upper().replace(" ", "")[:8], muc=f"MUC-{sub[:3].upper()}",
                    gli_excluded=False, _cm=cm, _p=p_eur * rnd.uniform(0.9, 1.12),
                    _spend=spend * rnd.uniform(0.35, 1.25) / len(terms), _start=0, _end=12,
                    _drift=rnd.uniform(-0.006, 0.012), _known=0))
    # Code churn: 4 packaging codes are replaced by a new code from FY26-Q3 (same PAM key, so the new code
    # inherits the old one's price history). The switch becomes known in the Aug-26 cycle.
    for old in rnd.sample([k for k in keys if k["category"] == "Packaging" and k["_cm"]], 4):
        new_code = old["material_code"].replace("PKG-1", "PKG-5")
        new = dict(old, material_code=new_code, material=old["material"].replace(old["material_code"], new_code) + " (new spec)",
                   key=old["key"].replace(old["material_code"], new_code), creation_date="2026-05-20",
                   _p=old["_p"] * rnd.uniform(1.0, 1.06), _start=6, _known=2)
        old.update(_end=6, _ends_known=2)
        keys.append(new)
    # two discontinued keys from FY26-Q4, known from Oct-26
    for k in rnd.sample([k for k in keys if k["_end"] == 12 and k["_start"] == 0 and k["category"] != "Packaging"], 2):
        k.update(_end=7, _ends_known=3)
    put("keys.csv", keys, ["key", "material_code", "material", "category", "site", "country", "country_code", "uom",
                            "payment_term", "oc", "lc", "supplier", "supplier_code", "market", "pam_key",
                            "creation_date", "purchase_commodity", "muc", "gli_excluded"])

    used = sorted({(k["_cm"], k["model"], k["country"], k["lc"]) for k in keys if k["_cm"]}, key=lambda r: r[1])
    LAG_M = {"No Lag": 0, "One Quarter": 3, "Quarter+1": 4, "Quarter+2": 5, "Two Quarters": 6}

    # ---------- per-cycle market views (simulated), FX; the cost model index per key x quarter is built from them ----------
    cprice, fx_rows, buyer, conv, pidx = [], [], [], [], []
    countries = sorted({s[1] for s in SITES.values()})
    for ci, (c, cmonth, n_act, *_r) in enumerate(CYCLES):
        crnd = random.Random(500 + ci)
        cut = month_index(cmonth)                       # months up to the cycle month are actual
        for cm, (_d, true, _link) in COST_MODELS.items():
            f, *_ = RECIPE[cm][0]
            rev = crnd.uniform(-0.03, 0.03)
            if RECIPE[cm][0][3] == "Non-CRM":           # buyer enters the expected QoQ % instead
                for i, q in enumerate(Q):
                    mv = true[i] / true[i - 1] - 1 if i else 0.0
                    buyer.append(dict(cycle=c, feedstock=f, quarter=q, qoq=round(mv + (crnd.uniform(-0.01, 0.01) if i >= n_act else 0), 5)))
                continue
            for m in MONTHS:
                mi = month_index(m)
                v = monthly(true, mi)
                if mi > cut:
                    v *= 1 + rev * (mi - cut) / 6 + crnd.uniform(-0.01, 0.01)
                # Net price (after the regional premium / discount) for two feedstocks, so net and gross moves differ
                net = {"Aluminium": v - 180 - 2 * max(0, mi), "Raw sugar": v * 0.96 - 0.4}.get(f, 0)
                cprice.append(dict(cycle=c, feedstock=f, month=m, gross=round(v, 4), net=round(net, 4)))
            if cm in PRICE_INDEX_MODELS:                # supplier's published price index (14.18 Price Index)
                for cmx, m, _, _ in used:
                    if cmx != cm:
                        continue
                    for i, q in enumerate(Q):
                        mv = 0.0 if i == 0 else _link * (true[i] / true[i - 1] - 1) * (1 + (rev if i >= n_act else 0))
                        pidx.append(dict(cycle=c, model=m, quarter=q, index=round(mv, 6)))
        for comp, *_x in CONVERSION:
            for country in countries:
                infl = {"Türkiye": 0.06, "Mexico": 0.012, "Poland": 0.009}.get(country, 0.005)
                for q in Q:
                    conv.append(dict(cycle=c, component=comp, country=country, quarter=q, qoq=round(infl * crnd.uniform(0.6, 1.4), 5)))
        for cur, true in FX.items():
            lv = true if cur == "EUR" else [v if i < n_act else v * (1 + crnd.uniform(-0.012, 0.012)) for i, v in enumerate(true)]
            for i, q in enumerate(Q):
                end_e = 1 / lv[i]                                     # units per EUR at quarter end
                avg_e = 2 / (lv[i] + lv[i - 1]) if i else end_e      # average over the quarter
                fx_rows.append(dict(cycle=c, currency=cur, quarter=q, avg_eur=round(avg_e, 6), end_eur=round(end_e, 6)))
    # USD rates: units of the currency per 1 USD, from the same cycle's EUR rates
    usd_end = {(r["cycle"], r["quarter"]): r["end_eur"] for r in fx_rows if r["currency"] == "USD"}
    usd_avg = {(r["cycle"], r["quarter"]): r["avg_eur"] for r in fx_rows if r["currency"] == "USD"}
    for r in fx_rows:
        r["end_usd"] = round(r["end_eur"] / usd_end[(r["cycle"], r["quarter"])], 6)
        r["avg_usd"] = round(r["avg_eur"] / usd_avg[(r["cycle"], r["quarter"])], 6)
    put("fx.csv", fx_rows, ["cycle", "currency", "quarter", "avg_eur", "end_eur", "avg_usd", "end_usd"])
    put("cost_model_index.csv", cost_model_index(keys, used, cprice, buyer, conv, pidx, fx_rows, LAG_M),
        ["cycle", "key", "quarter", "index", "feedstock", "conversion", "forex"])

    # ---------- actuals (00.03): one truth for all cycles ----------
    act_rows, true_price_oc, true_vol = [], {}, {}
    for k in keys:
        cm, oc = k["_cm"], k["oc"]
        link = COST_MODELS[cm][2] if cm else 0
        tp = COST_MODELS[cm][1] if cm else [1] * 12
        for i, q in enumerate(Q):
            idx_eff = 1 + link * (tp[i] / tp[0] - 1)
            p_eur = k["_p"] * idx_eff * (1 + k["_drift"]) ** i * (1.0 if i < 4 else 1.02)   # FY26 annual negotiation
            p_oc = p_eur / FX[oc][i]
            live = k["_start"] <= i < k["_end"]
            v = (k["_spend"] / k["_p"]) * SEASON[i % 4] * (1 + 0.03 * (i // 4)) * rnd.uniform(0.93, 1.07) if live else 0.0
            true_price_oc[(k["key"], i)] = p_oc
            true_vol[(k["key"], i)] = v
            if i < 7 and live:      # actuals exist up to FY26-Q3 (Oct-26 cycle)
                vr = round(v, 2)
                so = round(p_oc * vr, 2)
                act_rows.append(dict(key=k["key"], quarter=q, actual_volume=vr, actual_spend_oc=so,
                                     actual_spend_eur=round(so * FX[oc][i] * rnd.uniform(0.995, 1.005), 2)))
    put("actuals.csv", act_rows, ["key", "quarter", "actual_volume", "actual_spend_oc", "actual_spend_eur"])

    def live_in(k, i, ci):
        """Does cycle ci's forecast expect this key to buy in quarter i?"""
        start = k["_start"] if ci >= k["_known"] else 99
        end = k["_end"] if ci >= k.get("_ends_known", 0) else 12
        return start <= i < end

    # ---------- per-cycle inputs ----------
    fv, cpe, ovr, emb, appr = [], [], [], [], []
    emb_keys = {}
    for k in keys:
        if k["_cm"] and k["oc"] == k["lc"] and RECIPE[k["_cm"]][0][4] == "USD" and k["lc"] != "USD":
            ek = (k["country_code"] + "-" + k["material_code"] + "-" + k["supplier_code"] if k["category"] == "Finished Products"
                  else k["country_code"] + "-" + k["purchase_commodity"] + "-" + k["muc"])
            emb_keys.setdefault(ek, COST_MODELS[k["_cm"]][2] * 0.8)
    for ci, (c, _, n_act, heavy, _ch, snap) in enumerate(CYCLES):
        crnd = random.Random(900 + ci)
        for k in keys:
            has_cpe = crnd.random() < 0.22
            for i, q in enumerate(Q):
                if i < n_act:
                    continue
                live = live_in(k, i, ci)
                v = true_vol[(k["key"], i)] if k["_start"] <= i < k["_end"] else true_vol.get((k["key"], i - 4), 0) * 1.03
                v = v * (1 + crnd.uniform(-0.06, 0.06)) if live else 0.0
                fv.append(dict(cycle=c, key=k["key"], quarter=q, forecast_volume=round(v, 2)))
                if has_cpe and live and i < n_act + 2:
                    cpe.append(dict(cycle=c, key=k["key"], quarter=q, cpe_price_oc=round(true_price_oc[(k["key"], i)] * crnd.uniform(0.97, 1.04), 6)))
                if c == "Oct-26" and live and crnd.random() < 0.012:
                    ovr.append(dict(cycle=c, key=k["key"], quarter=q, override_price_oc=round(true_price_oc[(k["key"], i)] * crnd.uniform(0.92, 1.1), 6)))
        for ek, x in emb_keys.items():                 # 06.02 embedded USD exposure %, revised a little each cycle
            for q in Q:
                emb.append(dict(cycle=c, embedded_key=ek, currency="USD", quarter=q, exposure_pct=round(x * crnd.uniform(0.95, 1.05), 4)))
        if c == "Oct-26":
            for k in crnd.sample(keys, 3):
                appr.append(dict(cycle=c, key=k["key"], quarter=Q[8], approved=True))
            for k in keys:   # buyers approved the lira contract (CPE) prices of these keys for every forecast quarter
                if k["key"].startswith(("FF-3001-TR05", "ING-2002-TR05")):
                    appr += [dict(cycle=c, key=k["key"], quarter=q, approved=True) for q in Q[7:]]
    put("forecast_volume.csv", fv, ["cycle", "key", "quarter", "forecast_volume"])
    put("cpe_prices.csv", cpe, ["cycle", "key", "quarter", "cpe_price_oc"])
    put("overrides.csv", ovr, ["cycle", "key", "quarter", "override_price_oc"])
    put("embedded_exposure.csv", emb, ["cycle", "embedded_key", "currency", "quarter", "exposure_pct"])
    # (approvals are not part of the model; `appr` is still drawn so the random sequence, and the data, stay the same)

    # ---------- the first cycle's snapshot (05.10 price / 05.11 volume / 05.03 source / GLI type) ----------
    snap = []
    n0 = CYCLES[0][2]
    for k in keys:
        for i, q in enumerate(Q):
            live = live_in(k, i, 0)
            p = true_price_oc[(k["key"], i)] * (1 if i < n0 else rnd.uniform(0.97, 1.05))
            src = "Actualized Price" if i < n0 else ("PQ Actualized Price" if i == n0 else "Index Applied on Pre. Quarter Price" if k["_cm"] else "Pre. Quarter Price")
            snap.append(dict(key=k["key"], quarter=q, price_oc=round(p, 6) if live else 0,
                             volume=round(true_vol[(k["key"], i)], 2) if live else 0, source=src if live else "Missing Price",
                             gli_type="Existing" if k["_start"] == 0 else ""))
    put("snapshot_first_cycle.csv", snap, ["key", "quarter", "price_oc", "volume", "source", "gli_type"])

    # ---------- validation limits (03.11 by Country x Category, 03.12 by Country x Market) and settings ----------
    lim = []
    for country in countries:
        for cat in ["Packaging", "Food Ingredients", "F&F"]:
            lim.append(dict(table="03.11", country=country, group=cat, coc_min=-0.12, coc_max=0.12, nmci_min=-60000, nmci_max=60000, applicable=True))
        for mk in MARKETS:
            lim.append(dict(table="03.12", country=country, group=mk, coc_min=-0.10, coc_max=0.10, nmci_min=-50000, nmci_max=50000, applicable=True))
    put("validation_limits.csv", lim, ["table", "country", "group", "coc_min", "coc_max", "nmci_min", "nmci_max", "applicable"])
    put("deviation_bands.csv", [dict(category="All", min_dev=-0.15, max_dev=0.15)], ["category", "min_dev", "max_dev"])  # 03.10: one band

    for old in ("wap.csv", "index.csv", "embedded_factors.csv", "cost_models.csv", "models.csv", "model_feedstocks.csv",
                "model_conversion.csv", "commodities.csv", "commodity_prices.csv", "commodity_buyer_input.csv",
                "conversion_cost.csv", "price_index.csv", "index_overrides.csv"):
        (HERE / old).unlink(missing_ok=True)
    for name, (cols, rows) in W.items():
        with (HERE / name).open("w", newline="", encoding="utf-8") as fh:
            w = csv.DictWriter(fh, fieldnames=cols, extrasaction="ignore")
            w.writeheader()
            w.writerows(rows)
    print(f"{len(keys)} keys; " + ", ".join(f"{n}: {len(r)}" for n, (_, r) in W.items()))


if __name__ == "__main__":
    main()
