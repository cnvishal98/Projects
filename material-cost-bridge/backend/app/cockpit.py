"""Buyer input (Buyer's Cockpit) at 5 Key level, on the loaded master and transaction data (app/master.py).

For a cycle, every key in the 5 Key master gets a price for each quarter:

    actualised quarter   the actual OC price of that quarter (read-only)
    forecast quarter     the first that applies, in this order (PRECEDENCE):
                         Override        the buyer's override price for that key and quarter
                         CPE             the CPE price of this cycle (non-zero)
                         Previous cycle  the forecast price of the previous cycle for the same quarter (when that cycle's
                                         data is loaded and its price was not Missing)
                         Last actual     first forecast quarter only: the latest non-zero actual price
                         Previous quarter later quarters: the price of the quarter before
                         Missing         none of the above

Actualised quarters are the quarters in the cycle's actuals; forecast quarters run from the next quarter to Q4 of the
following year. Prices are in the key's original currency (OC).

Exceptions on a key (any forecast quarter):
    Missing price     the price source is Missing
    QoQ exception     the price moves more than the QoQ limit against the quarter before (first forecast quarter: the
                      latest actual price)
    CoC exception     the price differs more than the CoC limit from the previous cycle's price for that quarter

    Missing price     the price source is Missing; "with demand" when that quarter has forecast volume (its forecast
                      exposure is valued at the latest actual price, else at a CPE or previous-cycle price of another
                      quarter, else at the median latest actual EUR price of the same GLI and unit at other keys),
                      "no demand" otherwise

Lines: Top / Tail from the key's GLI classification; "No recent actual volume" = no actual volume in the last four
actualised quarters, otherwise "Recent actual volume".

Missing data is returned as None (an actual quarter with no actual, a quarter with no volume loaded, no CPE or no
previous-cycle price), a loaded zero as 0.

Money (EUR), per forecast quarter with forecast volume (table `volume`) and the key's OC -> EUR rate (rates at 5 Key,
else the ratio of EUR to OC actual spend, else 1 for EUR keys):
    forecast spend    price x volume x rate
    price impact      (price - latest actual price) x volume x rate: what the forecast prices cost against today's price
    override impact   (override price - price the key would have without the override) x volume x rate

Review: a buyer marks a key as reviewed (table md_bi_review); a key with an override counts as reviewed. Keys with a QoQ
or CoC exception or a missing price with demand that are not reviewed are "pending".

Overrides are kept in the same database (table md_bi_override), one row per cycle, key and quarter, with who, when
and why; every change is also logged (md_bi_override_log: old and new price). Unsaved overrides can be previewed
(preview): prices before and after, later quarters that change because they carry the price forward, and the money. Results per cycle are cached until the data or an override changes.
"""

from __future__ import annotations

import csv
import gc
import io
import re
import threading

from app.master import MasterDB, _ckey, _qkey, now, quarter as anaplan_quarter, snapshot_cycles

PRECEDENCE = [
    ("Override", "The buyer's override price for the key and quarter."),
    ("CPE", "The CPE price loaded for this cycle (non-zero)."),
    ("Previous cycle", "The previous cycle's forecast price for the same quarter."),
    ("Last actual", "First forecast quarter only: the latest non-zero actual price."),
    ("Previous quarter", "Later quarters: the price of the quarter before."),
    ("Missing", "No price from any of the above."),
]
SOURCES = ["Actual", *[p[0] for p in PRECEDENCE]]
ATTRS = ["key", "gli_code", "description", "site_code", "site", "country", "supplier", "buyer", "network", "pt", "pc",
         "uom", "incoterm_code", "oc", "gli_classification"]
FILTERS = ["buyer", "network", "pt", "pc", "site", "country", "supplier", "gli_classification"]
EXCEPTIONS = {"missing": "Missing price", "missing_demand": "Missing price with forecast demand",
              "missing_nodemand": "Missing price, no forecast demand", "qoq": "QoQ exception", "coc": "CoC exception",
              "override": "Has an override", "pending": "Pending review", "reviewed": "Reviewed", "unvalued": "No exchange rate"}
REVIEW_FLAGS = {"qoq", "coc", "missing_demand"}
STATUS = {True: "No recent actual volume", False: "Recent actual volume"}   # no actual volume in the last 4 actualised quarters
DEFAULT_LIMIT = 0.10
MAX_FORECAST_QUARTERS = 9


class InputError(Exception):
    pass


def qlabel(y: int, q: int) -> str:
    return f"FY{y % 100:02d}-Q{q}"


def qnext(qs: str, n: int = 1) -> str:
    y, q = _qkey(qs)
    i = y * 4 + (q - 1) + n
    return qlabel(i // 4, i % 4 + 1)


def _num(v) -> float | None:
    """'1.234,5' / '1,234.5' / '12,5' / 12.5 -> float; '' -> None."""
    if v is None:
        return None
    if isinstance(v, (int, float)):
        return float(v)
    s = str(v).strip().replace("\xa0", "").replace(" ", "")
    if not s:
        return None
    if "," in s and "." in s:
        s = s.replace(".", "").replace(",", ".") if s.rfind(",") > s.rfind(".") else s.replace(",", "")
    elif "," in s:
        s = s.replace(",", ".") if s.count(",") == 1 else s.replace(",", "")
    try:
        return float(s)
    except ValueError:
        raise InputError(f"'{v}' is not a number.") from None


def _rel(a: float, b: float) -> float | None:
    return (a / b - 1) if a and b else None


class Cockpit:
    def __init__(self, db: MasterDB):
        self.db = db
        self._cache: dict[tuple, dict] = {}
        self._cycles: tuple | None = None
        self._lock = threading.RLock()
        self._cycles_lock = threading.Lock()   # the cycle list never waits for a calculation (which holds _lock)
        with db.tx() as s:
            s.ex("CREATE TABLE IF NOT EXISTS md_bi_override (cycle text, key text, quarter text, price_oc double precision, "
                 "reason text, by_user text, at text)")
            s.ex("CREATE INDEX IF NOT EXISTS md_bi_override_ck ON md_bi_override (cycle, key)")
            s.ex("CREATE TABLE IF NOT EXISTS md_bi_review (cycle text, key text, by_user text, at text)")
            s.ex("CREATE INDEX IF NOT EXISTS md_bi_review_ck ON md_bi_review (cycle, key)")
            # every override change ever saved (md_bi_override keeps only the current price)
            s.ex("CREATE TABLE IF NOT EXISTS md_bi_override_log (cycle text, key text, quarter text, old_price double precision, "
                 "new_price double precision, reason text, by_user text, at text)")
            s.ex("CREATE INDEX IF NOT EXISTS md_bi_override_log_ck ON md_bi_override_log (cycle, key)")

    # ----- data -----
    def _stamp(self) -> tuple:
        """Changes whenever a table is loaded. Overrides are applied to the cached result as they are saved."""
        return tuple(self.db._q("SELECT COALESCE(MAX(loaded_at), ''), COUNT(*), COALESCE(SUM(rows), 0) FROM md_tables")[0])

    def cycles(self) -> list[str]:
        stamp = self._stamp()
        with self._cycles_lock:
            if self._cycles is None or self._cycles[0] != stamp:
                self._cycles = (stamp, self.db.cycles())
            return self._cycles[1]

    def compute(self, cycle: str) -> dict:
        with self._lock:
            stamp = self._stamp()
            if self._cache.get("stamp") != stamp:
                self._cache = {"stamp": stamp}
            if cycle not in self._cache:
                # millions of small objects: the garbage collector would scan them again and again while they are built
                # and on every later request; build without it and then freeze them (they are freed normally later)
                was = gc.isenabled()
                gc.disable()
                try:
                    self._cache[cycle] = self._compute(cycle)
                finally:
                    if was:
                        gc.enable()
                gc.freeze()
            return self._cache[cycle]

    def _previous_cycle(self, cycle: str) -> str | None:
        """The latest earlier cycle: a loaded cycle, or a loaded previous cycle snapshot."""
        earlier = [c for c in {*self.db.cycles(), *snapshot_cycles(self.db)} if _ckey(c) < _ckey(cycle)]
        return max(earlier, key=_ckey) if earlier else None

    def _snapshot(self, prev: str, fq: list[str]) -> tuple[dict, dict]:
        """Prices of a loaded previous cycle snapshot (it wins over recalculating that cycle: it is its final forecast)."""
        prices: dict[str, dict[str, float]] = {}
        want = set(fq)
        for k, q, p in self.db._q("SELECT key, quarter, price_oc FROM md_snapshot WHERE cycle = ?", (prev,)):
            if p and q in want:
                prices.setdefault(k, {})[q] = p
        return prices, {k: {q: ("Snapshot", q, prev) for q in d} for k, d in prices.items()}

    def _compute(self, cycle: str) -> dict:
        db = self.db
        acts: dict[str, dict[str, tuple[float, float, float, float]]] = {}
        for k, q, vol, price, spend, oc_spend in db._q(
                "SELECT key, quarter, volume, oc_price, eur_spend, oc_spend FROM md_actuals WHERE cycle = ?", (cycle,)):
            acts.setdefault(k, {})[q] = (vol or 0.0, price or 0.0, spend or 0.0, oc_spend or 0.0)
        cpe: dict[str, dict[str, float]] = {}
        for k, q, p in db._q("SELECT key, quarter, cpe_price_oc FROM md_cpe WHERE cycle = ?", (cycle,)):
            if p:
                cpe.setdefault(k, {})[q] = p
        ovr: dict[str, dict[str, float]] = {}
        for k, q, p in db._q("SELECT key, quarter, price_oc FROM md_bi_override WHERE cycle = ?", (cycle,)):
            ovr.setdefault(k, {})[q] = p
        vol: dict[str, dict[str, float]] = {}
        for k, q, v in db._q("SELECT key, quarter, volume FROM md_volume WHERE cycle = ?", (cycle,)):
            if v is not None:                    # a loaded zero is kept (shown as 0, not as 'no data')
                vol.setdefault(k, {})[q] = v or 0.0
        rev = {k: (by, at) for k, by, at in db._q("SELECT key, by_user, at FROM md_bi_review WHERE cycle = ?", (cycle,))}

        act_q = sorted({q for d in acts.values() for q in d}, key=_qkey)
        cpe_q = sorted({q for d in cpe.values() for q in d}, key=_qkey)
        first = qnext(act_q[-1]) if act_q else cpe_q[0] if cpe_q else None
        fq: list[str] = []
        if first:
            last = qlabel(_qkey(first)[0] + 1, 4)
            if cpe_q and _qkey(cpe_q[-1]) > _qkey(last):
                last = cpe_q[-1]
            q = first
            while _qkey(q) <= _qkey(last) and len(fq) < MAX_FORECAST_QUARTERS:
                fq.append(q)
                q = qnext(q)
        hist = act_q[-4:]

        prev = self._previous_cycle(cycle)
        prev_prices: dict[str, dict[str, float]] = {}
        prev_origin: dict[str, dict[str, tuple]] = {}
        if prev and prev in snapshot_cycles(db):
            prev_prices, prev_origin = self._snapshot(prev, fq)
        elif prev:
            pr = self.compute(prev)
            idx = {q: i for i, q in enumerate(pr["quarters"])}
            for k, row in pr["rows"].items():
                d = {q: row["price"][idx[q]] for q in fq if q in idx and row["src"][idx[q]] not in ("Missing", "Actual")
                     and row["price"][idx[q]]}
                if d:
                    prev_prices[k] = d
                    prev_origin[k] = {q: row["fo"][idx[q] - len(pr["actualised"])] for q in d}

        ctx = {"acts": acts, "cpe": cpe, "ovr": ovr, "prev": prev_prices, "prev_origin": prev_origin, "act_q": act_q, "hist": hist, "fq": fq,
               "quarters": [*hist, *fq], "vol": vol, "rev": rev, "cycle": cycle, "fx": self._fx(cycle, fq)}
        attrs = [dict(zip(ATTRS, rec)) for rec in db._q(f"SELECT {', '.join(ATTRS)} FROM md_five_key")]
        # reference EUR price per GLI and unit (median of each key's latest actual EUR price), to value missing prices of
        # keys that have no price of their own
        by_gli: dict[tuple[str, str], list[float]] = {}
        for a in attrs:
            ka = acts.get(a["key"])
            if not ka:
                continue
            for q in reversed(act_q):
                x = ka.get(q)
                if x and x[0] and x[2]:
                    by_gli.setdefault((a["gli_code"], a["uom"]), []).append(x[2] / x[0])
                    break
        ctx["gli_ref"] = {g: sorted(v)[len(v) // 2] for g, v in by_gli.items()}
        rows = {a["key"]: self._row(ctx, a) for a in attrs}
        return {"cycle": cycle, "previous": prev if prev_prices else None, "previous_cycle": prev,
                "quarters": ctx["quarters"], "actualised": hist, "forecast": fq, "rows": rows, "ctx": ctx}

    def _fx(self, cycle: str, fq: list[str]) -> dict[str, list[float]]:
        """OC -> EUR rate per key for the forecast quarters, from the rates at 5 Key (a quarter without a rate takes the
        latest earlier one, else the first later one)."""
        sets: dict[str, dict[str, float]] = {}
        for sid, q, v in self.db._q("SELECT rate_set, quarter, rate FROM md_fx_rates WHERE cycle = ? AND rate_type = ?",
                                    (cycle, "oc_to_eur")):
            sets.setdefault(sid, {})[q] = v or 0.0
        vecs: dict[str, list[float]] = {}
        for sid, d in sets.items():
            have = sorted((q for q, v in d.items() if v), key=_qkey)
            vec = []
            for q in fq:
                if d.get(q):
                    vec.append(d[q])
                    continue
                earlier = [x for x in have if _qkey(x) <= _qkey(q)]
                vec.append(d[earlier[-1]] if earlier else d[have[0]] if have else 0.0)
            vecs[sid] = vec
        return {k: vecs[sid] for k, sid in self.db._q("SELECT key, oc_to_eur FROM md_fx_key WHERE cycle = ?", (cycle,))
                if sid in vecs}

    @staticmethod
    def _row(ctx: dict, a: dict) -> dict:
        k, hist, fq, quarters = a["key"], ctx["hist"], ctx["fq"], ctx["quarters"]
        ka, kc = ctx["acts"].get(k, {}), ctx["cpe"].get(k, {})
        ko, kp = ctx["ovr"].get(k, {}), ctx["prev"].get(k, {})
        price: list = []                                             # None: no actual for that quarter
        is_new, spend_4q, volume_4q = True, 0.0, 0.0
        for q in hist:
            x = ka.get(q)
            if x is None:
                price.append(None)
                continue
            price.append(x[1])
            if x[0]:
                is_new = False
            volume_4q += x[0]
            spend_4q += x[2]
        src = ["Actual"] * len(hist)
        latest_q = None
        if ka:
            for q in reversed(ctx["act_q"]):
                x = ka.get(q)
                if x is not None and x[1]:
                    latest_q = q
                    break
        latest = ka[latest_q][1] if latest_q else 0.0
        cyc = ctx.get("cycle", "")
        ko_origin = ctx.get("prev_origin", {}).get(k, {})
        flags = set()

        def track(use_override: bool) -> tuple[list[float], list[str], list]:
            """Price, source and origin per forecast quarter. The origin is where the price first came from,
            (source, quarter, cycle): for a carried price the quarter it was carried from, for a previous-cycle price
            that cycle's own origin."""
            before, ps, ss, os_ = latest, [], [], []
            org = ("Actual", latest_q, cyc) if latest_q else None
            for i, q in enumerate(fq):
                if use_override and q in ko:
                    p, s, org = ko[q], "Override", ("Override", q, cyc)
                elif kc.get(q):
                    p, s, org = kc[q], "CPE", ("CPE", q, cyc)
                elif kp.get(q):
                    p, s = kp[q], "Previous cycle"
                    org = ko_origin.get(q) or ("Previous cycle", q, cyc)
                elif before:
                    p, s = before, ("Last actual" if i == 0 else "Previous quarter")
                else:
                    p, s, org = 0.0, "Missing", None
                ps.append(p)
                ss.append(s)
                os_.append(org)
                before = p
            return ps, ss, os_

        fp, fs, fo = track(True)
        calc = track(False)[0] if ko else fp
        price += fp
        src += fs
        if ko:
            flags.add("override")

        # money, EUR
        kv = ctx["vol"].get(k, {})
        vols = [kv.get(q, 0.0) for q in fq] if kv else [0.0] * len(fq)
        rate = ctx["fx"].get(k)
        if not rate:
            eur = ocs = 0.0
            for x in ka.values():
                eur += x[2]
                ocs += x[3]
            r0 = eur / ocs if eur and ocs else 1.0 if (a["oc"] or "").upper() == "EUR" else 0.0
            rate = [r0] * len(fq)
        ref = latest or next((x for x in kc.values() if x), 0.0) or next((x for x in kp.values() if x), 0.0)
        ref_eur = 0.0 if ref else ctx.get("gli_ref", {}).get((a["gli_code"], a["uom"]), 0.0)   # same GLI elsewhere, EUR
        fc_spend = impact = ovr_impact = exposure = miss_vol = 0.0
        demand_q = priced_q = 0
        miss_demand = miss_any = unvalued = False
        for i, q in enumerate(fq):
            p, v, x = fp[i], vols[i], rate[i]
            if fs[i] == "Missing":
                miss_any = True
            if not v:
                continue
            demand_q += 1
            if not x:
                unvalued = True
            if fs[i] == "Missing":
                miss_demand = True
                miss_vol += v
                exposure += v * ref * x if ref else v * ref_eur
                continue
            priced_q += 1
            fc_spend += p * v * x
            if latest:
                impact += (p - latest) * v * x
            if fs[i] == "Override" and calc[i]:
                ovr_impact += (p - calc[i]) * v * x
        # key level: the largest move against the quarter before, and the change against the previous cycle (weighted by
        # forecast volume where there is some)
        qoq_max, before = None, latest
        for p in fp:
            m = _rel(p, before)
            if m is not None and (qoq_max is None or abs(m) > abs(qoq_max)):
                qoq_max = m
            before = p
        coc_pct = None
        if kp:
            both = [i for i in range(len(fq)) if fp[i] and kp.get(fq[i])]
            w = [vols[i] for i in both] if any(vols[i] for i in both) else [1.0] * len(both)
            den = sum(kp[fq[i]] * wi for i, wi in zip(both, w))
            coc_pct = sum(fp[i] * wi for i, wi in zip(both, w)) / den - 1 if den else None
        if miss_any:
            flags.add("missing")
            flags.add("missing_demand" if miss_demand else "missing_nodemand")
        if unvalued:
            flags.add("unvalued")
        reviewed = ctx["rev"].get(k)
        cls = (a["gli_classification"] or "").upper()
        return {
            **{c: a[c] for c in ATTRS},
            "tier": "Top" if "TOP" in cls else "Tail" if "TAIL" in cls else "",
            "new": is_new, "spend_4q": spend_4q, "volume_4q": volume_4q,
            "latest_actual": latest, "latest_q": latest_q,
            "price": price, "src": src, "fo": fo,
            # the per-quarter detail is built only for the rows shown or downloaded (_detail)
            "_kc": kc, "_kp": kp, "_ko": ko, "_kv": kv, "_rate": rate, "_calc": calc, "_hist": hist, "_fq": fq,
            "fc_volume": (sum(vols) if any(q in kv for q in fq) else None) if kv else None, "qoq_max": qoq_max, "coc_pct": coc_pct,
            "fc_spend": fc_spend, "impact": impact, "ovr_impact": ovr_impact,
            "exposure": exposure, "exposure_valued": bool(ref or ref_eur),
            "exposure_basis": "own" if ref else "same GLI" if ref_eur else "", "missing_volume": miss_vol,
            "demand_q": demand_q, "priced_q": priced_q,
            "reviewed_by": reviewed,
            "flags": flags,
        }

    def _apply_overrides(self, cycle: str, changes: list[dict]) -> None:
        """Updates the cached result for the changed keys only; later cycles (which read this one) are recalculated."""
        with self._lock:
            res = self._cache.get(cycle)
            if res is None:
                return
            ctx = res["ctx"]
            for c in changes:
                d = ctx["ovr"].setdefault(c["key"], {})
                if c["new"] is None:
                    d.pop(c["quarter"], None)
                else:
                    d[c["quarter"]] = c["new"]
            ks = {c["key"] for c in changes}
            for k in ks:
                res["rows"][k] = self._row(ctx, res["rows"][k])
            self._changed(res, ks)
            for other in [c for c in self._cache if c != "stamp" and _ckey(c) > _ckey(cycle)]:
                del self._cache[other]

    def set_review(self, cycle: str, keys: list[str], reviewed: bool, user: str) -> list[str]:
        """Marks keys as reviewed (or not). Returns the keys that changed."""
        res = self.compute(cycle)
        unknown = [k for k in keys if k not in res["rows"]]
        if unknown:
            raise InputError(f"Not in the 5 Key master: {', '.join(unknown[:5])}.")
        ctx = res["ctx"]
        changed = [k for k in dict.fromkeys(keys) if (k in ctx["rev"]) != reviewed]
        if not changed:
            return []
        at = now()
        with self.db.tx() as s:
            for k in changed:
                s.ex("DELETE FROM md_bi_review WHERE cycle = ? AND key = ?", (cycle, k))
                if reviewed:
                    s.ex("INSERT INTO md_bi_review VALUES (?, ?, ?, ?)", (cycle, k, user, at))
        with self._lock:
            for k in changed:
                if reviewed:
                    ctx["rev"][k] = (user, at)
                else:
                    ctx["rev"].pop(k, None)
                res["rows"][k] = self._row(ctx, res["rows"][k])
            self._changed(res, changed)
        return changed

    # ----- exceptions with limits -----
    @staticmethod
    def _flags(r: dict, nh: int, qoq_lim: float, coc_lim: float) -> set[str]:
        f = set(r["flags"])
        before = r["latest_actual"]
        kp, fq, price = r["_kp"], r["_fq"], r["price"]
        for i, q in enumerate(fq):
            p = price[nh + i]
            if before and p and abs(p / before - 1) > qoq_lim:
                f.add("qoq")
            c = kp.get(q) if kp else None
            if c and p and abs(p / c - 1) > coc_lim:
                f.add("coc")
            before = p
        if r["reviewed_by"] or "override" in f:
            f.add("reviewed")
        elif f & REVIEW_FLAGS:
            f.add("pending")
        return f

    def _select(self, cycle: str, filters: dict[str, str] | None, q: str, exception: str, source: str, tier: str,
                status: str, qoq_limit: float, coc_limit: float):
        """The keys in the attribute filters and search (base, which the KPIs count) and of those the keys the grid
        shows (shown), each with its exception flags."""
        if cycle not in self.cycles():
            raise InputError(f"No transaction data is loaded for cycle '{cycle}'.")
        res = self.compute(cycle)
        nh = len(res["actualised"])
        filters = {k: v for k, v in (filters or {}).items() if k in FILTERS and v}
        terms = [t for t in q.lower().split() if t]
        with self._lock:
            fc = res.setdefault("flags", {}).setdefault((qoq_limit, coc_limit), {})   # flags per limits, kept
        fl = list(filters.items())
        base = []           # keys that pass the attribute filters (the KPIs count these)
        for k, r in res["rows"].items():
            if fl and any((r[a] or "") != v for a, v in fl):
                continue
            if terms:
                hay = r.get("_hay")
                if hay is None:
                    hay = r["_hay"] = " ".join(str(r[c] or "") for c in ATTRS).lower()
                if not all(t in hay for t in terms):
                    continue
            f = fc.get(k)
            if f is None:
                f = fc[k] = self._flags(r, nh, qoq_limit, coc_limit)
            base.append((r, f))
        shown = [(r, f) for r, f in base
                 if (not exception or exception in f)
                 and (not source or source in r["src"][nh:])
                 and (not tier or r["tier"] == tier)
                 and (not status or (status == "new") == r["new"])]
        return res, nh, filters, base, shown

    def _query(self, cycle: str, filters, q: str, exception: str, source: str, tier: str, status: str, sort: str,
               qoq_limit: float, coc_limit: float, figures: bool = True):
        """The keys for one set of filters, sorted, with the KPIs: kept until something changes, so paging, going back
        to a filter and downloading do not calculate again."""
        res = self.compute(cycle) if cycle in self.cycles() else None
        fkey = (tuple(sorted((k, v) for k, v in (filters or {}).items() if k in FILTERS and v)), q, exception, source,
                tier, status, sort, qoq_limit, coc_limit)
        if res is not None:
            with self._lock:
                hit = res.setdefault("queries", {}).get(fkey)
            if hit and (hit["kpi"] is not None or not figures):
                return res, len(res["actualised"]), dict(fkey[0]), hit
        res, nh, filters, base, shown = self._select(cycle, filters, q, exception, source, tier, status, qoq_limit,
                                                     coc_limit)
        self._sort(shown, sort)
        hit = {"shown": shown, "kpi": None, "summary": None, "mix": None}
        if figures:
            # the figures depend on the attribute filters, search and limits only, not on focus or sort
            bkey = (fkey[0], q, qoq_limit, coc_limit)
            with self._lock:
                fig = res.setdefault("figures", {}).get(bkey)
            if fig is None:
                kpi, mix = self._kpis(base, nh)
                fig = {"kpi": kpi, "mix": mix, "summary": self._summary(base)}
                with self._lock:
                    res["figures"][bkey] = fig
                    while len(res["figures"]) > 16:
                        res["figures"].pop(next(iter(res["figures"])))
            hit.update(fig)
        with self._lock:
            qs = res.setdefault("queries", {})
            qs[fkey] = hit
            while len(qs) > 16:                                   # keep the most recent ones
                qs.pop(next(iter(qs)))
        return res, nh, filters, hit

    def _changed(self, res: dict, keys) -> None:
        """Rows of these keys were recalculated: drop what was kept for them."""
        for fc in res.get("flags", {}).values():
            for k in keys:
                fc.pop(k, None)
        res.get("queries", {}).clear()
        res.get("figures", {}).clear()

    # ----- the screen -----
    def view(self, cycle: str, filters: dict[str, str] | None = None, q: str = "", exception: str = "",
             source: str = "", tier: str = "", status: str = "", sort: str = "spend", offset: int = 0, limit: int = 50,
             qoq_limit: float = DEFAULT_LIMIT, coc_limit: float = DEFAULT_LIMIT) -> dict:
        res, nh, filters, qr = self._query(cycle, filters, q, exception, source, tier, status, sort, qoq_limit, coc_limit)
        shown, kpi, summary, mix = qr["shown"], qr["kpi"], qr["summary"], qr["mix"]
        limit = max(1, min(int(limit), 200))
        page = shown[max(0, offset): offset + limit]
        return {
            "cycle": cycle, "previous_cycle": res["previous_cycle"], "previous_used": res["previous"] is not None,
            "quarters": res["quarters"], "actualised": res["actualised"], "forecast": res["forecast"],
            "kpis": kpi, "summary": summary, "source_mix": mix, "has_volume": bool(res["ctx"]["vol"]), "total": len(shown), "offset": offset,
            "rows": [self._out(r, f) for r, f in page],
            "options": self._options_cached(res, filters),
            "precedence": [{"source": s, "rule": w} for s, w in PRECEDENCE],
            "limits": {"qoq": qoq_limit, "coc": coc_limit},
        }

    @staticmethod
    def _sort(shown: list, sort: str) -> None:
        """Largest first (5 Key: A to Z); a sort ending in "_rev" is the same order turned round (column header button)."""
        rev = sort.endswith("_rev")
        if rev:
            sort = sort[:-4]
        if sort == "key":
            shown.sort(key=lambda x: x[0]["key"])
        elif sort == "exceptions":
            shown.sort(key=lambda x: (-len(x[1] & (REVIEW_FLAGS | {"missing_nodemand"})), -x[0]["fc_spend"]))
        elif sort == "impact":
            shown.sort(key=lambda x: -abs(x[0]["impact"]))
        elif sort == "qoq":
            shown.sort(key=lambda x: -abs(x[0]["qoq_max"] or 0))
        elif sort == "coc":
            shown.sort(key=lambda x: -abs(x[0]["coc_pct"] or 0))
        elif sort == "volume":
            shown.sort(key=lambda x: -(x[0]["fc_volume"] or 0))
        elif sort == "override_impact":
            shown.sort(key=lambda x: -abs(x[0]["ovr_impact"]))
        elif sort == "exposure":
            shown.sort(key=lambda x: (-x[0]["exposure"], -x[0]["missing_volume"], -x[0]["spend_4q"]))
        elif sort == "spend_4q":
            shown.sort(key=lambda x: -x[0]["spend_4q"])
        else:
            shown.sort(key=lambda x: (-x[0]["fc_spend"], -x[0]["spend_4q"]))
        if rev:
            shown.reverse()

    @staticmethod
    def _detail(r: dict, name: str) -> list:
        """A per-quarter list over all quarters (actualised + forecast) for one row."""
        hist, fq = r["_hist"], r["_fq"]
        nh = len(hist)
        if name == "origin":
            return [*([None] * nh), *r["fo"]]
        if name == "calc":
            return [*([0.0] * nh), *r["_calc"]]
        if name == "rate":
            return [*([0.0] * nh), *r["_rate"]]
        if name == "vol":
            kv = r["_kv"]
            return [*([None] * nh), *[kv.get(q) for q in fq]]           # None: no volume loaded
        d = {"cpe": r["_kc"], "prev": r["_kp"], "override": r["_ko"]}[name]
        return [d.get(q) for q in (*hist, *fq)]

    @staticmethod
    def _out(r: dict, f: set[str]) -> dict:
        return {**{k: r[k] for k in ATTRS}, "tier": r["tier"], "status": STATUS[r["new"]],
                "spend_4q": round(r["spend_4q"], 2), "volume_4q": r["volume_4q"], "latest_actual": r["latest_actual"],
                "latest_q": r["latest_q"], "price": r["price"], "src": r["src"],
                **{n: Cockpit._detail(r, n) for n in ("origin", "cpe", "prev", "override", "calc", "vol", "rate")},
                "fc_volume": r["fc_volume"],
                "qoq_max": r["qoq_max"], "coc_pct": r["coc_pct"], "fc_spend": round(r["fc_spend"], 2), "impact": round(r["impact"], 2),
                "ovr_impact": round(r["ovr_impact"], 2), "exposure": round(r["exposure"], 2),
                "exposure_valued": r["exposure_valued"], "exposure_basis": r["exposure_basis"], "missing_volume": r["missing_volume"],
                "reviewed_by": list(r["reviewed_by"]) if r["reviewed_by"] else None, "flags": sorted(f)}

    @staticmethod
    def _kpis(base: list[tuple[dict, set[str]]], nh: int) -> tuple[list[dict], dict[str, int]]:
        """Line counts and spend per group, and how often each price source is used, in one pass."""
        names = ["Total lines", STATUS[True], STATUS[False], "Top lines", "Tail lines", "QoQ exception", "CoC exception",
                 "Missing price", "Overridden"]
        n = [0] * 9
        s4 = [0.0] * 9
        fc = [0.0] * 9
        mix: dict[str, int] = {s: 0 for s in SOURCES[1:]}
        for r, f in base:
            hit = (True, r["new"], not r["new"], r["tier"] == "Top", r["tier"] == "Tail", "qoq" in f, "coc" in f,
                   "missing" in f, "override" in f)
            a, b = r["spend_4q"], r["fc_spend"]
            for i, h in enumerate(hit):
                if h:
                    n[i] += 1
                    s4[i] += a
                    fc[i] += b
            for x in r["src"][nh:]:
                mix[x] += 1
        return [{"name": names[i], "lines": n[i], "spend_4q": round(s4[i], 2), "fc_spend": round(fc[i], 2)}
                for i in range(9)], mix

    @staticmethod
    def _summary(base: list[tuple[dict, set[str]]]) -> dict:
        """The headline figures for the keys in the current filters."""
        rs = [r for r, _ in base]
        demand_q = sum(r["demand_q"] for r in rs)
        priced_q = sum(r["priced_q"] for r in rs)
        miss = [r for r, f in base if "missing_demand" in f]
        miss.sort(key=lambda r: (-r["exposure"], -r["missing_volume"]))
        by_basis = lambda b: sum(1 for r in miss if r["exposure_basis"] == b)  # noqa: E731
        count = lambda flag: sum(1 for _, f in base if flag in f)  # noqa: E731
        up = sum(r["impact"] for r in rs if r["impact"] > 0)
        return {
            "forecast_spend": round(sum(r["fc_spend"] for r in rs), 2),
            "lines_with_demand": sum(1 for r in rs if r["demand_q"]),
            "spend_4q": round(sum(r["spend_4q"] for r in rs), 2),
            "coverage": {"priced": priced_q, "with_demand": demand_q,
                         "pct": round(priced_q / demand_q, 4) if demand_q else None},
            "impact": round(sum(r["impact"] for r in rs), 2), "impact_up": round(up, 2),
            "impact_down": round(sum(r["impact"] for r in rs if r["impact"] < 0), 2),
            "override_impact": round(sum(r["ovr_impact"] for r in rs), 2), "overridden": count("override"),
            "reviewed": count("reviewed"), "pending": count("pending"),
            "missing_demand": {"lines": len(miss), "exposure": round(sum(r["exposure"] for r in miss), 2),
                               "not_valued": sum(1 for r in miss if not r["exposure_valued"]),
                               "valued_same_gli": by_basis("same GLI"),
                               "top": [{"key": r["key"], "description": r["description"], "exposure": round(r["exposure"], 2),
                                        "valued": r["exposure_valued"], "basis": r["exposure_basis"],
                                        "missing_volume": r["missing_volume"], "uom": r["uom"]}
                                       for r in miss[:5]]},
            "missing_nodemand": count("missing_nodemand"),
            "unvalued": count("unvalued"),
        }

    def _options_cached(self, res: dict, filters: dict[str, str]) -> dict[str, list[str]]:
        cache = res.setdefault("options", {})
        k = tuple(sorted(filters.items()))
        if k not in cache:
            cache[k] = self._options(res, filters)
        return cache[k]

    @staticmethod
    def _options(res: dict, filters: dict[str, str]) -> dict[str, list[str]]:
        """Values for each filter among keys matching the *other* filters, so the lists narrow as you pick."""
        out: dict[str, set[str]] = {k: set() for k in FILTERS}
        for r in res["rows"].values():
            for k in FILTERS:
                if all((r[o] or "") == v for o, v in filters.items() if o != k):
                    if r[k]:
                        out[k].add(r[k])
        return {k: sorted(v) for k, v in out.items()}

    def key_detail(self, cycle: str, key: str) -> dict:
        res = self.compute(cycle)
        r = res["rows"].get(key)
        if not r:
            raise InputError(f"Key '{key}' is not in the 5 Key master.")
        hist = {q: v for q, v in self.db._q("SELECT quarter, oc_price FROM md_actuals WHERE cycle = ? AND key = ?",
                                                (cycle, key))}
        log = [dict(zip(["quarter", "price_oc", "reason", "by", "at"], x)) for x in self.db._q(
            "SELECT quarter, price_oc, reason, by_user, at FROM md_bi_override WHERE cycle = ? AND key = ?", (cycle, key))]
        history = [dict(zip(["quarter", "old", "new", "reason", "by", "at"], x)) for x in self.db._q(
            "SELECT quarter, old_price, new_price, reason, by_user, at FROM md_bi_override_log WHERE cycle = ? AND key = ?",
            (cycle, key))]
        history.sort(key=lambda h: (h["at"] or "", _qkey(h["quarter"])), reverse=True)
        return {**self._out(r, self._flags(r, len(res["actualised"]), DEFAULT_LIMIT, DEFAULT_LIMIT)),
                "quarters": res["quarters"], "actualised": res["actualised"], "forecast": res["forecast"],
                "actuals_all": dict(sorted(hist.items(), key=lambda kv: _qkey(kv[0]))), "overrides": log,
                "history": history}

    # ----- overrides -----
    def _validate(self, cycle: str, rows: list[dict]) -> tuple[list[dict], list[dict]]:
        """rows: {key, quarter, price}; an empty price removes the override. Returns the real changes
        ({key, quarter, old, new}) and the rows in error ({key, quarter, error})."""
        res = self.compute(cycle)
        fq = set(res["forecast"])
        latest: dict[tuple[str, str], dict] = {}
        for i, r in enumerate(rows, 1):
            k, q = str(r.get("key", "")).strip(), anaplan_quarter(str(r.get("quarter", "")).strip())
            latest[(k, q)] = {**r, "_i": r.get("_row") or i}      # the last value given for a cell wins
        changes, errors = [], []

        def err(k: str, q: str, r: dict, problem: str) -> None:
            v = r.get("price")
            errors.append({"row": r["_i"], "key": k, "quarter": q, "value": "" if v is None else str(v), "problem": problem,
                           "error": f"{'Row ' + str(r['_i']) + ': ' if r.get('_row') else ''}{k or '(no 5 Key)'} {q}: {problem}"})

        for (k, q), r in latest.items():
            try:
                p = _num(r.get("price"))
            except InputError as e:
                err(k, q, r, str(e))
                continue
            if k not in res["rows"]:
                err(k, q, r, "not in the 5 Key master.")
                continue
            if q not in fq:
                err(k, q, r, f"not a forecast quarter of {cycle} ({', '.join(res['forecast'])}).")
                continue
            if p is not None and p <= 0:
                err(k, q, r, "a price must be above zero (write 'remove' to go back to the calculated price).")
                continue
            old = res["rows"][k]["_ko"].get(q)
            if (old is None and p is None) or (old is not None and p is not None and abs(old - p) < 1e-9):
                continue
            changes.append({"key": k, "quarter": q, "old": old, "new": p})
        errors.sort(key=lambda e: (e["row"] if isinstance(e["row"], int) else 0))
        return changes, errors

    def save_overrides(self, cycle: str, rows: list[dict], reason: str, user: str) -> list[dict]:
        """rows: {key, quarter, price}; an empty price removes the override. Returns the changes (for the audit log)."""
        if not (reason or "").strip():
            raise InputError("Write a reason for these changes.")
        changes, errors = self._validate(cycle, rows)
        if errors:
            more = f" (and {len(errors) - 5} more)" if len(errors) > 5 else ""
            raise InputError("Nothing was saved. " + " · ".join(e["error"] for e in errors[:5]) + more)
        if changes:
            at = now()
            with self.db.tx() as s:
                for c in changes:
                    s.ex("DELETE FROM md_bi_override WHERE cycle = ? AND key = ? AND quarter = ?", (cycle, c["key"], c["quarter"]))
                    if c["new"] is not None:
                        s.ex("INSERT INTO md_bi_override VALUES (?, ?, ?, ?, ?, ?, ?)",
                             (cycle, c["key"], c["quarter"], c["new"], reason.strip(), user, at))
                    s.ex("INSERT INTO md_bi_override_log VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                         (cycle, c["key"], c["quarter"], c["old"], c["new"], reason.strip(), user, at))
            self._apply_overrides(cycle, changes)
        return changes

    def preview(self, cycle: str, rows: list[dict], detail: int = 300, max_errors: int = 200,
                with_rows: bool = False) -> dict:
        """What unsaved override prices would do, without saving them: for each key its forecast prices before and
        after (quarters typed in, and later quarters that change because they carry the price forward), and the
        forecast spend, price impact and override impact before and after, in EUR."""
        changes, errors = self._validate(cycle, rows)
        res = self.compute(cycle)
        ctx, nh, fq = res["ctx"], len(res["actualised"]), res["forecast"]
        by_key: dict[str, dict[str, float | None]] = {}
        for c in changes:
            by_key.setdefault(c["key"], {})[c["quarter"]] = c["new"]
        ovr = dict(ctx["ovr"])
        for k, d in by_key.items():
            o = dict(ovr.get(k, {}))
            for q, p in d.items():
                if p is None:
                    o.pop(q, None)
                else:
                    o[q] = p
            ovr[k] = o
        ctx2 = {**ctx, "ovr": ovr}
        keys, tot = [], {"spend_before": 0.0, "spend_after": 0.0, "impact_before": 0.0, "impact_after": 0.0,
                         "ovr_before": 0.0, "ovr_after": 0.0}
        cells = downstream = 0
        for k, d in by_key.items():
            b = res["rows"][k]
            a = self._row(ctx2, b)
            edited = [q in d for q in fq]
            moved = [not edited[i] and abs(a["price"][nh + i] - b["price"][nh + i]) > 1e-12 for i in range(len(fq))]
            cells += sum(edited)
            downstream += sum(moved)
            spend = lambda r: [r["price"][nh + i] * (r["_kv"].get(q) or 0) * r["_rate"][i]  # noqa: E731
                               if r["src"][nh + i] != "Missing" else 0.0 for i, q in enumerate(fq)]
            for x, y in (("spend", "fc_spend"), ("impact", "impact"), ("ovr", "ovr_impact")):
                tot[f"{x}_before"] += b[y]
                tot[f"{x}_after"] += a[y]
            keys.append({"key": k, "description": b["description"], "oc": b["oc"], "uom": b["uom"],
                         "before": b["price"][nh:], "after": a["price"][nh:], "src_before": b["src"][nh:],
                         "src_after": a["src"][nh:], "edited": edited, "downstream": moved, "vol": [b["_kv"].get(q) for q in fq],
                         "spend_q_before": spend(b), "spend_q_after": spend(a),
                         "spend_before": round(b["fc_spend"], 2), "spend_after": round(a["fc_spend"], 2),
                         "impact_before": round(b["impact"], 2), "impact_after": round(a["impact"], 2),
                         "ovr_before": round(b["ovr_impact"], 2), "ovr_after": round(a["ovr_impact"], 2),
                         "no_volume": not any(b["_kv"].get(q) for q in fq)})
        keys.sort(key=lambda x: -abs(x["spend_after"] - x["spend_before"]))
        return {"cycle": cycle, "forecast": fq, "changes": len(changes), "cells": cells, "downstream": downstream,
                "keys_changed": len(keys), "totals": {k: round(v, 2) for k, v in tot.items()},
                "keys": keys[:detail], "errors": errors[:max_errors], "error_count": len(errors),
                "unchanged": len(rows) - len(changes) - len(errors),
                **({"rows": [{"key": c["key"], "quarter": c["quarter"], "price": "" if c["new"] is None else c["new"]}
                             for c in changes]} if with_rows else {})}

    def cells(self, cycle: str, quarters: list[str], limit: int = 500_000, **select) -> dict:
        """The current forecast price of every key in the filters for the given quarters (for a bulk change on all of
        them; the screen applies the change to its own draft)."""
        res, nh, _f, qr = self._query(cycle, select.get("filters"), select.get("q", ""), select.get("exception", ""),
                                      select.get("source", ""), select.get("tier", ""), select.get("status", ""), "key",
                                      select.get("qoq_limit", DEFAULT_LIMIT), select.get("coc_limit", DEFAULT_LIMIT),
                                      figures=False)
        shown = qr["shown"]
        qs = [q for q in res["forecast"] if q in set(quarters)]
        if len(shown) * len(qs) > limit:
            raise InputError(f"That is {len(shown) * len(qs):,} prices, more than {limit:,} at once: narrow the filters.")
        idx = [res["quarters"].index(q) for q in qs]
        return {"quarters": qs, "keys": [{"key": r["key"], "price": [r["price"][i] for i in idx],
                                          "src": [r["src"][i] for i in idx]} for r, _ in shown]}

    def parse_upload(self, cycle: str, filename: str, raw: bytes) -> list[dict]:
        """Override prices from a file: CSV, tab-delimited text or Excel. Either long (5 Key, Quarter, Override price;
        the override template) or wide (5 Key and one column per quarter, as the download gives it). Decimal comma or
        dot. An empty cell changes nothing; 'remove' (or 'calculated') takes the override off. Each row carries its
        row number in the file (_row)."""
        res = self.compute(cycle)
        table = _read_table(filename, raw)
        if not table:
            raise InputError(f"{filename} is empty.")
        head = [_norm(h) for h in table[0]]
        kcol = next((i for i, h in enumerate(head) if h in ("5 key", "key", "5key")), None)
        if kcol is None:
            raise InputError(f"{filename}: no '5 Key' column in the first row.")
        qcol = next((i for i, h in enumerate(head) if h in ("quarter", "time", "period")), None)
        pcol = next((i for i, h in enumerate(head) if h == "override price"), None)
        if pcol is None:
            pcol = next((i for i, h in enumerate(head) if "override" in h or h in ("price", "price oc")), None)

        def value(v):
            t = "" if v is None else str(v).strip()
            if not t:
                return None                                   # empty: no change
            return "" if t.lower() in ("remove", "calculated", "delete", "clear") else v

        out = []
        if qcol is not None and pcol is not None:
            for n, r in enumerate(table[1:], 2):
                if len(r) > max(kcol, qcol) and str(r[kcol] or "").strip():
                    v = value(r[pcol] if pcol < len(r) else None)
                    if v is not None:
                        out.append({"key": str(r[kcol]).strip(), "quarter": str(r[qcol] or "").strip(), "price": v, "_row": n})
            return out
        fq = set(res["forecast"])
        cols = {}
        only_ovr = any("override" in h for h in head)       # the download: take the override columns only
        for i, h in enumerate(table[0]):
            raw_h = str(h or "").strip()
            m = re.search(r"(FY\d{2}-Q[1-4]|Q[1-4]\s*FY\d{2})", raw_h, re.I)
            if only_ovr and "override" not in raw_h.lower():
                continue
            if m and i != kcol and not re.search(r"cpe|actual|previous|source|calculated|forecast", raw_h, re.I):
                q = anaplan_quarter(re.sub(r"\s+", " ", m.group(1).upper()))
                if q in fq:
                    cols[i] = q
        if not cols:
            raise InputError(f"{filename}: no override columns. Use the override template (5 Key, Quarter, Override "
                             f"price), or one column per forecast quarter ({', '.join(res['forecast'])}).")
        for n, r in enumerate(table[1:], 2):
            if len(r) <= kcol or not str(r[kcol] or "").strip():
                continue
            for i, q in cols.items():
                v = value(r[i] if i < len(r) else None)
                if v is not None:
                    out.append({"key": str(r[kcol]).strip(), "quarter": q, "price": v, "_row": n})
        return out

    def _rows_for_download(self, cycle: str, **kw) -> tuple[dict, list[dict]]:
        sort = kw.pop("sort", "spend")
        for k in ("offset", "limit"):
            kw.pop(k, None)
        res, _nh, _f, qr = self._query(cycle, kw.get("filters"), kw.get("q", ""), kw.get("exception", ""),
                                       kw.get("source", ""), kw.get("tier", ""), kw.get("status", ""), sort,
                                       kw.get("qoq_limit", DEFAULT_LIMIT), kw.get("coc_limit", DEFAULT_LIMIT), figures=False)
        return res, [self._out(r, f) for r, f in qr["shown"]]

    def export_rows(self, cycle: str, **kw) -> tuple[list[str], list[list]]:
        """The grid for the keys in the filters (all keys without filters), one row per key."""
        res, rows = self._rows_for_download(cycle, **kw)
        qs, nh = res["quarters"], len(res["actualised"])
        head = ["5 Key", "GLI Code", "Description", "Site", "Supplier", "Buyer", "PC", "UOM", "OC", "GLI Classification",
                "Recent actual volume", "Spend last 4 quarters (EUR)", "Forecast volume", "Forecast spend (EUR)",
                "Price impact vs last actual (EUR)", "Largest QoQ move", "CoC vs previous cycle",
                "Override impact (EUR)", "Missing price exposure (EUR)", "Reviewed by", "Exceptions"]
        head += [f"{q} Actual price" for q in qs[:nh]]
        head += [f"{q} Forecast price" for q in qs[nh:]] + [f"{q} Source" for q in qs[nh:]]
        head += [f"{q} Override price" for q in qs[nh:]]
        out = []
        for r in rows:
            out.append([r["key"], r["gli_code"], r["description"], r["site"], r["supplier"], r["buyer"], r["pc"], r["uom"],
                        r["oc"], r["gli_classification"], r["status"], r["spend_4q"], r["fc_volume"], r["fc_spend"],
                        r["impact"], r["qoq_max"], r["coc_pct"], r["ovr_impact"], r["exposure"],
                        (r["reviewed_by"] or [""])[0],
                        ", ".join(EXCEPTIONS[f] for f in r["flags"] if f not in ("missing", "reviewed")),
                        *r["price"][:nh], *r["price"][nh:], *r["src"][nh:],
                        *["" if x is None else x for x in r["override"][nh:]]])
        return head, out

    def template_rows(self, cycle: str, **kw) -> tuple[list[str], list[list]]:
        """The override template: one row per key and forecast quarter, with today's price and source; fill
        'Override price' (empty = no change, 'remove' = back to the calculated price) and load it back."""
        res, rows = self._rows_for_download(cycle, **kw)
        nh = len(res["actualised"])
        head = ["5 Key", "Description", "Supplier", "Buyer", "UOM", "OC", "Quarter", "Current price", "Current source",
                "Saved override", "Forecast volume", "Override price"]
        out = []
        for r in rows:
            for i, q in enumerate(res["forecast"]):
                j = nh + i
                out.append([r["key"], r["description"], r["supplier"], r["buyer"], r["uom"], r["oc"], q,
                            r["price"][j] or "", r["src"][j], "" if r["override"][j] is None else r["override"][j],
                            "" if r["vol"][j] is None else r["vol"][j], ""])
        return head, out


def _norm(h) -> str:
    return re.sub(r"[^a-z0-9]+", " ", str(h or "").lower()).strip()


def _read_table(filename: str, raw: bytes) -> list[list]:
    if filename.lower().endswith((".xlsx", ".xlsm")):
        from openpyxl import load_workbook
        try:
            wb = load_workbook(io.BytesIO(raw), read_only=True, data_only=True)
        except Exception as e:  # noqa: BLE001
            raise InputError(f"{filename}: could not open as an Excel workbook.") from e
        found: list[list] = []
        for ws in wb.worksheets:                 # the sheet with a 5 Key column (a download also has an 'About' sheet)
            rows = [list(r) for r in ws.iter_rows(values_only=True)]
            rows = [r for r in rows if any(c not in (None, "") for c in r)]
            if rows and any(_norm(h) in ("5 key", "key", "5key") for h in rows[0]):
                found = rows
                break
        wb.close()
        return found
    text = raw.decode("utf-8-sig", errors="replace")
    first = text.splitlines()[0] if text else ""
    delim = "\t" if "\t" in first else ";" if first.count(";") > first.count(",") else ","
    return [r for r in csv.reader(io.StringIO(text), delimiter=delim) if any(c.strip() for c in r)]


def snapshot_sample(cp: "Cockpit", cycle: str) -> tuple[str, bytes]:
    """A made-up previous cycle snapshot to try the feature: for the cycle two months before `cycle`, each key's current
    forecast price moved by -6 % to +4 % and its forecast volume by -10 % to +10 % (fixed per key, so the file is the same
    each time). Returns (snapshot cycle, xlsx bytes) in the layout the Data screen loads (master._read_snapshot)."""
    import random
    import zlib

    from openpyxl import Workbook

    from app.master import SNAPSHOT_TITLE, cycle_name

    mon = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]
    y, m = _ckey(cycle)
    m -= 2
    if m < 0:
        y, m = y - 1, m + 12
    snap = f"{mon[m]}-{y:02d}"
    res = cp.compute(cycle)
    qs, fq, vol = res["quarters"], res["forecast"], res["ctx"]["vol"]
    at = {q: qs.index(q) for q in fq}
    label = lambda q: f"Q{q[-1]} FY{q[2:4]}"  # noqa: E731  FY27-Q1 -> Q1 FY27
    wb = Workbook(write_only=True)
    ws = wb.create_sheet("Snapshot")
    ws.append([SNAPSHOT_TITLE.format(cycle=snap.replace("-", " ")), "Forecast price (OC)", *[None] * (len(fq) - 1),
               "Forecast volume", *[None] * (len(fq) - 1)])
    ws.append(["5 Key", *[label(q) for q in fq], *[label(q) for q in fq]])
    for k, r in res["rows"].items():
        prices = [r["price"][at[q]] if r["src"][at[q]] not in ("Missing", "Actual") else None for q in fq]
        if not any(prices):
            continue
        rnd = random.Random(zlib.crc32(k.encode()))
        pf, vf = 1 + rnd.uniform(-0.06, 0.04), 1 + rnd.uniform(-0.10, 0.10)
        kv = vol.get(k, {})
        ws.append([k, *[round(p * pf, 4) if p else None for p in prices],
                   *[round(kv[q] * vf, 2) if kv.get(q) else None for q in fq]])
    buf = io.BytesIO()
    wb.save(buf)
    assert cycle_name(snap) == snap
    return snap, buf.getvalue()
