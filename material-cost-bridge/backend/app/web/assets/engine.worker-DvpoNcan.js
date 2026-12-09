(function(){var e=`"""Buyer input (Buyer's Cockpit) at 5 Key level, on the loaded master and transaction data (app/master.py).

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

Money (EUR), per forecast quarter with forecast volume (table \`volume\`) and the key's OC -> EUR rate (rates at 5 Key,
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
    s = str(v).strip().replace("\\xa0", "").replace(" ", "")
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
            m = re.search(r"(FY\\d{2}-Q[1-4]|Q[1-4]\\s*FY\\d{2})", raw_h, re.I)
            if only_ovr and "override" not in raw_h.lower():
                continue
            if m and i != kcol and not re.search(r"cpe|actual|previous|source|calculated|forecast", raw_h, re.I):
                q = anaplan_quarter(re.sub(r"\\s+", " ", m.group(1).upper()))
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
    delim = "\\t" if "\\t" in first else ";" if first.count(";") > first.count(",") else ","
    return [r for r in csv.reader(io.StringIO(text), delimiter=delim) if any(c.strip() for c in r)]


def snapshot_sample(cp: "Cockpit", cycle: str) -> tuple[str, bytes]:
    """A made-up previous cycle snapshot to try the feature: for the cycle two months before \`cycle\`, each key's current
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
`,t=`"""Local currency of a country (ISO 4217), used to find a 5 Key's local currency (LC) from its site's country when the
Site master does not give one. Names are matched case-insensitively; a few common spellings are listed."""

COUNTRY_CURRENCY = {
    # euro area
    "austria": "EUR", "belgium": "EUR", "croatia": "EUR", "cyprus": "EUR", "estonia": "EUR", "finland": "EUR",
    "france": "EUR", "germany": "EUR", "greece": "EUR", "ireland": "EUR", "italy": "EUR", "latvia": "EUR",
    "lithuania": "EUR", "luxembourg": "EUR", "malta": "EUR", "netherlands": "EUR", "the netherlands": "EUR",
    "portugal": "EUR", "slovakia": "EUR", "slovenia": "EUR", "spain": "EUR", "montenegro": "EUR", "kosovo": "EUR",
    # rest of Europe
    "united kingdom": "GBP", "uk": "GBP", "great britain": "GBP", "england": "GBP", "switzerland": "CHF",
    "norway": "NOK", "sweden": "SEK", "denmark": "DKK", "iceland": "ISK", "poland": "PLN", "czech republic": "CZK",
    "czechia": "CZK", "hungary": "HUF", "romania": "RON", "bulgaria": "BGN", "serbia": "RSD", "bosnia and herzegovina": "BAM",
    "north macedonia": "MKD", "albania": "ALL", "moldova": "MDL", "ukraine": "UAH", "belarus": "BYN", "russia": "RUB",
    "russian federation": "RUB", "turkey": "TRY", "turkiye": "TRY", "türkiye": "TRY", "georgia": "GEL",
    "armenia": "AMD", "azerbaijan": "AZN", "kazakhstan": "KZT", "uzbekistan": "UZS",
    # Americas
    "united states": "USD", "united states of america": "USD", "usa": "USD", "us": "USD", "canada": "CAD",
    "mexico": "MXN", "brazil": "BRL", "argentina": "ARS", "chile": "CLP", "colombia": "COP", "peru": "PEN",
    "ecuador": "USD", "bolivia": "BOB", "paraguay": "PYG", "uruguay": "UYU", "venezuela": "VES",
    "guatemala": "GTQ", "costa rica": "CRC", "panama": "PAB", "honduras": "HNL", "nicaragua": "NIO",
    "el salvador": "USD", "dominican republic": "DOP", "jamaica": "JMD", "trinidad and tobago": "TTD",
    "puerto rico": "USD", "cuba": "CUP", "haiti": "HTG",
    # Middle East and Africa
    "united arab emirates": "AED", "uae": "AED", "saudi arabia": "SAR", "qatar": "QAR", "kuwait": "KWD",
    "bahrain": "BHD", "oman": "OMR", "jordan": "JOD", "lebanon": "LBP", "israel": "ILS", "iraq": "IQD",
    "iran": "IRR", "egypt": "EGP", "morocco": "MAD", "algeria": "DZD", "tunisia": "TND", "libya": "LYD",
    "nigeria": "NGN", "ghana": "GHS", "ivory coast": "XOF", "cote d'ivoire": "XOF", "côte d'ivoire": "XOF",
    "senegal": "XOF", "mali": "XOF", "burkina faso": "XOF", "benin": "XOF", "togo": "XOF", "niger": "XOF",
    "cameroon": "XAF", "gabon": "XAF", "congo": "XAF", "chad": "XAF", "democratic republic of the congo": "CDF",
    "kenya": "KES", "uganda": "UGX", "tanzania": "TZS", "rwanda": "RWF", "ethiopia": "ETB", "south africa": "ZAR",
    "namibia": "NAD", "botswana": "BWP", "zambia": "ZMW", "zimbabwe": "ZWL", "mozambique": "MZN", "angola": "AOA",
    "madagascar": "MGA", "mauritius": "MUR", "sudan": "SDG",
    # Asia Pacific
    "china": "CNY", "hong kong": "HKD", "taiwan": "TWD", "japan": "JPY", "south korea": "KRW", "korea": "KRW",
    "india": "INR", "pakistan": "PKR", "bangladesh": "BDT", "sri lanka": "LKR", "nepal": "NPR",
    "indonesia": "IDR", "malaysia": "MYR", "singapore": "SGD", "thailand": "THB", "vietnam": "VND", "viet nam": "VND",
    "philippines": "PHP", "myanmar": "MMK", "cambodia": "KHR", "laos": "LAK", "mongolia": "MNT",
    "australia": "AUD", "new zealand": "NZD", "papua new guinea": "PGK", "fiji": "FJD",
}


def currency_of(country: str | None) -> str | None:
    return COUNTRY_CURRENCY.get((country or "").strip().lower())
`,n=`"""PostgreSQL storage for the planning workspace.

Same interface as MemoryStore / FileStore in workspace.py: the whole workspace is read into memory at start-up (reads
stay fast) and every change is written through to the database. A workspace action (a load, an edit, an approval, a
stage change) runs inside \`atomic()\`: its writes are committed together or not at all.

Schema (created on first connect; \`mcb_schema\` records its version):
    mcb_table   one row per input table: name, column order, when and how many rows
    mcb_row     the table's rows, one JSONB object per row ({"column": "value"}), in their original order
    mcb_doc     small JSON documents: cycle stages and history, reviews, frozen results, settings
    mcb_log     append-only logs (the audit log), one JSONB record per entry

Connection: MCB_DATABASE_URL, e.g. postgresql://user:password@host:5432/dbname (keep it in backend/.env, git-ignored).
"""

from __future__ import annotations

import json
import threading
from contextlib import contextmanager

import pandas as pd

SCHEMA_VERSION = 1
DDL = """
CREATE TABLE IF NOT EXISTS mcb_schema (version int NOT NULL);
CREATE TABLE IF NOT EXISTS mcb_table (
    name        text PRIMARY KEY,
    columns     jsonb NOT NULL,
    row_count   int NOT NULL,
    updated_at  timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS mcb_row (
    table_name  text NOT NULL REFERENCES mcb_table(name) ON DELETE CASCADE,
    ord         int NOT NULL,
    data        jsonb NOT NULL,
    PRIMARY KEY (table_name, ord)
);
CREATE TABLE IF NOT EXISTS mcb_doc (
    name        text PRIMARY KEY,
    body        jsonb NOT NULL,
    updated_at  timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS mcb_log (
    id          bigserial PRIMARY KEY,
    name        text NOT NULL,
    rec         jsonb NOT NULL,
    created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS mcb_log_name ON mcb_log (name, id);
"""


def pg_connect(url: str):
    """A PostgreSQL connection that also works through a hosted pooler (e.g. Supabase): no server-side prepared
    statements (a transaction pooler does not keep them) and TCP keep-alives so an idle connection is not dropped."""
    import psycopg

    return psycopg.connect(url, autocommit=True, prepare_threshold=None,
                           keepalives=1, keepalives_idle=30, keepalives_interval=10, keepalives_count=5)


class PostgresStore:
    def __init__(self, url: str):
        import psycopg  # only needed when a database is configured

        self._psycopg = psycopg
        self.url = url
        self.conn = pg_connect(url)
        self._lock = threading.RLock()
        self._depth = 0
        with self.conn.cursor() as cur:
            cur.execute("SELECT pg_advisory_lock(727001)")          # one start-up at a time creates the schema
            cur.execute(DDL)
            cur.execute("SELECT version FROM mcb_schema")
            if cur.fetchone() is None:
                cur.execute("INSERT INTO mcb_schema VALUES (%s)", (SCHEMA_VERSION,))
            cur.execute("SELECT pg_advisory_unlock(727001)")
        self._load()

    # ----- in-memory copy -----
    def _load(self) -> None:
        self.tables: dict[str, str] = {}
        self.docs: dict[str, object] = {}
        self.logs: dict[str, list[dict]] = {}
        with self.conn.cursor() as cur:
            cur.execute("SELECT name, columns FROM mcb_table")
            cols = dict(cur.fetchall())
            rows: dict[str, list[dict]] = {n: [] for n in cols}
            cur.execute("SELECT table_name, data FROM mcb_row ORDER BY table_name, ord")
            for n, d in cur:
                rows[n].append(d)
            for n, c in cols.items():
                self.tables[n] = pd.DataFrame(rows[n], columns=c).fillna("").to_csv(index=False)
            cur.execute("SELECT name, body FROM mcb_doc")
            self.docs = {n: b for n, b in cur.fetchall()}
            cur.execute("SELECT name, rec FROM mcb_log ORDER BY id")
            for n, r in cur:
                self.logs.setdefault(n, []).append(r)

    # ----- transactions -----
    @contextmanager
    def atomic(self):
        """Writes inside commit together; on an error they are rolled back and the memory copy is reloaded."""
        with self._lock:
            outer = self._depth == 0
            if outer:
                self.conn.execute("BEGIN")
            self._depth += 1
            try:
                yield
            except BaseException:
                self._depth -= 1
                if outer:
                    self.conn.execute("ROLLBACK")
                    self._load()
                raise
            self._depth -= 1
            if outer:
                self.conn.execute("COMMIT")

    # ----- the store interface (as MemoryStore) -----
    def clear(self) -> None:
        with self.atomic():
            self.conn.execute("TRUNCATE mcb_row, mcb_table, mcb_doc, mcb_log")
        self._load()

    def read_tables(self) -> dict[str, pd.DataFrame]:
        from app.workspace import _parse
        return {n: _parse(t) for n, t in self.tables.items()}

    def write_table(self, name: str, df: pd.DataFrame) -> None:
        df = df.astype(str)
        recs = df.to_dict(orient="records")
        with self.atomic(), self.conn.cursor() as cur:
            cur.execute("""INSERT INTO mcb_table (name, columns, row_count) VALUES (%s, %s, %s)
                           ON CONFLICT (name) DO UPDATE SET columns = EXCLUDED.columns, row_count = EXCLUDED.row_count,
                           updated_at = now()""", (name, json.dumps(list(df.columns)), len(recs)))
            cur.execute("DELETE FROM mcb_row WHERE table_name = %s", (name,))
            with cur.copy("COPY mcb_row (table_name, ord, data) FROM STDIN") as cp:
                for i, r in enumerate(recs):
                    cp.write_row((name, i, json.dumps(r)))
        self.tables[name] = df.to_csv(index=False)

    def read_doc(self, name: str, default):
        return json.loads(json.dumps(self.docs.get(name, default)))

    def write_doc(self, name: str, obj) -> None:
        body = json.dumps(obj)
        with self.atomic():
            self.conn.execute("""INSERT INTO mcb_doc (name, body) VALUES (%s, %s)
                                 ON CONFLICT (name) DO UPDATE SET body = EXCLUDED.body, updated_at = now()""", (name, body))
        self.docs[name] = json.loads(body)

    def append(self, name: str, rec: dict) -> None:
        with self.atomic():
            self.conn.execute("INSERT INTO mcb_log (name, rec) VALUES (%s, %s)", (name, json.dumps(rec)))
        self.logs.setdefault(name, []).append(json.loads(json.dumps(rec)))

    def read_log(self, name: str) -> list[dict]:
        return list(self.logs.get(name, []))
`,r=`"""Excel in and out: workbooks for downloads, and .xlsx files read as the same CSV text the loaders already check.

Downloads keep values exact: text that is a plain number is written as a number, everything else as text (codes such as
"0012" stay text, so nothing is lost on the way back in). Headers are bold, frozen and filterable.
"""

from __future__ import annotations

import csv
import io
import re
from datetime import date, datetime

import pandas as pd

from app import service

_NUM = re.compile(r"-?(\\d+\\.?\\d*|\\.\\d+)([eE][-+]?\\d+)?")
SHEET_MAX = 31


def _cell(v):
    if v is None or (isinstance(v, float) and pd.isna(v)):
        return None
    if isinstance(v, (bool,)):
        return v
    if isinstance(v, (int, float)):
        return v
    s = str(v)
    if _NUM.fullmatch(s) and not (len(s) > 1 and s[0] == "0" and s[1] != "."):   # keep leading-zero codes as text
        try:
            f = float(s)
            return int(f) if f.is_integer() and "." not in s and "e" not in s.lower() and abs(f) < 1e15 else f
        except ValueError:
            return s
    return s


def sheet_name(name: str, used: set[str]) -> str:
    base = re.sub(r"[\\[\\]:*?/\\\\]", "_", name)[:SHEET_MAX] or "Sheet"
    n, out = 1, base
    while out.lower() in used:
        n += 1
        out = f"{base[:SHEET_MAX - len(str(n)) - 1]}~{n}"
    used.add(out.lower())
    return out


def to_xlsx(sheets: dict[str, pd.DataFrame], notes: list[tuple[str, str]] | None = None) -> bytes:
    """One sheet per DataFrame, in order; \`notes\` (label, value) become an 'About' sheet at the front."""
    from openpyxl import Workbook
    from openpyxl.styles import Font, PatternFill
    from openpyxl.utils import get_column_letter

    wb = Workbook(write_only=False)
    wb.remove(wb.active)
    bold, fill = Font(bold=True), PatternFill("solid", fgColor="EEF1F5")
    if notes:
        ws = wb.create_sheet("About")
        for label, value in notes:
            ws.append([label, value])
            ws.cell(ws.max_row, 1).font = bold
        ws.column_dimensions["A"].width = 22
        ws.column_dimensions["B"].width = 90
    used: set[str] = {"about"} if notes else set()
    for name, df in sheets.items():
        ws = wb.create_sheet(sheet_name(name, used))
        cols = [str(c) for c in df.columns]
        ws.append(cols)
        for c in ws[1]:
            c.font, c.fill = bold, fill
        for row in df.itertuples(index=False, name=None):
            ws.append([_cell(v) for v in row])
        ws.freeze_panes = "A2"
        if len(cols):
            ws.auto_filter.ref = f"A1:{get_column_letter(len(cols))}{max(ws.max_row, 1)}"
        for i, c in enumerate(cols, 1):
            sample = [len(str(v)) for v in df.iloc[:200, i - 1]] if len(df) else []
            ws.column_dimensions[get_column_letter(i)].width = min(max([len(c), *sample]) + 2, 50)
    buf = io.BytesIO()
    wb.save(buf)
    return buf.getvalue()


def _text(v) -> str:
    if v is None:
        return ""
    if isinstance(v, bool):
        return "TRUE" if v else "FALSE"
    if isinstance(v, datetime):
        return v.date().isoformat() if v.time() == datetime.min.time() else v.isoformat(sep=" ")
    if isinstance(v, date):
        return v.isoformat()
    if isinstance(v, float):
        return str(int(v)) if v.is_integer() and abs(v) < 1e15 else repr(v)
    return str(v).strip()


def _sheet_csv(ws) -> bytes:
    rows = [[_text(v) for v in r] for r in ws.iter_rows(values_only=True)]
    while rows and not any(rows[-1]):
        rows.pop()
    if not rows:
        raise service.DataError(f"The sheet '{ws.title}' is empty.")
    width = max(i + 1 for i, h in enumerate(rows[0]) if h) if any(rows[0]) else 0
    buf = io.StringIO()
    w = csv.writer(buf, lineterminator="\\n")
    for r in rows:
        if any(r):
            w.writerow((r + [""] * width)[:width])
    return buf.getvalue().encode()


def _open(raw: bytes):
    from openpyxl import load_workbook
    try:
        return load_workbook(io.BytesIO(raw), read_only=True, data_only=True)
    except Exception as e:  # noqa: BLE001
        raise service.DataError(f"This doesn't look like an Excel workbook (.xlsx) that can be read ({type(e).__name__}).") from e


def is_xlsx(filename: str) -> bool:
    return filename.lower().endswith((".xlsx", ".xlsm"))


def table_csv(raw: bytes, table: str, label: str = "") -> bytes:
    """The sheet for one table: named after the table (or its label), else the only sheet, else the first one."""
    wb = _open(raw)
    names = [s for s in wb.sheetnames if s.lower() != "about"]
    pick = next((s for s in names if s.lower() in {table.lower(), label.lower()[:SHEET_MAX]}), None) or (names[0] if names else None)
    if pick is None:
        raise service.DataError("The workbook has no sheets.")
    return _sheet_csv(wb[pick])


def workbook_tables(raw: bytes, known: set[str]) -> dict[str, bytes]:
    """Every sheet named after a known table, as CSV text (a 'Download everything' workbook loads back in)."""
    wb = _open(raw)
    out = {s: _sheet_csv(wb[s]) for s in wb.sheetnames if s in known}
    if not out:
        raise service.DataError("No sheet in this workbook is named after a table. Start from 'Download everything'.")
    return out
`,i=`"""Edit in Excel: the Buyer input grid is saved as a workbook on this computer and opened in Excel; each time the buyer
saves it there, the changed override prices are picked up (the screen polls \`changes\`) and go into the on-screen draft.

Only for the app running on the buyer's own computer (start.bat): a hosted app cannot open or watch a local file, and
uses download and upload instead.

What counts as a change: an override cell whose value differs from the last time the file was read. A cell that held a
price and is cleared means "back to the calculated price"; 'remove' works as in an upload.
"""

from __future__ import annotations

import os
import subprocess
import sys
import threading
from pathlib import Path


class ExcelLink:
    def __init__(self, folder: Path, open_files: bool = True):
        self.folder = folder
        self.open_files = open_files and not os.environ.get("MCB_NO_OPEN")
        self._links: dict[str, dict] = {}       # cycle -> {"path", "mtime", "snap"}
        self._lock = threading.Lock()

    def start(self, cockpit, cycle: str, data: bytes) -> dict:
        """Writes the workbook (another name if the previous one is still open in Excel), remembers its override cells
        and opens it."""
        self.folder.mkdir(parents=True, exist_ok=True)
        safe = "".join(ch if ch.isalnum() or ch in "-_ " else "-" for ch in cycle)
        path = None
        for n in range(1, 50):
            p = self.folder / (f"Buyer input {safe}.xlsx" if n == 1 else f"Buyer input {safe} ({n}).xlsx")
            try:
                p.write_bytes(data)
                path = p
                break
            except PermissionError:          # open in Excel (Windows locks it): use the next name
                continue
        if path is None:
            raise OSError("Could not write the workbook: close it in Excel and try again.")
        snap = _snap(cockpit.parse_upload(cycle, path.name, data))
        with self._lock:
            self._links[cycle] = {"path": path, "mtime": path.stat().st_mtime, "snap": snap}
        opened = self._open(path) if self.open_files else False
        return {"path": str(path), "file": path.name, "opened": opened}

    def stop(self, cycle: str) -> None:
        with self._lock:
            self._links.pop(cycle, None)

    def active(self, cycle: str) -> dict | None:
        link = self._links.get(cycle)
        return {"path": str(link["path"]), "file": link["path"].name} if link else None

    def changes(self, cockpit, cycle: str) -> dict:
        """The override cells changed since the file was last read, checked like an upload (cockpit.preview), or
        changed=False when the file was not saved again. busy=True while Excel is writing it."""
        with self._lock:
            link = self._links.get(cycle)
            if not link:
                return {"active": False}
            path: Path = link["path"]
            try:
                mtime = path.stat().st_mtime
            except FileNotFoundError:
                self._links.pop(cycle, None)
                return {"active": False, "gone": True}
            if mtime == link["mtime"]:
                return {"active": True, "changed": False}
            try:
                data = path.read_bytes()
                rows = cockpit.parse_upload(cycle, path.name, data)
            except PermissionError:
                return {"active": True, "changed": False, "busy": True}
            except Exception as e:  # noqa: BLE001  (half-written file or headers changed: try again on the next save)
                link["mtime"] = mtime
                return {"active": True, "changed": False, "problem": str(e)}
            new = _snap(rows)
            old = link["snap"]
            diff = [{"key": k, "quarter": q, "price": v, "_row": r} for (k, q), (v, r) in new.items()
                    if (k, q) not in old or old[(k, q)][0] != v]
            diff += [{"key": k, "quarter": q, "price": "", "_row": r} for (k, q), (_v, r) in old.items() if (k, q) not in new]
            link["mtime"], link["snap"] = mtime, new
        if not diff:
            return {"active": True, "changed": False}
        return {"active": True, "changed": True, "read": len(diff), "file": path.name,
                **cockpit.preview(cycle, diff, max_errors=50_000, with_rows=True)}

    @staticmethod
    def _open(path: Path) -> bool:
        try:
            if sys.platform == "win32":
                os.startfile(str(path))  # type: ignore[attr-defined]  # noqa: S606
            elif sys.platform == "darwin":
                subprocess.Popen(["open", str(path)])  # noqa: S603, S607
            else:
                subprocess.Popen(["xdg-open", str(path)], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)  # noqa: S603, S607
            return True
        except Exception:  # noqa: BLE001  (no program for .xlsx: the screen shows where the file is)
            return False


def _snap(rows: list[dict]) -> dict[tuple[str, str], tuple[str, int]]:
    """(key, quarter) -> (value as text, row in the file). The last row wins when a key appears twice."""
    out = {}
    for r in rows:
        v = r["price"]
        t = "" if v == "" else (repr(float(v)) if isinstance(v, (int, float)) else str(v).strip())
        out[(r["key"], r["quarter"])] = (t, r.get("_row", 0))
    return out
`,a=`"""The calculation's inputs built from the Data screen's tables (app/master.py), so every screen runs on loaded data.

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
    m = re.match(r"([A-Za-z]{3})-(\\d{2})$", cycle or "")
    return (2000 + int(m.group(2)), MONTHS.index(m.group(1).lower()) + 1) if m and m.group(1).lower() in MONTHS else None


def _qi(q: str) -> int:
    m = re.match(r"FY(\\d{2})-Q([1-4])$", q or "")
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
`,o=`"""Master and transaction data at 5 Key level, kept in a database (read a page at a time, never whole).

Tables:

    site        Site master             site_code, name, country, bu
    gli         GLI / FG master         gli_code, description, network, pt, pc, market, category, ...
    five_key    5 Key master            key (GLI-Site-UOM-Incoterm-OC) and its attributes
    actuals     Actuals                 cycle, key, quarter, volume, OC / EUR price and spend (non-zero rows only)
    cpe         CPE                     cycle, key, quarter, cpe_price_oc (non-zero rows only)
    volume      Forecast volume         cycle, key, quarter, volume (non-zero rows only)
    snapshot    Previous cycle snapshot cycle, key, quarter, price_oc, volume: the final forecast of an earlier cycle,
                                        loaded as a file; it is the "previous cycle" for the next cycle (file format in
                                        _read_snapshot)
    fx_currency Exchange rates          cycle, currency, rate_type (AVG EUR, END EUR, AVG USD, END USD), quarter, rate
    fx_key      Exchange rates at 5 Key cycle, key -> one rate set per rate type (calculated, never loaded)
    fx_rates                            rate_set, rate_type, cycle, quarter, rate

Loading (\`load_file\`):
- each workbook is recognised from its sheets and headers;
- **full** load: master tables are replaced; transaction tables replace the chosen cycle only;
- **incremental** load: the rows in the file are added or updated (by site code, GLI code or 5 Key; transaction data by
  5 Key within the chosen cycle) and everything else is kept;
- transaction data is loaded for one cycle, chosen on the screen (a CPE file names its cycle and must match; an
  exchange-rate file may hold several cycles, and only the chosen one is read);
- a 5 Key file also adds the sites and GLIs it uses to the Site and GLI masters when they are not there yet (existing
  master rows are never overwritten by it).

Exchange rates at 5 Key level are calculated from the currency rates (\`calc_fx_key\`), per cycle, after every load
of exchange rates, sites or 5 Keys. A key's local currency (LC) is its site's currency, else the currency of the
site's country (app/currencies.py), else its order currency (OC):

    End Rate to LC  = 1 if OC = LC, else END EUR[LC] / END EUR[OC]
    LC to EUR       = 1 / AVG EUR[LC]
    OC to EUR       = End Rate to LC x LC to EUR
    OC to EUR (w/o triangulation) = 1 / AVG EUR[OC]
    (rates are units of currency per 1 EUR; a division by zero gives 0)

They repeat a few hundred patterns across 100k+ keys (one per OC / LC pair), so each pattern is stored once
(fx_rates) and every key points at its patterns (fx_key). The large exchange-rates-at-5-Key-level file is no longer
needed and is skipped if loaded.

Not loaded on purpose: a 'Mapping' sheet (links masked codes back to original codes and names) and the 'Sheet 1' of
the 5 Key workbook that uses the original codes; total rows ('All'). Buyer e-mail addresses become 'Buyer 1', ....

Storage: SQLite at backend/.workspace/master.sqlite (nothing to install), or PostgreSQL when MCB_DATABASE_URL is set.
"""

from __future__ import annotations

import hashlib
import io
import re
import sqlite3
import threading
import time
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path

SCHEMA_VERSION = 2
SCHEMA = {
    "site": ("Site master", "master", ["site_code", "name", "country", "bu", "currency"]),
    "gli": ("GLI / FG master", "master",
            ["gli_code", "description", "network", "pt", "pc", "market", "category", "interspec_code",
             "interspec_description"]),
    "five_key": ("5 Key master", "master",
                 ["key", "gli_code", "site_code", "uom", "incoterm_code", "oc", "description", "network", "pt", "pc",
                  "incoterm", "buyer", "net_productivity_l1", "net_productivity_l2", "bu", "country", "site", "supplier",
                  "gli_classification"]),
    "actuals": ("Actuals", "transaction",
                ["cycle", "key", "quarter", "volume", "oc_price", "oc_spend", "eur_price", "eur_spend"]),
    "cpe": ("CPE", "transaction", ["cycle", "key", "quarter", "cpe_price_oc"]),
    "volume": ("Forecast volume", "transaction", ["cycle", "key", "quarter", "volume"]),
    "snapshot": ("Previous cycle snapshot", "transaction", ["cycle", "key", "quarter", "price_oc", "volume"]),
    "fx_currency": ("Exchange rates", "transaction", ["cycle", "currency", "rate_type", "quarter", "rate"]),
    "fx_key": ("Exchange rates at 5 Key (calculated)", "transaction",
               ["cycle", "key", "oc_to_eur", "oc_to_eur_no_triangulation", "lc_to_eur", "end_rate_to_lc"]),
    "fx_rates": ("Exchange rate sets", "hidden", ["rate_set", "rate_type", "cycle", "quarter", "rate"]),
}
NK = {"site": "site_code", "gli": "gli_code", "five_key": "key", "actuals": "key", "cpe": "key", "volume": "key", "snapshot": "key", "fx_key": "key",
      "fx_currency": "currency"}
RATE_TYPES = {"avg eur": "AVG EUR", "end eur": "END EUR", "avg usd": "AVG USD", "end usd": "END USD"}
NUMERIC = {"volume", "price_oc", "oc_price", "oc_spend", "eur_price", "eur_spend", "cpe_price_oc", "rate"}
FX_TYPES = {"OC to EUR": "oc_to_eur", "OC to EUR(w/o Triangulation)": "oc_to_eur_no_triangulation",
            "LC to EUR": "lc_to_eur", "End Rate to LC": "end_rate_to_lc"}
SKIPPED_SHEETS = {"mapping", "sheet 1"}
MODES = ("auto", "full", "incremental")
FULL_SHARE = 0.95   # a file holding at least this share of the stored codes is a full extract


class LoadError(Exception):
    pass


ImportError_ = LoadError   # older name


# ---------- helpers ----------
def now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def _txt(v) -> str:
    if v is None:
        return ""
    if isinstance(v, float):
        return str(int(v)) if v.is_integer() else repr(v)
    s = str(v).strip()
    return "" if s == "None" else s


def _num(v) -> float:
    if v is None or v == "":
        return 0.0
    try:
        return float(v)
    except (TypeError, ValueError):
        return 0.0


def _is_total(v) -> bool:
    """Exports carry a top-level total row ('All'); it is not a real key."""
    return _txt(v).lower() in {"all", "total"}


def _norm(h) -> str:
    return re.sub(r"[^a-z0-9]+", " ", _txt(h).lower()).strip()


def quarter(label) -> str:
    """'Q1 FY25' -> 'FY25-Q1' (the app's quarter format)."""
    m = re.fullmatch(r"Q([1-4])\\s*FY(\\d{2})", _txt(label).replace("\\xa0", " "))
    return f"FY{m.group(2)}-Q{m.group(1)}" if m else _txt(label)


def cycle_name(label) -> str:
    """'Oct 26 Cycle' or 'oct-26' -> 'Oct-26'."""
    m = re.match(r"\\s*([A-Za-z]{3})[\\s\\-_]*(\\d{2})", _txt(label))
    return f"{m.group(1).title()}-{m.group(2)}" if m else _txt(label)


def _qkey(q: str):
    m = re.match(r"FY(\\d{2})-Q(\\d)", q or "")
    return (int(m.group(1)), int(m.group(2))) if m else (0, 0)


def _ckey(c: str):
    mon = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"]
    m = re.match(r"([A-Za-z]{3})-(\\d{2})", c or "")
    return (int(m.group(2)), mon.index(m.group(1).lower())) if m and m.group(1).lower() in mon else (0, 0)


# ---------- database ----------
class _Sql:
    def __init__(self, cur, kind: str):
        self.cur, self.kind = cur, kind

    def ex(self, sql: str, args=()):
        self.cur.execute(sql.replace("?", "%s") if self.kind == "postgres" else sql, args)
        return self.cur

    def insert(self, table: str, cols: list[str], rows: list[tuple]) -> None:
        if not rows:
            return
        if self.kind == "sqlite":
            self.cur.executemany(f"INSERT INTO {table} ({', '.join(cols)}) VALUES ({', '.join('?' * len(cols))})", rows)
        else:
            with self.cur.copy(f"COPY {table} ({', '.join(cols)}) FROM STDIN") as cp:
                for r in rows:
                    cp.write_row(r)


class MasterDB:
    def __init__(self, path: Path | None = None, url: str | None = None):
        self.decision = ""                     # how the last write was done, for the load log
        self.lock = threading.RLock()          # writes: one at a time, on self.conn
        self.read_lock = threading.Lock()      # reads use their own connection, so a long load never blocks the screen
        self._local = threading.local()
        self.path, self.url = path, url
        if url:
            from app.db import pg_connect
            self.conn = pg_connect(url)
            self.kind = "postgres"
        else:
            path = Path(path)
            path.parent.mkdir(parents=True, exist_ok=True)
            self.conn = sqlite3.connect(str(path), check_same_thread=False, timeout=60)
            self.conn.execute("PRAGMA journal_mode=WAL")
            self.kind = "sqlite"
        self._reader = None
        self._ddl()

    def _read_conn(self):
        """SQLite: one connection per thread (WAL lets them read while a load writes). PostgreSQL: one shared reader."""
        if self.kind == "sqlite":
            c = getattr(self._local, "conn", None)
            if c is None:
                c = self._local.conn = sqlite3.connect(str(self.path), check_same_thread=False, timeout=60)
            return c
        if self._reader is None:
            from app.db import pg_connect
            self._reader = pg_connect(self.url)
        return self._reader

    @contextmanager
    def tx(self):
        with self.lock:
            if self.kind == "sqlite":
                with self.conn:
                    yield _Sql(self.conn.cursor(), "sqlite")
            else:
                with self.conn.transaction(), self.conn.cursor() as cur:
                    yield _Sql(cur, "postgres")

    def _q(self, sql: str, args=()) -> list[tuple]:
        if self.kind == "sqlite":
            cur = self._read_conn().cursor()
            try:
                return _Sql(cur, "sqlite").ex(sql, args).fetchall()
            finally:
                cur.close()
        with self.read_lock, self._read_conn().cursor() as cur:
            return _Sql(cur, "postgres").ex(sql, args).fetchall()

    def _ddl(self) -> None:
        with self.tx() as s:
            s.ex("CREATE TABLE IF NOT EXISTS md_meta (version integer)")
            v = s.ex("SELECT version FROM md_meta").fetchone()
            # the first layout had no version row: tables without one are old too
            had_tables = s.ex("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'md_tables'" if self.kind == "sqlite"
                              else "SELECT 1 FROM information_schema.tables WHERE table_name = 'md_tables'").fetchone()
            if (v is not None and v[0] != SCHEMA_VERSION) or (v is None and had_tables):   # older layout: start again (files are reloaded)
                for name in [*SCHEMA, "tables"]:
                    s.ex(f"DROP TABLE IF EXISTS md_{name}")
                s.ex("DELETE FROM md_meta")
                v = None
            if v is None:
                s.ex("INSERT INTO md_meta VALUES (?)", (SCHEMA_VERSION,))
            s.ex("CREATE TABLE IF NOT EXISTS md_tables (name text PRIMARY KEY, rows integer, source text, loaded_at text, mode text)")
            for name, (_, _, cols) in SCHEMA.items():
                coldefs = ", ".join(f"{c} {'double precision' if c in NUMERIC else 'text'}" for c in cols)
                s.ex(f"CREATE TABLE IF NOT EXISTS md_{name} ({coldefs})")
                have = ({r[1] for r in s.ex(f"PRAGMA table_info(md_{name})").fetchall()} if self.kind == "sqlite" else
                        {r[0] for r in s.ex("SELECT column_name FROM information_schema.columns WHERE table_name = ?",
                                            (f"md_{name}",)).fetchall()})
                for c in cols:   # columns added since the table was made (e.g. the site's currency)
                    if c not in have:
                        s.ex(f"ALTER TABLE md_{name} ADD COLUMN {c} {'double precision' if c in NUMERIC else 'text'}")
            for t, c in [("five_key", "key"), ("five_key", "site_code"), ("five_key", "gli_code"), ("site", "site_code"),
                         ("gli", "gli_code"), ("actuals", "cycle, key"), ("cpe", "cycle, key"), ("fx_key", "cycle, key"),
                         ("actuals", "key"), ("cpe", "key"), ("fx_key", "key"),
                         ("volume", "cycle, key"), ("volume", "key"), ("snapshot", "cycle, key"), ("fx_currency", "cycle, currency"),
                         ("fx_rates", "rate_set")]:
                s.ex(f"CREATE INDEX IF NOT EXISTS md_{t}_{c.replace(', ', '_')} ON md_{t} ({c})")

    # ----- writing -----
    def write(self, name: str, rows: list[tuple], source: str, mode: str, cycle: str | None = None) -> int:
        """Full: replace the table (transaction tables: the cycle). Incremental: replace only the rows for the
        site codes / GLI codes / 5 Keys in the file (transaction tables: within the cycle), keep the rest."""
        if mode not in MODES:
            raise LoadError(f"Unknown load type '{mode}'.")
        cols = SCHEMA[name][2]
        scoped = "cycle" in cols
        if scoped and not cycle:
            raise LoadError(f"{SCHEMA[name][0]} belongs to a cycle, and there is no open cycle. Open one on the Cycles screen first.")
        where, args = (" WHERE cycle = ?", (cycle,)) if scoped else ("", ())
        with self.tx() as s:
            if mode == "auto":
                mode, self.decision = self._decide(s, name, rows, where, args)
            if mode == "full":
                s.ex(f"DELETE FROM md_{name}{where}", args)
            else:
                k = cols.index(NK[name])
                s.ex("CREATE TEMP TABLE IF NOT EXISTS md_inc (k text)")
                s.ex("DELETE FROM md_inc")
                s.insert("md_inc", ["k"], [(x,) for x in {r[k] for r in rows}])
                s.ex(f"DELETE FROM md_{name} WHERE {NK[name]} IN (SELECT k FROM md_inc)"
                     + (" AND cycle = ?" if scoped else ""), args)
            s.insert(f"md_{name}", cols, rows)
            self._count(s, name, source, mode)
        return len(rows)

    def _decide(self, s: _Sql, name: str, rows: list[tuple], where: str, args) -> tuple[str, str]:
        """Full or incremental, worked out from the file: a file that holds (nearly) every stored code is a full
        extract, so codes missing from it are removed; a smaller file only adds and updates."""
        k = SCHEMA[name][2].index(NK[name])
        stored = {r[0] for r in s.ex(f"SELECT DISTINCT {NK[name]} FROM md_{name}{where}", args).fetchall()}
        if not stored:
            return "full", "first load"
        in_file = {r[k] for r in rows}
        both = len(stored & in_file)
        if both >= FULL_SHARE * len(stored):
            gone = len(stored) - both
            return "full", (f"full load: the file holds {both:,} of the {len(stored):,} stored codes"
                            + (f"; {gone:,} not in the file were removed" if gone else ""))
        return "incremental", (f"update: the file holds {len(in_file):,} codes ({len(in_file - stored):,} new); "
                               f"the other {len(stored) - both:,} stored codes were kept")

    def add_missing(self, name: str, rows: list[tuple], source: str) -> int:
        """Adds rows whose code is not in the table yet; never changes an existing row."""
        k = SCHEMA[name][2].index(NK[name])
        with self.tx() as s:
            have = {r[0] for r in s.ex(f"SELECT {NK[name]} FROM md_{name}").fetchall()}
            new, seen = [], set()
            for r in rows:
                if r[k] and r[k] not in have and r[k] not in seen:
                    seen.add(r[k])
                    new.append(r)
            s.insert(f"md_{name}", SCHEMA[name][2], new)
            if new:
                self._count(s, name, source, "added from 5 Key")
        return len(new)

    def add_rate_sets(self, rows: list[tuple]) -> None:
        with self.tx() as s:
            have = {r[0] for r in s.ex("SELECT DISTINCT rate_set FROM md_fx_rates").fetchall()}
            s.insert("md_fx_rates", SCHEMA["fx_rates"][2], [r for r in rows if r[0] not in have])

    def _count(self, s: _Sql, name: str, source: str, mode: str) -> None:
        total = s.ex(f"SELECT COUNT(*) FROM md_{name}").fetchone()[0]
        s.ex("DELETE FROM md_tables WHERE name = ?", (name,))
        s.ex("INSERT INTO md_tables VALUES (?, ?, ?, ?, ?)", (name, total, source, now(), mode))

    # ----- reading -----
    def cycles(self) -> list[str]:
        out: set[str] = set()
        for t in ("actuals", "cpe", "volume", "fx_currency", "fx_key"):
            out |= {r[0] for r in self._q(f"SELECT DISTINCT cycle FROM md_{t}")}
        return sorted(out, key=_ckey)

    def tables(self) -> list[dict]:
        info = {r[0]: r for r in self._q("SELECT name, rows, source, loaded_at, mode FROM md_tables")}
        out = []
        for name, (label, section, cols) in SCHEMA.items():
            if section == "hidden":
                continue
            r = info.get(name)
            by_cycle = ({c: int(n) for c, n in self._q(f"SELECT cycle, COUNT(*) FROM md_{name} GROUP BY cycle")}
                        if "cycle" in cols else None)
            out.append({"name": name, "label": label, "section": section, "rows": int(r[1]) if r else 0,
                        "source": r[2] if r else None, "loaded_at": r[3] if r else None, "mode": r[4] if r else None,
                        "by_cycle": by_cycle})
        return out

    def _where(self, name: str, q: str, cycle: str | None) -> tuple[str, list]:
        parts, args = [], []
        if cycle and "cycle" in SCHEMA[name][2]:
            parts.append("cycle = ?")
            args.append(cycle)
        cols = ["key"] if name == "fx_key" else [c for c in SCHEMA[name][2] if c not in NUMERIC and c != "cycle"]
        like = "ILIKE" if self.kind == "postgres" else "LIKE"
        for t in [t for t in (q or "").split() if t][:5]:
            parts.append("(" + " OR ".join(f"{c} {like} ?" for c in cols) + ")")
            args += [f"%{t}%"] * len(cols)
        return (" WHERE " + " AND ".join(parts) if parts else ""), args

    def page(self, name: str, q: str = "", offset: int = 0, limit: int = 100, cycle: str | None = None) -> dict:
        if name not in SCHEMA or SCHEMA[name][1] == "hidden":
            raise KeyError(name)
        limit = max(1, min(int(limit), 500))
        where, args = self._where(name, q, cycle)
        total = self._q(f"SELECT COUNT(*) FROM md_{name}{where}", args)[0][0]
        rows = self._q(f"SELECT * FROM md_{name}{where} LIMIT {limit} OFFSET {max(0, int(offset))}", args)
        recs = [dict(zip(SCHEMA[name][2], r)) for r in rows]
        if name == "fx_key":
            recs = self._fx_view(recs)
        return {"name": name, "total": int(total), "offset": offset, "rows": recs}

    def _fx_view(self, recs: list[dict]) -> list[dict]:
        types = list(FX_TYPES.values())
        ids = {r[t] for r in recs for t in types if r[t]}
        sets: dict[str, dict[str, float]] = {}
        if ids:
            marks = ", ".join("?" * len(ids))
            for sid, _, _, qtr, v in self._q(f"SELECT * FROM md_fx_rates WHERE rate_set IN ({marks})", list(ids)):
                sets.setdefault(sid, {})[qtr] = v
        return [{"cycle": r["cycle"], "key": r["key"], "rate_type": t,
                 **dict(sorted(sets.get(r[t], {}).items(), key=lambda kv: _qkey(kv[0])))} for r in recs for t in types]

    def iter_rows(self, name: str, cycle: str | None = None, batch: int = 20000):
        where, args = self._where(name, "", cycle)
        off = 0
        while True:
            rows = self._q(f"SELECT * FROM md_{name}{where} LIMIT {batch} OFFSET {off}", args)
            if not rows:
                return
            recs = [dict(zip(SCHEMA[name][2], r)) for r in rows]
            yield from (self._fx_view(recs) if name == "fx_key" else recs)
            off += batch

    def columns(self, name: str, cycle: str | None = None) -> list[str]:
        if name != "fx_key":
            return SCHEMA[name][2]
        where, args = (" WHERE cycle = ?", [cycle]) if cycle else ("", [])
        qs = sorted({r[0] for r in self._q(f"SELECT DISTINCT quarter FROM md_fx_rates{where}", args)}, key=_qkey)
        return ["cycle", "key", "rate_type", *qs]

    # ----- checks before a cycle -----
    def checks(self) -> list[dict]:
        """Cross-table checks a data maintainer runs before a cycle opens. Each: what, how many fail, a few examples."""
        loaded = {t["name"]: t["rows"] for t in self.tables()}
        out = []

        def check(title: str, needs: list[str], sql_from: str, col: str, why: str) -> None:
            if not all(loaded.get(n) for n in needs):
                out.append({"title": title, "status": "waiting", "count": None, "examples": [], "why": why,
                            "needs": [SCHEMA[n][0] for n in needs if not loaded.get(n)]})
                return
            n = self._q(f"SELECT COUNT(*) FROM (SELECT DISTINCT {col} {sql_from}) t")[0][0]
            ex = [r[0] for r in self._q(f"SELECT DISTINCT {col} {sql_from} LIMIT 5")]
            out.append({"title": title, "status": "ok" if n == 0 else "issue", "count": int(n), "examples": ex, "why": why,
                        "needs": []})

        check("Every 5 Key's site is in the Site master", ["five_key", "site"],
              "FROM md_five_key k WHERE NOT EXISTS (SELECT 1 FROM md_site s WHERE s.site_code = k.site_code)", "k.site_code",
              "Sites missing from the Site master get no country or BU in reports.")
        check("Every 5 Key's GLI is in the GLI / FG master", ["five_key", "gli"],
              "FROM md_five_key k WHERE NOT EXISTS (SELECT 1 FROM md_gli g WHERE g.gli_code = k.gli_code)", "k.gli_code",
              "GLIs missing from the GLI / FG master get no network, PT or PC.")
        check("Every key with actuals is in the 5 Key master", ["actuals", "five_key"],
              "FROM md_actuals a WHERE NOT EXISTS (SELECT 1 FROM md_five_key k WHERE k.key = a.key)", "a.key",
              "Actuals on unknown keys are left out of every report.")
        check("Every key with a CPE price is in the 5 Key master", ["cpe", "five_key"],
              "FROM md_cpe c WHERE NOT EXISTS (SELECT 1 FROM md_five_key k WHERE k.key = c.key)", "c.key",
              "CPE prices on unknown keys are never used.")
        check("Every key with actuals or a CPE price has exchange rates for that cycle", ["fx_key", "five_key"],
              "FROM (SELECT cycle, key FROM md_actuals UNION SELECT cycle, key FROM md_cpe) u "
              "WHERE NOT EXISTS (SELECT 1 FROM md_fx_key f WHERE f.cycle = u.cycle AND f.key = u.key)",
              "u.cycle || ': ' || u.key", "Without rates for the cycle the key cannot be shown in EUR.")
        check("Every 5 Key has a buyer", ["five_key"],
              "FROM md_five_key k WHERE k.buyer IS NULL OR k.buyer = ''", "k.key",
              "Lines without a buyer do not appear in anyone's cockpit.")
        check("Every 5 Key has a GLI classification (Top / Tail)", ["five_key"],
              "FROM md_five_key k WHERE k.gli_classification IS NULL OR k.gli_classification = ''", "k.key",
              "Price precedence differs for Top and Tail lines.")
        return out

    def summary(self) -> dict:
        one = lambda sql: self._q(sql)[0][0]  # noqa: E731
        if not one("SELECT COUNT(*) FROM md_five_key"):
            return {}
        return {
            "keys": int(one("SELECT COUNT(*) FROM md_five_key")),
            "keys_with_actuals": int(one("SELECT COUNT(DISTINCT key) FROM md_actuals")),
            "keys_with_cpe": int(one("SELECT COUNT(DISTINCT key) FROM md_cpe")),
            "buyers": int(one("SELECT COUNT(DISTINCT buyer) FROM md_five_key")),
            "currencies": int(one("SELECT COUNT(DISTINCT oc) FROM md_five_key")),
            "sites": int(one("SELECT COUNT(DISTINCT site_code) FROM md_five_key")),
        }


# ---------- loading files ----------
class Job:
    """One load at a time, in the background; the screen polls \`status()\`."""

    def __init__(self):
        self.state: dict = {"running": False, "log": [], "error": None, "finished": None}
        self.lock = threading.Lock()

    def status(self) -> dict:
        with self.lock:
            return {**self.state, "log": list(self.state["log"][-40:])}

    def say(self, msg: str) -> None:
        with self.lock:
            self.state["log"].append({"time": now(), "msg": msg})

    def start(self, db: MasterDB, files: list[tuple[str, Path]], mode: str, cycle: str | None) -> dict:
        if mode not in MODES:
            raise LoadError(f"Unknown load type '{mode}'.")
        with self.lock:
            if self.state["running"]:
                raise LoadError("A load is already running. Wait for it to finish.")
            self.state = {"running": True, "log": [], "error": None, "finished": None}
        threading.Thread(target=self._run, args=(db, files, mode, cycle), daemon=True).start()
        return self.status()

    def _run(self, db, files, mode, cycle) -> None:
        try:
            changed: set[str] = set()
            for name, path in files:
                changed |= set(load_file(db, name, path, mode, cycle, self.say))
            if changed & FX_INPUTS:
                recalc_fx(db, self.say)
            self.say("Done.")
        except Exception as e:  # noqa: BLE001
            with self.lock:
                self.state["error"] = str(e) if isinstance(e, LoadError) else f"{type(e).__name__}: {e}"
        finally:
            for _, p in files:
                p.unlink(missing_ok=True)
            with self.lock:
                self.state["running"], self.state["finished"] = False, now()


def _open(path: Path):
    from openpyxl import load_workbook
    try:
        return load_workbook(str(path), read_only=True, data_only=True)
    except Exception as e:  # noqa: BLE001
        raise LoadError(f"Could not open as an Excel workbook ({type(e).__name__}).") from e


def load_file(db: MasterDB, filename: str, path: Path, mode: str = "auto", cycle: str | None = None, say=print) -> list[str]:
    """Works out what each sheet is from its headers and loads it. Returns the tables written."""
    cycle = cycle_name(cycle) if cycle else None
    wb = _open(path)
    done: list[str] = []
    sheets = {s.lower(): s for s in wb.sheetnames}
    how = {"full": " (full load)", "incremental": " (update)"}.get(mode, "")
    found = []
    for low, real in sheets.items():
        if low in SKIPPED_SHEETS and "5 key - new" in sheets:
            say(f"{filename}: skipped sheet '{real}' (original codes / code mapping, not needed).")
            continue
        it = wb[real].iter_rows(values_only=True)
        kind = _detect(low, [next(it, ()) for _ in range(2)], filename)
        if kind == "fx":
            say(f"{filename}: exchange rates at 5 Key level are calculated from the Exchange rate file, so this file is "
                "not needed. Skipped.")
            done.append("skipped")
            continue
        if kind is None:
            say(f"{filename}: sheet '{real}' not recognised, skipped.")
        else:
            found.append((ORDER.index(kind), real, kind))
    # site and GLI masters first, so a 5 Key sheet in the same workbook only fills the gaps they leave
    for _, real, kind in sorted(found):
        rows = wb[real].iter_rows(values_only=True)
        head = [next(rows, ()) for _ in range(2)]
        table = kind
        scoped = "cycle" in SCHEMA[table][2] and kind != "snapshot"   # a snapshot names its own cycle
        say(f"{filename}: reading '{real}' as {SCHEMA[table][0]}{f' for {cycle}' if scoped and cycle else ''}{how}…")
        t0 = time.time()
        db.decision = ""
        n = READERS[kind](db, head, rows, filename, mode, cycle, say)
        say(f"{filename}: {n:,} rows, {db.decision or ('full load' if mode == 'full' else 'update')} ({time.time() - t0:.0f} s).")
        done.append(table)
    wb.close()
    done = [t for t in done if t != "skipped"] or (["skipped"] if done else [])
    if not done:
        raise LoadError(f"{filename}: no sheet looks like a Site, GLI / FG, 5 Key, Actuals, CPE, Forecast volume, Previous cycle snapshot or Exchange rate file.")
    return done


def _detect(sheet: str, head: list[tuple], filename: str = "") -> str | None:
    h0 = [_norm(x) for x in head[0]]
    h1 = [_norm(x) for x in head[1]] if len(head) > 1 else []
    is_q = lambda xs: any(re.fullmatch(r"q[1-4] fy\\d\\d", x) for x in xs)  # noqa: E731
    if sheet == "5 key - new" or (h0[:1] == ["5 key"] and "gli code" in h0):
        return "five_key"
    if "code" in h0 and "interspec code" in h0:
        return "gli"
    if {"site code", "name", "country", "bu"} <= set(h0) and len([x for x in h0 if x]) <= 6:
        return "site"
    if "volume" in h0 and "oc spend" in h0:
        return "actuals"
    if "oc price" in h0 and "network" in h1:
        return "cpe"
    if len(h1) > 2 and h1[0].endswith("cycle") and h1[2] in RATE_TYPES and any(re.fullmatch(r"q[1-4] fy\\d\\d", x) for x in h0):
        return "fx_currency"
    if any("snapshot" in x for x in h0) and is_q(h1):
        return "snapshot"
    # forecast volume: 'Oct 26 Cycle | Final Volume' over 'Network, PT, PC, ... quarters' (like CPE), quarter columns
    # under a 'Volume' row (like Actuals, without spend), or quarters in the first row of a sheet or file named for volume
    if any("volume" in x for x in h0) and "oc spend" not in h0 and is_q(h1):
        return "volume"
    if is_q(h0) and ("volume" in sheet or "volume" in filename.lower()):
        return "volume"
    if any(x.endswith("cycle") for x in h0) and any(re.fullmatch(r"q[1-4] fy\\d\\d", x) for x in h1):
        return "fx"     # exchange rates at 5 Key level: calculated now, so the file is skipped
    return None


def _cols(header: tuple) -> dict[str, list[int]]:
    out: dict[str, list[int]] = {}
    for i, h in enumerate(header):
        out.setdefault(_norm(h), []).append(i)
    return out


def _need_cycle(cycle, what):
    if not cycle:
        raise LoadError(f"{what} belongs to a cycle, and there is no open cycle. Open one on the Cycles screen first.")
    return cycle


def _read_site(db, head, rows, src, mode, cycle, say):
    c = _cols(head[0])
    get = lambda r, k: _txt(r[c[k][0]]) if k in c and c[k][0] < len(r) else ""  # noqa: E731
    out, seen = [], set()
    for r in [head[1], *rows]:
        code = get(r, "site code") if r else ""
        if not code or code in seen or _is_total(r[0]):
            continue
        seen.add(code)
        ccy = get(r, "currency") or get(r, "local currency") or get(r, "lc")
        out.append((code, get(r, "name"), get(r, "country"), get(r, "bu"), ccy.upper()))
    return db.write("site", out, src, mode)


def _read_gli(db, head, rows, src, mode, cycle, say):
    c = _cols(head[0])
    names = {"gli_code": "code", "description": "description", "network": "network", "pt": "pt", "pc": "pc",
             "market": "market", "category": "category", "interspec_code": "interspec code",
             "interspec_description": "interspec description"}
    idx = {k: c.get(v, [None])[0] for k, v in names.items()}
    if idx["interspec_description"] is None:        # long headers may be cut short
        idx["interspec_description"] = next((c[k][0] for k in c if k.startswith("interspec desc")), None)
    out = []
    for r in [head[1], *rows]:
        if not r:
            continue
        rec = tuple(_txt(r[i]) if i is not None and i < len(r) else "" for i in idx.values())
        if rec[0] and not _is_total(rec[0]):
            out.append(rec)
    return db.write("gli", out, src, mode)


def _read_five_key(db, head, rows, src, mode, cycle, say):
    c = _cols(head[0])
    col = lambda k: c.get(k, [None])[0]  # noqa: E731
    npl = [i for k, v in c.items() if k.startswith("net productivity") for i in v]
    pick = {"key": col("5 key") if col("5 key") is not None else 0, "gli_code": col("gli code"), "site_code": col("site code"),
            "uom": col("uom"), "incoterm_code": col("incoterm code"), "oc": col("oc"), "description": col("description"),
            "network": col("network"), "pt": col("pt"), "pc": col("pc"), "incoterm": col("incoterm"), "buyer": col("buyer"),
            "net_productivity_l1": npl[0] if npl else None, "net_productivity_l2": npl[1] if len(npl) > 1 else None,
            "bu": col("bu"), "country": col("country"), "site": col("site"), "supplier": col("supplier"),
            "gli_classification": col("gli classification")}
    buyers: dict[str, str] = {}
    out = []
    names = list(pick)
    bi = names.index("buyer")
    for r in [head[1], *rows]:
        if not r:
            continue
        rec = [_txt(r[i]) if i is not None and i < len(r) else "" for i in pick.values()]
        if not rec[0] or _is_total(rec[0]):
            continue
        if rec[bi]:   # people's e-mail addresses are not stored: a stable label per buyer instead
            rec[bi] = buyers.setdefault(rec[bi], f"Buyer {len(buyers) + 1}")
        out.append(tuple(rec))
    if buyers:
        say(f"{src}: {len(buyers)} buyers stored as 'Buyer 1' … 'Buyer {len(buyers)}' (no e-mail addresses kept).")
    n = db.write("five_key", out, src, mode)
    # the masters this file implies: add the sites and GLIs that are not there yet
    f = {k: names.index(k) for k in names}
    sites = [(r[f["site_code"]], r[f["site"]], r[f["country"]], r[f["bu"]], "") for r in out]
    glis = [(r[f["gli_code"]], r[f["description"]], r[f["network"]], r[f["pt"]], r[f["pc"]], "", "", "", "") for r in out]
    ns, ng = db.add_missing("site", sites, src), db.add_missing("gli", glis, src)
    if ns or ng:
        say(f"{src}: added {ns:,} new sites to the Site master and {ng:,} new GLIs to the GLI / FG master.")
    return n


def _read_volume(db, head, rows, src, mode, cycle, say):
    """Forecast volume per 5 Key and quarter (year columns are ignored); zero quarters are not stored."""
    in_file = cycle_name(head[0][0]) if head[0] and _norm(head[0][0]).endswith("cycle") else None
    if cycle and in_file and in_file != cycle:
        raise LoadError(f"{src} holds forecast volume for {in_file}, but the current cycle is {cycle}. Load the {cycle} volume file.")
    cycle = _need_cycle(cycle or in_file, "Forecast volume")
    on_h0 = any(re.fullmatch(r"q[1-4] fy\\d\\d", _norm(x)) for x in head[0])
    qrow = head[0] if on_h0 else head[1]
    cols = [(i, quarter(q)) for i, q in enumerate(qrow) if i and re.fullmatch(r"q[1-4] fy\\d\\d", _norm(q))]
    out, seen = [], set()
    for r in ([head[1]] if on_h0 else []) + list(rows):
        if not r or not _txt(r[0]) or _is_total(r[0]) or _norm(r[0]) in ("5 key", "key"):
            continue
        k = _txt(r[0])
        seen.add(k)
        for i, q in cols:
            v = _num(r[i]) if i < len(r) else 0.0
            if v:
                out.append((cycle, k, q, v))
    if mode != "full":   # keys in the file with only zeros still clear their old volume
        _clear_keys(db, "volume", cycle, seen - {r[1] for r in out})
    return db.write("volume", out, src, mode, cycle)


SNAPSHOT_TITLE = "{cycle} Cycle | Snapshot"
SNAPSHOT_MEASURES = {"forecast price oc": "price_oc", "price oc": "price_oc", "forecast price": "price_oc", "price": "price_oc",
                     "forecast volume": "volume", "volume": "volume"}


def _read_snapshot(db, head, rows, src, mode, cycle, say):
    """Previous cycle snapshot: the final forecast price (order currency) and volume per 5 Key and quarter of an earlier
    cycle. Layout (like Actuals):

        row 1   'Aug 26 Cycle | Snapshot'   'Forecast price (OC)' over its quarters   'Forecast volume' over its quarters
        row 2   '5 Key'                      Q1 FY27  Q2 FY27 ...                      Q1 FY27  Q2 FY27 ...
        row 3+  one row per 5 Key

    The file names its own cycle, which must be before the current cycle. Empty and zero cells are not stored. A file
    always replaces that cycle's whole snapshot."""
    snap = cycle_name(head[0][0]) if head[0] else ""
    if not re.fullmatch(r"[A-Z][a-z]{2}-\\d{2}", snap or "") or _ckey(snap) == (0, 0):
        raise LoadError(f"{src}: the first cell must name the snapshot's cycle, e.g. 'Aug 26 Cycle | Snapshot'.")
    if cycle and _ckey(snap) >= _ckey(cycle):
        raise LoadError(f"{src} is a snapshot of {snap}, but the current cycle is {cycle}: a snapshot must be of an earlier "
                        "cycle.")
    cur, cols = "", []
    for i, (m, q) in enumerate(zip(head[0], head[1])):
        if i == 0:
            continue
        cur = SNAPSHOT_MEASURES.get(_norm(m), cur) if _norm(m) else cur
        if cur and re.fullmatch(r"q[1-4] fy\\d\\d", _norm(q)):
            cols.append((i, cur, quarter(q)))
    if not any(m == "price_oc" for _, m, _ in cols):
        raise LoadError(f"{src}: no 'Forecast price (OC)' columns found in the snapshot.")
    out = []
    for r in rows:
        if not r or not _txt(r[0]) or _is_total(r[0]):
            continue
        by_q: dict[str, dict] = {}
        for i, m, q in cols:
            v = _num(r[i]) if i < len(r) else 0.0
            if v:
                by_q.setdefault(q, {})[m] = v
        for q, d in sorted(by_q.items(), key=lambda x: _qkey(x[0])):
            if d.get("price_oc"):
                out.append((snap, _txt(r[0]), q, d["price_oc"], d.get("volume", 0.0)))
    db.decision = f"snapshot of {snap}, replaced"
    return db.write("snapshot", out, src, "full", snap)


def snapshot_cycles(db: MasterDB) -> list[str]:
    return sorted({r[0] for r in db._q("SELECT DISTINCT cycle FROM md_snapshot")}, key=_ckey)


def _read_actuals(db, head, rows, src, mode, cycle, say):
    cycle = _need_cycle(cycle, "Actuals")
    measures = {"volume": "volume", "oc price": "oc_price", "oc spend": "oc_spend", "eur price": "eur_price",
                "eur spend": "eur_spend"}
    cur, cols = "", []
    for i, (m, q) in enumerate(zip(head[0], head[1])):
        cur = _norm(m) or cur
        if i and cur in measures:
            cols.append((i, measures[cur], quarter(q)))
    qs = sorted({q for _, _, q in cols}, key=_qkey)
    out, seen = [], set()
    for r in rows:
        if not r or not _txt(r[0]) or _is_total(r[0]):
            continue
        k = _txt(r[0])
        seen.add(k)
        by_q: dict[str, dict] = {}
        for i, m, q in cols:
            v = _num(r[i]) if i < len(r) else 0.0
            if v:
                by_q.setdefault(q, {})[m] = v
        for q in qs:
            d = by_q.get(q)
            if d:
                out.append((cycle, k, q, d.get("volume", 0.0), d.get("oc_price", 0.0), d.get("oc_spend", 0.0),
                            d.get("eur_price", 0.0), d.get("eur_spend", 0.0)))
    if mode != "full":   # keys in the file with only zeros still clear their old values
        _clear_keys(db, "actuals", cycle, seen - {r[1] for r in out})
    return db.write("actuals", out, src, mode, cycle)


def _clear_keys(db: MasterDB, name: str, cycle: str, keys: set[str]) -> None:
    if not keys:
        return
    with db.tx() as s:
        s.ex("CREATE TEMP TABLE IF NOT EXISTS md_inc (k text)")
        s.ex("DELETE FROM md_inc")
        s.insert("md_inc", ["k"], [(k,) for k in keys])
        s.ex(f"DELETE FROM md_{name} WHERE cycle = ? AND key IN (SELECT k FROM md_inc)", (cycle,))


def _read_cpe(db, head, rows, src, mode, cycle, say):
    in_file = cycle_name(head[0][0]) if head[0] and _txt(head[0][0]) else None
    if cycle and in_file and in_file != cycle:
        raise LoadError(f"{src} holds CPE prices for {in_file}, but the current cycle is {cycle}. Load the {cycle} CPE file.")
    cycle = _need_cycle(cycle or in_file, "CPE")
    cols = [(i, quarter(q)) for i, q in enumerate(head[1]) if re.fullmatch(r"q[1-4] fy\\d\\d", _norm(q))]
    out, seen = [], set()
    for r in rows:
        if not r or not _txt(r[0]) or _is_total(r[0]):
            continue
        seen.add(_txt(r[0]))
        for i, q in cols:
            v = _num(r[i]) if i < len(r) else 0.0
            if v:
                out.append((cycle, _txt(r[0]), q, v))
    if mode != "full":
        _clear_keys(db, "cpe", cycle, seen - {r[1] for r in out})
    return db.write("cpe", out, src, mode, cycle)


def _read_fx_currency(db, head, rows, src, mode, cycle, say):
    """Rates per currency: one row per cycle x currency x rate type (AVG EUR, END EUR, AVG USD, END USD), one column
    per quarter (year columns are ignored). Only the rows of the cycle being loaded are read."""
    qcols = [(i, quarter(h)) for i, h in enumerate(head[0]) if re.fullmatch(r"q[1-4] fy\\d\\d", _norm(h))]
    found: list[str] = []
    out = []
    for r in [head[1], *rows]:
        if not r or len(r) < 3 or not _txt(r[0]) or not _txt(r[1]):
            continue
        c = cycle_name(r[0])
        if c not in found:
            found.append(c)
        rt = RATE_TYPES.get(_norm(r[2]))
        if rt is None or c != cycle:
            continue
        out += [(c, _txt(r[1]).upper(), rt, q, _num(r[i]) if i < len(r) else 0.0) for i, q in qcols]
    if not cycle:
        raise LoadError(f"{src} holds exchange rates for {', '.join(found)}, and there is no open cycle. Open one on the Cycles screen first.")
    if not out:
        raise LoadError(f"{src} has no rates for the current cycle, {cycle} (it holds {', '.join(found)}).")
    return db.write("fx_currency", out, src, "full", cycle)


def _div(a: float, b: float) -> float:
    return a / b if b else 0.0


def calc_fx_key(db: MasterDB, cycle: str) -> int:
    """Exchange rates at 5 Key for one cycle, from the currency rates and each key's OC and LC (formulas in the
    module docstring). Replaces the cycle's rates at 5 Key. Returns the number of keys."""
    from app.currencies import currency_of
    rates: dict[tuple[str, str], dict[str, float]] = {}
    for ccy, rt, q, v in db._q("SELECT currency, rate_type, quarter, rate FROM md_fx_currency WHERE cycle = ?", (cycle,)):
        rates.setdefault((ccy, rt), {})[q] = v or 0.0
    qs = sorted({q for d in rates.values() for q in d}, key=_qkey)
    rate = lambda ccy, rt, q: rates.get((ccy, rt), {}).get(q, 0.0)  # noqa: E731
    keys = db._q("SELECT k.key, k.oc, s.currency, COALESCE(NULLIF(s.country, ''), k.country) "
                 "FROM md_five_key k LEFT JOIN md_site s ON s.site_code = k.site_code")
    pairs: dict[tuple[str, str], dict[str, str]] = {}
    sets: list[tuple] = []
    rows = []
    for key, oc, site_ccy, country in keys:
        oc = (oc or "").upper()
        lc = (site_ccy or "").upper() or currency_of(country) or oc
        ids = pairs.get((oc, lc))
        if ids is None:
            vecs = {
                "end_rate_to_lc": [1.0 if oc == lc else _div(rate(lc, "END EUR", q), rate(oc, "END EUR", q)) for q in qs],
                "lc_to_eur": [_div(1.0, rate(lc, "AVG EUR", q)) for q in qs],
                "oc_to_eur_no_triangulation": [_div(1.0, rate(oc, "AVG EUR", q)) for q in qs],
            }
            vecs["oc_to_eur"] = [a * b for a, b in zip(vecs["end_rate_to_lc"], vecs["lc_to_eur"])]
            ids = {}
            for col, vec in vecs.items():
                sid = f"{cycle}:{col}:{hashlib.sha1(repr(tuple(round(x, 12) for x in vec)).encode()).hexdigest()[:12]}"
                ids[col] = sid
                sets += [(sid, col, cycle, q, v) for q, v in zip(qs, vec)]
            pairs[(oc, lc)] = ids
        rows.append((cycle, key, ids["oc_to_eur"], ids["oc_to_eur_no_triangulation"], ids["lc_to_eur"], ids["end_rate_to_lc"]))
    with db.tx() as s:
        s.ex("DELETE FROM md_fx_rates WHERE cycle = ?", (cycle,))
    db.add_rate_sets(sets)
    db.write("fx_key", rows, "calculated from the exchange rates", "full", cycle)
    return len(rows)


def recalc_fx(db: MasterDB, say=print) -> None:
    """Recalculates the rates at 5 Key for every cycle that has currency rates."""
    for c in sorted({r[0] for r in db._q("SELECT DISTINCT cycle FROM md_fx_currency")}, key=_ckey):
        t0 = time.time()
        n = calc_fx_key(db, c)
        say(f"Exchange rates at 5 Key calculated for {c}: {n:,} keys ({time.time() - t0:.0f} s).")


ORDER = ["site", "gli", "five_key", "actuals", "cpe", "volume", "snapshot", "fx_currency"]
READERS = {"site": _read_site, "gli": _read_gli, "five_key": _read_five_key, "actuals": _read_actuals,
           "cpe": _read_cpe, "volume": _read_volume, "snapshot": _read_snapshot, "fx_currency": _read_fx_currency}
FX_INPUTS = {"site", "five_key", "fx_currency"}   # a load of any of these recalculates the rates at 5 Key


def import_file(db, filename, path, say=print, mode="auto", cycle=None):   # older call shape
    return load_file(db, filename, path, mode, cycle, say)


# ---------- downloads ----------
def to_csv_bytes(db: MasterDB, name: str, cycle: str | None = None) -> bytes:
    import csv
    buf = io.StringIO()
    w = csv.DictWriter(buf, fieldnames=db.columns(name, cycle), extrasaction="ignore", lineterminator="\\n")
    w.writeheader()
    for r in db.iter_rows(name, cycle):
        w.writerow(r)
    return ("﻿" + buf.getvalue()).encode("utf-8")


def to_xlsx_bytes(db: MasterDB, name: str, cycle: str | None = None) -> bytes:
    from openpyxl import Workbook
    wb = Workbook(write_only=True)
    ws = wb.create_sheet(name)
    cols = db.columns(name, cycle)
    ws.append(cols)
    for r in db.iter_rows(name, cycle):
        ws.append([r.get(c) for c in cols])
    buf = io.BytesIO()
    wb.save(buf)
    return buf.getvalue()
`,s=`"""Keeps the big calculation from slowing the app, and from being repeated after every restart.

- The calculation runs in a separate worker process (\`calculate\`): Python runs one thing at a time inside a process, so a
  calculation of several minutes in the app's own process made every screen wait behind it. The worker is started once and
  fresh for each calculation, so its memory (gigabytes on a large data set) is given back; it stops when the app stops. MCB_CALC_PROCESS=0 runs it in the app's process (tests).
- Results are saved to disk (\`Saved\`): the calculated figures and the comparisons the screens asked for, each under a
  fingerprint of the inputs and of the calculation code. At start-up the saved figures are shown at once; when the inputs or
  the code changed since, they are recalculated in the background (the screens say so) and saved again.
  On Windows the files go to %LOCALAPPDATA% (not a synced folder such as OneDrive); elsewhere to .workspace/results.
"""

from __future__ import annotations

import hashlib
import os
import pickle
import threading
import time
import zlib
from pathlib import Path

import pandas as pd

_pool = None
_pool_lock = threading.Lock()
KEEP_FRAMES = 6
CODE = [Path(__file__).resolve().parents[1] / p for p in ("engine", "app/service.py", "app/from_master.py")]


# ---------- the worker process ----------
def _watch_parent(pid: int) -> None:
    """In the worker: stop when the app stops (it is not always told, e.g. when the window is closed)."""
    def run():
        if os.name == "nt":
            import ctypes
            k = ctypes.windll.kernel32
            h = k.OpenProcess(0x00100000, False, pid)       # SYNCHRONIZE
            if h:
                k.WaitForSingleObject(h, 0xFFFFFFFF)       # until the app's process ends
            os._exit(0)
        while True:
            time.sleep(2)
            if os.getppid() != pid:
                os._exit(0)
    threading.Thread(target=run, daemon=True).start()


def _run_model(files: dict[str, bytes]) -> pd.DataFrame:
    from app import service
    return service.run_model(service.read_model_inputs(files))


def calculate(files: dict[str, bytes]) -> pd.DataFrame:
    """The calculation on these inputs (table name -> CSV bytes), in the worker process when it is switched on."""
    if os.environ.get("MCB_CALC_PROCESS", "1") == "0":
        return _run_model(files)
    global _pool
    from concurrent.futures import ProcessPoolExecutor
    from concurrent.futures.process import BrokenProcessPool
    import multiprocessing as mp
    with _pool_lock:
        if _pool is None:
            _pool = ProcessPoolExecutor(max_workers=1, mp_context=mp.get_context("spawn"), max_tasks_per_child=1,
                                        initializer=_watch_parent, initargs=(os.getpid(),))   # a new worker each time:
                                                                                              # its memory is given back
        pool = _pool
    try:
        return pool.submit(_run_model, files).result()
    except BrokenProcessPool:          # the worker died (e.g. out of memory): start a new one next time, run here now
        with _pool_lock:
            _pool = None
        print("The calculation worker stopped; calculating in the app instead.", flush=True)
        return _run_model(files)


# ---------- saved results ----------
def default_dir(workspace: Path) -> Path:
    base = os.environ.get("LOCALAPPDATA")
    return Path(base) / "MaterialCostPlanning" / "results" if os.name == "nt" and base else workspace / "results"


def _code_hash() -> str:
    h = hashlib.blake2b(digest_size=8)
    for p in CODE:
        for f in sorted(p.rglob("*.py")) if p.is_dir() else [p]:
            h.update(f.read_bytes())
    return h.hexdigest()


def fingerprint(files: dict[str, bytes], extra: str = "") -> str:
    h = hashlib.blake2b(digest_size=16)
    h.update(_code_hash().encode())
    for n in sorted(files):
        h.update(n.encode())
        h.update(files[n])
    h.update(extra.encode())
    return h.hexdigest()


class Saved:
    def __init__(self, folder: Path):
        self.dir = folder

    def _write(self, path: Path, obj) -> None:
        try:
            self.dir.mkdir(parents=True, exist_ok=True)
            tmp = path.with_suffix(".tmp")
            with open(tmp, "wb") as f:     # compressed: about a tenth of the size, under a second
                f.write(zlib.compress(pickle.dumps(obj, protocol=pickle.HIGHEST_PROTOCOL), 1))
            os.replace(tmp, path)
        except Exception as e:  # noqa: BLE001  (saving is a speed-up only)
            print(f"Could not save results: {e}", flush=True)

    def _read(self, path: Path):
        try:
            with open(path, "rb") as f:
                return pickle.loads(zlib.decompress(f.read()))
        except Exception:  # noqa: BLE001  (missing, partly written or from an older version: calculate again)
            return None

    # the figures: one file, the latest
    def save_figures(self, fp: str, rows: pd.DataFrame, source: str, is_demo: bool) -> None:
        self._write(self.dir / "figures.pkl", {"fp": fp, "rows": rows, "source": source, "is_demo": is_demo})
        for f in self.dir.glob("frame-*.pkl"):          # comparisons of older figures
            if not f.name.startswith(f"frame-{fp[:12]}-"):
                f.unlink(missing_ok=True)

    def figures(self) -> dict | None:
        d = self._read(self.dir / "figures.pkl")
        return d if isinstance(d, dict) and {"fp", "rows"} <= set(d) else None

    # the comparisons the screens asked for, per figures
    def _frame_path(self, fp: str, key: tuple) -> Path:
        k = hashlib.blake2b(repr(key).encode(), digest_size=6).hexdigest()
        return self.dir / f"frame-{fp[:12]}-{k}.pkl"

    def frame(self, fp: str, key: tuple) -> pd.DataFrame | None:
        p = self._frame_path(fp, key)
        return self._read(p) if p.exists() else None

    def save_frame(self, fp: str, key: tuple, df: pd.DataFrame) -> None:
        self._write(self._frame_path(fp, key), df)
        old = sorted(self.dir.glob("frame-*.pkl"), key=lambda f: f.stat().st_mtime)[:-KEEP_FRAMES]
        for f in old:
            f.unlink(missing_ok=True)
`,c=`"""One entry point for every workspace operation, used by the browser demo (Pyodide), where there is no HTTP
server. The FastAPI routes in app/main.py call the same Workspace methods."""

from __future__ import annotations

import json

from app import service
from app.workspace import Denied, MemoryStore, Workspace

_ws: dict = {}


def ws() -> Workspace:
    if "w" not in _ws:
        _ws["w"] = Workspace(MemoryStore())
    return _ws["w"]


def call(op: str, args_json: str) -> str:
    a = json.loads(args_json or "{}")
    user, role = a.pop("user", "unknown"), a.pop("role", "viewer")
    w = ws()
    try:
        if op == "meta":
            out = w.dataset().meta()
        elif op == "lines":
            out = w.dataset().lines(a["mode"], a["current"], a.get("base"))
        elif op == "agg":
            kw = {k: a.get(k) for k in ("quarters", "filters", "by", "metric", "top", "cap")}
            out = w.dataset().agg(a.get("mode", "coc"), a["current"], a.get("base") if a.get("mode", "coc") == "coc" else None, **kw)
        elif op == "workspace":
            out = w.info()
        elif op == "tables":
            out = w.table_list()
        elif op == "table":
            out = w.table_rows(a["name"], a.get("cycle"))
        elif op == "csv":
            df = w._table(a["name"])
            if a.get("cycle") and "cycle" in df.columns and a["name"] != "cycles":
                df = df[df["cycle"] == a["cycle"]]
            out = df.to_csv(index=False)
        elif op == "preview":
            out = w.preview(a["name"], a["filename"], a["text"].encode("utf-8"), user, role)
        elif op == "accept":
            out = w.accept(a["id"], user, role)
        elif op == "discard":
            w.discard(a["id"])
            out = {"ok": True}
        elif op == "upsert":
            out = w.upsert_many(a["name"], a.get("rows") or [a["row"]], a.get("reason", ""), user, role)
        elif op == "delete":
            out = w.delete_row(a["name"], a["row"], a.get("reason", ""), user, role)
        elif op == "flags":
            out = w.flags(a["cycle"])
        elif op == "act":
            out = w.act(a["cycle"], a["action"], user, role, a.get("note", ""))
        elif op == "audit":
            out = w.audit()
        elif op == "reset":
            _ws.clear()
            out = ws().dataset().meta()
        else:
            raise service.DataError(f"Unknown operation '{op}'.")
        return json.dumps({"ok": True, "data": out}, default=str)
    except Denied as e:
        return json.dumps({"ok": False, "status": 403, "error": str(e)})
    except service.DataError as e:
        return json.dumps({"ok": False, "status": 400, "error": str(e)})
`,l=`"""Dataset handling around the pure engines: load inputs, run the model, run a comparison, cache results.

A dataset is either
  * model inputs: the tables of engine/pipeline.INPUTS (a folder, or a .zip of CSVs) -> Forecast Engine
    (04.02) + price validation run here, then the impact modules; or
  * engine-ready rows: one CSV with the impacts.py input columns (forecast price already computed elsewhere).
"""

from __future__ import annotations

import io
import re
import threading
import zipfile
from dataclasses import dataclass, field
from datetime import datetime
from pathlib import Path

import numpy as np
import pandas as pd

from engine import impacts, nmci_breakdown, pipeline
from engine.embedded import embedded_key

ATTRS = ["material", "category", "site", "country", "supplier", "payment_term", "uom", "org_currency", "local_currency", "buyer"]
# buyer: not a calculation input; added to the results per 5 Key from the Data screen (Workspace._run), else "Unassigned"
REQUIRED = [
    "cycle", "key", "quarter", "actualised", "last_actualised",
    "actual_price", "actual_volume", "actual_spend", "forecast_price", "forecast_volume",
    "display_fx", "fx", "avg_eur_rate_lc", "oc_eq_lc",
    "emb_factor_coc", "emb_factor_yoy", "emb_factor_qoq", "price_validation",
    "churn_coc", "churn_yoy", "wap_price",
]
BOOLS = ["actualised", "last_actualised", "oc_eq_lc", "churn_coc", "churn_yoy"]
NUMERIC = [c for c in REQUIRED if c not in ("cycle", "key", "quarter", *BOOLS)]
TRACE_STR = ["price_source"]
TRACE_NUM = ["forecast_price_rmpm", "final_net_index", "embedded_factor", "forecast_price", "prev_price_oc",
             "coc_movement", "qoq_movement", "nmci_pre_validation"]
TRACE_BOOL = ["coc_outlier", "nmci_outlier", "approved"]
MODES = ("coc", "yoy", "qoq")
ID_COLS = {c: str for c in [
    "cycle", "key", "quarter", "currency", "table", "group", "category", "country", "market", "source", "month",
    "embedded_key", "pam_key", "country_code", "supplier_code", "muc",
    "purchase_commodity", "oc", "lc", "creation_date", "classification", "eu_segment", "type", "material_code",
    "cycle_month", "gli_type", "uom", "payment_term", "supplier", "site", "material", "segregation_cycle",
    "segregation_basis", "new_gli_after"]}

DEMO_DIR = Path(__file__).resolve().parents[2] / "samples" / "beverages"


class DataError(ValueError):
    pass


def _to_bool(s: pd.Series) -> pd.Series:
    if s.dtype == bool:
        return s
    return s.astype(str).str.strip().str.lower().isin(["true", "1", "yes", "y", "t"])


def _cycle_sort_key(name: str, order: int):
    for fmt, rx in (("%b-%y", r"^[A-Za-z]{3}-\\d{2}"), ("%Y-%m", r"^\\d{4}-\\d{2}")):
        m = re.match(rx, str(name))
        if m:
            try:
                return (0, datetime.strptime(m.group(0), fmt), order)
            except ValueError:
                pass
    return (1, datetime.min, order)


def _read(raw: bytes, name: str) -> pd.DataFrame:
    try:
        return pd.read_csv(io.BytesIO(raw), dtype=dict(ID_COLS), encoding="utf-8-sig", keep_default_na=False, na_values=[""])
    except Exception as e:  # noqa: BLE001
        raise DataError(f"{name}: could not read as CSV ({e})") from e


# ---------- model inputs ----------

def read_model_inputs(files: dict[str, bytes]) -> dict[str, pd.DataFrame]:
    tables = {}
    for name, cols in pipeline.INPUTS.items():
        raw = files.get(name)
        if raw is None:
            raise DataError(f"Missing file: {name}.csv")
        df = _read(raw, f"{name}.csv")
        df.columns = [c.strip().lower() for c in df.columns]
        missing = [c for c in cols if c not in df.columns]
        if missing:
            raise DataError(f"{name}.csv is missing columns: {', '.join(missing)}")
        if "quarter" in df.columns and len(df):
            bad = ~df["quarter"].astype(str).str.match(r"^(?:FY)?\\d{2,4}-?Q[1-4]$", case=False)
            if bad.any():
                raise DataError(f"{name}.csv row {int(bad.idxmax()) + 2}: quarter must look like FY26-Q1.")
        tables[name] = df
    for name, cols in pipeline.OPTIONAL.items():          # optional tables: used when present
        raw = files.get(name)
        if raw is None:
            continue
        df = _read(raw, f"{name}.csv")
        df.columns = [c.strip().lower() for c in df.columns]
        missing = [c for c in cols if c not in df.columns]
        if missing:
            raise DataError(f"{name}.csv is missing columns: {', '.join(missing)}")
        tables[name] = df
    dup = tables["keys"]["key"].duplicated()
    if dup.any():
        raise DataError(f"keys.csv row {int(dup.idxmax()) + 2}: duplicate key {tables['keys']['key'][dup].iloc[0]}.")
    unknown = set(tables["actuals"]["key"]) - set(tables["keys"]["key"])
    if unknown:
        raise DataError(f"actuals.csv has {len(unknown)} key(s) not in keys.csv, e.g. {sorted(unknown)[0]}.")
    return tables


def run_model(tables: dict[str, pd.DataFrame]) -> pd.DataFrame:
    try:
        return pipeline.run(tables)
    except Exception as e:  # noqa: BLE001
        raise DataError(f"The model could not run on these inputs: {e}") from e


def files_from_zip(raw: bytes) -> dict[str, bytes]:
    try:
        z = zipfile.ZipFile(io.BytesIO(raw))
    except zipfile.BadZipFile as e:
        raise DataError("The file is not a valid .zip.") from e
    out = {}
    for info in z.infolist():
        if info.is_dir() or not info.filename.lower().endswith(".csv") or "__macosx" in info.filename.lower():
            continue
        out[Path(info.filename).stem.lower()] = z.read(info)
    return out


# ---------- engine-ready rows ----------

def parse_rows(raw: bytes) -> pd.DataFrame:
    df = _read(raw, "file")
    df.columns = [c.strip().lower() for c in df.columns]
    missing = [c for c in REQUIRED if c not in df.columns]
    if missing:
        raise DataError("Missing columns: " + ", ".join(missing))
    if df.empty:
        raise DataError("The file has a header but no data rows.")
    for c in NUMERIC:
        num = pd.to_numeric(df[c], errors="coerce")
        bad = num.isna() & df[c].notna()
        if bad.any():
            raise DataError(f"Row {int(bad.idxmax()) + 2}: '{c}' is not a number.")
        df[c] = num.fillna(0.0)
    for c in BOOLS:
        df[c] = _to_bool(df[c])
    bad_q = ~df["quarter"].astype(str).str.match(r"^(?:FY)?\\d{2,4}-?Q[1-4]$", case=False)
    if bad_q.any():
        raise DataError(f"Row {int(bad_q.idxmax()) + 2}: quarter must look like FY27-Q1.")
    dup = df.duplicated(["cycle", "key", "quarter"])
    if dup.any():
        raise DataError(f"Row {int(dup.idxmax()) + 2}: duplicate cycle × key × quarter.")
    return df


def _plain(df: pd.DataFrame) -> pd.DataFrame:
    """Category columns back to plain text, for the calculations that compare and merge them."""
    cat = [c for c in df.columns if isinstance(df[c].dtype, pd.CategoricalDtype)]
    return df.astype({c: object for c in cat}) if cat else df


def _normalise(rows: pd.DataFrame) -> pd.DataFrame:
    df = rows.copy(deep=False)
    for c in ATTRS:
        if c not in df.columns:
            df[c] = "Unassigned"
        elif isinstance(df[c].dtype, pd.CategoricalDtype):      # kept compact (see engine/pipeline._compact)
            col = df[c].cat.rename_categories(lambda v: v if v not in ("", "nan") else "Unassigned") if df[c].cat.categories.isin(["", "nan"]).any() and "Unassigned" not in df[c].cat.categories else df[c]
            df[c] = col.cat.add_categories("Unassigned").fillna("Unassigned") if col.isna().any() and "Unassigned" not in col.cat.categories else col.fillna("Unassigned") if col.isna().any() else col
        else:
            df[c] = df[c].fillna("Unassigned").astype(str)
    for c in TRACE_STR:
        if c not in df.columns:
            df[c] = ""
        elif isinstance(df[c].dtype, pd.CategoricalDtype):
            if df[c].isna().any():          # rows of a snapshot cycle have no trail
                col = df[c] if "" in df[c].cat.categories else df[c].cat.add_categories("")
                df[c] = col.fillna("")
        else:
            df[c] = df[c].fillna("").astype(str)
    for c in TRACE_NUM:
        df[c] = pd.to_numeric(df[c], errors="coerce").fillna(0.0) if c in df.columns else 0.0
    for c in TRACE_BOOL:
        df[c] = _to_bool(df[c]) if c in df.columns else False
    return df


@dataclass
class Dataset:
    rows: pd.DataFrame
    source: str
    is_demo: bool
    model_run: bool
    loaded_at: datetime = field(default_factory=datetime.now)

    def __post_init__(self):
        self.rows = _normalise(self.rows)

    @property
    def cycles(self) -> list[str]:
        seen = list(dict.fromkeys(self.rows["cycle"]))
        return sorted(seen, key=lambda c: _cycle_sort_key(c, seen.index(c)))

    @property
    def snapshot_cycles(self) -> list[str]:
        """Loaded previous cycle snapshots: a base for cycle on cycle, never the current cycle (they have no impacts)."""
        if "snapshot_cycle" not in self.rows.columns:
            return []
        s = self.rows["snapshot_cycle"].fillna(False).astype(bool)
        return [c for c in self.cycles if c in set(self.rows.loc[s, "cycle"].astype(str))]

    @property
    def quarters(self) -> list[str]:
        return sorted(self.rows["quarter"].unique(), key=impacts.quarter_index)

    def meta(self) -> dict:
        r = self.rows
        return {
            "source": self.source,
            "is_demo": self.is_demo,
            "model_run": self.model_run,
            "loaded_at": self.loaded_at.isoformat(timespec="seconds"),
            "row_count": int(len(r)),
            "key_count": int(r["key"].nunique()),
            "cycles": self.cycles,
            "snapshot_cycles": self.snapshot_cycles,
            "quarters": self.quarters,
            "dimensions": {a: sorted(r[a].unique().tolist()) for a in ATTRS},
            "actualised": {c: sorted(r[(r.cycle == c) & r.actualised]["quarter"].unique(), key=impacts.quarter_index)
                           for c in self.cycles},
        }

    def frame(self, mode: str, current: str, base: str | None) -> pd.DataFrame:
        """The comparison's lines (key x quarter) as a table, kept until the data changes."""
        k = (id(self), self.loaded_at, mode, current, base if mode == "coc" else None)
        used = self.__dict__.setdefault("used", [])      # redone in the background after the next recalculation
        if k[2:] not in used:
            used.append(k[2:])
        if k in _cache:
            return _cache[k]
        with _frame_locks.setdefault(k, threading.Lock()):     # several screens asking at once: calculated once
            if k not in _cache:
                fp, saved = getattr(self, "fingerprint", None), getattr(self, "saved", None)
                df = saved.frame(fp, k[2:]) if fp and saved else None
                if df is None:
                    df = _run(self, mode, current, base)
                    if fp and saved:
                        saved.save_frame(fp, k[2:], df)
                if len(_cache) > 16:
                    _cache.clear()
                    _frame_locks.clear()
                _cache[k] = df
        return _cache[k]

    def lines(self, mode: str, current: str, base: str | None) -> list[dict]:
        return self.frame(mode, current, base).replace({np.nan: None}).to_dict(orient="records")

    def agg(self, mode: str, current: str, base: str | None, **kw) -> dict:
        return aggregate(self.frame(mode, current, base), **kw)


_cache: dict[tuple, pd.DataFrame] = {}
_frame_locks: dict[tuple, threading.Lock] = {}

# ---------- totals for the screens (the browser never gets every line of a large dataset) ----------
SUMS = ["base_spend", "cur_spend", "price", "volume", "direct_fx", "embedded_fx", "nmci", "unexplained", "excluded_spend",
        "base_volume", "cur_volume", *nmci_breakdown.COLS]
EX_KINDS = ["limits", "missing", "jump", "unexplained"]
GROUP_BY = {*ATTRS, "key", "quarter"}
JUMP = 0.15


def _exceptions(L: pd.DataFrame) -> tuple[pd.Series, pd.Series, pd.Series]:
    """What needs attention on each line (as the Home page shows it): the kind, its amount and the price move."""
    bp, cp = L["base_price"].astype(float), L["cur_price"].astype(float)
    move = pd.Series(np.divide(cp, bp, out=np.full(len(L), np.nan), where=bp.to_numpy() != 0) - 1, index=L.index)
    act = L["actualised"].fillna(False).astype(bool)
    lim = L["validation"] == 1
    miss = ~lim & ~act & (L["price_source"] == "Missing Price") & (L["cur_volume"] > 0)
    jump = ~lim & ~miss & ~act & move.notna() & (L["cur_spend"] > 0) & (move.abs() > JUMP)
    unex = ~lim & ~miss & ~jump & L["cause"].notna() & (L["unexplained"].abs() >= 0.5)
    kind = pd.Series(np.select([lim, miss, jump, unex], EX_KINDS, ""), index=L.index)
    amt = np.select([lim, miss, jump, unex], [L["excluded_spend"], -L["base_spend"], -L["price"], -L["unexplained"]], 0.0)
    return kind, pd.Series(np.abs(amt), index=L.index), move


def aggregate(L: pd.DataFrame, quarters: list[str] | None = None, filters: dict[str, list[str]] | None = None,
              by: list[str] | None = None, metric: str | None = None, top: int | None = None,
              cap: int | None = None) -> dict:
    """Lines added up by \`by\` (attributes, key, quarter), for the chosen quarters and filters. Rows look like lines:
    the grouped attributes are filled, the others blank; money and volumes are sums, prices EUR per unit. Each row
    also counts what needs attention (ex_<kind>_keys, ex_<kind>_amt, ex_jump_move). \`top\` keeps the largest rows
    by |metric| (change or a driver, as an effect on spend). With \`cap\`, a grouping by key that would give more rows
    falls back to the other attributes (keys_omitted)."""
    by = [b for b in (by or []) if b in GROUP_BY]
    m = pd.Series(True, index=L.index)
    if quarters:
        m &= L["quarter"].isin(quarters)
    for d, vals in (filters or {}).items():
        if vals and d in GROUP_BY:
            m &= L[d].isin(vals)
    L = L[m]
    if {"key", "quarter"} <= set(by):          # one row per line already: the lines themselves, with all their detail
        rows = L if not cap else L.head(cap)
        return {"rows": rows.replace({np.nan: None}).to_dict(orient="records"), "total": len(L), "keys_omitted": len(L) > len(rows), "by": by}
    omitted = False
    if cap and "key" in by and L.groupby([b for b in by if b != "quarter"] or ["key"], observed=True).ngroups > cap:
        by, omitted = [b for b in by if b != "key"], True
    sums = [c for c in SUMS if c in L.columns]
    kind, amt, move = _exceptions(L)
    W = L[list(dict.fromkeys([*by, "key", *sums]))].copy()
    W["n"] = 1
    W["flagged"] = L["cause"].notna().astype(int)
    W["actual_spend"] = L["cur_spend"].where(L["actualised"].fillna(False).astype(bool), 0.0)
    for k in EX_KINDS:
        W[f"ex_{k}_amt"] = amt.where(kind == k, 0.0)
    W["_kind"], W["_move"] = kind, move.where(kind == "jump")
    keys = by or ["_all"]
    if not by:
        W["_all"] = ""
    g = W.groupby(keys, sort=False, observed=True)
    out = g[[*sums, "n", "flagged", "actual_spend", *[f"ex_{k}_amt" for k in EX_KINDS]]].sum()
    for k in EX_KINDS:
        hit = W[W["_kind"] == k]
        out[f"ex_{k}_keys"] = (hit.groupby(keys, sort=False, observed=True)["key"].nunique().reindex(out.index).fillna(0).astype(int)
                               if len(hit) else 0)
    jm = W.dropna(subset=["_move"])
    out["ex_jump_move"] = jm.loc[jm.groupby(keys, sort=False, observed=True)["_move"].apply(lambda s: s.abs().idxmax())].set_index(keys)["_move"] if len(jm) else np.nan
    out = out.reset_index()
    total = len(out)
    if metric and top:
        eff = out["cur_spend"] - out["base_spend"] if metric == "change" else -out[metric]
        out = out.loc[eff.abs().sort_values(ascending=False).index[:top]]
    out["base_price"] = np.divide(out["base_spend"], out["base_volume"], out=np.zeros(len(out)), where=out["base_volume"].to_numpy() != 0)
    out["cur_price"] = np.divide(out["cur_spend"], out["cur_volume"], out=np.zeros(len(out)), where=out["cur_volume"].to_numpy() != 0)
    for d in ATTRS:
        if d not in by:
            out[d] = ""
    if "key" not in by:
        out["key"] = out[by].astype(str).agg(" · ".join, axis=1) if by else "Total"
    if "quarter" not in by:
        out["quarter"] = ""
    out = out.drop(columns=["_all"], errors="ignore")
    out["ex_jump_move"] = out["ex_jump_move"].astype(float)
    return {"rows": out.replace({np.nan: None}).to_dict(orient="records"), "total": total, "keys_omitted": omitted, "by": by}


def _causes(out: pd.DataFrame) -> list[str | None]:
    res = []
    for u, v, ch, b, c in zip(out["unexplained"], out["validation"], out["churn"].fillna(False), out["base_spend"], out["cur_spend"]):
        if v == 1:
            res.append("Excluded by price validation")
        elif abs(u) < 0.5:
            res.append(None)
        elif ch:
            res.append("Code churn")
        elif b == 0 and c != 0:
            res.append("New key")
        elif c == 0 and b != 0:
            res.append("Discontinued key")
        else:
            res.append("Actual spend ≠ price × volume")
    return res


def _breakdown(ds: Dataset, mode: str, cur: pd.DataFrame, base: str | None, lines: pd.DataFrame) -> pd.DataFrame:
    """NMCI breakdown (07.x 'Feedstock Impacts'). Needs the model-run columns; an engine-ready CSV upload has
    none, so its whole NMCI shows as Others."""
    need = set(pipeline.BREAKDOWN_IN) | {"price_source", "wap_oc"}
    if not need <= set(cur.columns):
        return lines[["key", "quarter"]].assign(**{c: 0.0 for c in nmci_breakdown.COLS}, nmci_others=lines["nmci"])
    if mode == "coc":
        return nmci_breakdown.coc(lines, cur, _plain(ds.rows[ds.rows.cycle == base]))
    return (nmci_breakdown.yoy if mode == "yoy" else nmci_breakdown.qoq)(lines, cur)


def _run(ds: Dataset, mode: str, current: str, base: str | None) -> pd.DataFrame:
    if mode not in MODES:
        raise DataError(f"Unknown comparison '{mode}'.")
    cycles = ds.cycles
    if current not in cycles:
        raise DataError(f"Unknown cycle '{current}'.")
    if current in ds.snapshot_cycles:
        raise DataError(f"{current} is a previous cycle snapshot: it can only be the base of a comparison.")
    cur = _plain(ds.rows[ds.rows.cycle == current])
    if mode == "coc":
        if not base or base not in cycles:
            raise DataError("Cycle on cycle needs a base cycle.")
        if base == current:
            raise DataError("Base cycle must differ from the current cycle.")
        out = impacts.coc(cur, _plain(ds.rows[ds.rows.cycle == base]))
    elif mode == "yoy":
        out = impacts.yoy(cur)
    else:
        out = impacts.qoq(cur)

    out = out.merge(_breakdown(ds, mode, cur, base, out), on=["key", "quarter"], how="left")
    info = cur[["key", "quarter", "price_validation", "actualised", "churn_coc", "churn_yoy", *ATTRS, *TRACE_STR, *TRACE_NUM, *TRACE_BOOL]]
    out = out.merge(info, on=["key", "quarter"], how="left")
    out["churn"] = out["churn_coc"] if mode == "coc" else (out["churn_yoy"] if mode == "yoy" else False)
    out["validation"] = out["price_validation"].fillna(0).astype(int)
    out["cause"] = _causes(out)
    out = out.drop(columns=["price_validation", "churn_coc", "churn_yoy"])
    num = out.select_dtypes("number").columns
    out[num] = out[num].round(6)
    return out.replace({np.nan: None})


def load_demo() -> Dataset:
    files = {p.stem: p.read_bytes() for p in DEMO_DIR.glob("*.csv")}
    rows = run_model(read_model_inputs(files))
    return Dataset(rows, source="Demo: soft drinks (made up)", is_demo=True, model_run=True)


def load_upload(name: str, raw: bytes) -> Dataset:
    if name.lower().endswith(".zip"):
        rows = run_model(read_model_inputs(files_from_zip(raw)))
        return Dataset(rows, source=name, is_demo=False, model_run=True)
    if name.lower().endswith(".csv"):
        return Dataset(parse_rows(raw), source=name, is_demo=False, model_run=False)
    raise DataError("Upload a .zip of the model input CSVs, or one engine-ready .csv.")


def template_zip() -> bytes:
    """A small, self-consistent slice of the demo inputs (a few keys and everything they need), as a starting point."""
    t = {n: pd.read_csv(DEMO_DIR / f"{n}.csv", dtype=str, keep_default_na=False) for n in pipeline.INPUTS}
    k = t["keys"]
    cm = k["key"].isin(set(t["cost_model_index"]["key"]))
    pick = pd.concat([k[cm].groupby("category").head(2), k[~cm].head(2)])
    keys = set(pick["key"])
    emb = set(embedded_key(pick))
    for n, df in t.items():
        if "key" in df.columns:
            t[n] = df[df["key"].isin(keys)]
        elif n == "embedded_exposure":
            t[n] = df[df["embedded_key"].isin(emb)]
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as z:
        for name, df in t.items():
            z.writestr(f"{name}.csv", df.to_csv(index=False))
        for name, cols in pipeline.OPTIONAL.items():       # optional tables: headers only
            z.writestr(f"{name}.csv", ",".join(cols) + "\\n")
    return buf.getvalue()
`,u=`"""Planning workspace: the input tables of every cycle, the cycle workflow, file loads with checks and preview,
planner edits, and an audit log.

Storage sits behind \`Store\`, so the files used now (FileStore) can be swapped for PostgreSQL without touching
the rules here. MemoryStore keeps everything in memory (tests, and the browser demo).

Who is acting comes in as (user, role). There is no sign-in yet, so the role is trusted as given.
"""

from __future__ import annotations

import io
import functools
import json
import threading
from contextlib import contextmanager
import re
import uuid
from datetime import datetime
from pathlib import Path

import pandas as pd

from app import results, service
from engine import pipeline

# ---------- cycle workflow ----------

# Roles are kept in the code for when sign-in arrives, but not enforced for now (the owner's choice, Dec 2026).
ENFORCE_ROLES = False

STATES = ["open", "locked", "closed"]
STATE_LABEL = {"open": "Open", "locked": "Locked", "closed": "Closed"}
# Stores written before the workflow was simplified hold the old seven stages; they read as these.
OLD_STATES = {"setup": "open", "loading": "open", "calculated": "open", "buyer_input": "open", "validation": "open"}
# action: (from state, to state, roles, label)
ACTIONS = {
    "lock": ("open", "locked", {"fpa"}, "Lock the cycle"),
    "unlock": ("locked", "open", {"fpa"}, "Unlock"),
    "close": ("locked", "closed", {"fpa"}, "Close and freeze"),
}
RUN_STATES = {"open", "locked", "closed"}   # calculated once a cycle has its data (see _ready)

ROLES = {"admin": "Model owner", "data": "Data integration", "analyst": "Commodity analyst", "buyer": "Buyer",
         "fpa": "FP&A", "viewer": "Viewer"}

# ---------- tables ----------
# kind: master (all year), transaction (loaded each cycle), planner (typed in during buyer input), parameter
T = dict
TABLES: dict[str, dict] = {
    "keys": T(label="Material keys and attributes", kind="master", owners={"admin"}, nk=["key"]),
    "currencies": T(label="Currencies", kind="master", owners={"admin"}, nk=["currency"]),
    "gli_parameters": T(label="GLI Top/Tail cut-off by category", kind="master", owners={"admin"}, nk=["category"]),
    "validation_limits": T(label="Price validation limits", kind="master", owners={"admin"}, nk=["table", "country", "group"]),
    "deviation_bands": T(label="Code churn deviation bands", kind="master", owners={"admin"}, nk=["category"]),
    "snapshot_first_cycle": T(label="Opening snapshot (first cycle)", kind="master", owners={"admin"}, nk=["key", "quarter"]),
    "actuals": T(label="Actual purchases", kind="transaction", owners={"data"}, nk=["key", "quarter"]),
    "forecast_volume": T(label="Forecast volume", kind="transaction", owners={"data"}, nk=["cycle", "key", "quarter"]),
    "fx": T(label="FX rates", kind="transaction", owners={"data"}, nk=["cycle", "currency", "quarter"]),
    "cpe_prices": T(label="Contract prices (CPE)", kind="transaction", owners={"buyer", "data"}, nk=["cycle", "key", "quarter"]),
    "cost_model_index": T(label="Cost model index", kind="transaction", owners={"analyst", "data"}, nk=["cycle", "key", "quarter"]),
    "embedded_exposure": T(label="Embedded currency exposure", kind="transaction", owners={"analyst"}, nk=["cycle", "embedded_key", "currency", "quarter"]),
    "overrides": T(label="Override prices", kind="planner", owners={"buyer"}, nk=["cycle", "key", "quarter"]),
    "gli_overrides": T(label="GLI class overrides", kind="planner", owners={"buyer"}, nk=["cycle", "country", "material_code"]),
    "cycles": T(label="Cycle settings", kind="parameter", owners={"fpa"}, nk=["cycle"]),
}
COLUMNS = {**pipeline.INPUTS, **pipeline.OPTIONAL}
# when each kind of cycle-scoped table may change, by the cycle's state
OPEN_FOR = {"transaction": {"open"}, "planner": {"open"}, "parameter": {"open"}}
# per-cycle tables a cycle needs before it can be calculated
REQUIRED_FOR_RUN = ["forecast_volume", "fx", "cost_model_index", "embedded_exposure"]
# what a cycle needs on the Data screen (the first two to be calculated at all)
MASTER_READY = [("forecast_volume", "Forecast volume"), ("fx", "Exchange rates"), ("cpe_prices", "CPE prices")]
# Cost models are not built for now: their result comes in as the cost model index. Workspaces saved before that hold
# these tables; they are ignored.
RETIRED = {"models", "model_feedstocks", "model_conversion", "commodities", "commodity_prices", "conversion_cost",
           "price_index", "commodity_buyer_input", "index_overrides"}

NUMERIC = set(pipeline.NUMERIC)
BOOLEAN = {"heavy", "consider_gli_code_churn", "snapshot_only", "apply_price_validation", "model_logic",
           "applicable", "gli_excluded"}
Q_RX = re.compile(r"^(?:FY)?\\d{2,4}-?Q[1-4]$", re.I)
M_RX = re.compile(r"^\\d{4}-\\d{2}$")


class Denied(PermissionError):
    pass


def now() -> str:
    return datetime.now().isoformat(timespec="seconds")


# ---------- storage ----------

class MemoryStore:
    def __init__(self):
        self.tables: dict[str, str] = {}
        self.docs: dict[str, object] = {}
        self.logs: dict[str, list[dict]] = {}

    def clear(self) -> None:
        self.__init__()

    @contextmanager
    def atomic(self):
        yield

    def read_tables(self) -> dict[str, pd.DataFrame]:
        return {n: _parse(t) for n, t in self.tables.items()}

    def write_table(self, name: str, df: pd.DataFrame) -> None:
        self.tables[name] = df.to_csv(index=False)

    def read_doc(self, name: str, default):
        return json.loads(json.dumps(self.docs.get(name, default)))

    def write_doc(self, name: str, obj) -> None:
        self.docs[name] = json.loads(json.dumps(obj))

    def append(self, name: str, rec: dict) -> None:
        self.logs.setdefault(name, []).append(rec)

    def read_log(self, name: str) -> list[dict]:
        return list(self.logs.get(name, []))


class FileStore(MemoryStore):
    """One folder: tables/<name>.csv, <doc>.json and <log>.jsonl."""

    def __init__(self, root: Path):
        super().__init__()
        self.root = Path(root)
        (self.root / "tables").mkdir(parents=True, exist_ok=True)
        for p in (self.root / "tables").glob("*.csv"):
            self.tables[p.stem] = p.read_text(encoding="utf-8")
        for p in self.root.glob("*.json"):
            self.docs[p.stem] = json.loads(p.read_text(encoding="utf-8"))
        for p in self.root.glob("*.jsonl"):
            self.logs[p.stem] = [json.loads(x) for x in p.read_text(encoding="utf-8").splitlines() if x.strip()]

    def clear(self) -> None:
        # only this store's own files: the folder also holds the Data screen's database (master.sqlite)
        import shutil
        shutil.rmtree(self.root / "tables", ignore_errors=True)
        for p in [*self.root.glob("*.json"), *self.root.glob("*.jsonl")]:
            p.unlink(missing_ok=True)
        self.__init__(self.root)

    def write_table(self, name, df):
        super().write_table(name, df)
        (self.root / "tables" / f"{name}.csv").write_text(self.tables[name], encoding="utf-8")

    def write_doc(self, name, obj):
        super().write_doc(name, obj)
        (self.root / f"{name}.json").write_text(json.dumps(obj, indent=1), encoding="utf-8")

    def append(self, name, rec):
        super().append(name, rec)
        with open(self.root / f"{name}.jsonl", "a", encoding="utf-8") as f:
            f.write(json.dumps(rec) + "\\n")


def _parse(text: str | bytes) -> pd.DataFrame:
    raw = text.encode() if isinstance(text, str) else text
    df = pd.read_csv(io.BytesIO(raw), dtype=str, keep_default_na=False, encoding="utf-8-sig")
    df.columns = [c.strip().lower() for c in df.columns]
    return df.apply(lambda s: s.str.strip())


def _same(a: str, b: str) -> bool:
    if a == b:
        return True
    try:
        return abs(float(a) - float(b)) < 1e-9
    except ValueError:
        return a.strip().lower() == b.strip().lower()


# ---------- the workspace ----------

def _action(fn):
    """A change to the workspace: one at a time (several people may save at once), and saved all-or-nothing."""
    @functools.wraps(fn)
    def run(self, *a, **kw):
        with self._lock:
            try:
                with self.store.atomic():
                    return fn(self, *a, **kw)
            except (Denied, service.DataError):
                raise
            except Exception:
                # an unexpected failure (for example the database went away): drop what is in memory, re-read storage
                self.tables = self._read()
                self._invalidate()
                raise
    return run


class Workspace:
    def __init__(self, store: MemoryStore, seed_files: dict[str, bytes] | None = None, source: str | None = None,
                 seed_state: dict | None = None, master=None):
        """An empty store is seeded from \`seed_files\` (table name -> CSV bytes), or from the made-up demo data.
        \`master\` (a callable returning the Data screen's MasterDB) makes the calculation run on the Data screen's tables
        once a cycle there has forecast volume and rates (app/from_master.py); until then it runs on these tables."""
        self.store = store
        self.pending: dict[str, dict] = {}
        self._ds: service.Dataset | None = None
        self._master = master
        self._mstamp: tuple | None = None
        self._mtables: dict[str, pd.DataFrame] | None = None
        self._lock = threading.RLock()        # changes: one at a time
        # The calculation has its own locks, so screens that only need the cycle list or settings never wait for a
        # recalculation (one takes minutes on a large data set).
        self._mlock = threading.RLock()       # building the calculation's inputs from the Data screen
        self._calc_lock = threading.Lock()    # one calculation at a time (time and memory)
        self._bg_lock = threading.Lock()
        self._bg: threading.Thread | None = None
        self._gen = 0                         # goes up whenever the inputs change
        self._ds_gen = -1                     # the inputs the last finished result was calculated from
        self.saved: results.Saved | None = None   # results kept on disk between restarts (set by the app, not in tests)
        self._tried_saved = False
        self._saved_lock = threading.Lock()
        with store.atomic():
            self._seed(seed_files, source, seed_state)

    def _read(self) -> dict[str, pd.DataFrame]:
        t = self.store.read_tables()
        for n, cols in pipeline.OPTIONAL.items():
            t.setdefault(n, pd.DataFrame(columns=cols))
        return t

    def _seed(self, seed_files, source, seed_state) -> None:
        store = self.store
        if not store.tables:
            demo = seed_files is None
            files = seed_files if seed_files is not None else {p.stem: p.read_bytes() for p in service.DEMO_DIR.glob("*.csv")}
            service.read_model_inputs(files)                       # refuse an incomplete set with a clear message
            for n, raw in sorted(files.items()):
                if n in TABLES:
                    store.write_table(n, _parse(raw))
            store.write_doc("meta", {"source": source or ("Demo: soft drinks (made up)" if demo else "Uploaded inputs"),
                                     "is_demo": demo, "created": now()})
        self.tables = self._read()
        # A workspace from an older version: add the new tables and never delete anything (a reset once wiped a user's
        # loaded data). A demo workspace gets the demo's rows for the new table, an own workspace an empty table.
        missing = [n for n in pipeline.INPUTS if n not in self.tables]
        demo = store.read_doc("meta", {}).get("is_demo")
        for n in missing:
            f = service.DEMO_DIR / f"{n}.csv"
            df = _parse(f.read_bytes()) if demo and f.exists() else pd.DataFrame(columns=pipeline.INPUTS[n])
            store.write_table(n, df)
            self.tables[n] = df
        if not store.read_doc("cycle_state", {}):
            cyc = list(self.tables["cycles"]["cycle"])
            st = seed_state or {c: ("open" if c == cyc[-1] else "closed") for c in cyc}
            store.write_doc("cycle_state", {c: {"state": s, "history": [{"time": now(), "user": "system", "to": s}]}
                                            for c, s in st.items()})

    # ----- helpers -----
    @property
    def cycle_state(self) -> dict:
        cs = self.store.read_doc(self._doc("cycle_state"), {})
        for c in cs.values():                         # stages saved before the workflow was simplified
            c["state"] = OLD_STATES.get(c["state"], c["state"])
            for h in c.get("history", []):
                h["to"] = OLD_STATES.get(h.get("to"), h.get("to"))
        return cs

    def state_of(self, cycle: str) -> str:
        s = self.cycle_state.get(cycle)
        if not s:
            raise service.DataError(f"Unknown cycle '{cycle}'.")
        return s["state"]

    def _set_state(self, cycle: str, to: str, user: str, note: str = "") -> None:
        cs = self.cycle_state
        cs.setdefault(cycle, {"state": to, "history": []})
        cs[cycle]["state"] = to
        cs[cycle]["history"].append({"time": now(), "user": user, "to": to, **({"note": note} if note else {})})
        self.store.write_doc(self._doc("cycle_state"), cs)

    def _audit(self, user: str, role: str, action: str, **kw) -> None:
        self.store.append("audit", {"time": now(), "user": user, "role": role, "action": action, **kw})

    def _save(self, name: str, df: pd.DataFrame) -> None:
        df = df.reset_index(drop=True)
        self.tables[name] = df
        self.store.write_table(name, df)
        self._mstamp = None
        self._invalidate()

    def _invalidate(self) -> None:
        """The inputs changed: the last result is out of date (it is still shown while the new one is calculated)."""
        self._gen += 1

    def _check_role(self, role: str, owners: set[str]) -> None:
        if not ENFORCE_ROLES:          # roles are switched off until there is a sign-in; everyone may do everything
            return
        if role not in ROLES:
            raise Denied(f"Unknown role '{role}'.")
        if role != "admin" and role not in owners:
            names = ", ".join(sorted(ROLES[o] for o in owners | {"admin"}))
            raise Denied(f"Your role ({ROLES[role]}) can't do this. Allowed: {names}.")

    def _check_open(self, name: str, cycles: set[str]) -> None:
        kind = TABLES[name]["kind"]
        if kind not in OPEN_FOR:
            return
        for c in sorted(cycles):
            st = self.cycle_state.get(c, {}).get("state")
            if st is None:
                raise service.DataError(f"Cycle '{c}' doesn't exist.")
            if st not in OPEN_FOR[kind]:
                need = " or ".join(STATE_LABEL[s] for s in STATES if s in OPEN_FOR[kind])
                raise Denied(f"{TABLES[name]['label']} for {c} can't change now: the cycle is {STATE_LABEL[st]}. "
                             f"It must be {need}.")

    # ----- model run -----
    def model_tables(self) -> dict[str, pd.DataFrame]:
        """What the calculation reads: the Data screen's tables when a cycle there can be calculated, else this
        workspace's own tables (the demo). Rebuilt whenever the Data screen or an override changes."""
        if self._master is None:
            return self.tables
        from app import from_master
        try:
            db = self._master()
            st = from_master.stamp(db)
        except Exception:  # noqa: BLE001  (no Data screen database)
            return self.tables
        with self._mlock:
            if st != self._mstamp:
                self._mtables = from_master.build(db, {n: self.tables[n] for n in from_master.SETTINGS})
                self._mstamp = st
                self._invalidate()
                if self._mtables is not None:
                    self._add_states([c for c in self._mtables["cycles"]["cycle"]])
        return self._mtables if self._mtables is not None else self.tables

    @property
    def on_master(self) -> bool:
        return self.model_tables() is not self.tables

    def _doc(self, name: str) -> str:
        """Cycle states and frozen numbers are kept apart for the Data screen's cycles and the demo's (names can match)."""
        return f"{name}_md" if self.on_master else name

    def _add_states(self, cycles: list[str]) -> None:
        """Cycles first seen on the Data screen start open. Locking is hidden for now (owner), so cycles the app itself
        locked on first sight (earlier versions did that) are opened again; a lock someone chose stays."""
        cs = self.store.read_doc("cycle_state_md", {})
        changed = False
        for c in cycles:
            h = cs.get(c, {}).get("history", [])
            if c not in cs or (cs[c].get("state") == "locked" and len(h) == 1 and h[0].get("user") == "system"):
                cs[c] = {"state": "open", "history": [{"time": now(), "user": "system", "to": "open", "note": "from the Data screen"}]}
                changed = True
        if changed:
            self.store.write_doc("cycle_state_md", cs)

    def dataset(self, wait: bool = True) -> service.Dataset:
        """The calculated figures. With wait=False (the screens) an out-of-date result is returned at once while the new
        one is calculated in the background; only the very first calculation is waited for. Changes use wait=True, so a
        change that breaks the calculation is refused."""
        if self._ds is None and not self._tried_saved and self.saved is not None:
            with self._saved_lock:       # after a restart: show the saved figures at once (checked against the inputs later)
                if not self._tried_saved:
                    d = self.saved.figures()
                    if d is not None and self._ds is None:
                        ds = service.Dataset(d["rows"], source=d.get("source", ""), is_demo=bool(d.get("is_demo")),
                                             model_run=True)
                        ds.fingerprint, ds.saved = d["fp"], self.saved
                        self._ds, self._ds_gen = ds, -1
                    self._tried_saved = True
        if not wait and self._ds is not None and self._ds_gen == -1:
            self._recalc_in_background()     # saved figures not checked yet: shown now, checked (and if needed recalculated)
            return self._ds
        self.model_tables()          # notices a Data screen load or a saved override
        ds = self._ds
        if ds is not None and self._ds_gen == self._gen:
            return ds
        if ds is not None and not wait:
            self._recalc_in_background()
            return ds
        return self._calculate()

    @property
    def updating(self) -> bool:
        """True while the figures shown are older than the data (a recalculation is running or due)."""
        return self._ds is not None and self._ds_gen != self._gen

    def _calculate(self) -> service.Dataset:
        with self._calc_lock:
            t = self.model_tables()
            gen = self._gen
            if self._ds is not None and self._ds_gen == gen:     # done meanwhile by another request
                return self._ds
            files = self._model_files(t)
            fp = results.fingerprint(files, self._fp_extra(t))
            if self._ds is not None and getattr(self._ds, "fingerprint", None) == fp:   # the saved figures are still right
                self._ds_gen = gen
                return self._ds
            ds = self._run(tables=t, files=files)
            ds.fingerprint, ds.saved = fp, self.saved
            self._ds, self._ds_gen = ds, gen    # a change made during the run leaves it out of date: recalculated next time
            if self.saved is not None:
                self.saved.save_figures(fp, ds.rows, ds.source, ds.is_demo)
            return ds

    def _fp_extra(self, t) -> str:
        """What else the figures depend on: frozen cycles, and the Data screen's state (buyers)."""
        extra = json.dumps(self.store.read_doc(self._doc("frozen"), {}), sort_keys=True)
        if t is not self.tables and self._master is not None:
            from app import from_master
            extra += repr(from_master.stamp(self._master()))
        return extra

    def _model_files(self, src: dict, extra: str | None = None) -> dict[str, bytes]:
        cs = self.cycle_state
        run = [c for c in src["cycles"]["cycle"] if (cs.get(c, {}).get("state") in RUN_STATES and self._ready(c))
               or c == extra]
        t = {n: df for n, df in src.items() if n in COLUMNS and n != "approvals"}   # no approvals in the model
        t["cycles"] = t["cycles"][t["cycles"]["cycle"].isin(run)]
        return {n: df.to_csv(index=False).encode() for n, df in t.items()}

    def _recalc_in_background(self) -> None:
        with self._bg_lock:
            if self._bg is not None and self._bg.is_alive():
                return

            def run():
                try:
                    old = self._ds
                    new = self._calculate()
                    if old is not None and new is not old:   # the comparisons the screens used, ready before they ask again
                        for key in list(getattr(old, "used", []))[-4:]:
                            if key[1] in new.cycles and (key[2] is None or key[2] in new.cycles):
                                new.frame(*key)
                except Exception as e:  # noqa: BLE001  (the previous figures stay; the next change shows the error)
                    print(f"recalculation failed: {e}", flush=True)
            self._bg = threading.Thread(target=run, daemon=True, name="recalculation")
            self._bg.start()

    def _run(self, extra: str | None = None, tables: dict | None = None, files: dict | None = None) -> service.Dataset:
        src = tables if tables is not None else self.model_tables()
        rows = results.calculate(files if files is not None else self._model_files(src, extra))
        # closed cycles show their frozen numbers, not a recalculation
        frozen = self.store.read_doc(self._doc("frozen"), {})
        keep = [rows[~rows["cycle"].isin(frozen)]]
        for c, csv in frozen.items():
            if c in set(rows["cycle"]):
                f = pd.read_csv(io.StringIO(csv), dtype={k: str for k in ["cycle", "key", "quarter", *service.ATTRS]})
                keep.append(f)
        rows = pd.concat(keep, ignore_index=True)
        m = self.store.read_doc("meta", {})
        if src is not self.tables:
            from app import from_master
            rows = rows[rows["cycle"].astype(str) != from_master.OPENING].reset_index(drop=True)   # made up: not shown
            try:                                 # who buys each key: screens can be limited to one buyer's keys
                b = rows["key"].astype(str).map(from_master.buyers(self._master())).astype(object)
                rows["buyer"] = b.where(b.notna(), "Unassigned").astype("category")
            except Exception:  # noqa: BLE001
                pass
            return service.Dataset(rows, source="Data screen", is_demo=False, model_run=True)
        return service.Dataset(rows, source=m.get("source", "Planning workspace"), is_demo=bool(m.get("is_demo")),
                               model_run=True)

    # ----- reads -----
    def info(self) -> dict:
        t = self.model_tables()
        cs = self.cycle_state
        cyc = t["cycles"]
        need = MASTER_READY if t is not self.tables else [(n, TABLES[n]["label"]) for n in REQUIRED_FOR_RUN]
        out = []
        for _, r in cyc.iterrows():
            c = r["cycle"]
            s = cs.get(c, {"state": "open", "history": []})
            out.append({
                "cycle": c, "state": s["state"], "label": STATE_LABEL[s["state"]], "history": s["history"][-12:],
                "settings": {k: r[k] for k in cyc.columns if k != "cycle"},
                "readiness": [{"table": n, "label": label, "rows": int((t[n]["cycle"] == c).sum())} for n, label in need],
                "actions": [{"id": a, "label": v[3], "roles": sorted(v[2] | {"admin"})}
                            for a, v in ACTIONS.items() if v[0] == s["state"]],
                "frozen": c in self.store.read_doc(self._doc("frozen"), {}),
                "snapshot_only": str(r.get("snapshot_only", "")).lower() == "true",
            })
        return {"cycles": out, "states": [{"id": s, "label": STATE_LABEL[s]} for s in STATES], "roles": ROLES,
                "open_for": {k: sorted(v) for k, v in OPEN_FOR.items()}}

    def table_list(self) -> list[dict]:
        loads = {}
        for rec in self.store.read_log("audit"):
            if rec["action"] in ("load", "edit", "add_row", "delete_row"):
                loads[rec.get("table")] = {"time": rec["time"], "user": rec["user"], "action": rec["action"]}
        return [{"name": n, **{k: v for k, v in m.items() if k != "owners"}, "owners": sorted(m["owners"] | {"admin"}),
                 "rows": int(len(self.tables.get(n, []))), "columns": COLUMNS[n],
                 "cycle_scoped": "cycle" in COLUMNS[n] and n != "cycles", "last_change": loads.get(n)}
                for n, m in TABLES.items()]

    def table_rows(self, name: str, cycle: str | None = None, limit: int = 5000) -> dict:
        df = self._table(name)
        if cycle and "cycle" in df.columns and name != "cycles":
            df = df[df["cycle"] == cycle]
        return {"name": name, "columns": list(df.columns), "total": int(len(df)),
                "rows": df.head(limit).to_dict(orient="records")}

    def _table(self, name: str) -> pd.DataFrame:
        if name not in TABLES:
            raise service.DataError(f"Unknown table '{name}'.")
        return self.tables[name]

    def audit(self, limit: int = 500, table: str | None = None, cycle: str | None = None) -> list[dict]:
        recs = self.store.read_log("audit")
        recs = [r for r in recs if (not table or r.get("table") == table) and (not cycle or r.get("cycle") == cycle)]
        return recs[::-1][:limit]

    # ----- file loads: check, preview, accept -----
    def preview(self, name: str, filename: str, raw: bytes, user: str, role: str) -> dict:
        self._table(name)
        self._check_role(role, TABLES[name]["owners"])
        errors: list[str] = []
        try:
            new = _parse(raw)
        except Exception as e:  # noqa: BLE001
            raise service.DataError(f"{filename}: could not read as CSV ({e}).") from e
        cols, nk = COLUMNS[name], TABLES[name]["nk"]
        missing = [c for c in cols if c not in new.columns]
        if missing:
            raise service.DataError(f"{filename} is missing columns: {', '.join(missing)}.")
        extra = [c for c in new.columns if c not in cols and c not in self.tables[name].columns]
        new = new[[c for c in new.columns if c not in extra]]
        if new.empty:
            raise service.DataError(f"{filename} has a header but no rows.")
        errors += self._row_errors(name, new)
        dup = new.duplicated(nk, keep=False)
        if dup.any():
            i = int(dup.idxmax())
            errors.append(f"Row {i + 2}: {sum(dup)} rows repeat the same {' × '.join(nk)} (e.g. {' · '.join(new.loc[i, nk])}).")
        scope_cycles = set(new["cycle"]) if "cycle" in new.columns and name != "cycles" else set()
        try:
            self._check_open(name, scope_cycles)
        except (Denied, service.DataError) as e:
            errors.append(str(e))

        cur = self.tables[name]
        in_scope = cur[cur["cycle"].isin(scope_cycles)] if scope_cycles else cur
        diff = _diff(in_scope, new, nk)
        pid = uuid.uuid4().hex[:12]
        self.pending[pid] = {"name": name, "new": new, "scope_cycles": sorted(scope_cycles), "filename": filename,
                             "user": user, "errors": errors, "counts": diff["counts"]}
        return {"id": pid, "table": name, "label": TABLES[name]["label"], "filename": filename,
                "scope": (f"Replaces {name} rows for {', '.join(sorted(scope_cycles))}" if scope_cycles
                          else f"Replaces the whole {name} table"),
                "ignored_columns": extra, "errors": errors[:50], "error_count": len(errors), **diff}

    def _row_errors(self, name: str, df: pd.DataFrame) -> list[str]:
        errs: list[str] = []

        def flag(mask: pd.Series, msg: str):
            if mask.any():
                i = int(mask.idxmax())
                errs.append(f"Row {i + 2}: {msg} ({int(mask.sum())} row{'s' if mask.sum() > 1 else ''}).")

        for c in df.columns:
            v = df[c]
            if c in NUMERIC:
                bad = (v != "") & pd.to_numeric(v, errors="coerce").isna()
                flag(bad, f"'{c}' is not a number: '{v[bad].iloc[0]}'" if bad.any() else "")
            elif c in BOOLEAN:
                flag(~v.str.lower().isin(["true", "false", "1", "0", "yes", "no", ""]), f"'{c}' must be True or False")
            elif c == "quarter":
                flag(~v.str.match(Q_RX), "quarter must look like FY26-Q1")
            elif c in ("month", "cycle_month"):
                flag(~v.str.match(M_RX), f"'{c}' must look like 2026-10")
        if "key" in df.columns and name not in ("keys",):
            flag(~df["key"].isin(set(self.tables["keys"]["key"])), "key not in the material keys table")
        if "cycle" in df.columns and name != "cycles":
            flag(~df["cycle"].isin(set(self.tables["cycles"]["cycle"])), "cycle not set up yet")
        if "currency" in df.columns and name in ("fx",):
            flag(~df["currency"].isin(set(self.tables["currencies"]["currency"])), "currency not in the currencies table")
        return errs

    @_action
    def accept(self, pid: str, user: str, role: str) -> dict:
        p = self.pending.pop(pid, None)
        if p is None:
            raise service.DataError("This preview has expired. Load the file again.")
        name = p["name"]
        self._check_role(role, TABLES[name]["owners"])
        if p["errors"]:
            raise service.DataError(f"The file has {len(p['errors'])} problem(s). Fix them and load it again.")
        self._check_open(name, set(p["scope_cycles"]))
        cur = self.tables[name]
        keep = cur[~cur["cycle"].isin(p["scope_cycles"])] if p["scope_cycles"] else cur.iloc[0:0]
        new = p["new"].reindex(columns=list(dict.fromkeys([*cur.columns, *p["new"].columns])), fill_value="")
        merged = pd.concat([keep.reindex(columns=new.columns, fill_value=""), new], ignore_index=True)
        before = self.tables[name]
        self._save(name, merged)
        try:
            self._recalc_check()
        except service.DataError:
            self._save(name, before)
            raise
        self._audit(user, role, "load", table=name, cycle=", ".join(p["scope_cycles"]) or None,
                    detail=f"{p['filename']}: {p['counts']['added']} added, {p['counts']['changed']} changed, "
                           f"{p['counts']['removed']} removed")
        return {"ok": True, "counts": p["counts"]}

    def discard(self, pid: str) -> None:
        self.pending.pop(pid, None)

    def _recalc_check(self) -> None:
        """Recalculate now so a change that breaks the model is refused, not stored."""
        self._invalidate()
        self.dataset()

    # ----- planner edits -----
    def upsert(self, name: str, row: dict, reason: str, user: str, role: str) -> dict:
        return self.upsert_many(name, [row], reason, user, role)

    @_action
    def upsert_many(self, name: str, rows: list[dict], reason: str, user: str, role: str) -> dict:
        """Add or change rows (matched on the table's natural key); one recalculation for the whole batch."""
        df = self._table(name)
        self._check_role(role, TABLES[name]["owners"])
        if not reason.strip():
            raise service.DataError("Give a reason for the change.")
        nk = TABLES[name]["nk"]
        new, logs = df.copy(), []
        for row in rows:
            row = {k: str(v).strip() for k, v in row.items() if k in df.columns or k in COLUMNS[name]}
            miss = [k for k in nk if not row.get(k)]
            if miss:
                raise service.DataError(f"Missing {', '.join(miss)}.")
            one = pd.DataFrame([{c: row.get(c, "") for c in new.columns}])
            errs = self._row_errors(name, one)
            if errs:
                raise service.DataError(f"{' · '.join(row[k] for k in nk)}: " + errs[0].replace("Row 2: ", "").replace(" (1 row)", ""))
            if "cycle" in nk:
                self._check_open(name, {row["cycle"]})
            hit = (new[nk] == pd.Series({k: row[k] for k in nk})).all(axis=1)
            old = new[hit].iloc[0].to_dict() if hit.any() else None
            if old:
                changes = {c: {"old": old.get(c), "new": row[c]} for c in row if c not in nk and not _same(str(old.get(c, "")), row[c])}
                if not changes:
                    continue
                for c, v in row.items():
                    new.loc[hit, c] = v
            else:
                changes = {c: {"old": None, "new": row[c]} for c in row if c not in nk}
                new = pd.concat([new, one], ignore_index=True)
            logs.append(dict(action="edit" if old else "add_row", table=name, cycle=row.get("cycle"),
                             row={k: row[k] for k in nk}, changes=changes, reason=reason.strip()))
        if not logs:
            return {"ok": True, "changed": 0}
        self._save(name, new)
        try:
            self._recalc_check()
        except service.DataError:
            self._save(name, df)
            raise
        for rec in logs:
            self._audit(user, role, **rec)
        return {"ok": True, "changed": len(logs)}

    @_action
    def delete_row(self, name: str, match: dict, reason: str, user: str, role: str) -> dict:
        df = self._table(name)
        self._check_role(role, TABLES[name]["owners"])
        if not reason.strip():
            raise service.DataError("Give a reason for the change.")
        nk = TABLES[name]["nk"]
        if "cycle" in nk:
            self._check_open(name, {str(match.get("cycle", ""))})
        hit = (df[nk] == pd.Series({k: str(match.get(k, "")) for k in nk})).all(axis=1)
        if not hit.any():
            raise service.DataError("That row doesn't exist.")
        old = df[hit].iloc[0].to_dict()
        self._save(name, df[~hit])
        self._recalc_check()
        self._audit(user, role, "delete_row", table=name, cycle=match.get("cycle"), row={k: match[k] for k in nk},
                    changes={c: {"old": old[c], "new": None} for c in df.columns if c not in nk}, reason=reason.strip())
        return {"ok": True}

    # ----- price validation (Anaplan 04.02): outliers, read-only -----
    def _ready(self, cycle: str) -> bool:
        """A cycle is calculated once each per-cycle table it needs has rows for it (a snapshot-only cycle needs none)."""
        cyc = self.model_tables()["cycles"]
        so = cyc.loc[cyc["cycle"] == cycle, "snapshot_only"].astype(str).str.lower().eq("true")
        if so.any():
            return True
        return not self._missing(cycle)

    def _missing(self, cycle: str) -> list[str]:
        """Per-cycle tables with no rows for this cycle. A table that is empty in every cycle (e.g. no model uses a price
        index) is not needed."""
        t = self.model_tables()
        need = [n for n, _ in MASTER_READY[:2]] if t is not self.tables else REQUIRED_FOR_RUN
        return [n for n in need if len(t[n]) and not (t[n]["cycle"] == cycle).any()]

    def flags(self, cycle: str) -> dict:
        ds = self.dataset()
        r = ds.rows[ds.rows["cycle"] == cycle]
        f = r[(r["coc_outlier"]) | (r["nmci_outlier"])]
        lim = self.tables["validation_limits"]
        settings = self.model_tables()["cycles"].set_index("cycle")
        on = cycle in settings.index and str(settings.at[cycle, "apply_price_validation"]).lower() == "true"
        out = []
        for _, x in f.sort_values(["category", "key", "quarter"]).iterrows():
            fp = x["category"] == "Finished Products"            # limits by market (03.12), else by category (03.11)
            grp, tbl = (x.get("market", ""), "03.12") if fp else (x["category"], "03.11")
            L = lim[(lim["country"] == x["country"]) & (lim["group"] == grp)
                    & (lim["table"].map(lambda v: f"{float(v):05.2f}" if str(v).replace(".", "", 1).isdigit() else str(v)) == tbl)]
            l0 = L.iloc[0] if len(L) else None
            out.append({
                "key": x["key"], "quarter": x["quarter"], "material": x["material"], "category": x["category"],
                "country": x["country"], "supplier": x["supplier"], "price_source": x["price_source"],
                "forecast_price": float(x["forecast_price"]), "prev_price_oc": float(x["prev_price_oc"]),
                "coc_movement": float(x["coc_movement"]), "nmci": float(x["nmci_pre_validation"]),
                "coc_outlier": bool(x["coc_outlier"]), "nmci_outlier": bool(x["nmci_outlier"]),
                "coc_limit": [float(l0["coc_min"]), float(l0["coc_max"])] if l0 is not None else None,
                "nmci_limit": [float(l0["nmci_min"]), float(l0["nmci_max"])] if l0 is not None else None,
                "currency": x["org_currency"],
            })
        return {"cycle": cycle, "state": self.state_of(cycle), "validation_on": on, "flags": out}

    # ----- cycle actions -----
    @_action
    def act(self, cycle: str, action: str, user: str, role: str, note: str = "") -> dict:
        if action not in ACTIONS:
            raise service.DataError(f"Unknown action '{action}'.")
        frm, to, roles, label = ACTIONS[action]
        st = self.state_of(cycle)
        if st != frm:
            raise service.DataError(f"'{label}' needs the cycle to be {STATE_LABEL[frm]}; {cycle} is {STATE_LABEL[st]}.")
        self._check_role(role, roles)
        if action in ("lock", "close") and not self._ready(cycle):
            empty = [TABLES[n]["label"] for n in self._missing(cycle)]
            raise service.DataError(f"{cycle} has no data yet for: {', '.join(empty)}. Load those first.")
        if action == "close":
            ds = self.dataset()
            frozen = self.store.read_doc(self._doc("frozen"), {})
            frozen[cycle] = ds.rows[ds.rows["cycle"] == cycle].to_csv(index=False)
            self.store.write_doc(self._doc("frozen"), frozen)
        self._set_state(cycle, to, user, note)
        self._invalidate()
        self._audit(user, role, "cycle", cycle=cycle, detail=f"{label}: {STATE_LABEL[frm]} → {STATE_LABEL[to]}",
                    reason=note or None)
        return {"ok": True, "state": to}

    @_action
    def edit_settings(self, cycle: str, settings: dict, reason: str, user: str, role: str) -> dict:
        row = {"cycle": cycle, **settings}
        return self.upsert("cycles", row, reason, user, role)


def _diff(cur: pd.DataFrame, new: pd.DataFrame, nk: list[str]) -> dict:
    cols = [c for c in new.columns if c not in nk]
    a = cur.set_index(nk) if len(cur) else pd.DataFrame(columns=cols, index=pd.MultiIndex.from_arrays([[]] * len(nk), names=nk))
    b = new.drop_duplicates(nk).set_index(nk)
    ka, kb = set(a.index), set(b.index)
    added = [k for k in b.index if k not in ka]
    removed = [k for k in a.index if k not in kb]
    changed = []
    for k in b.index:
        if k in ka:
            ra, rb = a.loc[k], b.loc[k]
            if isinstance(ra, pd.DataFrame):
                ra = ra.iloc[0]
            d = {c: {"old": str(ra.get(c, "")), "new": str(rb[c])} for c in cols if not _same(str(ra.get(c, "")), str(rb[c]))}
            if d:
                changed.append((k, d))

    def key(k):
        return dict(zip(nk, k if isinstance(k, tuple) else (k,)))

    return {
        "counts": {"added": len(added), "changed": len(changed), "removed": len(removed),
                   "unchanged": len(kb & ka) - len(changed), "rows": int(len(new))},
        "key_columns": nk,
        "sample_added": [{**key(k), **{c: str(b.loc[k][c]) for c in cols}} for k in added[:20]],
        "sample_changed": [{"row": key(k), "changes": d} for k, d in changed[:30]],
        "sample_removed": [key(k) for k in removed[:20]],
    }
`,d=`"""Embedded currency factors (Anaplan 06.02 Embedded Exposure % -> 06.03 Embedded Exposure Factor), for one cycle.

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
`,f=`"""Forecast Engine (Anaplan 04.02): forecast price per key x quarter for one cycle.

Replicates the four steps documented in docs/anaplan_logic.md:
  1. price source   2. base price (Forecast Price RMPM)   3. index uplift (Final Net index)
  4. final forecast price (incl. embedded factor)
plus CC Volume. Price validation needs the COC NMCI, so it lives in engine/pipeline.py.

Pure function: DataFrames in, DataFrame out. Prices are in original (purchase) currency.

Input \`grid\`: one row per key x quarter of the cycle, every quarter present, with columns
    key, quarter, actualised, category, gli_tier, gli_status, has_cost_model (a cost model index is given), oc_eq_lc,
    actual_price_oc, latest4q_price_oc, cpe_price_oc, override_price_oc, wap_0503_oc, wap_1601_oc,
    final_index (the cost model index, given as data), emb_factor_coc, actual_volume, forecast_volume,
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
        pack_ok = (is_base & np.isin(src, [PCP, PQA])) | (is_base & top & (src == PCODE)) | \\
                  (is_base & tail & (src == PCWAP)) | (~is_base & (src == IDXPREQ))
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
`,p=`"""Exchange rates (Anaplan 00.05 Exchange Rate / Exchage Rate @ 5Key).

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

`,m=`"""GLI identification and Top/Tail classification (Anaplan 04.03, 04.04, 04.05, 03.01, 03.02), for one cycle.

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
`,h=`"""Cost impact engine: COC, YOY and QOQ impacts, replicating the Anaplan impact modules.

Source of the logic: the Anaplan model's impact modules (07.02 COC, 07.01 YOY, 07.03 QOQ),
as documented in docs/anaplan_logic.md. Anaplan behaviour is replicated exactly, including the
quirks listed in that document, so results can be matched to Anaplan line by line.

Sign convention (as in Anaplan): a POSITIVE impact is a SAVING (cost went down).
    base_spend - (price + volume) == current_spend      when no gating applies
    price == nmci + direct_fx + embedded_fx              always

Pure functions: DataFrames in, DataFrames out, no I/O.

Input: one row per cycle x key x quarter with these columns
    cycle            str    forecast cycle name
    key              str    the 5-key (any unique line identifier)
    currency         str    original currency (optional; FX for the comparison period is looked up
                            by currency x quarter, falling back to key x quarter if absent)
    quarter          str    'FY27-Q1' style label (also accepts '2027-Q1' / '2027Q1')
    actualised       bool   quarter is actualised in this cycle
    last_actualised  bool   the most recent actualised quarter
    actual_price     float  actual price, display currency (00.03)
    actual_volume    float  actual volume (00.03)
    actual_spend     float  actual spend, display currency (00.03)
    forecast_price   float  final forecast price, original currency (04.02)
    forecast_volume  float  forecast volume (00.04)
    display_fx       float  OC to EUR (00.05: End Rate to LC / AVG EUR[LC])
    fx               float  End Rate to LC (00.05 'Display Currency Exchange Rate.' for EUR), used for direct currency
    avg_eur_rate_lc  float  AVG EUR of the local currency (QOQ direct currency only)
    oc_eq_lc         bool   original currency equals local currency
    emb_factor_coc   float  06.03 COC embedded factor
    emb_factor_yoy   float  06.03 YOY embedded factor
    emb_factor_qoq   float  06.03 QOQ embedded factor
    price_validation int    1 = outlier without approval -> current price and spend set to 0
    churn_coc        bool   COC GLI code churn applies (flag on, not excluded, type COC, within deviation band)
    churn_yoy        bool   YOY GLI code churn applies (04.04 GLI Type - YOY, within deviation band)
    wap_price        float  weighted average price, display currency (16.01)
"""

from __future__ import annotations

import re

import numpy as np
import pandas as pd

IMPACTS = ["price", "volume", "direct_fx", "embedded_fx", "nmci"]
OUT_COLS = [
    "key", "quarter",
    "base_price", "base_volume", "base_spend",
    "cur_price", "cur_volume", "cur_spend",
    *IMPACTS, "unexplained", "excluded_spend",
]

_Q = re.compile(r"^(?:FY)?(\\d{2,4})-?Q([1-4])$", re.I)


def quarter_index(label: str) -> int:
    """Ordinal for a quarter label, so PREVIOUS and 'same quarter last year' are arithmetic."""
    m = _Q.match(str(label).strip())
    if not m:
        raise ValueError(f"Quarter label not understood: {label!r} (expected e.g. 'FY27-Q1')")
    return int(m.group(1)) * 4 + int(m.group(2)) - 1


def quarter_label(qi: int) -> str:
    return f"FY{qi // 4}-Q{qi % 4 + 1}"


def month_ord(m: str) -> int:
    """Month 'YYYY-MM' as an ordinal (months since year 2000)."""
    y, mm = str(m).split("-")[:2]
    return (int(y) % 100) * 12 + int(mm) - 1


def _num(s: pd.Series) -> np.ndarray:
    return pd.to_numeric(s, errors="coerce").fillna(0.0).to_numpy(dtype=float)


def _flag(s: pd.Series) -> np.ndarray:
    return s.fillna(False).astype(bool).to_numpy()


def _div(a: np.ndarray, b: np.ndarray) -> np.ndarray:
    out = np.zeros_like(a, dtype=float)
    np.divide(a, b, out=out, where=b != 0)
    return out


def current_values(rows: pd.DataFrame) -> pd.DataFrame:
    """Current price / volume / spend (display currency), shared by all three modules.

    Price  = 0 if Price Validation <> 0; actual price if actualised; else forecast price x display FX
    Volume = actual volume if actualised, else forecast volume (04.02 CC Volume; never zeroed)
    Spend  = 0 if Price Validation <> 0; actual spend if actualised; else volume x price
    \`excluded_spend\` keeps the spend a validated line would have had (not an Anaplan line item; for reporting).
    """
    df = rows.copy()
    act = _flag(df["actualised"])
    pv = _num(df["price_validation"]) != 0
    fp = _num(df["forecast_price"]) * _num(df["display_fx"])
    price = np.where(act, _num(df["actual_price"]), fp)
    df["cur_volume"] = np.where(act, _num(df["actual_volume"]), _num(df["forecast_volume"]))
    spend = np.where(act, _num(df["actual_spend"]), df["cur_volume"] * price)
    df["cur_price"] = np.where(pv, 0.0, price)
    df["cur_spend"] = np.where(pv, 0.0, spend)
    df["excluded_spend"] = np.where(pv, spend, 0.0)
    df["qi"] = df["quarter"].map(quarter_index)
    return df


def _fx_lookup(cur: pd.DataFrame, src: pd.DataFrame, shift: int, name: str) -> np.ndarray:
    """FX of the comparison period. FX belongs to a currency, so look it up by currency x quarter
    when a currency column exists (a new key in a known currency still gets its rate).
    Missing rate (start of the timeline) -> current rate, i.e. no FX movement."""
    by = "currency" if "currency" in cur.columns and "currency" in src.columns else "key"
    fx = src[[by, "qi", "fx"]].drop_duplicates([by, "qi"]).copy()
    fx["qi"] += shift
    m = cur[[by, "qi", "fx"]].merge(fx.rename(columns={"fx": name}), on=[by, "qi"], how="left")
    return np.where(m[name].isna(), _num(m["fx"]), _num(m[name]))


def _finish(df, pp, pv, ps, price, volume, direct, embedded) -> pd.DataFrame:
    """Price Validation <> 0 zeroes Price, Direct, Embedded and NMCI (not Volume: in every module the
    Volume impact is computed from the zeroed current spend/price instead)."""
    ok = _num(df["price_validation"]) == 0
    df["base_price"], df["base_volume"], df["base_spend"] = pp, pv, ps
    df["price"] = np.where(ok, price, 0.0)
    df["volume"] = volume
    df["direct_fx"] = np.where(ok, direct, 0.0)
    df["embedded_fx"] = np.where(ok, embedded, 0.0)
    df["nmci"] = df["price"] - (df["direct_fx"] + df["embedded_fx"])
    df["unexplained"] = df["base_spend"] - df["price"] - df["volume"] - df["cur_spend"]
    return df[OUT_COLS].sort_values(["key", "quarter"], key=lambda s: s.map(quarter_index) if s.name == "quarter" else s).reset_index(drop=True)


def plain(df: pd.DataFrame) -> pd.DataFrame:
    """Category columns (how the pipeline stores repeated text) back to plain text for the calculations."""
    cat = [c for c in df.columns if isinstance(df[c].dtype, pd.CategoricalDtype)]
    return df.astype({c: object for c in cat}) if cat else df


def coc(current: pd.DataFrame, previous: pd.DataFrame, *, pre_validation: bool = False) -> pd.DataFrame:
    """07.02 COC impact: current cycle vs previous cycle, same key and quarter.

    pre_validation=True gives the 'a' line items used by price validation (Forecast Pricea, NMCIa):
    no Price Validation, and the impact formulas without the code churn branch (the base price still
    uses the weighted-average price for churn keys, as Previous Cycle Price does)."""
    current = plain(current)
    previous = plain(previous)
    if pre_validation:
        current = current.assign(price_validation=0)
    cur = current_values(current)
    prv_all = current_values(previous.assign(price_validation=0))
    prv = prv_all[["key", "qi", "forecast_price", "display_fx", "cur_volume"]]
    prv = prv.rename(columns={"forecast_price": "snap_fp", "display_fx": "snap_dfx", "cur_volume": "snap_vol"})
    df = cur.merge(prv, on=["key", "qi"], how="left")
    df["prev_fx"] = _fx_lookup(cur, prv_all, 0, "prev_fx")

    act = _flag(df["actualised"])
    last = _flag(df["last_actualised"])
    churn_q = _flag(df["churn_coc"]) & ~act             # WAP base price and churn volume: forecast quarters only
    churn = np.zeros(len(df), bool) if pre_validation else churn_q
    use_snap = ~act | last                              # snapshot for last actualised + forecast quarters
    snap_price = _num(df["snap_fp"]) * _num(df["snap_dfx"])
    snap_vol = _num(df["snap_vol"])

    pp = np.where(churn_q, _num(df["wap_price"]), np.where(use_snap, snap_price, _num(df["actual_price"])))
    pv = np.where(use_snap, snap_vol, _num(df["actual_volume"]))
    ps = np.where(use_snap, pp * pv, _num(df["actual_spend"]))
    cp, cv, cs = df["cur_price"].to_numpy(), df["cur_volume"].to_numpy(), df["cur_spend"].to_numpy()

    gate = np.where(churn, (pp == 0) | (cp == 0), (ps == 0) | (cs == 0))
    price = np.where(gate, 0.0, (pp - cp) * cv)
    either_zero = (ps == 0) | (cs == 0)
    volume = np.where(churn, -cs - price, np.where(either_zero, ps - cs, (pv - cv) * pp))

    oc_lc = _flag(df["oc_eq_lc"])
    fx, prev_fx = _num(df["fx"]), _num(df["prev_fx"])
    direct = np.where(gate | oc_lc, 0.0, _div(cs, fx) * (prev_fx - fx))
    embedded = np.where(gate | ~oc_lc, 0.0, cs * _num(df["emb_factor_coc"]) * -1.0)

    return _finish(df, pp, pv, ps, price, volume, direct, embedded)


def yoy(cycle_rows: pd.DataFrame) -> pd.DataFrame:
    """07.01 YOY impact: each quarter vs the same quarter one year earlier, same cycle."""
    cycle_rows = plain(cycle_rows)
    cur = current_values(cycle_rows)
    py = cur[["key", "qi", "cur_price", "cur_volume", "cur_spend", "wap_price"]].copy()
    py["qi"] += 4
    py = py.rename(columns={"cur_price": "py_price", "cur_volume": "py_vol", "cur_spend": "py_spend", "wap_price": "py_wap"})
    df = cur.merge(py, on=["key", "qi"], how="left")
    df["py_fx"] = _fx_lookup(cur, cur, 4, "py_fx")

    churn = _flag(df["churn_yoy"])
    pyv, py_cp, py_cs = _num(df["py_vol"]), _num(df["py_price"]), _num(df["py_spend"])
    pp = np.where(churn, _num(df["py_wap"]), py_cp)
    ps = np.where(churn, pp * pyv, py_cs)
    cp, cv, cs = df["cur_price"].to_numpy(), df["cur_volume"].to_numpy(), df["cur_spend"].to_numpy()

    price = np.where(np.where(churn, (pp == 0) | (cp == 0), (ps == 0) | (cs == 0)), 0.0, (pp - cp) * cv)
    either_zero = (ps == 0) | (cs == 0)
    volume = np.where(churn, -(cs - price), np.where(either_zero, ps - cs, (pyv - cv) * pp))

    # currency gates look at the PY quarter's own current price / spend, not the churn (WAP) base
    fx_gate = np.where(churn, (py_cp == 0) | (cp == 0), (py_cs == 0) | (cs == 0))
    oc_lc = _flag(df["oc_eq_lc"])
    fx = _num(df["fx"])
    direct = np.where(fx_gate | oc_lc, 0.0, _div(cs, fx) * (_num(df["py_fx"]) - fx))
    embedded = np.where(fx_gate | ~oc_lc, 0.0, cs * _num(df["emb_factor_yoy"]))   # no -1 in 07.01

    return _finish(df, pp, pyv, ps, price, volume, direct, embedded)


def qoq(cycle_rows: pd.DataFrame) -> pd.DataFrame:
    """07.03 QOQ impact: each quarter vs PREVIOUS quarter, same cycle."""
    cycle_rows = plain(cycle_rows)
    cur = current_values(cycle_rows)
    pq = cur[["key", "qi", "cur_price", "cur_volume", "cur_spend"]].copy()
    pq["qi"] += 1
    pq = pq.rename(columns={"cur_price": "pq_price", "cur_volume": "pq_vol", "cur_spend": "pq_spend"})
    df = cur.merge(pq, on=["key", "qi"], how="left")
    df["pq_fx"] = _fx_lookup(cur, cur, 1, "pq_fx")

    pp, pv, ps = _num(df["pq_price"]), _num(df["pq_vol"]), _num(df["pq_spend"])
    cp, cv, cs = df["cur_price"].to_numpy(), df["cur_volume"].to_numpy(), df["cur_spend"].to_numpy()

    gate = (ps == 0) | (cs == 0)
    price = np.where(gate, 0.0, (pp - cp) * cv)
    volume = (pv - cv) * pp                              # no zero-spend fallback in 07.03

    oc_lc = _flag(df["oc_eq_lc"])
    fx = _num(df["fx"])
    cs_oc = _div(cs, _num(df["display_fx"]))             # current spend in original currency
    direct = np.where(gate | oc_lc, 0.0, _div(cs_oc * (_num(df["pq_fx"]) - fx), _num(df["avg_eur_rate_lc"])))
    embedded = np.where(gate | ~oc_lc, 0.0, cs_oc * _num(df["emb_factor_qoq"]) * _num(df["display_fx"]))   # x OC to EUR

    return _finish(df, pp, pv, ps, price, volume, direct, embedded)


def summarise(lines: pd.DataFrame) -> dict:
    """Totals and waterfall steps (saving-positive, as in Anaplan).

    Waterfall: Base spend, then each impact subtracted (a saving lowers cost), then
    'Unexplained' (code churn, new keys in QOQ, actual spend != price x volume),
    landing on Current spend. Price is not a step: it equals NMCI + Direct FX + Embedded FX.
    """
    t = {c: float(lines[c].sum()) for c in ["base_spend", "cur_spend", *IMPACTS, "unexplained"]}
    steps = [
        {"step": "Base", "value": t["base_spend"], "total": True},
        {"step": "Volume", "value": -t["volume"]},
        {"step": "NMCI", "value": -t["nmci"]},
        {"step": "Direct FX", "value": -t["direct_fx"]},
        {"step": "Embedded FX", "value": -t["embedded_fx"]},
        {"step": "Unexplained", "value": -t["unexplained"]},
        {"step": "Current", "value": t["cur_spend"], "total": True},
    ]
    return {"totals": t, "steps": steps}
`,g=`"""NMCI breakdown: splits the NMCI of each key x quarter into its causes, replicating the 'Feedstock Impacts'
line items of the Anaplan impact modules (07.02 COC, 07.01 YOY, 07.03 QOQ) and the factor modules behind them
(14.26 Index % at 5 Key, 14.27 Index cumulative factors, 14.28 Base Actualization Impact).

Sign convention as everywhere: positive = saving. Every part is gated by "base spend = 0 or current spend = 0 -> 0",
and Others = NMCI - the sum of the named parts, so the parts always add up to NMCI.

Index parts per key x quarter, given as data with the cost model index (table cost_model_index):
    fs       feedstock part     cc  conversion part     forex  currency part     final  the whole index
Cost models are not built in this app for now, so there is no gross / net / override split: a part that is not given
is 0, and whatever the parts do not explain lands in Others.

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
  Feedstock = CF_fs x ..;  Conversion = CF_cc x .. .

YOY (07.01), against the same quarter last year:
    Base Actualization = C1 + C2 + C3 + C4 (14.28): the gap between each of the last four quarters' price and the
        price the quarter before would have reached with the index and FX movement, carried forward to t:
        R(k) = (1 + Final Index[t-k]) x ERL[t-k] / ERL[t-k-1]   (ERL = End Rate to LC)
        C(m), a = t - m (m = 3, 2, 1, 0 for C1..C4): 0 if spend[a] = 0 (C1-C3);
            spend[a-1] <> 0:  (P[a-1] x R(m) - P[a]) x R(m-1) .. R(0) x V[t]
            else spend[a-2] <> 0:  (P[a-2] x R(m+1) x R(m) - P[a]) x R(m-1) .. R(0) x V[t];  else 0
    Feedstock / conversion / forex = -1 x PY price x Y[t] x Vc (forex minus Embedded)
        with Y = prod over t-3..t of (1 + this cycle's part) - 1.

QOQ (07.03), against the previous quarter:
    Actualization           t < BQ:  (Pq-1 - Pq) x Vq - Direct - Embedded
    Contract Actualization  t = BQ and CPE flag
    Feedstock = -Pq-1 x fs[t] x Vq;  Conversion = -Pq-1 x cc[t] x Vq;  Forex = -Pq-1 x forex[t] x Vq - Embedded

Pure functions: DataFrames in, DataFrame out.
"""

from __future__ import annotations

import numpy as np
import pandas as pd

from engine.impacts import plain, quarter_index

PARTS = ["actualization", "contract_actualization", "baseline", "base_actualization", "feedstock", "conversion", "forex",
         "others"]
COLS = [f"nmci_{p}" for p in PARTS]
IDX = ["idx_fs", "idx_cc", "idx_forex", "idx_final"]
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
    current = plain(current)
    previous = plain(previous)
    G, L, gate = _setup(lines, current)
    bq = _base_quarter(current)
    if bq is None:
        return _finish(G, L, gate, {}, lines)
    t = G.t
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
    pcf = _z(d <= 0, cum(pni))

    def cf(part: str, round1: bool = False) -> np.ndarray:
        v = cum(G.mat(previous, part)) - cum(G.mat(current, part))
        if round1:
            v = np.where(d == 1, np.round(v, 2), v)
        return _z((d <= 0) | (d > 5), v)

    vc = L["cur_volume"]
    base = vc * pc_f
    nmci_fx = (L["base_price"] - L["cur_price"]) * vc - L["direct_fx"] - L["embedded_fx"]
    at_bq = t == bq
    p = {}
    p["actualization"] = np.where(t < bq, nmci_fx, 0.0)
    p["contract_actualization"] = np.where(at_bq & flag, nmci_fx, 0.0)
    p["baseline"] = np.where((t > bq) | (at_bq & ~cpe_base), (pp_oc_f - pc_oc_f) * pcf * vc * G.mat(current, "oc_to_eur_prev"), 0.0)
    p["feedstock"] = _z(at_bq, cf("idx_fs") * base)
    p["conversion"] = _z(at_bq, cf("idx_cc", True) * base)
    p["forex"] = np.where(t > bq, cf("idx_forex") * base - L["embedded_fx"], 0.0)
    return _finish(G, L, gate, p, lines)


# ---------------------------------------------------------------- YOY (07.01) ----------------------------------------

def yoy(lines: pd.DataFrame, rows: pd.DataFrame) -> pd.DataFrame:
    """lines: impacts.yoy output. rows: the cycle's pipeline rows."""
    rows = plain(rows)
    G, L, gate = _setup(lines, rows)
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
        return ((1 + shift(x, 3)) * (1 + shift(x, 2)) * (1 + shift(x, 1)) * (1 + x) - 1)

    base = -1 * L["base_price"] * V
    p = {"base_actualization": C(3) + C(2) + C(1) + C(0)}
    p["feedstock"] = base * y("idx_fs")
    p["conversion"] = base * y("idx_cc")
    p["forex"] = base * y("idx_forex") - L["embedded_fx"]
    return _finish(G, L, gate, p, lines)


# ---------------------------------------------------------------- QOQ (07.03) ----------------------------------------

def qoq(lines: pd.DataFrame, rows: pd.DataFrame) -> pd.DataFrame:
    """lines: impacts.qoq output. rows: the cycle's pipeline rows."""
    rows = plain(rows)
    G, L, gate = _setup(lines, rows)
    bq = _base_quarter(rows)
    t = G.t
    flag = _cpe(G, rows, bq)[0] & (t == bq) if bq is not None else np.zeros_like(t, bool)
    bq = bq if bq is not None else 10**9
    pq, vq = L["base_price"], L["cur_volume"]
    nmci_fx = (pq - L["cur_price"]) * vq - L["direct_fx"] - L["embedded_fx"]
    ix = {c: G.mat(rows, c) for c in IDX}
    p = {}
    p["actualization"] = np.where((t < bq) & ~flag, nmci_fx, 0.0)
    p["contract_actualization"] = np.where((t == bq) & flag, nmci_fx, 0.0)
    p["feedstock"] = -pq * ix["idx_fs"] * vq
    p["conversion"] = -pq * ix["idx_cc"] * vq
    p["forex"] = -pq * ix["idx_forex"] * vq - L["embedded_fx"]
    return _finish(G, L, gate, p, lines)
`,_=`"""Full model run from raw data only: nothing is taken from Anaplan.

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
`,v=`"""Weighted-average prices (Anaplan 16.01 Weighted Average Price, 05.03 Avg Price at PAM 5 Key Top), for one cycle.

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
`,y=`key,quarter,actual_volume,actual_spend_oc,actual_spend_eur\r
PKG-1001-GB03-TH-N90-GBP,FY25-Q1,10622.74,786634.01,938235.71\r
PKG-1001-GB03-TH-N90-GBP,FY25-Q2,12294.33,888277.65,1051478.67\r
PKG-1001-GB03-TH-N90-GBP,FY25-Q3,14431.37,1084305.59,1252273.75\r
PKG-1001-GB03-TH-N90-GBP,FY25-Q4,9475.72,733559.27,852809.04\r
PKG-1001-GB03-TH-N90-GBP,FY26-Q1,10668.35,866914.43,1003089.35\r
PKG-1001-GB03-TH-N90-GBP,FY26-Q2,12752.38,1013520.39,1170928.55\r
PKG-1001-GB03-TH-N90-GBP,FY26-Q3,14626.75,1222071.47,1393605.03\r
PKG-1001-TR05-TH-N60-TRY,FY25-Q1,6274.87,20448086.21,552041.7\r
PKG-1001-TR05-TH-N60-TRY,FY25-Q2,8065.17,29721900.96,686300.4\r
PKG-1001-TR05-TH-N60-TRY,FY25-Q3,8387.94,34570017.42,735341.1\r
PKG-1001-TR05-TH-N60-TRY,FY25-Q4,5758.17,25946132.6,526525.51\r
PKG-1001-TR05-TH-N60-TRY,FY26-Q1,6557.1,31983324.32,621523.26\r
PKG-1001-TR05-TH-N60-TRY,FY26-Q2,8051.09,40436580.6,757788.43\r
PKG-1001-TR05-TH-N60-TRY,FY26-Q3,8412.18,45704510.41,818630.01\r
PKG-1002-DE01-TH-N30-EUR,FY25-Q1,12217.88,376285.29,375020.26\r
PKG-1002-DE01-TH-N30-EUR,FY25-Q2,14695.79,433987.37,435360.74\r
PKG-1002-DE01-TH-N30-EUR,FY25-Q3,16550.2,495203.47,494872.34\r
PKG-1002-DE01-TH-N30-EUR,FY25-Q4,11482.74,353272.39,352108.95\r
PKG-1002-DE01-TH-N30-EUR,FY26-Q1,11679.48,368700.16,370425.41\r
PKG-1002-DE01-TH-N30-EUR,FY26-Q2,15184.04,467063.07,465468.11\r
PKG-1002-DE01-TH-N30-EUR,FY26-Q3,18419.53,582172.69,581718.44\r
PKG-1002-PL04-TH-N90-USD,FY25-Q1,14514.2,469022.04,438144.32\r
PKG-1002-PL04-TH-N90-USD,FY25-Q2,19345.55,632054.76,560232.29\r
PKG-1002-PL04-TH-N90-USD,FY25-Q3,21916.75,757626.88,653116.69\r
PKG-1002-PL04-TH-N90-USD,FY25-Q4,12882.82,460980.8,395691.82\r
PKG-1002-PL04-TH-N90-USD,FY26-Q1,15528.61,582070.46,496529.98\r
PKG-1002-PL04-TH-N90-USD,FY26-Q2,18693.05,684118.89,585049.45\r
PKG-1002-PL04-TH-N90-USD,FY26-Q3,21808.3,824632.06,707802.2\r
PKG-1002-GB03-TH-N90-USD,FY25-Q1,15277.52,446211.65,416177.99\r
PKG-1002-GB03-TH-N90-USD,FY25-Q2,18246.6,538057.17,478225.49\r
PKG-1002-GB03-TH-N90-USD,FY25-Q3,19079.59,594437.29,511323.51\r
PKG-1002-GB03-TH-N90-USD,FY25-Q4,14161.0,456045.9,394449.99\r
PKG-1002-GB03-TH-N90-USD,FY26-Q1,14849.78,500254.12,424673.38\r
PKG-1002-GB03-TH-N90-USD,FY26-Q2,20166.84,662371.9,568654.07\r
PKG-1002-GB03-TH-N90-USD,FY26-Q3,22488.39,762069.08,655852.89\r
PKG-1003-PL04-TH-N90-PLN,FY25-Q1,15466.15,3003867.74,698165.87\r
PKG-1003-PL04-TH-N90-PLN,FY25-Q2,20743.89,3907071.06,916747.2\r
PKG-1003-PL04-TH-N90-PLN,FY25-Q3,23756.9,4388103.83,1027077.08\r
PKG-1003-PL04-TH-N90-PLN,FY25-Q4,14961.65,2707786.2,633773.69\r
PKG-1003-PL04-TH-N90-PLN,FY26-Q1,15979.23,2963233.23,696086.79\r
PKG-1003-PL04-TH-N90-PLN,FY26-Q2,21754.86,4120947.95,964260.97\r
PKG-1003-PL04-TH-N90-PLN,FY26-Q3,24786.12,4754562.89,1122799.21\r
PKG-1003-TR05-TH-N30-TRY,FY25-Q1,11647.97,19268648.4,522325.03\r
PKG-1003-TR05-TH-N30-TRY,FY25-Q2,15425.17,29277811.71,676563.25\r
PKG-1003-TR05-TH-N30-TRY,FY25-Q3,16697.15,33831625.48,720864.16\r
PKG-1003-TR05-TH-N30-TRY,FY25-Q4,11214.09,23546011.13,480239.48\r
PKG-1003-TR05-TH-N30-TRY,FY26-Q1,13306.02,30038042.26,583229.73\r
PKG-1003-TR05-TH-N30-TRY,FY26-Q2,16984.22,40816732.95,760369.99\r
PKG-1003-TR05-TH-N30-TRY,FY26-Q3,19424.9,49501156.74,894630.18\r
PKG-1004-PL04-TH-N30-PLN,FY25-Q1,10442.0,2754501.89,638405.64\r
PKG-1004-PL04-TH-N30-PLN,FY25-Q2,13271.82,3423989.04,807441.07\r
PKG-1004-PL04-TH-N30-PLN,FY25-Q3,14264.47,3639682.62,851591.66\r
PKG-1004-PL04-TH-N30-PLN,FY25-Q4,9587.96,2417474.03,567757.14\r
PKG-1004-PL04-TH-N30-PLN,FY26-Q1,10870.14,2832212.45,668992.83\r
PKG-1004-PL04-TH-N30-PLN,FY26-Q2,13816.03,3708384.72,871320.84\r
PKG-1004-PL04-TH-N30-PLN,FY26-Q3,13854.93,3797930.73,900304.16\r
PKG-1004-NL02-TH-N90-EUR,FY25-Q1,6427.13,421834.03,420852.46\r
PKG-1004-NL02-TH-N90-EUR,FY25-Q2,8265.48,532561.23,533814.15\r
PKG-1004-NL02-TH-N90-EUR,FY25-Q3,8487.53,533692.81,534238.33\r
PKG-1004-NL02-TH-N90-EUR,FY25-Q4,5977.6,369633.38,371308.49\r
PKG-1004-NL02-TH-N90-EUR,FY26-Q1,6251.09,397515.33,396992.55\r
PKG-1004-NL02-TH-N90-EUR,FY26-Q2,8254.83,533614.37,531351.74\r
PKG-1004-NL02-TH-N90-EUR,FY26-Q3,8930.6,586732.2,586177.15\r
PKG-1004-MX06-TH-N60-MXN,FY25-Q1,8532.41,10265662.68,471099.8\r
PKG-1004-MX06-TH-N60-MXN,FY25-Q2,12092.89,14251487.43,658581.49\r
PKG-1004-MX06-TH-N60-MXN,FY25-Q3,13370.41,15544683.69,708988.75\r
PKG-1004-MX06-TH-N60-MXN,FY25-Q4,7903.46,8900006.16,416446.97\r
PKG-1004-MX06-TH-N60-MXN,FY26-Q1,8816.53,10342643.17,478427.24\r
PKG-1004-MX06-TH-N60-MXN,FY26-Q2,12460.15,15186681.49,686865.94\r
PKG-1004-MX06-TH-N60-MXN,FY26-Q3,13748.23,16879926.62,771796.03\r
PKG-1005-TR05-TH-N30-TRY,FY25-Q1,14679.93,5345564.7,144956.61\r
PKG-1005-TR05-TH-N30-TRY,FY25-Q2,20297.13,8531064.65,198716.59\r
PKG-1005-TR05-TH-N30-TRY,FY25-Q3,22139.74,10051442.65,214417.8\r
PKG-1005-TR05-TH-N30-TRY,FY25-Q4,14524.75,6889203.53,139217.33\r
PKG-1005-TR05-TH-N30-TRY,FY26-Q1,14223.88,7191490.46,140447.03\r
PKG-1005-TR05-TH-N30-TRY,FY26-Q2,19041.38,10119101.31,188294.88\r
PKG-1005-PL04-TH-N90-PLN,FY25-Q1,7942.8,347005.42,80137.84\r
PKG-1005-PL04-TH-N90-PLN,FY25-Q2,10781.56,463312.09,108411.59\r
PKG-1005-PL04-TH-N90-PLN,FY25-Q3,11396.44,489979.83,114708.63\r
PKG-1005-PL04-TH-N90-PLN,FY25-Q4,7317.12,313331.55,73645.21\r
PKG-1005-PL04-TH-N90-PLN,FY26-Q1,8093.73,355004.31,83777.05\r
PKG-1005-PL04-TH-N90-PLN,FY26-Q2,9826.04,438271.6,102841.41\r
PKG-1005-GB03-TH-N90-GBP,FY25-Q1,8004.46,62218.14,74012.95\r
PKG-1005-GB03-TH-N90-GBP,FY25-Q2,9996.86,77486.44,90990.66\r
PKG-1005-GB03-TH-N90-GBP,FY25-Q3,11116.47,86660.44,100113.32\r
PKG-1005-GB03-TH-N90-GBP,FY25-Q4,7589.25,58328.1,67908.17\r
PKG-1005-GB03-TH-N90-GBP,FY26-Q1,7900.24,62846.0,72441.43\r
PKG-1005-GB03-TH-N90-GBP,FY26-Q2,10689.42,85010.79,98282.12\r
PKG-1005-GB03-TH-N90-GBP,FY26-Q3,11275.81,91191.11,104292.44\r
PKG-1006-GB03-TH-N90-GBP,FY25-Q1,483.81,79722.69,95214.07\r
PKG-1006-GB03-TH-N90-GBP,FY25-Q2,616.67,103926.44,123029.02\r
PKG-1006-GB03-TH-N90-GBP,FY25-Q3,644.16,110009.24,127857.57\r
PKG-1006-GB03-TH-N90-GBP,FY25-Q4,435.0,73716.28,85947.7\r
PKG-1006-GB03-TH-N90-GBP,FY26-Q1,469.06,82871.27,95100.51\r
PKG-1006-GB03-TH-N90-GBP,FY26-Q2,568.63,101047.72,116872.31\r
PKG-1006-GB03-TH-N90-GBP,FY26-Q3,709.3,128837.42,147129.42\r
PKG-1006-DE01-TH-N90-EUR,FY25-Q1,494.54,81565.11,81687.69\r
PKG-1006-DE01-TH-N90-EUR,FY25-Q2,612.6,102641.57,102515.57\r
PKG-1006-DE01-TH-N90-EUR,FY25-Q3,667.95,111678.75,111459.57\r
PKG-1006-DE01-TH-N90-EUR,FY25-Q4,465.39,77877.03,78017.33\r
PKG-1006-DE01-TH-N90-EUR,FY26-Q1,507.63,87496.93,87327.95\r
PKG-1006-DE01-TH-N90-EUR,FY26-Q2,657.87,114843.13,115385.69\r
PKG-1006-DE01-TH-N90-EUR,FY26-Q3,697.76,122994.58,123285.15\r
PKG-1006-NL02-TH-N60-EUR,FY25-Q1,1062.55,183262.69,183267.48\r
PKG-1006-NL02-TH-N60-EUR,FY25-Q2,1394.25,245268.85,244319.99\r
PKG-1006-NL02-TH-N60-EUR,FY25-Q3,1407.52,248067.77,248348.08\r
PKG-1006-NL02-TH-N60-EUR,FY25-Q4,948.03,167894.84,167739.89\r
PKG-1006-NL02-TH-N60-EUR,FY26-Q1,1040.8,190620.45,190514.29\r
PKG-1006-NL02-TH-N60-EUR,FY26-Q2,1364.0,254021.07,253133.43\r
PKG-1006-NL02-TH-N60-EUR,FY26-Q3,1558.17,294183.92,292727.74\r
PKG-1007-MX06-KG-N60-MXN,FY25-Q1,25939.34,1090708.17,50059.04\r
PKG-1007-MX06-KG-N60-MXN,FY25-Q2,35627.8,1471428.67,68134.94\r
PKG-1007-MX06-KG-N60-MXN,FY25-Q3,39130.97,1608006.17,73463.24\r
PKG-1007-MX06-KG-N60-MXN,FY25-Q4,25346.48,1013786.97,47200.16\r
PKG-1007-MX06-KG-N60-MXN,FY26-Q1,26380.09,1086252.67,49982.68\r
PKG-1007-MX06-KG-N60-MXN,FY26-Q2,33720.31,1419775.94,64246.01\r
PKG-1007-MX06-KG-N60-MXN,FY26-Q3,35989.44,1499479.44,68329.76\r
PKG-1007-NL02-KG-N90-EUR,FY25-Q1,41095.22,86366.94,86078.37\r
PKG-1007-NL02-KG-N90-EUR,FY25-Q2,49394.68,102518.48,102400.75\r
PKG-1007-NL02-KG-N90-EUR,FY25-Q3,57794.16,118447.9,118619.1\r
PKG-1007-NL02-KG-N90-EUR,FY25-Q4,36815.21,74805.61,74892.7\r
PKG-1007-NL02-KG-N90-EUR,FY26-Q1,40232.32,83349.6,83385.38\r
PKG-1007-NL02-KG-N90-EUR,FY26-Q2,57433.93,119423.34,119654.55\r
PKG-1007-NL02-KG-N90-EUR,FY26-Q3,57441.52,119630.68,120135.74\r
PKG-1007-TR05-KG-N30-TRY,FY25-Q1,36685.51,2414504.44,65146.32\r
PKG-1007-TR05-KG-N30-TRY,FY25-Q2,50656.18,3842675.57,89100.89\r
PKG-1007-TR05-KG-N30-TRY,FY25-Q3,53610.67,4386404.12,93427.51\r
PKG-1007-TR05-KG-N30-TRY,FY25-Q4,33571.74,2865527.39,58058.01\r
PKG-1007-TR05-KG-N30-TRY,FY26-Q1,37044.67,3365625.3,65693.11\r
PKG-1007-TR05-KG-N30-TRY,FY26-Q2,50420.42,4807928.81,89726.61\r
PKG-1007-TR05-KG-N30-TRY,FY26-Q3,55524.83,5524973.46,99930.88\r
PKG-1008-DE01-TH-N60-EUR,FY25-Q1,233.44,64649.55,64944.87\r
PKG-1008-DE01-TH-N60-EUR,FY25-Q2,297.41,82944.92,83220.03\r
PKG-1008-DE01-TH-N60-EUR,FY25-Q3,316.92,89006.33,88908.01\r
PKG-1008-DE01-TH-N60-EUR,FY25-Q4,203.95,57679.96,57634.55\r
PKG-1008-DE01-TH-N60-EUR,FY26-Q1,232.69,68005.19,68088.71\r
PKG-1008-DE01-TH-N60-EUR,FY26-Q2,323.62,96014.23,96354.26\r
PKG-1008-DE01-TH-N60-EUR,FY26-Q3,347.42,104636.67,104698.63\r
PKG-1008-TR05-TH-N90-TRY,FY25-Q1,336.31,3600756.34,97334.92\r
PKG-1008-TR05-TH-N90-TRY,FY25-Q2,457.14,5673648.34,132042.03\r
PKG-1008-TR05-TH-N90-TRY,FY25-Q3,495.33,6669490.49,141619.07\r
PKG-1008-TR05-TH-N90-TRY,FY25-Q4,306.25,4309501.94,87119.47\r
PKG-1008-TR05-TH-N90-TRY,FY26-Q1,342.68,5131020.02,99772.08\r
PKG-1008-TR05-TH-N90-TRY,FY26-Q2,447.71,7019077.87,131389.97\r
PKG-1009-NL02-TH-N30-EUR,FY25-Q1,14010.6,87161.02,87591.2\r
PKG-1009-NL02-TH-N30-EUR,FY25-Q2,18222.12,113148.57,113053.94\r
PKG-1009-NL02-TH-N30-EUR,FY25-Q3,19016.1,117855.32,118323.77\r
PKG-1009-NL02-TH-N30-EUR,FY25-Q4,12067.62,74648.3,74324.57\r
PKG-1009-NL02-TH-N30-EUR,FY26-Q1,13847.7,87736.36,87429.88\r
PKG-1009-NL02-TH-N30-EUR,FY26-Q2,18771.59,119668.4,119189.18\r
PKG-1009-DE01-TH-N90-EUR,FY25-Q1,4209.04,26940.92,27026.69\r
PKG-1009-DE01-TH-N90-EUR,FY25-Q2,6105.94,39144.96,39166.28\r
PKG-1009-DE01-TH-N90-EUR,FY25-Q3,6307.39,40500.47,40538.72\r
PKG-1009-DE01-TH-N90-EUR,FY25-Q4,3926.49,25251.94,25213.16\r
PKG-1009-DE01-TH-N90-EUR,FY26-Q1,4363.52,28842.99,28833.26\r
PKG-1009-DE01-TH-N90-EUR,FY26-Q2,6272.92,41865.75,41698.1\r
PKG-1009-DE01-TH-N90-EUR,FY26-Q3,6963.52,46924.19,47062.93\r
PKG-1009-PL04-TH-N30-PLN,FY25-Q1,6711.7,184495.41,42778.02\r
PKG-1009-PL04-TH-N30-PLN,FY25-Q2,7675.82,207244.9,48690.66\r
PKG-1009-PL04-TH-N30-PLN,FY25-Q3,9216.51,248631.7,58469.38\r
PKG-1009-PL04-TH-N30-PLN,FY25-Q4,5765.94,154091.96,36185.59\r
PKG-1009-PL04-TH-N30-PLN,FY26-Q1,6077.4,165115.77,39050.27\r
PKG-1009-PL04-TH-N30-PLN,FY26-Q2,8451.67,231278.46,54309.46\r
PKG-1009-PL04-TH-N30-PLN,FY26-Q3,8982.9,245491.14,57744.07\r
PKG-1009-TR05-TH-N90-TRY,FY25-Q1,9001.45,1966712.88,53204.72\r
PKG-1009-TR05-TH-N90-TRY,FY25-Q2,11058.46,2797123.01,65057.06\r
PKG-1009-TR05-TH-N90-TRY,FY25-Q3,12124.2,3322645.67,70867.01\r
PKG-1009-TR05-TH-N90-TRY,FY25-Q4,8138.96,2327994.75,47313.97\r
PKG-1009-TR05-TH-N90-TRY,FY26-Q1,8688.98,2641040.35,51684.58\r
PKG-1009-TR05-TH-N90-TRY,FY26-Q2,12205.92,3879486.64,72409.12\r
PKG-1009-TR05-TH-N90-TRY,FY26-Q3,13074.22,4328985.15,78003.43\r
PKG-1010-PL04-EA-N30-PLN,FY25-Q1,27909.99,172747.92,40173.09\r
PKG-1010-PL04-EA-N30-PLN,FY25-Q2,39383.36,242657.31,56857.92\r
PKG-1010-PL04-EA-N30-PLN,FY25-Q3,43261.08,269921.41,63305.51\r
PKG-1010-PL04-EA-N30-PLN,FY25-Q4,26530.62,166204.48,39002.52\r
PKG-1010-PL04-EA-N30-PLN,FY26-Q1,29688.83,190481.05,45157.02\r
PKG-1010-PL04-EA-N30-PLN,FY26-Q2,37552.56,243977.47,57548.12\r
PKG-1010-PL04-EA-N30-PLN,FY26-Q3,40526.08,264367.45,62651.26\r
PKG-1010-GB03-EA-N30-GBP,FY25-Q1,26242.54,37934.87,45100.06\r
PKG-1010-GB03-EA-N30-GBP,FY25-Q2,33068.75,48478.62,57182.9\r
PKG-1010-GB03-EA-N30-GBP,FY25-Q3,35776.82,53652.89,61992.45\r
PKG-1010-GB03-EA-N30-GBP,FY25-Q4,23447.82,35119.14,41151.93\r
PKG-1010-GB03-EA-N30-GBP,FY26-Q1,26177.08,40774.44,47056.62\r
PKG-1010-GB03-EA-N30-GBP,FY26-Q2,34832.17,54278.28,62897.87\r
PKG-1010-GB03-EA-N30-GBP,FY26-Q3,36755.23,58403.93,66871.12\r
PKG-1010-MX06-EA-N60-MXN,FY25-Q1,12484.63,411182.65,18933.92\r
PKG-1010-MX06-EA-N60-MXN,FY25-Q2,17168.64,565320.53,26064.0\r
PKG-1010-MX06-EA-N60-MXN,FY25-Q3,18980.5,633033.83,29077.96\r
PKG-1010-MX06-EA-N60-MXN,FY25-Q4,11042.11,363441.74,16907.74\r
PKG-1010-MX06-EA-N60-MXN,FY26-Q1,12489.51,425595.68,19580.73\r
PKG-1010-MX06-EA-N60-MXN,FY26-Q2,17686.27,617212.14,27956.48\r
PKG-1010-MX06-EA-N60-MXN,FY26-Q3,17052.05,590991.11,26932.21\r
ING-2001-TR05-KG-N90-TRY,FY25-Q1,1422009.29,31314168.56,842127.06\r
ING-2001-TR05-KG-N90-TRY,FY25-Q2,1870695.65,45342690.64,1052120.48\r
ING-2001-TR05-KG-N90-TRY,FY25-Q3,2039093.35,50569087.08,1074849.77\r
ING-2001-TR05-KG-N90-TRY,FY25-Q4,1243310.59,31314071.16,635156.73\r
ING-2001-TR05-KG-N90-TRY,FY26-Q1,1378379.5,35498444.37,695668.07\r
ING-2001-TR05-KG-N90-TRY,FY26-Q2,2005241.09,54770105.3,1027214.57\r
ING-2001-TR05-KG-N90-TRY,FY26-Q3,1942438.67,56491704.14,1017758.61\r
ING-2001-NL02-KG-N60-EUR,FY25-Q1,546630.01,309524.94,310361.95\r
ING-2001-NL02-KG-N60-EUR,FY25-Q2,739984.16,401311.65,403006.22\r
ING-2001-NL02-KG-N60-EUR,FY25-Q3,837420.89,432021.99,433467.69\r
ING-2001-NL02-KG-N60-EUR,FY25-Q4,540314.57,273214.86,274391.85\r
ING-2001-NL02-KG-N60-EUR,FY26-Q1,596022.45,299782.79,298732.26\r
ING-2001-NL02-KG-N60-EUR,FY26-Q2,800953.11,414917.63,416930.41\r
ING-2001-NL02-KG-N60-EUR,FY26-Q3,815609.38,438526.19,438075.37\r
ING-2001-NL02-KG-N90-EUR,FY25-Q1,737537.67,443089.28,444349.53\r
ING-2001-NL02-KG-N90-EUR,FY25-Q2,914521.68,519273.51,520732.26\r
ING-2001-NL02-KG-N90-EUR,FY25-Q3,1069315.65,569965.75,569565.36\r
ING-2001-NL02-KG-N90-EUR,FY25-Q4,651562.36,335917.29,336724.72\r
ING-2001-NL02-KG-N90-EUR,FY26-Q1,747964.41,378513.78,377191.8\r
ING-2001-NL02-KG-N90-EUR,FY26-Q2,946570.62,486858.15,488138.41\r
ING-2001-NL02-KG-N90-EUR,FY26-Q3,1085622.36,571906.05,569224.03\r
ING-2001-DE01-KG-N60-EUR,FY25-Q1,910481.4,615658.16,614839.62\r
ING-2001-DE01-KG-N60-EUR,FY25-Q2,1135384.96,728150.69,726522.91\r
ING-2001-DE01-KG-N60-EUR,FY25-Q3,1160455.97,701070.86,699950.43\r
ING-2001-DE01-KG-N60-EUR,FY25-Q4,746979.46,438015.91,438186.99\r
ING-2001-DE01-KG-N60-EUR,FY26-Q1,829351.02,479025.3,479233.76\r
ING-2001-DE01-KG-N60-EUR,FY26-Q2,1172593.0,690765.24,690516.45\r
ING-2001-DE01-KG-N60-EUR,FY26-Q3,1217717.97,737294.2,739387.93\r
ING-2001-DE01-KG-N90-EUR,FY25-Q1,324883.48,185559.07,185505.06\r
ING-2001-DE01-KG-N90-EUR,FY25-Q2,399878.62,216093.61,216655.59\r
ING-2001-DE01-KG-N90-EUR,FY25-Q3,483194.35,245380.65,245316.12\r
ING-2001-DE01-KG-N90-EUR,FY25-Q4,315653.75,155212.61,155360.44\r
ING-2001-DE01-KG-N90-EUR,FY26-Q1,336260.24,162472.55,162126.46\r
ING-2001-DE01-KG-N90-EUR,FY26-Q2,459508.94,225897.36,225974.95\r
ING-2001-DE01-KG-N90-EUR,FY26-Q3,501039.46,252551.32,252160.24\r
ING-2001-GB03-KG-N90-GBP,FY25-Q1,1378895.94,742552.37,883233.35\r
ING-2001-GB03-KG-N90-GBP,FY25-Q2,1990702.47,1031978.65,1223199.54\r
ING-2001-GB03-KG-N90-GBP,FY25-Q3,2117861.14,1058851.89,1224679.53\r
ING-2001-GB03-KG-N90-GBP,FY25-Q4,1277350.98,619591.35,727066.83\r
ING-2001-GB03-KG-N90-GBP,FY26-Q1,1560363.77,760754.26,872636.57\r
ING-2001-GB03-KG-N90-GBP,FY26-Q2,1894386.53,943166.57,1089987.68\r
ING-2001-GB03-KG-N90-GBP,FY26-Q3,2257806.39,1179109.46,1349263.91\r
ING-2002-GB03-KG-N90-GBP,FY25-Q1,754899.23,366316.34,437822.01\r
ING-2002-GB03-KG-N90-GBP,FY25-Q2,896515.88,426081.37,505211.83\r
ING-2002-GB03-KG-N90-GBP,FY25-Q3,1004553.31,474952.03,551639.1\r
ING-2002-GB03-KG-N90-GBP,FY25-Q4,669918.86,318417.2,370992.75\r
ING-2002-GB03-KG-N90-GBP,FY26-Q1,812127.3,406251.48,469584.78\r
ING-2002-GB03-KG-N90-GBP,FY26-Q2,1016621.5,509735.42,590513.34\r
ING-2002-GB03-KG-N90-GBP,FY26-Q3,1097193.99,563852.45,640975.06\r
ING-2002-TR05-KG-N60-TRY,FY25-Q1,318285.0,6306714.88,170538.67\r
ING-2002-TR05-KG-N60-TRY,FY25-Q2,464678.76,10477947.84,242363.63\r
ING-2002-TR05-KG-N60-TRY,FY25-Q3,510469.51,12344630.23,263084.81\r
ING-2002-TR05-KG-N60-TRY,FY25-Q4,316501.58,8184806.83,166646.06\r
ING-2002-TR05-KG-N60-TRY,FY26-Q1,351058.03,9877280.0,193113.76\r
ING-2002-TR05-KG-N60-TRY,FY26-Q2,463506.67,13795470.44,258973.49\r
ING-2002-TR05-KG-N60-TRY,FY26-Q3,515345.45,16216624.29,291704.79\r
ING-2002-TR05-KG-N90-TRY,FY25-Q1,194939.06,4244726.58,114172.44\r
ING-2002-TR05-KG-N90-TRY,FY25-Q2,269654.08,6697780.11,155951.18\r
ING-2002-TR05-KG-N90-TRY,FY25-Q3,295364.77,7886859.48,167594.01\r
ING-2002-TR05-KG-N90-TRY,FY25-Q4,175474.19,5022495.79,101676.85\r
ING-2002-TR05-KG-N90-TRY,FY26-Q1,193296.38,6033823.61,118231.63\r
ING-2002-TR05-KG-N90-TRY,FY26-Q2,261015.55,8639607.15,161859.49\r
ING-2002-TR05-KG-N90-TRY,FY26-Q3,270754.88,9497778.59,171370.33\r
ING-2002-NL02-KG-N90-EUR,FY25-Q1,303760.27,187011.08,187387.3\r
ING-2002-NL02-KG-N90-EUR,FY25-Q2,368382.33,219205.94,218784.52\r
ING-2002-NL02-KG-N90-EUR,FY25-Q3,408741.81,236720.37,236537.19\r
ING-2002-NL02-KG-N90-EUR,FY25-Q4,268228.82,156490.96,156385.36\r
ING-2002-NL02-KG-N90-EUR,FY26-Q1,282451.01,170234.66,170023.41\r
ING-2002-NL02-KG-N90-EUR,FY26-Q2,383065.02,231506.38,230846.89\r
ING-2002-NL02-KG-N90-EUR,FY26-Q3,427718.07,260026.13,260277.77\r
ING-2003-NL02-KG-N60-EUR,FY25-Q1,65188.81,214275.72,214934.21\r
ING-2003-NL02-KG-N60-EUR,FY25-Q2,86296.38,219725.96,219353.95\r
ING-2003-NL02-KG-N60-EUR,FY25-Q3,84417.84,186131.75,185563.18\r
ING-2003-NL02-KG-N60-EUR,FY25-Q4,56828.88,117271.86,116778.4\r
ING-2003-NL02-KG-N60-EUR,FY26-Q1,62084.5,132615.77,132909.9\r
ING-2003-NL02-KG-N60-EUR,FY26-Q2,81443.4,164585.22,164270.49\r
ING-2003-NL02-KG-N60-EUR,FY26-Q3,91049.88,178828.51,179439.54\r
ING-2003-TR05-KG-N60-USD,FY25-Q1,100208.14,312477.6,289285.59\r
ING-2003-TR05-KG-N60-USD,FY25-Q2,144878.51,366714.36,327282.62\r
ING-2003-TR05-KG-N60-USD,FY25-Q3,147313.73,335106.14,289083.07\r
ING-2003-TR05-KG-N60-USD,FY25-Q4,102477.39,218284.61,188892.87\r
ING-2003-TR05-KG-N60-USD,FY26-Q1,109640.74,245272.11,209483.28\r
ING-2003-TR05-KG-N60-USD,FY26-Q2,140948.32,297055.5,253904.25\r
ING-2003-TR05-KG-N60-USD,FY26-Q3,159336.69,326156.68,279751.47\r
ING-2004-PL04-KG-N30-PLN,FY25-Q1,42317.53,297072.66,68731.93\r
ING-2004-PL04-KG-N30-PLN,FY25-Q2,57459.36,398086.96,93335.45\r
ING-2004-PL04-KG-N30-PLN,FY25-Q3,63153.58,439260.15,103208.69\r
ING-2004-PL04-KG-N30-PLN,FY25-Q4,40768.64,282262.19,66181.57\r
ING-2004-PL04-KG-N30-PLN,FY26-Q1,44610.81,313600.89,73980.06\r
ING-2004-PL04-KG-N30-PLN,FY26-Q2,58397.26,412124.52,97060.33\r
ING-2004-PL04-KG-N30-PLN,FY26-Q3,65600.24,460841.88,109048.83\r
ING-2004-GB03-KG-N90-GBP,FY25-Q1,93943.71,116170.19,138109.64\r
ING-2004-GB03-KG-N90-GBP,FY25-Q2,121342.19,152658.48,179250.04\r
ING-2004-GB03-KG-N90-GBP,FY25-Q3,132186.29,170661.96,197115.64\r
ING-2004-GB03-KG-N90-GBP,FY25-Q4,90588.21,117180.22,137523.66\r
ING-2004-GB03-KG-N90-GBP,FY26-Q1,89096.76,120240.91,138259.17\r
ING-2004-GB03-KG-N90-GBP,FY26-Q2,117562.62,159228.46,183503.41\r
ING-2004-GB03-KG-N90-GBP,FY26-Q3,126552.37,175340.15,199272.67\r
ING-2004-NL02-KG-N60-EUR,FY25-Q1,25603.08,43332.29,43536.18\r
ING-2004-NL02-KG-N60-EUR,FY25-Q2,31222.26,53455.86,53430.72\r
ING-2004-NL02-KG-N60-EUR,FY25-Q3,34827.6,60320.66,60207.13\r
ING-2004-NL02-KG-N60-EUR,FY25-Q4,25461.16,44610.0,44599.94\r
ING-2004-NL02-KG-N60-EUR,FY26-Q1,27114.45,49019.24,49114.54\r
ING-2004-NL02-KG-N60-EUR,FY26-Q2,32436.1,59320.65,59273.5\r
ING-2004-NL02-KG-N60-EUR,FY26-Q3,38552.46,71324.86,71577.03\r
ING-2004-DE01-KG-N60-EUR,FY25-Q1,33322.5,54624.65,54631.05\r
ING-2004-DE01-KG-N60-EUR,FY25-Q2,49375.66,81540.2,81173.09\r
ING-2004-DE01-KG-N60-EUR,FY25-Q3,49234.0,81909.02,82015.39\r
ING-2004-DE01-KG-N60-EUR,FY25-Q4,30881.53,51757.48,51502.3\r
ING-2004-DE01-KG-N60-EUR,FY26-Q1,35033.28,60334.13,60151.22\r
ING-2004-DE01-KG-N60-EUR,FY26-Q2,47476.97,82370.75,82030.1\r
ING-2004-DE01-KG-N60-EUR,FY26-Q3,51626.64,90234.3,89872.08\r
ING-2005-MX06-KG-N90-MXN,FY25-Q1,44028.85,1297670.88,59644.32\r
ING-2005-MX06-KG-N90-MXN,FY25-Q2,50165.71,1475434.97,68304.45\r
ING-2005-MX06-KG-N90-MXN,FY25-Q3,60694.43,1804714.38,82884.13\r
ING-2005-MX06-KG-N90-MXN,FY25-Q4,40228.02,1178251.21,54878.64\r
ING-2005-MX06-KG-N90-MXN,FY26-Q1,39545.8,1196919.11,55089.24\r
ING-2005-MX06-KG-N90-MXN,FY26-Q2,55200.08,1707798.66,77364.06\r
ING-2005-MX06-KG-N90-MXN,FY26-Q3,60850.12,1866167.7,85385.35\r
ING-2005-GB03-KG-N60-GBP,FY25-Q1,24889.67,29965.19,35779.72\r
ING-2005-GB03-KG-N60-GBP,FY25-Q2,34680.05,42530.65,50278.65\r
ING-2005-GB03-KG-N60-GBP,FY25-Q3,33375.8,42056.91,48746.74\r
ING-2005-GB03-KG-N60-GBP,FY25-Q4,22752.46,28761.3,33718.97\r
ING-2005-GB03-KG-N60-GBP,FY26-Q1,24357.31,32163.21,37083.12\r
ING-2005-GB03-KG-N60-GBP,FY26-Q2,35191.8,46695.48,54126.93\r
ING-2005-GB03-KG-N60-GBP,FY26-Q3,38527.84,52361.23,60086.62\r
ING-2005-NL02-KG-N60-EUR,FY25-Q1,22900.37,32885.75,32739.91\r
ING-2005-NL02-KG-N60-EUR,FY25-Q2,27813.05,39968.9,40155.47\r
ING-2005-NL02-KG-N60-EUR,FY25-Q3,32106.55,46171.67,45985.32\r
ING-2005-NL02-KG-N60-EUR,FY25-Q4,20157.41,29008.49,29091.55\r
ING-2005-NL02-KG-N60-EUR,FY26-Q1,22381.39,32876.53,33036.78\r
ING-2005-NL02-KG-N60-EUR,FY26-Q2,30349.92,44613.35,44649.83\r
ING-2005-NL02-KG-N60-EUR,FY26-Q3,30321.53,44603.27,44625.05\r
ING-2006-GB03-KG-N90-GBP,FY25-Q1,492767.93,67814.75,80426.01\r
ING-2006-GB03-KG-N90-GBP,FY25-Q2,605314.75,84826.31,100409.71\r
ING-2006-GB03-KG-N90-GBP,FY25-Q3,705532.47,101248.4,117338.57\r
ING-2006-GB03-KG-N90-GBP,FY25-Q4,466305.32,66903.78,78156.84\r
ING-2006-GB03-KG-N90-GBP,FY26-Q1,472112.13,70727.43,81090.86\r
ING-2006-GB03-KG-N90-GBP,FY26-Q2,658995.39,98867.06,114615.99\r
ING-2006-GB03-KG-N90-GBP,FY26-Q3,749481.8,115112.41,130820.58\r
ING-2006-NL02-KG-N90-EUR,FY25-Q1,444510.16,74508.32,74692.41\r
ING-2006-NL02-KG-N90-EUR,FY25-Q2,577302.46,97722.68,97393.49\r
ING-2006-NL02-KG-N90-EUR,FY25-Q3,636977.12,108562.52,108526.78\r
ING-2006-NL02-KG-N90-EUR,FY25-Q4,463576.7,79549.59,79775.68\r
ING-2006-NL02-KG-N90-EUR,FY26-Q1,493404.55,87208.3,87290.2\r
ING-2006-NL02-KG-N90-EUR,FY26-Q2,644022.11,114605.2,114082.8\r
ING-2006-NL02-KG-N90-EUR,FY26-Q3,640468.51,115084.53,115658.81\r
ING-2006-DE01-KG-N60-EUR,FY25-Q1,329967.15,65200.49,64953.04\r
ING-2006-DE01-KG-N60-EUR,FY25-Q2,479772.35,95288.37,94863.91\r
ING-2006-DE01-KG-N60-EUR,FY25-Q3,466924.0,92933.14,92683.17\r
ING-2006-DE01-KG-N60-EUR,FY25-Q4,329771.77,65773.92,65670.6\r
ING-2006-DE01-KG-N60-EUR,FY26-Q1,342673.82,70067.26,70131.38\r
ING-2006-DE01-KG-N60-EUR,FY26-Q2,492769.9,100967.8,100904.28\r
ING-2006-DE01-KG-N60-EUR,FY26-Q3,540833.9,111371.45,111914.2\r
ING-2006-PL04-KG-N30-PLN,FY25-Q1,621861.14,501082.77,116264.41\r
ING-2006-PL04-KG-N30-PLN,FY25-Q2,817467.27,657893.71,155154.53\r
ING-2006-PL04-KG-N30-PLN,FY25-Q3,931064.85,759034.82,176920.03\r
ING-2006-PL04-KG-N30-PLN,FY25-Q4,583758.38,477973.09,112355.81\r
ING-2006-PL04-KG-N30-PLN,FY26-Q1,670512.32,564094.14,132541.63\r
ING-2006-PL04-KG-N30-PLN,FY26-Q2,835287.81,711793.94,166713.65\r
ING-2006-PL04-KG-N30-PLN,FY26-Q3,933198.19,801020.81,188860.56\r
ING-2007-GB03-KG-N90-GBP,FY25-Q1,1009.65,31248.8,37110.07\r
ING-2007-GB03-KG-N90-GBP,FY25-Q2,1367.14,42437.55,49985.42\r
ING-2007-GB03-KG-N90-GBP,FY25-Q3,1473.37,46268.24,53438.08\r
ING-2007-GB03-KG-N90-GBP,FY25-Q4,1042.24,32326.88,37850.74\r
ING-2007-GB03-KG-N90-GBP,FY26-Q1,1038.82,33138.8,38263.91\r
ING-2007-GB03-KG-N90-GBP,FY26-Q2,1525.29,48139.62,55496.39\r
ING-2007-GB03-KG-N90-GBP,FY26-Q3,1489.92,47420.42,54360.6\r
ING-2007-TR05-KG-N30-TRY,FY25-Q1,1558.15,2004340.65,53913.68\r
ING-2007-TR05-KG-N30-TRY,FY25-Q2,1976.72,2969849.91,69148.13\r
ING-2007-TR05-KG-N30-TRY,FY25-Q3,1997.36,3280238.12,69959.82\r
ING-2007-TR05-KG-N30-TRY,FY25-Q4,1280.43,2214316.65,44878.16\r
ING-2007-TR05-KG-N30-TRY,FY26-Q1,1479.92,2727313.22,53232.87\r
ING-2007-TR05-KG-N30-TRY,FY26-Q2,1979.31,3817287.74,71316.48\r
ING-2007-TR05-KG-N30-TRY,FY26-Q3,2152.79,4328756.36,78129.78\r
ING-2007-NL02-KG-N90-EUR,FY25-Q1,1605.23,68117.74,67875.7\r
ING-2007-NL02-KG-N90-EUR,FY25-Q2,1929.9,82692.04,82407.99\r
ING-2007-NL02-KG-N90-EUR,FY25-Q3,2103.31,90999.32,90688.42\r
ING-2007-NL02-KG-N90-EUR,FY25-Q4,1381.86,60367.73,60499.31\r
ING-2007-NL02-KG-N90-EUR,FY26-Q1,1468.14,66056.32,66077.31\r
ING-2007-NL02-KG-N90-EUR,FY26-Q2,1927.08,87549.28,87682.11\r
ING-2007-NL02-KG-N90-EUR,FY26-Q3,2310.89,106007.86,106334.08\r
FF-3001-DE01-L-N60-EUR,FY25-Q1,8412.13,350763.04,350794.97\r
FF-3001-DE01-L-N60-EUR,FY25-Q2,11791.3,496048.76,493894.97\r
FF-3001-DE01-L-N60-EUR,FY25-Q3,11956.03,507463.14,508983.46\r
FF-3001-DE01-L-N60-EUR,FY25-Q4,8416.32,360408.13,361865.62\r
FF-3001-DE01-L-N60-EUR,FY26-Q1,8559.11,377186.33,375960.38\r
FF-3001-DE01-L-N60-EUR,FY26-Q2,11287.2,501843.59,503398.79\r
FF-3001-DE01-L-N60-EUR,FY26-Q3,12843.56,576132.55,577081.5\r
FF-3001-PL04-L-N90-PLN,FY25-Q1,3921.83,815006.25,188682.7\r
FF-3001-PL04-L-N90-PLN,FY25-Q2,4829.05,993606.68,233042.08\r
FF-3001-PL04-L-N90-PLN,FY25-Q3,5386.25,1116225.18,262092.85\r
FF-3001-PL04-L-N90-PLN,FY25-Q4,3712.47,768310.49,180237.04\r
FF-3001-PL04-L-N90-PLN,FY26-Q1,4202.3,885885.09,208558.67\r
FF-3001-PL04-L-N90-PLN,FY26-Q2,5530.29,1174202.2,275745.62\r
FF-3001-PL04-L-N90-PLN,FY26-Q3,6087.75,1290827.34,303326.66\r
FF-3001-GB03-L-N60-GBP,FY25-Q1,8249.34,310443.51,369917.88\r
FF-3001-GB03-L-N60-GBP,FY25-Q2,10975.09,416440.77,489137.23\r
FF-3001-GB03-L-N60-GBP,FY25-Q3,12678.03,489257.8,569925.7\r
FF-3001-GB03-L-N60-GBP,FY25-Q4,7909.56,303089.07,353030.66\r
FF-3001-GB03-L-N60-GBP,FY26-Q1,8462.88,335307.67,387140.87\r
FF-3001-GB03-L-N60-GBP,FY26-Q2,11717.92,461781.54,533890.28\r
FF-3001-GB03-L-N60-GBP,FY26-Q3,12105.24,483636.11,551727.44\r
FF-3001-TR05-L-N90-TRY,FY25-Q1,10940.07,17119085.68,460844.06\r
FF-3001-TR05-L-N90-TRY,FY25-Q2,14757.35,26820019.76,624014.74\r
FF-3001-TR05-L-N90-TRY,FY25-Q3,16544.17,32682747.11,693822.19\r
FF-3001-TR05-L-N90-TRY,FY25-Q4,10656.89,22044593.26,447434.32\r
FF-3001-TR05-L-N90-TRY,FY26-Q1,11086.4,24301787.64,474471.78\r
FF-3001-TR05-L-N90-TRY,FY26-Q2,16176.12,36900267.49,689353.79\r
FF-3001-TR05-L-N90-TRY,FY26-Q3,16065.78,37996233.11,683244.98\r
FF-3002-GB03-L-N60-GBP,FY25-Q1,5826.33,178400.16,212379.82\r
FF-3002-GB03-L-N60-GBP,FY25-Q2,8139.78,251289.19,297761.25\r
FF-3002-GB03-L-N60-GBP,FY25-Q3,8874.86,278639.51,322863.01\r
FF-3002-GB03-L-N60-GBP,FY25-Q4,5703.87,177812.37,206655.0\r
FF-3002-GB03-L-N60-GBP,FY26-Q1,6023.25,194137.67,223655.14\r
FF-3002-GB03-L-N60-GBP,FY26-Q2,8523.21,273226.02,315933.55\r
FF-3002-GB03-L-N60-GBP,FY26-Q3,8630.3,280467.95,319660.37\r
FF-3002-MX06-L-N60-MXN,FY25-Q1,2589.24,2081164.18,95418.52\r
FF-3002-MX06-L-N60-MXN,FY25-Q2,3188.86,2572197.66,118931.46\r
FF-3002-MX06-L-N60-MXN,FY25-Q3,3652.79,2995636.3,137119.9\r
FF-3002-MX06-L-N60-MXN,FY25-Q4,2408.93,1956983.29,90965.86\r
FF-3002-MX06-L-N60-MXN,FY26-Q1,2792.29,2357369.26,108911.64\r
FF-3002-MX06-L-N60-MXN,FY26-Q2,3437.16,2982966.18,134307.47\r
FF-3002-MX06-L-N60-MXN,FY26-Q3,3496.65,3025115.6,138342.8\r
FF-3002-PL04-L-N60-PLN,FY25-Q1,5973.44,885242.85,204692.7\r
FF-3002-PL04-L-N60-PLN,FY25-Q2,6944.8,1022288.93,240221.66\r
FF-3002-PL04-L-N60-PLN,FY25-Q3,8621.74,1282379.93,300462.39\r
FF-3002-PL04-L-N60-PLN,FY25-Q4,5550.04,827030.96,195244.72\r
FF-3002-PL04-L-N60-PLN,FY26-Q1,5601.79,853030.15,201552.19\r
FF-3002-PL04-L-N60-PLN,FY26-Q2,7420.42,1141736.94,267466.49\r
FF-3002-PL04-L-N60-PLN,FY26-Q3,8360.58,1288800.52,303072.4\r
FF-3002-TR05-L-N60-TRY,FY25-Q1,1618.24,2226222.44,60088.17\r
FF-3002-TR05-L-N60-TRY,FY25-Q2,2225.75,3601324.46,83488.07\r
FF-3002-TR05-L-N60-TRY,FY25-Q3,2549.23,4540333.31,96488.02\r
FF-3002-TR05-L-N60-TRY,FY25-Q4,1528.44,2886656.72,58427.85\r
FF-3002-TR05-L-N60-TRY,FY26-Q1,1758.56,3564100.99,69482.28\r
FF-3002-TR05-L-N60-TRY,FY26-Q2,2292.66,4896772.59,91657.7\r
FF-3002-TR05-L-N60-TRY,FY26-Q3,2372.26,5319687.67,95363.42\r
FF-3002-TR05-L-N90-TRY,FY25-Q1,2642.84,3566128.74,96564.67\r
FF-3002-TR05-L-N90-TRY,FY25-Q2,3702.27,5792716.59,134248.74\r
FF-3002-TR05-L-N90-TRY,FY25-Q3,3585.74,6088546.66,129492.72\r
FF-3002-TR05-L-N90-TRY,FY25-Q4,2364.83,4197885.62,85244.16\r
FF-3002-TR05-L-N90-TRY,FY26-Q1,2779.58,5220158.86,101320.15\r
FF-3002-TR05-L-N90-TRY,FY26-Q2,3428.98,6690749.43,124702.01\r
FF-3002-TR05-L-N90-TRY,FY26-Q3,3690.02,7452807.48,134059.45\r
FF-3003-MX06-KG-N60-MXN,FY25-Q1,20968.94,1264134.65,57987.39\r
FF-3003-MX06-KG-N60-MXN,FY25-Q2,24946.66,1506248.25,69776.36\r
FF-3003-MX06-KG-N60-MXN,FY25-Q3,27107.82,1660759.2,76112.51\r
FF-3003-MX06-KG-N60-MXN,FY25-Q4,19266.35,1166923.84,54372.58\r
FF-3003-MX06-KG-N60-MXN,FY26-Q1,20258.33,1272574.75,58388.5\r
FF-3003-MX06-KG-N60-MXN,FY26-Q2,28605.4,1843493.49,83015.14\r
FF-3003-MX06-KG-N60-MXN,FY26-Q3,30286.28,1941838.83,88848.43\r
FF-3003-TR05-KG-N60-TRY,FY25-Q1,16676.59,1724671.94,46417.61\r
FF-3003-TR05-KG-N60-TRY,FY25-Q2,22810.27,2759704.77,63814.57\r
FF-3003-TR05-KG-N60-TRY,FY25-Q3,24478.94,3242577.47,68943.4\r
FF-3003-TR05-KG-N60-TRY,FY25-Q4,16471.44,2301283.16,46570.95\r
FF-3003-TR05-KG-N60-TRY,FY26-Q1,17045.6,2541964.94,49666.18\r
FF-3003-TR05-KG-N60-TRY,FY26-Q2,22592.96,3531673.72,65927.55\r
FF-3003-TR05-KG-N60-TRY,FY26-Q3,25373.34,4142012.01,74777.47\r
FF-3003-PL04-KG-N60-PLN,FY25-Q1,25150.01,301348.4,69825.3\r
FF-3003-PL04-KG-N60-PLN,FY25-Q2,37008.24,436374.57,102329.58\r
FF-3003-PL04-KG-N60-PLN,FY25-Q3,35439.27,418319.33,98282.45\r
FF-3003-PL04-KG-N60-PLN,FY25-Q4,24622.45,288477.92,67697.95\r
FF-3003-PL04-KG-N60-PLN,FY26-Q1,28048.76,332706.42,78349.36\r
FF-3003-PL04-KG-N60-PLN,FY26-Q2,37057.75,440028.55,103838.46\r
FF-3003-PL04-KG-N60-PLN,FY26-Q3,36476.57,429914.23,101593.14\r
FF-3003-NL02-KG-N30-EUR,FY25-Q1,20575.77,56069.75,56239.25\r
FF-3003-NL02-KG-N30-EUR,FY25-Q2,26607.86,72182.38,72385.94\r
FF-3003-NL02-KG-N30-EUR,FY25-Q3,30558.71,82528.69,82328.84\r
FF-3003-NL02-KG-N30-EUR,FY25-Q4,20758.66,55810.77,55841.03\r
FF-3003-NL02-KG-N30-EUR,FY26-Q1,23457.09,64038.58,64292.29\r
FF-3003-NL02-KG-N30-EUR,FY26-Q2,29234.92,79454.44,79775.04\r
FF-3003-NL02-KG-N30-EUR,FY26-Q3,32279.47,87335.61,87622.79\r
FP-4001-MX06-TH-N60-USD,FY25-Q1,773.78,365081.53,339782.27\r
FP-4001-MX06-TH-N60-USD,FY25-Q2,1142.51,542765.15,484663.41\r
FP-4001-MX06-TH-N60-USD,FY25-Q3,1204.08,602724.69,520652.43\r
FP-4001-MX06-TH-N60-USD,FY25-Q4,813.89,419979.54,361329.44\r
FP-4001-MX06-TH-N60-USD,FY26-Q1,797.27,429185.48,364210.53\r
FP-4001-MX06-TH-N60-USD,FY26-Q2,1083.22,566984.01,486414.21\r
FP-4001-MX06-TH-N60-USD,FY26-Q3,1245.3,670689.06,576004.22\r
FP-4001-TR05-TH-N60-TRY,FY25-Q1,485.41,7609726.56,205967.96\r
FP-4001-TR05-TH-N60-TRY,FY25-Q2,656.88,11643966.87,270438.02\r
FP-4001-TR05-TH-N60-TRY,FY25-Q3,713.93,14151134.13,302767.91\r
FP-4001-TR05-TH-N60-TRY,FY25-Q4,468.46,10150594.17,206160.27\r
FP-4001-TR05-TH-N60-TRY,FY26-Q1,495.3,11615833.81,227246.2\r
FP-4001-TR05-TH-N60-TRY,FY26-Q2,666.12,16083551.35,300111.09\r
FP-4001-TR05-TH-N60-TRY,FY26-Q3,712.43,18605523.96,334060.88\r
FP-4001-NL02-TH-N60-EUR,FY25-Q1,1284.11,546178.14,546540.07\r
FP-4001-NL02-TH-N60-EUR,FY25-Q2,1687.14,690925.07,689673.63\r
FP-4001-NL02-TH-N60-EUR,FY25-Q3,1980.34,825089.08,824408.98\r
FP-4001-NL02-TH-N60-EUR,FY25-Q4,1185.0,509739.33,512012.83\r
FP-4001-NL02-TH-N60-EUR,FY26-Q1,1277.2,566055.9,565837.96\r
FP-4001-NL02-TH-N60-EUR,FY26-Q2,1693.83,734503.01,736110.04\r
FP-4001-NL02-TH-N60-EUR,FY26-Q3,1777.23,795128.76,795782.52\r
FP-4002-DE01-TH-N90-EUR,FY25-Q1,907.7,258864.23,258702.03\r
FP-4002-DE01-TH-N90-EUR,FY25-Q2,1258.83,352706.25,351428.49\r
FP-4002-DE01-TH-N90-EUR,FY25-Q3,1282.92,351069.93,351186.58\r
FP-4002-DE01-TH-N90-EUR,FY25-Q4,840.67,226408.81,227025.83\r
FP-4002-DE01-TH-N90-EUR,FY26-Q1,897.79,248848.92,248900.66\r
FP-4002-DE01-TH-N90-EUR,FY26-Q2,1325.77,373843.52,374610.48\r
FP-4002-DE01-TH-N90-EUR,FY26-Q3,1308.84,375394.2,375938.51\r
FP-4002-PL04-TH-N60-PLN,FY25-Q1,1093.14,1632359.57,377410.95\r
FP-4002-PL04-TH-N60-PLN,FY25-Q2,1413.5,2034472.89,478795.1\r
FP-4002-PL04-TH-N60-PLN,FY25-Q3,1516.94,2128158.87,496099.88\r
FP-4002-PL04-TH-N60-PLN,FY25-Q4,962.35,1314831.13,308086.35\r
FP-4002-PL04-TH-N60-PLN,FY26-Q1,1029.91,1433061.54,338581.47\r
FP-4002-PL04-TH-N60-PLN,FY26-Q2,1508.31,2130789.55,502852.55\r
FP-4002-PL04-TH-N60-PLN,FY26-Q3,1493.06,2122960.68,498655.32\r
FP-4002-MX06-TH-N60-MXN,FY25-Q1,356.28,2678338.59,123085.52\r
FP-4002-MX06-TH-N60-MXN,FY25-Q2,467.09,3417494.26,157947.61\r
FP-4002-MX06-TH-N60-MXN,FY25-Q3,490.54,3518091.21,161604.87\r
FP-4002-MX06-TH-N60-MXN,FY25-Q4,339.61,2344052.81,108768.68\r
FP-4002-MX06-TH-N60-MXN,FY26-Q1,362.45,2589489.78,118859.23\r
FP-4002-MX06-TH-N60-MXN,FY26-Q2,498.46,3676381.26,166423.79\r
FP-4002-MX06-TH-N60-MXN,FY26-Q3,530.18,3913957.38,178055.58\r
FP-4002-GB03-TH-N60-GBP,FY25-Q1,1044.57,291345.96,345621.42\r
FP-4002-GB03-TH-N60-GBP,FY25-Q2,1290.44,354140.0,419371.34\r
FP-4002-GB03-TH-N60-GBP,FY25-Q3,1362.44,368901.95,426967.0\r
FP-4002-GB03-TH-N60-GBP,FY25-Q4,898.75,236214.06,276614.68\r
FP-4002-GB03-TH-N60-GBP,FY26-Q1,1010.4,275187.16,317743.0\r
FP-4002-GB03-TH-N60-GBP,FY26-Q2,1392.03,381041.62,440583.92\r
FP-4002-GB03-TH-N60-GBP,FY26-Q3,1418.75,397773.52,452499.35\r
PKG-5009-NL02-TH-N30-EUR,FY26-Q3,19616.73,128786.65,129380.81\r
PKG-5005-TR05-TH-N30-TRY,FY26-Q3,22029.2,12685500.91,229334.26\r
PKG-5005-PL04-TH-N90-PLN,FY26-Q3,11558.18,535518.83,125778.47\r
PKG-5008-TR05-TH-N90-TRY,FY26-Q3,506.19,8353660.72,149709.67\r
`,b=`cycle,key,quarter,index,feedstock,conversion,forex\r
Nov-25,PKG-1001-GB03-TH-N90-GBP,FY25-Q2,-0.017889,0.000823,0.000483,-0.019195\r
Nov-25,PKG-1001-GB03-TH-N90-GBP,FY25-Q3,-0.03509,-0.026213,0.0005,-0.009376\r
Nov-25,PKG-1001-GB03-TH-N90-GBP,FY25-Q4,0.00953,0.013706,0.00084,-0.005015\r
Nov-25,PKG-1001-GB03-TH-N90-GBP,FY26-Q1,0.031292,0.031555,0.000678,-0.000941\r
Nov-25,PKG-1001-GB03-TH-N90-GBP,FY26-Q2,0.023373,0.012449,0.00064,0.010284\r
Nov-25,PKG-1001-GB03-TH-N90-GBP,FY26-Q3,0.004222,-0.007062,0.000679,0.010604\r
Nov-25,PKG-1001-GB03-TH-N90-GBP,FY26-Q4,0.029788,0.028141,0.000735,0.000912\r
Nov-25,PKG-1001-GB03-TH-N90-GBP,FY27-Q1,0.023677,0.01582,0.00054,0.007317\r
Nov-25,PKG-1001-GB03-TH-N90-GBP,FY27-Q2,0.002655,0.013376,0.000605,-0.011326\r
Nov-25,PKG-1001-GB03-TH-N90-GBP,FY27-Q3,0.003461,0.001839,0.000448,0.001174\r
Nov-25,PKG-1001-GB03-TH-N90-GBP,FY27-Q4,0.019357,0.017053,0.000572,0.001733\r
Feb-26,PKG-1001-GB03-TH-N90-GBP,FY25-Q2,-0.017703,0.000823,0.000669,-0.019195\r
Feb-26,PKG-1001-GB03-TH-N90-GBP,FY25-Q3,-0.035144,-0.026213,0.000446,-0.009376\r
Feb-26,PKG-1001-GB03-TH-N90-GBP,FY25-Q4,0.01166,0.013706,0.000451,-0.002497\r
Feb-26,PKG-1001-GB03-TH-N90-GBP,FY26-Q1,0.031883,0.029221,0.000429,0.002233\r
Feb-26,PKG-1001-GB03-TH-N90-GBP,FY26-Q2,0.01066,0.010141,0.000649,-0.00013\r
Feb-26,PKG-1001-GB03-TH-N90-GBP,FY26-Q3,0.00336,-0.01045,0.000441,0.013368\r
Feb-26,PKG-1001-GB03-TH-N90-GBP,FY26-Q4,0.02139,0.026225,0.000716,-0.005551\r
Feb-26,PKG-1001-GB03-TH-N90-GBP,FY27-Q1,0.016679,0.015825,0.000733,0.000121\r
Feb-26,PKG-1001-GB03-TH-N90-GBP,FY27-Q2,0.004524,0.006514,0.000611,-0.002601\r
Feb-26,PKG-1001-GB03-TH-N90-GBP,FY27-Q3,0.013717,0.004684,0.000498,0.008535\r
Feb-26,PKG-1001-GB03-TH-N90-GBP,FY27-Q4,0.013079,0.009212,0.000663,0.003203\r
Aug-26,PKG-1001-GB03-TH-N90-GBP,FY25-Q2,-0.017749,0.000823,0.000623,-0.019195\r
Aug-26,PKG-1001-GB03-TH-N90-GBP,FY25-Q3,-0.034929,-0.026213,0.000661,-0.009376\r
Aug-26,PKG-1001-GB03-TH-N90-GBP,FY25-Q4,0.011819,0.013706,0.000611,-0.002497\r
Aug-26,PKG-1001-GB03-TH-N90-GBP,FY26-Q1,0.031066,0.029221,0.000675,0.00117\r
Aug-26,PKG-1001-GB03-TH-N90-GBP,FY26-Q2,0.010834,0.009406,0.000425,0.001003\r
Aug-26,PKG-1001-GB03-TH-N90-GBP,FY26-Q3,-0.002699,-0.011559,0.000578,0.008283\r
Aug-26,PKG-1001-GB03-TH-N90-GBP,FY26-Q4,0.030234,0.022345,0.000679,0.00721\r
Aug-26,PKG-1001-GB03-TH-N90-GBP,FY27-Q1,0.015511,0.014916,0.000668,-7.3e-05\r
Aug-26,PKG-1001-GB03-TH-N90-GBP,FY27-Q2,0.007482,0.007404,0.000675,-0.000597\r
Aug-26,PKG-1001-GB03-TH-N90-GBP,FY27-Q3,-0.000284,-0.002817,0.000695,0.001839\r
Aug-26,PKG-1001-GB03-TH-N90-GBP,FY27-Q4,0.011286,0.006575,0.00047,0.00424\r
Oct-26,PKG-1001-GB03-TH-N90-GBP,FY25-Q2,-0.017703,0.000823,0.000669,-0.019195\r
Oct-26,PKG-1001-GB03-TH-N90-GBP,FY25-Q3,-0.035149,-0.026213,0.000441,-0.009376\r
Oct-26,PKG-1001-GB03-TH-N90-GBP,FY25-Q4,0.01188,0.013706,0.000672,-0.002497\r
Oct-26,PKG-1001-GB03-TH-N90-GBP,FY26-Q1,0.030912,0.029221,0.00052,0.00117\r
Oct-26,PKG-1001-GB03-TH-N90-GBP,FY26-Q2,0.011272,0.009406,0.000863,0.001003\r
Oct-26,PKG-1001-GB03-TH-N90-GBP,FY26-Q3,-0.00106,-0.011559,0.000843,0.009656\r
Oct-26,PKG-1001-GB03-TH-N90-GBP,FY26-Q4,0.029856,0.023615,0.000863,0.005377\r
Oct-26,PKG-1001-GB03-TH-N90-GBP,FY27-Q1,0.004521,0.008663,0.000609,-0.00475\r
Oct-26,PKG-1001-GB03-TH-N90-GBP,FY27-Q2,0.00789,0.002234,0.000482,0.005175\r
Oct-26,PKG-1001-GB03-TH-N90-GBP,FY27-Q3,-0.002603,-0.004216,0.000529,0.001083\r
Oct-26,PKG-1001-GB03-TH-N90-GBP,FY27-Q4,-0.003506,0.00085,0.000585,-0.004941\r
Nov-25,PKG-1001-TR05-TH-N60-TRY,FY25-Q2,0.073219,0.000823,0.00984,0.062555\r
Nov-25,PKG-1001-TR05-TH-N60-TRY,FY25-Q3,0.011207,-0.026213,0.008552,0.028868\r
Nov-25,PKG-1001-TR05-TH-N60-TRY,FY25-Q4,0.047288,0.013706,0.008443,0.02514\r
Nov-25,PKG-1001-TR05-TH-N60-TRY,FY26-Q1,0.061044,0.031555,0.006686,0.022802\r
Nov-25,PKG-1001-TR05-TH-N60-TRY,FY26-Q2,0.043503,0.012449,0.009497,0.021557\r
Nov-25,PKG-1001-TR05-TH-N60-TRY,FY26-Q3,0.032397,-0.007062,0.009739,0.029719\r
Nov-25,PKG-1001-TR05-TH-N60-TRY,FY26-Q4,0.066038,0.028141,0.006085,0.031812\r
Nov-25,PKG-1001-TR05-TH-N60-TRY,FY27-Q1,0.039973,0.01582,0.008751,0.015402\r
Nov-25,PKG-1001-TR05-TH-N60-TRY,FY27-Q2,0.050037,0.013376,0.009484,0.027176\r
Nov-25,PKG-1001-TR05-TH-N60-TRY,FY27-Q3,0.020928,0.001839,0.007239,0.011849\r
Nov-25,PKG-1001-TR05-TH-N60-TRY,FY27-Q4,0.048735,0.017053,0.007644,0.024038\r
Feb-26,PKG-1001-TR05-TH-N60-TRY,FY25-Q2,0.071293,0.000823,0.007915,0.062555\r
Feb-26,PKG-1001-TR05-TH-N60-TRY,FY25-Q3,0.011405,-0.026213,0.00875,0.028868\r
Feb-26,PKG-1001-TR05-TH-N60-TRY,FY25-Q4,0.049889,0.013706,0.007748,0.028436\r
Feb-26,PKG-1001-TR05-TH-N60-TRY,FY26-Q1,0.046135,0.029221,0.005891,0.011022\r
Feb-26,PKG-1001-TR05-TH-N60-TRY,FY26-Q2,0.042794,0.010141,0.008653,0.024\r
Feb-26,PKG-1001-TR05-TH-N60-TRY,FY26-Q3,0.023989,-0.01045,0.00956,0.024878\r
Feb-26,PKG-1001-TR05-TH-N60-TRY,FY26-Q4,0.06532,0.026225,0.007048,0.032047\r
Feb-26,PKG-1001-TR05-TH-N60-TRY,FY27-Q1,0.045051,0.015825,0.006896,0.02233\r
Feb-26,PKG-1001-TR05-TH-N60-TRY,FY27-Q2,0.027479,0.006514,0.007345,0.01362\r
Feb-26,PKG-1001-TR05-TH-N60-TRY,FY27-Q3,0.042771,0.004684,0.008564,0.029524\r
Feb-26,PKG-1001-TR05-TH-N60-TRY,FY27-Q4,0.043179,0.009212,0.009816,0.024151\r
Aug-26,PKG-1001-TR05-TH-N60-TRY,FY25-Q2,0.071676,0.000823,0.008298,0.062555\r
Aug-26,PKG-1001-TR05-TH-N60-TRY,FY25-Q3,0.013072,-0.026213,0.010418,0.028868\r
Aug-26,PKG-1001-TR05-TH-N60-TRY,FY25-Q4,0.048935,0.013706,0.006793,0.028436\r
Aug-26,PKG-1001-TR05-TH-N60-TRY,FY26-Q1,0.051078,0.029221,0.005935,0.015922\r
Aug-26,PKG-1001-TR05-TH-N60-TRY,FY26-Q2,0.045986,0.009406,0.009011,0.027568\r
Aug-26,PKG-1001-TR05-TH-N60-TRY,FY26-Q3,0.016232,-0.011559,0.008932,0.01886\r
Aug-26,PKG-1001-TR05-TH-N60-TRY,FY26-Q4,0.063994,0.022345,0.007134,0.034515\r
Aug-26,PKG-1001-TR05-TH-N60-TRY,FY27-Q1,0.053082,0.014916,0.009165,0.029001\r
Aug-26,PKG-1001-TR05-TH-N60-TRY,FY27-Q2,0.042105,0.007404,0.008918,0.025782\r
Aug-26,PKG-1001-TR05-TH-N60-TRY,FY27-Q3,0.018157,-0.002817,0.007931,0.013043\r
Aug-26,PKG-1001-TR05-TH-N60-TRY,FY27-Q4,0.033576,0.006575,0.007307,0.019693\r
Oct-26,PKG-1001-TR05-TH-N60-TRY,FY25-Q2,0.072548,0.000823,0.00917,0.062555\r
Oct-26,PKG-1001-TR05-TH-N60-TRY,FY25-Q3,0.009221,-0.026213,0.006567,0.028868\r
Oct-26,PKG-1001-TR05-TH-N60-TRY,FY25-Q4,0.049396,0.013706,0.007255,0.028436\r
Oct-26,PKG-1001-TR05-TH-N60-TRY,FY26-Q1,0.050276,0.029221,0.005133,0.015922\r
Oct-26,PKG-1001-TR05-TH-N60-TRY,FY26-Q2,0.046577,0.009406,0.009603,0.027568\r
Oct-26,PKG-1001-TR05-TH-N60-TRY,FY26-Q3,0.018192,-0.011559,0.006365,0.023387\r
Oct-26,PKG-1001-TR05-TH-N60-TRY,FY26-Q4,0.054981,0.023615,0.005804,0.025562\r
Oct-26,PKG-1001-TR05-TH-N60-TRY,FY27-Q1,0.047296,0.008663,0.006354,0.032279\r
Oct-26,PKG-1001-TR05-TH-N60-TRY,FY27-Q2,0.026243,0.002234,0.00692,0.017089\r
Oct-26,PKG-1001-TR05-TH-N60-TRY,FY27-Q3,0.035432,-0.004216,0.010137,0.029511\r
Oct-26,PKG-1001-TR05-TH-N60-TRY,FY27-Q4,0.014706,0.00085,0.00675,0.007106\r
Nov-25,PKG-1002-DE01-TH-N30-EUR,FY25-Q2,-0.022326,0.000823,0.000507,-0.023656\r
Nov-25,PKG-1002-DE01-TH-N30-EUR,FY25-Q3,-0.043906,-0.026213,0.000847,-0.018539\r
Nov-25,PKG-1002-DE01-TH-N30-EUR,FY25-Q4,0.018689,0.013706,0.000694,0.004289\r
Nov-25,PKG-1002-DE01-TH-N30-EUR,FY26-Q1,0.021934,0.031555,0.00084,-0.010462\r
Nov-25,PKG-1002-DE01-TH-N30-EUR,FY26-Q2,0.020106,0.012449,0.000646,0.007011\r
Nov-25,PKG-1002-DE01-TH-N30-EUR,FY26-Q3,-0.004995,-0.007062,0.000688,0.001379\r
Nov-25,PKG-1002-DE01-TH-N30-EUR,FY26-Q4,0.034958,0.028141,0.000598,0.006219\r
Nov-25,PKG-1002-DE01-TH-N30-EUR,FY27-Q1,0.019043,0.01582,0.000578,0.002645\r
Nov-25,PKG-1002-DE01-TH-N30-EUR,FY27-Q2,0.013697,0.013376,0.00068,-0.00036\r
Nov-25,PKG-1002-DE01-TH-N30-EUR,FY27-Q3,-0.000337,0.001839,0.000562,-0.002738\r
Nov-25,PKG-1002-DE01-TH-N30-EUR,FY27-Q4,0.016486,0.017053,0.00064,-0.001207\r
Feb-26,PKG-1002-DE01-TH-N30-EUR,FY25-Q2,-0.022032,0.000823,0.000801,-0.023656\r
Feb-26,PKG-1002-DE01-TH-N30-EUR,FY25-Q3,-0.044219,-0.026213,0.000534,-0.018539\r
Feb-26,PKG-1002-DE01-TH-N30-EUR,FY25-Q4,0.01562,0.013706,0.000635,0.001279\r
Feb-26,PKG-1002-DE01-TH-N30-EUR,FY26-Q1,0.025076,0.029221,0.000575,-0.004721\r
Feb-26,PKG-1002-DE01-TH-N30-EUR,FY26-Q2,0.006581,0.010141,0.000422,-0.003982\r
Feb-26,PKG-1002-DE01-TH-N30-EUR,FY26-Q3,-0.002667,-0.01045,0.000772,0.007011\r
Feb-26,PKG-1002-DE01-TH-N30-EUR,FY26-Q4,0.03101,0.026225,0.000631,0.004154\r
Feb-26,PKG-1002-DE01-TH-N30-EUR,FY27-Q1,0.012955,0.015825,0.000752,-0.003621\r
Feb-26,PKG-1002-DE01-TH-N30-EUR,FY27-Q2,0.008272,0.006514,0.000669,0.001088\r
Feb-26,PKG-1002-DE01-TH-N30-EUR,FY27-Q3,0.010555,0.004684,0.000764,0.005107\r
Feb-26,PKG-1002-DE01-TH-N30-EUR,FY27-Q4,0.01065,0.009212,0.00067,0.000768\r
Aug-26,PKG-1002-DE01-TH-N30-EUR,FY25-Q2,-0.022266,0.000823,0.000567,-0.023656\r
Aug-26,PKG-1002-DE01-TH-N30-EUR,FY25-Q3,-0.044002,-0.026213,0.00075,-0.018539\r
Aug-26,PKG-1002-DE01-TH-N30-EUR,FY25-Q4,0.015601,0.013706,0.000616,0.001279\r
Aug-26,PKG-1002-DE01-TH-N30-EUR,FY26-Q1,0.0235,0.029221,0.000659,-0.00638\r
Aug-26,PKG-1002-DE01-TH-N30-EUR,FY26-Q2,0.014024,0.009406,0.000745,0.003873\r
Aug-26,PKG-1002-DE01-TH-N30-EUR,FY26-Q3,-0.011296,-0.011559,0.000721,-0.000457\r
Aug-26,PKG-1002-DE01-TH-N30-EUR,FY26-Q4,0.032915,0.022345,0.000604,0.009966\r
Aug-26,PKG-1002-DE01-TH-N30-EUR,FY27-Q1,0.015388,0.014916,0.000584,-0.000112\r
Aug-26,PKG-1002-DE01-TH-N30-EUR,FY27-Q2,0.014124,0.007404,0.000558,0.006163\r
Aug-26,PKG-1002-DE01-TH-N30-EUR,FY27-Q3,-0.002936,-0.002817,0.000715,-0.000834\r
Aug-26,PKG-1002-DE01-TH-N30-EUR,FY27-Q4,0.008002,0.006575,0.000552,0.000875\r
Oct-26,PKG-1002-DE01-TH-N30-EUR,FY25-Q2,-0.022247,0.000823,0.000586,-0.023656\r
Oct-26,PKG-1002-DE01-TH-N30-EUR,FY25-Q3,-0.044016,-0.026213,0.000737,-0.018539\r
Oct-26,PKG-1002-DE01-TH-N30-EUR,FY25-Q4,0.01553,0.013706,0.000545,0.001279\r
Oct-26,PKG-1002-DE01-TH-N30-EUR,FY26-Q1,0.023471,0.029221,0.00063,-0.00638\r
Oct-26,PKG-1002-DE01-TH-N30-EUR,FY26-Q2,0.014009,0.009406,0.00073,0.003873\r
Oct-26,PKG-1002-DE01-TH-N30-EUR,FY26-Q3,-0.008949,-0.011559,0.000687,0.001923\r
Oct-26,PKG-1002-DE01-TH-N30-EUR,FY26-Q4,0.028368,0.023615,0.00068,0.004073\r
Oct-26,PKG-1002-DE01-TH-N30-EUR,FY27-Q1,0.011146,0.008663,0.000688,0.001795\r
Oct-26,PKG-1002-DE01-TH-N30-EUR,FY27-Q2,0.001019,0.002234,0.000584,-0.001799\r
Oct-26,PKG-1002-DE01-TH-N30-EUR,FY27-Q3,0.005613,-0.004216,0.000571,0.009258\r
Oct-26,PKG-1002-DE01-TH-N30-EUR,FY27-Q4,-0.004493,0.00085,0.000577,-0.00592\r
Nov-25,PKG-1002-PL04-TH-N90-USD,FY25-Q2,-0.02821,0.000823,0.001342,-0.030375\r
Nov-25,PKG-1002-PL04-TH-N90-USD,FY25-Q3,-0.041369,-0.026213,0.001112,-0.016268\r
Nov-25,PKG-1002-PL04-TH-N90-USD,FY25-Q4,0.018196,0.013706,0.001142,0.003348\r
Nov-25,PKG-1002-PL04-TH-N90-USD,FY26-Q1,0.016952,0.031555,0.001375,-0.015979\r
Nov-25,PKG-1002-PL04-TH-N90-USD,FY26-Q2,0.02949,0.012449,0.001064,0.015977\r
Nov-25,PKG-1002-PL04-TH-N90-USD,FY26-Q3,-0.005006,-0.007062,0.001251,0.000804\r
Nov-25,PKG-1002-PL04-TH-N90-USD,FY26-Q4,0.023098,0.028141,0.001256,-0.006299\r
Nov-25,PKG-1002-PL04-TH-N90-USD,FY27-Q1,0.02354,0.01582,0.00135,0.00637\r
Nov-25,PKG-1002-PL04-TH-N90-USD,FY27-Q2,0.011597,0.013376,0.000839,-0.002618\r
Nov-25,PKG-1002-PL04-TH-N90-USD,FY27-Q3,-0.002351,0.001839,0.001399,-0.005589\r
Nov-25,PKG-1002-PL04-TH-N90-USD,FY27-Q4,0.011316,0.017053,0.001268,-0.007004\r
Feb-26,PKG-1002-PL04-TH-N90-USD,FY25-Q2,-0.028349,0.000823,0.001204,-0.030375\r
Feb-26,PKG-1002-PL04-TH-N90-USD,FY25-Q3,-0.041595,-0.026213,0.000887,-0.016268\r
Feb-26,PKG-1002-PL04-TH-N90-USD,FY25-Q4,0.013617,0.013706,0.000978,-0.001067\r
Feb-26,PKG-1002-PL04-TH-N90-USD,FY26-Q1,0.01841,0.029221,0.001124,-0.011936\r
Feb-26,PKG-1002-PL04-TH-N90-USD,FY26-Q2,0.012582,0.010141,0.000844,0.001597\r
Feb-26,PKG-1002-PL04-TH-N90-USD,FY26-Q3,-0.002926,-0.01045,0.001204,0.00632\r
Feb-26,PKG-1002-PL04-TH-N90-USD,FY26-Q4,0.02949,0.026225,0.001024,0.002241\r
Feb-26,PKG-1002-PL04-TH-N90-USD,FY27-Q1,0.010266,0.015825,0.001596,-0.007154\r
Feb-26,PKG-1002-PL04-TH-N90-USD,FY27-Q2,0.00596,0.006514,0.000986,-0.001541\r
Feb-26,PKG-1002-PL04-TH-N90-USD,FY27-Q3,0.01794,0.004684,0.000918,0.012338\r
Feb-26,PKG-1002-PL04-TH-N90-USD,FY27-Q4,0.007779,0.009212,0.001083,-0.002516\r
Aug-26,PKG-1002-PL04-TH-N90-USD,FY25-Q2,-0.028293,0.000823,0.001259,-0.030375\r
Aug-26,PKG-1002-PL04-TH-N90-USD,FY25-Q3,-0.041358,-0.026213,0.001124,-0.016268\r
Aug-26,PKG-1002-PL04-TH-N90-USD,FY25-Q4,0.013917,0.013706,0.001278,-0.001067\r
Aug-26,PKG-1002-PL04-TH-N90-USD,FY26-Q1,0.021978,0.029221,0.00144,-0.008684\r
Aug-26,PKG-1002-PL04-TH-N90-USD,FY26-Q2,0.016889,0.009406,0.001253,0.00623\r
Aug-26,PKG-1002-PL04-TH-N90-USD,FY26-Q3,-0.011681,-0.011559,0.000983,-0.001104\r
Aug-26,PKG-1002-PL04-TH-N90-USD,FY26-Q4,0.025985,0.022345,0.001323,0.002317\r
Aug-26,PKG-1002-PL04-TH-N90-USD,FY27-Q1,0.018082,0.014916,0.001301,0.001865\r
Aug-26,PKG-1002-PL04-TH-N90-USD,FY27-Q2,0.018319,0.007404,0.000982,0.009932\r
Aug-26,PKG-1002-PL04-TH-N90-USD,FY27-Q3,-0.013259,-0.002817,0.001116,-0.011557\r
Aug-26,PKG-1002-PL04-TH-N90-USD,FY27-Q4,0.01579,0.006575,0.0014,0.007814\r
Oct-26,PKG-1002-PL04-TH-N90-USD,FY25-Q2,-0.02848,0.000823,0.001073,-0.030375\r
Oct-26,PKG-1002-PL04-TH-N90-USD,FY25-Q3,-0.041155,-0.026213,0.001326,-0.016268\r
Oct-26,PKG-1002-PL04-TH-N90-USD,FY25-Q4,0.013922,0.013706,0.001284,-0.001067\r
Oct-26,PKG-1002-PL04-TH-N90-USD,FY26-Q1,0.021436,0.029221,0.000899,-0.008684\r
Oct-26,PKG-1002-PL04-TH-N90-USD,FY26-Q2,0.016816,0.009406,0.00118,0.00623\r
Oct-26,PKG-1002-PL04-TH-N90-USD,FY26-Q3,-0.010806,-0.011559,0.001169,-0.000416\r
Oct-26,PKG-1002-PL04-TH-N90-USD,FY26-Q4,0.03114,0.023615,0.001224,0.006301\r
Oct-26,PKG-1002-PL04-TH-N90-USD,FY27-Q1,0.011797,0.008663,0.001249,0.001885\r
Oct-26,PKG-1002-PL04-TH-N90-USD,FY27-Q2,-0.001883,0.002234,0.001068,-0.005185\r
Oct-26,PKG-1002-PL04-TH-N90-USD,FY27-Q3,-0.001436,-0.004216,0.00077,0.00201\r
Oct-26,PKG-1002-PL04-TH-N90-USD,FY27-Q4,-0.003107,0.00085,0.00114,-0.005098\r
Nov-25,PKG-1002-GB03-TH-N90-USD,FY25-Q2,-0.017889,0.000823,0.000483,-0.019195\r
Nov-25,PKG-1002-GB03-TH-N90-USD,FY25-Q3,-0.03509,-0.026213,0.0005,-0.009376\r
Nov-25,PKG-1002-GB03-TH-N90-USD,FY25-Q4,0.00953,0.013706,0.00084,-0.005015\r
Nov-25,PKG-1002-GB03-TH-N90-USD,FY26-Q1,0.031292,0.031555,0.000678,-0.000941\r
Nov-25,PKG-1002-GB03-TH-N90-USD,FY26-Q2,0.023373,0.012449,0.00064,0.010284\r
Nov-25,PKG-1002-GB03-TH-N90-USD,FY26-Q3,0.004222,-0.007062,0.000679,0.010604\r
Nov-25,PKG-1002-GB03-TH-N90-USD,FY26-Q4,0.029788,0.028141,0.000735,0.000912\r
Nov-25,PKG-1002-GB03-TH-N90-USD,FY27-Q1,0.023677,0.01582,0.00054,0.007317\r
Nov-25,PKG-1002-GB03-TH-N90-USD,FY27-Q2,0.002655,0.013376,0.000605,-0.011326\r
Nov-25,PKG-1002-GB03-TH-N90-USD,FY27-Q3,0.003461,0.001839,0.000448,0.001174\r
Nov-25,PKG-1002-GB03-TH-N90-USD,FY27-Q4,0.019357,0.017053,0.000572,0.001733\r
Feb-26,PKG-1002-GB03-TH-N90-USD,FY25-Q2,-0.017703,0.000823,0.000669,-0.019195\r
Feb-26,PKG-1002-GB03-TH-N90-USD,FY25-Q3,-0.035144,-0.026213,0.000446,-0.009376\r
Feb-26,PKG-1002-GB03-TH-N90-USD,FY25-Q4,0.01166,0.013706,0.000451,-0.002497\r
Feb-26,PKG-1002-GB03-TH-N90-USD,FY26-Q1,0.031883,0.029221,0.000429,0.002233\r
Feb-26,PKG-1002-GB03-TH-N90-USD,FY26-Q2,0.01066,0.010141,0.000649,-0.00013\r
Feb-26,PKG-1002-GB03-TH-N90-USD,FY26-Q3,0.00336,-0.01045,0.000441,0.013368\r
Feb-26,PKG-1002-GB03-TH-N90-USD,FY26-Q4,0.02139,0.026225,0.000716,-0.005551\r
Feb-26,PKG-1002-GB03-TH-N90-USD,FY27-Q1,0.016679,0.015825,0.000733,0.000121\r
Feb-26,PKG-1002-GB03-TH-N90-USD,FY27-Q2,0.004524,0.006514,0.000611,-0.002601\r
Feb-26,PKG-1002-GB03-TH-N90-USD,FY27-Q3,0.013717,0.004684,0.000498,0.008535\r
Feb-26,PKG-1002-GB03-TH-N90-USD,FY27-Q4,0.013079,0.009212,0.000663,0.003203\r
Aug-26,PKG-1002-GB03-TH-N90-USD,FY25-Q2,-0.017749,0.000823,0.000623,-0.019195\r
Aug-26,PKG-1002-GB03-TH-N90-USD,FY25-Q3,-0.034929,-0.026213,0.000661,-0.009376\r
Aug-26,PKG-1002-GB03-TH-N90-USD,FY25-Q4,0.011819,0.013706,0.000611,-0.002497\r
Aug-26,PKG-1002-GB03-TH-N90-USD,FY26-Q1,0.031066,0.029221,0.000675,0.00117\r
Aug-26,PKG-1002-GB03-TH-N90-USD,FY26-Q2,0.010834,0.009406,0.000425,0.001003\r
Aug-26,PKG-1002-GB03-TH-N90-USD,FY26-Q3,-0.002699,-0.011559,0.000578,0.008283\r
Aug-26,PKG-1002-GB03-TH-N90-USD,FY26-Q4,0.030234,0.022345,0.000679,0.00721\r
Aug-26,PKG-1002-GB03-TH-N90-USD,FY27-Q1,0.015511,0.014916,0.000668,-7.3e-05\r
Aug-26,PKG-1002-GB03-TH-N90-USD,FY27-Q2,0.007482,0.007404,0.000675,-0.000597\r
Aug-26,PKG-1002-GB03-TH-N90-USD,FY27-Q3,-0.000284,-0.002817,0.000695,0.001839\r
Aug-26,PKG-1002-GB03-TH-N90-USD,FY27-Q4,0.011286,0.006575,0.00047,0.00424\r
Oct-26,PKG-1002-GB03-TH-N90-USD,FY25-Q2,-0.017703,0.000823,0.000669,-0.019195\r
Oct-26,PKG-1002-GB03-TH-N90-USD,FY25-Q3,-0.035149,-0.026213,0.000441,-0.009376\r
Oct-26,PKG-1002-GB03-TH-N90-USD,FY25-Q4,0.01188,0.013706,0.000672,-0.002497\r
Oct-26,PKG-1002-GB03-TH-N90-USD,FY26-Q1,0.030912,0.029221,0.00052,0.00117\r
Oct-26,PKG-1002-GB03-TH-N90-USD,FY26-Q2,0.011272,0.009406,0.000863,0.001003\r
Oct-26,PKG-1002-GB03-TH-N90-USD,FY26-Q3,-0.00106,-0.011559,0.000843,0.009656\r
Oct-26,PKG-1002-GB03-TH-N90-USD,FY26-Q4,0.029856,0.023615,0.000863,0.005377\r
Oct-26,PKG-1002-GB03-TH-N90-USD,FY27-Q1,0.004521,0.008663,0.000609,-0.00475\r
Oct-26,PKG-1002-GB03-TH-N90-USD,FY27-Q2,0.00789,0.002234,0.000482,0.005175\r
Oct-26,PKG-1002-GB03-TH-N90-USD,FY27-Q3,-0.002603,-0.004216,0.000529,0.001083\r
Oct-26,PKG-1002-GB03-TH-N90-USD,FY27-Q4,-0.003506,0.00085,0.000585,-0.004941\r
Nov-25,PKG-1003-PL04-TH-N90-PLN,FY25-Q2,-0.025714,0.006081,0.001342,-0.033137\r
Nov-25,PKG-1003-PL04-TH-N90-PLN,FY25-Q3,-0.028588,-0.011953,0.001112,-0.017747\r
Nov-25,PKG-1003-PL04-TH-N90-PLN,FY25-Q4,-0.020131,-0.024926,0.001142,0.003653\r
Nov-25,PKG-1003-PL04-TH-N90-PLN,FY26-Q1,-0.038347,-0.022291,0.001375,-0.017432\r
Nov-25,PKG-1003-PL04-TH-N90-PLN,FY26-Q2,0.011248,-0.007246,0.001064,0.01743\r
Nov-25,PKG-1003-PL04-TH-N90-PLN,FY26-Q3,0.009595,0.007467,0.001251,0.000877\r
Nov-25,PKG-1003-PL04-TH-N90-PLN,FY26-Q4,-0.001354,0.004262,0.001256,-0.006871\r
Nov-25,PKG-1003-PL04-TH-N90-PLN,FY27-Q1,0.007556,-0.000743,0.00135,0.006949\r
Nov-25,PKG-1003-PL04-TH-N90-PLN,FY27-Q2,-3e-05,0.001987,0.000839,-0.002856\r
Nov-25,PKG-1003-PL04-TH-N90-PLN,FY27-Q3,-0.009319,-0.004621,0.001399,-0.006097\r
Nov-25,PKG-1003-PL04-TH-N90-PLN,FY27-Q4,-0.009522,-0.003149,0.001268,-0.007641\r
Feb-26,PKG-1003-PL04-TH-N90-PLN,FY25-Q2,-0.025852,0.006081,0.001204,-0.033137\r
Feb-26,PKG-1003-PL04-TH-N90-PLN,FY25-Q3,-0.028813,-0.011953,0.000887,-0.017747\r
Feb-26,PKG-1003-PL04-TH-N90-PLN,FY25-Q4,-0.025111,-0.024926,0.000978,-0.001164\r
Feb-26,PKG-1003-PL04-TH-N90-PLN,FY26-Q1,-0.034188,-0.022291,0.001124,-0.013021\r
Feb-26,PKG-1003-PL04-TH-N90-PLN,FY26-Q2,-0.000307,-0.002894,0.000844,0.001742\r
Feb-26,PKG-1003-PL04-TH-N90-PLN,FY26-Q3,0.017613,0.009515,0.001204,0.006894\r
Feb-26,PKG-1003-PL04-TH-N90-PLN,FY26-Q4,0.022518,0.019049,0.001024,0.002445\r
Feb-26,PKG-1003-PL04-TH-N90-PLN,FY27-Q1,0.008314,0.014523,0.001596,-0.007804\r
Feb-26,PKG-1003-PL04-TH-N90-PLN,FY27-Q2,0.005372,0.006066,0.000986,-0.001681\r
Feb-26,PKG-1003-PL04-TH-N90-PLN,FY27-Q3,0.023978,0.0096,0.000918,0.01346\r
Feb-26,PKG-1003-PL04-TH-N90-PLN,FY27-Q4,0.002285,0.003947,0.001083,-0.002745\r
Aug-26,PKG-1003-PL04-TH-N90-PLN,FY25-Q2,-0.025797,0.006081,0.001259,-0.033137\r
Aug-26,PKG-1003-PL04-TH-N90-PLN,FY25-Q3,-0.028576,-0.011953,0.001124,-0.017747\r
Aug-26,PKG-1003-PL04-TH-N90-PLN,FY25-Q4,-0.024811,-0.024926,0.001278,-0.001164\r
Aug-26,PKG-1003-PL04-TH-N90-PLN,FY26-Q1,-0.030324,-0.022291,0.00144,-0.009473\r
Aug-26,PKG-1003-PL04-TH-N90-PLN,FY26-Q2,0.005156,-0.002894,0.001253,0.006797\r
Aug-26,PKG-1003-PL04-TH-N90-PLN,FY26-Q3,0.01141,0.011632,0.000983,-0.001204\r
Aug-26,PKG-1003-PL04-TH-N90-PLN,FY26-Q4,0.018114,0.014263,0.001323,0.002528\r
Aug-26,PKG-1003-PL04-TH-N90-PLN,FY27-Q1,0.012647,0.009311,0.001301,0.002035\r
Aug-26,PKG-1003-PL04-TH-N90-PLN,FY27-Q2,0.007874,-0.003943,0.000982,0.010835\r
Aug-26,PKG-1003-PL04-TH-N90-PLN,FY27-Q3,-0.007398,0.004094,0.001116,-0.012608\r
Aug-26,PKG-1003-PL04-TH-N90-PLN,FY27-Q4,0.00846,-0.001465,0.0014,0.008525\r
Oct-26,PKG-1003-PL04-TH-N90-PLN,FY25-Q2,-0.025983,0.006081,0.001073,-0.033137\r
Oct-26,PKG-1003-PL04-TH-N90-PLN,FY25-Q3,-0.028374,-0.011953,0.001326,-0.017747\r
Oct-26,PKG-1003-PL04-TH-N90-PLN,FY25-Q4,-0.024806,-0.024926,0.001284,-0.001164\r
Oct-26,PKG-1003-PL04-TH-N90-PLN,FY26-Q1,-0.030865,-0.022291,0.000899,-0.009473\r
Oct-26,PKG-1003-PL04-TH-N90-PLN,FY26-Q2,0.005083,-0.002894,0.00118,0.006797\r
Oct-26,PKG-1003-PL04-TH-N90-PLN,FY26-Q3,0.012347,0.011632,0.001169,-0.000453\r
Oct-26,PKG-1003-PL04-TH-N90-PLN,FY26-Q4,0.02236,0.014263,0.001224,0.006874\r
Oct-26,PKG-1003-PL04-TH-N90-PLN,FY27-Q1,0.015107,0.011801,0.001249,0.002057\r
Oct-26,PKG-1003-PL04-TH-N90-PLN,FY27-Q2,0.01003,0.014618,0.001068,-0.005657\r
Oct-26,PKG-1003-PL04-TH-N90-PLN,FY27-Q3,0.017163,0.014199,0.00077,0.002193\r
Oct-26,PKG-1003-PL04-TH-N90-PLN,FY27-Q4,0.01156,0.015981,0.00114,-0.005561\r
Nov-25,PKG-1003-TR05-TH-N30-TRY,FY25-Q2,0.084163,0.006081,0.00984,0.068242\r
Nov-25,PKG-1003-TR05-TH-N30-TRY,FY25-Q3,0.028092,-0.011953,0.008552,0.031492\r
Nov-25,PKG-1003-TR05-TH-N30-TRY,FY25-Q4,0.010943,-0.024926,0.008443,0.027425\r
Nov-25,PKG-1003-TR05-TH-N30-TRY,FY26-Q1,0.00927,-0.022291,0.006686,0.024875\r
Nov-25,PKG-1003-TR05-TH-N30-TRY,FY26-Q2,0.025768,-0.007246,0.009497,0.023516\r
Nov-25,PKG-1003-TR05-TH-N30-TRY,FY26-Q3,0.049627,0.007467,0.009739,0.032421\r
Nov-25,PKG-1003-TR05-TH-N30-TRY,FY26-Q4,0.045051,0.004262,0.006085,0.034704\r
Nov-25,PKG-1003-TR05-TH-N30-TRY,FY27-Q1,0.02481,-0.000743,0.008751,0.016802\r
Nov-25,PKG-1003-TR05-TH-N30-TRY,FY27-Q2,0.041118,0.001987,0.009484,0.029646\r
Nov-25,PKG-1003-TR05-TH-N30-TRY,FY27-Q3,0.015544,-0.004621,0.007239,0.012926\r
Nov-25,PKG-1003-TR05-TH-N30-TRY,FY27-Q4,0.030718,-0.003149,0.007644,0.026224\r
Feb-26,PKG-1003-TR05-TH-N30-TRY,FY25-Q2,0.082238,0.006081,0.007915,0.068242\r
Feb-26,PKG-1003-TR05-TH-N30-TRY,FY25-Q3,0.02829,-0.011953,0.00875,0.031492\r
Feb-26,PKG-1003-TR05-TH-N30-TRY,FY25-Q4,0.013843,-0.024926,0.007748,0.031021\r
Feb-26,PKG-1003-TR05-TH-N30-TRY,FY26-Q1,-0.004375,-0.022291,0.005891,0.012024\r
Feb-26,PKG-1003-TR05-TH-N30-TRY,FY26-Q2,0.031941,-0.002894,0.008653,0.026182\r
Feb-26,PKG-1003-TR05-TH-N30-TRY,FY26-Q3,0.046215,0.009515,0.00956,0.02714\r
Feb-26,PKG-1003-TR05-TH-N30-TRY,FY26-Q4,0.061057,0.019049,0.007048,0.03496\r
Feb-26,PKG-1003-TR05-TH-N30-TRY,FY27-Q1,0.045779,0.014523,0.006896,0.02436\r
Feb-26,PKG-1003-TR05-TH-N30-TRY,FY27-Q2,0.028269,0.006066,0.007345,0.014858\r
Feb-26,PKG-1003-TR05-TH-N30-TRY,FY27-Q3,0.050372,0.0096,0.008564,0.032208\r
Feb-26,PKG-1003-TR05-TH-N30-TRY,FY27-Q4,0.040109,0.003947,0.009816,0.026346\r
Aug-26,PKG-1003-TR05-TH-N30-TRY,FY25-Q2,0.082621,0.006081,0.008298,0.068242\r
Aug-26,PKG-1003-TR05-TH-N30-TRY,FY25-Q3,0.029957,-0.011953,0.010418,0.031492\r
Aug-26,PKG-1003-TR05-TH-N30-TRY,FY25-Q4,0.012888,-0.024926,0.006793,0.031021\r
Aug-26,PKG-1003-TR05-TH-N30-TRY,FY26-Q1,0.001014,-0.022291,0.005935,0.017369\r
Aug-26,PKG-1003-TR05-TH-N30-TRY,FY26-Q2,0.036192,-0.002894,0.009011,0.030075\r
Aug-26,PKG-1003-TR05-TH-N30-TRY,FY26-Q3,0.041138,0.011632,0.008932,0.020575\r
Aug-26,PKG-1003-TR05-TH-N30-TRY,FY26-Q4,0.05905,0.014263,0.007134,0.037652\r
Aug-26,PKG-1003-TR05-TH-N30-TRY,FY27-Q1,0.050113,0.009311,0.009165,0.031638\r
Aug-26,PKG-1003-TR05-TH-N30-TRY,FY27-Q2,0.033101,-0.003943,0.008918,0.028126\r
Aug-26,PKG-1003-TR05-TH-N30-TRY,FY27-Q3,0.026254,0.004094,0.007931,0.014228\r
Aug-26,PKG-1003-TR05-TH-N30-TRY,FY27-Q4,0.027325,-0.001465,0.007307,0.021483\r
Oct-26,PKG-1003-TR05-TH-N30-TRY,FY25-Q2,0.083493,0.006081,0.00917,0.068242\r
Oct-26,PKG-1003-TR05-TH-N30-TRY,FY25-Q3,0.026106,-0.011953,0.006567,0.031492\r
Oct-26,PKG-1003-TR05-TH-N30-TRY,FY25-Q4,0.01335,-0.024926,0.007255,0.031021\r
Oct-26,PKG-1003-TR05-TH-N30-TRY,FY26-Q1,0.000211,-0.022291,0.005133,0.017369\r
Oct-26,PKG-1003-TR05-TH-N30-TRY,FY26-Q2,0.036783,-0.002894,0.009603,0.030075\r
Oct-26,PKG-1003-TR05-TH-N30-TRY,FY26-Q3,0.04351,0.011632,0.006365,0.025513\r
Oct-26,PKG-1003-TR05-TH-N30-TRY,FY26-Q4,0.047953,0.014263,0.005804,0.027886\r
Oct-26,PKG-1003-TR05-TH-N30-TRY,FY27-Q1,0.053369,0.011801,0.006354,0.035214\r
Oct-26,PKG-1003-TR05-TH-N30-TRY,FY27-Q2,0.040181,0.014618,0.00692,0.018643\r
Oct-26,PKG-1003-TR05-TH-N30-TRY,FY27-Q3,0.05653,0.014199,0.010137,0.032194\r
Oct-26,PKG-1003-TR05-TH-N30-TRY,FY27-Q4,0.030483,0.015981,0.00675,0.007752\r
Nov-25,PKG-1004-PL04-TH-N30-PLN,FY25-Q2,-0.025714,0.006081,0.001342,-0.033137\r
Nov-25,PKG-1004-PL04-TH-N30-PLN,FY25-Q3,-0.028588,-0.011953,0.001112,-0.017747\r
Nov-25,PKG-1004-PL04-TH-N30-PLN,FY25-Q4,-0.020131,-0.024926,0.001142,0.003653\r
Nov-25,PKG-1004-PL04-TH-N30-PLN,FY26-Q1,-0.038347,-0.022291,0.001375,-0.017432\r
Nov-25,PKG-1004-PL04-TH-N30-PLN,FY26-Q2,0.011248,-0.007246,0.001064,0.01743\r
Nov-25,PKG-1004-PL04-TH-N30-PLN,FY26-Q3,0.009595,0.007467,0.001251,0.000877\r
Nov-25,PKG-1004-PL04-TH-N30-PLN,FY26-Q4,-0.001354,0.004262,0.001256,-0.006871\r
Nov-25,PKG-1004-PL04-TH-N30-PLN,FY27-Q1,0.007556,-0.000743,0.00135,0.006949\r
Nov-25,PKG-1004-PL04-TH-N30-PLN,FY27-Q2,-3e-05,0.001987,0.000839,-0.002856\r
Nov-25,PKG-1004-PL04-TH-N30-PLN,FY27-Q3,-0.009319,-0.004621,0.001399,-0.006097\r
Nov-25,PKG-1004-PL04-TH-N30-PLN,FY27-Q4,-0.009522,-0.003149,0.001268,-0.007641\r
Feb-26,PKG-1004-PL04-TH-N30-PLN,FY25-Q2,-0.025852,0.006081,0.001204,-0.033137\r
Feb-26,PKG-1004-PL04-TH-N30-PLN,FY25-Q3,-0.028813,-0.011953,0.000887,-0.017747\r
Feb-26,PKG-1004-PL04-TH-N30-PLN,FY25-Q4,-0.025111,-0.024926,0.000978,-0.001164\r
Feb-26,PKG-1004-PL04-TH-N30-PLN,FY26-Q1,-0.034188,-0.022291,0.001124,-0.013021\r
Feb-26,PKG-1004-PL04-TH-N30-PLN,FY26-Q2,-0.000307,-0.002894,0.000844,0.001742\r
Feb-26,PKG-1004-PL04-TH-N30-PLN,FY26-Q3,0.017613,0.009515,0.001204,0.006894\r
Feb-26,PKG-1004-PL04-TH-N30-PLN,FY26-Q4,0.022518,0.019049,0.001024,0.002445\r
Feb-26,PKG-1004-PL04-TH-N30-PLN,FY27-Q1,0.008314,0.014523,0.001596,-0.007804\r
Feb-26,PKG-1004-PL04-TH-N30-PLN,FY27-Q2,0.005372,0.006066,0.000986,-0.001681\r
Feb-26,PKG-1004-PL04-TH-N30-PLN,FY27-Q3,0.023978,0.0096,0.000918,0.01346\r
Feb-26,PKG-1004-PL04-TH-N30-PLN,FY27-Q4,0.002285,0.003947,0.001083,-0.002745\r
Aug-26,PKG-1004-PL04-TH-N30-PLN,FY25-Q2,-0.025797,0.006081,0.001259,-0.033137\r
Aug-26,PKG-1004-PL04-TH-N30-PLN,FY25-Q3,-0.028576,-0.011953,0.001124,-0.017747\r
Aug-26,PKG-1004-PL04-TH-N30-PLN,FY25-Q4,-0.024811,-0.024926,0.001278,-0.001164\r
Aug-26,PKG-1004-PL04-TH-N30-PLN,FY26-Q1,-0.030324,-0.022291,0.00144,-0.009473\r
Aug-26,PKG-1004-PL04-TH-N30-PLN,FY26-Q2,0.005156,-0.002894,0.001253,0.006797\r
Aug-26,PKG-1004-PL04-TH-N30-PLN,FY26-Q3,0.01141,0.011632,0.000983,-0.001204\r
Aug-26,PKG-1004-PL04-TH-N30-PLN,FY26-Q4,0.018114,0.014263,0.001323,0.002528\r
Aug-26,PKG-1004-PL04-TH-N30-PLN,FY27-Q1,0.012647,0.009311,0.001301,0.002035\r
Aug-26,PKG-1004-PL04-TH-N30-PLN,FY27-Q2,0.007874,-0.003943,0.000982,0.010835\r
Aug-26,PKG-1004-PL04-TH-N30-PLN,FY27-Q3,-0.007398,0.004094,0.001116,-0.012608\r
Aug-26,PKG-1004-PL04-TH-N30-PLN,FY27-Q4,0.00846,-0.001465,0.0014,0.008525\r
Oct-26,PKG-1004-PL04-TH-N30-PLN,FY25-Q2,-0.025983,0.006081,0.001073,-0.033137\r
Oct-26,PKG-1004-PL04-TH-N30-PLN,FY25-Q3,-0.028374,-0.011953,0.001326,-0.017747\r
Oct-26,PKG-1004-PL04-TH-N30-PLN,FY25-Q4,-0.024806,-0.024926,0.001284,-0.001164\r
Oct-26,PKG-1004-PL04-TH-N30-PLN,FY26-Q1,-0.030865,-0.022291,0.000899,-0.009473\r
Oct-26,PKG-1004-PL04-TH-N30-PLN,FY26-Q2,0.005083,-0.002894,0.00118,0.006797\r
Oct-26,PKG-1004-PL04-TH-N30-PLN,FY26-Q3,0.012347,0.011632,0.001169,-0.000453\r
Oct-26,PKG-1004-PL04-TH-N30-PLN,FY26-Q4,0.02236,0.014263,0.001224,0.006874\r
Oct-26,PKG-1004-PL04-TH-N30-PLN,FY27-Q1,0.015107,0.011801,0.001249,0.002057\r
Oct-26,PKG-1004-PL04-TH-N30-PLN,FY27-Q2,0.01003,0.014618,0.001068,-0.005657\r
Oct-26,PKG-1004-PL04-TH-N30-PLN,FY27-Q3,0.017163,0.014199,0.00077,0.002193\r
Oct-26,PKG-1004-PL04-TH-N30-PLN,FY27-Q4,0.01156,0.015981,0.00114,-0.005561\r
Nov-25,PKG-1004-NL02-TH-N90-EUR,FY25-Q2,-0.018955,0.006081,0.000771,-0.025807\r
Nov-25,PKG-1004-NL02-TH-N90-EUR,FY25-Q3,-0.03134,-0.011953,0.000837,-0.020225\r
Nov-25,PKG-1004-NL02-TH-N90-EUR,FY25-Q4,-0.019554,-0.024926,0.000692,0.004679\r
Nov-25,PKG-1004-NL02-TH-N90-EUR,FY26-Q1,-0.032885,-0.022291,0.000819,-0.011413\r
Nov-25,PKG-1004-NL02-TH-N90-EUR,FY26-Q2,0.001007,-0.007246,0.000605,0.007648\r
Nov-25,PKG-1004-NL02-TH-N90-EUR,FY26-Q3,0.009444,0.007467,0.000473,0.001504\r
Nov-25,PKG-1004-NL02-TH-N90-EUR,FY26-Q4,0.011684,0.004262,0.000637,0.006785\r
Nov-25,PKG-1004-NL02-TH-N90-EUR,FY27-Q1,0.002811,-0.000743,0.000669,0.002885\r
Nov-25,PKG-1004-NL02-TH-N90-EUR,FY27-Q2,0.002187,0.001987,0.000592,-0.000392\r
Nov-25,PKG-1004-NL02-TH-N90-EUR,FY27-Q3,-0.006777,-0.004621,0.00083,-0.002987\r
Nov-25,PKG-1004-NL02-TH-N90-EUR,FY27-Q4,-0.003855,-0.003149,0.000611,-0.001316\r
Feb-26,PKG-1004-NL02-TH-N90-EUR,FY25-Q2,-0.018915,0.006081,0.00081,-0.025807\r
Feb-26,PKG-1004-NL02-TH-N90-EUR,FY25-Q3,-0.031669,-0.011953,0.000509,-0.020225\r
Feb-26,PKG-1004-NL02-TH-N90-EUR,FY25-Q4,-0.02296,-0.024926,0.000571,0.001395\r
Feb-26,PKG-1004-NL02-TH-N90-EUR,FY26-Q1,-0.026833,-0.022291,0.000608,-0.00515\r
Feb-26,PKG-1004-NL02-TH-N90-EUR,FY26-Q2,-0.006646,-0.002894,0.000592,-0.004344\r
Feb-26,PKG-1004-NL02-TH-N90-EUR,FY26-Q3,0.01764,0.009515,0.000476,0.007649\r
Feb-26,PKG-1004-NL02-TH-N90-EUR,FY26-Q4,0.024055,0.019049,0.000474,0.004532\r
Feb-26,PKG-1004-NL02-TH-N90-EUR,FY27-Q1,0.011394,0.014523,0.000821,-0.00395\r
Feb-26,PKG-1004-NL02-TH-N90-EUR,FY27-Q2,0.007961,0.006066,0.000707,0.001187\r
Feb-26,PKG-1004-NL02-TH-N90-EUR,FY27-Q3,0.015762,0.0096,0.00059,0.005572\r
Feb-26,PKG-1004-NL02-TH-N90-EUR,FY27-Q4,0.005414,0.003947,0.000629,0.000838\r
Aug-26,PKG-1004-NL02-TH-N90-EUR,FY25-Q2,-0.019226,0.006081,0.0005,-0.025807\r
Aug-26,PKG-1004-NL02-TH-N90-EUR,FY25-Q3,-0.03147,-0.011953,0.000707,-0.020225\r
Aug-26,PKG-1004-NL02-TH-N90-EUR,FY25-Q4,-0.02287,-0.024926,0.000661,0.001395\r
Aug-26,PKG-1004-NL02-TH-N90-EUR,FY26-Q1,-0.028546,-0.022291,0.000705,-0.00696\r
Aug-26,PKG-1004-NL02-TH-N90-EUR,FY26-Q2,0.001976,-0.002894,0.000644,0.004225\r
Aug-26,PKG-1004-NL02-TH-N90-EUR,FY26-Q3,0.011733,0.011632,0.0006,-0.000499\r
Aug-26,PKG-1004-NL02-TH-N90-EUR,FY26-Q4,0.025953,0.014263,0.000818,0.010872\r
Aug-26,PKG-1004-NL02-TH-N90-EUR,FY27-Q1,0.009854,0.009311,0.000665,-0.000123\r
Aug-26,PKG-1004-NL02-TH-N90-EUR,FY27-Q2,0.003227,-0.003943,0.000448,0.006723\r
Aug-26,PKG-1004-NL02-TH-N90-EUR,FY27-Q3,0.003923,0.004094,0.000739,-0.00091\r
Aug-26,PKG-1004-NL02-TH-N90-EUR,FY27-Q4,0.000235,-0.001465,0.000747,0.000954\r
Oct-26,PKG-1004-NL02-TH-N90-EUR,FY25-Q2,-0.019028,0.006081,0.000697,-0.025807\r
Oct-26,PKG-1004-NL02-TH-N90-EUR,FY25-Q3,-0.031531,-0.011953,0.000647,-0.020225\r
Oct-26,PKG-1004-NL02-TH-N90-EUR,FY25-Q4,-0.02279,-0.024926,0.00074,0.001395\r
Oct-26,PKG-1004-NL02-TH-N90-EUR,FY26-Q1,-0.028652,-0.022291,0.0006,-0.00696\r
Oct-26,PKG-1004-NL02-TH-N90-EUR,FY26-Q2,0.002111,-0.002894,0.00078,0.004225\r
Oct-26,PKG-1004-NL02-TH-N90-EUR,FY26-Q3,0.014292,0.011632,0.000562,0.002098\r
Oct-26,PKG-1004-NL02-TH-N90-EUR,FY26-Q4,0.019423,0.014263,0.000717,0.004443\r
Oct-26,PKG-1004-NL02-TH-N90-EUR,FY27-Q1,0.014387,0.011801,0.000627,0.001958\r
Oct-26,PKG-1004-NL02-TH-N90-EUR,FY27-Q2,0.013235,0.014618,0.000579,-0.001962\r
Oct-26,PKG-1004-NL02-TH-N90-EUR,FY27-Q3,0.025114,0.014199,0.000815,0.010099\r
Oct-26,PKG-1004-NL02-TH-N90-EUR,FY27-Q4,0.010068,0.015981,0.000545,-0.006458\r
Nov-25,PKG-1004-MX06-TH-N60-MXN,FY25-Q2,-0.020334,0.006081,0.001877,-0.028292\r
Nov-25,PKG-1004-MX06-TH-N60-MXN,FY25-Q3,-0.025902,-0.011953,0.001212,-0.015161\r
Nov-25,PKG-1004-MX06-TH-N60-MXN,FY25-Q4,-0.03091,-0.024926,0.001343,-0.007327\r
Nov-25,PKG-1004-MX06-TH-N60-MXN,FY26-Q1,-0.027959,-0.022291,0.001483,-0.00715\r
Nov-25,PKG-1004-MX06-TH-N60-MXN,FY26-Q2,0.025046,-0.007246,0.001109,0.031183\r
Nov-25,PKG-1004-MX06-TH-N60-MXN,FY26-Q3,0.001213,0.007467,0.001541,-0.007795\r
Nov-25,PKG-1004-MX06-TH-N60-MXN,FY26-Q4,0.008632,0.004262,0.00202,0.002351\r
Nov-25,PKG-1004-MX06-TH-N60-MXN,FY27-Q1,-0.000446,-0.000743,0.001438,-0.001141\r
Nov-25,PKG-1004-MX06-TH-N60-MXN,FY27-Q2,0.004452,0.001987,0.001154,0.001311\r
Nov-25,PKG-1004-MX06-TH-N60-MXN,FY27-Q3,0.004223,-0.004621,0.001944,0.0069\r
Nov-25,PKG-1004-MX06-TH-N60-MXN,FY27-Q4,0.004333,-0.003149,0.001659,0.005823\r
Feb-26,PKG-1004-MX06-TH-N60-MXN,FY25-Q2,-0.020604,0.006081,0.001607,-0.028292\r
Feb-26,PKG-1004-MX06-TH-N60-MXN,FY25-Q3,-0.025829,-0.011953,0.001285,-0.015161\r
Feb-26,PKG-1004-MX06-TH-N60-MXN,FY25-Q4,-0.032763,-0.024926,0.001092,-0.008929\r
Feb-26,PKG-1004-MX06-TH-N60-MXN,FY26-Q1,-0.026648,-0.022291,0.001274,-0.005631\r
Feb-26,PKG-1004-MX06-TH-N60-MXN,FY26-Q2,0.008437,-0.002894,0.001634,0.009698\r
Feb-26,PKG-1004-MX06-TH-N60-MXN,FY26-Q3,0.01637,0.009515,0.001102,0.005753\r
Feb-26,PKG-1004-MX06-TH-N60-MXN,FY26-Q4,0.026398,0.019049,0.001418,0.00593\r
Feb-26,PKG-1004-MX06-TH-N60-MXN,FY27-Q1,0.006443,0.014523,0.001301,-0.00938\r
Feb-26,PKG-1004-MX06-TH-N60-MXN,FY27-Q2,0.010625,0.006066,0.00161,0.002949\r
Feb-26,PKG-1004-MX06-TH-N60-MXN,FY27-Q3,0.020295,0.0096,0.001322,0.009373\r
Feb-26,PKG-1004-MX06-TH-N60-MXN,FY27-Q4,0.015786,0.003947,0.001739,0.0101\r
Aug-26,PKG-1004-MX06-TH-N60-MXN,FY25-Q2,-0.021045,0.006081,0.001166,-0.028292\r
Aug-26,PKG-1004-MX06-TH-N60-MXN,FY25-Q3,-0.025557,-0.011953,0.001557,-0.015161\r
Aug-26,PKG-1004-MX06-TH-N60-MXN,FY25-Q4,-0.03243,-0.024926,0.001425,-0.008929\r
Aug-26,PKG-1004-MX06-TH-N60-MXN,FY26-Q1,-0.021137,-0.022291,0.001683,-0.000528\r
Aug-26,PKG-1004-MX06-TH-N60-MXN,FY26-Q2,0.014886,-0.002894,0.001523,0.016257\r
Aug-26,PKG-1004-MX06-TH-N60-MXN,FY26-Q3,0.008178,0.011632,0.002137,-0.005591\r
Aug-26,PKG-1004-MX06-TH-N60-MXN,FY26-Q4,0.024017,0.014263,0.00182,0.007934\r
Aug-26,PKG-1004-MX06-TH-N60-MXN,FY27-Q1,0.018163,0.009311,0.001439,0.007413\r
Aug-26,PKG-1004-MX06-TH-N60-MXN,FY27-Q2,0.000903,-0.003943,0.001224,0.003622\r
Aug-26,PKG-1004-MX06-TH-N60-MXN,FY27-Q3,0.005923,0.004094,0.001916,-8.6e-05\r
Aug-26,PKG-1004-MX06-TH-N60-MXN,FY27-Q4,-0.000341,-0.001465,0.001518,-0.000393\r
Oct-26,PKG-1004-MX06-TH-N60-MXN,FY25-Q2,-0.020887,0.006081,0.001325,-0.028292\r
Oct-26,PKG-1004-MX06-TH-N60-MXN,FY25-Q3,-0.02573,-0.011953,0.001384,-0.015161\r
Oct-26,PKG-1004-MX06-TH-N60-MXN,FY25-Q4,-0.031975,-0.024926,0.00188,-0.008929\r
Oct-26,PKG-1004-MX06-TH-N60-MXN,FY26-Q1,-0.021165,-0.022291,0.001654,-0.000528\r
Oct-26,PKG-1004-MX06-TH-N60-MXN,FY26-Q2,0.014464,-0.002894,0.001102,0.016257\r
Oct-26,PKG-1004-MX06-TH-N60-MXN,FY26-Q3,0.009074,0.011632,0.001932,-0.00449\r
Oct-26,PKG-1004-MX06-TH-N60-MXN,FY26-Q4,0.020883,0.014263,0.001688,0.004933\r
Oct-26,PKG-1004-MX06-TH-N60-MXN,FY27-Q1,0.012113,0.011801,0.001894,-0.001583\r
Oct-26,PKG-1004-MX06-TH-N60-MXN,FY27-Q2,0.019741,0.014618,0.00105,0.004072\r
Oct-26,PKG-1004-MX06-TH-N60-MXN,FY27-Q3,0.026601,0.014199,0.001402,0.011\r
Oct-26,PKG-1004-MX06-TH-N60-MXN,FY27-Q4,0.012443,0.015981,0.001602,-0.005139\r
Nov-25,PKG-1005-TR05-TH-N30-TRY,FY25-Q2,0.070076,0.003367,0.00984,0.056869\r
Nov-25,PKG-1005-TR05-TH-N30-TRY,FY25-Q3,0.026435,-0.008361,0.008552,0.026244\r
Nov-25,PKG-1005-TR05-TH-N30-TRY,FY25-Q4,0.021547,-0.009751,0.008443,0.022854\r
Nov-25,PKG-1005-TR05-TH-N30-TRY,FY26-Q1,0.019938,-0.007478,0.006686,0.020729\r
Nov-25,PKG-1005-TR05-TH-N30-TRY,FY26-Q2,0.031538,0.002444,0.009497,0.019597\r
Nov-25,PKG-1005-TR05-TH-N30-TRY,FY26-Q3,0.03907,0.002313,0.009739,0.027018\r
Nov-25,PKG-1005-TR05-TH-N30-TRY,FY26-Q4,0.03741,0.002405,0.006085,0.02892\r
Nov-25,PKG-1005-TR05-TH-N30-TRY,FY27-Q1,0.022267,-0.000485,0.008751,0.014002\r
Nov-25,PKG-1005-TR05-TH-N30-TRY,FY27-Q2,0.034868,0.000678,0.009484,0.024705\r
Nov-25,PKG-1005-TR05-TH-N30-TRY,FY27-Q3,0.01894,0.000929,0.007239,0.010772\r
Nov-25,PKG-1005-TR05-TH-N30-TRY,FY27-Q4,0.03161,0.002112,0.007644,0.021853\r
Feb-26,PKG-1005-TR05-TH-N30-TRY,FY25-Q2,0.068151,0.003367,0.007915,0.056869\r
Feb-26,PKG-1005-TR05-TH-N30-TRY,FY25-Q3,0.026633,-0.008361,0.00875,0.026244\r
Feb-26,PKG-1005-TR05-TH-N30-TRY,FY25-Q4,0.023848,-0.009751,0.007748,0.025851\r
Feb-26,PKG-1005-TR05-TH-N30-TRY,FY26-Q1,0.01013,-0.005782,0.005891,0.01002\r
Feb-26,PKG-1005-TR05-TH-N30-TRY,FY26-Q2,0.032631,0.00216,0.008653,0.021818\r
Feb-26,PKG-1005-TR05-TH-N30-TRY,FY26-Q3,0.035539,0.003362,0.00956,0.022617\r
Feb-26,PKG-1005-TR05-TH-N30-TRY,FY26-Q4,0.041376,0.005195,0.007048,0.029134\r
Feb-26,PKG-1005-TR05-TH-N30-TRY,FY27-Q1,0.026103,-0.001093,0.006896,0.0203\r
Feb-26,PKG-1005-TR05-TH-N30-TRY,FY27-Q2,0.020419,0.000692,0.007345,0.012382\r
Feb-26,PKG-1005-TR05-TH-N30-TRY,FY27-Q3,0.040595,0.005192,0.008564,0.02684\r
Feb-26,PKG-1005-TR05-TH-N30-TRY,FY27-Q4,0.030737,-0.001034,0.009816,0.021955\r
Aug-26,PKG-1005-TR05-TH-N30-TRY,FY25-Q2,0.068533,0.003367,0.008298,0.056869\r
Aug-26,PKG-1005-TR05-TH-N30-TRY,FY25-Q3,0.0283,-0.008361,0.010418,0.026244\r
Aug-26,PKG-1005-TR05-TH-N30-TRY,FY25-Q4,0.022893,-0.009751,0.006793,0.025851\r
Aug-26,PKG-1005-TR05-TH-N30-TRY,FY26-Q1,0.014628,-0.005782,0.005935,0.014474\r
Aug-26,PKG-1005-TR05-TH-N30-TRY,FY26-Q2,0.035711,0.001638,0.009011,0.025062\r
Aug-26,PKG-1005-TR05-TH-N30-TRY,FY26-Q3,0.031674,0.005597,0.008932,0.017146\r
Aug-26,PKG-1005-TR05-TH-N30-TRY,FY26-Q4,0.040812,0.002301,0.007134,0.031377\r
Aug-26,PKG-1005-TR05-TH-N30-TRY,FY27-Q1,0.039983,0.004454,0.009165,0.026365\r
Aug-26,PKG-1005-TR05-TH-N30-TRY,FY27-Q2,0.028629,-0.003728,0.008918,0.023439\r
Aug-26,PKG-1005-TR05-TH-N30-TRY,FY27-Q3,0.016597,-0.003191,0.007931,0.011857\r
Aug-26,PKG-1005-TR05-TH-N30-TRY,FY27-Q4,0.02375,-0.00146,0.007307,0.017903\r
Oct-26,PKG-1005-TR05-TH-N30-TRY,FY25-Q2,0.069405,0.003367,0.00917,0.056869\r
Oct-26,PKG-1005-TR05-TH-N30-TRY,FY25-Q3,0.024449,-0.008361,0.006567,0.026244\r
Oct-26,PKG-1005-TR05-TH-N30-TRY,FY25-Q4,0.023355,-0.009751,0.007255,0.025851\r
Oct-26,PKG-1005-TR05-TH-N30-TRY,FY26-Q1,0.013826,-0.005782,0.005133,0.014474\r
Oct-26,PKG-1005-TR05-TH-N30-TRY,FY26-Q2,0.036303,0.001638,0.009603,0.025062\r
Oct-26,PKG-1005-TR05-TH-N30-TRY,FY26-Q3,0.033223,0.005597,0.006365,0.021261\r
Oct-26,PKG-1005-TR05-TH-N30-TRY,FY26-Q4,0.033424,0.004382,0.005804,0.023239\r
Oct-26,PKG-1005-TR05-TH-N30-TRY,FY27-Q1,0.038266,0.002567,0.006354,0.029345\r
Oct-26,PKG-1005-TR05-TH-N30-TRY,FY27-Q2,0.020441,-0.002015,0.00692,0.015536\r
Oct-26,PKG-1005-TR05-TH-N30-TRY,FY27-Q3,0.038759,0.001794,0.010137,0.026829\r
Oct-26,PKG-1005-TR05-TH-N30-TRY,FY27-Q4,0.01172,-0.001489,0.00675,0.00646\r
Nov-25,PKG-1005-PL04-TH-N90-PLN,FY25-Q2,-0.022905,0.003367,0.001342,-0.027614\r
Nov-25,PKG-1005-PL04-TH-N90-PLN,FY25-Q3,-0.022038,-0.008361,0.001112,-0.014789\r
Nov-25,PKG-1005-PL04-TH-N90-PLN,FY25-Q4,-0.005564,-0.009751,0.001142,0.003044\r
Nov-25,PKG-1005-PL04-TH-N90-PLN,FY26-Q1,-0.020629,-0.007478,0.001375,-0.014526\r
Nov-25,PKG-1005-PL04-TH-N90-PLN,FY26-Q2,0.018033,0.002444,0.001064,0.014525\r
Nov-25,PKG-1005-PL04-TH-N90-PLN,FY26-Q3,0.004295,0.002313,0.001251,0.000731\r
Nov-25,PKG-1005-PL04-TH-N90-PLN,FY26-Q4,-0.002066,0.002405,0.001256,-0.005726\r
Nov-25,PKG-1005-PL04-TH-N90-PLN,FY27-Q1,0.006655,-0.000485,0.00135,0.005791\r
Nov-25,PKG-1005-PL04-TH-N90-PLN,FY27-Q2,-0.000863,0.000678,0.000839,-0.00238\r
Nov-25,PKG-1005-PL04-TH-N90-PLN,FY27-Q3,-0.002753,0.000929,0.001399,-0.00508\r
Nov-25,PKG-1005-PL04-TH-N90-PLN,FY27-Q4,-0.002987,0.002112,0.001268,-0.006367\r
Feb-26,PKG-1005-PL04-TH-N90-PLN,FY25-Q2,-0.023043,0.003367,0.001204,-0.027614\r
Feb-26,PKG-1005-PL04-TH-N90-PLN,FY25-Q3,-0.022264,-0.008361,0.000887,-0.014789\r
Feb-26,PKG-1005-PL04-TH-N90-PLN,FY25-Q4,-0.009742,-0.009751,0.000978,-0.00097\r
Feb-26,PKG-1005-PL04-TH-N90-PLN,FY26-Q1,-0.015508,-0.005782,0.001124,-0.010851\r
Feb-26,PKG-1005-PL04-TH-N90-PLN,FY26-Q2,0.004456,0.00216,0.000844,0.001452\r
Feb-26,PKG-1005-PL04-TH-N90-PLN,FY26-Q3,0.010312,0.003362,0.001204,0.005745\r
Feb-26,PKG-1005-PL04-TH-N90-PLN,FY26-Q4,0.008256,0.005195,0.001024,0.002037\r
Feb-26,PKG-1005-PL04-TH-N90-PLN,FY27-Q1,-0.006001,-0.001093,0.001596,-0.006503\r
Feb-26,PKG-1005-PL04-TH-N90-PLN,FY27-Q2,0.000278,0.000692,0.000986,-0.0014\r
Feb-26,PKG-1005-PL04-TH-N90-PLN,FY27-Q3,0.017326,0.005192,0.000918,0.011217\r
Feb-26,PKG-1005-PL04-TH-N90-PLN,FY27-Q4,-0.002238,-0.001034,0.001083,-0.002288\r
Aug-26,PKG-1005-PL04-TH-N90-PLN,FY25-Q2,-0.022988,0.003367,0.001259,-0.027614\r
Aug-26,PKG-1005-PL04-TH-N90-PLN,FY25-Q3,-0.022026,-0.008361,0.001124,-0.014789\r
Aug-26,PKG-1005-PL04-TH-N90-PLN,FY25-Q4,-0.009442,-0.009751,0.001278,-0.00097\r
Aug-26,PKG-1005-PL04-TH-N90-PLN,FY26-Q1,-0.012236,-0.005782,0.00144,-0.007894\r
Aug-26,PKG-1005-PL04-TH-N90-PLN,FY26-Q2,0.008555,0.001638,0.001253,0.005664\r
Aug-26,PKG-1005-PL04-TH-N90-PLN,FY26-Q3,0.005576,0.005597,0.000983,-0.001003\r
Aug-26,PKG-1005-PL04-TH-N90-PLN,FY26-Q4,0.00573,0.002301,0.001323,0.002106\r
Aug-26,PKG-1005-PL04-TH-N90-PLN,FY27-Q1,0.007451,0.004454,0.001301,0.001696\r
Aug-26,PKG-1005-PL04-TH-N90-PLN,FY27-Q2,0.006283,-0.003728,0.000982,0.009029\r
Aug-26,PKG-1005-PL04-TH-N90-PLN,FY27-Q3,-0.012582,-0.003191,0.001116,-0.010506\r
Aug-26,PKG-1005-PL04-TH-N90-PLN,FY27-Q4,0.007044,-0.00146,0.0014,0.007104\r
Oct-26,PKG-1005-PL04-TH-N90-PLN,FY25-Q2,-0.023174,0.003367,0.001073,-0.027614\r
Oct-26,PKG-1005-PL04-TH-N90-PLN,FY25-Q3,-0.021824,-0.008361,0.001326,-0.014789\r
Oct-26,PKG-1005-PL04-TH-N90-PLN,FY25-Q4,-0.009437,-0.009751,0.001284,-0.00097\r
Oct-26,PKG-1005-PL04-TH-N90-PLN,FY26-Q1,-0.012777,-0.005782,0.000899,-0.007894\r
Oct-26,PKG-1005-PL04-TH-N90-PLN,FY26-Q2,0.008482,0.001638,0.00118,0.005664\r
Oct-26,PKG-1005-PL04-TH-N90-PLN,FY26-Q3,0.006388,0.005597,0.001169,-0.000378\r
Oct-26,PKG-1005-PL04-TH-N90-PLN,FY26-Q4,0.011333,0.004382,0.001224,0.005728\r
Oct-26,PKG-1005-PL04-TH-N90-PLN,FY27-Q1,0.00553,0.002567,0.001249,0.001714\r
Oct-26,PKG-1005-PL04-TH-N90-PLN,FY27-Q2,-0.00566,-0.002015,0.001068,-0.004714\r
Oct-26,PKG-1005-PL04-TH-N90-PLN,FY27-Q3,0.004391,0.001794,0.00077,0.001828\r
Oct-26,PKG-1005-PL04-TH-N90-PLN,FY27-Q4,-0.004983,-0.001489,0.00114,-0.004634\r
Nov-25,PKG-1005-GB03-TH-N90-GBP,FY25-Q2,-0.0136,0.003367,0.000483,-0.01745\r
Nov-25,PKG-1005-GB03-TH-N90-GBP,FY25-Q3,-0.016386,-0.008361,0.0005,-0.008524\r
Nov-25,PKG-1005-GB03-TH-N90-GBP,FY25-Q4,-0.01347,-0.009751,0.00084,-0.004559\r
Nov-25,PKG-1005-GB03-TH-N90-GBP,FY26-Q1,-0.007656,-0.007478,0.000678,-0.000856\r
Nov-25,PKG-1005-GB03-TH-N90-GBP,FY26-Q2,0.012433,0.002444,0.00064,0.009349\r
Nov-25,PKG-1005-GB03-TH-N90-GBP,FY26-Q3,0.012632,0.002313,0.000679,0.00964\r
Nov-25,PKG-1005-GB03-TH-N90-GBP,FY26-Q4,0.003969,0.002405,0.000735,0.000829\r
Nov-25,PKG-1005-GB03-TH-N90-GBP,FY27-Q1,0.006706,-0.000485,0.00054,0.006652\r
Nov-25,PKG-1005-GB03-TH-N90-GBP,FY27-Q2,-0.009014,0.000678,0.000605,-0.010297\r
Nov-25,PKG-1005-GB03-TH-N90-GBP,FY27-Q3,0.002444,0.000929,0.000448,0.001067\r
Nov-25,PKG-1005-GB03-TH-N90-GBP,FY27-Q4,0.00426,0.002112,0.000572,0.001575\r
Feb-26,PKG-1005-GB03-TH-N90-GBP,FY25-Q2,-0.013414,0.003367,0.000669,-0.01745\r
Feb-26,PKG-1005-GB03-TH-N90-GBP,FY25-Q3,-0.016439,-0.008361,0.000446,-0.008524\r
Feb-26,PKG-1005-GB03-TH-N90-GBP,FY25-Q4,-0.011569,-0.009751,0.000451,-0.00227\r
Feb-26,PKG-1005-GB03-TH-N90-GBP,FY26-Q1,-0.003323,-0.005782,0.000429,0.00203\r
Feb-26,PKG-1005-GB03-TH-N90-GBP,FY26-Q2,0.00269,0.00216,0.000649,-0.000119\r
Feb-26,PKG-1005-GB03-TH-N90-GBP,FY26-Q3,0.015957,0.003362,0.000441,0.012153\r
Feb-26,PKG-1005-GB03-TH-N90-GBP,FY26-Q4,0.000865,0.005195,0.000716,-0.005047\r
Feb-26,PKG-1005-GB03-TH-N90-GBP,FY27-Q1,-0.00025,-0.001093,0.000733,0.00011\r
Feb-26,PKG-1005-GB03-TH-N90-GBP,FY27-Q2,-0.001062,0.000692,0.000611,-0.002365\r
Feb-26,PKG-1005-GB03-TH-N90-GBP,FY27-Q3,0.013449,0.005192,0.000498,0.007759\r
Feb-26,PKG-1005-GB03-TH-N90-GBP,FY27-Q4,0.002542,-0.001034,0.000663,0.002912\r
Aug-26,PKG-1005-GB03-TH-N90-GBP,FY25-Q2,-0.01346,0.003367,0.000623,-0.01745\r
Aug-26,PKG-1005-GB03-TH-N90-GBP,FY25-Q3,-0.016224,-0.008361,0.000661,-0.008524\r
Aug-26,PKG-1005-GB03-TH-N90-GBP,FY25-Q4,-0.01141,-0.009751,0.000611,-0.00227\r
Aug-26,PKG-1005-GB03-TH-N90-GBP,FY26-Q1,-0.004043,-0.005782,0.000675,0.001064\r
Aug-26,PKG-1005-GB03-TH-N90-GBP,FY26-Q2,0.002975,0.001638,0.000425,0.000912\r
Aug-26,PKG-1005-GB03-TH-N90-GBP,FY26-Q3,0.013705,0.005597,0.000578,0.00753\r
Aug-26,PKG-1005-GB03-TH-N90-GBP,FY26-Q4,0.009534,0.002301,0.000679,0.006554\r
Aug-26,PKG-1005-GB03-TH-N90-GBP,FY27-Q1,0.005056,0.004454,0.000668,-6.6e-05\r
Aug-26,PKG-1005-GB03-TH-N90-GBP,FY27-Q2,-0.003596,-0.003728,0.000675,-0.000543\r
Aug-26,PKG-1005-GB03-TH-N90-GBP,FY27-Q3,-0.000825,-0.003191,0.000695,0.001671\r
Aug-26,PKG-1005-GB03-TH-N90-GBP,FY27-Q4,0.002864,-0.00146,0.00047,0.003854\r
Oct-26,PKG-1005-GB03-TH-N90-GBP,FY25-Q2,-0.013414,0.003367,0.000669,-0.01745\r
Oct-26,PKG-1005-GB03-TH-N90-GBP,FY25-Q3,-0.016445,-0.008361,0.000441,-0.008524\r
Oct-26,PKG-1005-GB03-TH-N90-GBP,FY25-Q4,-0.011349,-0.009751,0.000672,-0.00227\r
Oct-26,PKG-1005-GB03-TH-N90-GBP,FY26-Q1,-0.004197,-0.005782,0.00052,0.001064\r
Oct-26,PKG-1005-GB03-TH-N90-GBP,FY26-Q2,0.003413,0.001638,0.000863,0.000912\r
Oct-26,PKG-1005-GB03-TH-N90-GBP,FY26-Q3,0.015218,0.005597,0.000843,0.008778\r
Oct-26,PKG-1005-GB03-TH-N90-GBP,FY26-Q4,0.010134,0.004382,0.000863,0.004888\r
Oct-26,PKG-1005-GB03-TH-N90-GBP,FY27-Q1,-0.001142,0.002567,0.000609,-0.004319\r
Oct-26,PKG-1005-GB03-TH-N90-GBP,FY27-Q2,0.003171,-0.002015,0.000482,0.004704\r
Oct-26,PKG-1005-GB03-TH-N90-GBP,FY27-Q3,0.003308,0.001794,0.000529,0.000985\r
Oct-26,PKG-1005-GB03-TH-N90-GBP,FY27-Q4,-0.005396,-0.001489,0.000585,-0.004492\r
Nov-25,PKG-1006-GB03-TH-N90-GBP,FY25-Q2,0.012,0.0,0.0,0.0\r
Nov-25,PKG-1006-GB03-TH-N90-GBP,FY25-Q3,-0.005769,0.0,0.0,0.0\r
Nov-25,PKG-1006-GB03-TH-N90-GBP,FY25-Q4,-0.002963,0.0,0.0,0.0\r
Nov-25,PKG-1006-GB03-TH-N90-GBP,FY26-Q1,0.005984,0.0,0.0,0.0\r
Nov-25,PKG-1006-GB03-TH-N90-GBP,FY26-Q2,0.008802,0.0,0.0,0.0\r
Nov-25,PKG-1006-GB03-TH-N90-GBP,FY26-Q3,0.005702,0.0,0.0,0.0\r
Nov-25,PKG-1006-GB03-TH-N90-GBP,FY26-Q4,-0.002798,0.0,0.0,0.0\r
Nov-25,PKG-1006-GB03-TH-N90-GBP,FY27-Q1,-0.002824,0.0,0.0,0.0\r
Nov-25,PKG-1006-GB03-TH-N90-GBP,FY27-Q2,-0.002851,0.0,0.0,0.0\r
Nov-25,PKG-1006-GB03-TH-N90-GBP,FY27-Q4,0.002878,0.0,0.0,0.0\r
Feb-26,PKG-1006-GB03-TH-N90-GBP,FY25-Q2,0.012,0.0,0.0,0.0\r
Feb-26,PKG-1006-GB03-TH-N90-GBP,FY25-Q3,-0.005769,0.0,0.0,0.0\r
Feb-26,PKG-1006-GB03-TH-N90-GBP,FY25-Q4,-0.002941,0.0,0.0,0.0\r
Feb-26,PKG-1006-GB03-TH-N90-GBP,FY26-Q1,0.006046,0.0,0.0,0.0\r
Feb-26,PKG-1006-GB03-TH-N90-GBP,FY26-Q2,0.008893,0.0,0.0,0.0\r
Feb-26,PKG-1006-GB03-TH-N90-GBP,FY26-Q3,0.005761,0.0,0.0,0.0\r
Feb-26,PKG-1006-GB03-TH-N90-GBP,FY26-Q4,-0.002827,0.0,0.0,0.0\r
Feb-26,PKG-1006-GB03-TH-N90-GBP,FY27-Q1,-0.002854,0.0,0.0,0.0\r
Feb-26,PKG-1006-GB03-TH-N90-GBP,FY27-Q2,-0.002881,0.0,0.0,0.0\r
Feb-26,PKG-1006-GB03-TH-N90-GBP,FY27-Q4,0.002908,0.0,0.0,0.0\r
Aug-26,PKG-1006-GB03-TH-N90-GBP,FY25-Q2,0.012,0.0,0.0,0.0\r
Aug-26,PKG-1006-GB03-TH-N90-GBP,FY25-Q3,-0.005769,0.0,0.0,0.0\r
Aug-26,PKG-1006-GB03-TH-N90-GBP,FY25-Q4,-0.002941,0.0,0.0,0.0\r
Aug-26,PKG-1006-GB03-TH-N90-GBP,FY26-Q1,0.005941,0.0,0.0,0.0\r
Aug-26,PKG-1006-GB03-TH-N90-GBP,FY26-Q2,0.008738,0.0,0.0,0.0\r
Aug-26,PKG-1006-GB03-TH-N90-GBP,FY26-Q3,0.005599,0.0,0.0,0.0\r
Aug-26,PKG-1006-GB03-TH-N90-GBP,FY26-Q4,-0.002748,0.0,0.0,0.0\r
Aug-26,PKG-1006-GB03-TH-N90-GBP,FY27-Q1,-0.002773,0.0,0.0,0.0\r
Aug-26,PKG-1006-GB03-TH-N90-GBP,FY27-Q2,-0.002799,0.0,0.0,0.0\r
Aug-26,PKG-1006-GB03-TH-N90-GBP,FY27-Q4,0.002826,0.0,0.0,0.0\r
Oct-26,PKG-1006-GB03-TH-N90-GBP,FY25-Q2,0.012,0.0,0.0,0.0\r
Oct-26,PKG-1006-GB03-TH-N90-GBP,FY25-Q3,-0.005769,0.0,0.0,0.0\r
Oct-26,PKG-1006-GB03-TH-N90-GBP,FY25-Q4,-0.002941,0.0,0.0,0.0\r
Oct-26,PKG-1006-GB03-TH-N90-GBP,FY26-Q1,0.005941,0.0,0.0,0.0\r
Oct-26,PKG-1006-GB03-TH-N90-GBP,FY26-Q2,0.008738,0.0,0.0,0.0\r
Oct-26,PKG-1006-GB03-TH-N90-GBP,FY26-Q3,0.00566,0.0,0.0,0.0\r
Oct-26,PKG-1006-GB03-TH-N90-GBP,FY26-Q4,-0.002731,0.0,0.0,0.0\r
Oct-26,PKG-1006-GB03-TH-N90-GBP,FY27-Q1,-0.002756,0.0,0.0,0.0\r
Oct-26,PKG-1006-GB03-TH-N90-GBP,FY27-Q2,-0.002782,0.0,0.0,0.0\r
Oct-26,PKG-1006-GB03-TH-N90-GBP,FY27-Q4,0.002809,0.0,0.0,0.0\r
Nov-25,PKG-1006-DE01-TH-N90-EUR,FY25-Q2,0.012,0.0,0.0,0.0\r
Nov-25,PKG-1006-DE01-TH-N90-EUR,FY25-Q3,-0.005769,0.0,0.0,0.0\r
Nov-25,PKG-1006-DE01-TH-N90-EUR,FY25-Q4,-0.002963,0.0,0.0,0.0\r
Nov-25,PKG-1006-DE01-TH-N90-EUR,FY26-Q1,0.005984,0.0,0.0,0.0\r
Nov-25,PKG-1006-DE01-TH-N90-EUR,FY26-Q2,0.008802,0.0,0.0,0.0\r
Nov-25,PKG-1006-DE01-TH-N90-EUR,FY26-Q3,0.005702,0.0,0.0,0.0\r
Nov-25,PKG-1006-DE01-TH-N90-EUR,FY26-Q4,-0.002798,0.0,0.0,0.0\r
Nov-25,PKG-1006-DE01-TH-N90-EUR,FY27-Q1,-0.002824,0.0,0.0,0.0\r
Nov-25,PKG-1006-DE01-TH-N90-EUR,FY27-Q2,-0.002851,0.0,0.0,0.0\r
Nov-25,PKG-1006-DE01-TH-N90-EUR,FY27-Q4,0.002878,0.0,0.0,0.0\r
Feb-26,PKG-1006-DE01-TH-N90-EUR,FY25-Q2,0.012,0.0,0.0,0.0\r
Feb-26,PKG-1006-DE01-TH-N90-EUR,FY25-Q3,-0.005769,0.0,0.0,0.0\r
Feb-26,PKG-1006-DE01-TH-N90-EUR,FY25-Q4,-0.002941,0.0,0.0,0.0\r
Feb-26,PKG-1006-DE01-TH-N90-EUR,FY26-Q1,0.006046,0.0,0.0,0.0\r
Feb-26,PKG-1006-DE01-TH-N90-EUR,FY26-Q2,0.008893,0.0,0.0,0.0\r
Feb-26,PKG-1006-DE01-TH-N90-EUR,FY26-Q3,0.005761,0.0,0.0,0.0\r
Feb-26,PKG-1006-DE01-TH-N90-EUR,FY26-Q4,-0.002827,0.0,0.0,0.0\r
Feb-26,PKG-1006-DE01-TH-N90-EUR,FY27-Q1,-0.002854,0.0,0.0,0.0\r
Feb-26,PKG-1006-DE01-TH-N90-EUR,FY27-Q2,-0.002881,0.0,0.0,0.0\r
Feb-26,PKG-1006-DE01-TH-N90-EUR,FY27-Q4,0.002908,0.0,0.0,0.0\r
Aug-26,PKG-1006-DE01-TH-N90-EUR,FY25-Q2,0.012,0.0,0.0,0.0\r
Aug-26,PKG-1006-DE01-TH-N90-EUR,FY25-Q3,-0.005769,0.0,0.0,0.0\r
Aug-26,PKG-1006-DE01-TH-N90-EUR,FY25-Q4,-0.002941,0.0,0.0,0.0\r
Aug-26,PKG-1006-DE01-TH-N90-EUR,FY26-Q1,0.005941,0.0,0.0,0.0\r
Aug-26,PKG-1006-DE01-TH-N90-EUR,FY26-Q2,0.008738,0.0,0.0,0.0\r
Aug-26,PKG-1006-DE01-TH-N90-EUR,FY26-Q3,0.005599,0.0,0.0,0.0\r
Aug-26,PKG-1006-DE01-TH-N90-EUR,FY26-Q4,-0.002748,0.0,0.0,0.0\r
Aug-26,PKG-1006-DE01-TH-N90-EUR,FY27-Q1,-0.002773,0.0,0.0,0.0\r
Aug-26,PKG-1006-DE01-TH-N90-EUR,FY27-Q2,-0.002799,0.0,0.0,0.0\r
Aug-26,PKG-1006-DE01-TH-N90-EUR,FY27-Q4,0.002826,0.0,0.0,0.0\r
Oct-26,PKG-1006-DE01-TH-N90-EUR,FY25-Q2,0.012,0.0,0.0,0.0\r
Oct-26,PKG-1006-DE01-TH-N90-EUR,FY25-Q3,-0.005769,0.0,0.0,0.0\r
Oct-26,PKG-1006-DE01-TH-N90-EUR,FY25-Q4,-0.002941,0.0,0.0,0.0\r
Oct-26,PKG-1006-DE01-TH-N90-EUR,FY26-Q1,0.005941,0.0,0.0,0.0\r
Oct-26,PKG-1006-DE01-TH-N90-EUR,FY26-Q2,0.008738,0.0,0.0,0.0\r
Oct-26,PKG-1006-DE01-TH-N90-EUR,FY26-Q3,0.00566,0.0,0.0,0.0\r
Oct-26,PKG-1006-DE01-TH-N90-EUR,FY26-Q4,-0.002731,0.0,0.0,0.0\r
Oct-26,PKG-1006-DE01-TH-N90-EUR,FY27-Q1,-0.002756,0.0,0.0,0.0\r
Oct-26,PKG-1006-DE01-TH-N90-EUR,FY27-Q2,-0.002782,0.0,0.0,0.0\r
Oct-26,PKG-1006-DE01-TH-N90-EUR,FY27-Q4,0.002809,0.0,0.0,0.0\r
Nov-25,PKG-1006-NL02-TH-N60-EUR,FY25-Q2,0.012,0.0,0.0,0.0\r
Nov-25,PKG-1006-NL02-TH-N60-EUR,FY25-Q3,-0.005769,0.0,0.0,0.0\r
Nov-25,PKG-1006-NL02-TH-N60-EUR,FY25-Q4,-0.002963,0.0,0.0,0.0\r
Nov-25,PKG-1006-NL02-TH-N60-EUR,FY26-Q1,0.005984,0.0,0.0,0.0\r
Nov-25,PKG-1006-NL02-TH-N60-EUR,FY26-Q2,0.008802,0.0,0.0,0.0\r
Nov-25,PKG-1006-NL02-TH-N60-EUR,FY26-Q3,0.005702,0.0,0.0,0.0\r
Nov-25,PKG-1006-NL02-TH-N60-EUR,FY26-Q4,-0.002798,0.0,0.0,0.0\r
Nov-25,PKG-1006-NL02-TH-N60-EUR,FY27-Q1,-0.002824,0.0,0.0,0.0\r
Nov-25,PKG-1006-NL02-TH-N60-EUR,FY27-Q2,-0.002851,0.0,0.0,0.0\r
Nov-25,PKG-1006-NL02-TH-N60-EUR,FY27-Q4,0.002878,0.0,0.0,0.0\r
Feb-26,PKG-1006-NL02-TH-N60-EUR,FY25-Q2,0.012,0.0,0.0,0.0\r
Feb-26,PKG-1006-NL02-TH-N60-EUR,FY25-Q3,-0.005769,0.0,0.0,0.0\r
Feb-26,PKG-1006-NL02-TH-N60-EUR,FY25-Q4,-0.002941,0.0,0.0,0.0\r
Feb-26,PKG-1006-NL02-TH-N60-EUR,FY26-Q1,0.006046,0.0,0.0,0.0\r
Feb-26,PKG-1006-NL02-TH-N60-EUR,FY26-Q2,0.008893,0.0,0.0,0.0\r
Feb-26,PKG-1006-NL02-TH-N60-EUR,FY26-Q3,0.005761,0.0,0.0,0.0\r
Feb-26,PKG-1006-NL02-TH-N60-EUR,FY26-Q4,-0.002827,0.0,0.0,0.0\r
Feb-26,PKG-1006-NL02-TH-N60-EUR,FY27-Q1,-0.002854,0.0,0.0,0.0\r
Feb-26,PKG-1006-NL02-TH-N60-EUR,FY27-Q2,-0.002881,0.0,0.0,0.0\r
Feb-26,PKG-1006-NL02-TH-N60-EUR,FY27-Q4,0.002908,0.0,0.0,0.0\r
Aug-26,PKG-1006-NL02-TH-N60-EUR,FY25-Q2,0.012,0.0,0.0,0.0\r
Aug-26,PKG-1006-NL02-TH-N60-EUR,FY25-Q3,-0.005769,0.0,0.0,0.0\r
Aug-26,PKG-1006-NL02-TH-N60-EUR,FY25-Q4,-0.002941,0.0,0.0,0.0\r
Aug-26,PKG-1006-NL02-TH-N60-EUR,FY26-Q1,0.005941,0.0,0.0,0.0\r
Aug-26,PKG-1006-NL02-TH-N60-EUR,FY26-Q2,0.008738,0.0,0.0,0.0\r
Aug-26,PKG-1006-NL02-TH-N60-EUR,FY26-Q3,0.005599,0.0,0.0,0.0\r
Aug-26,PKG-1006-NL02-TH-N60-EUR,FY26-Q4,-0.002748,0.0,0.0,0.0\r
Aug-26,PKG-1006-NL02-TH-N60-EUR,FY27-Q1,-0.002773,0.0,0.0,0.0\r
Aug-26,PKG-1006-NL02-TH-N60-EUR,FY27-Q2,-0.002799,0.0,0.0,0.0\r
Aug-26,PKG-1006-NL02-TH-N60-EUR,FY27-Q4,0.002826,0.0,0.0,0.0\r
Oct-26,PKG-1006-NL02-TH-N60-EUR,FY25-Q2,0.012,0.0,0.0,0.0\r
Oct-26,PKG-1006-NL02-TH-N60-EUR,FY25-Q3,-0.005769,0.0,0.0,0.0\r
Oct-26,PKG-1006-NL02-TH-N60-EUR,FY25-Q4,-0.002941,0.0,0.0,0.0\r
Oct-26,PKG-1006-NL02-TH-N60-EUR,FY26-Q1,0.005941,0.0,0.0,0.0\r
Oct-26,PKG-1006-NL02-TH-N60-EUR,FY26-Q2,0.008738,0.0,0.0,0.0\r
Oct-26,PKG-1006-NL02-TH-N60-EUR,FY26-Q3,0.00566,0.0,0.0,0.0\r
Oct-26,PKG-1006-NL02-TH-N60-EUR,FY26-Q4,-0.002731,0.0,0.0,0.0\r
Oct-26,PKG-1006-NL02-TH-N60-EUR,FY27-Q1,-0.002756,0.0,0.0,0.0\r
Oct-26,PKG-1006-NL02-TH-N60-EUR,FY27-Q2,-0.002782,0.0,0.0,0.0\r
Oct-26,PKG-1006-NL02-TH-N60-EUR,FY27-Q4,0.002809,0.0,0.0,0.0\r
Nov-25,PKG-1007-MX06-KG-N60-MXN,FY25-Q2,-0.018332,0.003367,0.001877,-0.023577\r
Nov-25,PKG-1007-MX06-KG-N60-MXN,FY25-Q3,-0.019784,-0.008361,0.001212,-0.012634\r
Nov-25,PKG-1007-MX06-KG-N60-MXN,FY25-Q4,-0.014514,-0.009751,0.001343,-0.006106\r
Nov-25,PKG-1007-MX06-KG-N60-MXN,FY26-Q1,-0.011954,-0.007478,0.001483,-0.005959\r
Nov-25,PKG-1007-MX06-KG-N60-MXN,FY26-Q2,0.029539,0.002444,0.001109,0.025986\r
Nov-25,PKG-1007-MX06-KG-N60-MXN,FY26-Q3,-0.002642,0.002313,0.001541,-0.006496\r
Nov-25,PKG-1007-MX06-KG-N60-MXN,FY26-Q4,0.006384,0.002405,0.00202,0.001959\r
Nov-25,PKG-1007-MX06-KG-N60-MXN,FY27-Q1,1e-06,-0.000485,0.001438,-0.000951\r
Nov-25,PKG-1007-MX06-KG-N60-MXN,FY27-Q2,0.002924,0.000678,0.001154,0.001092\r
Nov-25,PKG-1007-MX06-KG-N60-MXN,FY27-Q3,0.008623,0.000929,0.001944,0.00575\r
Nov-25,PKG-1007-MX06-KG-N60-MXN,FY27-Q4,0.008624,0.002112,0.001659,0.004852\r
Feb-26,PKG-1007-MX06-KG-N60-MXN,FY25-Q2,-0.018602,0.003367,0.001607,-0.023577\r
Feb-26,PKG-1007-MX06-KG-N60-MXN,FY25-Q3,-0.01971,-0.008361,0.001285,-0.012634\r
Feb-26,PKG-1007-MX06-KG-N60-MXN,FY25-Q4,-0.016099,-0.009751,0.001092,-0.007441\r
Feb-26,PKG-1007-MX06-KG-N60-MXN,FY26-Q1,-0.0092,-0.005782,0.001274,-0.004692\r
Feb-26,PKG-1007-MX06-KG-N60-MXN,FY26-Q2,0.011875,0.00216,0.001634,0.008081\r
Feb-26,PKG-1007-MX06-KG-N60-MXN,FY26-Q3,0.009259,0.003362,0.001102,0.004794\r
Feb-26,PKG-1007-MX06-KG-N60-MXN,FY26-Q4,0.011555,0.005195,0.001418,0.004942\r
Feb-26,PKG-1007-MX06-KG-N60-MXN,FY27-Q1,-0.007609,-0.001093,0.001301,-0.007817\r
Feb-26,PKG-1007-MX06-KG-N60-MXN,FY27-Q2,0.00476,0.000692,0.00161,0.002457\r
Feb-26,PKG-1007-MX06-KG-N60-MXN,FY27-Q3,0.014324,0.005192,0.001322,0.00781\r
Feb-26,PKG-1007-MX06-KG-N60-MXN,FY27-Q4,0.009122,-0.001034,0.001739,0.008417\r
Aug-26,PKG-1007-MX06-KG-N60-MXN,FY25-Q2,-0.019044,0.003367,0.001166,-0.023577\r
Aug-26,PKG-1007-MX06-KG-N60-MXN,FY25-Q3,-0.019438,-0.008361,0.001557,-0.012634\r
Aug-26,PKG-1007-MX06-KG-N60-MXN,FY25-Q4,-0.015767,-0.009751,0.001425,-0.007441\r
Aug-26,PKG-1007-MX06-KG-N60-MXN,FY26-Q1,-0.004539,-0.005782,0.001683,-0.00044\r
Aug-26,PKG-1007-MX06-KG-N60-MXN,FY26-Q2,0.016708,0.001638,0.001523,0.013547\r
Aug-26,PKG-1007-MX06-KG-N60-MXN,FY26-Q3,0.003075,0.005597,0.002137,-0.004659\r
Aug-26,PKG-1007-MX06-KG-N60-MXN,FY26-Q4,0.010732,0.002301,0.00182,0.006611\r
Aug-26,PKG-1007-MX06-KG-N60-MXN,FY27-Q1,0.012071,0.004454,0.001439,0.006177\r
Aug-26,PKG-1007-MX06-KG-N60-MXN,FY27-Q2,0.000514,-0.003728,0.001224,0.003019\r
Aug-26,PKG-1007-MX06-KG-N60-MXN,FY27-Q3,-0.001348,-0.003191,0.001916,-7.2e-05\r
Aug-26,PKG-1007-MX06-KG-N60-MXN,FY27-Q4,-0.00027,-0.00146,0.001518,-0.000328\r
Oct-26,PKG-1007-MX06-KG-N60-MXN,FY25-Q2,-0.018885,0.003367,0.001325,-0.023577\r
Oct-26,PKG-1007-MX06-KG-N60-MXN,FY25-Q3,-0.019611,-0.008361,0.001384,-0.012634\r
Oct-26,PKG-1007-MX06-KG-N60-MXN,FY25-Q4,-0.015311,-0.009751,0.00188,-0.007441\r
Oct-26,PKG-1007-MX06-KG-N60-MXN,FY26-Q1,-0.004568,-0.005782,0.001654,-0.00044\r
Oct-26,PKG-1007-MX06-KG-N60-MXN,FY26-Q2,0.016287,0.001638,0.001102,0.013547\r
Oct-26,PKG-1007-MX06-KG-N60-MXN,FY26-Q3,0.003788,0.005597,0.001932,-0.003741\r
Oct-26,PKG-1007-MX06-KG-N60-MXN,FY26-Q4,0.01018,0.004382,0.001688,0.004111\r
Oct-26,PKG-1007-MX06-KG-N60-MXN,FY27-Q1,0.003143,0.002567,0.001894,-0.001319\r
Oct-26,PKG-1007-MX06-KG-N60-MXN,FY27-Q2,0.002429,-0.002015,0.00105,0.003394\r
Oct-26,PKG-1007-MX06-KG-N60-MXN,FY27-Q3,0.012362,0.001794,0.001402,0.009166\r
Oct-26,PKG-1007-MX06-KG-N60-MXN,FY27-Q4,-0.004171,-0.001489,0.001602,-0.004283\r
Nov-25,PKG-1007-NL02-KG-N90-EUR,FY25-Q2,-0.017368,0.003367,0.000771,-0.021506\r
Nov-25,PKG-1007-NL02-KG-N90-EUR,FY25-Q3,-0.024378,-0.008361,0.000837,-0.016854\r
Nov-25,PKG-1007-NL02-KG-N90-EUR,FY25-Q4,-0.005159,-0.009751,0.000692,0.003899\r
Nov-25,PKG-1007-NL02-KG-N90-EUR,FY26-Q1,-0.01617,-0.007478,0.000819,-0.009511\r
Nov-25,PKG-1007-NL02-KG-N90-EUR,FY26-Q2,0.009422,0.002444,0.000605,0.006374\r
Nov-25,PKG-1007-NL02-KG-N90-EUR,FY26-Q3,0.004039,0.002313,0.000473,0.001253\r
Nov-25,PKG-1007-NL02-KG-N90-EUR,FY26-Q4,0.008696,0.002405,0.000637,0.005654\r
Nov-25,PKG-1007-NL02-KG-N90-EUR,FY27-Q1,0.002587,-0.000485,0.000669,0.002404\r
Nov-25,PKG-1007-NL02-KG-N90-EUR,FY27-Q2,0.000943,0.000678,0.000592,-0.000327\r
Nov-25,PKG-1007-NL02-KG-N90-EUR,FY27-Q3,-0.000729,0.000929,0.00083,-0.002489\r
Nov-25,PKG-1007-NL02-KG-N90-EUR,FY27-Q4,0.001627,0.002112,0.000611,-0.001097\r
Feb-26,PKG-1007-NL02-KG-N90-EUR,FY25-Q2,-0.017328,0.003367,0.00081,-0.021506\r
Feb-26,PKG-1007-NL02-KG-N90-EUR,FY25-Q3,-0.024706,-0.008361,0.000509,-0.016854\r
Feb-26,PKG-1007-NL02-KG-N90-EUR,FY25-Q4,-0.008017,-0.009751,0.000571,0.001163\r
Feb-26,PKG-1007-NL02-KG-N90-EUR,FY26-Q1,-0.009465,-0.005782,0.000608,-0.004291\r
Feb-26,PKG-1007-NL02-KG-N90-EUR,FY26-Q2,-0.000868,0.00216,0.000592,-0.00362\r
Feb-26,PKG-1007-NL02-KG-N90-EUR,FY26-Q3,0.010212,0.003362,0.000476,0.006374\r
Feb-26,PKG-1007-NL02-KG-N90-EUR,FY26-Q4,0.009445,0.005195,0.000474,0.003777\r
Feb-26,PKG-1007-NL02-KG-N90-EUR,FY27-Q1,-0.003563,-0.001093,0.000821,-0.003292\r
Feb-26,PKG-1007-NL02-KG-N90-EUR,FY27-Q2,0.002389,0.000692,0.000707,0.000989\r
Feb-26,PKG-1007-NL02-KG-N90-EUR,FY27-Q3,0.010424,0.005192,0.00059,0.004643\r
Feb-26,PKG-1007-NL02-KG-N90-EUR,FY27-Q4,0.000293,-0.001034,0.000629,0.000698\r
Aug-26,PKG-1007-NL02-KG-N90-EUR,FY25-Q2,-0.017639,0.003367,0.0005,-0.021506\r
Aug-26,PKG-1007-NL02-KG-N90-EUR,FY25-Q3,-0.024508,-0.008361,0.000707,-0.016854\r
Aug-26,PKG-1007-NL02-KG-N90-EUR,FY25-Q4,-0.007927,-0.009751,0.000661,0.001163\r
Aug-26,PKG-1007-NL02-KG-N90-EUR,FY26-Q1,-0.010877,-0.005782,0.000705,-0.0058\r
Aug-26,PKG-1007-NL02-KG-N90-EUR,FY26-Q2,0.005803,0.001638,0.000644,0.003521\r
Aug-26,PKG-1007-NL02-KG-N90-EUR,FY26-Q3,0.005781,0.005597,0.0006,-0.000416\r
Aug-26,PKG-1007-NL02-KG-N90-EUR,FY26-Q4,0.012178,0.002301,0.000818,0.00906\r
Aug-26,PKG-1007-NL02-KG-N90-EUR,FY27-Q1,0.005017,0.004454,0.000665,-0.000102\r
Aug-26,PKG-1007-NL02-KG-N90-EUR,FY27-Q2,0.002322,-0.003728,0.000448,0.005602\r
Aug-26,PKG-1007-NL02-KG-N90-EUR,FY27-Q3,-0.003211,-0.003191,0.000739,-0.000758\r
Aug-26,PKG-1007-NL02-KG-N90-EUR,FY27-Q4,8.1e-05,-0.00146,0.000747,0.000795\r
Oct-26,PKG-1007-NL02-KG-N90-EUR,FY25-Q2,-0.017441,0.003367,0.000697,-0.021506\r
Oct-26,PKG-1007-NL02-KG-N90-EUR,FY25-Q3,-0.024568,-0.008361,0.000647,-0.016854\r
Oct-26,PKG-1007-NL02-KG-N90-EUR,FY25-Q4,-0.007848,-0.009751,0.00074,0.001163\r
Oct-26,PKG-1007-NL02-KG-N90-EUR,FY26-Q1,-0.010982,-0.005782,0.0006,-0.0058\r
Oct-26,PKG-1007-NL02-KG-N90-EUR,FY26-Q2,0.005939,0.001638,0.00078,0.003521\r
Oct-26,PKG-1007-NL02-KG-N90-EUR,FY26-Q3,0.007907,0.005597,0.000562,0.001748\r
Oct-26,PKG-1007-NL02-KG-N90-EUR,FY26-Q4,0.008802,0.004382,0.000717,0.003703\r
Oct-26,PKG-1007-NL02-KG-N90-EUR,FY27-Q1,0.004827,0.002567,0.000627,0.001632\r
Oct-26,PKG-1007-NL02-KG-N90-EUR,FY27-Q2,-0.003071,-0.002015,0.000579,-0.001635\r
Oct-26,PKG-1007-NL02-KG-N90-EUR,FY27-Q3,0.011025,0.001794,0.000815,0.008416\r
Oct-26,PKG-1007-NL02-KG-N90-EUR,FY27-Q4,-0.006326,-0.001489,0.000545,-0.005382\r
Nov-25,PKG-1007-TR05-KG-N30-TRY,FY25-Q2,0.070076,0.003367,0.00984,0.056869\r
Nov-25,PKG-1007-TR05-KG-N30-TRY,FY25-Q3,0.026435,-0.008361,0.008552,0.026244\r
Nov-25,PKG-1007-TR05-KG-N30-TRY,FY25-Q4,0.021547,-0.009751,0.008443,0.022854\r
Nov-25,PKG-1007-TR05-KG-N30-TRY,FY26-Q1,0.019938,-0.007478,0.006686,0.020729\r
Nov-25,PKG-1007-TR05-KG-N30-TRY,FY26-Q2,0.031538,0.002444,0.009497,0.019597\r
Nov-25,PKG-1007-TR05-KG-N30-TRY,FY26-Q3,0.03907,0.002313,0.009739,0.027018\r
Nov-25,PKG-1007-TR05-KG-N30-TRY,FY26-Q4,0.03741,0.002405,0.006085,0.02892\r
Nov-25,PKG-1007-TR05-KG-N30-TRY,FY27-Q1,0.022267,-0.000485,0.008751,0.014002\r
Nov-25,PKG-1007-TR05-KG-N30-TRY,FY27-Q2,0.034868,0.000678,0.009484,0.024705\r
Nov-25,PKG-1007-TR05-KG-N30-TRY,FY27-Q3,0.01894,0.000929,0.007239,0.010772\r
Nov-25,PKG-1007-TR05-KG-N30-TRY,FY27-Q4,0.03161,0.002112,0.007644,0.021853\r
Feb-26,PKG-1007-TR05-KG-N30-TRY,FY25-Q2,0.068151,0.003367,0.007915,0.056869\r
Feb-26,PKG-1007-TR05-KG-N30-TRY,FY25-Q3,0.026633,-0.008361,0.00875,0.026244\r
Feb-26,PKG-1007-TR05-KG-N30-TRY,FY25-Q4,0.023848,-0.009751,0.007748,0.025851\r
Feb-26,PKG-1007-TR05-KG-N30-TRY,FY26-Q1,0.01013,-0.005782,0.005891,0.01002\r
Feb-26,PKG-1007-TR05-KG-N30-TRY,FY26-Q2,0.032631,0.00216,0.008653,0.021818\r
Feb-26,PKG-1007-TR05-KG-N30-TRY,FY26-Q3,0.035539,0.003362,0.00956,0.022617\r
Feb-26,PKG-1007-TR05-KG-N30-TRY,FY26-Q4,0.041376,0.005195,0.007048,0.029134\r
Feb-26,PKG-1007-TR05-KG-N30-TRY,FY27-Q1,0.026103,-0.001093,0.006896,0.0203\r
Feb-26,PKG-1007-TR05-KG-N30-TRY,FY27-Q2,0.020419,0.000692,0.007345,0.012382\r
Feb-26,PKG-1007-TR05-KG-N30-TRY,FY27-Q3,0.040595,0.005192,0.008564,0.02684\r
Feb-26,PKG-1007-TR05-KG-N30-TRY,FY27-Q4,0.030737,-0.001034,0.009816,0.021955\r
Aug-26,PKG-1007-TR05-KG-N30-TRY,FY25-Q2,0.068533,0.003367,0.008298,0.056869\r
Aug-26,PKG-1007-TR05-KG-N30-TRY,FY25-Q3,0.0283,-0.008361,0.010418,0.026244\r
Aug-26,PKG-1007-TR05-KG-N30-TRY,FY25-Q4,0.022893,-0.009751,0.006793,0.025851\r
Aug-26,PKG-1007-TR05-KG-N30-TRY,FY26-Q1,0.014628,-0.005782,0.005935,0.014474\r
Aug-26,PKG-1007-TR05-KG-N30-TRY,FY26-Q2,0.035711,0.001638,0.009011,0.025062\r
Aug-26,PKG-1007-TR05-KG-N30-TRY,FY26-Q3,0.031674,0.005597,0.008932,0.017146\r
Aug-26,PKG-1007-TR05-KG-N30-TRY,FY26-Q4,0.040812,0.002301,0.007134,0.031377\r
Aug-26,PKG-1007-TR05-KG-N30-TRY,FY27-Q1,0.039983,0.004454,0.009165,0.026365\r
Aug-26,PKG-1007-TR05-KG-N30-TRY,FY27-Q2,0.028629,-0.003728,0.008918,0.023439\r
Aug-26,PKG-1007-TR05-KG-N30-TRY,FY27-Q3,0.016597,-0.003191,0.007931,0.011857\r
Aug-26,PKG-1007-TR05-KG-N30-TRY,FY27-Q4,0.02375,-0.00146,0.007307,0.017903\r
Oct-26,PKG-1007-TR05-KG-N30-TRY,FY25-Q2,0.069405,0.003367,0.00917,0.056869\r
Oct-26,PKG-1007-TR05-KG-N30-TRY,FY25-Q3,0.024449,-0.008361,0.006567,0.026244\r
Oct-26,PKG-1007-TR05-KG-N30-TRY,FY25-Q4,0.023355,-0.009751,0.007255,0.025851\r
Oct-26,PKG-1007-TR05-KG-N30-TRY,FY26-Q1,0.013826,-0.005782,0.005133,0.014474\r
Oct-26,PKG-1007-TR05-KG-N30-TRY,FY26-Q2,0.036303,0.001638,0.009603,0.025062\r
Oct-26,PKG-1007-TR05-KG-N30-TRY,FY26-Q3,0.033223,0.005597,0.006365,0.021261\r
Oct-26,PKG-1007-TR05-KG-N30-TRY,FY26-Q4,0.033424,0.004382,0.005804,0.023239\r
Oct-26,PKG-1007-TR05-KG-N30-TRY,FY27-Q1,0.038266,0.002567,0.006354,0.029345\r
Oct-26,PKG-1007-TR05-KG-N30-TRY,FY27-Q2,0.020441,-0.002015,0.00692,0.015536\r
Oct-26,PKG-1007-TR05-KG-N30-TRY,FY27-Q3,0.038759,0.001794,0.010137,0.026829\r
Oct-26,PKG-1007-TR05-KG-N30-TRY,FY27-Q4,0.01172,-0.001489,0.00675,0.00646\r
Nov-25,PKG-1008-DE01-TH-N60-EUR,FY25-Q2,-0.004,0.0,0.0,0.0\r
Nov-25,PKG-1008-DE01-TH-N60-EUR,FY25-Q3,-0.00404,0.0,0.0,0.0\r
Nov-25,PKG-1008-DE01-TH-N60-EUR,FY25-Q4,-0.00396,0.0,0.0,0.0\r
Nov-25,PKG-1008-DE01-TH-N60-EUR,FY26-Q1,0.002001,0.0,0.0,0.0\r
Nov-25,PKG-1008-DE01-TH-N60-EUR,FY26-Q2,0.003981,0.0,0.0,0.0\r
Nov-25,PKG-1008-DE01-TH-N60-EUR,FY26-Q3,0.00394,0.0,0.0,0.0\r
Nov-25,PKG-1008-DE01-TH-N60-EUR,FY26-Q4,0.003901,0.0,0.0,0.0\r
Nov-25,PKG-1008-DE01-TH-N60-EUR,FY27-Q1,0.001931,0.0,0.0,0.0\r
Nov-25,PKG-1008-DE01-TH-N60-EUR,FY27-Q2,0.003843,0.0,0.0,0.0\r
Nov-25,PKG-1008-DE01-TH-N60-EUR,FY27-Q3,0.003805,0.0,0.0,0.0\r
Nov-25,PKG-1008-DE01-TH-N60-EUR,FY27-Q4,0.003768,0.0,0.0,0.0\r
Feb-26,PKG-1008-DE01-TH-N60-EUR,FY25-Q2,-0.004,0.0,0.0,0.0\r
Feb-26,PKG-1008-DE01-TH-N60-EUR,FY25-Q3,-0.00404,0.0,0.0,0.0\r
Feb-26,PKG-1008-DE01-TH-N60-EUR,FY25-Q4,-0.004082,0.0,0.0,0.0\r
Feb-26,PKG-1008-DE01-TH-N60-EUR,FY26-Q1,0.002122,0.0,0.0,0.0\r
Feb-26,PKG-1008-DE01-TH-N60-EUR,FY26-Q2,0.004223,0.0,0.0,0.0\r
Feb-26,PKG-1008-DE01-TH-N60-EUR,FY26-Q3,0.00418,0.0,0.0,0.0\r
Feb-26,PKG-1008-DE01-TH-N60-EUR,FY26-Q4,0.004138,0.0,0.0,0.0\r
Feb-26,PKG-1008-DE01-TH-N60-EUR,FY27-Q1,0.002049,0.0,0.0,0.0\r
Feb-26,PKG-1008-DE01-TH-N60-EUR,FY27-Q2,0.004077,0.0,0.0,0.0\r
Feb-26,PKG-1008-DE01-TH-N60-EUR,FY27-Q3,0.004037,0.0,0.0,0.0\r
Feb-26,PKG-1008-DE01-TH-N60-EUR,FY27-Q4,0.003998,0.0,0.0,0.0\r
Aug-26,PKG-1008-DE01-TH-N60-EUR,FY25-Q2,-0.004,0.0,0.0,0.0\r
Aug-26,PKG-1008-DE01-TH-N60-EUR,FY25-Q3,-0.00404,0.0,0.0,0.0\r
Aug-26,PKG-1008-DE01-TH-N60-EUR,FY25-Q4,-0.004082,0.0,0.0,0.0\r
Aug-26,PKG-1008-DE01-TH-N60-EUR,FY26-Q1,0.002062,0.0,0.0,0.0\r
Aug-26,PKG-1008-DE01-TH-N60-EUR,FY26-Q2,0.004103,0.0,0.0,0.0\r
Aug-26,PKG-1008-DE01-TH-N60-EUR,FY26-Q3,0.00415,0.0,0.0,0.0\r
Aug-26,PKG-1008-DE01-TH-N60-EUR,FY26-Q4,0.004108,0.0,0.0,0.0\r
Aug-26,PKG-1008-DE01-TH-N60-EUR,FY27-Q1,0.002034,0.0,0.0,0.0\r
Aug-26,PKG-1008-DE01-TH-N60-EUR,FY27-Q2,0.004047,0.0,0.0,0.0\r
Aug-26,PKG-1008-DE01-TH-N60-EUR,FY27-Q3,0.004008,0.0,0.0,0.0\r
Aug-26,PKG-1008-DE01-TH-N60-EUR,FY27-Q4,0.003969,0.0,0.0,0.0\r
Oct-26,PKG-1008-DE01-TH-N60-EUR,FY25-Q2,-0.004,0.0,0.0,0.0\r
Oct-26,PKG-1008-DE01-TH-N60-EUR,FY25-Q3,-0.00404,0.0,0.0,0.0\r
Oct-26,PKG-1008-DE01-TH-N60-EUR,FY25-Q4,-0.004082,0.0,0.0,0.0\r
Oct-26,PKG-1008-DE01-TH-N60-EUR,FY26-Q1,0.002062,0.0,0.0,0.0\r
Oct-26,PKG-1008-DE01-TH-N60-EUR,FY26-Q2,0.004103,0.0,0.0,0.0\r
Oct-26,PKG-1008-DE01-TH-N60-EUR,FY26-Q3,0.004061,0.0,0.0,0.0\r
Oct-26,PKG-1008-DE01-TH-N60-EUR,FY26-Q4,0.003981,0.0,0.0,0.0\r
Oct-26,PKG-1008-DE01-TH-N60-EUR,FY27-Q1,0.001971,0.0,0.0,0.0\r
Oct-26,PKG-1008-DE01-TH-N60-EUR,FY27-Q2,0.003922,0.0,0.0,0.0\r
Oct-26,PKG-1008-DE01-TH-N60-EUR,FY27-Q3,0.003884,0.0,0.0,0.0\r
Oct-26,PKG-1008-DE01-TH-N60-EUR,FY27-Q4,0.003846,0.0,0.0,0.0\r
Nov-25,PKG-1008-TR05-TH-N90-TRY,FY25-Q2,-0.004,0.0,0.0,0.0\r
Nov-25,PKG-1008-TR05-TH-N90-TRY,FY25-Q3,-0.00404,0.0,0.0,0.0\r
Nov-25,PKG-1008-TR05-TH-N90-TRY,FY25-Q4,-0.00396,0.0,0.0,0.0\r
Nov-25,PKG-1008-TR05-TH-N90-TRY,FY26-Q1,0.002001,0.0,0.0,0.0\r
Nov-25,PKG-1008-TR05-TH-N90-TRY,FY26-Q2,0.003981,0.0,0.0,0.0\r
Nov-25,PKG-1008-TR05-TH-N90-TRY,FY26-Q3,0.00394,0.0,0.0,0.0\r
Nov-25,PKG-1008-TR05-TH-N90-TRY,FY26-Q4,0.003901,0.0,0.0,0.0\r
Nov-25,PKG-1008-TR05-TH-N90-TRY,FY27-Q1,0.001931,0.0,0.0,0.0\r
Nov-25,PKG-1008-TR05-TH-N90-TRY,FY27-Q2,0.003843,0.0,0.0,0.0\r
Nov-25,PKG-1008-TR05-TH-N90-TRY,FY27-Q3,0.003805,0.0,0.0,0.0\r
Nov-25,PKG-1008-TR05-TH-N90-TRY,FY27-Q4,0.003768,0.0,0.0,0.0\r
Feb-26,PKG-1008-TR05-TH-N90-TRY,FY25-Q2,-0.004,0.0,0.0,0.0\r
Feb-26,PKG-1008-TR05-TH-N90-TRY,FY25-Q3,-0.00404,0.0,0.0,0.0\r
Feb-26,PKG-1008-TR05-TH-N90-TRY,FY25-Q4,-0.004082,0.0,0.0,0.0\r
Feb-26,PKG-1008-TR05-TH-N90-TRY,FY26-Q1,0.002122,0.0,0.0,0.0\r
Feb-26,PKG-1008-TR05-TH-N90-TRY,FY26-Q2,0.004223,0.0,0.0,0.0\r
Feb-26,PKG-1008-TR05-TH-N90-TRY,FY26-Q3,0.00418,0.0,0.0,0.0\r
Feb-26,PKG-1008-TR05-TH-N90-TRY,FY26-Q4,0.004138,0.0,0.0,0.0\r
Feb-26,PKG-1008-TR05-TH-N90-TRY,FY27-Q1,0.002049,0.0,0.0,0.0\r
Feb-26,PKG-1008-TR05-TH-N90-TRY,FY27-Q2,0.004077,0.0,0.0,0.0\r
Feb-26,PKG-1008-TR05-TH-N90-TRY,FY27-Q3,0.004037,0.0,0.0,0.0\r
Feb-26,PKG-1008-TR05-TH-N90-TRY,FY27-Q4,0.003998,0.0,0.0,0.0\r
Aug-26,PKG-1008-TR05-TH-N90-TRY,FY25-Q2,-0.004,0.0,0.0,0.0\r
Aug-26,PKG-1008-TR05-TH-N90-TRY,FY25-Q3,-0.00404,0.0,0.0,0.0\r
Aug-26,PKG-1008-TR05-TH-N90-TRY,FY25-Q4,-0.004082,0.0,0.0,0.0\r
Aug-26,PKG-1008-TR05-TH-N90-TRY,FY26-Q1,0.002062,0.0,0.0,0.0\r
Aug-26,PKG-1008-TR05-TH-N90-TRY,FY26-Q2,0.004103,0.0,0.0,0.0\r
Aug-26,PKG-1008-TR05-TH-N90-TRY,FY26-Q3,0.00415,0.0,0.0,0.0\r
Aug-26,PKG-1008-TR05-TH-N90-TRY,FY26-Q4,0.004108,0.0,0.0,0.0\r
Aug-26,PKG-1008-TR05-TH-N90-TRY,FY27-Q1,0.002034,0.0,0.0,0.0\r
Aug-26,PKG-1008-TR05-TH-N90-TRY,FY27-Q2,0.004047,0.0,0.0,0.0\r
Aug-26,PKG-1008-TR05-TH-N90-TRY,FY27-Q3,0.004008,0.0,0.0,0.0\r
Aug-26,PKG-1008-TR05-TH-N90-TRY,FY27-Q4,0.003969,0.0,0.0,0.0\r
Oct-26,PKG-1008-TR05-TH-N90-TRY,FY25-Q2,-0.004,0.0,0.0,0.0\r
Oct-26,PKG-1008-TR05-TH-N90-TRY,FY25-Q3,-0.00404,0.0,0.0,0.0\r
Oct-26,PKG-1008-TR05-TH-N90-TRY,FY25-Q4,-0.004082,0.0,0.0,0.0\r
Oct-26,PKG-1008-TR05-TH-N90-TRY,FY26-Q1,0.002062,0.0,0.0,0.0\r
Oct-26,PKG-1008-TR05-TH-N90-TRY,FY26-Q2,0.004103,0.0,0.0,0.0\r
Oct-26,PKG-1008-TR05-TH-N90-TRY,FY26-Q3,0.004061,0.0,0.0,0.0\r
Oct-26,PKG-1008-TR05-TH-N90-TRY,FY26-Q4,0.003981,0.0,0.0,0.0\r
Oct-26,PKG-1008-TR05-TH-N90-TRY,FY27-Q1,0.001971,0.0,0.0,0.0\r
Oct-26,PKG-1008-TR05-TH-N90-TRY,FY27-Q2,0.003922,0.0,0.0,0.0\r
Oct-26,PKG-1008-TR05-TH-N90-TRY,FY27-Q3,0.003884,0.0,0.0,0.0\r
Oct-26,PKG-1008-TR05-TH-N90-TRY,FY27-Q4,0.003846,0.0,0.0,0.0\r
Nov-25,PKG-1009-NL02-TH-N30-EUR,FY25-Q2,-0.004,0.0,0.0,0.0\r
Nov-25,PKG-1009-NL02-TH-N30-EUR,FY25-Q3,-0.00404,0.0,0.0,0.0\r
Nov-25,PKG-1009-NL02-TH-N30-EUR,FY25-Q4,-0.00396,0.0,0.0,0.0\r
Nov-25,PKG-1009-NL02-TH-N30-EUR,FY26-Q1,0.002001,0.0,0.0,0.0\r
Nov-25,PKG-1009-NL02-TH-N30-EUR,FY26-Q2,0.003981,0.0,0.0,0.0\r
Nov-25,PKG-1009-NL02-TH-N30-EUR,FY26-Q3,0.00394,0.0,0.0,0.0\r
Nov-25,PKG-1009-NL02-TH-N30-EUR,FY26-Q4,0.003901,0.0,0.0,0.0\r
Nov-25,PKG-1009-NL02-TH-N30-EUR,FY27-Q1,0.001931,0.0,0.0,0.0\r
Nov-25,PKG-1009-NL02-TH-N30-EUR,FY27-Q2,0.003843,0.0,0.0,0.0\r
Nov-25,PKG-1009-NL02-TH-N30-EUR,FY27-Q3,0.003805,0.0,0.0,0.0\r
Nov-25,PKG-1009-NL02-TH-N30-EUR,FY27-Q4,0.003768,0.0,0.0,0.0\r
Feb-26,PKG-1009-NL02-TH-N30-EUR,FY25-Q2,-0.004,0.0,0.0,0.0\r
Feb-26,PKG-1009-NL02-TH-N30-EUR,FY25-Q3,-0.00404,0.0,0.0,0.0\r
Feb-26,PKG-1009-NL02-TH-N30-EUR,FY25-Q4,-0.004082,0.0,0.0,0.0\r
Feb-26,PKG-1009-NL02-TH-N30-EUR,FY26-Q1,0.002122,0.0,0.0,0.0\r
Feb-26,PKG-1009-NL02-TH-N30-EUR,FY26-Q2,0.004223,0.0,0.0,0.0\r
Feb-26,PKG-1009-NL02-TH-N30-EUR,FY26-Q3,0.00418,0.0,0.0,0.0\r
Feb-26,PKG-1009-NL02-TH-N30-EUR,FY26-Q4,0.004138,0.0,0.0,0.0\r
Feb-26,PKG-1009-NL02-TH-N30-EUR,FY27-Q1,0.002049,0.0,0.0,0.0\r
Feb-26,PKG-1009-NL02-TH-N30-EUR,FY27-Q2,0.004077,0.0,0.0,0.0\r
Feb-26,PKG-1009-NL02-TH-N30-EUR,FY27-Q3,0.004037,0.0,0.0,0.0\r
Feb-26,PKG-1009-NL02-TH-N30-EUR,FY27-Q4,0.003998,0.0,0.0,0.0\r
Aug-26,PKG-1009-NL02-TH-N30-EUR,FY25-Q2,-0.004,0.0,0.0,0.0\r
Aug-26,PKG-1009-NL02-TH-N30-EUR,FY25-Q3,-0.00404,0.0,0.0,0.0\r
Aug-26,PKG-1009-NL02-TH-N30-EUR,FY25-Q4,-0.004082,0.0,0.0,0.0\r
Aug-26,PKG-1009-NL02-TH-N30-EUR,FY26-Q1,0.002062,0.0,0.0,0.0\r
Aug-26,PKG-1009-NL02-TH-N30-EUR,FY26-Q2,0.004103,0.0,0.0,0.0\r
Aug-26,PKG-1009-NL02-TH-N30-EUR,FY26-Q3,0.00415,0.0,0.0,0.0\r
Aug-26,PKG-1009-NL02-TH-N30-EUR,FY26-Q4,0.004108,0.0,0.0,0.0\r
Aug-26,PKG-1009-NL02-TH-N30-EUR,FY27-Q1,0.002034,0.0,0.0,0.0\r
Aug-26,PKG-1009-NL02-TH-N30-EUR,FY27-Q2,0.004047,0.0,0.0,0.0\r
Aug-26,PKG-1009-NL02-TH-N30-EUR,FY27-Q3,0.004008,0.0,0.0,0.0\r
Aug-26,PKG-1009-NL02-TH-N30-EUR,FY27-Q4,0.003969,0.0,0.0,0.0\r
Oct-26,PKG-1009-NL02-TH-N30-EUR,FY25-Q2,-0.004,0.0,0.0,0.0\r
Oct-26,PKG-1009-NL02-TH-N30-EUR,FY25-Q3,-0.00404,0.0,0.0,0.0\r
Oct-26,PKG-1009-NL02-TH-N30-EUR,FY25-Q4,-0.004082,0.0,0.0,0.0\r
Oct-26,PKG-1009-NL02-TH-N30-EUR,FY26-Q1,0.002062,0.0,0.0,0.0\r
Oct-26,PKG-1009-NL02-TH-N30-EUR,FY26-Q2,0.004103,0.0,0.0,0.0\r
Oct-26,PKG-1009-NL02-TH-N30-EUR,FY26-Q3,0.004061,0.0,0.0,0.0\r
Oct-26,PKG-1009-NL02-TH-N30-EUR,FY26-Q4,0.003981,0.0,0.0,0.0\r
Oct-26,PKG-1009-NL02-TH-N30-EUR,FY27-Q1,0.001971,0.0,0.0,0.0\r
Oct-26,PKG-1009-NL02-TH-N30-EUR,FY27-Q2,0.003922,0.0,0.0,0.0\r
Oct-26,PKG-1009-NL02-TH-N30-EUR,FY27-Q3,0.003884,0.0,0.0,0.0\r
Oct-26,PKG-1009-NL02-TH-N30-EUR,FY27-Q4,0.003846,0.0,0.0,0.0\r
Nov-25,PKG-1009-DE01-TH-N90-EUR,FY25-Q2,-0.004,0.0,0.0,0.0\r
Nov-25,PKG-1009-DE01-TH-N90-EUR,FY25-Q3,-0.00404,0.0,0.0,0.0\r
Nov-25,PKG-1009-DE01-TH-N90-EUR,FY25-Q4,-0.00396,0.0,0.0,0.0\r
Nov-25,PKG-1009-DE01-TH-N90-EUR,FY26-Q1,0.002001,0.0,0.0,0.0\r
Nov-25,PKG-1009-DE01-TH-N90-EUR,FY26-Q2,0.003981,0.0,0.0,0.0\r
Nov-25,PKG-1009-DE01-TH-N90-EUR,FY26-Q3,0.00394,0.0,0.0,0.0\r
Nov-25,PKG-1009-DE01-TH-N90-EUR,FY26-Q4,0.003901,0.0,0.0,0.0\r
Nov-25,PKG-1009-DE01-TH-N90-EUR,FY27-Q1,0.001931,0.0,0.0,0.0\r
Nov-25,PKG-1009-DE01-TH-N90-EUR,FY27-Q2,0.003843,0.0,0.0,0.0\r
Nov-25,PKG-1009-DE01-TH-N90-EUR,FY27-Q3,0.003805,0.0,0.0,0.0\r
Nov-25,PKG-1009-DE01-TH-N90-EUR,FY27-Q4,0.003768,0.0,0.0,0.0\r
Feb-26,PKG-1009-DE01-TH-N90-EUR,FY25-Q2,-0.004,0.0,0.0,0.0\r
Feb-26,PKG-1009-DE01-TH-N90-EUR,FY25-Q3,-0.00404,0.0,0.0,0.0\r
Feb-26,PKG-1009-DE01-TH-N90-EUR,FY25-Q4,-0.004082,0.0,0.0,0.0\r
Feb-26,PKG-1009-DE01-TH-N90-EUR,FY26-Q1,0.002122,0.0,0.0,0.0\r
Feb-26,PKG-1009-DE01-TH-N90-EUR,FY26-Q2,0.004223,0.0,0.0,0.0\r
Feb-26,PKG-1009-DE01-TH-N90-EUR,FY26-Q3,0.00418,0.0,0.0,0.0\r
Feb-26,PKG-1009-DE01-TH-N90-EUR,FY26-Q4,0.004138,0.0,0.0,0.0\r
Feb-26,PKG-1009-DE01-TH-N90-EUR,FY27-Q1,0.002049,0.0,0.0,0.0\r
Feb-26,PKG-1009-DE01-TH-N90-EUR,FY27-Q2,0.004077,0.0,0.0,0.0\r
Feb-26,PKG-1009-DE01-TH-N90-EUR,FY27-Q3,0.004037,0.0,0.0,0.0\r
Feb-26,PKG-1009-DE01-TH-N90-EUR,FY27-Q4,0.003998,0.0,0.0,0.0\r
Aug-26,PKG-1009-DE01-TH-N90-EUR,FY25-Q2,-0.004,0.0,0.0,0.0\r
Aug-26,PKG-1009-DE01-TH-N90-EUR,FY25-Q3,-0.00404,0.0,0.0,0.0\r
Aug-26,PKG-1009-DE01-TH-N90-EUR,FY25-Q4,-0.004082,0.0,0.0,0.0\r
Aug-26,PKG-1009-DE01-TH-N90-EUR,FY26-Q1,0.002062,0.0,0.0,0.0\r
Aug-26,PKG-1009-DE01-TH-N90-EUR,FY26-Q2,0.004103,0.0,0.0,0.0\r
Aug-26,PKG-1009-DE01-TH-N90-EUR,FY26-Q3,0.00415,0.0,0.0,0.0\r
Aug-26,PKG-1009-DE01-TH-N90-EUR,FY26-Q4,0.004108,0.0,0.0,0.0\r
Aug-26,PKG-1009-DE01-TH-N90-EUR,FY27-Q1,0.002034,0.0,0.0,0.0\r
Aug-26,PKG-1009-DE01-TH-N90-EUR,FY27-Q2,0.004047,0.0,0.0,0.0\r
Aug-26,PKG-1009-DE01-TH-N90-EUR,FY27-Q3,0.004008,0.0,0.0,0.0\r
Aug-26,PKG-1009-DE01-TH-N90-EUR,FY27-Q4,0.003969,0.0,0.0,0.0\r
Oct-26,PKG-1009-DE01-TH-N90-EUR,FY25-Q2,-0.004,0.0,0.0,0.0\r
Oct-26,PKG-1009-DE01-TH-N90-EUR,FY25-Q3,-0.00404,0.0,0.0,0.0\r
Oct-26,PKG-1009-DE01-TH-N90-EUR,FY25-Q4,-0.004082,0.0,0.0,0.0\r
Oct-26,PKG-1009-DE01-TH-N90-EUR,FY26-Q1,0.002062,0.0,0.0,0.0\r
Oct-26,PKG-1009-DE01-TH-N90-EUR,FY26-Q2,0.004103,0.0,0.0,0.0\r
Oct-26,PKG-1009-DE01-TH-N90-EUR,FY26-Q3,0.004061,0.0,0.0,0.0\r
Oct-26,PKG-1009-DE01-TH-N90-EUR,FY26-Q4,0.003981,0.0,0.0,0.0\r
Oct-26,PKG-1009-DE01-TH-N90-EUR,FY27-Q1,0.001971,0.0,0.0,0.0\r
Oct-26,PKG-1009-DE01-TH-N90-EUR,FY27-Q2,0.003922,0.0,0.0,0.0\r
Oct-26,PKG-1009-DE01-TH-N90-EUR,FY27-Q3,0.003884,0.0,0.0,0.0\r
Oct-26,PKG-1009-DE01-TH-N90-EUR,FY27-Q4,0.003846,0.0,0.0,0.0\r
Nov-25,PKG-1009-PL04-TH-N30-PLN,FY25-Q2,-0.004,0.0,0.0,0.0\r
Nov-25,PKG-1009-PL04-TH-N30-PLN,FY25-Q3,-0.00404,0.0,0.0,0.0\r
Nov-25,PKG-1009-PL04-TH-N30-PLN,FY25-Q4,-0.00396,0.0,0.0,0.0\r
Nov-25,PKG-1009-PL04-TH-N30-PLN,FY26-Q1,0.002001,0.0,0.0,0.0\r
Nov-25,PKG-1009-PL04-TH-N30-PLN,FY26-Q2,0.003981,0.0,0.0,0.0\r
Nov-25,PKG-1009-PL04-TH-N30-PLN,FY26-Q3,0.00394,0.0,0.0,0.0\r
Nov-25,PKG-1009-PL04-TH-N30-PLN,FY26-Q4,0.003901,0.0,0.0,0.0\r
Nov-25,PKG-1009-PL04-TH-N30-PLN,FY27-Q1,0.001931,0.0,0.0,0.0\r
Nov-25,PKG-1009-PL04-TH-N30-PLN,FY27-Q2,0.003843,0.0,0.0,0.0\r
Nov-25,PKG-1009-PL04-TH-N30-PLN,FY27-Q3,0.003805,0.0,0.0,0.0\r
Nov-25,PKG-1009-PL04-TH-N30-PLN,FY27-Q4,0.003768,0.0,0.0,0.0\r
Feb-26,PKG-1009-PL04-TH-N30-PLN,FY25-Q2,-0.004,0.0,0.0,0.0\r
Feb-26,PKG-1009-PL04-TH-N30-PLN,FY25-Q3,-0.00404,0.0,0.0,0.0\r
Feb-26,PKG-1009-PL04-TH-N30-PLN,FY25-Q4,-0.004082,0.0,0.0,0.0\r
Feb-26,PKG-1009-PL04-TH-N30-PLN,FY26-Q1,0.002122,0.0,0.0,0.0\r
Feb-26,PKG-1009-PL04-TH-N30-PLN,FY26-Q2,0.004223,0.0,0.0,0.0\r
Feb-26,PKG-1009-PL04-TH-N30-PLN,FY26-Q3,0.00418,0.0,0.0,0.0\r
Feb-26,PKG-1009-PL04-TH-N30-PLN,FY26-Q4,0.004138,0.0,0.0,0.0\r
Feb-26,PKG-1009-PL04-TH-N30-PLN,FY27-Q1,0.002049,0.0,0.0,0.0\r
Feb-26,PKG-1009-PL04-TH-N30-PLN,FY27-Q2,0.004077,0.0,0.0,0.0\r
Feb-26,PKG-1009-PL04-TH-N30-PLN,FY27-Q3,0.004037,0.0,0.0,0.0\r
Feb-26,PKG-1009-PL04-TH-N30-PLN,FY27-Q4,0.003998,0.0,0.0,0.0\r
Aug-26,PKG-1009-PL04-TH-N30-PLN,FY25-Q2,-0.004,0.0,0.0,0.0\r
Aug-26,PKG-1009-PL04-TH-N30-PLN,FY25-Q3,-0.00404,0.0,0.0,0.0\r
Aug-26,PKG-1009-PL04-TH-N30-PLN,FY25-Q4,-0.004082,0.0,0.0,0.0\r
Aug-26,PKG-1009-PL04-TH-N30-PLN,FY26-Q1,0.002062,0.0,0.0,0.0\r
Aug-26,PKG-1009-PL04-TH-N30-PLN,FY26-Q2,0.004103,0.0,0.0,0.0\r
Aug-26,PKG-1009-PL04-TH-N30-PLN,FY26-Q3,0.00415,0.0,0.0,0.0\r
Aug-26,PKG-1009-PL04-TH-N30-PLN,FY26-Q4,0.004108,0.0,0.0,0.0\r
Aug-26,PKG-1009-PL04-TH-N30-PLN,FY27-Q1,0.002034,0.0,0.0,0.0\r
Aug-26,PKG-1009-PL04-TH-N30-PLN,FY27-Q2,0.004047,0.0,0.0,0.0\r
Aug-26,PKG-1009-PL04-TH-N30-PLN,FY27-Q3,0.004008,0.0,0.0,0.0\r
Aug-26,PKG-1009-PL04-TH-N30-PLN,FY27-Q4,0.003969,0.0,0.0,0.0\r
Oct-26,PKG-1009-PL04-TH-N30-PLN,FY25-Q2,-0.004,0.0,0.0,0.0\r
Oct-26,PKG-1009-PL04-TH-N30-PLN,FY25-Q3,-0.00404,0.0,0.0,0.0\r
Oct-26,PKG-1009-PL04-TH-N30-PLN,FY25-Q4,-0.004082,0.0,0.0,0.0\r
Oct-26,PKG-1009-PL04-TH-N30-PLN,FY26-Q1,0.002062,0.0,0.0,0.0\r
Oct-26,PKG-1009-PL04-TH-N30-PLN,FY26-Q2,0.004103,0.0,0.0,0.0\r
Oct-26,PKG-1009-PL04-TH-N30-PLN,FY26-Q3,0.004061,0.0,0.0,0.0\r
Oct-26,PKG-1009-PL04-TH-N30-PLN,FY26-Q4,0.003981,0.0,0.0,0.0\r
Oct-26,PKG-1009-PL04-TH-N30-PLN,FY27-Q1,0.001971,0.0,0.0,0.0\r
Oct-26,PKG-1009-PL04-TH-N30-PLN,FY27-Q2,0.003922,0.0,0.0,0.0\r
Oct-26,PKG-1009-PL04-TH-N30-PLN,FY27-Q3,0.003884,0.0,0.0,0.0\r
Oct-26,PKG-1009-PL04-TH-N30-PLN,FY27-Q4,0.003846,0.0,0.0,0.0\r
Nov-25,PKG-1009-TR05-TH-N90-TRY,FY25-Q2,-0.004,0.0,0.0,0.0\r
Nov-25,PKG-1009-TR05-TH-N90-TRY,FY25-Q3,-0.00404,0.0,0.0,0.0\r
Nov-25,PKG-1009-TR05-TH-N90-TRY,FY25-Q4,-0.00396,0.0,0.0,0.0\r
Nov-25,PKG-1009-TR05-TH-N90-TRY,FY26-Q1,0.002001,0.0,0.0,0.0\r
Nov-25,PKG-1009-TR05-TH-N90-TRY,FY26-Q2,0.003981,0.0,0.0,0.0\r
Nov-25,PKG-1009-TR05-TH-N90-TRY,FY26-Q3,0.00394,0.0,0.0,0.0\r
Nov-25,PKG-1009-TR05-TH-N90-TRY,FY26-Q4,0.003901,0.0,0.0,0.0\r
Nov-25,PKG-1009-TR05-TH-N90-TRY,FY27-Q1,0.001931,0.0,0.0,0.0\r
Nov-25,PKG-1009-TR05-TH-N90-TRY,FY27-Q2,0.003843,0.0,0.0,0.0\r
Nov-25,PKG-1009-TR05-TH-N90-TRY,FY27-Q3,0.003805,0.0,0.0,0.0\r
Nov-25,PKG-1009-TR05-TH-N90-TRY,FY27-Q4,0.003768,0.0,0.0,0.0\r
Feb-26,PKG-1009-TR05-TH-N90-TRY,FY25-Q2,-0.004,0.0,0.0,0.0\r
Feb-26,PKG-1009-TR05-TH-N90-TRY,FY25-Q3,-0.00404,0.0,0.0,0.0\r
Feb-26,PKG-1009-TR05-TH-N90-TRY,FY25-Q4,-0.004082,0.0,0.0,0.0\r
Feb-26,PKG-1009-TR05-TH-N90-TRY,FY26-Q1,0.002122,0.0,0.0,0.0\r
Feb-26,PKG-1009-TR05-TH-N90-TRY,FY26-Q2,0.004223,0.0,0.0,0.0\r
Feb-26,PKG-1009-TR05-TH-N90-TRY,FY26-Q3,0.00418,0.0,0.0,0.0\r
Feb-26,PKG-1009-TR05-TH-N90-TRY,FY26-Q4,0.004138,0.0,0.0,0.0\r
Feb-26,PKG-1009-TR05-TH-N90-TRY,FY27-Q1,0.002049,0.0,0.0,0.0\r
Feb-26,PKG-1009-TR05-TH-N90-TRY,FY27-Q2,0.004077,0.0,0.0,0.0\r
Feb-26,PKG-1009-TR05-TH-N90-TRY,FY27-Q3,0.004037,0.0,0.0,0.0\r
Feb-26,PKG-1009-TR05-TH-N90-TRY,FY27-Q4,0.003998,0.0,0.0,0.0\r
Aug-26,PKG-1009-TR05-TH-N90-TRY,FY25-Q2,-0.004,0.0,0.0,0.0\r
Aug-26,PKG-1009-TR05-TH-N90-TRY,FY25-Q3,-0.00404,0.0,0.0,0.0\r
Aug-26,PKG-1009-TR05-TH-N90-TRY,FY25-Q4,-0.004082,0.0,0.0,0.0\r
Aug-26,PKG-1009-TR05-TH-N90-TRY,FY26-Q1,0.002062,0.0,0.0,0.0\r
Aug-26,PKG-1009-TR05-TH-N90-TRY,FY26-Q2,0.004103,0.0,0.0,0.0\r
Aug-26,PKG-1009-TR05-TH-N90-TRY,FY26-Q3,0.00415,0.0,0.0,0.0\r
Aug-26,PKG-1009-TR05-TH-N90-TRY,FY26-Q4,0.004108,0.0,0.0,0.0\r
Aug-26,PKG-1009-TR05-TH-N90-TRY,FY27-Q1,0.002034,0.0,0.0,0.0\r
Aug-26,PKG-1009-TR05-TH-N90-TRY,FY27-Q2,0.004047,0.0,0.0,0.0\r
Aug-26,PKG-1009-TR05-TH-N90-TRY,FY27-Q3,0.004008,0.0,0.0,0.0\r
Aug-26,PKG-1009-TR05-TH-N90-TRY,FY27-Q4,0.003969,0.0,0.0,0.0\r
Oct-26,PKG-1009-TR05-TH-N90-TRY,FY25-Q2,-0.004,0.0,0.0,0.0\r
Oct-26,PKG-1009-TR05-TH-N90-TRY,FY25-Q3,-0.00404,0.0,0.0,0.0\r
Oct-26,PKG-1009-TR05-TH-N90-TRY,FY25-Q4,-0.004082,0.0,0.0,0.0\r
Oct-26,PKG-1009-TR05-TH-N90-TRY,FY26-Q1,0.002062,0.0,0.0,0.0\r
Oct-26,PKG-1009-TR05-TH-N90-TRY,FY26-Q2,0.004103,0.0,0.0,0.0\r
Oct-26,PKG-1009-TR05-TH-N90-TRY,FY26-Q3,0.004061,0.0,0.0,0.0\r
Oct-26,PKG-1009-TR05-TH-N90-TRY,FY26-Q4,0.003981,0.0,0.0,0.0\r
Oct-26,PKG-1009-TR05-TH-N90-TRY,FY27-Q1,0.001971,0.0,0.0,0.0\r
Oct-26,PKG-1009-TR05-TH-N90-TRY,FY27-Q2,0.003922,0.0,0.0,0.0\r
Oct-26,PKG-1009-TR05-TH-N90-TRY,FY27-Q3,0.003884,0.0,0.0,0.0\r
Oct-26,PKG-1009-TR05-TH-N90-TRY,FY27-Q4,0.003846,0.0,0.0,0.0\r
Nov-25,ING-2001-TR05-KG-N90-TRY,FY25-Q2,0.044757,-0.044699,0.00984,0.079616\r
Nov-25,ING-2001-TR05-KG-N90-TRY,FY25-Q3,-0.008884,-0.054177,0.008552,0.036741\r
Nov-25,ING-2001-TR05-KG-N90-TRY,FY25-Q4,0.006975,-0.033464,0.008443,0.031996\r
Nov-25,ING-2001-TR05-KG-N90-TRY,FY26-Q1,0.005637,-0.03007,0.006686,0.029021\r
Nov-25,ING-2001-TR05-KG-N90-TRY,FY26-Q2,0.059173,0.02224,0.009497,0.027436\r
Nov-25,ING-2001-TR05-KG-N90-TRY,FY26-Q3,0.073396,0.025832,0.009739,0.037825\r
Nov-25,ING-2001-TR05-KG-N90-TRY,FY26-Q4,0.070056,0.023483,0.006085,0.040488\r
Nov-25,ING-2001-TR05-KG-N90-TRY,FY27-Q1,0.036296,0.007942,0.008751,0.019602\r
Nov-25,ING-2001-TR05-KG-N90-TRY,FY27-Q2,0.059712,0.01564,0.009484,0.034587\r
Nov-25,ING-2001-TR05-KG-N90-TRY,FY27-Q3,0.026032,0.003712,0.007239,0.015081\r
Nov-25,ING-2001-TR05-KG-N90-TRY,FY27-Q4,0.041702,0.003464,0.007644,0.030594\r
Feb-26,ING-2001-TR05-KG-N90-TRY,FY25-Q2,0.042832,-0.044699,0.007915,0.079616\r
Feb-26,ING-2001-TR05-KG-N90-TRY,FY25-Q3,-0.008685,-0.054177,0.00875,0.036741\r
Feb-26,ING-2001-TR05-KG-N90-TRY,FY25-Q4,0.010382,-0.033557,0.007748,0.036191\r
Feb-26,ING-2001-TR05-KG-N90-TRY,FY26-Q1,-0.007476,-0.027395,0.005891,0.014028\r
Feb-26,ING-2001-TR05-KG-N90-TRY,FY26-Q2,0.042632,0.003434,0.008653,0.030545\r
Feb-26,ING-2001-TR05-KG-N90-TRY,FY26-Q3,0.062949,0.021726,0.00956,0.031663\r
Feb-26,ING-2001-TR05-KG-N90-TRY,FY26-Q4,0.064289,0.016455,0.007048,0.040787\r
Feb-26,ING-2001-TR05-KG-N90-TRY,FY27-Q1,0.030635,-0.004681,0.006896,0.02842\r
Feb-26,ING-2001-TR05-KG-N90-TRY,FY27-Q2,0.02477,9e-05,0.007345,0.017335\r
Feb-26,ING-2001-TR05-KG-N90-TRY,FY27-Q3,0.042446,-0.003694,0.008564,0.037576\r
Feb-26,ING-2001-TR05-KG-N90-TRY,FY27-Q4,0.041027,0.000474,0.009816,0.030737\r
Aug-26,ING-2001-TR05-KG-N90-TRY,FY25-Q2,0.043215,-0.044699,0.008298,0.079616\r
Aug-26,ING-2001-TR05-KG-N90-TRY,FY25-Q3,-0.007018,-0.054177,0.010418,0.036741\r
Aug-26,ING-2001-TR05-KG-N90-TRY,FY25-Q4,0.009427,-0.033557,0.006793,0.036191\r
Aug-26,ING-2001-TR05-KG-N90-TRY,FY26-Q1,-0.00219,-0.02839,0.005935,0.020264\r
Aug-26,ING-2001-TR05-KG-N90-TRY,FY26-Q2,0.061443,0.017345,0.009011,0.035087\r
Aug-26,ING-2001-TR05-KG-N90-TRY,FY26-Q3,0.060483,0.027548,0.008932,0.024004\r
Aug-26,ING-2001-TR05-KG-N90-TRY,FY26-Q4,0.071332,0.02027,0.007134,0.043928\r
Aug-26,ING-2001-TR05-KG-N90-TRY,FY27-Q1,0.043469,-0.002606,0.009165,0.03691\r
Aug-26,ING-2001-TR05-KG-N90-TRY,FY27-Q2,0.03988,-0.001852,0.008918,0.032814\r
Aug-26,ING-2001-TR05-KG-N90-TRY,FY27-Q3,0.018101,-0.00643,0.007931,0.0166\r
Aug-26,ING-2001-TR05-KG-N90-TRY,FY27-Q4,0.028387,-0.003985,0.007307,0.025064\r
Oct-26,ING-2001-TR05-KG-N90-TRY,FY25-Q2,0.044087,-0.044699,0.00917,0.079616\r
Oct-26,ING-2001-TR05-KG-N90-TRY,FY25-Q3,-0.010869,-0.054177,0.006567,0.036741\r
Oct-26,ING-2001-TR05-KG-N90-TRY,FY25-Q4,0.009889,-0.033557,0.007255,0.036191\r
Oct-26,ING-2001-TR05-KG-N90-TRY,FY26-Q1,-0.002992,-0.02839,0.005133,0.020264\r
Oct-26,ING-2001-TR05-KG-N90-TRY,FY26-Q2,0.062035,0.017345,0.009603,0.035087\r
Oct-26,ING-2001-TR05-KG-N90-TRY,FY26-Q3,0.066004,0.029874,0.006365,0.029765\r
Oct-26,ING-2001-TR05-KG-N90-TRY,FY26-Q4,0.06262,0.024282,0.005804,0.032534\r
Oct-26,ING-2001-TR05-KG-N90-TRY,FY27-Q1,0.049371,0.001934,0.006354,0.041083\r
Oct-26,ING-2001-TR05-KG-N90-TRY,FY27-Q2,0.031749,0.003079,0.00692,0.02175\r
Oct-26,ING-2001-TR05-KG-N90-TRY,FY27-Q3,0.052143,0.004447,0.010137,0.03756\r
Oct-26,ING-2001-TR05-KG-N90-TRY,FY27-Q4,0.014534,-0.001259,0.00675,0.009044\r
Nov-25,ING-2001-NL02-KG-N60-EUR,FY25-Q2,-0.074036,-0.044699,0.000771,-0.030108\r
Nov-25,ING-2001-NL02-KG-N60-EUR,FY25-Q3,-0.076935,-0.054177,0.000837,-0.023595\r
Nov-25,ING-2001-NL02-KG-N60-EUR,FY25-Q4,-0.027313,-0.033464,0.000692,0.005459\r
Nov-25,ING-2001-NL02-KG-N60-EUR,FY26-Q1,-0.042566,-0.03007,0.000819,-0.013315\r
Nov-25,ING-2001-NL02-KG-N60-EUR,FY26-Q2,0.031768,0.02224,0.000605,0.008923\r
Nov-25,ING-2001-NL02-KG-N60-EUR,FY26-Q3,0.02806,0.025832,0.000473,0.001755\r
Nov-25,ING-2001-NL02-KG-N60-EUR,FY26-Q4,0.032036,0.023483,0.000637,0.007915\r
Nov-25,ING-2001-NL02-KG-N60-EUR,FY27-Q1,0.011977,0.007942,0.000669,0.003366\r
Nov-25,ING-2001-NL02-KG-N60-EUR,FY27-Q2,0.015775,0.01564,0.000592,-0.000458\r
Nov-25,ING-2001-NL02-KG-N60-EUR,FY27-Q3,0.001058,0.003712,0.00083,-0.003485\r
Nov-25,ING-2001-NL02-KG-N60-EUR,FY27-Q4,0.002539,0.003464,0.000611,-0.001536\r
Feb-26,ING-2001-NL02-KG-N60-EUR,FY25-Q2,-0.073996,-0.044699,0.00081,-0.030108\r
Feb-26,ING-2001-NL02-KG-N60-EUR,FY25-Q3,-0.077263,-0.054177,0.000509,-0.023595\r
Feb-26,ING-2001-NL02-KG-N60-EUR,FY25-Q4,-0.031358,-0.033557,0.000571,0.001628\r
Feb-26,ING-2001-NL02-KG-N60-EUR,FY26-Q1,-0.032796,-0.027395,0.000608,-0.006008\r
Feb-26,ING-2001-NL02-KG-N60-EUR,FY26-Q2,-0.001042,0.003434,0.000592,-0.005068\r
Feb-26,ING-2001-NL02-KG-N60-EUR,FY26-Q3,0.031125,0.021726,0.000476,0.008923\r
Feb-26,ING-2001-NL02-KG-N60-EUR,FY26-Q4,0.022216,0.016455,0.000474,0.005287\r
Feb-26,ING-2001-NL02-KG-N60-EUR,FY27-Q1,-0.008468,-0.004681,0.000821,-0.004608\r
Feb-26,ING-2001-NL02-KG-N60-EUR,FY27-Q2,0.002182,9e-05,0.000707,0.001385\r
Feb-26,ING-2001-NL02-KG-N60-EUR,FY27-Q3,0.003396,-0.003694,0.00059,0.0065\r
Feb-26,ING-2001-NL02-KG-N60-EUR,FY27-Q4,0.002081,0.000474,0.000629,0.000977\r
Aug-26,ING-2001-NL02-KG-N60-EUR,FY25-Q2,-0.074307,-0.044699,0.0005,-0.030108\r
Aug-26,ING-2001-NL02-KG-N60-EUR,FY25-Q3,-0.077065,-0.054177,0.000707,-0.023595\r
Aug-26,ING-2001-NL02-KG-N60-EUR,FY25-Q4,-0.031268,-0.033557,0.000661,0.001628\r
Aug-26,ING-2001-NL02-KG-N60-EUR,FY26-Q1,-0.035805,-0.02839,0.000705,-0.008121\r
Aug-26,ING-2001-NL02-KG-N60-EUR,FY26-Q2,0.022919,0.017345,0.000644,0.00493\r
Aug-26,ING-2001-NL02-KG-N60-EUR,FY26-Q3,0.027566,0.027548,0.0006,-0.000582\r
Aug-26,ING-2001-NL02-KG-N60-EUR,FY26-Q4,0.033771,0.02027,0.000818,0.012684\r
Aug-26,ING-2001-NL02-KG-N60-EUR,FY27-Q1,-0.002084,-0.002606,0.000665,-0.000143\r
Aug-26,ING-2001-NL02-KG-N60-EUR,FY27-Q2,0.006439,-0.001852,0.000448,0.007843\r
Aug-26,ING-2001-NL02-KG-N60-EUR,FY27-Q3,-0.006753,-0.00643,0.000739,-0.001061\r
Aug-26,ING-2001-NL02-KG-N60-EUR,FY27-Q4,-0.002125,-0.003985,0.000747,0.001113\r
Oct-26,ING-2001-NL02-KG-N60-EUR,FY25-Q2,-0.074109,-0.044699,0.000697,-0.030108\r
Oct-26,ING-2001-NL02-KG-N60-EUR,FY25-Q3,-0.077126,-0.054177,0.000647,-0.023595\r
Oct-26,ING-2001-NL02-KG-N60-EUR,FY25-Q4,-0.031189,-0.033557,0.00074,0.001628\r
Oct-26,ING-2001-NL02-KG-N60-EUR,FY26-Q1,-0.035911,-0.02839,0.0006,-0.008121\r
Oct-26,ING-2001-NL02-KG-N60-EUR,FY26-Q2,0.023054,0.017345,0.00078,0.00493\r
Oct-26,ING-2001-NL02-KG-N60-EUR,FY26-Q3,0.032883,0.029874,0.000562,0.002448\r
Oct-26,ING-2001-NL02-KG-N60-EUR,FY26-Q4,0.030183,0.024282,0.000717,0.005184\r
Oct-26,ING-2001-NL02-KG-N60-EUR,FY27-Q1,0.004846,0.001934,0.000627,0.002285\r
Oct-26,ING-2001-NL02-KG-N60-EUR,FY27-Q2,0.001368,0.003079,0.000579,-0.00229\r
Oct-26,ING-2001-NL02-KG-N60-EUR,FY27-Q3,0.017045,0.004447,0.000815,0.011783\r
Oct-26,ING-2001-NL02-KG-N60-EUR,FY27-Q4,-0.008249,-0.001259,0.000545,-0.007535\r
Nov-25,ING-2001-NL02-KG-N90-EUR,FY25-Q2,-0.074036,-0.044699,0.000771,-0.030108\r
Nov-25,ING-2001-NL02-KG-N90-EUR,FY25-Q3,-0.076935,-0.054177,0.000837,-0.023595\r
Nov-25,ING-2001-NL02-KG-N90-EUR,FY25-Q4,-0.027313,-0.033464,0.000692,0.005459\r
Nov-25,ING-2001-NL02-KG-N90-EUR,FY26-Q1,-0.042566,-0.03007,0.000819,-0.013315\r
Nov-25,ING-2001-NL02-KG-N90-EUR,FY26-Q2,0.031768,0.02224,0.000605,0.008923\r
Nov-25,ING-2001-NL02-KG-N90-EUR,FY26-Q3,0.02806,0.025832,0.000473,0.001755\r
Nov-25,ING-2001-NL02-KG-N90-EUR,FY26-Q4,0.032036,0.023483,0.000637,0.007915\r
Nov-25,ING-2001-NL02-KG-N90-EUR,FY27-Q1,0.011977,0.007942,0.000669,0.003366\r
Nov-25,ING-2001-NL02-KG-N90-EUR,FY27-Q2,0.015775,0.01564,0.000592,-0.000458\r
Nov-25,ING-2001-NL02-KG-N90-EUR,FY27-Q3,0.001058,0.003712,0.00083,-0.003485\r
Nov-25,ING-2001-NL02-KG-N90-EUR,FY27-Q4,0.002539,0.003464,0.000611,-0.001536\r
Feb-26,ING-2001-NL02-KG-N90-EUR,FY25-Q2,-0.073996,-0.044699,0.00081,-0.030108\r
Feb-26,ING-2001-NL02-KG-N90-EUR,FY25-Q3,-0.077263,-0.054177,0.000509,-0.023595\r
Feb-26,ING-2001-NL02-KG-N90-EUR,FY25-Q4,-0.031358,-0.033557,0.000571,0.001628\r
Feb-26,ING-2001-NL02-KG-N90-EUR,FY26-Q1,-0.032796,-0.027395,0.000608,-0.006008\r
Feb-26,ING-2001-NL02-KG-N90-EUR,FY26-Q2,-0.001042,0.003434,0.000592,-0.005068\r
Feb-26,ING-2001-NL02-KG-N90-EUR,FY26-Q3,0.031125,0.021726,0.000476,0.008923\r
Feb-26,ING-2001-NL02-KG-N90-EUR,FY26-Q4,0.022216,0.016455,0.000474,0.005287\r
Feb-26,ING-2001-NL02-KG-N90-EUR,FY27-Q1,-0.008468,-0.004681,0.000821,-0.004608\r
Feb-26,ING-2001-NL02-KG-N90-EUR,FY27-Q2,0.002182,9e-05,0.000707,0.001385\r
Feb-26,ING-2001-NL02-KG-N90-EUR,FY27-Q3,0.003396,-0.003694,0.00059,0.0065\r
Feb-26,ING-2001-NL02-KG-N90-EUR,FY27-Q4,0.002081,0.000474,0.000629,0.000977\r
Aug-26,ING-2001-NL02-KG-N90-EUR,FY25-Q2,-0.074307,-0.044699,0.0005,-0.030108\r
Aug-26,ING-2001-NL02-KG-N90-EUR,FY25-Q3,-0.077065,-0.054177,0.000707,-0.023595\r
Aug-26,ING-2001-NL02-KG-N90-EUR,FY25-Q4,-0.031268,-0.033557,0.000661,0.001628\r
Aug-26,ING-2001-NL02-KG-N90-EUR,FY26-Q1,-0.035805,-0.02839,0.000705,-0.008121\r
Aug-26,ING-2001-NL02-KG-N90-EUR,FY26-Q2,0.022919,0.017345,0.000644,0.00493\r
Aug-26,ING-2001-NL02-KG-N90-EUR,FY26-Q3,0.027566,0.027548,0.0006,-0.000582\r
Aug-26,ING-2001-NL02-KG-N90-EUR,FY26-Q4,0.033771,0.02027,0.000818,0.012684\r
Aug-26,ING-2001-NL02-KG-N90-EUR,FY27-Q1,-0.002084,-0.002606,0.000665,-0.000143\r
Aug-26,ING-2001-NL02-KG-N90-EUR,FY27-Q2,0.006439,-0.001852,0.000448,0.007843\r
Aug-26,ING-2001-NL02-KG-N90-EUR,FY27-Q3,-0.006753,-0.00643,0.000739,-0.001061\r
Aug-26,ING-2001-NL02-KG-N90-EUR,FY27-Q4,-0.002125,-0.003985,0.000747,0.001113\r
Oct-26,ING-2001-NL02-KG-N90-EUR,FY25-Q2,-0.074109,-0.044699,0.000697,-0.030108\r
Oct-26,ING-2001-NL02-KG-N90-EUR,FY25-Q3,-0.077126,-0.054177,0.000647,-0.023595\r
Oct-26,ING-2001-NL02-KG-N90-EUR,FY25-Q4,-0.031189,-0.033557,0.00074,0.001628\r
Oct-26,ING-2001-NL02-KG-N90-EUR,FY26-Q1,-0.035911,-0.02839,0.0006,-0.008121\r
Oct-26,ING-2001-NL02-KG-N90-EUR,FY26-Q2,0.023054,0.017345,0.00078,0.00493\r
Oct-26,ING-2001-NL02-KG-N90-EUR,FY26-Q3,0.032883,0.029874,0.000562,0.002448\r
Oct-26,ING-2001-NL02-KG-N90-EUR,FY26-Q4,0.030183,0.024282,0.000717,0.005184\r
Oct-26,ING-2001-NL02-KG-N90-EUR,FY27-Q1,0.004846,0.001934,0.000627,0.002285\r
Oct-26,ING-2001-NL02-KG-N90-EUR,FY27-Q2,0.001368,0.003079,0.000579,-0.00229\r
Oct-26,ING-2001-NL02-KG-N90-EUR,FY27-Q3,0.017045,0.004447,0.000815,0.011783\r
Oct-26,ING-2001-NL02-KG-N90-EUR,FY27-Q4,-0.008249,-0.001259,0.000545,-0.007535\r
Nov-25,ING-2001-DE01-KG-N60-EUR,FY25-Q2,-0.074299,-0.044699,0.000507,-0.030108\r
Nov-25,ING-2001-DE01-KG-N60-EUR,FY25-Q3,-0.076926,-0.054177,0.000847,-0.023595\r
Nov-25,ING-2001-DE01-KG-N60-EUR,FY25-Q4,-0.027311,-0.033464,0.000694,0.005459\r
Nov-25,ING-2001-DE01-KG-N60-EUR,FY26-Q1,-0.042545,-0.03007,0.00084,-0.013315\r
Nov-25,ING-2001-DE01-KG-N60-EUR,FY26-Q2,0.031809,0.02224,0.000646,0.008923\r
Nov-25,ING-2001-DE01-KG-N60-EUR,FY26-Q3,0.028274,0.025832,0.000688,0.001755\r
Nov-25,ING-2001-DE01-KG-N60-EUR,FY26-Q4,0.031996,0.023483,0.000598,0.007915\r
Nov-25,ING-2001-DE01-KG-N60-EUR,FY27-Q1,0.011886,0.007942,0.000578,0.003366\r
Nov-25,ING-2001-DE01-KG-N60-EUR,FY27-Q2,0.015862,0.01564,0.00068,-0.000458\r
Nov-25,ING-2001-DE01-KG-N60-EUR,FY27-Q3,0.000789,0.003712,0.000562,-0.003485\r
Nov-25,ING-2001-DE01-KG-N60-EUR,FY27-Q4,0.002569,0.003464,0.00064,-0.001536\r
Feb-26,ING-2001-DE01-KG-N60-EUR,FY25-Q2,-0.074006,-0.044699,0.000801,-0.030108\r
Feb-26,ING-2001-DE01-KG-N60-EUR,FY25-Q3,-0.077238,-0.054177,0.000534,-0.023595\r
Feb-26,ING-2001-DE01-KG-N60-EUR,FY25-Q4,-0.031294,-0.033557,0.000635,0.001628\r
Feb-26,ING-2001-DE01-KG-N60-EUR,FY26-Q1,-0.032828,-0.027395,0.000575,-0.006008\r
Feb-26,ING-2001-DE01-KG-N60-EUR,FY26-Q2,-0.001211,0.003434,0.000422,-0.005068\r
Feb-26,ING-2001-DE01-KG-N60-EUR,FY26-Q3,0.031421,0.021726,0.000772,0.008923\r
Feb-26,ING-2001-DE01-KG-N60-EUR,FY26-Q4,0.022373,0.016455,0.000631,0.005287\r
Feb-26,ING-2001-DE01-KG-N60-EUR,FY27-Q1,-0.008538,-0.004681,0.000752,-0.004608\r
Feb-26,ING-2001-DE01-KG-N60-EUR,FY27-Q2,0.002144,9e-05,0.000669,0.001385\r
Feb-26,ING-2001-DE01-KG-N60-EUR,FY27-Q3,0.003571,-0.003694,0.000764,0.0065\r
Feb-26,ING-2001-DE01-KG-N60-EUR,FY27-Q4,0.002121,0.000474,0.00067,0.000977\r
Aug-26,ING-2001-DE01-KG-N60-EUR,FY25-Q2,-0.074239,-0.044699,0.000567,-0.030108\r
Aug-26,ING-2001-DE01-KG-N60-EUR,FY25-Q3,-0.077022,-0.054177,0.00075,-0.023595\r
Aug-26,ING-2001-DE01-KG-N60-EUR,FY25-Q4,-0.031313,-0.033557,0.000616,0.001628\r
Aug-26,ING-2001-DE01-KG-N60-EUR,FY26-Q1,-0.035851,-0.02839,0.000659,-0.008121\r
Aug-26,ING-2001-DE01-KG-N60-EUR,FY26-Q2,0.02302,0.017345,0.000745,0.00493\r
Aug-26,ING-2001-DE01-KG-N60-EUR,FY26-Q3,0.027687,0.027548,0.000721,-0.000582\r
Aug-26,ING-2001-DE01-KG-N60-EUR,FY26-Q4,0.033558,0.02027,0.000604,0.012684\r
Aug-26,ING-2001-DE01-KG-N60-EUR,FY27-Q1,-0.002165,-0.002606,0.000584,-0.000143\r
Aug-26,ING-2001-DE01-KG-N60-EUR,FY27-Q2,0.006549,-0.001852,0.000558,0.007843\r
Aug-26,ING-2001-DE01-KG-N60-EUR,FY27-Q3,-0.006777,-0.00643,0.000715,-0.001061\r
Aug-26,ING-2001-DE01-KG-N60-EUR,FY27-Q4,-0.002319,-0.003985,0.000552,0.001113\r
Oct-26,ING-2001-DE01-KG-N60-EUR,FY25-Q2,-0.074221,-0.044699,0.000586,-0.030108\r
Oct-26,ING-2001-DE01-KG-N60-EUR,FY25-Q3,-0.077036,-0.054177,0.000737,-0.023595\r
Oct-26,ING-2001-DE01-KG-N60-EUR,FY25-Q4,-0.031383,-0.033557,0.000545,0.001628\r
Oct-26,ING-2001-DE01-KG-N60-EUR,FY26-Q1,-0.03588,-0.02839,0.00063,-0.008121\r
Oct-26,ING-2001-DE01-KG-N60-EUR,FY26-Q2,0.023004,0.017345,0.00073,0.00493\r
Oct-26,ING-2001-DE01-KG-N60-EUR,FY26-Q3,0.033008,0.029874,0.000687,0.002448\r
Oct-26,ING-2001-DE01-KG-N60-EUR,FY26-Q4,0.030145,0.024282,0.00068,0.005184\r
Oct-26,ING-2001-DE01-KG-N60-EUR,FY27-Q1,0.004907,0.001934,0.000688,0.002285\r
Oct-26,ING-2001-DE01-KG-N60-EUR,FY27-Q2,0.001373,0.003079,0.000584,-0.00229\r
Oct-26,ING-2001-DE01-KG-N60-EUR,FY27-Q3,0.0168,0.004447,0.000571,0.011783\r
Oct-26,ING-2001-DE01-KG-N60-EUR,FY27-Q4,-0.008217,-0.001259,0.000577,-0.007535\r
Nov-25,ING-2001-DE01-KG-N90-EUR,FY25-Q2,-0.074299,-0.044699,0.000507,-0.030108\r
Nov-25,ING-2001-DE01-KG-N90-EUR,FY25-Q3,-0.076926,-0.054177,0.000847,-0.023595\r
Nov-25,ING-2001-DE01-KG-N90-EUR,FY25-Q4,-0.027311,-0.033464,0.000694,0.005459\r
Nov-25,ING-2001-DE01-KG-N90-EUR,FY26-Q1,-0.042545,-0.03007,0.00084,-0.013315\r
Nov-25,ING-2001-DE01-KG-N90-EUR,FY26-Q2,0.031809,0.02224,0.000646,0.008923\r
Nov-25,ING-2001-DE01-KG-N90-EUR,FY26-Q3,0.028274,0.025832,0.000688,0.001755\r
Nov-25,ING-2001-DE01-KG-N90-EUR,FY26-Q4,0.031996,0.023483,0.000598,0.007915\r
Nov-25,ING-2001-DE01-KG-N90-EUR,FY27-Q1,0.011886,0.007942,0.000578,0.003366\r
Nov-25,ING-2001-DE01-KG-N90-EUR,FY27-Q2,0.015862,0.01564,0.00068,-0.000458\r
Nov-25,ING-2001-DE01-KG-N90-EUR,FY27-Q3,0.000789,0.003712,0.000562,-0.003485\r
Nov-25,ING-2001-DE01-KG-N90-EUR,FY27-Q4,0.002569,0.003464,0.00064,-0.001536\r
Feb-26,ING-2001-DE01-KG-N90-EUR,FY25-Q2,-0.074006,-0.044699,0.000801,-0.030108\r
Feb-26,ING-2001-DE01-KG-N90-EUR,FY25-Q3,-0.077238,-0.054177,0.000534,-0.023595\r
Feb-26,ING-2001-DE01-KG-N90-EUR,FY25-Q4,-0.031294,-0.033557,0.000635,0.001628\r
Feb-26,ING-2001-DE01-KG-N90-EUR,FY26-Q1,-0.032828,-0.027395,0.000575,-0.006008\r
Feb-26,ING-2001-DE01-KG-N90-EUR,FY26-Q2,-0.001211,0.003434,0.000422,-0.005068\r
Feb-26,ING-2001-DE01-KG-N90-EUR,FY26-Q3,0.031421,0.021726,0.000772,0.008923\r
Feb-26,ING-2001-DE01-KG-N90-EUR,FY26-Q4,0.022373,0.016455,0.000631,0.005287\r
Feb-26,ING-2001-DE01-KG-N90-EUR,FY27-Q1,-0.008538,-0.004681,0.000752,-0.004608\r
Feb-26,ING-2001-DE01-KG-N90-EUR,FY27-Q2,0.002144,9e-05,0.000669,0.001385\r
Feb-26,ING-2001-DE01-KG-N90-EUR,FY27-Q3,0.003571,-0.003694,0.000764,0.0065\r
Feb-26,ING-2001-DE01-KG-N90-EUR,FY27-Q4,0.002121,0.000474,0.00067,0.000977\r
Aug-26,ING-2001-DE01-KG-N90-EUR,FY25-Q2,-0.074239,-0.044699,0.000567,-0.030108\r
Aug-26,ING-2001-DE01-KG-N90-EUR,FY25-Q3,-0.077022,-0.054177,0.00075,-0.023595\r
Aug-26,ING-2001-DE01-KG-N90-EUR,FY25-Q4,-0.031313,-0.033557,0.000616,0.001628\r
Aug-26,ING-2001-DE01-KG-N90-EUR,FY26-Q1,-0.035851,-0.02839,0.000659,-0.008121\r
Aug-26,ING-2001-DE01-KG-N90-EUR,FY26-Q2,0.02302,0.017345,0.000745,0.00493\r
Aug-26,ING-2001-DE01-KG-N90-EUR,FY26-Q3,0.027687,0.027548,0.000721,-0.000582\r
Aug-26,ING-2001-DE01-KG-N90-EUR,FY26-Q4,0.033558,0.02027,0.000604,0.012684\r
Aug-26,ING-2001-DE01-KG-N90-EUR,FY27-Q1,-0.002165,-0.002606,0.000584,-0.000143\r
Aug-26,ING-2001-DE01-KG-N90-EUR,FY27-Q2,0.006549,-0.001852,0.000558,0.007843\r
Aug-26,ING-2001-DE01-KG-N90-EUR,FY27-Q3,-0.006777,-0.00643,0.000715,-0.001061\r
Aug-26,ING-2001-DE01-KG-N90-EUR,FY27-Q4,-0.002319,-0.003985,0.000552,0.001113\r
Oct-26,ING-2001-DE01-KG-N90-EUR,FY25-Q2,-0.074221,-0.044699,0.000586,-0.030108\r
Oct-26,ING-2001-DE01-KG-N90-EUR,FY25-Q3,-0.077036,-0.054177,0.000737,-0.023595\r
Oct-26,ING-2001-DE01-KG-N90-EUR,FY25-Q4,-0.031383,-0.033557,0.000545,0.001628\r
Oct-26,ING-2001-DE01-KG-N90-EUR,FY26-Q1,-0.03588,-0.02839,0.00063,-0.008121\r
Oct-26,ING-2001-DE01-KG-N90-EUR,FY26-Q2,0.023004,0.017345,0.00073,0.00493\r
Oct-26,ING-2001-DE01-KG-N90-EUR,FY26-Q3,0.033008,0.029874,0.000687,0.002448\r
Oct-26,ING-2001-DE01-KG-N90-EUR,FY26-Q4,0.030145,0.024282,0.00068,0.005184\r
Oct-26,ING-2001-DE01-KG-N90-EUR,FY27-Q1,0.004907,0.001934,0.000688,0.002285\r
Oct-26,ING-2001-DE01-KG-N90-EUR,FY27-Q2,0.001373,0.003079,0.000584,-0.00229\r
Oct-26,ING-2001-DE01-KG-N90-EUR,FY27-Q3,0.0168,0.004447,0.000571,0.011783\r
Oct-26,ING-2001-DE01-KG-N90-EUR,FY27-Q4,-0.008217,-0.001259,0.000577,-0.007535\r
Nov-25,ING-2001-GB03-KG-N90-GBP,FY25-Q2,-0.068646,-0.044699,0.000483,-0.02443\r
Nov-25,ING-2001-GB03-KG-N90-GBP,FY25-Q3,-0.065611,-0.054177,0.0005,-0.011934\r
Nov-25,ING-2001-GB03-KG-N90-GBP,FY25-Q4,-0.039008,-0.033464,0.00084,-0.006383\r
Nov-25,ING-2001-GB03-KG-N90-GBP,FY26-Q1,-0.03059,-0.03007,0.000678,-0.001198\r
Nov-25,ING-2001-GB03-KG-N90-GBP,FY26-Q2,0.035969,0.02224,0.00064,0.013088\r
Nov-25,ING-2001-GB03-KG-N90-GBP,FY26-Q3,0.040008,0.025832,0.000679,0.013496\r
Nov-25,ING-2001-GB03-KG-N90-GBP,FY26-Q4,0.025379,0.023483,0.000735,0.001161\r
Nov-25,ING-2001-GB03-KG-N90-GBP,FY27-Q1,0.017795,0.007942,0.00054,0.009313\r
Nov-25,ING-2001-GB03-KG-N90-GBP,FY27-Q2,0.00183,0.01564,0.000605,-0.014415\r
Nov-25,ING-2001-GB03-KG-N90-GBP,FY27-Q3,0.005653,0.003712,0.000448,0.001494\r
Nov-25,ING-2001-GB03-KG-N90-GBP,FY27-Q4,0.006241,0.003464,0.000572,0.002205\r
Feb-26,ING-2001-GB03-KG-N90-GBP,FY25-Q2,-0.06846,-0.044699,0.000669,-0.02443\r
Feb-26,ING-2001-GB03-KG-N90-GBP,FY25-Q3,-0.065664,-0.054177,0.000446,-0.011934\r
Feb-26,ING-2001-GB03-KG-N90-GBP,FY25-Q4,-0.036283,-0.033557,0.000451,-0.003178\r
Feb-26,ING-2001-GB03-KG-N90-GBP,FY26-Q1,-0.024125,-0.027395,0.000429,0.002842\r
Feb-26,ING-2001-GB03-KG-N90-GBP,FY26-Q2,0.003917,0.003434,0.000649,-0.000166\r
Feb-26,ING-2001-GB03-KG-N90-GBP,FY26-Q3,0.039182,0.021726,0.000441,0.017014\r
Feb-26,ING-2001-GB03-KG-N90-GBP,FY26-Q4,0.010106,0.016455,0.000716,-0.007065\r
Feb-26,ING-2001-GB03-KG-N90-GBP,FY27-Q1,-0.003794,-0.004681,0.000733,0.000154\r
Feb-26,ING-2001-GB03-KG-N90-GBP,FY27-Q2,-0.00261,9e-05,0.000611,-0.003311\r
Feb-26,ING-2001-GB03-KG-N90-GBP,FY27-Q3,0.007667,-0.003694,0.000498,0.010862\r
Feb-26,ING-2001-GB03-KG-N90-GBP,FY27-Q4,0.005214,0.000474,0.000663,0.004077\r
Aug-26,ING-2001-GB03-KG-N90-GBP,FY25-Q2,-0.068506,-0.044699,0.000623,-0.02443\r
Aug-26,ING-2001-GB03-KG-N90-GBP,FY25-Q3,-0.06545,-0.054177,0.000661,-0.011934\r
Aug-26,ING-2001-GB03-KG-N90-GBP,FY25-Q4,-0.036124,-0.033557,0.000611,-0.003178\r
Aug-26,ING-2001-GB03-KG-N90-GBP,FY26-Q1,-0.026226,-0.02839,0.000675,0.00149\r
Aug-26,ING-2001-GB03-KG-N90-GBP,FY26-Q2,0.019047,0.017345,0.000425,0.001277\r
Aug-26,ING-2001-GB03-KG-N90-GBP,FY26-Q3,0.038668,0.027548,0.000578,0.010541\r
Aug-26,ING-2001-GB03-KG-N90-GBP,FY26-Q4,0.030125,0.02027,0.000679,0.009176\r
Aug-26,ING-2001-GB03-KG-N90-GBP,FY27-Q1,-0.002031,-0.002606,0.000668,-9.2e-05\r
Aug-26,ING-2001-GB03-KG-N90-GBP,FY27-Q2,-0.001936,-0.001852,0.000675,-0.00076\r
Aug-26,ING-2001-GB03-KG-N90-GBP,FY27-Q3,-0.003396,-0.00643,0.000695,0.00234\r
Aug-26,ING-2001-GB03-KG-N90-GBP,FY27-Q4,0.001882,-0.003985,0.00047,0.005396\r
Oct-26,ING-2001-GB03-KG-N90-GBP,FY25-Q2,-0.06846,-0.044699,0.000669,-0.02443\r
Oct-26,ING-2001-GB03-KG-N90-GBP,FY25-Q3,-0.06567,-0.054177,0.000441,-0.011934\r
Oct-26,ING-2001-GB03-KG-N90-GBP,FY25-Q4,-0.036063,-0.033557,0.000672,-0.003178\r
Oct-26,ING-2001-GB03-KG-N90-GBP,FY26-Q1,-0.02638,-0.02839,0.00052,0.00149\r
Oct-26,ING-2001-GB03-KG-N90-GBP,FY26-Q2,0.019485,0.017345,0.000863,0.001277\r
Oct-26,ING-2001-GB03-KG-N90-GBP,FY26-Q3,0.043006,0.029874,0.000843,0.012289\r
Oct-26,ING-2001-GB03-KG-N90-GBP,FY26-Q4,0.031989,0.024282,0.000863,0.006844\r
Oct-26,ING-2001-GB03-KG-N90-GBP,FY27-Q1,-0.003503,0.001934,0.000609,-0.006046\r
Oct-26,ING-2001-GB03-KG-N90-GBP,FY27-Q2,0.010147,0.003079,0.000482,0.006586\r
Oct-26,ING-2001-GB03-KG-N90-GBP,FY27-Q3,0.006355,0.004447,0.000529,0.001379\r
Oct-26,ING-2001-GB03-KG-N90-GBP,FY27-Q4,-0.006963,-0.001259,0.000585,-0.006289\r
Nov-25,ING-2002-GB03-KG-N90-GBP,FY25-Q2,-0.011882,0.005085,0.000483,-0.01745\r
Nov-25,ING-2002-GB03-KG-N90-GBP,FY25-Q3,-0.014664,-0.00664,0.0005,-0.008524\r
Nov-25,ING-2002-GB03-KG-N90-GBP,FY25-Q4,-0.031578,-0.027858,0.00084,-0.004559\r
Nov-25,ING-2002-GB03-KG-N90-GBP,FY26-Q1,-0.012439,-0.012261,0.000678,-0.000856\r
Nov-25,ING-2002-GB03-KG-N90-GBP,FY26-Q2,0.026915,0.016926,0.00064,0.009349\r
Nov-25,ING-2002-GB03-KG-N90-GBP,FY26-Q3,0.027212,0.016893,0.000679,0.00964\r
Nov-25,ING-2002-GB03-KG-N90-GBP,FY26-Q4,0.016289,0.014725,0.000735,0.000829\r
Nov-25,ING-2002-GB03-KG-N90-GBP,FY27-Q1,0.023091,0.0159,0.00054,0.006652\r
Nov-25,ING-2002-GB03-KG-N90-GBP,FY27-Q2,0.005559,0.015251,0.000605,-0.010297\r
Nov-25,ING-2002-GB03-KG-N90-GBP,FY27-Q3,0.010189,0.008675,0.000448,0.001067\r
Nov-25,ING-2002-GB03-KG-N90-GBP,FY27-Q4,0.015638,0.01349,0.000572,0.001575\r
Feb-26,ING-2002-GB03-KG-N90-GBP,FY25-Q2,-0.011696,0.005085,0.000669,-0.01745\r
Feb-26,ING-2002-GB03-KG-N90-GBP,FY25-Q3,-0.014718,-0.00664,0.000446,-0.008524\r
Feb-26,ING-2002-GB03-KG-N90-GBP,FY25-Q4,-0.029677,-0.027858,0.000451,-0.00227\r
Feb-26,ING-2002-GB03-KG-N90-GBP,FY26-Q1,-0.009802,-0.012261,0.000429,0.00203\r
Feb-26,ING-2002-GB03-KG-N90-GBP,FY26-Q2,0.014277,0.013747,0.000649,-0.000119\r
Feb-26,ING-2002-GB03-KG-N90-GBP,FY26-Q3,0.028561,0.015967,0.000441,0.012153\r
Feb-26,ING-2002-GB03-KG-N90-GBP,FY26-Q4,0.003011,0.007342,0.000716,-0.005047\r
Feb-26,ING-2002-GB03-KG-N90-GBP,FY27-Q1,0.019687,0.018843,0.000733,0.00011\r
Feb-26,ING-2002-GB03-KG-N90-GBP,FY27-Q2,0.012069,0.013823,0.000611,-0.002365\r
Feb-26,ING-2002-GB03-KG-N90-GBP,FY27-Q3,0.015734,0.007477,0.000498,0.007759\r
Feb-26,ING-2002-GB03-KG-N90-GBP,FY27-Q4,0.013095,0.00952,0.000663,0.002912\r
Aug-26,ING-2002-GB03-KG-N90-GBP,FY25-Q2,-0.011743,0.005085,0.000623,-0.01745\r
Aug-26,ING-2002-GB03-KG-N90-GBP,FY25-Q3,-0.014503,-0.00664,0.000661,-0.008524\r
Aug-26,ING-2002-GB03-KG-N90-GBP,FY25-Q4,-0.029518,-0.027858,0.000611,-0.00227\r
Aug-26,ING-2002-GB03-KG-N90-GBP,FY26-Q1,-0.010522,-0.012261,0.000675,0.001064\r
Aug-26,ING-2002-GB03-KG-N90-GBP,FY26-Q2,0.015084,0.013747,0.000425,0.000912\r
Aug-26,ING-2002-GB03-KG-N90-GBP,FY26-Q3,0.021869,0.013761,0.000578,0.00753\r
Aug-26,ING-2002-GB03-KG-N90-GBP,FY26-Q4,0.015046,0.007812,0.000679,0.006554\r
Aug-26,ING-2002-GB03-KG-N90-GBP,FY27-Q1,0.008042,0.00744,0.000668,-6.6e-05\r
Aug-26,ING-2002-GB03-KG-N90-GBP,FY27-Q2,0.004865,0.004733,0.000675,-0.000543\r
Aug-26,ING-2002-GB03-KG-N90-GBP,FY27-Q3,-2.4e-05,-0.00239,0.000695,0.001671\r
Aug-26,ING-2002-GB03-KG-N90-GBP,FY27-Q4,0.010743,0.006418,0.00047,0.003854\r
Oct-26,ING-2002-GB03-KG-N90-GBP,FY25-Q2,-0.011696,0.005085,0.000669,-0.01745\r
Oct-26,ING-2002-GB03-KG-N90-GBP,FY25-Q3,-0.014723,-0.00664,0.000441,-0.008524\r
Oct-26,ING-2002-GB03-KG-N90-GBP,FY25-Q4,-0.029456,-0.027858,0.000672,-0.00227\r
Oct-26,ING-2002-GB03-KG-N90-GBP,FY26-Q1,-0.010676,-0.012261,0.00052,0.001064\r
Oct-26,ING-2002-GB03-KG-N90-GBP,FY26-Q2,0.015522,0.013747,0.000863,0.000912\r
Oct-26,ING-2002-GB03-KG-N90-GBP,FY26-Q3,0.023383,0.013761,0.000843,0.008778\r
Oct-26,ING-2002-GB03-KG-N90-GBP,FY26-Q4,0.013564,0.007812,0.000863,0.004888\r
Oct-26,ING-2002-GB03-KG-N90-GBP,FY27-Q1,0.006547,0.010256,0.000609,-0.004319\r
Oct-26,ING-2002-GB03-KG-N90-GBP,FY27-Q2,0.016981,0.011795,0.000482,0.004704\r
Oct-26,ING-2002-GB03-KG-N90-GBP,FY27-Q3,0.009132,0.007618,0.000529,0.000985\r
Oct-26,ING-2002-GB03-KG-N90-GBP,FY27-Q4,0.003881,0.007788,0.000585,-0.004492\r
Nov-25,ING-2002-TR05-KG-N60-TRY,FY25-Q2,0.071793,0.005085,0.00984,0.056869\r
Nov-25,ING-2002-TR05-KG-N60-TRY,FY25-Q3,0.028156,-0.00664,0.008552,0.026244\r
Nov-25,ING-2002-TR05-KG-N60-TRY,FY25-Q4,0.003439,-0.027858,0.008443,0.022854\r
Nov-25,ING-2002-TR05-KG-N60-TRY,FY26-Q1,0.015155,-0.012261,0.006686,0.020729\r
Nov-25,ING-2002-TR05-KG-N60-TRY,FY26-Q2,0.04602,0.016926,0.009497,0.019597\r
Nov-25,ING-2002-TR05-KG-N60-TRY,FY26-Q3,0.05365,0.016893,0.009739,0.027018\r
Nov-25,ING-2002-TR05-KG-N60-TRY,FY26-Q4,0.04973,0.014725,0.006085,0.02892\r
Nov-25,ING-2002-TR05-KG-N60-TRY,FY27-Q1,0.038652,0.0159,0.008751,0.014002\r
Nov-25,ING-2002-TR05-KG-N60-TRY,FY27-Q2,0.049441,0.015251,0.009484,0.024705\r
Nov-25,ING-2002-TR05-KG-N60-TRY,FY27-Q3,0.026686,0.008675,0.007239,0.010772\r
Nov-25,ING-2002-TR05-KG-N60-TRY,FY27-Q4,0.042988,0.01349,0.007644,0.021853\r
Feb-26,ING-2002-TR05-KG-N60-TRY,FY25-Q2,0.069868,0.005085,0.007915,0.056869\r
Feb-26,ING-2002-TR05-KG-N60-TRY,FY25-Q3,0.028354,-0.00664,0.00875,0.026244\r
Feb-26,ING-2002-TR05-KG-N60-TRY,FY25-Q4,0.00574,-0.027858,0.007748,0.025851\r
Feb-26,ING-2002-TR05-KG-N60-TRY,FY26-Q1,0.003651,-0.012261,0.005891,0.01002\r
Feb-26,ING-2002-TR05-KG-N60-TRY,FY26-Q2,0.044218,0.013747,0.008653,0.021818\r
Feb-26,ING-2002-TR05-KG-N60-TRY,FY26-Q3,0.048144,0.015967,0.00956,0.022617\r
Feb-26,ING-2002-TR05-KG-N60-TRY,FY26-Q4,0.043523,0.007342,0.007048,0.029134\r
Feb-26,ING-2002-TR05-KG-N60-TRY,FY27-Q1,0.046039,0.018843,0.006896,0.0203\r
Feb-26,ING-2002-TR05-KG-N60-TRY,FY27-Q2,0.03355,0.013823,0.007345,0.012382\r
Feb-26,ING-2002-TR05-KG-N60-TRY,FY27-Q3,0.042881,0.007477,0.008564,0.02684\r
Feb-26,ING-2002-TR05-KG-N60-TRY,FY27-Q4,0.041291,0.00952,0.009816,0.021955\r
Aug-26,ING-2002-TR05-KG-N60-TRY,FY25-Q2,0.070251,0.005085,0.008298,0.056869\r
Aug-26,ING-2002-TR05-KG-N60-TRY,FY25-Q3,0.030021,-0.00664,0.010418,0.026244\r
Aug-26,ING-2002-TR05-KG-N60-TRY,FY25-Q4,0.004786,-0.027858,0.006793,0.025851\r
Aug-26,ING-2002-TR05-KG-N60-TRY,FY26-Q1,0.008149,-0.012261,0.005935,0.014474\r
Aug-26,ING-2002-TR05-KG-N60-TRY,FY26-Q2,0.047821,0.013747,0.009011,0.025062\r
Aug-26,ING-2002-TR05-KG-N60-TRY,FY26-Q3,0.039839,0.013761,0.008932,0.017146\r
Aug-26,ING-2002-TR05-KG-N60-TRY,FY26-Q4,0.046324,0.007812,0.007134,0.031377\r
Aug-26,ING-2002-TR05-KG-N60-TRY,FY27-Q1,0.042969,0.00744,0.009165,0.026365\r
Aug-26,ING-2002-TR05-KG-N60-TRY,FY27-Q2,0.037089,0.004733,0.008918,0.023439\r
Aug-26,ING-2002-TR05-KG-N60-TRY,FY27-Q3,0.017398,-0.00239,0.007931,0.011857\r
Aug-26,ING-2002-TR05-KG-N60-TRY,FY27-Q4,0.031628,0.006418,0.007307,0.017903\r
Oct-26,ING-2002-TR05-KG-N60-TRY,FY25-Q2,0.071123,0.005085,0.00917,0.056869\r
Oct-26,ING-2002-TR05-KG-N60-TRY,FY25-Q3,0.02617,-0.00664,0.006567,0.026244\r
Oct-26,ING-2002-TR05-KG-N60-TRY,FY25-Q4,0.005247,-0.027858,0.007255,0.025851\r
Oct-26,ING-2002-TR05-KG-N60-TRY,FY26-Q1,0.007347,-0.012261,0.005133,0.014474\r
Oct-26,ING-2002-TR05-KG-N60-TRY,FY26-Q2,0.048412,0.013747,0.009603,0.025062\r
Oct-26,ING-2002-TR05-KG-N60-TRY,FY26-Q3,0.041387,0.013761,0.006365,0.021261\r
Oct-26,ING-2002-TR05-KG-N60-TRY,FY26-Q4,0.036855,0.007812,0.005804,0.023239\r
Oct-26,ING-2002-TR05-KG-N60-TRY,FY27-Q1,0.045955,0.010256,0.006354,0.029345\r
Oct-26,ING-2002-TR05-KG-N60-TRY,FY27-Q2,0.034251,0.011795,0.00692,0.015536\r
Oct-26,ING-2002-TR05-KG-N60-TRY,FY27-Q3,0.044584,0.007618,0.010137,0.026829\r
Oct-26,ING-2002-TR05-KG-N60-TRY,FY27-Q4,0.020998,0.007788,0.00675,0.00646\r
Nov-25,ING-2002-TR05-KG-N90-TRY,FY25-Q2,0.071793,0.005085,0.00984,0.056869\r
Nov-25,ING-2002-TR05-KG-N90-TRY,FY25-Q3,0.028156,-0.00664,0.008552,0.026244\r
Nov-25,ING-2002-TR05-KG-N90-TRY,FY25-Q4,0.003439,-0.027858,0.008443,0.022854\r
Nov-25,ING-2002-TR05-KG-N90-TRY,FY26-Q1,0.015155,-0.012261,0.006686,0.020729\r
Nov-25,ING-2002-TR05-KG-N90-TRY,FY26-Q2,0.04602,0.016926,0.009497,0.019597\r
Nov-25,ING-2002-TR05-KG-N90-TRY,FY26-Q3,0.05365,0.016893,0.009739,0.027018\r
Nov-25,ING-2002-TR05-KG-N90-TRY,FY26-Q4,0.04973,0.014725,0.006085,0.02892\r
Nov-25,ING-2002-TR05-KG-N90-TRY,FY27-Q1,0.038652,0.0159,0.008751,0.014002\r
Nov-25,ING-2002-TR05-KG-N90-TRY,FY27-Q2,0.049441,0.015251,0.009484,0.024705\r
Nov-25,ING-2002-TR05-KG-N90-TRY,FY27-Q3,0.026686,0.008675,0.007239,0.010772\r
Nov-25,ING-2002-TR05-KG-N90-TRY,FY27-Q4,0.042988,0.01349,0.007644,0.021853\r
Feb-26,ING-2002-TR05-KG-N90-TRY,FY25-Q2,0.069868,0.005085,0.007915,0.056869\r
Feb-26,ING-2002-TR05-KG-N90-TRY,FY25-Q3,0.028354,-0.00664,0.00875,0.026244\r
Feb-26,ING-2002-TR05-KG-N90-TRY,FY25-Q4,0.00574,-0.027858,0.007748,0.025851\r
Feb-26,ING-2002-TR05-KG-N90-TRY,FY26-Q1,0.003651,-0.012261,0.005891,0.01002\r
Feb-26,ING-2002-TR05-KG-N90-TRY,FY26-Q2,0.044218,0.013747,0.008653,0.021818\r
Feb-26,ING-2002-TR05-KG-N90-TRY,FY26-Q3,0.048144,0.015967,0.00956,0.022617\r
Feb-26,ING-2002-TR05-KG-N90-TRY,FY26-Q4,0.043523,0.007342,0.007048,0.029134\r
Feb-26,ING-2002-TR05-KG-N90-TRY,FY27-Q1,0.046039,0.018843,0.006896,0.0203\r
Feb-26,ING-2002-TR05-KG-N90-TRY,FY27-Q2,0.03355,0.013823,0.007345,0.012382\r
Feb-26,ING-2002-TR05-KG-N90-TRY,FY27-Q3,0.042881,0.007477,0.008564,0.02684\r
Feb-26,ING-2002-TR05-KG-N90-TRY,FY27-Q4,0.041291,0.00952,0.009816,0.021955\r
Aug-26,ING-2002-TR05-KG-N90-TRY,FY25-Q2,0.070251,0.005085,0.008298,0.056869\r
Aug-26,ING-2002-TR05-KG-N90-TRY,FY25-Q3,0.030021,-0.00664,0.010418,0.026244\r
Aug-26,ING-2002-TR05-KG-N90-TRY,FY25-Q4,0.004786,-0.027858,0.006793,0.025851\r
Aug-26,ING-2002-TR05-KG-N90-TRY,FY26-Q1,0.008149,-0.012261,0.005935,0.014474\r
Aug-26,ING-2002-TR05-KG-N90-TRY,FY26-Q2,0.047821,0.013747,0.009011,0.025062\r
Aug-26,ING-2002-TR05-KG-N90-TRY,FY26-Q3,0.039839,0.013761,0.008932,0.017146\r
Aug-26,ING-2002-TR05-KG-N90-TRY,FY26-Q4,0.046324,0.007812,0.007134,0.031377\r
Aug-26,ING-2002-TR05-KG-N90-TRY,FY27-Q1,0.042969,0.00744,0.009165,0.026365\r
Aug-26,ING-2002-TR05-KG-N90-TRY,FY27-Q2,0.037089,0.004733,0.008918,0.023439\r
Aug-26,ING-2002-TR05-KG-N90-TRY,FY27-Q3,0.017398,-0.00239,0.007931,0.011857\r
Aug-26,ING-2002-TR05-KG-N90-TRY,FY27-Q4,0.031628,0.006418,0.007307,0.017903\r
Oct-26,ING-2002-TR05-KG-N90-TRY,FY25-Q2,0.071123,0.005085,0.00917,0.056869\r
Oct-26,ING-2002-TR05-KG-N90-TRY,FY25-Q3,0.02617,-0.00664,0.006567,0.026244\r
Oct-26,ING-2002-TR05-KG-N90-TRY,FY25-Q4,0.005247,-0.027858,0.007255,0.025851\r
Oct-26,ING-2002-TR05-KG-N90-TRY,FY26-Q1,0.007347,-0.012261,0.005133,0.014474\r
Oct-26,ING-2002-TR05-KG-N90-TRY,FY26-Q2,0.048412,0.013747,0.009603,0.025062\r
Oct-26,ING-2002-TR05-KG-N90-TRY,FY26-Q3,0.041387,0.013761,0.006365,0.021261\r
Oct-26,ING-2002-TR05-KG-N90-TRY,FY26-Q4,0.036855,0.007812,0.005804,0.023239\r
Oct-26,ING-2002-TR05-KG-N90-TRY,FY27-Q1,0.045955,0.010256,0.006354,0.029345\r
Oct-26,ING-2002-TR05-KG-N90-TRY,FY27-Q2,0.034251,0.011795,0.00692,0.015536\r
Oct-26,ING-2002-TR05-KG-N90-TRY,FY27-Q3,0.044584,0.007618,0.010137,0.026829\r
Oct-26,ING-2002-TR05-KG-N90-TRY,FY27-Q4,0.020998,0.007788,0.00675,0.00646\r
Nov-25,ING-2002-NL02-KG-N90-EUR,FY25-Q2,-0.01565,0.005085,0.000771,-0.021506\r
Nov-25,ING-2002-NL02-KG-N90-EUR,FY25-Q3,-0.022657,-0.00664,0.000837,-0.016854\r
Nov-25,ING-2002-NL02-KG-N90-EUR,FY25-Q4,-0.023266,-0.027858,0.000692,0.003899\r
Nov-25,ING-2002-NL02-KG-N90-EUR,FY26-Q1,-0.020953,-0.012261,0.000819,-0.009511\r
Nov-25,ING-2002-NL02-KG-N90-EUR,FY26-Q2,0.023904,0.016926,0.000605,0.006374\r
Nov-25,ING-2002-NL02-KG-N90-EUR,FY26-Q3,0.018619,0.016893,0.000473,0.001253\r
Nov-25,ING-2002-NL02-KG-N90-EUR,FY26-Q4,0.021016,0.014725,0.000637,0.005654\r
Nov-25,ING-2002-NL02-KG-N90-EUR,FY27-Q1,0.018973,0.0159,0.000669,0.002404\r
Nov-25,ING-2002-NL02-KG-N90-EUR,FY27-Q2,0.015516,0.015251,0.000592,-0.000327\r
Nov-25,ING-2002-NL02-KG-N90-EUR,FY27-Q3,0.007016,0.008675,0.00083,-0.002489\r
Nov-25,ING-2002-NL02-KG-N90-EUR,FY27-Q4,0.013005,0.01349,0.000611,-0.001097\r
Feb-26,ING-2002-NL02-KG-N90-EUR,FY25-Q2,-0.015611,0.005085,0.00081,-0.021506\r
Feb-26,ING-2002-NL02-KG-N90-EUR,FY25-Q3,-0.022985,-0.00664,0.000509,-0.016854\r
Feb-26,ING-2002-NL02-KG-N90-EUR,FY25-Q4,-0.026124,-0.027858,0.000571,0.001163\r
Feb-26,ING-2002-NL02-KG-N90-EUR,FY26-Q1,-0.015944,-0.012261,0.000608,-0.004291\r
Feb-26,ING-2002-NL02-KG-N90-EUR,FY26-Q2,0.010719,0.013747,0.000592,-0.00362\r
Feb-26,ING-2002-NL02-KG-N90-EUR,FY26-Q3,0.022817,0.015967,0.000476,0.006374\r
Feb-26,ING-2002-NL02-KG-N90-EUR,FY26-Q4,0.011592,0.007342,0.000474,0.003777\r
Feb-26,ING-2002-NL02-KG-N90-EUR,FY27-Q1,0.016373,0.018843,0.000821,-0.003292\r
Feb-26,ING-2002-NL02-KG-N90-EUR,FY27-Q2,0.01552,0.013823,0.000707,0.000989\r
Feb-26,ING-2002-NL02-KG-N90-EUR,FY27-Q3,0.01271,0.007477,0.00059,0.004643\r
Feb-26,ING-2002-NL02-KG-N90-EUR,FY27-Q4,0.010847,0.00952,0.000629,0.000698\r
Aug-26,ING-2002-NL02-KG-N90-EUR,FY25-Q2,-0.015921,0.005085,0.0005,-0.021506\r
Aug-26,ING-2002-NL02-KG-N90-EUR,FY25-Q3,-0.022787,-0.00664,0.000707,-0.016854\r
Aug-26,ING-2002-NL02-KG-N90-EUR,FY25-Q4,-0.026034,-0.027858,0.000661,0.001163\r
Aug-26,ING-2002-NL02-KG-N90-EUR,FY26-Q1,-0.017356,-0.012261,0.000705,-0.0058\r
Aug-26,ING-2002-NL02-KG-N90-EUR,FY26-Q2,0.017912,0.013747,0.000644,0.003521\r
Aug-26,ING-2002-NL02-KG-N90-EUR,FY26-Q3,0.013946,0.013761,0.0006,-0.000416\r
Aug-26,ING-2002-NL02-KG-N90-EUR,FY26-Q4,0.01769,0.007812,0.000818,0.00906\r
Aug-26,ING-2002-NL02-KG-N90-EUR,FY27-Q1,0.008003,0.00744,0.000665,-0.000102\r
Aug-26,ING-2002-NL02-KG-N90-EUR,FY27-Q2,0.010783,0.004733,0.000448,0.005602\r
Aug-26,ING-2002-NL02-KG-N90-EUR,FY27-Q3,-0.00241,-0.00239,0.000739,-0.000758\r
Aug-26,ING-2002-NL02-KG-N90-EUR,FY27-Q4,0.00796,0.006418,0.000747,0.000795\r
Oct-26,ING-2002-NL02-KG-N90-EUR,FY25-Q2,-0.015723,0.005085,0.000697,-0.021506\r
Oct-26,ING-2002-NL02-KG-N90-EUR,FY25-Q3,-0.022847,-0.00664,0.000647,-0.016854\r
Oct-26,ING-2002-NL02-KG-N90-EUR,FY25-Q4,-0.025955,-0.027858,0.00074,0.001163\r
Oct-26,ING-2002-NL02-KG-N90-EUR,FY26-Q1,-0.017461,-0.012261,0.0006,-0.0058\r
Oct-26,ING-2002-NL02-KG-N90-EUR,FY26-Q2,0.018048,0.013747,0.00078,0.003521\r
Oct-26,ING-2002-NL02-KG-N90-EUR,FY26-Q3,0.016072,0.013761,0.000562,0.001748\r
Oct-26,ING-2002-NL02-KG-N90-EUR,FY26-Q4,0.012232,0.007812,0.000717,0.003703\r
Oct-26,ING-2002-NL02-KG-N90-EUR,FY27-Q1,0.012516,0.010256,0.000627,0.001632\r
Oct-26,ING-2002-NL02-KG-N90-EUR,FY27-Q2,0.010738,0.011795,0.000579,-0.001635\r
Oct-26,ING-2002-NL02-KG-N90-EUR,FY27-Q3,0.01685,0.007618,0.000815,0.008416\r
Oct-26,ING-2002-NL02-KG-N90-EUR,FY27-Q4,0.002952,0.007788,0.000545,-0.005382\r
Nov-25,ING-2003-NL02-KG-N60-EUR,FY25-Q2,-0.051826,-0.018188,0.000771,-0.034409\r
Nov-25,ING-2003-NL02-KG-N60-EUR,FY25-Q3,-0.218954,-0.192825,0.000837,-0.026966\r
Nov-25,ING-2003-NL02-KG-N60-EUR,FY25-Q4,-0.14438,-0.151311,0.000692,0.006239\r
Nov-25,ING-2003-NL02-KG-N60-EUR,FY26-Q1,-0.091101,-0.076702,0.000819,-0.015217\r
Nov-25,ING-2003-NL02-KG-N60-EUR,FY26-Q2,0.012461,0.001658,0.000605,0.010198\r
Nov-25,ING-2003-NL02-KG-N60-EUR,FY26-Q3,-0.052199,-0.054678,0.000473,0.002005\r
Nov-25,ING-2003-NL02-KG-N60-EUR,FY26-Q4,-0.012625,-0.022308,0.000637,0.009046\r
Nov-25,ING-2003-NL02-KG-N60-EUR,FY27-Q1,0.03615,0.031634,0.000669,0.003847\r
Nov-25,ING-2003-NL02-KG-N60-EUR,FY27-Q2,0.030215,0.030145,0.000592,-0.000523\r
Nov-25,ING-2003-NL02-KG-N60-EUR,FY27-Q3,0.03735,0.040502,0.00083,-0.003982\r
Nov-25,ING-2003-NL02-KG-N60-EUR,FY27-Q4,0.013734,0.014878,0.000611,-0.001755\r
Feb-26,ING-2003-NL02-KG-N60-EUR,FY25-Q2,-0.051786,-0.018188,0.00081,-0.034409\r
Feb-26,ING-2003-NL02-KG-N60-EUR,FY25-Q3,-0.219282,-0.192825,0.000509,-0.026966\r
Feb-26,ING-2003-NL02-KG-N60-EUR,FY25-Q4,-0.14888,-0.151311,0.000571,0.001861\r
Feb-26,ING-2003-NL02-KG-N60-EUR,FY26-Q1,-0.080906,-0.074648,0.000608,-0.006866\r
Feb-26,ING-2003-NL02-KG-N60-EUR,FY26-Q2,-0.011514,-0.006314,0.000592,-0.005792\r
Feb-26,ING-2003-NL02-KG-N60-EUR,FY26-Q3,-0.039158,-0.049832,0.000476,0.010198\r
Feb-26,ING-2003-NL02-KG-N60-EUR,FY26-Q4,-0.026634,-0.033151,0.000474,0.006043\r
Feb-26,ING-2003-NL02-KG-N60-EUR,FY27-Q1,0.021372,0.025817,0.000821,-0.005267\r
Feb-26,ING-2003-NL02-KG-N60-EUR,FY27-Q2,0.041415,0.039125,0.000707,0.001583\r
Feb-26,ING-2003-NL02-KG-N60-EUR,FY27-Q3,0.030906,0.022888,0.00059,0.007429\r
Feb-26,ING-2003-NL02-KG-N60-EUR,FY27-Q4,0.024851,0.023105,0.000629,0.001117\r
Aug-26,ING-2003-NL02-KG-N60-EUR,FY25-Q2,-0.052097,-0.018188,0.0005,-0.034409\r
Aug-26,ING-2003-NL02-KG-N60-EUR,FY25-Q3,-0.219084,-0.192825,0.000707,-0.026966\r
Aug-26,ING-2003-NL02-KG-N60-EUR,FY25-Q4,-0.14879,-0.151311,0.000661,0.001861\r
Aug-26,ING-2003-NL02-KG-N60-EUR,FY26-Q1,-0.083223,-0.074648,0.000705,-0.009281\r
Aug-26,ING-2003-NL02-KG-N60-EUR,FY26-Q2,0.002691,-0.003587,0.000644,0.005634\r
Aug-26,ING-2003-NL02-KG-N60-EUR,FY26-Q3,-0.052186,-0.052121,0.0006,-0.000665\r
Aug-26,ING-2003-NL02-KG-N60-EUR,FY26-Q4,-0.013302,-0.028615,0.000818,0.014496\r
Aug-26,ING-2003-NL02-KG-N60-EUR,FY27-Q1,0.025619,0.025117,0.000665,-0.000163\r
Aug-26,ING-2003-NL02-KG-N60-EUR,FY27-Q2,0.053314,0.043902,0.000448,0.008964\r
Aug-26,ING-2003-NL02-KG-N60-EUR,FY27-Q3,0.030068,0.030543,0.000739,-0.001213\r
Aug-26,ING-2003-NL02-KG-N60-EUR,FY27-Q4,0.028165,0.026146,0.000747,0.001272\r
Oct-26,ING-2003-NL02-KG-N60-EUR,FY25-Q2,-0.051899,-0.018188,0.000697,-0.034409\r
Oct-26,ING-2003-NL02-KG-N60-EUR,FY25-Q3,-0.219144,-0.192825,0.000647,-0.026966\r
Oct-26,ING-2003-NL02-KG-N60-EUR,FY25-Q4,-0.14871,-0.151311,0.00074,0.001861\r
Oct-26,ING-2003-NL02-KG-N60-EUR,FY26-Q1,-0.083329,-0.074648,0.0006,-0.009281\r
Oct-26,ING-2003-NL02-KG-N60-EUR,FY26-Q2,0.002827,-0.003587,0.00078,0.005634\r
Oct-26,ING-2003-NL02-KG-N60-EUR,FY26-Q3,-0.048762,-0.052121,0.000562,0.002797\r
Oct-26,ING-2003-NL02-KG-N60-EUR,FY26-Q4,-0.024143,-0.030784,0.000717,0.005925\r
Oct-26,ING-2003-NL02-KG-N60-EUR,FY27-Q1,0.025571,0.022332,0.000627,0.002611\r
Oct-26,ING-2003-NL02-KG-N60-EUR,FY27-Q2,0.030627,0.032664,0.000579,-0.002617\r
Oct-26,ING-2003-NL02-KG-N60-EUR,FY27-Q3,0.03668,0.022399,0.000815,0.013466\r
Oct-26,ING-2003-NL02-KG-N60-EUR,FY27-Q4,0.001154,0.00922,0.000545,-0.008611\r
Nov-25,ING-2003-TR05-KG-N60-USD,FY25-Q2,0.082642,-0.018188,0.00984,0.09099\r
Nov-25,ING-2003-TR05-KG-N60-USD,FY25-Q3,-0.142283,-0.192825,0.008552,0.04199\r
Nov-25,ING-2003-TR05-KG-N60-USD,FY25-Q4,-0.106301,-0.151311,0.008443,0.036567\r
Nov-25,ING-2003-TR05-KG-N60-USD,FY26-Q1,-0.036849,-0.076702,0.006686,0.033167\r
Nov-25,ING-2003-TR05-KG-N60-USD,FY26-Q2,0.042511,0.001658,0.009497,0.031355\r
Nov-25,ING-2003-TR05-KG-N60-USD,FY26-Q3,-0.001711,-0.054678,0.009739,0.043228\r
Nov-25,ING-2003-TR05-KG-N60-USD,FY26-Q4,0.030048,-0.022308,0.006085,0.046272\r
Nov-25,ING-2003-TR05-KG-N60-USD,FY27-Q1,0.062788,0.031634,0.008751,0.022403\r
Nov-25,ING-2003-TR05-KG-N60-USD,FY27-Q2,0.079158,0.030145,0.009484,0.039528\r
Nov-25,ING-2003-TR05-KG-N60-USD,FY27-Q3,0.064976,0.040502,0.007239,0.017235\r
Nov-25,ING-2003-TR05-KG-N60-USD,FY27-Q4,0.057487,0.014878,0.007644,0.034965\r
Feb-26,ING-2003-TR05-KG-N60-USD,FY25-Q2,0.080717,-0.018188,0.007915,0.09099\r
Feb-26,ING-2003-TR05-KG-N60-USD,FY25-Q3,-0.142085,-0.192825,0.00875,0.04199\r
Feb-26,ING-2003-TR05-KG-N60-USD,FY25-Q4,-0.102202,-0.151311,0.007748,0.041361\r
Feb-26,ING-2003-TR05-KG-N60-USD,FY26-Q1,-0.052724,-0.074648,0.005891,0.016032\r
Feb-26,ING-2003-TR05-KG-N60-USD,FY26-Q2,0.037248,-0.006314,0.008653,0.034909\r
Feb-26,ING-2003-TR05-KG-N60-USD,FY26-Q3,-0.004085,-0.049832,0.00956,0.036186\r
Feb-26,ING-2003-TR05-KG-N60-USD,FY26-Q4,0.020511,-0.033151,0.007048,0.046614\r
Feb-26,ING-2003-TR05-KG-N60-USD,FY27-Q1,0.065193,0.025817,0.006896,0.03248\r
Feb-26,ING-2003-TR05-KG-N60-USD,FY27-Q2,0.066281,0.039125,0.007345,0.019811\r
Feb-26,ING-2003-TR05-KG-N60-USD,FY27-Q3,0.074395,0.022888,0.008564,0.042944\r
Feb-26,ING-2003-TR05-KG-N60-USD,FY27-Q4,0.06805,0.023105,0.009816,0.035128\r
Aug-26,ING-2003-TR05-KG-N60-USD,FY25-Q2,0.0811,-0.018188,0.008298,0.09099\r
Aug-26,ING-2003-TR05-KG-N60-USD,FY25-Q3,-0.140417,-0.192825,0.010418,0.04199\r
Aug-26,ING-2003-TR05-KG-N60-USD,FY25-Q4,-0.103157,-0.151311,0.006793,0.041361\r
Aug-26,ING-2003-TR05-KG-N60-USD,FY26-Q1,-0.045554,-0.074648,0.005935,0.023159\r
Aug-26,ING-2003-TR05-KG-N60-USD,FY26-Q2,0.045524,-0.003587,0.009011,0.0401\r
Aug-26,ING-2003-TR05-KG-N60-USD,FY26-Q3,-0.015756,-0.052121,0.008932,0.027433\r
Aug-26,ING-2003-TR05-KG-N60-USD,FY26-Q4,0.028723,-0.028615,0.007134,0.050203\r
Aug-26,ING-2003-TR05-KG-N60-USD,FY27-Q1,0.076465,0.025117,0.009165,0.042183\r
Aug-26,ING-2003-TR05-KG-N60-USD,FY27-Q2,0.090322,0.043902,0.008918,0.037502\r
Aug-26,ING-2003-TR05-KG-N60-USD,FY27-Q3,0.057446,0.030543,0.007931,0.018971\r
Aug-26,ING-2003-TR05-KG-N60-USD,FY27-Q4,0.062098,0.026146,0.007307,0.028645\r
Oct-26,ING-2003-TR05-KG-N60-USD,FY25-Q2,0.081972,-0.018188,0.00917,0.09099\r
Oct-26,ING-2003-TR05-KG-N60-USD,FY25-Q3,-0.144268,-0.192825,0.006567,0.04199\r
Oct-26,ING-2003-TR05-KG-N60-USD,FY25-Q4,-0.102695,-0.151311,0.007255,0.041361\r
Oct-26,ING-2003-TR05-KG-N60-USD,FY26-Q1,-0.046356,-0.074648,0.005133,0.023159\r
Oct-26,ING-2003-TR05-KG-N60-USD,FY26-Q2,0.046116,-0.003587,0.009603,0.0401\r
Oct-26,ING-2003-TR05-KG-N60-USD,FY26-Q3,-0.011739,-0.052121,0.006365,0.034017\r
Oct-26,ING-2003-TR05-KG-N60-USD,FY26-Q4,0.012201,-0.030784,0.005804,0.037182\r
Oct-26,ING-2003-TR05-KG-N60-USD,FY27-Q1,0.075638,0.022332,0.006354,0.046952\r
Oct-26,ING-2003-TR05-KG-N60-USD,FY27-Q2,0.064442,0.032664,0.00692,0.024857\r
Oct-26,ING-2003-TR05-KG-N60-USD,FY27-Q3,0.075461,0.022399,0.010137,0.042926\r
Oct-26,ING-2003-TR05-KG-N60-USD,FY27-Q4,0.026305,0.00922,0.00675,0.010336\r
Nov-25,ING-2006-GB03-KG-N90-GBP,FY25-Q2,0.009026,0.006,0.000483,0.002543\r
Nov-25,ING-2006-GB03-KG-N90-GBP,FY25-Q3,0.008612,0.00294,0.0005,0.005172\r
Nov-25,ING-2006-GB03-KG-N90-GBP,FY25-Q4,0.001669,0.005865,0.00084,-0.005036\r
Nov-25,ING-2006-GB03-KG-N90-GBP,FY26-Q1,0.009631,0.00366,0.000678,0.005294\r
Nov-25,ING-2006-GB03-KG-N90-GBP,FY26-Q2,0.003834,0.001431,0.00064,0.001763\r
Nov-25,ING-2006-GB03-KG-N90-GBP,FY26-Q3,0.009002,0.003303,0.000679,0.00502\r
Nov-25,ING-2006-GB03-KG-N90-GBP,FY26-Q4,0.001377,0.003504,0.000735,-0.002862\r
Nov-25,ING-2006-GB03-KG-N90-GBP,FY27-Q1,0.007414,0.004338,0.00054,0.002536\r
Nov-25,ING-2006-GB03-KG-N90-GBP,FY27-Q2,-0.00053,0.004851,0.000605,-0.005986\r
Nov-25,ING-2006-GB03-KG-N90-GBP,FY27-Q3,0.002895,0.000303,0.000448,0.002144\r
Nov-25,ING-2006-GB03-KG-N90-GBP,FY27-Q4,0.005836,0.003657,0.000572,0.001607\r
Feb-26,ING-2006-GB03-KG-N90-GBP,FY25-Q2,0.009212,0.006,0.000669,0.002543\r
Feb-26,ING-2006-GB03-KG-N90-GBP,FY25-Q3,0.008559,0.00294,0.000446,0.005172\r
Feb-26,ING-2006-GB03-KG-N90-GBP,FY25-Q4,0.001309,0.002913,0.000451,-0.002055\r
Feb-26,ING-2006-GB03-KG-N90-GBP,FY26-Q1,0.012597,0.008343,0.000429,0.003826\r
Feb-26,ING-2006-GB03-KG-N90-GBP,FY26-Q2,0.005456,0.002691,0.000649,0.002116\r
Feb-26,ING-2006-GB03-KG-N90-GBP,FY26-Q3,0.010672,0.006807,0.000441,0.003424\r
Feb-26,ING-2006-GB03-KG-N90-GBP,FY26-Q4,-0.00011,0.004428,0.000716,-0.005254\r
Feb-26,ING-2006-GB03-KG-N90-GBP,FY27-Q1,0.006286,0.003498,0.000733,0.002054\r
Feb-26,ING-2006-GB03-KG-N90-GBP,FY27-Q2,-9.9e-05,0.001299,0.000611,-0.002008\r
Feb-26,ING-2006-GB03-KG-N90-GBP,FY27-Q3,0.002137,-0.000213,0.000498,0.001852\r
Feb-26,ING-2006-GB03-KG-N90-GBP,FY27-Q4,0.006277,0.004287,0.000663,0.001327\r
Aug-26,ING-2006-GB03-KG-N90-GBP,FY25-Q2,0.009165,0.006,0.000623,0.002543\r
Aug-26,ING-2006-GB03-KG-N90-GBP,FY25-Q3,0.008773,0.00294,0.000661,0.005172\r
Aug-26,ING-2006-GB03-KG-N90-GBP,FY25-Q4,0.001469,0.002913,0.000611,-0.002055\r
Aug-26,ING-2006-GB03-KG-N90-GBP,FY26-Q1,0.010611,0.005769,0.000675,0.004167\r
Aug-26,ING-2006-GB03-KG-N90-GBP,FY26-Q2,0.0017,0.002829,0.000425,-0.001555\r
Aug-26,ING-2006-GB03-KG-N90-GBP,FY26-Q3,0.013342,0.007992,0.000578,0.004771\r
Aug-26,ING-2006-GB03-KG-N90-GBP,FY26-Q4,0.003208,0.004005,0.000679,-0.001477\r
Aug-26,ING-2006-GB03-KG-N90-GBP,FY27-Q1,0.004616,0.003927,0.000668,2.2e-05\r
Aug-26,ING-2006-GB03-KG-N90-GBP,FY27-Q2,-0.000838,0.002133,0.000675,-0.003646\r
Aug-26,ING-2006-GB03-KG-N90-GBP,FY27-Q3,0.003349,0.001194,0.000695,0.00146\r
Aug-26,ING-2006-GB03-KG-N90-GBP,FY27-Q4,0.004586,0.002283,0.00047,0.001833\r
Oct-26,ING-2006-GB03-KG-N90-GBP,FY25-Q2,0.009212,0.006,0.000669,0.002543\r
Oct-26,ING-2006-GB03-KG-N90-GBP,FY25-Q3,0.008553,0.00294,0.000441,0.005172\r
Oct-26,ING-2006-GB03-KG-N90-GBP,FY25-Q4,0.00153,0.002913,0.000672,-0.002055\r
Oct-26,ING-2006-GB03-KG-N90-GBP,FY26-Q1,0.010456,0.005769,0.00052,0.004167\r
Oct-26,ING-2006-GB03-KG-N90-GBP,FY26-Q2,0.002137,0.002829,0.000863,-0.001555\r
Oct-26,ING-2006-GB03-KG-N90-GBP,FY26-Q3,0.010654,0.005607,0.000843,0.004203\r
Oct-26,ING-2006-GB03-KG-N90-GBP,FY26-Q4,0.003723,0.002154,0.000863,0.000706\r
Oct-26,ING-2006-GB03-KG-N90-GBP,FY27-Q1,-0.00178,0.00117,0.000609,-0.003559\r
Oct-26,ING-2006-GB03-KG-N90-GBP,FY27-Q2,0.009674,0.005376,0.000482,0.003816\r
Oct-26,ING-2006-GB03-KG-N90-GBP,FY27-Q3,-0.000274,0.003582,0.000529,-0.004385\r
Oct-26,ING-2006-GB03-KG-N90-GBP,FY27-Q4,0.002372,0.001248,0.000585,0.00054\r
Nov-25,ING-2006-NL02-KG-N90-EUR,FY25-Q2,0.006771,0.006,0.000771,0.0\r
Nov-25,ING-2006-NL02-KG-N90-EUR,FY25-Q3,0.003777,0.00294,0.000837,0.0\r
Nov-25,ING-2006-NL02-KG-N90-EUR,FY25-Q4,0.006557,0.005865,0.000692,0.0\r
Nov-25,ING-2006-NL02-KG-N90-EUR,FY26-Q1,0.004478,0.00366,0.000819,0.0\r
Nov-25,ING-2006-NL02-KG-N90-EUR,FY26-Q2,0.002035,0.001431,0.000605,0.0\r
Nov-25,ING-2006-NL02-KG-N90-EUR,FY26-Q3,0.003776,0.003303,0.000473,0.0\r
Nov-25,ING-2006-NL02-KG-N90-EUR,FY26-Q4,0.004141,0.003504,0.000637,0.0\r
Nov-25,ING-2006-NL02-KG-N90-EUR,FY27-Q1,0.005007,0.004338,0.000669,0.0\r
Nov-25,ING-2006-NL02-KG-N90-EUR,FY27-Q2,0.005443,0.004851,0.000592,0.0\r
Nov-25,ING-2006-NL02-KG-N90-EUR,FY27-Q3,0.001133,0.000303,0.00083,0.0\r
Nov-25,ING-2006-NL02-KG-N90-EUR,FY27-Q4,0.004268,0.003657,0.000611,0.0\r
Feb-26,ING-2006-NL02-KG-N90-EUR,FY25-Q2,0.00681,0.006,0.00081,0.0\r
Feb-26,ING-2006-NL02-KG-N90-EUR,FY25-Q3,0.003449,0.00294,0.000509,0.0\r
Feb-26,ING-2006-NL02-KG-N90-EUR,FY25-Q4,0.003484,0.002913,0.000571,0.0\r
Feb-26,ING-2006-NL02-KG-N90-EUR,FY26-Q1,0.008951,0.008343,0.000608,0.0\r
Feb-26,ING-2006-NL02-KG-N90-EUR,FY26-Q2,0.003283,0.002691,0.000592,0.0\r
Feb-26,ING-2006-NL02-KG-N90-EUR,FY26-Q3,0.007283,0.006807,0.000476,0.0\r
Feb-26,ING-2006-NL02-KG-N90-EUR,FY26-Q4,0.004902,0.004428,0.000474,0.0\r
Feb-26,ING-2006-NL02-KG-N90-EUR,FY27-Q1,0.004319,0.003498,0.000821,0.0\r
Feb-26,ING-2006-NL02-KG-N90-EUR,FY27-Q2,0.002006,0.001299,0.000707,0.0\r
Feb-26,ING-2006-NL02-KG-N90-EUR,FY27-Q3,0.000377,-0.000213,0.00059,0.0\r
Feb-26,ING-2006-NL02-KG-N90-EUR,FY27-Q4,0.004916,0.004287,0.000629,0.0\r
Aug-26,ING-2006-NL02-KG-N90-EUR,FY25-Q2,0.0065,0.006,0.0005,0.0\r
Aug-26,ING-2006-NL02-KG-N90-EUR,FY25-Q3,0.003647,0.00294,0.000707,0.0\r
Aug-26,ING-2006-NL02-KG-N90-EUR,FY25-Q4,0.003574,0.002913,0.000661,0.0\r
Aug-26,ING-2006-NL02-KG-N90-EUR,FY26-Q1,0.006474,0.005769,0.000705,0.0\r
Aug-26,ING-2006-NL02-KG-N90-EUR,FY26-Q2,0.003473,0.002829,0.000644,0.0\r
Aug-26,ING-2006-NL02-KG-N90-EUR,FY26-Q3,0.008592,0.007992,0.0006,0.0\r
Aug-26,ING-2006-NL02-KG-N90-EUR,FY26-Q4,0.004823,0.004005,0.000818,0.0\r
Aug-26,ING-2006-NL02-KG-N90-EUR,FY27-Q1,0.004592,0.003927,0.000665,0.0\r
Aug-26,ING-2006-NL02-KG-N90-EUR,FY27-Q2,0.002581,0.002133,0.000448,0.0\r
Aug-26,ING-2006-NL02-KG-N90-EUR,FY27-Q3,0.001932,0.001194,0.000739,0.0\r
Aug-26,ING-2006-NL02-KG-N90-EUR,FY27-Q4,0.00303,0.002283,0.000747,0.0\r
Oct-26,ING-2006-NL02-KG-N90-EUR,FY25-Q2,0.006697,0.006,0.000697,0.0\r
Oct-26,ING-2006-NL02-KG-N90-EUR,FY25-Q3,0.003587,0.00294,0.000647,0.0\r
Oct-26,ING-2006-NL02-KG-N90-EUR,FY25-Q4,0.003653,0.002913,0.00074,0.0\r
Oct-26,ING-2006-NL02-KG-N90-EUR,FY26-Q1,0.006369,0.005769,0.0006,0.0\r
Oct-26,ING-2006-NL02-KG-N90-EUR,FY26-Q2,0.003609,0.002829,0.00078,0.0\r
Oct-26,ING-2006-NL02-KG-N90-EUR,FY26-Q3,0.006169,0.005607,0.000562,0.0\r
Oct-26,ING-2006-NL02-KG-N90-EUR,FY26-Q4,0.002871,0.002154,0.000717,0.0\r
Oct-26,ING-2006-NL02-KG-N90-EUR,FY27-Q1,0.001797,0.00117,0.000627,0.0\r
Oct-26,ING-2006-NL02-KG-N90-EUR,FY27-Q2,0.005955,0.005376,0.000579,0.0\r
Oct-26,ING-2006-NL02-KG-N90-EUR,FY27-Q3,0.004397,0.003582,0.000815,0.0\r
Oct-26,ING-2006-NL02-KG-N90-EUR,FY27-Q4,0.001793,0.001248,0.000545,0.0\r
Nov-25,ING-2006-DE01-KG-N60-EUR,FY25-Q2,0.006507,0.006,0.000507,0.0\r
Nov-25,ING-2006-DE01-KG-N60-EUR,FY25-Q3,0.003787,0.00294,0.000847,0.0\r
Nov-25,ING-2006-DE01-KG-N60-EUR,FY25-Q4,0.006559,0.005865,0.000694,0.0\r
Nov-25,ING-2006-DE01-KG-N60-EUR,FY26-Q1,0.0045,0.00366,0.00084,0.0\r
Nov-25,ING-2006-DE01-KG-N60-EUR,FY26-Q2,0.002077,0.001431,0.000646,0.0\r
Nov-25,ING-2006-DE01-KG-N60-EUR,FY26-Q3,0.003991,0.003303,0.000688,0.0\r
Nov-25,ING-2006-DE01-KG-N60-EUR,FY26-Q4,0.004102,0.003504,0.000598,0.0\r
Nov-25,ING-2006-DE01-KG-N60-EUR,FY27-Q1,0.004916,0.004338,0.000578,0.0\r
Nov-25,ING-2006-DE01-KG-N60-EUR,FY27-Q2,0.005531,0.004851,0.00068,0.0\r
Nov-25,ING-2006-DE01-KG-N60-EUR,FY27-Q3,0.000865,0.000303,0.000562,0.0\r
Nov-25,ING-2006-DE01-KG-N60-EUR,FY27-Q4,0.004297,0.003657,0.00064,0.0\r
Feb-26,ING-2006-DE01-KG-N60-EUR,FY25-Q2,0.006801,0.006,0.000801,0.0\r
Feb-26,ING-2006-DE01-KG-N60-EUR,FY25-Q3,0.003474,0.00294,0.000534,0.0\r
Feb-26,ING-2006-DE01-KG-N60-EUR,FY25-Q4,0.003548,0.002913,0.000635,0.0\r
Feb-26,ING-2006-DE01-KG-N60-EUR,FY26-Q1,0.008918,0.008343,0.000575,0.0\r
Feb-26,ING-2006-DE01-KG-N60-EUR,FY26-Q2,0.003113,0.002691,0.000422,0.0\r
Feb-26,ING-2006-DE01-KG-N60-EUR,FY26-Q3,0.007579,0.006807,0.000772,0.0\r
Feb-26,ING-2006-DE01-KG-N60-EUR,FY26-Q4,0.005059,0.004428,0.000631,0.0\r
Feb-26,ING-2006-DE01-KG-N60-EUR,FY27-Q1,0.00425,0.003498,0.000752,0.0\r
Feb-26,ING-2006-DE01-KG-N60-EUR,FY27-Q2,0.001968,0.001299,0.000669,0.0\r
Feb-26,ING-2006-DE01-KG-N60-EUR,FY27-Q3,0.000551,-0.000213,0.000764,0.0\r
Feb-26,ING-2006-DE01-KG-N60-EUR,FY27-Q4,0.004957,0.004287,0.00067,0.0\r
Aug-26,ING-2006-DE01-KG-N60-EUR,FY25-Q2,0.006567,0.006,0.000567,0.0\r
Aug-26,ING-2006-DE01-KG-N60-EUR,FY25-Q3,0.00369,0.00294,0.00075,0.0\r
Aug-26,ING-2006-DE01-KG-N60-EUR,FY25-Q4,0.003529,0.002913,0.000616,0.0\r
Aug-26,ING-2006-DE01-KG-N60-EUR,FY26-Q1,0.006428,0.005769,0.000659,0.0\r
Aug-26,ING-2006-DE01-KG-N60-EUR,FY26-Q2,0.003574,0.002829,0.000745,0.0\r
Aug-26,ING-2006-DE01-KG-N60-EUR,FY26-Q3,0.008713,0.007992,0.000721,0.0\r
Aug-26,ING-2006-DE01-KG-N60-EUR,FY26-Q4,0.004609,0.004005,0.000604,0.0\r
Aug-26,ING-2006-DE01-KG-N60-EUR,FY27-Q1,0.004511,0.003927,0.000584,0.0\r
Aug-26,ING-2006-DE01-KG-N60-EUR,FY27-Q2,0.002691,0.002133,0.000558,0.0\r
Aug-26,ING-2006-DE01-KG-N60-EUR,FY27-Q3,0.001909,0.001194,0.000715,0.0\r
Aug-26,ING-2006-DE01-KG-N60-EUR,FY27-Q4,0.002835,0.002283,0.000552,0.0\r
Oct-26,ING-2006-DE01-KG-N60-EUR,FY25-Q2,0.006586,0.006,0.000586,0.0\r
Oct-26,ING-2006-DE01-KG-N60-EUR,FY25-Q3,0.003677,0.00294,0.000737,0.0\r
Oct-26,ING-2006-DE01-KG-N60-EUR,FY25-Q4,0.003458,0.002913,0.000545,0.0\r
Oct-26,ING-2006-DE01-KG-N60-EUR,FY26-Q1,0.006399,0.005769,0.00063,0.0\r
Oct-26,ING-2006-DE01-KG-N60-EUR,FY26-Q2,0.003559,0.002829,0.00073,0.0\r
Oct-26,ING-2006-DE01-KG-N60-EUR,FY26-Q3,0.006294,0.005607,0.000687,0.0\r
Oct-26,ING-2006-DE01-KG-N60-EUR,FY26-Q4,0.002834,0.002154,0.00068,0.0\r
Oct-26,ING-2006-DE01-KG-N60-EUR,FY27-Q1,0.001858,0.00117,0.000688,0.0\r
Oct-26,ING-2006-DE01-KG-N60-EUR,FY27-Q2,0.00596,0.005376,0.000584,0.0\r
Oct-26,ING-2006-DE01-KG-N60-EUR,FY27-Q3,0.004153,0.003582,0.000571,0.0\r
Oct-26,ING-2006-DE01-KG-N60-EUR,FY27-Q4,0.001825,0.001248,0.000577,0.0\r
Nov-25,ING-2006-PL04-KG-N30-PLN,FY25-Q2,0.003512,0.006,0.001342,-0.00383\r
Nov-25,ING-2006-PL04-KG-N30-PLN,FY25-Q3,0.005334,0.00294,0.001112,0.001282\r
Nov-25,ING-2006-PL04-KG-N30-PLN,FY25-Q4,0.006498,0.005865,0.001142,-0.000509\r
Nov-25,ING-2006-PL04-KG-N30-PLN,FY26-Q1,0.001968,0.00366,0.001375,-0.003068\r
Nov-25,ING-2006-PL04-KG-N30-PLN,FY26-Q2,0.007324,0.001431,0.001064,0.004829\r
Nov-25,ING-2006-PL04-KG-N30-PLN,FY26-Q3,0.004242,0.003303,0.001251,-0.000313\r
Nov-25,ING-2006-PL04-KG-N30-PLN,FY26-Q4,-0.001992,0.003504,0.001256,-0.006752\r
Nov-25,ING-2006-PL04-KG-N30-PLN,FY27-Q1,0.00771,0.004338,0.00135,0.002022\r
Nov-25,ING-2006-PL04-KG-N30-PLN,FY27-Q2,0.004457,0.004851,0.000839,-0.001233\r
Nov-25,ING-2006-PL04-KG-N30-PLN,FY27-Q3,0.000139,0.000303,0.001399,-0.001563\r
Nov-25,ING-2006-PL04-KG-N30-PLN,FY27-Q4,0.001756,0.003657,0.001268,-0.003169\r
Feb-26,ING-2006-PL04-KG-N30-PLN,FY25-Q2,0.003374,0.006,0.001204,-0.00383\r
Feb-26,ING-2006-PL04-KG-N30-PLN,FY25-Q3,0.005109,0.00294,0.000887,0.001282\r
Feb-26,ING-2006-PL04-KG-N30-PLN,FY25-Q4,0.002615,0.002913,0.000978,-0.001277\r
Feb-26,ING-2006-PL04-KG-N30-PLN,FY26-Q1,0.005498,0.008343,0.001124,-0.00397\r
Feb-26,ING-2006-PL04-KG-N30-PLN,FY26-Q2,0.006601,0.002691,0.000844,0.003065\r
Feb-26,ING-2006-PL04-KG-N30-PLN,FY26-Q3,0.007639,0.006807,0.001204,-0.000372\r
Feb-26,ING-2006-PL04-KG-N30-PLN,FY26-Q4,0.004416,0.004428,0.001024,-0.001036\r
Feb-26,ING-2006-PL04-KG-N30-PLN,FY27-Q1,0.003154,0.003498,0.001596,-0.00194\r
Feb-26,ING-2006-PL04-KG-N30-PLN,FY27-Q2,0.000854,0.001299,0.000986,-0.001431\r
Feb-26,ING-2006-PL04-KG-N30-PLN,FY27-Q3,0.004613,-0.000213,0.000918,0.003908\r
Feb-26,ING-2006-PL04-KG-N30-PLN,FY27-Q4,0.003581,0.004287,0.001083,-0.001789\r
Aug-26,ING-2006-PL04-KG-N30-PLN,FY25-Q2,0.003429,0.006,0.001259,-0.00383\r
Aug-26,ING-2006-PL04-KG-N30-PLN,FY25-Q3,0.005346,0.00294,0.001124,0.001282\r
Aug-26,ING-2006-PL04-KG-N30-PLN,FY25-Q4,0.002915,0.002913,0.001278,-0.001277\r
Aug-26,ING-2006-PL04-KG-N30-PLN,FY26-Q1,0.005938,0.005769,0.00144,-0.001271\r
Aug-26,ING-2006-PL04-KG-N30-PLN,FY26-Q2,0.005359,0.002829,0.001253,0.001277\r
Aug-26,ING-2006-PL04-KG-N30-PLN,FY26-Q3,0.008622,0.007992,0.000983,-0.000353\r
Aug-26,ING-2006-PL04-KG-N30-PLN,FY26-Q4,0.00123,0.004005,0.001323,-0.004098\r
Aug-26,ING-2006-PL04-KG-N30-PLN,FY27-Q1,0.006307,0.003927,0.001301,0.001079\r
Aug-26,ING-2006-PL04-KG-N30-PLN,FY27-Q2,0.005149,0.002133,0.000982,0.002033\r
Aug-26,ING-2006-PL04-KG-N30-PLN,FY27-Q3,-0.003548,0.001194,0.001116,-0.005858\r
Aug-26,ING-2006-PL04-KG-N30-PLN,FY27-Q4,0.007463,0.002283,0.0014,0.003779\r
Oct-26,ING-2006-PL04-KG-N30-PLN,FY25-Q2,0.003243,0.006,0.001073,-0.00383\r
Oct-26,ING-2006-PL04-KG-N30-PLN,FY25-Q3,0.005548,0.00294,0.001326,0.001282\r
Oct-26,ING-2006-PL04-KG-N30-PLN,FY25-Q4,0.00292,0.002913,0.001284,-0.001277\r
Oct-26,ING-2006-PL04-KG-N30-PLN,FY26-Q1,0.005397,0.005769,0.000899,-0.001271\r
Oct-26,ING-2006-PL04-KG-N30-PLN,FY26-Q2,0.005285,0.002829,0.00118,0.001277\r
Oct-26,ING-2006-PL04-KG-N30-PLN,FY26-Q3,0.005505,0.005607,0.001169,-0.001271\r
Oct-26,ING-2006-PL04-KG-N30-PLN,FY26-Q4,0.004584,0.002154,0.001224,0.001206\r
Oct-26,ING-2006-PL04-KG-N30-PLN,FY27-Q1,0.002468,0.00117,0.001249,4.9e-05\r
Oct-26,ING-2006-PL04-KG-N30-PLN,FY27-Q2,0.004591,0.005376,0.001068,-0.001853\r
Oct-26,ING-2006-PL04-KG-N30-PLN,FY27-Q3,0.000464,0.003582,0.00077,-0.003888\r
Oct-26,ING-2006-PL04-KG-N30-PLN,FY27-Q4,0.002842,0.001248,0.00114,0.000453\r
Nov-25,FP-4001-MX06-TH-N60-USD,FY25-Q2,-0.023234,0.000823,0.001877,-0.025935\r
Nov-25,FP-4001-MX06-TH-N60-USD,FY25-Q3,-0.038899,-0.026213,0.001212,-0.013898\r
Nov-25,FP-4001-MX06-TH-N60-USD,FY25-Q4,0.008332,0.013706,0.001343,-0.006716\r
Nov-25,FP-4001-MX06-TH-N60-USD,FY26-Q1,0.026484,0.031555,0.001483,-0.006554\r
Nov-25,FP-4001-MX06-TH-N60-USD,FY26-Q2,0.042142,0.012449,0.001109,0.028584\r
Nov-25,FP-4001-MX06-TH-N60-USD,FY26-Q3,-0.012666,-0.007062,0.001541,-0.007146\r
Nov-25,FP-4001-MX06-TH-N60-USD,FY26-Q4,0.032316,0.028141,0.00202,0.002155\r
Nov-25,FP-4001-MX06-TH-N60-USD,FY27-Q1,0.016212,0.01582,0.001438,-0.001046\r
Nov-25,FP-4001-MX06-TH-N60-USD,FY27-Q2,0.015732,0.013376,0.001154,0.001202\r
Nov-25,FP-4001-MX06-TH-N60-USD,FY27-Q3,0.010108,0.001839,0.001944,0.006325\r
Nov-25,FP-4001-MX06-TH-N60-USD,FY27-Q4,0.024049,0.017053,0.001659,0.005338\r
Feb-26,FP-4001-MX06-TH-N60-USD,FY25-Q2,-0.023504,0.000823,0.001607,-0.025935\r
Feb-26,FP-4001-MX06-TH-N60-USD,FY25-Q3,-0.038826,-0.026213,0.001285,-0.013898\r
Feb-26,FP-4001-MX06-TH-N60-USD,FY25-Q4,0.006613,0.013706,0.001092,-0.008185\r
Feb-26,FP-4001-MX06-TH-N60-USD,FY26-Q1,0.025333,0.029221,0.001274,-0.005162\r
Feb-26,FP-4001-MX06-TH-N60-USD,FY26-Q2,0.020664,0.010141,0.001634,0.008889\r
Feb-26,FP-4001-MX06-TH-N60-USD,FY26-Q3,-0.004074,-0.01045,0.001102,0.005274\r
Feb-26,FP-4001-MX06-TH-N60-USD,FY26-Q4,0.033079,0.026225,0.001418,0.005436\r
Feb-26,FP-4001-MX06-TH-N60-USD,FY27-Q1,0.008527,0.015825,0.001301,-0.008598\r
Feb-26,FP-4001-MX06-TH-N60-USD,FY27-Q2,0.010827,0.006514,0.00161,0.002703\r
Feb-26,FP-4001-MX06-TH-N60-USD,FY27-Q3,0.014598,0.004684,0.001322,0.008591\r
Feb-26,FP-4001-MX06-TH-N60-USD,FY27-Q4,0.020209,0.009212,0.001739,0.009259\r
Aug-26,FP-4001-MX06-TH-N60-USD,FY25-Q2,-0.023946,0.000823,0.001166,-0.025935\r
Aug-26,FP-4001-MX06-TH-N60-USD,FY25-Q3,-0.038554,-0.026213,0.001557,-0.013898\r
Aug-26,FP-4001-MX06-TH-N60-USD,FY25-Q4,0.006945,0.013706,0.001425,-0.008185\r
Aug-26,FP-4001-MX06-TH-N60-USD,FY26-Q1,0.030419,0.029221,0.001683,-0.000484\r
Aug-26,FP-4001-MX06-TH-N60-USD,FY26-Q2,0.025831,0.009406,0.001523,0.014902\r
Aug-26,FP-4001-MX06-TH-N60-USD,FY26-Q3,-0.014547,-0.011559,0.002137,-0.005125\r
Aug-26,FP-4001-MX06-TH-N60-USD,FY26-Q4,0.031438,0.022345,0.00182,0.007273\r
Aug-26,FP-4001-MX06-TH-N60-USD,FY27-Q1,0.02315,0.014916,0.001439,0.006795\r
Aug-26,FP-4001-MX06-TH-N60-USD,FY27-Q2,0.011948,0.007404,0.001224,0.003321\r
Aug-26,FP-4001-MX06-TH-N60-USD,FY27-Q3,-0.000981,-0.002817,0.001916,-7.9e-05\r
Aug-26,FP-4001-MX06-TH-N60-USD,FY27-Q4,0.007733,0.006575,0.001518,-0.00036\r
Oct-26,FP-4001-MX06-TH-N60-USD,FY25-Q2,-0.023787,0.000823,0.001325,-0.025935\r
Oct-26,FP-4001-MX06-TH-N60-USD,FY25-Q3,-0.038727,-0.026213,0.001384,-0.013898\r
Oct-26,FP-4001-MX06-TH-N60-USD,FY25-Q4,0.007401,0.013706,0.00188,-0.008185\r
Oct-26,FP-4001-MX06-TH-N60-USD,FY26-Q1,0.030391,0.029221,0.001654,-0.000484\r
Oct-26,FP-4001-MX06-TH-N60-USD,FY26-Q2,0.025409,0.009406,0.001102,0.014902\r
Oct-26,FP-4001-MX06-TH-N60-USD,FY26-Q3,-0.013743,-0.011559,0.001932,-0.004115\r
Oct-26,FP-4001-MX06-TH-N60-USD,FY26-Q4,0.029825,0.023615,0.001688,0.004522\r
Oct-26,FP-4001-MX06-TH-N60-USD,FY27-Q1,0.009106,0.008663,0.001894,-0.001451\r
Oct-26,FP-4001-MX06-TH-N60-USD,FY27-Q2,0.007017,0.002234,0.00105,0.003733\r
Oct-26,FP-4001-MX06-TH-N60-USD,FY27-Q3,0.007269,-0.004216,0.001402,0.010083\r
Oct-26,FP-4001-MX06-TH-N60-USD,FY27-Q4,-0.00226,0.00085,0.001602,-0.004711\r
Nov-25,FP-4001-TR05-TH-N60-TRY,FY25-Q2,0.073219,0.000823,0.00984,0.062555\r
Nov-25,FP-4001-TR05-TH-N60-TRY,FY25-Q3,0.011207,-0.026213,0.008552,0.028868\r
Nov-25,FP-4001-TR05-TH-N60-TRY,FY25-Q4,0.047288,0.013706,0.008443,0.02514\r
Nov-25,FP-4001-TR05-TH-N60-TRY,FY26-Q1,0.061044,0.031555,0.006686,0.022802\r
Nov-25,FP-4001-TR05-TH-N60-TRY,FY26-Q2,0.043503,0.012449,0.009497,0.021557\r
Nov-25,FP-4001-TR05-TH-N60-TRY,FY26-Q3,0.032397,-0.007062,0.009739,0.029719\r
Nov-25,FP-4001-TR05-TH-N60-TRY,FY26-Q4,0.066038,0.028141,0.006085,0.031812\r
Nov-25,FP-4001-TR05-TH-N60-TRY,FY27-Q1,0.039973,0.01582,0.008751,0.015402\r
Nov-25,FP-4001-TR05-TH-N60-TRY,FY27-Q2,0.050037,0.013376,0.009484,0.027176\r
Nov-25,FP-4001-TR05-TH-N60-TRY,FY27-Q3,0.020928,0.001839,0.007239,0.011849\r
Nov-25,FP-4001-TR05-TH-N60-TRY,FY27-Q4,0.048735,0.017053,0.007644,0.024038\r
Feb-26,FP-4001-TR05-TH-N60-TRY,FY25-Q2,0.071293,0.000823,0.007915,0.062555\r
Feb-26,FP-4001-TR05-TH-N60-TRY,FY25-Q3,0.011405,-0.026213,0.00875,0.028868\r
Feb-26,FP-4001-TR05-TH-N60-TRY,FY25-Q4,0.049889,0.013706,0.007748,0.028436\r
Feb-26,FP-4001-TR05-TH-N60-TRY,FY26-Q1,0.046135,0.029221,0.005891,0.011022\r
Feb-26,FP-4001-TR05-TH-N60-TRY,FY26-Q2,0.042794,0.010141,0.008653,0.024\r
Feb-26,FP-4001-TR05-TH-N60-TRY,FY26-Q3,0.023989,-0.01045,0.00956,0.024878\r
Feb-26,FP-4001-TR05-TH-N60-TRY,FY26-Q4,0.06532,0.026225,0.007048,0.032047\r
Feb-26,FP-4001-TR05-TH-N60-TRY,FY27-Q1,0.045051,0.015825,0.006896,0.02233\r
Feb-26,FP-4001-TR05-TH-N60-TRY,FY27-Q2,0.027479,0.006514,0.007345,0.01362\r
Feb-26,FP-4001-TR05-TH-N60-TRY,FY27-Q3,0.042771,0.004684,0.008564,0.029524\r
Feb-26,FP-4001-TR05-TH-N60-TRY,FY27-Q4,0.043179,0.009212,0.009816,0.024151\r
Aug-26,FP-4001-TR05-TH-N60-TRY,FY25-Q2,0.071676,0.000823,0.008298,0.062555\r
Aug-26,FP-4001-TR05-TH-N60-TRY,FY25-Q3,0.013072,-0.026213,0.010418,0.028868\r
Aug-26,FP-4001-TR05-TH-N60-TRY,FY25-Q4,0.048935,0.013706,0.006793,0.028436\r
Aug-26,FP-4001-TR05-TH-N60-TRY,FY26-Q1,0.051078,0.029221,0.005935,0.015922\r
Aug-26,FP-4001-TR05-TH-N60-TRY,FY26-Q2,0.045986,0.009406,0.009011,0.027568\r
Aug-26,FP-4001-TR05-TH-N60-TRY,FY26-Q3,0.016232,-0.011559,0.008932,0.01886\r
Aug-26,FP-4001-TR05-TH-N60-TRY,FY26-Q4,0.063994,0.022345,0.007134,0.034515\r
Aug-26,FP-4001-TR05-TH-N60-TRY,FY27-Q1,0.053082,0.014916,0.009165,0.029001\r
Aug-26,FP-4001-TR05-TH-N60-TRY,FY27-Q2,0.042105,0.007404,0.008918,0.025782\r
Aug-26,FP-4001-TR05-TH-N60-TRY,FY27-Q3,0.018157,-0.002817,0.007931,0.013043\r
Aug-26,FP-4001-TR05-TH-N60-TRY,FY27-Q4,0.033576,0.006575,0.007307,0.019693\r
Oct-26,FP-4001-TR05-TH-N60-TRY,FY25-Q2,0.072548,0.000823,0.00917,0.062555\r
Oct-26,FP-4001-TR05-TH-N60-TRY,FY25-Q3,0.009221,-0.026213,0.006567,0.028868\r
Oct-26,FP-4001-TR05-TH-N60-TRY,FY25-Q4,0.049396,0.013706,0.007255,0.028436\r
Oct-26,FP-4001-TR05-TH-N60-TRY,FY26-Q1,0.050276,0.029221,0.005133,0.015922\r
Oct-26,FP-4001-TR05-TH-N60-TRY,FY26-Q2,0.046577,0.009406,0.009603,0.027568\r
Oct-26,FP-4001-TR05-TH-N60-TRY,FY26-Q3,0.018192,-0.011559,0.006365,0.023387\r
Oct-26,FP-4001-TR05-TH-N60-TRY,FY26-Q4,0.054981,0.023615,0.005804,0.025562\r
Oct-26,FP-4001-TR05-TH-N60-TRY,FY27-Q1,0.047296,0.008663,0.006354,0.032279\r
Oct-26,FP-4001-TR05-TH-N60-TRY,FY27-Q2,0.026243,0.002234,0.00692,0.017089\r
Oct-26,FP-4001-TR05-TH-N60-TRY,FY27-Q3,0.035432,-0.004216,0.010137,0.029511\r
Oct-26,FP-4001-TR05-TH-N60-TRY,FY27-Q4,0.014706,0.00085,0.00675,0.007106\r
Nov-25,FP-4001-NL02-TH-N60-EUR,FY25-Q2,-0.022062,0.000823,0.000771,-0.023656\r
Nov-25,FP-4001-NL02-TH-N60-EUR,FY25-Q3,-0.043915,-0.026213,0.000837,-0.018539\r
Nov-25,FP-4001-NL02-TH-N60-EUR,FY25-Q4,0.018687,0.013706,0.000692,0.004289\r
Nov-25,FP-4001-NL02-TH-N60-EUR,FY26-Q1,0.021912,0.031555,0.000819,-0.010462\r
Nov-25,FP-4001-NL02-TH-N60-EUR,FY26-Q2,0.020064,0.012449,0.000605,0.007011\r
Nov-25,FP-4001-NL02-TH-N60-EUR,FY26-Q3,-0.00521,-0.007062,0.000473,0.001379\r
Nov-25,FP-4001-NL02-TH-N60-EUR,FY26-Q4,0.034998,0.028141,0.000637,0.006219\r
Nov-25,FP-4001-NL02-TH-N60-EUR,FY27-Q1,0.019134,0.01582,0.000669,0.002645\r
Nov-25,FP-4001-NL02-TH-N60-EUR,FY27-Q2,0.013609,0.013376,0.000592,-0.00036\r
Nov-25,FP-4001-NL02-TH-N60-EUR,FY27-Q3,-6.8e-05,0.001839,0.00083,-0.002738\r
Nov-25,FP-4001-NL02-TH-N60-EUR,FY27-Q4,0.016457,0.017053,0.000611,-0.001207\r
Feb-26,FP-4001-NL02-TH-N60-EUR,FY25-Q2,-0.022023,0.000823,0.00081,-0.023656\r
Feb-26,FP-4001-NL02-TH-N60-EUR,FY25-Q3,-0.044244,-0.026213,0.000509,-0.018539\r
Feb-26,FP-4001-NL02-TH-N60-EUR,FY25-Q4,0.015556,0.013706,0.000571,0.001279\r
Feb-26,FP-4001-NL02-TH-N60-EUR,FY26-Q1,0.025108,0.029221,0.000608,-0.004721\r
Feb-26,FP-4001-NL02-TH-N60-EUR,FY26-Q2,0.006751,0.010141,0.000592,-0.003982\r
Feb-26,FP-4001-NL02-TH-N60-EUR,FY26-Q3,-0.002962,-0.01045,0.000476,0.007011\r
Feb-26,FP-4001-NL02-TH-N60-EUR,FY26-Q4,0.030853,0.026225,0.000474,0.004154\r
Feb-26,FP-4001-NL02-TH-N60-EUR,FY27-Q1,0.013025,0.015825,0.000821,-0.003621\r
Feb-26,FP-4001-NL02-TH-N60-EUR,FY27-Q2,0.00831,0.006514,0.000707,0.001088\r
Feb-26,FP-4001-NL02-TH-N60-EUR,FY27-Q3,0.010381,0.004684,0.00059,0.005107\r
Feb-26,FP-4001-NL02-TH-N60-EUR,FY27-Q4,0.010609,0.009212,0.000629,0.000768\r
Aug-26,FP-4001-NL02-TH-N60-EUR,FY25-Q2,-0.022333,0.000823,0.0005,-0.023656\r
Aug-26,FP-4001-NL02-TH-N60-EUR,FY25-Q3,-0.044046,-0.026213,0.000707,-0.018539\r
Aug-26,FP-4001-NL02-TH-N60-EUR,FY25-Q4,0.015646,0.013706,0.000661,0.001279\r
Aug-26,FP-4001-NL02-TH-N60-EUR,FY26-Q1,0.023546,0.029221,0.000705,-0.00638\r
Aug-26,FP-4001-NL02-TH-N60-EUR,FY26-Q2,0.013923,0.009406,0.000644,0.003873\r
Aug-26,FP-4001-NL02-TH-N60-EUR,FY26-Q3,-0.011417,-0.011559,0.0006,-0.000457\r
Aug-26,FP-4001-NL02-TH-N60-EUR,FY26-Q4,0.033129,0.022345,0.000818,0.009966\r
Aug-26,FP-4001-NL02-TH-N60-EUR,FY27-Q1,0.015468,0.014916,0.000665,-0.000112\r
Aug-26,FP-4001-NL02-TH-N60-EUR,FY27-Q2,0.014014,0.007404,0.000448,0.006163\r
Aug-26,FP-4001-NL02-TH-N60-EUR,FY27-Q3,-0.002913,-0.002817,0.000739,-0.000834\r
Aug-26,FP-4001-NL02-TH-N60-EUR,FY27-Q4,0.008197,0.006575,0.000747,0.000875\r
Oct-26,FP-4001-NL02-TH-N60-EUR,FY25-Q2,-0.022136,0.000823,0.000697,-0.023656\r
Oct-26,FP-4001-NL02-TH-N60-EUR,FY25-Q3,-0.044106,-0.026213,0.000647,-0.018539\r
Oct-26,FP-4001-NL02-TH-N60-EUR,FY25-Q4,0.015725,0.013706,0.00074,0.001279\r
Oct-26,FP-4001-NL02-TH-N60-EUR,FY26-Q1,0.02344,0.029221,0.0006,-0.00638\r
Oct-26,FP-4001-NL02-TH-N60-EUR,FY26-Q2,0.014059,0.009406,0.00078,0.003873\r
Oct-26,FP-4001-NL02-TH-N60-EUR,FY26-Q3,-0.009074,-0.011559,0.000562,0.001923\r
Oct-26,FP-4001-NL02-TH-N60-EUR,FY26-Q4,0.028405,0.023615,0.000717,0.004073\r
Oct-26,FP-4001-NL02-TH-N60-EUR,FY27-Q1,0.011086,0.008663,0.000627,0.001795\r
Oct-26,FP-4001-NL02-TH-N60-EUR,FY27-Q2,0.001014,0.002234,0.000579,-0.001799\r
Oct-26,FP-4001-NL02-TH-N60-EUR,FY27-Q3,0.005857,-0.004216,0.000815,0.009258\r
Oct-26,FP-4001-NL02-TH-N60-EUR,FY27-Q4,-0.004525,0.00085,0.000545,-0.00592\r
Nov-25,FP-4002-DE01-TH-N90-EUR,FY25-Q2,-0.019218,0.006081,0.000507,-0.025807\r
Nov-25,FP-4002-DE01-TH-N90-EUR,FY25-Q3,-0.031331,-0.011953,0.000847,-0.020225\r
Nov-25,FP-4002-DE01-TH-N90-EUR,FY25-Q4,-0.019552,-0.024926,0.000694,0.004679\r
Nov-25,FP-4002-DE01-TH-N90-EUR,FY26-Q1,-0.032864,-0.022291,0.00084,-0.011413\r
Nov-25,FP-4002-DE01-TH-N90-EUR,FY26-Q2,0.001049,-0.007246,0.000646,0.007648\r
Nov-25,FP-4002-DE01-TH-N90-EUR,FY26-Q3,0.009658,0.007467,0.000688,0.001504\r
Nov-25,FP-4002-DE01-TH-N90-EUR,FY26-Q4,0.011645,0.004262,0.000598,0.006785\r
Nov-25,FP-4002-DE01-TH-N90-EUR,FY27-Q1,0.00272,-0.000743,0.000578,0.002885\r
Nov-25,FP-4002-DE01-TH-N90-EUR,FY27-Q2,0.002274,0.001987,0.00068,-0.000392\r
Nov-25,FP-4002-DE01-TH-N90-EUR,FY27-Q3,-0.007046,-0.004621,0.000562,-0.002987\r
Nov-25,FP-4002-DE01-TH-N90-EUR,FY27-Q4,-0.003826,-0.003149,0.00064,-0.001316\r
Feb-26,FP-4002-DE01-TH-N90-EUR,FY25-Q2,-0.018925,0.006081,0.000801,-0.025807\r
Feb-26,FP-4002-DE01-TH-N90-EUR,FY25-Q3,-0.031644,-0.011953,0.000534,-0.020225\r
Feb-26,FP-4002-DE01-TH-N90-EUR,FY25-Q4,-0.022895,-0.024926,0.000635,0.001395\r
Feb-26,FP-4002-DE01-TH-N90-EUR,FY26-Q1,-0.026865,-0.022291,0.000575,-0.00515\r
Feb-26,FP-4002-DE01-TH-N90-EUR,FY26-Q2,-0.006816,-0.002894,0.000422,-0.004344\r
Feb-26,FP-4002-DE01-TH-N90-EUR,FY26-Q3,0.017935,0.009515,0.000772,0.007649\r
Feb-26,FP-4002-DE01-TH-N90-EUR,FY26-Q4,0.024212,0.019049,0.000631,0.004532\r
Feb-26,FP-4002-DE01-TH-N90-EUR,FY27-Q1,0.011324,0.014523,0.000752,-0.00395\r
Feb-26,FP-4002-DE01-TH-N90-EUR,FY27-Q2,0.007923,0.006066,0.000669,0.001187\r
Feb-26,FP-4002-DE01-TH-N90-EUR,FY27-Q3,0.015936,0.0096,0.000764,0.005572\r
Feb-26,FP-4002-DE01-TH-N90-EUR,FY27-Q4,0.005454,0.003947,0.00067,0.000838\r
Aug-26,FP-4002-DE01-TH-N90-EUR,FY25-Q2,-0.019158,0.006081,0.000567,-0.025807\r
Aug-26,FP-4002-DE01-TH-N90-EUR,FY25-Q3,-0.031427,-0.011953,0.00075,-0.020225\r
Aug-26,FP-4002-DE01-TH-N90-EUR,FY25-Q4,-0.022914,-0.024926,0.000616,0.001395\r
Aug-26,FP-4002-DE01-TH-N90-EUR,FY26-Q1,-0.028592,-0.022291,0.000659,-0.00696\r
Aug-26,FP-4002-DE01-TH-N90-EUR,FY26-Q2,0.002077,-0.002894,0.000745,0.004225\r
Aug-26,FP-4002-DE01-TH-N90-EUR,FY26-Q3,0.011854,0.011632,0.000721,-0.000499\r
Aug-26,FP-4002-DE01-TH-N90-EUR,FY26-Q4,0.025739,0.014263,0.000604,0.010872\r
Aug-26,FP-4002-DE01-TH-N90-EUR,FY27-Q1,0.009773,0.009311,0.000584,-0.000123\r
Aug-26,FP-4002-DE01-TH-N90-EUR,FY27-Q2,0.003337,-0.003943,0.000558,0.006723\r
Aug-26,FP-4002-DE01-TH-N90-EUR,FY27-Q3,0.003899,0.004094,0.000715,-0.00091\r
Aug-26,FP-4002-DE01-TH-N90-EUR,FY27-Q4,4.1e-05,-0.001465,0.000552,0.000954\r
Oct-26,FP-4002-DE01-TH-N90-EUR,FY25-Q2,-0.019139,0.006081,0.000586,-0.025807\r
Oct-26,FP-4002-DE01-TH-N90-EUR,FY25-Q3,-0.031441,-0.011953,0.000737,-0.020225\r
Oct-26,FP-4002-DE01-TH-N90-EUR,FY25-Q4,-0.022985,-0.024926,0.000545,0.001395\r
Oct-26,FP-4002-DE01-TH-N90-EUR,FY26-Q1,-0.028621,-0.022291,0.00063,-0.00696\r
Oct-26,FP-4002-DE01-TH-N90-EUR,FY26-Q2,0.002061,-0.002894,0.00073,0.004225\r
Oct-26,FP-4002-DE01-TH-N90-EUR,FY26-Q3,0.014417,0.011632,0.000687,0.002098\r
Oct-26,FP-4002-DE01-TH-N90-EUR,FY26-Q4,0.019386,0.014263,0.00068,0.004443\r
Oct-26,FP-4002-DE01-TH-N90-EUR,FY27-Q1,0.014448,0.011801,0.000688,0.001958\r
Oct-26,FP-4002-DE01-TH-N90-EUR,FY27-Q2,0.01324,0.014618,0.000584,-0.001962\r
Oct-26,FP-4002-DE01-TH-N90-EUR,FY27-Q3,0.02487,0.014199,0.000571,0.010099\r
Oct-26,FP-4002-DE01-TH-N90-EUR,FY27-Q4,0.0101,0.015981,0.000577,-0.006458\r
Nov-25,FP-4002-PL04-TH-N60-PLN,FY25-Q2,-0.025714,0.006081,0.001342,-0.033137\r
Nov-25,FP-4002-PL04-TH-N60-PLN,FY25-Q3,-0.028588,-0.011953,0.001112,-0.017747\r
Nov-25,FP-4002-PL04-TH-N60-PLN,FY25-Q4,-0.020131,-0.024926,0.001142,0.003653\r
Nov-25,FP-4002-PL04-TH-N60-PLN,FY26-Q1,-0.038347,-0.022291,0.001375,-0.017432\r
Nov-25,FP-4002-PL04-TH-N60-PLN,FY26-Q2,0.011248,-0.007246,0.001064,0.01743\r
Nov-25,FP-4002-PL04-TH-N60-PLN,FY26-Q3,0.009595,0.007467,0.001251,0.000877\r
Nov-25,FP-4002-PL04-TH-N60-PLN,FY26-Q4,-0.001354,0.004262,0.001256,-0.006871\r
Nov-25,FP-4002-PL04-TH-N60-PLN,FY27-Q1,0.007556,-0.000743,0.00135,0.006949\r
Nov-25,FP-4002-PL04-TH-N60-PLN,FY27-Q2,-3e-05,0.001987,0.000839,-0.002856\r
Nov-25,FP-4002-PL04-TH-N60-PLN,FY27-Q3,-0.009319,-0.004621,0.001399,-0.006097\r
Nov-25,FP-4002-PL04-TH-N60-PLN,FY27-Q4,-0.009522,-0.003149,0.001268,-0.007641\r
Feb-26,FP-4002-PL04-TH-N60-PLN,FY25-Q2,-0.025852,0.006081,0.001204,-0.033137\r
Feb-26,FP-4002-PL04-TH-N60-PLN,FY25-Q3,-0.028813,-0.011953,0.000887,-0.017747\r
Feb-26,FP-4002-PL04-TH-N60-PLN,FY25-Q4,-0.025111,-0.024926,0.000978,-0.001164\r
Feb-26,FP-4002-PL04-TH-N60-PLN,FY26-Q1,-0.034188,-0.022291,0.001124,-0.013021\r
Feb-26,FP-4002-PL04-TH-N60-PLN,FY26-Q2,-0.000307,-0.002894,0.000844,0.001742\r
Feb-26,FP-4002-PL04-TH-N60-PLN,FY26-Q3,0.017613,0.009515,0.001204,0.006894\r
Feb-26,FP-4002-PL04-TH-N60-PLN,FY26-Q4,0.022518,0.019049,0.001024,0.002445\r
Feb-26,FP-4002-PL04-TH-N60-PLN,FY27-Q1,0.008314,0.014523,0.001596,-0.007804\r
Feb-26,FP-4002-PL04-TH-N60-PLN,FY27-Q2,0.005372,0.006066,0.000986,-0.001681\r
Feb-26,FP-4002-PL04-TH-N60-PLN,FY27-Q3,0.023978,0.0096,0.000918,0.01346\r
Feb-26,FP-4002-PL04-TH-N60-PLN,FY27-Q4,0.002285,0.003947,0.001083,-0.002745\r
Aug-26,FP-4002-PL04-TH-N60-PLN,FY25-Q2,-0.025797,0.006081,0.001259,-0.033137\r
Aug-26,FP-4002-PL04-TH-N60-PLN,FY25-Q3,-0.028576,-0.011953,0.001124,-0.017747\r
Aug-26,FP-4002-PL04-TH-N60-PLN,FY25-Q4,-0.024811,-0.024926,0.001278,-0.001164\r
Aug-26,FP-4002-PL04-TH-N60-PLN,FY26-Q1,-0.030324,-0.022291,0.00144,-0.009473\r
Aug-26,FP-4002-PL04-TH-N60-PLN,FY26-Q2,0.005156,-0.002894,0.001253,0.006797\r
Aug-26,FP-4002-PL04-TH-N60-PLN,FY26-Q3,0.01141,0.011632,0.000983,-0.001204\r
Aug-26,FP-4002-PL04-TH-N60-PLN,FY26-Q4,0.018114,0.014263,0.001323,0.002528\r
Aug-26,FP-4002-PL04-TH-N60-PLN,FY27-Q1,0.012647,0.009311,0.001301,0.002035\r
Aug-26,FP-4002-PL04-TH-N60-PLN,FY27-Q2,0.007874,-0.003943,0.000982,0.010835\r
Aug-26,FP-4002-PL04-TH-N60-PLN,FY27-Q3,-0.007398,0.004094,0.001116,-0.012608\r
Aug-26,FP-4002-PL04-TH-N60-PLN,FY27-Q4,0.00846,-0.001465,0.0014,0.008525\r
Oct-26,FP-4002-PL04-TH-N60-PLN,FY25-Q2,-0.025983,0.006081,0.001073,-0.033137\r
Oct-26,FP-4002-PL04-TH-N60-PLN,FY25-Q3,-0.028374,-0.011953,0.001326,-0.017747\r
Oct-26,FP-4002-PL04-TH-N60-PLN,FY25-Q4,-0.024806,-0.024926,0.001284,-0.001164\r
Oct-26,FP-4002-PL04-TH-N60-PLN,FY26-Q1,-0.030865,-0.022291,0.000899,-0.009473\r
Oct-26,FP-4002-PL04-TH-N60-PLN,FY26-Q2,0.005083,-0.002894,0.00118,0.006797\r
Oct-26,FP-4002-PL04-TH-N60-PLN,FY26-Q3,0.012347,0.011632,0.001169,-0.000453\r
Oct-26,FP-4002-PL04-TH-N60-PLN,FY26-Q4,0.02236,0.014263,0.001224,0.006874\r
Oct-26,FP-4002-PL04-TH-N60-PLN,FY27-Q1,0.015107,0.011801,0.001249,0.002057\r
Oct-26,FP-4002-PL04-TH-N60-PLN,FY27-Q2,0.01003,0.014618,0.001068,-0.005657\r
Oct-26,FP-4002-PL04-TH-N60-PLN,FY27-Q3,0.017163,0.014199,0.00077,0.002193\r
Oct-26,FP-4002-PL04-TH-N60-PLN,FY27-Q4,0.01156,0.015981,0.00114,-0.005561\r
Nov-25,FP-4002-MX06-TH-N60-MXN,FY25-Q2,-0.020334,0.006081,0.001877,-0.028292\r
Nov-25,FP-4002-MX06-TH-N60-MXN,FY25-Q3,-0.025902,-0.011953,0.001212,-0.015161\r
Nov-25,FP-4002-MX06-TH-N60-MXN,FY25-Q4,-0.03091,-0.024926,0.001343,-0.007327\r
Nov-25,FP-4002-MX06-TH-N60-MXN,FY26-Q1,-0.027959,-0.022291,0.001483,-0.00715\r
Nov-25,FP-4002-MX06-TH-N60-MXN,FY26-Q2,0.025046,-0.007246,0.001109,0.031183\r
Nov-25,FP-4002-MX06-TH-N60-MXN,FY26-Q3,0.001213,0.007467,0.001541,-0.007795\r
Nov-25,FP-4002-MX06-TH-N60-MXN,FY26-Q4,0.008632,0.004262,0.00202,0.002351\r
Nov-25,FP-4002-MX06-TH-N60-MXN,FY27-Q1,-0.000446,-0.000743,0.001438,-0.001141\r
Nov-25,FP-4002-MX06-TH-N60-MXN,FY27-Q2,0.004452,0.001987,0.001154,0.001311\r
Nov-25,FP-4002-MX06-TH-N60-MXN,FY27-Q3,0.004223,-0.004621,0.001944,0.0069\r
Nov-25,FP-4002-MX06-TH-N60-MXN,FY27-Q4,0.004333,-0.003149,0.001659,0.005823\r
Feb-26,FP-4002-MX06-TH-N60-MXN,FY25-Q2,-0.020604,0.006081,0.001607,-0.028292\r
Feb-26,FP-4002-MX06-TH-N60-MXN,FY25-Q3,-0.025829,-0.011953,0.001285,-0.015161\r
Feb-26,FP-4002-MX06-TH-N60-MXN,FY25-Q4,-0.032763,-0.024926,0.001092,-0.008929\r
Feb-26,FP-4002-MX06-TH-N60-MXN,FY26-Q1,-0.026648,-0.022291,0.001274,-0.005631\r
Feb-26,FP-4002-MX06-TH-N60-MXN,FY26-Q2,0.008437,-0.002894,0.001634,0.009698\r
Feb-26,FP-4002-MX06-TH-N60-MXN,FY26-Q3,0.01637,0.009515,0.001102,0.005753\r
Feb-26,FP-4002-MX06-TH-N60-MXN,FY26-Q4,0.026398,0.019049,0.001418,0.00593\r
Feb-26,FP-4002-MX06-TH-N60-MXN,FY27-Q1,0.006443,0.014523,0.001301,-0.00938\r
Feb-26,FP-4002-MX06-TH-N60-MXN,FY27-Q2,0.010625,0.006066,0.00161,0.002949\r
Feb-26,FP-4002-MX06-TH-N60-MXN,FY27-Q3,0.020295,0.0096,0.001322,0.009373\r
Feb-26,FP-4002-MX06-TH-N60-MXN,FY27-Q4,0.015786,0.003947,0.001739,0.0101\r
Aug-26,FP-4002-MX06-TH-N60-MXN,FY25-Q2,-0.021045,0.006081,0.001166,-0.028292\r
Aug-26,FP-4002-MX06-TH-N60-MXN,FY25-Q3,-0.025557,-0.011953,0.001557,-0.015161\r
Aug-26,FP-4002-MX06-TH-N60-MXN,FY25-Q4,-0.03243,-0.024926,0.001425,-0.008929\r
Aug-26,FP-4002-MX06-TH-N60-MXN,FY26-Q1,-0.021137,-0.022291,0.001683,-0.000528\r
Aug-26,FP-4002-MX06-TH-N60-MXN,FY26-Q2,0.014886,-0.002894,0.001523,0.016257\r
Aug-26,FP-4002-MX06-TH-N60-MXN,FY26-Q3,0.008178,0.011632,0.002137,-0.005591\r
Aug-26,FP-4002-MX06-TH-N60-MXN,FY26-Q4,0.024017,0.014263,0.00182,0.007934\r
Aug-26,FP-4002-MX06-TH-N60-MXN,FY27-Q1,0.018163,0.009311,0.001439,0.007413\r
Aug-26,FP-4002-MX06-TH-N60-MXN,FY27-Q2,0.000903,-0.003943,0.001224,0.003622\r
Aug-26,FP-4002-MX06-TH-N60-MXN,FY27-Q3,0.005923,0.004094,0.001916,-8.6e-05\r
Aug-26,FP-4002-MX06-TH-N60-MXN,FY27-Q4,-0.000341,-0.001465,0.001518,-0.000393\r
Oct-26,FP-4002-MX06-TH-N60-MXN,FY25-Q2,-0.020887,0.006081,0.001325,-0.028292\r
Oct-26,FP-4002-MX06-TH-N60-MXN,FY25-Q3,-0.02573,-0.011953,0.001384,-0.015161\r
Oct-26,FP-4002-MX06-TH-N60-MXN,FY25-Q4,-0.031975,-0.024926,0.00188,-0.008929\r
Oct-26,FP-4002-MX06-TH-N60-MXN,FY26-Q1,-0.021165,-0.022291,0.001654,-0.000528\r
Oct-26,FP-4002-MX06-TH-N60-MXN,FY26-Q2,0.014464,-0.002894,0.001102,0.016257\r
Oct-26,FP-4002-MX06-TH-N60-MXN,FY26-Q3,0.009074,0.011632,0.001932,-0.00449\r
Oct-26,FP-4002-MX06-TH-N60-MXN,FY26-Q4,0.020883,0.014263,0.001688,0.004933\r
Oct-26,FP-4002-MX06-TH-N60-MXN,FY27-Q1,0.012113,0.011801,0.001894,-0.001583\r
Oct-26,FP-4002-MX06-TH-N60-MXN,FY27-Q2,0.019741,0.014618,0.00105,0.004072\r
Oct-26,FP-4002-MX06-TH-N60-MXN,FY27-Q3,0.026601,0.014199,0.001402,0.011\r
Oct-26,FP-4002-MX06-TH-N60-MXN,FY27-Q4,0.012443,0.015981,0.001602,-0.005139\r
Nov-25,FP-4002-GB03-TH-N60-GBP,FY25-Q2,-0.014376,0.006081,0.000483,-0.02094\r
Nov-25,FP-4002-GB03-TH-N60-GBP,FY25-Q3,-0.021682,-0.011953,0.0005,-0.010229\r
Nov-25,FP-4002-GB03-TH-N60-GBP,FY25-Q4,-0.029557,-0.024926,0.00084,-0.005471\r
Nov-25,FP-4002-GB03-TH-N60-GBP,FY26-Q1,-0.02264,-0.022291,0.000678,-0.001027\r
Nov-25,FP-4002-GB03-TH-N60-GBP,FY26-Q2,0.004613,-0.007246,0.00064,0.011219\r
Nov-25,FP-4002-GB03-TH-N60-GBP,FY26-Q3,0.019714,0.007467,0.000679,0.011568\r
Nov-25,FP-4002-GB03-TH-N60-GBP,FY26-Q4,0.005992,0.004262,0.000735,0.000995\r
Nov-25,FP-4002-GB03-TH-N60-GBP,FY27-Q1,0.007779,-0.000743,0.00054,0.007982\r
Nov-25,FP-4002-GB03-TH-N60-GBP,FY27-Q2,-0.009765,0.001987,0.000605,-0.012356\r
Nov-25,FP-4002-GB03-TH-N60-GBP,FY27-Q3,-0.002893,-0.004621,0.000448,0.00128\r
Nov-25,FP-4002-GB03-TH-N60-GBP,FY27-Q4,-0.000687,-0.003149,0.000572,0.00189\r
Feb-26,FP-4002-GB03-TH-N60-GBP,FY25-Q2,-0.01419,0.006081,0.000669,-0.02094\r
Feb-26,FP-4002-GB03-TH-N60-GBP,FY25-Q3,-0.021735,-0.011953,0.000446,-0.010229\r
Feb-26,FP-4002-GB03-TH-N60-GBP,FY25-Q4,-0.027199,-0.024926,0.000451,-0.002724\r
Feb-26,FP-4002-GB03-TH-N60-GBP,FY26-Q1,-0.019426,-0.022291,0.000429,0.002436\r
Feb-26,FP-4002-GB03-TH-N60-GBP,FY26-Q2,-0.002387,-0.002894,0.000649,-0.000142\r
Feb-26,FP-4002-GB03-TH-N60-GBP,FY26-Q3,0.02454,0.009515,0.000441,0.014584\r
Feb-26,FP-4002-GB03-TH-N60-GBP,FY26-Q4,0.01371,0.019049,0.000716,-0.006056\r
Feb-26,FP-4002-GB03-TH-N60-GBP,FY27-Q1,0.015388,0.014523,0.000733,0.000132\r
Feb-26,FP-4002-GB03-TH-N60-GBP,FY27-Q2,0.003839,0.006066,0.000611,-0.002838\r
Feb-26,FP-4002-GB03-TH-N60-GBP,FY27-Q3,0.019409,0.0096,0.000498,0.009311\r
Feb-26,FP-4002-GB03-TH-N60-GBP,FY27-Q4,0.008104,0.003947,0.000663,0.003495\r
Aug-26,FP-4002-GB03-TH-N60-GBP,FY25-Q2,-0.014236,0.006081,0.000623,-0.02094\r
Aug-26,FP-4002-GB03-TH-N60-GBP,FY25-Q3,-0.021521,-0.011953,0.000661,-0.010229\r
Aug-26,FP-4002-GB03-TH-N60-GBP,FY25-Q4,-0.027039,-0.024926,0.000611,-0.002724\r
Aug-26,FP-4002-GB03-TH-N60-GBP,FY26-Q1,-0.02034,-0.022291,0.000675,0.001277\r
Aug-26,FP-4002-GB03-TH-N60-GBP,FY26-Q2,-0.001374,-0.002894,0.000425,0.001095\r
Aug-26,FP-4002-GB03-TH-N60-GBP,FY26-Q3,0.021246,0.011632,0.000578,0.009036\r
Aug-26,FP-4002-GB03-TH-N60-GBP,FY26-Q4,0.022807,0.014263,0.000679,0.007865\r
Aug-26,FP-4002-GB03-TH-N60-GBP,FY27-Q1,0.0099,0.009311,0.000668,-7.9e-05\r
Aug-26,FP-4002-GB03-TH-N60-GBP,FY27-Q2,-0.00392,-0.003943,0.000675,-0.000651\r
Aug-26,FP-4002-GB03-TH-N60-GBP,FY27-Q3,0.006794,0.004094,0.000695,0.002006\r
Aug-26,FP-4002-GB03-TH-N60-GBP,FY27-Q4,0.00363,-0.001465,0.00047,0.004625\r
Oct-26,FP-4002-GB03-TH-N60-GBP,FY25-Q2,-0.01419,0.006081,0.000669,-0.02094\r
Oct-26,FP-4002-GB03-TH-N60-GBP,FY25-Q3,-0.021741,-0.011953,0.000441,-0.010229\r
Oct-26,FP-4002-GB03-TH-N60-GBP,FY25-Q4,-0.026978,-0.024926,0.000672,-0.002724\r
Oct-26,FP-4002-GB03-TH-N60-GBP,FY26-Q1,-0.020494,-0.022291,0.00052,0.001277\r
Oct-26,FP-4002-GB03-TH-N60-GBP,FY26-Q2,-0.000936,-0.002894,0.000863,0.001095\r
Oct-26,FP-4002-GB03-TH-N60-GBP,FY26-Q3,0.023009,0.011632,0.000843,0.010534\r
Oct-26,FP-4002-GB03-TH-N60-GBP,FY26-Q4,0.020993,0.014263,0.000863,0.005866\r
Oct-26,FP-4002-GB03-TH-N60-GBP,FY27-Q1,0.007228,0.011801,0.000609,-0.005182\r
Oct-26,FP-4002-GB03-TH-N60-GBP,FY27-Q2,0.020745,0.014618,0.000482,0.005645\r
Oct-26,FP-4002-GB03-TH-N60-GBP,FY27-Q3,0.015911,0.014199,0.000529,0.001182\r
Oct-26,FP-4002-GB03-TH-N60-GBP,FY27-Q4,0.011176,0.015981,0.000585,-0.00539\r
Nov-25,PKG-5009-NL02-TH-N30-EUR,FY25-Q2,-0.004,0.0,0.0,0.0\r
Nov-25,PKG-5009-NL02-TH-N30-EUR,FY25-Q3,-0.00404,0.0,0.0,0.0\r
Nov-25,PKG-5009-NL02-TH-N30-EUR,FY25-Q4,-0.00396,0.0,0.0,0.0\r
Nov-25,PKG-5009-NL02-TH-N30-EUR,FY26-Q1,0.002001,0.0,0.0,0.0\r
Nov-25,PKG-5009-NL02-TH-N30-EUR,FY26-Q2,0.003981,0.0,0.0,0.0\r
Nov-25,PKG-5009-NL02-TH-N30-EUR,FY26-Q3,0.00394,0.0,0.0,0.0\r
Nov-25,PKG-5009-NL02-TH-N30-EUR,FY26-Q4,0.003901,0.0,0.0,0.0\r
Nov-25,PKG-5009-NL02-TH-N30-EUR,FY27-Q1,0.001931,0.0,0.0,0.0\r
Nov-25,PKG-5009-NL02-TH-N30-EUR,FY27-Q2,0.003843,0.0,0.0,0.0\r
Nov-25,PKG-5009-NL02-TH-N30-EUR,FY27-Q3,0.003805,0.0,0.0,0.0\r
Nov-25,PKG-5009-NL02-TH-N30-EUR,FY27-Q4,0.003768,0.0,0.0,0.0\r
Feb-26,PKG-5009-NL02-TH-N30-EUR,FY25-Q2,-0.004,0.0,0.0,0.0\r
Feb-26,PKG-5009-NL02-TH-N30-EUR,FY25-Q3,-0.00404,0.0,0.0,0.0\r
Feb-26,PKG-5009-NL02-TH-N30-EUR,FY25-Q4,-0.004082,0.0,0.0,0.0\r
Feb-26,PKG-5009-NL02-TH-N30-EUR,FY26-Q1,0.002122,0.0,0.0,0.0\r
Feb-26,PKG-5009-NL02-TH-N30-EUR,FY26-Q2,0.004223,0.0,0.0,0.0\r
Feb-26,PKG-5009-NL02-TH-N30-EUR,FY26-Q3,0.00418,0.0,0.0,0.0\r
Feb-26,PKG-5009-NL02-TH-N30-EUR,FY26-Q4,0.004138,0.0,0.0,0.0\r
Feb-26,PKG-5009-NL02-TH-N30-EUR,FY27-Q1,0.002049,0.0,0.0,0.0\r
Feb-26,PKG-5009-NL02-TH-N30-EUR,FY27-Q2,0.004077,0.0,0.0,0.0\r
Feb-26,PKG-5009-NL02-TH-N30-EUR,FY27-Q3,0.004037,0.0,0.0,0.0\r
Feb-26,PKG-5009-NL02-TH-N30-EUR,FY27-Q4,0.003998,0.0,0.0,0.0\r
Aug-26,PKG-5009-NL02-TH-N30-EUR,FY25-Q2,-0.004,0.0,0.0,0.0\r
Aug-26,PKG-5009-NL02-TH-N30-EUR,FY25-Q3,-0.00404,0.0,0.0,0.0\r
Aug-26,PKG-5009-NL02-TH-N30-EUR,FY25-Q4,-0.004082,0.0,0.0,0.0\r
Aug-26,PKG-5009-NL02-TH-N30-EUR,FY26-Q1,0.002062,0.0,0.0,0.0\r
Aug-26,PKG-5009-NL02-TH-N30-EUR,FY26-Q2,0.004103,0.0,0.0,0.0\r
Aug-26,PKG-5009-NL02-TH-N30-EUR,FY26-Q3,0.00415,0.0,0.0,0.0\r
Aug-26,PKG-5009-NL02-TH-N30-EUR,FY26-Q4,0.004108,0.0,0.0,0.0\r
Aug-26,PKG-5009-NL02-TH-N30-EUR,FY27-Q1,0.002034,0.0,0.0,0.0\r
Aug-26,PKG-5009-NL02-TH-N30-EUR,FY27-Q2,0.004047,0.0,0.0,0.0\r
Aug-26,PKG-5009-NL02-TH-N30-EUR,FY27-Q3,0.004008,0.0,0.0,0.0\r
Aug-26,PKG-5009-NL02-TH-N30-EUR,FY27-Q4,0.003969,0.0,0.0,0.0\r
Oct-26,PKG-5009-NL02-TH-N30-EUR,FY25-Q2,-0.004,0.0,0.0,0.0\r
Oct-26,PKG-5009-NL02-TH-N30-EUR,FY25-Q3,-0.00404,0.0,0.0,0.0\r
Oct-26,PKG-5009-NL02-TH-N30-EUR,FY25-Q4,-0.004082,0.0,0.0,0.0\r
Oct-26,PKG-5009-NL02-TH-N30-EUR,FY26-Q1,0.002062,0.0,0.0,0.0\r
Oct-26,PKG-5009-NL02-TH-N30-EUR,FY26-Q2,0.004103,0.0,0.0,0.0\r
Oct-26,PKG-5009-NL02-TH-N30-EUR,FY26-Q3,0.004061,0.0,0.0,0.0\r
Oct-26,PKG-5009-NL02-TH-N30-EUR,FY26-Q4,0.003981,0.0,0.0,0.0\r
Oct-26,PKG-5009-NL02-TH-N30-EUR,FY27-Q1,0.001971,0.0,0.0,0.0\r
Oct-26,PKG-5009-NL02-TH-N30-EUR,FY27-Q2,0.003922,0.0,0.0,0.0\r
Oct-26,PKG-5009-NL02-TH-N30-EUR,FY27-Q3,0.003884,0.0,0.0,0.0\r
Oct-26,PKG-5009-NL02-TH-N30-EUR,FY27-Q4,0.003846,0.0,0.0,0.0\r
Nov-25,PKG-5005-TR05-TH-N30-TRY,FY25-Q2,0.070076,0.003367,0.00984,0.056869\r
Nov-25,PKG-5005-TR05-TH-N30-TRY,FY25-Q3,0.026435,-0.008361,0.008552,0.026244\r
Nov-25,PKG-5005-TR05-TH-N30-TRY,FY25-Q4,0.021547,-0.009751,0.008443,0.022854\r
Nov-25,PKG-5005-TR05-TH-N30-TRY,FY26-Q1,0.019938,-0.007478,0.006686,0.020729\r
Nov-25,PKG-5005-TR05-TH-N30-TRY,FY26-Q2,0.031538,0.002444,0.009497,0.019597\r
Nov-25,PKG-5005-TR05-TH-N30-TRY,FY26-Q3,0.03907,0.002313,0.009739,0.027018\r
Nov-25,PKG-5005-TR05-TH-N30-TRY,FY26-Q4,0.03741,0.002405,0.006085,0.02892\r
Nov-25,PKG-5005-TR05-TH-N30-TRY,FY27-Q1,0.022267,-0.000485,0.008751,0.014002\r
Nov-25,PKG-5005-TR05-TH-N30-TRY,FY27-Q2,0.034868,0.000678,0.009484,0.024705\r
Nov-25,PKG-5005-TR05-TH-N30-TRY,FY27-Q3,0.01894,0.000929,0.007239,0.010772\r
Nov-25,PKG-5005-TR05-TH-N30-TRY,FY27-Q4,0.03161,0.002112,0.007644,0.021853\r
Feb-26,PKG-5005-TR05-TH-N30-TRY,FY25-Q2,0.068151,0.003367,0.007915,0.056869\r
Feb-26,PKG-5005-TR05-TH-N30-TRY,FY25-Q3,0.026633,-0.008361,0.00875,0.026244\r
Feb-26,PKG-5005-TR05-TH-N30-TRY,FY25-Q4,0.023848,-0.009751,0.007748,0.025851\r
Feb-26,PKG-5005-TR05-TH-N30-TRY,FY26-Q1,0.01013,-0.005782,0.005891,0.01002\r
Feb-26,PKG-5005-TR05-TH-N30-TRY,FY26-Q2,0.032631,0.00216,0.008653,0.021818\r
Feb-26,PKG-5005-TR05-TH-N30-TRY,FY26-Q3,0.035539,0.003362,0.00956,0.022617\r
Feb-26,PKG-5005-TR05-TH-N30-TRY,FY26-Q4,0.041376,0.005195,0.007048,0.029134\r
Feb-26,PKG-5005-TR05-TH-N30-TRY,FY27-Q1,0.026103,-0.001093,0.006896,0.0203\r
Feb-26,PKG-5005-TR05-TH-N30-TRY,FY27-Q2,0.020419,0.000692,0.007345,0.012382\r
Feb-26,PKG-5005-TR05-TH-N30-TRY,FY27-Q3,0.040595,0.005192,0.008564,0.02684\r
Feb-26,PKG-5005-TR05-TH-N30-TRY,FY27-Q4,0.030737,-0.001034,0.009816,0.021955\r
Aug-26,PKG-5005-TR05-TH-N30-TRY,FY25-Q2,0.068533,0.003367,0.008298,0.056869\r
Aug-26,PKG-5005-TR05-TH-N30-TRY,FY25-Q3,0.0283,-0.008361,0.010418,0.026244\r
Aug-26,PKG-5005-TR05-TH-N30-TRY,FY25-Q4,0.022893,-0.009751,0.006793,0.025851\r
Aug-26,PKG-5005-TR05-TH-N30-TRY,FY26-Q1,0.014628,-0.005782,0.005935,0.014474\r
Aug-26,PKG-5005-TR05-TH-N30-TRY,FY26-Q2,0.035711,0.001638,0.009011,0.025062\r
Aug-26,PKG-5005-TR05-TH-N30-TRY,FY26-Q3,0.031674,0.005597,0.008932,0.017146\r
Aug-26,PKG-5005-TR05-TH-N30-TRY,FY26-Q4,0.040812,0.002301,0.007134,0.031377\r
Aug-26,PKG-5005-TR05-TH-N30-TRY,FY27-Q1,0.039983,0.004454,0.009165,0.026365\r
Aug-26,PKG-5005-TR05-TH-N30-TRY,FY27-Q2,0.028629,-0.003728,0.008918,0.023439\r
Aug-26,PKG-5005-TR05-TH-N30-TRY,FY27-Q3,0.016597,-0.003191,0.007931,0.011857\r
Aug-26,PKG-5005-TR05-TH-N30-TRY,FY27-Q4,0.02375,-0.00146,0.007307,0.017903\r
Oct-26,PKG-5005-TR05-TH-N30-TRY,FY25-Q2,0.069405,0.003367,0.00917,0.056869\r
Oct-26,PKG-5005-TR05-TH-N30-TRY,FY25-Q3,0.024449,-0.008361,0.006567,0.026244\r
Oct-26,PKG-5005-TR05-TH-N30-TRY,FY25-Q4,0.023355,-0.009751,0.007255,0.025851\r
Oct-26,PKG-5005-TR05-TH-N30-TRY,FY26-Q1,0.013826,-0.005782,0.005133,0.014474\r
Oct-26,PKG-5005-TR05-TH-N30-TRY,FY26-Q2,0.036303,0.001638,0.009603,0.025062\r
Oct-26,PKG-5005-TR05-TH-N30-TRY,FY26-Q3,0.033223,0.005597,0.006365,0.021261\r
Oct-26,PKG-5005-TR05-TH-N30-TRY,FY26-Q4,0.033424,0.004382,0.005804,0.023239\r
Oct-26,PKG-5005-TR05-TH-N30-TRY,FY27-Q1,0.038266,0.002567,0.006354,0.029345\r
Oct-26,PKG-5005-TR05-TH-N30-TRY,FY27-Q2,0.020441,-0.002015,0.00692,0.015536\r
Oct-26,PKG-5005-TR05-TH-N30-TRY,FY27-Q3,0.038759,0.001794,0.010137,0.026829\r
Oct-26,PKG-5005-TR05-TH-N30-TRY,FY27-Q4,0.01172,-0.001489,0.00675,0.00646\r
Nov-25,PKG-5005-PL04-TH-N90-PLN,FY25-Q2,-0.022905,0.003367,0.001342,-0.027614\r
Nov-25,PKG-5005-PL04-TH-N90-PLN,FY25-Q3,-0.022038,-0.008361,0.001112,-0.014789\r
Nov-25,PKG-5005-PL04-TH-N90-PLN,FY25-Q4,-0.005564,-0.009751,0.001142,0.003044\r
Nov-25,PKG-5005-PL04-TH-N90-PLN,FY26-Q1,-0.020629,-0.007478,0.001375,-0.014526\r
Nov-25,PKG-5005-PL04-TH-N90-PLN,FY26-Q2,0.018033,0.002444,0.001064,0.014525\r
Nov-25,PKG-5005-PL04-TH-N90-PLN,FY26-Q3,0.004295,0.002313,0.001251,0.000731\r
Nov-25,PKG-5005-PL04-TH-N90-PLN,FY26-Q4,-0.002066,0.002405,0.001256,-0.005726\r
Nov-25,PKG-5005-PL04-TH-N90-PLN,FY27-Q1,0.006655,-0.000485,0.00135,0.005791\r
Nov-25,PKG-5005-PL04-TH-N90-PLN,FY27-Q2,-0.000863,0.000678,0.000839,-0.00238\r
Nov-25,PKG-5005-PL04-TH-N90-PLN,FY27-Q3,-0.002753,0.000929,0.001399,-0.00508\r
Nov-25,PKG-5005-PL04-TH-N90-PLN,FY27-Q4,-0.002987,0.002112,0.001268,-0.006367\r
Feb-26,PKG-5005-PL04-TH-N90-PLN,FY25-Q2,-0.023043,0.003367,0.001204,-0.027614\r
Feb-26,PKG-5005-PL04-TH-N90-PLN,FY25-Q3,-0.022264,-0.008361,0.000887,-0.014789\r
Feb-26,PKG-5005-PL04-TH-N90-PLN,FY25-Q4,-0.009742,-0.009751,0.000978,-0.00097\r
Feb-26,PKG-5005-PL04-TH-N90-PLN,FY26-Q1,-0.015508,-0.005782,0.001124,-0.010851\r
Feb-26,PKG-5005-PL04-TH-N90-PLN,FY26-Q2,0.004456,0.00216,0.000844,0.001452\r
Feb-26,PKG-5005-PL04-TH-N90-PLN,FY26-Q3,0.010312,0.003362,0.001204,0.005745\r
Feb-26,PKG-5005-PL04-TH-N90-PLN,FY26-Q4,0.008256,0.005195,0.001024,0.002037\r
Feb-26,PKG-5005-PL04-TH-N90-PLN,FY27-Q1,-0.006001,-0.001093,0.001596,-0.006503\r
Feb-26,PKG-5005-PL04-TH-N90-PLN,FY27-Q2,0.000278,0.000692,0.000986,-0.0014\r
Feb-26,PKG-5005-PL04-TH-N90-PLN,FY27-Q3,0.017326,0.005192,0.000918,0.011217\r
Feb-26,PKG-5005-PL04-TH-N90-PLN,FY27-Q4,-0.002238,-0.001034,0.001083,-0.002288\r
Aug-26,PKG-5005-PL04-TH-N90-PLN,FY25-Q2,-0.022988,0.003367,0.001259,-0.027614\r
Aug-26,PKG-5005-PL04-TH-N90-PLN,FY25-Q3,-0.022026,-0.008361,0.001124,-0.014789\r
Aug-26,PKG-5005-PL04-TH-N90-PLN,FY25-Q4,-0.009442,-0.009751,0.001278,-0.00097\r
Aug-26,PKG-5005-PL04-TH-N90-PLN,FY26-Q1,-0.012236,-0.005782,0.00144,-0.007894\r
Aug-26,PKG-5005-PL04-TH-N90-PLN,FY26-Q2,0.008555,0.001638,0.001253,0.005664\r
Aug-26,PKG-5005-PL04-TH-N90-PLN,FY26-Q3,0.005576,0.005597,0.000983,-0.001003\r
Aug-26,PKG-5005-PL04-TH-N90-PLN,FY26-Q4,0.00573,0.002301,0.001323,0.002106\r
Aug-26,PKG-5005-PL04-TH-N90-PLN,FY27-Q1,0.007451,0.004454,0.001301,0.001696\r
Aug-26,PKG-5005-PL04-TH-N90-PLN,FY27-Q2,0.006283,-0.003728,0.000982,0.009029\r
Aug-26,PKG-5005-PL04-TH-N90-PLN,FY27-Q3,-0.012582,-0.003191,0.001116,-0.010506\r
Aug-26,PKG-5005-PL04-TH-N90-PLN,FY27-Q4,0.007044,-0.00146,0.0014,0.007104\r
Oct-26,PKG-5005-PL04-TH-N90-PLN,FY25-Q2,-0.023174,0.003367,0.001073,-0.027614\r
Oct-26,PKG-5005-PL04-TH-N90-PLN,FY25-Q3,-0.021824,-0.008361,0.001326,-0.014789\r
Oct-26,PKG-5005-PL04-TH-N90-PLN,FY25-Q4,-0.009437,-0.009751,0.001284,-0.00097\r
Oct-26,PKG-5005-PL04-TH-N90-PLN,FY26-Q1,-0.012777,-0.005782,0.000899,-0.007894\r
Oct-26,PKG-5005-PL04-TH-N90-PLN,FY26-Q2,0.008482,0.001638,0.00118,0.005664\r
Oct-26,PKG-5005-PL04-TH-N90-PLN,FY26-Q3,0.006388,0.005597,0.001169,-0.000378\r
Oct-26,PKG-5005-PL04-TH-N90-PLN,FY26-Q4,0.011333,0.004382,0.001224,0.005728\r
Oct-26,PKG-5005-PL04-TH-N90-PLN,FY27-Q1,0.00553,0.002567,0.001249,0.001714\r
Oct-26,PKG-5005-PL04-TH-N90-PLN,FY27-Q2,-0.00566,-0.002015,0.001068,-0.004714\r
Oct-26,PKG-5005-PL04-TH-N90-PLN,FY27-Q3,0.004391,0.001794,0.00077,0.001828\r
Oct-26,PKG-5005-PL04-TH-N90-PLN,FY27-Q4,-0.004983,-0.001489,0.00114,-0.004634\r
Nov-25,PKG-5008-TR05-TH-N90-TRY,FY25-Q2,-0.004,0.0,0.0,0.0\r
Nov-25,PKG-5008-TR05-TH-N90-TRY,FY25-Q3,-0.00404,0.0,0.0,0.0\r
Nov-25,PKG-5008-TR05-TH-N90-TRY,FY25-Q4,-0.00396,0.0,0.0,0.0\r
Nov-25,PKG-5008-TR05-TH-N90-TRY,FY26-Q1,0.002001,0.0,0.0,0.0\r
Nov-25,PKG-5008-TR05-TH-N90-TRY,FY26-Q2,0.003981,0.0,0.0,0.0\r
Nov-25,PKG-5008-TR05-TH-N90-TRY,FY26-Q3,0.00394,0.0,0.0,0.0\r
Nov-25,PKG-5008-TR05-TH-N90-TRY,FY26-Q4,0.003901,0.0,0.0,0.0\r
Nov-25,PKG-5008-TR05-TH-N90-TRY,FY27-Q1,0.001931,0.0,0.0,0.0\r
Nov-25,PKG-5008-TR05-TH-N90-TRY,FY27-Q2,0.003843,0.0,0.0,0.0\r
Nov-25,PKG-5008-TR05-TH-N90-TRY,FY27-Q3,0.003805,0.0,0.0,0.0\r
Nov-25,PKG-5008-TR05-TH-N90-TRY,FY27-Q4,0.003768,0.0,0.0,0.0\r
Feb-26,PKG-5008-TR05-TH-N90-TRY,FY25-Q2,-0.004,0.0,0.0,0.0\r
Feb-26,PKG-5008-TR05-TH-N90-TRY,FY25-Q3,-0.00404,0.0,0.0,0.0\r
Feb-26,PKG-5008-TR05-TH-N90-TRY,FY25-Q4,-0.004082,0.0,0.0,0.0\r
Feb-26,PKG-5008-TR05-TH-N90-TRY,FY26-Q1,0.002122,0.0,0.0,0.0\r
Feb-26,PKG-5008-TR05-TH-N90-TRY,FY26-Q2,0.004223,0.0,0.0,0.0\r
Feb-26,PKG-5008-TR05-TH-N90-TRY,FY26-Q3,0.00418,0.0,0.0,0.0\r
Feb-26,PKG-5008-TR05-TH-N90-TRY,FY26-Q4,0.004138,0.0,0.0,0.0\r
Feb-26,PKG-5008-TR05-TH-N90-TRY,FY27-Q1,0.002049,0.0,0.0,0.0\r
Feb-26,PKG-5008-TR05-TH-N90-TRY,FY27-Q2,0.004077,0.0,0.0,0.0\r
Feb-26,PKG-5008-TR05-TH-N90-TRY,FY27-Q3,0.004037,0.0,0.0,0.0\r
Feb-26,PKG-5008-TR05-TH-N90-TRY,FY27-Q4,0.003998,0.0,0.0,0.0\r
Aug-26,PKG-5008-TR05-TH-N90-TRY,FY25-Q2,-0.004,0.0,0.0,0.0\r
Aug-26,PKG-5008-TR05-TH-N90-TRY,FY25-Q3,-0.00404,0.0,0.0,0.0\r
Aug-26,PKG-5008-TR05-TH-N90-TRY,FY25-Q4,-0.004082,0.0,0.0,0.0\r
Aug-26,PKG-5008-TR05-TH-N90-TRY,FY26-Q1,0.002062,0.0,0.0,0.0\r
Aug-26,PKG-5008-TR05-TH-N90-TRY,FY26-Q2,0.004103,0.0,0.0,0.0\r
Aug-26,PKG-5008-TR05-TH-N90-TRY,FY26-Q3,0.00415,0.0,0.0,0.0\r
Aug-26,PKG-5008-TR05-TH-N90-TRY,FY26-Q4,0.004108,0.0,0.0,0.0\r
Aug-26,PKG-5008-TR05-TH-N90-TRY,FY27-Q1,0.002034,0.0,0.0,0.0\r
Aug-26,PKG-5008-TR05-TH-N90-TRY,FY27-Q2,0.004047,0.0,0.0,0.0\r
Aug-26,PKG-5008-TR05-TH-N90-TRY,FY27-Q3,0.004008,0.0,0.0,0.0\r
Aug-26,PKG-5008-TR05-TH-N90-TRY,FY27-Q4,0.003969,0.0,0.0,0.0\r
Oct-26,PKG-5008-TR05-TH-N90-TRY,FY25-Q2,-0.004,0.0,0.0,0.0\r
Oct-26,PKG-5008-TR05-TH-N90-TRY,FY25-Q3,-0.00404,0.0,0.0,0.0\r
Oct-26,PKG-5008-TR05-TH-N90-TRY,FY25-Q4,-0.004082,0.0,0.0,0.0\r
Oct-26,PKG-5008-TR05-TH-N90-TRY,FY26-Q1,0.002062,0.0,0.0,0.0\r
Oct-26,PKG-5008-TR05-TH-N90-TRY,FY26-Q2,0.004103,0.0,0.0,0.0\r
Oct-26,PKG-5008-TR05-TH-N90-TRY,FY26-Q3,0.004061,0.0,0.0,0.0\r
Oct-26,PKG-5008-TR05-TH-N90-TRY,FY26-Q4,0.003981,0.0,0.0,0.0\r
Oct-26,PKG-5008-TR05-TH-N90-TRY,FY27-Q1,0.001971,0.0,0.0,0.0\r
Oct-26,PKG-5008-TR05-TH-N90-TRY,FY27-Q2,0.003922,0.0,0.0,0.0\r
Oct-26,PKG-5008-TR05-TH-N90-TRY,FY27-Q3,0.003884,0.0,0.0,0.0\r
Oct-26,PKG-5008-TR05-TH-N90-TRY,FY27-Q4,0.003846,0.0,0.0,0.0\r
`,x=`cycle,key,quarter,cpe_price_oc\r
Nov-25,PKG-1002-GB03-TH-N90-USD,FY25-Q4,32.774449\r
Nov-25,PKG-1002-GB03-TH-N90-USD,FY26-Q1,34.312615\r
Nov-25,PKG-1003-TR05-TH-N30-TRY,FY25-Q4,2053.205689\r
Nov-25,PKG-1003-TR05-TH-N30-TRY,FY26-Q1,2231.729074\r
Nov-25,PKG-1004-NL02-TH-N90-EUR,FY25-Q4,60.777129\r
Nov-25,PKG-1004-NL02-TH-N90-EUR,FY26-Q1,65.986078\r
Nov-25,PKG-1005-PL04-TH-N90-PLN,FY25-Q4,41.768419\r
Nov-25,PKG-1005-PL04-TH-N90-PLN,FY26-Q1,43.346403\r
Nov-25,PKG-1005-GB03-TH-N90-GBP,FY25-Q4,7.719138\r
Nov-25,PKG-1005-GB03-TH-N90-GBP,FY26-Q1,7.747004\r
Nov-25,ING-2001-NL02-KG-N60-EUR,FY25-Q4,0.501407\r
Nov-25,ING-2001-NL02-KG-N60-EUR,FY26-Q1,0.500727\r
Nov-25,ING-2002-TR05-KG-N60-TRY,FY25-Q4,26.582682\r
Nov-25,ING-2002-TR05-KG-N60-TRY,FY26-Q1,28.999821\r
Nov-25,ING-2003-NL02-KG-N60-EUR,FY25-Q4,2.084671\r
Nov-25,ING-2003-NL02-KG-N60-EUR,FY26-Q1,2.165659\r
Nov-25,ING-2003-TR05-KG-N60-USD,FY25-Q4,2.181032\r
Nov-25,ING-2003-TR05-KG-N60-USD,FY26-Q1,2.221762\r
Nov-25,ING-2004-GB03-KG-N90-GBP,FY25-Q4,1.340078\r
Nov-25,ING-2004-GB03-KG-N90-GBP,FY26-Q1,1.366628\r
Nov-25,ING-2006-PL04-KG-N30-PLN,FY25-Q4,0.798298\r
Nov-25,ING-2006-PL04-KG-N30-PLN,FY26-Q1,0.871599\r
Nov-25,ING-2007-GB03-KG-N90-GBP,FY25-Q4,30.686293\r
Nov-25,ING-2007-GB03-KG-N90-GBP,FY26-Q1,31.60068\r
Nov-25,FP-4001-MX06-TH-N60-USD,FY25-Q4,518.773866\r
Nov-25,FP-4001-MX06-TH-N60-USD,FY26-Q1,531.394707\r
Feb-26,PKG-1002-DE01-TH-N30-EUR,FY26-Q1,30.851665\r
Feb-26,PKG-1002-DE01-TH-N30-EUR,FY26-Q2,31.63652\r
Feb-26,PKG-1006-DE01-TH-N90-EUR,FY26-Q1,170.211169\r
Feb-26,PKG-1006-DE01-TH-N90-EUR,FY26-Q2,174.03668\r
Feb-26,PKG-1006-NL02-TH-N60-EUR,FY26-Q1,188.081173\r
Feb-26,PKG-1006-NL02-TH-N60-EUR,FY26-Q2,189.296836\r
Feb-26,PKG-1008-DE01-TH-N60-EUR,FY26-Q1,286.708719\r
Feb-26,PKG-1008-DE01-TH-N60-EUR,FY26-Q2,306.242742\r
Feb-26,ING-2006-NL02-KG-N90-EUR,FY26-Q1,0.176519\r
Feb-26,ING-2006-NL02-KG-N90-EUR,FY26-Q2,0.181601\r
Feb-26,ING-2007-NL02-KG-N90-EUR,FY26-Q1,44.550896\r
Feb-26,ING-2007-NL02-KG-N90-EUR,FY26-Q2,46.068989\r
Feb-26,FF-3001-PL04-L-N90-PLN,FY26-Q1,207.835016\r
Feb-26,FF-3001-PL04-L-N90-PLN,FY26-Q2,218.545974\r
Feb-26,FF-3001-GB03-L-N60-GBP,FY26-Q1,39.011459\r
Feb-26,FF-3001-GB03-L-N60-GBP,FY26-Q2,39.591191\r
Feb-26,FF-3002-GB03-L-N60-GBP,FY26-Q1,32.662123\r
Feb-26,FF-3002-GB03-L-N60-GBP,FY26-Q2,33.113122\r
Feb-26,FF-3002-MX06-L-N60-MXN,FY26-Q1,836.785368\r
Feb-26,FF-3002-MX06-L-N60-MXN,FY26-Q2,845.183983\r
Feb-26,FF-3003-NL02-KG-N30-EUR,FY26-Q1,2.725322\r
Feb-26,FF-3003-NL02-KG-N30-EUR,FY26-Q2,2.699496\r
Feb-26,FP-4002-MX06-TH-N60-MXN,FY26-Q1,7021.986\r
Feb-26,FP-4002-MX06-TH-N60-MXN,FY26-Q2,7245.146739\r
Feb-26,FP-4002-GB03-TH-N60-GBP,FY26-Q1,278.912023\r
Feb-26,FP-4002-GB03-TH-N60-GBP,FY26-Q2,284.248824\r
Aug-26,PKG-1001-TR05-TH-N60-TRY,FY26-Q3,5464.996113\r
Aug-26,PKG-1001-TR05-TH-N60-TRY,FY26-Q4,5830.089415\r
Aug-26,PKG-1002-DE01-TH-N30-EUR,FY26-Q3,32.262102\r
Aug-26,PKG-1002-DE01-TH-N30-EUR,FY26-Q4,31.440123\r
Aug-26,PKG-1004-PL04-TH-N30-PLN,FY26-Q3,277.235357\r
Aug-26,PKG-1004-PL04-TH-N30-PLN,FY26-Q4,275.195586\r
Aug-26,PKG-1006-GB03-TH-N90-GBP,FY26-Q3,182.425694\r
Aug-26,PKG-1006-GB03-TH-N90-GBP,FY26-Q4,186.618036\r
Aug-26,PKG-1009-PL04-TH-N30-PLN,FY26-Q3,28.360197\r
Aug-26,PKG-1009-PL04-TH-N30-PLN,FY26-Q4,27.159009\r
Aug-26,PKG-1009-TR05-TH-N90-TRY,FY26-Q3,332.549415\r
Aug-26,PKG-1009-TR05-TH-N90-TRY,FY26-Q4,355.788856\r
Aug-26,PKG-1010-GB03-EA-N30-GBP,FY26-Q3,1.633022\r
Aug-26,PKG-1010-GB03-EA-N30-GBP,FY26-Q4,1.638098\r
Aug-26,ING-2001-NL02-KG-N90-EUR,FY26-Q3,0.51965\r
Aug-26,ING-2001-NL02-KG-N90-EUR,FY26-Q4,0.557995\r
Aug-26,ING-2003-TR05-KG-N60-USD,FY26-Q3,2.10064\r
Aug-26,ING-2003-TR05-KG-N60-USD,FY26-Q4,2.130335\r
Aug-26,ING-2005-MX06-KG-N90-MXN,FY26-Q3,31.319672\r
Aug-26,ING-2005-MX06-KG-N90-MXN,FY26-Q4,29.791563\r
Aug-26,ING-2006-GB03-KG-N90-GBP,FY26-Q3,0.158303\r
Aug-26,ING-2006-GB03-KG-N90-GBP,FY26-Q4,0.155926\r
Aug-26,ING-2007-NL02-KG-N90-EUR,FY26-Q3,46.028412\r
Aug-26,ING-2007-NL02-KG-N90-EUR,FY26-Q4,47.107232\r
Aug-26,FF-3001-GB03-L-N60-GBP,FY26-Q3,40.251535\r
Aug-26,FF-3001-GB03-L-N60-GBP,FY26-Q4,39.501696\r
Oct-26,PKG-1001-GB03-TH-N90-GBP,FY26-Q4,83.38069\r
Oct-26,PKG-1001-GB03-TH-N90-GBP,FY27-Q1,85.236388\r
Oct-26,PKG-1002-GB03-TH-N90-USD,FY26-Q4,34.880205\r
Oct-26,PKG-1002-GB03-TH-N90-USD,FY27-Q1,35.104116\r
Oct-26,PKG-1006-DE01-TH-N90-EUR,FY26-Q4,180.137312\r
Oct-26,PKG-1006-DE01-TH-N90-EUR,FY27-Q1,182.835656\r
Oct-26,PKG-1008-DE01-TH-N60-EUR,FY26-Q4,304.797367\r
Oct-26,PKG-1008-DE01-TH-N60-EUR,FY27-Q1,311.456449\r
Oct-26,PKG-1010-PL04-EA-N30-PLN,FY26-Q4,6.754704\r
Oct-26,PKG-1010-PL04-EA-N30-PLN,FY27-Q1,6.709715\r
Oct-26,PKG-1010-GB03-EA-N30-GBP,FY26-Q4,1.561832\r
Oct-26,PKG-1010-GB03-EA-N30-GBP,FY27-Q1,1.636749\r
Oct-26,ING-2001-TR05-KG-N90-TRY,FY26-Q4,30.294344\r
Oct-26,ING-2001-TR05-KG-N90-TRY,FY27-Q1,31.883426\r
Oct-26,ING-2001-DE01-KG-N60-EUR,FY26-Q4,0.603865\r
Oct-26,ING-2001-DE01-KG-N60-EUR,FY27-Q1,0.623614\r
Oct-26,ING-2001-GB03-KG-N90-GBP,FY26-Q4,0.545946\r
Oct-26,ING-2001-GB03-KG-N90-GBP,FY27-Q1,0.546773\r
Oct-26,ING-2002-TR05-KG-N60-TRY,FY26-Q4,33.324273\r
Oct-26,ING-2002-TR05-KG-N60-TRY,FY27-Q1,35.429905\r
Oct-26,ING-2002-TR05-KG-N90-TRY,FY26-Q4,36.886596\r
Oct-26,ING-2002-TR05-KG-N90-TRY,FY27-Q1,38.770973\r
Oct-26,ING-2003-TR05-KG-N60-USD,FY26-Q4,2.12074\r
Oct-26,ING-2003-TR05-KG-N60-USD,FY27-Q1,2.161334\r
Oct-26,ING-2004-GB03-KG-N90-GBP,FY26-Q4,1.355515\r
Oct-26,ING-2004-GB03-KG-N90-GBP,FY27-Q1,1.429928\r
Oct-26,ING-2004-NL02-KG-N60-EUR,FY26-Q4,1.905589\r
Oct-26,ING-2004-NL02-KG-N60-EUR,FY27-Q1,1.901533\r
Oct-26,ING-2007-NL02-KG-N90-EUR,FY26-Q4,47.627975\r
Oct-26,ING-2007-NL02-KG-N90-EUR,FY27-Q1,47.833519\r
Oct-26,FP-4001-MX06-TH-N60-USD,FY26-Q4,534.894056\r
Oct-26,FP-4001-MX06-TH-N60-USD,FY27-Q1,560.586673\r
Oct-26,FP-4001-NL02-TH-N60-EUR,FY26-Q4,439.99521\r
Oct-26,FP-4001-NL02-TH-N60-EUR,FY27-Q1,464.082477\r
Oct-26,FP-4002-MX06-TH-N60-MXN,FY26-Q4,7403.251268\r
Oct-26,FP-4002-MX06-TH-N60-MXN,FY27-Q1,7427.557326\r
Oct-26,PKG-5009-NL02-TH-N30-EUR,FY26-Q4,6.468125\r
Oct-26,PKG-5009-NL02-TH-N30-EUR,FY27-Q1,6.539306\r
Oct-26,PKG-5005-PL04-TH-N90-PLN,FY26-Q4,47.813076\r
Oct-26,PKG-5005-PL04-TH-N90-PLN,FY27-Q1,48.528612\r
`,S=`currency,eu_segment\r
EUR,EU\r
USD,Non EU\r
GBP,EU\r
PLN,EU\r
TRY,Non EU\r
MXN,Non EU\r
`,C=`cycle,cycle_month,actualised_quarters,heavy,consider_gli_code_churn,snapshot_only,apply_price_validation,model_logic,segregation_cycle\r
Nov-25,2025-11,3,True,True,True,True,True,\r
Feb-26,2026-02,4,True,True,False,True,True,\r
Aug-26,2026-08,6,True,True,False,True,True,Feb-26\r
Oct-26,2026-10,7,True,True,False,True,True,Feb-26\r
`,w=`category,min_dev,max_dev\r
All,-0.15,0.15\r
`,T=`cycle,embedded_key,currency,quarter,exposure_pct\r
Nov-25,GB-CANS-MUC-CAN,USD,FY25-Q1,0.4198\r
Nov-25,GB-CANS-MUC-CAN,USD,FY25-Q2,0.4513\r
Nov-25,GB-CANS-MUC-CAN,USD,FY25-Q3,0.4451\r
Nov-25,GB-CANS-MUC-CAN,USD,FY25-Q4,0.4255\r
Nov-25,GB-CANS-MUC-CAN,USD,FY26-Q1,0.4358\r
Nov-25,GB-CANS-MUC-CAN,USD,FY26-Q2,0.4455\r
Nov-25,GB-CANS-MUC-CAN,USD,FY26-Q3,0.4314\r
Nov-25,GB-CANS-MUC-CAN,USD,FY26-Q4,0.4541\r
Nov-25,GB-CANS-MUC-CAN,USD,FY27-Q1,0.4279\r
Nov-25,GB-CANS-MUC-CAN,USD,FY27-Q2,0.4552\r
Nov-25,GB-CANS-MUC-CAN,USD,FY27-Q3,0.4245\r
Nov-25,GB-CANS-MUC-CAN,USD,FY27-Q4,0.4552\r
Nov-25,TR-CANS-MUC-CAN,USD,FY25-Q1,0.4575\r
Nov-25,TR-CANS-MUC-CAN,USD,FY25-Q2,0.4332\r
Nov-25,TR-CANS-MUC-CAN,USD,FY25-Q3,0.4429\r
Nov-25,TR-CANS-MUC-CAN,USD,FY25-Q4,0.4406\r
Nov-25,TR-CANS-MUC-CAN,USD,FY26-Q1,0.4486\r
Nov-25,TR-CANS-MUC-CAN,USD,FY26-Q2,0.4327\r
Nov-25,TR-CANS-MUC-CAN,USD,FY26-Q3,0.4343\r
Nov-25,TR-CANS-MUC-CAN,USD,FY26-Q4,0.4389\r
Nov-25,TR-CANS-MUC-CAN,USD,FY27-Q1,0.4198\r
Nov-25,TR-CANS-MUC-CAN,USD,FY27-Q2,0.4481\r
Nov-25,TR-CANS-MUC-CAN,USD,FY27-Q3,0.4259\r
Nov-25,TR-CANS-MUC-CAN,USD,FY27-Q4,0.4273\r
Nov-25,DE-CANS-MUC-CAN,USD,FY25-Q1,0.4344\r
Nov-25,DE-CANS-MUC-CAN,USD,FY25-Q2,0.4252\r
Nov-25,DE-CANS-MUC-CAN,USD,FY25-Q3,0.4485\r
Nov-25,DE-CANS-MUC-CAN,USD,FY25-Q4,0.4405\r
Nov-25,DE-CANS-MUC-CAN,USD,FY26-Q1,0.4596\r
Nov-25,DE-CANS-MUC-CAN,USD,FY26-Q2,0.4327\r
Nov-25,DE-CANS-MUC-CAN,USD,FY26-Q3,0.4307\r
Nov-25,DE-CANS-MUC-CAN,USD,FY26-Q4,0.42\r
Nov-25,DE-CANS-MUC-CAN,USD,FY27-Q1,0.4374\r
Nov-25,DE-CANS-MUC-CAN,USD,FY27-Q2,0.442\r
Nov-25,DE-CANS-MUC-CAN,USD,FY27-Q3,0.4182\r
Nov-25,DE-CANS-MUC-CAN,USD,FY27-Q4,0.454\r
Nov-25,PL-PET-MUC-PET,USD,FY25-Q1,0.4861\r
Nov-25,PL-PET-MUC-PET,USD,FY25-Q2,0.4652\r
Nov-25,PL-PET-MUC-PET,USD,FY25-Q3,0.4864\r
Nov-25,PL-PET-MUC-PET,USD,FY25-Q4,0.4855\r
Nov-25,PL-PET-MUC-PET,USD,FY26-Q1,0.4904\r
Nov-25,PL-PET-MUC-PET,USD,FY26-Q2,0.5003\r
Nov-25,PL-PET-MUC-PET,USD,FY26-Q3,0.4867\r
Nov-25,PL-PET-MUC-PET,USD,FY26-Q4,0.4694\r
Nov-25,PL-PET-MUC-PET,USD,FY27-Q1,0.4981\r
Nov-25,PL-PET-MUC-PET,USD,FY27-Q2,0.4569\r
Nov-25,PL-PET-MUC-PET,USD,FY27-Q3,0.5035\r
Nov-25,PL-PET-MUC-PET,USD,FY27-Q4,0.4738\r
Nov-25,TR-PET-MUC-PET,USD,FY25-Q1,0.4671\r
Nov-25,TR-PET-MUC-PET,USD,FY25-Q2,0.5004\r
Nov-25,TR-PET-MUC-PET,USD,FY25-Q3,0.4934\r
Nov-25,TR-PET-MUC-PET,USD,FY25-Q4,0.4575\r
Nov-25,TR-PET-MUC-PET,USD,FY26-Q1,0.4574\r
Nov-25,TR-PET-MUC-PET,USD,FY26-Q2,0.4731\r
Nov-25,TR-PET-MUC-PET,USD,FY26-Q3,0.4746\r
Nov-25,TR-PET-MUC-PET,USD,FY26-Q4,0.4961\r
Nov-25,TR-PET-MUC-PET,USD,FY27-Q1,0.4592\r
Nov-25,TR-PET-MUC-PET,USD,FY27-Q2,0.4763\r
Nov-25,TR-PET-MUC-PET,USD,FY27-Q3,0.4958\r
Nov-25,TR-PET-MUC-PET,USD,FY27-Q4,0.5003\r
Nov-25,NL-PET-MUC-PET,USD,FY25-Q1,0.4643\r
Nov-25,NL-PET-MUC-PET,USD,FY25-Q2,0.4618\r
Nov-25,NL-PET-MUC-PET,USD,FY25-Q3,0.4726\r
Nov-25,NL-PET-MUC-PET,USD,FY25-Q4,0.4598\r
Nov-25,NL-PET-MUC-PET,USD,FY26-Q1,0.5014\r
Nov-25,NL-PET-MUC-PET,USD,FY26-Q2,0.5026\r
Nov-25,NL-PET-MUC-PET,USD,FY26-Q3,0.4931\r
Nov-25,NL-PET-MUC-PET,USD,FY26-Q4,0.4867\r
Nov-25,NL-PET-MUC-PET,USD,FY27-Q1,0.4959\r
Nov-25,NL-PET-MUC-PET,USD,FY27-Q2,0.4711\r
Nov-25,NL-PET-MUC-PET,USD,FY27-Q3,0.4653\r
Nov-25,NL-PET-MUC-PET,USD,FY27-Q4,0.4809\r
Nov-25,MX-PET-MUC-PET,USD,FY25-Q1,0.4813\r
Nov-25,MX-PET-MUC-PET,USD,FY25-Q2,0.4753\r
Nov-25,MX-PET-MUC-PET,USD,FY25-Q3,0.4928\r
Nov-25,MX-PET-MUC-PET,USD,FY25-Q4,0.4724\r
Nov-25,MX-PET-MUC-PET,USD,FY26-Q1,0.4976\r
Nov-25,MX-PET-MUC-PET,USD,FY26-Q2,0.4962\r
Nov-25,MX-PET-MUC-PET,USD,FY26-Q3,0.487\r
Nov-25,MX-PET-MUC-PET,USD,FY26-Q4,0.4903\r
Nov-25,MX-PET-MUC-PET,USD,FY27-Q1,0.4754\r
Nov-25,MX-PET-MUC-PET,USD,FY27-Q2,0.4975\r
Nov-25,MX-PET-MUC-PET,USD,FY27-Q3,0.4826\r
Nov-25,MX-PET-MUC-PET,USD,FY27-Q4,0.4682\r
Nov-25,TR-CLOSURES-MUC-CLO,USD,FY25-Q1,0.3852\r
Nov-25,TR-CLOSURES-MUC-CLO,USD,FY25-Q2,0.3941\r
Nov-25,TR-CLOSURES-MUC-CLO,USD,FY25-Q3,0.3994\r
Nov-25,TR-CLOSURES-MUC-CLO,USD,FY25-Q4,0.3826\r
Nov-25,TR-CLOSURES-MUC-CLO,USD,FY26-Q1,0.392\r
Nov-25,TR-CLOSURES-MUC-CLO,USD,FY26-Q2,0.4109\r
Nov-25,TR-CLOSURES-MUC-CLO,USD,FY26-Q3,0.4004\r
Nov-25,TR-CLOSURES-MUC-CLO,USD,FY26-Q4,0.3977\r
Nov-25,TR-CLOSURES-MUC-CLO,USD,FY27-Q1,0.4058\r
Nov-25,TR-CLOSURES-MUC-CLO,USD,FY27-Q2,0.3981\r
Nov-25,TR-CLOSURES-MUC-CLO,USD,FY27-Q3,0.4072\r
Nov-25,TR-CLOSURES-MUC-CLO,USD,FY27-Q4,0.3877\r
Nov-25,PL-CLOSURES-MUC-CLO,USD,FY25-Q1,0.4065\r
Nov-25,PL-CLOSURES-MUC-CLO,USD,FY25-Q2,0.4072\r
Nov-25,PL-CLOSURES-MUC-CLO,USD,FY25-Q3,0.3891\r
Nov-25,PL-CLOSURES-MUC-CLO,USD,FY25-Q4,0.3841\r
Nov-25,PL-CLOSURES-MUC-CLO,USD,FY26-Q1,0.3956\r
Nov-25,PL-CLOSURES-MUC-CLO,USD,FY26-Q2,0.4103\r
Nov-25,PL-CLOSURES-MUC-CLO,USD,FY26-Q3,0.3983\r
Nov-25,PL-CLOSURES-MUC-CLO,USD,FY26-Q4,0.404\r
Nov-25,PL-CLOSURES-MUC-CLO,USD,FY27-Q1,0.3809\r
Nov-25,PL-CLOSURES-MUC-CLO,USD,FY27-Q2,0.4018\r
Nov-25,PL-CLOSURES-MUC-CLO,USD,FY27-Q3,0.3904\r
Nov-25,PL-CLOSURES-MUC-CLO,USD,FY27-Q4,0.4007\r
Nov-25,GB-CLOSURES-MUC-CLO,USD,FY25-Q1,0.4163\r
Nov-25,GB-CLOSURES-MUC-CLO,USD,FY25-Q2,0.4101\r
Nov-25,GB-CLOSURES-MUC-CLO,USD,FY25-Q3,0.4053\r
Nov-25,GB-CLOSURES-MUC-CLO,USD,FY25-Q4,0.4123\r
Nov-25,GB-CLOSURES-MUC-CLO,USD,FY26-Q1,0.3872\r
Nov-25,GB-CLOSURES-MUC-CLO,USD,FY26-Q2,0.4132\r
Nov-25,GB-CLOSURES-MUC-CLO,USD,FY26-Q3,0.3848\r
Nov-25,GB-CLOSURES-MUC-CLO,USD,FY26-Q4,0.3819\r
Nov-25,GB-CLOSURES-MUC-CLO,USD,FY27-Q1,0.4048\r
Nov-25,GB-CLOSURES-MUC-CLO,USD,FY27-Q2,0.3879\r
Nov-25,GB-CLOSURES-MUC-CLO,USD,FY27-Q3,0.3894\r
Nov-25,GB-CLOSURES-MUC-CLO,USD,FY27-Q4,0.4028\r
Nov-25,MX-SECONDAR-MUC-SEC,USD,FY25-Q1,0.4083\r
Nov-25,MX-SECONDAR-MUC-SEC,USD,FY25-Q2,0.4032\r
Nov-25,MX-SECONDAR-MUC-SEC,USD,FY25-Q3,0.3944\r
Nov-25,MX-SECONDAR-MUC-SEC,USD,FY25-Q4,0.4123\r
Nov-25,MX-SECONDAR-MUC-SEC,USD,FY26-Q1,0.3822\r
Nov-25,MX-SECONDAR-MUC-SEC,USD,FY26-Q2,0.4074\r
Nov-25,MX-SECONDAR-MUC-SEC,USD,FY26-Q3,0.4133\r
Nov-25,MX-SECONDAR-MUC-SEC,USD,FY26-Q4,0.3946\r
Nov-25,MX-SECONDAR-MUC-SEC,USD,FY27-Q1,0.3865\r
Nov-25,MX-SECONDAR-MUC-SEC,USD,FY27-Q2,0.3951\r
Nov-25,MX-SECONDAR-MUC-SEC,USD,FY27-Q3,0.404\r
Nov-25,MX-SECONDAR-MUC-SEC,USD,FY27-Q4,0.384\r
Nov-25,NL-SECONDAR-MUC-SEC,USD,FY25-Q1,0.3843\r
Nov-25,NL-SECONDAR-MUC-SEC,USD,FY25-Q2,0.3938\r
Nov-25,NL-SECONDAR-MUC-SEC,USD,FY25-Q3,0.4049\r
Nov-25,NL-SECONDAR-MUC-SEC,USD,FY25-Q4,0.3806\r
Nov-25,NL-SECONDAR-MUC-SEC,USD,FY26-Q1,0.4045\r
Nov-25,NL-SECONDAR-MUC-SEC,USD,FY26-Q2,0.406\r
Nov-25,NL-SECONDAR-MUC-SEC,USD,FY26-Q3,0.3873\r
Nov-25,NL-SECONDAR-MUC-SEC,USD,FY26-Q4,0.4079\r
Nov-25,NL-SECONDAR-MUC-SEC,USD,FY27-Q1,0.3837\r
Nov-25,NL-SECONDAR-MUC-SEC,USD,FY27-Q2,0.4069\r
Nov-25,NL-SECONDAR-MUC-SEC,USD,FY27-Q3,0.4036\r
Nov-25,NL-SECONDAR-MUC-SEC,USD,FY27-Q4,0.3905\r
Nov-25,TR-SECONDAR-MUC-SEC,USD,FY25-Q1,0.4041\r
Nov-25,TR-SECONDAR-MUC-SEC,USD,FY25-Q2,0.3935\r
Nov-25,TR-SECONDAR-MUC-SEC,USD,FY25-Q3,0.3924\r
Nov-25,TR-SECONDAR-MUC-SEC,USD,FY25-Q4,0.4128\r
Nov-25,TR-SECONDAR-MUC-SEC,USD,FY26-Q1,0.387\r
Nov-25,TR-SECONDAR-MUC-SEC,USD,FY26-Q2,0.4127\r
Nov-25,TR-SECONDAR-MUC-SEC,USD,FY26-Q3,0.3809\r
Nov-25,TR-SECONDAR-MUC-SEC,USD,FY26-Q4,0.3993\r
Nov-25,TR-SECONDAR-MUC-SEC,USD,FY27-Q1,0.4032\r
Nov-25,TR-SECONDAR-MUC-SEC,USD,FY27-Q2,0.4167\r
Nov-25,TR-SECONDAR-MUC-SEC,USD,FY27-Q3,0.4114\r
Nov-25,TR-SECONDAR-MUC-SEC,USD,FY27-Q4,0.413\r
Nov-25,TR-SWEETENE-MUC-SWE,USD,FY25-Q1,0.5619\r
Nov-25,TR-SWEETENE-MUC-SWE,USD,FY25-Q2,0.5771\r
Nov-25,TR-SWEETENE-MUC-SWE,USD,FY25-Q3,0.5352\r
Nov-25,TR-SWEETENE-MUC-SWE,USD,FY25-Q4,0.5659\r
Nov-25,TR-SWEETENE-MUC-SWE,USD,FY26-Q1,0.5628\r
Nov-25,TR-SWEETENE-MUC-SWE,USD,FY26-Q2,0.5675\r
Nov-25,TR-SWEETENE-MUC-SWE,USD,FY26-Q3,0.5798\r
Nov-25,TR-SWEETENE-MUC-SWE,USD,FY26-Q4,0.5771\r
Nov-25,TR-SWEETENE-MUC-SWE,USD,FY27-Q1,0.5386\r
Nov-25,TR-SWEETENE-MUC-SWE,USD,FY27-Q2,0.572\r
Nov-25,TR-SWEETENE-MUC-SWE,USD,FY27-Q3,0.5814\r
Nov-25,TR-SWEETENE-MUC-SWE,USD,FY27-Q4,0.553\r
Nov-25,NL-SWEETENE-MUC-SWE,USD,FY25-Q1,0.5864\r
Nov-25,NL-SWEETENE-MUC-SWE,USD,FY25-Q2,0.5619\r
Nov-25,NL-SWEETENE-MUC-SWE,USD,FY25-Q3,0.5639\r
Nov-25,NL-SWEETENE-MUC-SWE,USD,FY25-Q4,0.5402\r
Nov-25,NL-SWEETENE-MUC-SWE,USD,FY26-Q1,0.5428\r
Nov-25,NL-SWEETENE-MUC-SWE,USD,FY26-Q2,0.5476\r
Nov-25,NL-SWEETENE-MUC-SWE,USD,FY26-Q3,0.5634\r
Nov-25,NL-SWEETENE-MUC-SWE,USD,FY26-Q4,0.5656\r
Nov-25,NL-SWEETENE-MUC-SWE,USD,FY27-Q1,0.5825\r
Nov-25,NL-SWEETENE-MUC-SWE,USD,FY27-Q2,0.5638\r
Nov-25,NL-SWEETENE-MUC-SWE,USD,FY27-Q3,0.5875\r
Nov-25,NL-SWEETENE-MUC-SWE,USD,FY27-Q4,0.5633\r
Nov-25,DE-SWEETENE-MUC-SWE,USD,FY25-Q1,0.5384\r
Nov-25,DE-SWEETENE-MUC-SWE,USD,FY25-Q2,0.5862\r
Nov-25,DE-SWEETENE-MUC-SWE,USD,FY25-Q3,0.5748\r
Nov-25,DE-SWEETENE-MUC-SWE,USD,FY25-Q4,0.5375\r
Nov-25,DE-SWEETENE-MUC-SWE,USD,FY26-Q1,0.5584\r
Nov-25,DE-SWEETENE-MUC-SWE,USD,FY26-Q2,0.5491\r
Nov-25,DE-SWEETENE-MUC-SWE,USD,FY26-Q3,0.5694\r
Nov-25,DE-SWEETENE-MUC-SWE,USD,FY26-Q4,0.5805\r
Nov-25,DE-SWEETENE-MUC-SWE,USD,FY27-Q1,0.554\r
Nov-25,DE-SWEETENE-MUC-SWE,USD,FY27-Q2,0.5586\r
Nov-25,DE-SWEETENE-MUC-SWE,USD,FY27-Q3,0.5863\r
Nov-25,DE-SWEETENE-MUC-SWE,USD,FY27-Q4,0.5456\r
Nov-25,GB-SWEETENE-MUC-SWE,USD,FY25-Q1,0.5826\r
Nov-25,GB-SWEETENE-MUC-SWE,USD,FY25-Q2,0.5591\r
Nov-25,GB-SWEETENE-MUC-SWE,USD,FY25-Q3,0.558\r
Nov-25,GB-SWEETENE-MUC-SWE,USD,FY25-Q4,0.5789\r
Nov-25,GB-SWEETENE-MUC-SWE,USD,FY26-Q1,0.5535\r
Nov-25,GB-SWEETENE-MUC-SWE,USD,FY26-Q2,0.5866\r
Nov-25,GB-SWEETENE-MUC-SWE,USD,FY26-Q3,0.5844\r
Nov-25,GB-SWEETENE-MUC-SWE,USD,FY26-Q4,0.5717\r
Nov-25,GB-SWEETENE-MUC-SWE,USD,FY27-Q1,0.5344\r
Nov-25,GB-SWEETENE-MUC-SWE,USD,FY27-Q2,0.576\r
Nov-25,GB-SWEETENE-MUC-SWE,USD,FY27-Q3,0.5371\r
Nov-25,GB-SWEETENE-MUC-SWE,USD,FY27-Q4,0.5708\r
Nov-25,NL-JUICES-MUC-JUI,USD,FY25-Q1,0.6485\r
Nov-25,NL-JUICES-MUC-JUI,USD,FY25-Q2,0.6569\r
Nov-25,NL-JUICES-MUC-JUI,USD,FY25-Q3,0.6359\r
Nov-25,NL-JUICES-MUC-JUI,USD,FY25-Q4,0.6312\r
Nov-25,NL-JUICES-MUC-JUI,USD,FY26-Q1,0.659\r
Nov-25,NL-JUICES-MUC-JUI,USD,FY26-Q2,0.6666\r
Nov-25,NL-JUICES-MUC-JUI,USD,FY26-Q3,0.6219\r
Nov-25,NL-JUICES-MUC-JUI,USD,FY26-Q4,0.6206\r
Nov-25,NL-JUICES-MUC-JUI,USD,FY27-Q1,0.6583\r
Nov-25,NL-JUICES-MUC-JUI,USD,FY27-Q2,0.6127\r
Nov-25,NL-JUICES-MUC-JUI,USD,FY27-Q3,0.6405\r
Nov-25,NL-JUICES-MUC-JUI,USD,FY27-Q4,0.6272\r
Nov-25,TR-FP-4001-S011,USD,FY25-Q1,0.4529\r
Nov-25,TR-FP-4001-S011,USD,FY25-Q2,0.419\r
Nov-25,TR-FP-4001-S011,USD,FY25-Q3,0.4255\r
Nov-25,TR-FP-4001-S011,USD,FY25-Q4,0.4573\r
Nov-25,TR-FP-4001-S011,USD,FY26-Q1,0.4381\r
Nov-25,TR-FP-4001-S011,USD,FY26-Q2,0.4381\r
Nov-25,TR-FP-4001-S011,USD,FY26-Q3,0.421\r
Nov-25,TR-FP-4001-S011,USD,FY26-Q4,0.4507\r
Nov-25,TR-FP-4001-S011,USD,FY27-Q1,0.4332\r
Nov-25,TR-FP-4001-S011,USD,FY27-Q2,0.4368\r
Nov-25,TR-FP-4001-S011,USD,FY27-Q3,0.4429\r
Nov-25,TR-FP-4001-S011,USD,FY27-Q4,0.4519\r
Nov-25,NL-FP-4001-S015,USD,FY25-Q1,0.4527\r
Nov-25,NL-FP-4001-S015,USD,FY25-Q2,0.4183\r
Nov-25,NL-FP-4001-S015,USD,FY25-Q3,0.4407\r
Nov-25,NL-FP-4001-S015,USD,FY25-Q4,0.4524\r
Nov-25,NL-FP-4001-S015,USD,FY26-Q1,0.4374\r
Nov-25,NL-FP-4001-S015,USD,FY26-Q2,0.4335\r
Nov-25,NL-FP-4001-S015,USD,FY26-Q3,0.432\r
Nov-25,NL-FP-4001-S015,USD,FY26-Q4,0.4364\r
Nov-25,NL-FP-4001-S015,USD,FY27-Q1,0.4382\r
Nov-25,NL-FP-4001-S015,USD,FY27-Q2,0.4211\r
Nov-25,NL-FP-4001-S015,USD,FY27-Q3,0.4567\r
Nov-25,NL-FP-4001-S015,USD,FY27-Q4,0.4437\r
Nov-25,DE-FP-4002-S017,USD,FY25-Q1,0.491\r
Nov-25,DE-FP-4002-S017,USD,FY25-Q2,0.4583\r
Nov-25,DE-FP-4002-S017,USD,FY25-Q3,0.4596\r
Nov-25,DE-FP-4002-S017,USD,FY25-Q4,0.4838\r
Nov-25,DE-FP-4002-S017,USD,FY26-Q1,0.4817\r
Nov-25,DE-FP-4002-S017,USD,FY26-Q2,0.4635\r
Nov-25,DE-FP-4002-S017,USD,FY26-Q3,0.4873\r
Nov-25,DE-FP-4002-S017,USD,FY26-Q4,0.4797\r
Nov-25,DE-FP-4002-S017,USD,FY27-Q1,0.4889\r
Nov-25,DE-FP-4002-S017,USD,FY27-Q2,0.4951\r
Nov-25,DE-FP-4002-S017,USD,FY27-Q3,0.4574\r
Nov-25,DE-FP-4002-S017,USD,FY27-Q4,0.4611\r
Nov-25,PL-FP-4002-S011,USD,FY25-Q1,0.4845\r
Nov-25,PL-FP-4002-S011,USD,FY25-Q2,0.4887\r
Nov-25,PL-FP-4002-S011,USD,FY25-Q3,0.4673\r
Nov-25,PL-FP-4002-S011,USD,FY25-Q4,0.4871\r
Nov-25,PL-FP-4002-S011,USD,FY26-Q1,0.4655\r
Nov-25,PL-FP-4002-S011,USD,FY26-Q2,0.4749\r
Nov-25,PL-FP-4002-S011,USD,FY26-Q3,0.4608\r
Nov-25,PL-FP-4002-S011,USD,FY26-Q4,0.4931\r
Nov-25,PL-FP-4002-S011,USD,FY27-Q1,0.4913\r
Nov-25,PL-FP-4002-S011,USD,FY27-Q2,0.469\r
Nov-25,PL-FP-4002-S011,USD,FY27-Q3,0.4885\r
Nov-25,PL-FP-4002-S011,USD,FY27-Q4,0.4964\r
Nov-25,MX-FP-4002-S017,USD,FY25-Q1,0.5009\r
Nov-25,MX-FP-4002-S017,USD,FY25-Q2,0.4877\r
Nov-25,MX-FP-4002-S017,USD,FY25-Q3,0.4656\r
Nov-25,MX-FP-4002-S017,USD,FY25-Q4,0.4931\r
Nov-25,MX-FP-4002-S017,USD,FY26-Q1,0.4797\r
Nov-25,MX-FP-4002-S017,USD,FY26-Q2,0.4575\r
Nov-25,MX-FP-4002-S017,USD,FY26-Q3,0.4628\r
Nov-25,MX-FP-4002-S017,USD,FY26-Q4,0.4741\r
Nov-25,MX-FP-4002-S017,USD,FY27-Q1,0.4564\r
Nov-25,MX-FP-4002-S017,USD,FY27-Q2,0.4899\r
Nov-25,MX-FP-4002-S017,USD,FY27-Q3,0.4608\r
Nov-25,MX-FP-4002-S017,USD,FY27-Q4,0.5008\r
Nov-25,GB-FP-4002-S017,USD,FY25-Q1,0.4999\r
Nov-25,GB-FP-4002-S017,USD,FY25-Q2,0.497\r
Nov-25,GB-FP-4002-S017,USD,FY25-Q3,0.4739\r
Nov-25,GB-FP-4002-S017,USD,FY25-Q4,0.4635\r
Nov-25,GB-FP-4002-S017,USD,FY26-Q1,0.4671\r
Nov-25,GB-FP-4002-S017,USD,FY26-Q2,0.4993\r
Nov-25,GB-FP-4002-S017,USD,FY26-Q3,0.472\r
Nov-25,GB-FP-4002-S017,USD,FY26-Q4,0.4722\r
Nov-25,GB-FP-4002-S017,USD,FY27-Q1,0.4828\r
Nov-25,GB-FP-4002-S017,USD,FY27-Q2,0.4708\r
Nov-25,GB-FP-4002-S017,USD,FY27-Q3,0.4761\r
Nov-25,GB-FP-4002-S017,USD,FY27-Q4,0.4789\r
Feb-26,GB-CANS-MUC-CAN,USD,FY25-Q1,0.4533\r
Feb-26,GB-CANS-MUC-CAN,USD,FY25-Q2,0.439\r
Feb-26,GB-CANS-MUC-CAN,USD,FY25-Q3,0.4612\r
Feb-26,GB-CANS-MUC-CAN,USD,FY25-Q4,0.461\r
Feb-26,GB-CANS-MUC-CAN,USD,FY26-Q1,0.4225\r
Feb-26,GB-CANS-MUC-CAN,USD,FY26-Q2,0.4322\r
Feb-26,GB-CANS-MUC-CAN,USD,FY26-Q3,0.4281\r
Feb-26,GB-CANS-MUC-CAN,USD,FY26-Q4,0.428\r
Feb-26,GB-CANS-MUC-CAN,USD,FY27-Q1,0.4259\r
Feb-26,GB-CANS-MUC-CAN,USD,FY27-Q2,0.4396\r
Feb-26,GB-CANS-MUC-CAN,USD,FY27-Q3,0.4247\r
Feb-26,GB-CANS-MUC-CAN,USD,FY27-Q4,0.4559\r
Feb-26,TR-CANS-MUC-CAN,USD,FY25-Q1,0.448\r
Feb-26,TR-CANS-MUC-CAN,USD,FY25-Q2,0.4471\r
Feb-26,TR-CANS-MUC-CAN,USD,FY25-Q3,0.4362\r
Feb-26,TR-CANS-MUC-CAN,USD,FY25-Q4,0.4605\r
Feb-26,TR-CANS-MUC-CAN,USD,FY26-Q1,0.4464\r
Feb-26,TR-CANS-MUC-CAN,USD,FY26-Q2,0.4353\r
Feb-26,TR-CANS-MUC-CAN,USD,FY26-Q3,0.4287\r
Feb-26,TR-CANS-MUC-CAN,USD,FY26-Q4,0.454\r
Feb-26,TR-CANS-MUC-CAN,USD,FY27-Q1,0.4471\r
Feb-26,TR-CANS-MUC-CAN,USD,FY27-Q2,0.4379\r
Feb-26,TR-CANS-MUC-CAN,USD,FY27-Q3,0.4467\r
Feb-26,TR-CANS-MUC-CAN,USD,FY27-Q4,0.4216\r
Feb-26,DE-CANS-MUC-CAN,USD,FY25-Q1,0.4438\r
Feb-26,DE-CANS-MUC-CAN,USD,FY25-Q2,0.4208\r
Feb-26,DE-CANS-MUC-CAN,USD,FY25-Q3,0.4364\r
Feb-26,DE-CANS-MUC-CAN,USD,FY25-Q4,0.4569\r
Feb-26,DE-CANS-MUC-CAN,USD,FY26-Q1,0.4241\r
Feb-26,DE-CANS-MUC-CAN,USD,FY26-Q2,0.4492\r
Feb-26,DE-CANS-MUC-CAN,USD,FY26-Q3,0.4495\r
Feb-26,DE-CANS-MUC-CAN,USD,FY26-Q4,0.4395\r
Feb-26,DE-CANS-MUC-CAN,USD,FY27-Q1,0.435\r
Feb-26,DE-CANS-MUC-CAN,USD,FY27-Q2,0.4248\r
Feb-26,DE-CANS-MUC-CAN,USD,FY27-Q3,0.4548\r
Feb-26,DE-CANS-MUC-CAN,USD,FY27-Q4,0.441\r
Feb-26,PL-PET-MUC-PET,USD,FY25-Q1,0.4731\r
Feb-26,PL-PET-MUC-PET,USD,FY25-Q2,0.4884\r
Feb-26,PL-PET-MUC-PET,USD,FY25-Q3,0.5011\r
Feb-26,PL-PET-MUC-PET,USD,FY25-Q4,0.4972\r
Feb-26,PL-PET-MUC-PET,USD,FY26-Q1,0.4828\r
Feb-26,PL-PET-MUC-PET,USD,FY26-Q2,0.4653\r
Feb-26,PL-PET-MUC-PET,USD,FY26-Q3,0.4859\r
Feb-26,PL-PET-MUC-PET,USD,FY26-Q4,0.4995\r
Feb-26,PL-PET-MUC-PET,USD,FY27-Q1,0.5034\r
Feb-26,PL-PET-MUC-PET,USD,FY27-Q2,0.4579\r
Feb-26,PL-PET-MUC-PET,USD,FY27-Q3,0.4946\r
Feb-26,PL-PET-MUC-PET,USD,FY27-Q4,0.4659\r
Feb-26,TR-PET-MUC-PET,USD,FY25-Q1,0.4765\r
Feb-26,TR-PET-MUC-PET,USD,FY25-Q2,0.4652\r
Feb-26,TR-PET-MUC-PET,USD,FY25-Q3,0.4719\r
Feb-26,TR-PET-MUC-PET,USD,FY25-Q4,0.4836\r
Feb-26,TR-PET-MUC-PET,USD,FY26-Q1,0.4809\r
Feb-26,TR-PET-MUC-PET,USD,FY26-Q2,0.4644\r
Feb-26,TR-PET-MUC-PET,USD,FY26-Q3,0.4979\r
Feb-26,TR-PET-MUC-PET,USD,FY26-Q4,0.4713\r
Feb-26,TR-PET-MUC-PET,USD,FY27-Q1,0.4768\r
Feb-26,TR-PET-MUC-PET,USD,FY27-Q2,0.4794\r
Feb-26,TR-PET-MUC-PET,USD,FY27-Q3,0.479\r
Feb-26,TR-PET-MUC-PET,USD,FY27-Q4,0.4562\r
Feb-26,NL-PET-MUC-PET,USD,FY25-Q1,0.4562\r
Feb-26,NL-PET-MUC-PET,USD,FY25-Q2,0.468\r
Feb-26,NL-PET-MUC-PET,USD,FY25-Q3,0.4738\r
Feb-26,NL-PET-MUC-PET,USD,FY25-Q4,0.4682\r
Feb-26,NL-PET-MUC-PET,USD,FY26-Q1,0.4883\r
Feb-26,NL-PET-MUC-PET,USD,FY26-Q2,0.4941\r
Feb-26,NL-PET-MUC-PET,USD,FY26-Q3,0.4714\r
Feb-26,NL-PET-MUC-PET,USD,FY26-Q4,0.4791\r
Feb-26,NL-PET-MUC-PET,USD,FY27-Q1,0.4759\r
Feb-26,NL-PET-MUC-PET,USD,FY27-Q2,0.4767\r
Feb-26,NL-PET-MUC-PET,USD,FY27-Q3,0.4659\r
Feb-26,NL-PET-MUC-PET,USD,FY27-Q4,0.4867\r
Feb-26,MX-PET-MUC-PET,USD,FY25-Q1,0.4848\r
Feb-26,MX-PET-MUC-PET,USD,FY25-Q2,0.4978\r
Feb-26,MX-PET-MUC-PET,USD,FY25-Q3,0.4609\r
Feb-26,MX-PET-MUC-PET,USD,FY25-Q4,0.4866\r
Feb-26,MX-PET-MUC-PET,USD,FY26-Q1,0.4945\r
Feb-26,MX-PET-MUC-PET,USD,FY26-Q2,0.469\r
Feb-26,MX-PET-MUC-PET,USD,FY26-Q3,0.4828\r
Feb-26,MX-PET-MUC-PET,USD,FY26-Q4,0.4913\r
Feb-26,MX-PET-MUC-PET,USD,FY27-Q1,0.4863\r
Feb-26,MX-PET-MUC-PET,USD,FY27-Q2,0.4993\r
Feb-26,MX-PET-MUC-PET,USD,FY27-Q3,0.4665\r
Feb-26,MX-PET-MUC-PET,USD,FY27-Q4,0.4833\r
Feb-26,TR-CLOSURES-MUC-CLO,USD,FY25-Q1,0.3967\r
Feb-26,TR-CLOSURES-MUC-CLO,USD,FY25-Q2,0.3988\r
Feb-26,TR-CLOSURES-MUC-CLO,USD,FY25-Q3,0.3927\r
Feb-26,TR-CLOSURES-MUC-CLO,USD,FY25-Q4,0.4024\r
Feb-26,TR-CLOSURES-MUC-CLO,USD,FY26-Q1,0.415\r
Feb-26,TR-CLOSURES-MUC-CLO,USD,FY26-Q2,0.3953\r
Feb-26,TR-CLOSURES-MUC-CLO,USD,FY26-Q3,0.4189\r
Feb-26,TR-CLOSURES-MUC-CLO,USD,FY26-Q4,0.3945\r
Feb-26,TR-CLOSURES-MUC-CLO,USD,FY27-Q1,0.3924\r
Feb-26,TR-CLOSURES-MUC-CLO,USD,FY27-Q2,0.4146\r
Feb-26,TR-CLOSURES-MUC-CLO,USD,FY27-Q3,0.3887\r
Feb-26,TR-CLOSURES-MUC-CLO,USD,FY27-Q4,0.3854\r
Feb-26,PL-CLOSURES-MUC-CLO,USD,FY25-Q1,0.3812\r
Feb-26,PL-CLOSURES-MUC-CLO,USD,FY25-Q2,0.4105\r
Feb-26,PL-CLOSURES-MUC-CLO,USD,FY25-Q3,0.3986\r
Feb-26,PL-CLOSURES-MUC-CLO,USD,FY25-Q4,0.3831\r
Feb-26,PL-CLOSURES-MUC-CLO,USD,FY26-Q1,0.393\r
Feb-26,PL-CLOSURES-MUC-CLO,USD,FY26-Q2,0.4083\r
Feb-26,PL-CLOSURES-MUC-CLO,USD,FY26-Q3,0.4129\r
Feb-26,PL-CLOSURES-MUC-CLO,USD,FY26-Q4,0.389\r
Feb-26,PL-CLOSURES-MUC-CLO,USD,FY27-Q1,0.4009\r
Feb-26,PL-CLOSURES-MUC-CLO,USD,FY27-Q2,0.4187\r
Feb-26,PL-CLOSURES-MUC-CLO,USD,FY27-Q3,0.3884\r
Feb-26,PL-CLOSURES-MUC-CLO,USD,FY27-Q4,0.4092\r
Feb-26,GB-CLOSURES-MUC-CLO,USD,FY25-Q1,0.3938\r
Feb-26,GB-CLOSURES-MUC-CLO,USD,FY25-Q2,0.388\r
Feb-26,GB-CLOSURES-MUC-CLO,USD,FY25-Q3,0.3802\r
Feb-26,GB-CLOSURES-MUC-CLO,USD,FY25-Q4,0.4166\r
Feb-26,GB-CLOSURES-MUC-CLO,USD,FY26-Q1,0.3816\r
Feb-26,GB-CLOSURES-MUC-CLO,USD,FY26-Q2,0.407\r
Feb-26,GB-CLOSURES-MUC-CLO,USD,FY26-Q3,0.3856\r
Feb-26,GB-CLOSURES-MUC-CLO,USD,FY26-Q4,0.4106\r
Feb-26,GB-CLOSURES-MUC-CLO,USD,FY27-Q1,0.3906\r
Feb-26,GB-CLOSURES-MUC-CLO,USD,FY27-Q2,0.3893\r
Feb-26,GB-CLOSURES-MUC-CLO,USD,FY27-Q3,0.3864\r
Feb-26,GB-CLOSURES-MUC-CLO,USD,FY27-Q4,0.3961\r
Feb-26,MX-SECONDAR-MUC-SEC,USD,FY25-Q1,0.393\r
Feb-26,MX-SECONDAR-MUC-SEC,USD,FY25-Q2,0.3846\r
Feb-26,MX-SECONDAR-MUC-SEC,USD,FY25-Q3,0.4155\r
Feb-26,MX-SECONDAR-MUC-SEC,USD,FY25-Q4,0.4125\r
Feb-26,MX-SECONDAR-MUC-SEC,USD,FY26-Q1,0.3834\r
Feb-26,MX-SECONDAR-MUC-SEC,USD,FY26-Q2,0.4143\r
Feb-26,MX-SECONDAR-MUC-SEC,USD,FY26-Q3,0.4197\r
Feb-26,MX-SECONDAR-MUC-SEC,USD,FY26-Q4,0.3935\r
Feb-26,MX-SECONDAR-MUC-SEC,USD,FY27-Q1,0.3904\r
Feb-26,MX-SECONDAR-MUC-SEC,USD,FY27-Q2,0.4105\r
Feb-26,MX-SECONDAR-MUC-SEC,USD,FY27-Q3,0.3872\r
Feb-26,MX-SECONDAR-MUC-SEC,USD,FY27-Q4,0.4155\r
Feb-26,NL-SECONDAR-MUC-SEC,USD,FY25-Q1,0.409\r
Feb-26,NL-SECONDAR-MUC-SEC,USD,FY25-Q2,0.4129\r
Feb-26,NL-SECONDAR-MUC-SEC,USD,FY25-Q3,0.4066\r
Feb-26,NL-SECONDAR-MUC-SEC,USD,FY25-Q4,0.4093\r
Feb-26,NL-SECONDAR-MUC-SEC,USD,FY26-Q1,0.42\r
Feb-26,NL-SECONDAR-MUC-SEC,USD,FY26-Q2,0.4006\r
Feb-26,NL-SECONDAR-MUC-SEC,USD,FY26-Q3,0.4043\r
Feb-26,NL-SECONDAR-MUC-SEC,USD,FY26-Q4,0.3928\r
Feb-26,NL-SECONDAR-MUC-SEC,USD,FY27-Q1,0.3814\r
Feb-26,NL-SECONDAR-MUC-SEC,USD,FY27-Q2,0.3991\r
Feb-26,NL-SECONDAR-MUC-SEC,USD,FY27-Q3,0.4054\r
Feb-26,NL-SECONDAR-MUC-SEC,USD,FY27-Q4,0.4196\r
Feb-26,TR-SECONDAR-MUC-SEC,USD,FY25-Q1,0.4035\r
Feb-26,TR-SECONDAR-MUC-SEC,USD,FY25-Q2,0.402\r
Feb-26,TR-SECONDAR-MUC-SEC,USD,FY25-Q3,0.4116\r
Feb-26,TR-SECONDAR-MUC-SEC,USD,FY25-Q4,0.4059\r
Feb-26,TR-SECONDAR-MUC-SEC,USD,FY26-Q1,0.3842\r
Feb-26,TR-SECONDAR-MUC-SEC,USD,FY26-Q2,0.417\r
Feb-26,TR-SECONDAR-MUC-SEC,USD,FY26-Q3,0.4023\r
Feb-26,TR-SECONDAR-MUC-SEC,USD,FY26-Q4,0.392\r
Feb-26,TR-SECONDAR-MUC-SEC,USD,FY27-Q1,0.4021\r
Feb-26,TR-SECONDAR-MUC-SEC,USD,FY27-Q2,0.3875\r
Feb-26,TR-SECONDAR-MUC-SEC,USD,FY27-Q3,0.4156\r
Feb-26,TR-SECONDAR-MUC-SEC,USD,FY27-Q4,0.4136\r
Feb-26,TR-SWEETENE-MUC-SWE,USD,FY25-Q1,0.5385\r
Feb-26,TR-SWEETENE-MUC-SWE,USD,FY25-Q2,0.5593\r
Feb-26,TR-SWEETENE-MUC-SWE,USD,FY25-Q3,0.5553\r
Feb-26,TR-SWEETENE-MUC-SWE,USD,FY25-Q4,0.5412\r
Feb-26,TR-SWEETENE-MUC-SWE,USD,FY26-Q1,0.5599\r
Feb-26,TR-SWEETENE-MUC-SWE,USD,FY26-Q2,0.5683\r
Feb-26,TR-SWEETENE-MUC-SWE,USD,FY26-Q3,0.5719\r
Feb-26,TR-SWEETENE-MUC-SWE,USD,FY26-Q4,0.5864\r
Feb-26,TR-SWEETENE-MUC-SWE,USD,FY27-Q1,0.5662\r
Feb-26,TR-SWEETENE-MUC-SWE,USD,FY27-Q2,0.581\r
Feb-26,TR-SWEETENE-MUC-SWE,USD,FY27-Q3,0.5538\r
Feb-26,TR-SWEETENE-MUC-SWE,USD,FY27-Q4,0.5683\r
Feb-26,NL-SWEETENE-MUC-SWE,USD,FY25-Q1,0.5348\r
Feb-26,NL-SWEETENE-MUC-SWE,USD,FY25-Q2,0.5357\r
Feb-26,NL-SWEETENE-MUC-SWE,USD,FY25-Q3,0.5383\r
Feb-26,NL-SWEETENE-MUC-SWE,USD,FY25-Q4,0.5389\r
Feb-26,NL-SWEETENE-MUC-SWE,USD,FY26-Q1,0.5814\r
Feb-26,NL-SWEETENE-MUC-SWE,USD,FY26-Q2,0.5829\r
Feb-26,NL-SWEETENE-MUC-SWE,USD,FY26-Q3,0.5686\r
Feb-26,NL-SWEETENE-MUC-SWE,USD,FY26-Q4,0.5593\r
Feb-26,NL-SWEETENE-MUC-SWE,USD,FY27-Q1,0.5534\r
Feb-26,NL-SWEETENE-MUC-SWE,USD,FY27-Q2,0.5826\r
Feb-26,NL-SWEETENE-MUC-SWE,USD,FY27-Q3,0.5592\r
Feb-26,NL-SWEETENE-MUC-SWE,USD,FY27-Q4,0.552\r
Feb-26,DE-SWEETENE-MUC-SWE,USD,FY25-Q1,0.5743\r
Feb-26,DE-SWEETENE-MUC-SWE,USD,FY25-Q2,0.5773\r
Feb-26,DE-SWEETENE-MUC-SWE,USD,FY25-Q3,0.5512\r
Feb-26,DE-SWEETENE-MUC-SWE,USD,FY25-Q4,0.574\r
Feb-26,DE-SWEETENE-MUC-SWE,USD,FY26-Q1,0.5698\r
Feb-26,DE-SWEETENE-MUC-SWE,USD,FY26-Q2,0.5596\r
Feb-26,DE-SWEETENE-MUC-SWE,USD,FY26-Q3,0.581\r
Feb-26,DE-SWEETENE-MUC-SWE,USD,FY26-Q4,0.5459\r
Feb-26,DE-SWEETENE-MUC-SWE,USD,FY27-Q1,0.5693\r
Feb-26,DE-SWEETENE-MUC-SWE,USD,FY27-Q2,0.5749\r
Feb-26,DE-SWEETENE-MUC-SWE,USD,FY27-Q3,0.5637\r
Feb-26,DE-SWEETENE-MUC-SWE,USD,FY27-Q4,0.5605\r
Feb-26,GB-SWEETENE-MUC-SWE,USD,FY25-Q1,0.5642\r
Feb-26,GB-SWEETENE-MUC-SWE,USD,FY25-Q2,0.549\r
Feb-26,GB-SWEETENE-MUC-SWE,USD,FY25-Q3,0.5625\r
Feb-26,GB-SWEETENE-MUC-SWE,USD,FY25-Q4,0.5842\r
Feb-26,GB-SWEETENE-MUC-SWE,USD,FY26-Q1,0.5766\r
Feb-26,GB-SWEETENE-MUC-SWE,USD,FY26-Q2,0.5742\r
Feb-26,GB-SWEETENE-MUC-SWE,USD,FY26-Q3,0.5768\r
Feb-26,GB-SWEETENE-MUC-SWE,USD,FY26-Q4,0.5478\r
Feb-26,GB-SWEETENE-MUC-SWE,USD,FY27-Q1,0.5324\r
Feb-26,GB-SWEETENE-MUC-SWE,USD,FY27-Q2,0.5755\r
Feb-26,GB-SWEETENE-MUC-SWE,USD,FY27-Q3,0.5697\r
Feb-26,GB-SWEETENE-MUC-SWE,USD,FY27-Q4,0.5344\r
Feb-26,NL-JUICES-MUC-JUI,USD,FY25-Q1,0.6188\r
Feb-26,NL-JUICES-MUC-JUI,USD,FY25-Q2,0.6343\r
Feb-26,NL-JUICES-MUC-JUI,USD,FY25-Q3,0.6461\r
Feb-26,NL-JUICES-MUC-JUI,USD,FY25-Q4,0.6519\r
Feb-26,NL-JUICES-MUC-JUI,USD,FY26-Q1,0.6459\r
Feb-26,NL-JUICES-MUC-JUI,USD,FY26-Q2,0.6518\r
Feb-26,NL-JUICES-MUC-JUI,USD,FY26-Q3,0.6242\r
Feb-26,NL-JUICES-MUC-JUI,USD,FY26-Q4,0.6718\r
Feb-26,NL-JUICES-MUC-JUI,USD,FY27-Q1,0.6222\r
Feb-26,NL-JUICES-MUC-JUI,USD,FY27-Q2,0.6221\r
Feb-26,NL-JUICES-MUC-JUI,USD,FY27-Q3,0.6142\r
Feb-26,NL-JUICES-MUC-JUI,USD,FY27-Q4,0.6372\r
Feb-26,TR-FP-4001-S011,USD,FY25-Q1,0.4264\r
Feb-26,TR-FP-4001-S011,USD,FY25-Q2,0.4509\r
Feb-26,TR-FP-4001-S011,USD,FY25-Q3,0.4591\r
Feb-26,TR-FP-4001-S011,USD,FY25-Q4,0.4442\r
Feb-26,TR-FP-4001-S011,USD,FY26-Q1,0.4606\r
Feb-26,TR-FP-4001-S011,USD,FY26-Q2,0.4422\r
Feb-26,TR-FP-4001-S011,USD,FY26-Q3,0.4551\r
Feb-26,TR-FP-4001-S011,USD,FY26-Q4,0.45\r
Feb-26,TR-FP-4001-S011,USD,FY27-Q1,0.4611\r
Feb-26,TR-FP-4001-S011,USD,FY27-Q2,0.4577\r
Feb-26,TR-FP-4001-S011,USD,FY27-Q3,0.4407\r
Feb-26,TR-FP-4001-S011,USD,FY27-Q4,0.4451\r
Feb-26,NL-FP-4001-S015,USD,FY25-Q1,0.4353\r
Feb-26,NL-FP-4001-S015,USD,FY25-Q2,0.4605\r
Feb-26,NL-FP-4001-S015,USD,FY25-Q3,0.4587\r
Feb-26,NL-FP-4001-S015,USD,FY25-Q4,0.429\r
Feb-26,NL-FP-4001-S015,USD,FY26-Q1,0.4592\r
Feb-26,NL-FP-4001-S015,USD,FY26-Q2,0.4597\r
Feb-26,NL-FP-4001-S015,USD,FY26-Q3,0.4455\r
Feb-26,NL-FP-4001-S015,USD,FY26-Q4,0.4438\r
Feb-26,NL-FP-4001-S015,USD,FY27-Q1,0.4514\r
Feb-26,NL-FP-4001-S015,USD,FY27-Q2,0.4558\r
Feb-26,NL-FP-4001-S015,USD,FY27-Q3,0.4405\r
Feb-26,NL-FP-4001-S015,USD,FY27-Q4,0.4386\r
Feb-26,DE-FP-4002-S017,USD,FY25-Q1,0.4787\r
Feb-26,DE-FP-4002-S017,USD,FY25-Q2,0.4579\r
Feb-26,DE-FP-4002-S017,USD,FY25-Q3,0.4776\r
Feb-26,DE-FP-4002-S017,USD,FY25-Q4,0.464\r
Feb-26,DE-FP-4002-S017,USD,FY26-Q1,0.483\r
Feb-26,DE-FP-4002-S017,USD,FY26-Q2,0.4672\r
Feb-26,DE-FP-4002-S017,USD,FY26-Q3,0.4645\r
Feb-26,DE-FP-4002-S017,USD,FY26-Q4,0.4713\r
Feb-26,DE-FP-4002-S017,USD,FY27-Q1,0.4897\r
Feb-26,DE-FP-4002-S017,USD,FY27-Q2,0.495\r
Feb-26,DE-FP-4002-S017,USD,FY27-Q3,0.4661\r
Feb-26,DE-FP-4002-S017,USD,FY27-Q4,0.4755\r
Feb-26,PL-FP-4002-S011,USD,FY25-Q1,0.475\r
Feb-26,PL-FP-4002-S011,USD,FY25-Q2,0.4908\r
Feb-26,PL-FP-4002-S011,USD,FY25-Q3,0.4713\r
Feb-26,PL-FP-4002-S011,USD,FY25-Q4,0.4989\r
Feb-26,PL-FP-4002-S011,USD,FY26-Q1,0.4729\r
Feb-26,PL-FP-4002-S011,USD,FY26-Q2,0.4898\r
Feb-26,PL-FP-4002-S011,USD,FY26-Q3,0.4885\r
Feb-26,PL-FP-4002-S011,USD,FY26-Q4,0.5031\r
Feb-26,PL-FP-4002-S011,USD,FY27-Q1,0.4604\r
Feb-26,PL-FP-4002-S011,USD,FY27-Q2,0.4784\r
Feb-26,PL-FP-4002-S011,USD,FY27-Q3,0.4992\r
Feb-26,PL-FP-4002-S011,USD,FY27-Q4,0.4825\r
Feb-26,MX-FP-4002-S017,USD,FY25-Q1,0.4783\r
Feb-26,MX-FP-4002-S017,USD,FY25-Q2,0.4925\r
Feb-26,MX-FP-4002-S017,USD,FY25-Q3,0.4683\r
Feb-26,MX-FP-4002-S017,USD,FY25-Q4,0.4642\r
Feb-26,MX-FP-4002-S017,USD,FY26-Q1,0.4992\r
Feb-26,MX-FP-4002-S017,USD,FY26-Q2,0.4581\r
Feb-26,MX-FP-4002-S017,USD,FY26-Q3,0.4733\r
Feb-26,MX-FP-4002-S017,USD,FY26-Q4,0.4651\r
Feb-26,MX-FP-4002-S017,USD,FY27-Q1,0.4627\r
Feb-26,MX-FP-4002-S017,USD,FY27-Q2,0.4782\r
Feb-26,MX-FP-4002-S017,USD,FY27-Q3,0.5023\r
Feb-26,MX-FP-4002-S017,USD,FY27-Q4,0.4803\r
Feb-26,GB-FP-4002-S017,USD,FY25-Q1,0.4789\r
Feb-26,GB-FP-4002-S017,USD,FY25-Q2,0.4859\r
Feb-26,GB-FP-4002-S017,USD,FY25-Q3,0.4764\r
Feb-26,GB-FP-4002-S017,USD,FY25-Q4,0.4736\r
Feb-26,GB-FP-4002-S017,USD,FY26-Q1,0.5031\r
Feb-26,GB-FP-4002-S017,USD,FY26-Q2,0.4793\r
Feb-26,GB-FP-4002-S017,USD,FY26-Q3,0.503\r
Feb-26,GB-FP-4002-S017,USD,FY26-Q4,0.4628\r
Feb-26,GB-FP-4002-S017,USD,FY27-Q1,0.4973\r
Feb-26,GB-FP-4002-S017,USD,FY27-Q2,0.4926\r
Feb-26,GB-FP-4002-S017,USD,FY27-Q3,0.5034\r
Feb-26,GB-FP-4002-S017,USD,FY27-Q4,0.4575\r
Aug-26,GB-CANS-MUC-CAN,USD,FY25-Q1,0.4484\r
Aug-26,GB-CANS-MUC-CAN,USD,FY25-Q2,0.4223\r
Aug-26,GB-CANS-MUC-CAN,USD,FY25-Q3,0.4386\r
Aug-26,GB-CANS-MUC-CAN,USD,FY25-Q4,0.462\r
Aug-26,GB-CANS-MUC-CAN,USD,FY26-Q1,0.444\r
Aug-26,GB-CANS-MUC-CAN,USD,FY26-Q2,0.4223\r
Aug-26,GB-CANS-MUC-CAN,USD,FY26-Q3,0.4523\r
Aug-26,GB-CANS-MUC-CAN,USD,FY26-Q4,0.4271\r
Aug-26,GB-CANS-MUC-CAN,USD,FY27-Q1,0.4348\r
Aug-26,GB-CANS-MUC-CAN,USD,FY27-Q2,0.4464\r
Aug-26,GB-CANS-MUC-CAN,USD,FY27-Q3,0.4233\r
Aug-26,GB-CANS-MUC-CAN,USD,FY27-Q4,0.4447\r
Aug-26,TR-CANS-MUC-CAN,USD,FY25-Q1,0.4332\r
Aug-26,TR-CANS-MUC-CAN,USD,FY25-Q2,0.4546\r
Aug-26,TR-CANS-MUC-CAN,USD,FY25-Q3,0.438\r
Aug-26,TR-CANS-MUC-CAN,USD,FY25-Q4,0.4598\r
Aug-26,TR-CANS-MUC-CAN,USD,FY26-Q1,0.444\r
Aug-26,TR-CANS-MUC-CAN,USD,FY26-Q2,0.4529\r
Aug-26,TR-CANS-MUC-CAN,USD,FY26-Q3,0.4409\r
Aug-26,TR-CANS-MUC-CAN,USD,FY26-Q4,0.4317\r
Aug-26,TR-CANS-MUC-CAN,USD,FY27-Q1,0.4237\r
Aug-26,TR-CANS-MUC-CAN,USD,FY27-Q2,0.4309\r
Aug-26,TR-CANS-MUC-CAN,USD,FY27-Q3,0.4429\r
Aug-26,TR-CANS-MUC-CAN,USD,FY27-Q4,0.4575\r
Aug-26,DE-CANS-MUC-CAN,USD,FY25-Q1,0.4501\r
Aug-26,DE-CANS-MUC-CAN,USD,FY25-Q2,0.4448\r
Aug-26,DE-CANS-MUC-CAN,USD,FY25-Q3,0.4399\r
Aug-26,DE-CANS-MUC-CAN,USD,FY25-Q4,0.4532\r
Aug-26,DE-CANS-MUC-CAN,USD,FY26-Q1,0.4514\r
Aug-26,DE-CANS-MUC-CAN,USD,FY26-Q2,0.4553\r
Aug-26,DE-CANS-MUC-CAN,USD,FY26-Q3,0.442\r
Aug-26,DE-CANS-MUC-CAN,USD,FY26-Q4,0.4183\r
Aug-26,DE-CANS-MUC-CAN,USD,FY27-Q1,0.4328\r
Aug-26,DE-CANS-MUC-CAN,USD,FY27-Q2,0.4514\r
Aug-26,DE-CANS-MUC-CAN,USD,FY27-Q3,0.4586\r
Aug-26,DE-CANS-MUC-CAN,USD,FY27-Q4,0.4579\r
Aug-26,PL-PET-MUC-PET,USD,FY25-Q1,0.4639\r
Aug-26,PL-PET-MUC-PET,USD,FY25-Q2,0.4808\r
Aug-26,PL-PET-MUC-PET,USD,FY25-Q3,0.4693\r
Aug-26,PL-PET-MUC-PET,USD,FY25-Q4,0.499\r
Aug-26,PL-PET-MUC-PET,USD,FY26-Q1,0.4703\r
Aug-26,PL-PET-MUC-PET,USD,FY26-Q2,0.4917\r
Aug-26,PL-PET-MUC-PET,USD,FY26-Q3,0.4647\r
Aug-26,PL-PET-MUC-PET,USD,FY26-Q4,0.4699\r
Aug-26,PL-PET-MUC-PET,USD,FY27-Q1,0.4655\r
Aug-26,PL-PET-MUC-PET,USD,FY27-Q2,0.4713\r
Aug-26,PL-PET-MUC-PET,USD,FY27-Q3,0.486\r
Aug-26,PL-PET-MUC-PET,USD,FY27-Q4,0.5006\r
Aug-26,TR-PET-MUC-PET,USD,FY25-Q1,0.4849\r
Aug-26,TR-PET-MUC-PET,USD,FY25-Q2,0.4709\r
Aug-26,TR-PET-MUC-PET,USD,FY25-Q3,0.5014\r
Aug-26,TR-PET-MUC-PET,USD,FY25-Q4,0.4691\r
Aug-26,TR-PET-MUC-PET,USD,FY26-Q1,0.4968\r
Aug-26,TR-PET-MUC-PET,USD,FY26-Q2,0.4973\r
Aug-26,TR-PET-MUC-PET,USD,FY26-Q3,0.4614\r
Aug-26,TR-PET-MUC-PET,USD,FY26-Q4,0.4707\r
Aug-26,TR-PET-MUC-PET,USD,FY27-Q1,0.4638\r
Aug-26,TR-PET-MUC-PET,USD,FY27-Q2,0.4876\r
Aug-26,TR-PET-MUC-PET,USD,FY27-Q3,0.4783\r
Aug-26,TR-PET-MUC-PET,USD,FY27-Q4,0.4867\r
Aug-26,NL-PET-MUC-PET,USD,FY25-Q1,0.4908\r
Aug-26,NL-PET-MUC-PET,USD,FY25-Q2,0.4808\r
Aug-26,NL-PET-MUC-PET,USD,FY25-Q3,0.4597\r
Aug-26,NL-PET-MUC-PET,USD,FY25-Q4,0.4563\r
Aug-26,NL-PET-MUC-PET,USD,FY26-Q1,0.4965\r
Aug-26,NL-PET-MUC-PET,USD,FY26-Q2,0.4869\r
Aug-26,NL-PET-MUC-PET,USD,FY26-Q3,0.4812\r
Aug-26,NL-PET-MUC-PET,USD,FY26-Q4,0.4683\r
Aug-26,NL-PET-MUC-PET,USD,FY27-Q1,0.4996\r
Aug-26,NL-PET-MUC-PET,USD,FY27-Q2,0.4906\r
Aug-26,NL-PET-MUC-PET,USD,FY27-Q3,0.467\r
Aug-26,NL-PET-MUC-PET,USD,FY27-Q4,0.4933\r
Aug-26,MX-PET-MUC-PET,USD,FY25-Q1,0.463\r
Aug-26,MX-PET-MUC-PET,USD,FY25-Q2,0.4653\r
Aug-26,MX-PET-MUC-PET,USD,FY25-Q3,0.4743\r
Aug-26,MX-PET-MUC-PET,USD,FY25-Q4,0.487\r
Aug-26,MX-PET-MUC-PET,USD,FY26-Q1,0.5032\r
Aug-26,MX-PET-MUC-PET,USD,FY26-Q2,0.4726\r
Aug-26,MX-PET-MUC-PET,USD,FY26-Q3,0.4882\r
Aug-26,MX-PET-MUC-PET,USD,FY26-Q4,0.4919\r
Aug-26,MX-PET-MUC-PET,USD,FY27-Q1,0.5001\r
Aug-26,MX-PET-MUC-PET,USD,FY27-Q2,0.4971\r
Aug-26,MX-PET-MUC-PET,USD,FY27-Q3,0.4905\r
Aug-26,MX-PET-MUC-PET,USD,FY27-Q4,0.4646\r
Aug-26,TR-CLOSURES-MUC-CLO,USD,FY25-Q1,0.3963\r
Aug-26,TR-CLOSURES-MUC-CLO,USD,FY25-Q2,0.411\r
Aug-26,TR-CLOSURES-MUC-CLO,USD,FY25-Q3,0.3987\r
Aug-26,TR-CLOSURES-MUC-CLO,USD,FY25-Q4,0.4129\r
Aug-26,TR-CLOSURES-MUC-CLO,USD,FY26-Q1,0.3924\r
Aug-26,TR-CLOSURES-MUC-CLO,USD,FY26-Q2,0.3916\r
Aug-26,TR-CLOSURES-MUC-CLO,USD,FY26-Q3,0.3824\r
Aug-26,TR-CLOSURES-MUC-CLO,USD,FY26-Q4,0.4154\r
Aug-26,TR-CLOSURES-MUC-CLO,USD,FY27-Q1,0.4099\r
Aug-26,TR-CLOSURES-MUC-CLO,USD,FY27-Q2,0.3856\r
Aug-26,TR-CLOSURES-MUC-CLO,USD,FY27-Q3,0.3914\r
Aug-26,TR-CLOSURES-MUC-CLO,USD,FY27-Q4,0.4107\r
Aug-26,PL-CLOSURES-MUC-CLO,USD,FY25-Q1,0.3806\r
Aug-26,PL-CLOSURES-MUC-CLO,USD,FY25-Q2,0.4124\r
Aug-26,PL-CLOSURES-MUC-CLO,USD,FY25-Q3,0.4126\r
Aug-26,PL-CLOSURES-MUC-CLO,USD,FY25-Q4,0.3907\r
Aug-26,PL-CLOSURES-MUC-CLO,USD,FY26-Q1,0.4139\r
Aug-26,PL-CLOSURES-MUC-CLO,USD,FY26-Q2,0.4006\r
Aug-26,PL-CLOSURES-MUC-CLO,USD,FY26-Q3,0.4096\r
Aug-26,PL-CLOSURES-MUC-CLO,USD,FY26-Q4,0.3889\r
Aug-26,PL-CLOSURES-MUC-CLO,USD,FY27-Q1,0.3975\r
Aug-26,PL-CLOSURES-MUC-CLO,USD,FY27-Q2,0.3926\r
Aug-26,PL-CLOSURES-MUC-CLO,USD,FY27-Q3,0.3807\r
Aug-26,PL-CLOSURES-MUC-CLO,USD,FY27-Q4,0.388\r
Aug-26,GB-CLOSURES-MUC-CLO,USD,FY25-Q1,0.3936\r
Aug-26,GB-CLOSURES-MUC-CLO,USD,FY25-Q2,0.3824\r
Aug-26,GB-CLOSURES-MUC-CLO,USD,FY25-Q3,0.4041\r
Aug-26,GB-CLOSURES-MUC-CLO,USD,FY25-Q4,0.3939\r
Aug-26,GB-CLOSURES-MUC-CLO,USD,FY26-Q1,0.417\r
Aug-26,GB-CLOSURES-MUC-CLO,USD,FY26-Q2,0.3878\r
Aug-26,GB-CLOSURES-MUC-CLO,USD,FY26-Q3,0.3871\r
Aug-26,GB-CLOSURES-MUC-CLO,USD,FY26-Q4,0.4139\r
Aug-26,GB-CLOSURES-MUC-CLO,USD,FY27-Q1,0.3893\r
Aug-26,GB-CLOSURES-MUC-CLO,USD,FY27-Q2,0.4018\r
Aug-26,GB-CLOSURES-MUC-CLO,USD,FY27-Q3,0.3944\r
Aug-26,GB-CLOSURES-MUC-CLO,USD,FY27-Q4,0.4185\r
Aug-26,MX-SECONDAR-MUC-SEC,USD,FY25-Q1,0.4155\r
Aug-26,MX-SECONDAR-MUC-SEC,USD,FY25-Q2,0.4163\r
Aug-26,MX-SECONDAR-MUC-SEC,USD,FY25-Q3,0.41\r
Aug-26,MX-SECONDAR-MUC-SEC,USD,FY25-Q4,0.4026\r
Aug-26,MX-SECONDAR-MUC-SEC,USD,FY26-Q1,0.4135\r
Aug-26,MX-SECONDAR-MUC-SEC,USD,FY26-Q2,0.4172\r
Aug-26,MX-SECONDAR-MUC-SEC,USD,FY26-Q3,0.38\r
Aug-26,MX-SECONDAR-MUC-SEC,USD,FY26-Q4,0.4126\r
Aug-26,MX-SECONDAR-MUC-SEC,USD,FY27-Q1,0.4163\r
Aug-26,MX-SECONDAR-MUC-SEC,USD,FY27-Q2,0.3935\r
Aug-26,MX-SECONDAR-MUC-SEC,USD,FY27-Q3,0.4086\r
Aug-26,MX-SECONDAR-MUC-SEC,USD,FY27-Q4,0.4102\r
Aug-26,NL-SECONDAR-MUC-SEC,USD,FY25-Q1,0.411\r
Aug-26,NL-SECONDAR-MUC-SEC,USD,FY25-Q2,0.406\r
Aug-26,NL-SECONDAR-MUC-SEC,USD,FY25-Q3,0.4047\r
Aug-26,NL-SECONDAR-MUC-SEC,USD,FY25-Q4,0.3887\r
Aug-26,NL-SECONDAR-MUC-SEC,USD,FY26-Q1,0.3934\r
Aug-26,NL-SECONDAR-MUC-SEC,USD,FY26-Q2,0.3949\r
Aug-26,NL-SECONDAR-MUC-SEC,USD,FY26-Q3,0.3849\r
Aug-26,NL-SECONDAR-MUC-SEC,USD,FY26-Q4,0.4079\r
Aug-26,NL-SECONDAR-MUC-SEC,USD,FY27-Q1,0.3882\r
Aug-26,NL-SECONDAR-MUC-SEC,USD,FY27-Q2,0.3836\r
Aug-26,NL-SECONDAR-MUC-SEC,USD,FY27-Q3,0.4087\r
Aug-26,NL-SECONDAR-MUC-SEC,USD,FY27-Q4,0.3871\r
Aug-26,TR-SECONDAR-MUC-SEC,USD,FY25-Q1,0.4099\r
Aug-26,TR-SECONDAR-MUC-SEC,USD,FY25-Q2,0.4092\r
Aug-26,TR-SECONDAR-MUC-SEC,USD,FY25-Q3,0.4031\r
Aug-26,TR-SECONDAR-MUC-SEC,USD,FY25-Q4,0.4023\r
Aug-26,TR-SECONDAR-MUC-SEC,USD,FY26-Q1,0.3988\r
Aug-26,TR-SECONDAR-MUC-SEC,USD,FY26-Q2,0.4126\r
Aug-26,TR-SECONDAR-MUC-SEC,USD,FY26-Q3,0.3864\r
Aug-26,TR-SECONDAR-MUC-SEC,USD,FY26-Q4,0.4113\r
Aug-26,TR-SECONDAR-MUC-SEC,USD,FY27-Q1,0.4132\r
Aug-26,TR-SECONDAR-MUC-SEC,USD,FY27-Q2,0.4035\r
Aug-26,TR-SECONDAR-MUC-SEC,USD,FY27-Q3,0.3858\r
Aug-26,TR-SECONDAR-MUC-SEC,USD,FY27-Q4,0.3871\r
Aug-26,TR-SWEETENE-MUC-SWE,USD,FY25-Q1,0.5851\r
Aug-26,TR-SWEETENE-MUC-SWE,USD,FY25-Q2,0.5754\r
Aug-26,TR-SWEETENE-MUC-SWE,USD,FY25-Q3,0.5565\r
Aug-26,TR-SWEETENE-MUC-SWE,USD,FY25-Q4,0.5557\r
Aug-26,TR-SWEETENE-MUC-SWE,USD,FY26-Q1,0.564\r
Aug-26,TR-SWEETENE-MUC-SWE,USD,FY26-Q2,0.5432\r
Aug-26,TR-SWEETENE-MUC-SWE,USD,FY26-Q3,0.5688\r
Aug-26,TR-SWEETENE-MUC-SWE,USD,FY26-Q4,0.5426\r
Aug-26,TR-SWEETENE-MUC-SWE,USD,FY27-Q1,0.5787\r
Aug-26,TR-SWEETENE-MUC-SWE,USD,FY27-Q2,0.547\r
Aug-26,TR-SWEETENE-MUC-SWE,USD,FY27-Q3,0.5335\r
Aug-26,TR-SWEETENE-MUC-SWE,USD,FY27-Q4,0.5346\r
Aug-26,NL-SWEETENE-MUC-SWE,USD,FY25-Q1,0.5449\r
Aug-26,NL-SWEETENE-MUC-SWE,USD,FY25-Q2,0.554\r
Aug-26,NL-SWEETENE-MUC-SWE,USD,FY25-Q3,0.5592\r
Aug-26,NL-SWEETENE-MUC-SWE,USD,FY25-Q4,0.5745\r
Aug-26,NL-SWEETENE-MUC-SWE,USD,FY26-Q1,0.5791\r
Aug-26,NL-SWEETENE-MUC-SWE,USD,FY26-Q2,0.5611\r
Aug-26,NL-SWEETENE-MUC-SWE,USD,FY26-Q3,0.5348\r
Aug-26,NL-SWEETENE-MUC-SWE,USD,FY26-Q4,0.5526\r
Aug-26,NL-SWEETENE-MUC-SWE,USD,FY27-Q1,0.5734\r
Aug-26,NL-SWEETENE-MUC-SWE,USD,FY27-Q2,0.5759\r
Aug-26,NL-SWEETENE-MUC-SWE,USD,FY27-Q3,0.5791\r
Aug-26,NL-SWEETENE-MUC-SWE,USD,FY27-Q4,0.5422\r
Aug-26,DE-SWEETENE-MUC-SWE,USD,FY25-Q1,0.5382\r
Aug-26,DE-SWEETENE-MUC-SWE,USD,FY25-Q2,0.5545\r
Aug-26,DE-SWEETENE-MUC-SWE,USD,FY25-Q3,0.5575\r
Aug-26,DE-SWEETENE-MUC-SWE,USD,FY25-Q4,0.546\r
Aug-26,DE-SWEETENE-MUC-SWE,USD,FY26-Q1,0.5396\r
Aug-26,DE-SWEETENE-MUC-SWE,USD,FY26-Q2,0.5559\r
Aug-26,DE-SWEETENE-MUC-SWE,USD,FY26-Q3,0.5392\r
Aug-26,DE-SWEETENE-MUC-SWE,USD,FY26-Q4,0.5575\r
Aug-26,DE-SWEETENE-MUC-SWE,USD,FY27-Q1,0.5375\r
Aug-26,DE-SWEETENE-MUC-SWE,USD,FY27-Q2,0.5499\r
Aug-26,DE-SWEETENE-MUC-SWE,USD,FY27-Q3,0.546\r
Aug-26,DE-SWEETENE-MUC-SWE,USD,FY27-Q4,0.5716\r
Aug-26,GB-SWEETENE-MUC-SWE,USD,FY25-Q1,0.5647\r
Aug-26,GB-SWEETENE-MUC-SWE,USD,FY25-Q2,0.5436\r
Aug-26,GB-SWEETENE-MUC-SWE,USD,FY25-Q3,0.5641\r
Aug-26,GB-SWEETENE-MUC-SWE,USD,FY25-Q4,0.5786\r
Aug-26,GB-SWEETENE-MUC-SWE,USD,FY26-Q1,0.5646\r
Aug-26,GB-SWEETENE-MUC-SWE,USD,FY26-Q2,0.5413\r
Aug-26,GB-SWEETENE-MUC-SWE,USD,FY26-Q3,0.5414\r
Aug-26,GB-SWEETENE-MUC-SWE,USD,FY26-Q4,0.559\r
Aug-26,GB-SWEETENE-MUC-SWE,USD,FY27-Q1,0.5588\r
Aug-26,GB-SWEETENE-MUC-SWE,USD,FY27-Q2,0.5465\r
Aug-26,GB-SWEETENE-MUC-SWE,USD,FY27-Q3,0.5372\r
Aug-26,GB-SWEETENE-MUC-SWE,USD,FY27-Q4,0.5369\r
Aug-26,NL-JUICES-MUC-JUI,USD,FY25-Q1,0.6315\r
Aug-26,NL-JUICES-MUC-JUI,USD,FY25-Q2,0.6675\r
Aug-26,NL-JUICES-MUC-JUI,USD,FY25-Q3,0.6487\r
Aug-26,NL-JUICES-MUC-JUI,USD,FY25-Q4,0.6263\r
Aug-26,NL-JUICES-MUC-JUI,USD,FY26-Q1,0.6099\r
Aug-26,NL-JUICES-MUC-JUI,USD,FY26-Q2,0.6658\r
Aug-26,NL-JUICES-MUC-JUI,USD,FY26-Q3,0.6389\r
Aug-26,NL-JUICES-MUC-JUI,USD,FY26-Q4,0.6455\r
Aug-26,NL-JUICES-MUC-JUI,USD,FY27-Q1,0.6207\r
Aug-26,NL-JUICES-MUC-JUI,USD,FY27-Q2,0.646\r
Aug-26,NL-JUICES-MUC-JUI,USD,FY27-Q3,0.6414\r
Aug-26,NL-JUICES-MUC-JUI,USD,FY27-Q4,0.6654\r
Aug-26,TR-FP-4001-S011,USD,FY25-Q1,0.4361\r
Aug-26,TR-FP-4001-S011,USD,FY25-Q2,0.4513\r
Aug-26,TR-FP-4001-S011,USD,FY25-Q3,0.4545\r
Aug-26,TR-FP-4001-S011,USD,FY25-Q4,0.4294\r
Aug-26,TR-FP-4001-S011,USD,FY26-Q1,0.4297\r
Aug-26,TR-FP-4001-S011,USD,FY26-Q2,0.437\r
Aug-26,TR-FP-4001-S011,USD,FY26-Q3,0.4475\r
Aug-26,TR-FP-4001-S011,USD,FY26-Q4,0.4326\r
Aug-26,TR-FP-4001-S011,USD,FY27-Q1,0.4186\r
Aug-26,TR-FP-4001-S011,USD,FY27-Q2,0.447\r
Aug-26,TR-FP-4001-S011,USD,FY27-Q3,0.4445\r
Aug-26,TR-FP-4001-S011,USD,FY27-Q4,0.4275\r
Aug-26,NL-FP-4001-S015,USD,FY25-Q1,0.4422\r
Aug-26,NL-FP-4001-S015,USD,FY25-Q2,0.4353\r
Aug-26,NL-FP-4001-S015,USD,FY25-Q3,0.4396\r
Aug-26,NL-FP-4001-S015,USD,FY25-Q4,0.4463\r
Aug-26,NL-FP-4001-S015,USD,FY26-Q1,0.4306\r
Aug-26,NL-FP-4001-S015,USD,FY26-Q2,0.4232\r
Aug-26,NL-FP-4001-S015,USD,FY26-Q3,0.4514\r
Aug-26,NL-FP-4001-S015,USD,FY26-Q4,0.4237\r
Aug-26,NL-FP-4001-S015,USD,FY27-Q1,0.4197\r
Aug-26,NL-FP-4001-S015,USD,FY27-Q2,0.4387\r
Aug-26,NL-FP-4001-S015,USD,FY27-Q3,0.4382\r
Aug-26,NL-FP-4001-S015,USD,FY27-Q4,0.4289\r
Aug-26,DE-FP-4002-S017,USD,FY25-Q1,0.501\r
Aug-26,DE-FP-4002-S017,USD,FY25-Q2,0.4719\r
Aug-26,DE-FP-4002-S017,USD,FY25-Q3,0.4792\r
Aug-26,DE-FP-4002-S017,USD,FY25-Q4,0.4572\r
Aug-26,DE-FP-4002-S017,USD,FY26-Q1,0.4795\r
Aug-26,DE-FP-4002-S017,USD,FY26-Q2,0.4602\r
Aug-26,DE-FP-4002-S017,USD,FY26-Q3,0.4686\r
Aug-26,DE-FP-4002-S017,USD,FY26-Q4,0.4583\r
Aug-26,DE-FP-4002-S017,USD,FY27-Q1,0.4939\r
Aug-26,DE-FP-4002-S017,USD,FY27-Q2,0.4616\r
Aug-26,DE-FP-4002-S017,USD,FY27-Q3,0.5004\r
Aug-26,DE-FP-4002-S017,USD,FY27-Q4,0.4846\r
Aug-26,PL-FP-4002-S011,USD,FY25-Q1,0.4714\r
Aug-26,PL-FP-4002-S011,USD,FY25-Q2,0.4794\r
Aug-26,PL-FP-4002-S011,USD,FY25-Q3,0.4832\r
Aug-26,PL-FP-4002-S011,USD,FY25-Q4,0.5037\r
Aug-26,PL-FP-4002-S011,USD,FY26-Q1,0.4901\r
Aug-26,PL-FP-4002-S011,USD,FY26-Q2,0.4593\r
Aug-26,PL-FP-4002-S011,USD,FY26-Q3,0.4716\r
Aug-26,PL-FP-4002-S011,USD,FY26-Q4,0.4798\r
Aug-26,PL-FP-4002-S011,USD,FY27-Q1,0.4666\r
Aug-26,PL-FP-4002-S011,USD,FY27-Q2,0.4831\r
Aug-26,PL-FP-4002-S011,USD,FY27-Q3,0.4824\r
Aug-26,PL-FP-4002-S011,USD,FY27-Q4,0.4864\r
Aug-26,MX-FP-4002-S017,USD,FY25-Q1,0.4865\r
Aug-26,MX-FP-4002-S017,USD,FY25-Q2,0.4601\r
Aug-26,MX-FP-4002-S017,USD,FY25-Q3,0.4926\r
Aug-26,MX-FP-4002-S017,USD,FY25-Q4,0.4787\r
Aug-26,MX-FP-4002-S017,USD,FY26-Q1,0.4761\r
Aug-26,MX-FP-4002-S017,USD,FY26-Q2,0.4629\r
Aug-26,MX-FP-4002-S017,USD,FY26-Q3,0.4727\r
Aug-26,MX-FP-4002-S017,USD,FY26-Q4,0.4961\r
Aug-26,MX-FP-4002-S017,USD,FY27-Q1,0.456\r
Aug-26,MX-FP-4002-S017,USD,FY27-Q2,0.4792\r
Aug-26,MX-FP-4002-S017,USD,FY27-Q3,0.4725\r
Aug-26,MX-FP-4002-S017,USD,FY27-Q4,0.4899\r
Aug-26,GB-FP-4002-S017,USD,FY25-Q1,0.5014\r
Aug-26,GB-FP-4002-S017,USD,FY25-Q2,0.4786\r
Aug-26,GB-FP-4002-S017,USD,FY25-Q3,0.4768\r
Aug-26,GB-FP-4002-S017,USD,FY25-Q4,0.4741\r
Aug-26,GB-FP-4002-S017,USD,FY26-Q1,0.4816\r
Aug-26,GB-FP-4002-S017,USD,FY26-Q2,0.4795\r
Aug-26,GB-FP-4002-S017,USD,FY26-Q3,0.4765\r
Aug-26,GB-FP-4002-S017,USD,FY26-Q4,0.469\r
Aug-26,GB-FP-4002-S017,USD,FY27-Q1,0.4764\r
Aug-26,GB-FP-4002-S017,USD,FY27-Q2,0.4916\r
Aug-26,GB-FP-4002-S017,USD,FY27-Q3,0.4809\r
Aug-26,GB-FP-4002-S017,USD,FY27-Q4,0.4867\r
Oct-26,GB-CANS-MUC-CAN,USD,FY25-Q1,0.4518\r
Oct-26,GB-CANS-MUC-CAN,USD,FY25-Q2,0.4446\r
Oct-26,GB-CANS-MUC-CAN,USD,FY25-Q3,0.4336\r
Oct-26,GB-CANS-MUC-CAN,USD,FY25-Q4,0.4479\r
Oct-26,GB-CANS-MUC-CAN,USD,FY26-Q1,0.4469\r
Oct-26,GB-CANS-MUC-CAN,USD,FY26-Q2,0.4348\r
Oct-26,GB-CANS-MUC-CAN,USD,FY26-Q3,0.4229\r
Oct-26,GB-CANS-MUC-CAN,USD,FY26-Q4,0.4552\r
Oct-26,GB-CANS-MUC-CAN,USD,FY27-Q1,0.4308\r
Oct-26,GB-CANS-MUC-CAN,USD,FY27-Q2,0.4457\r
Oct-26,GB-CANS-MUC-CAN,USD,FY27-Q3,0.4462\r
Oct-26,GB-CANS-MUC-CAN,USD,FY27-Q4,0.4423\r
Oct-26,TR-CANS-MUC-CAN,USD,FY25-Q1,0.4204\r
Oct-26,TR-CANS-MUC-CAN,USD,FY25-Q2,0.4409\r
Oct-26,TR-CANS-MUC-CAN,USD,FY25-Q3,0.4248\r
Oct-26,TR-CANS-MUC-CAN,USD,FY25-Q4,0.4543\r
Oct-26,TR-CANS-MUC-CAN,USD,FY26-Q1,0.4357\r
Oct-26,TR-CANS-MUC-CAN,USD,FY26-Q2,0.4317\r
Oct-26,TR-CANS-MUC-CAN,USD,FY26-Q3,0.432\r
Oct-26,TR-CANS-MUC-CAN,USD,FY26-Q4,0.4425\r
Oct-26,TR-CANS-MUC-CAN,USD,FY27-Q1,0.4209\r
Oct-26,TR-CANS-MUC-CAN,USD,FY27-Q2,0.4482\r
Oct-26,TR-CANS-MUC-CAN,USD,FY27-Q3,0.4425\r
Oct-26,TR-CANS-MUC-CAN,USD,FY27-Q4,0.4187\r
Oct-26,DE-CANS-MUC-CAN,USD,FY25-Q1,0.452\r
Oct-26,DE-CANS-MUC-CAN,USD,FY25-Q2,0.4595\r
Oct-26,DE-CANS-MUC-CAN,USD,FY25-Q3,0.4375\r
Oct-26,DE-CANS-MUC-CAN,USD,FY25-Q4,0.4196\r
Oct-26,DE-CANS-MUC-CAN,USD,FY26-Q1,0.4363\r
Oct-26,DE-CANS-MUC-CAN,USD,FY26-Q2,0.4346\r
Oct-26,DE-CANS-MUC-CAN,USD,FY26-Q3,0.4187\r
Oct-26,DE-CANS-MUC-CAN,USD,FY26-Q4,0.4434\r
Oct-26,DE-CANS-MUC-CAN,USD,FY27-Q1,0.4429\r
Oct-26,DE-CANS-MUC-CAN,USD,FY27-Q2,0.4509\r
Oct-26,DE-CANS-MUC-CAN,USD,FY27-Q3,0.4191\r
Oct-26,DE-CANS-MUC-CAN,USD,FY27-Q4,0.4243\r
Oct-26,PL-PET-MUC-PET,USD,FY25-Q1,0.4817\r
Oct-26,PL-PET-MUC-PET,USD,FY25-Q2,0.497\r
Oct-26,PL-PET-MUC-PET,USD,FY25-Q3,0.4844\r
Oct-26,PL-PET-MUC-PET,USD,FY25-Q4,0.4767\r
Oct-26,PL-PET-MUC-PET,USD,FY26-Q1,0.4869\r
Oct-26,PL-PET-MUC-PET,USD,FY26-Q2,0.4596\r
Oct-26,PL-PET-MUC-PET,USD,FY26-Q3,0.4748\r
Oct-26,PL-PET-MUC-PET,USD,FY26-Q4,0.4781\r
Oct-26,PL-PET-MUC-PET,USD,FY27-Q1,0.5008\r
Oct-26,PL-PET-MUC-PET,USD,FY27-Q2,0.4647\r
Oct-26,PL-PET-MUC-PET,USD,FY27-Q3,0.489\r
Oct-26,PL-PET-MUC-PET,USD,FY27-Q4,0.4862\r
Oct-26,TR-PET-MUC-PET,USD,FY25-Q1,0.4765\r
Oct-26,TR-PET-MUC-PET,USD,FY25-Q2,0.5022\r
Oct-26,TR-PET-MUC-PET,USD,FY25-Q3,0.491\r
Oct-26,TR-PET-MUC-PET,USD,FY25-Q4,0.4644\r
Oct-26,TR-PET-MUC-PET,USD,FY26-Q1,0.4738\r
Oct-26,TR-PET-MUC-PET,USD,FY26-Q2,0.4833\r
Oct-26,TR-PET-MUC-PET,USD,FY26-Q3,0.5007\r
Oct-26,TR-PET-MUC-PET,USD,FY26-Q4,0.4643\r
Oct-26,TR-PET-MUC-PET,USD,FY27-Q1,0.4886\r
Oct-26,TR-PET-MUC-PET,USD,FY27-Q2,0.4672\r
Oct-26,TR-PET-MUC-PET,USD,FY27-Q3,0.4997\r
Oct-26,TR-PET-MUC-PET,USD,FY27-Q4,0.4676\r
Oct-26,NL-PET-MUC-PET,USD,FY25-Q1,0.4791\r
Oct-26,NL-PET-MUC-PET,USD,FY25-Q2,0.4917\r
Oct-26,NL-PET-MUC-PET,USD,FY25-Q3,0.4623\r
Oct-26,NL-PET-MUC-PET,USD,FY25-Q4,0.5026\r
Oct-26,NL-PET-MUC-PET,USD,FY26-Q1,0.4587\r
Oct-26,NL-PET-MUC-PET,USD,FY26-Q2,0.4581\r
Oct-26,NL-PET-MUC-PET,USD,FY26-Q3,0.4665\r
Oct-26,NL-PET-MUC-PET,USD,FY26-Q4,0.4605\r
Oct-26,NL-PET-MUC-PET,USD,FY27-Q1,0.4846\r
Oct-26,NL-PET-MUC-PET,USD,FY27-Q2,0.4947\r
Oct-26,NL-PET-MUC-PET,USD,FY27-Q3,0.4972\r
Oct-26,NL-PET-MUC-PET,USD,FY27-Q4,0.5011\r
Oct-26,MX-PET-MUC-PET,USD,FY25-Q1,0.4569\r
Oct-26,MX-PET-MUC-PET,USD,FY25-Q2,0.4693\r
Oct-26,MX-PET-MUC-PET,USD,FY25-Q3,0.4918\r
Oct-26,MX-PET-MUC-PET,USD,FY25-Q4,0.4894\r
Oct-26,MX-PET-MUC-PET,USD,FY26-Q1,0.5025\r
Oct-26,MX-PET-MUC-PET,USD,FY26-Q2,0.477\r
Oct-26,MX-PET-MUC-PET,USD,FY26-Q3,0.5012\r
Oct-26,MX-PET-MUC-PET,USD,FY26-Q4,0.4745\r
Oct-26,MX-PET-MUC-PET,USD,FY27-Q1,0.459\r
Oct-26,MX-PET-MUC-PET,USD,FY27-Q2,0.4818\r
Oct-26,MX-PET-MUC-PET,USD,FY27-Q3,0.4645\r
Oct-26,MX-PET-MUC-PET,USD,FY27-Q4,0.458\r
Oct-26,TR-CLOSURES-MUC-CLO,USD,FY25-Q1,0.3896\r
Oct-26,TR-CLOSURES-MUC-CLO,USD,FY25-Q2,0.3833\r
Oct-26,TR-CLOSURES-MUC-CLO,USD,FY25-Q3,0.3877\r
Oct-26,TR-CLOSURES-MUC-CLO,USD,FY25-Q4,0.4076\r
Oct-26,TR-CLOSURES-MUC-CLO,USD,FY26-Q1,0.4149\r
Oct-26,TR-CLOSURES-MUC-CLO,USD,FY26-Q2,0.4136\r
Oct-26,TR-CLOSURES-MUC-CLO,USD,FY26-Q3,0.3886\r
Oct-26,TR-CLOSURES-MUC-CLO,USD,FY26-Q4,0.4059\r
Oct-26,TR-CLOSURES-MUC-CLO,USD,FY27-Q1,0.3952\r
Oct-26,TR-CLOSURES-MUC-CLO,USD,FY27-Q2,0.4056\r
Oct-26,TR-CLOSURES-MUC-CLO,USD,FY27-Q3,0.3833\r
Oct-26,TR-CLOSURES-MUC-CLO,USD,FY27-Q4,0.3963\r
Oct-26,PL-CLOSURES-MUC-CLO,USD,FY25-Q1,0.3882\r
Oct-26,PL-CLOSURES-MUC-CLO,USD,FY25-Q2,0.3836\r
Oct-26,PL-CLOSURES-MUC-CLO,USD,FY25-Q3,0.391\r
Oct-26,PL-CLOSURES-MUC-CLO,USD,FY25-Q4,0.3871\r
Oct-26,PL-CLOSURES-MUC-CLO,USD,FY26-Q1,0.3962\r
Oct-26,PL-CLOSURES-MUC-CLO,USD,FY26-Q2,0.4034\r
Oct-26,PL-CLOSURES-MUC-CLO,USD,FY26-Q3,0.4055\r
Oct-26,PL-CLOSURES-MUC-CLO,USD,FY26-Q4,0.4052\r
Oct-26,PL-CLOSURES-MUC-CLO,USD,FY27-Q1,0.3937\r
Oct-26,PL-CLOSURES-MUC-CLO,USD,FY27-Q2,0.4138\r
Oct-26,PL-CLOSURES-MUC-CLO,USD,FY27-Q3,0.3955\r
Oct-26,PL-CLOSURES-MUC-CLO,USD,FY27-Q4,0.4003\r
Oct-26,GB-CLOSURES-MUC-CLO,USD,FY25-Q1,0.4139\r
Oct-26,GB-CLOSURES-MUC-CLO,USD,FY25-Q2,0.4066\r
Oct-26,GB-CLOSURES-MUC-CLO,USD,FY25-Q3,0.3808\r
Oct-26,GB-CLOSURES-MUC-CLO,USD,FY25-Q4,0.4102\r
Oct-26,GB-CLOSURES-MUC-CLO,USD,FY26-Q1,0.3865\r
Oct-26,GB-CLOSURES-MUC-CLO,USD,FY26-Q2,0.3843\r
Oct-26,GB-CLOSURES-MUC-CLO,USD,FY26-Q3,0.3955\r
Oct-26,GB-CLOSURES-MUC-CLO,USD,FY26-Q4,0.3815\r
Oct-26,GB-CLOSURES-MUC-CLO,USD,FY27-Q1,0.3934\r
Oct-26,GB-CLOSURES-MUC-CLO,USD,FY27-Q2,0.4126\r
Oct-26,GB-CLOSURES-MUC-CLO,USD,FY27-Q3,0.4055\r
Oct-26,GB-CLOSURES-MUC-CLO,USD,FY27-Q4,0.3948\r
Oct-26,MX-SECONDAR-MUC-SEC,USD,FY25-Q1,0.4084\r
Oct-26,MX-SECONDAR-MUC-SEC,USD,FY25-Q2,0.4177\r
Oct-26,MX-SECONDAR-MUC-SEC,USD,FY25-Q3,0.4052\r
Oct-26,MX-SECONDAR-MUC-SEC,USD,FY25-Q4,0.42\r
Oct-26,MX-SECONDAR-MUC-SEC,USD,FY26-Q1,0.4031\r
Oct-26,MX-SECONDAR-MUC-SEC,USD,FY26-Q2,0.4195\r
Oct-26,MX-SECONDAR-MUC-SEC,USD,FY26-Q3,0.4054\r
Oct-26,MX-SECONDAR-MUC-SEC,USD,FY26-Q4,0.4074\r
Oct-26,MX-SECONDAR-MUC-SEC,USD,FY27-Q1,0.3874\r
Oct-26,MX-SECONDAR-MUC-SEC,USD,FY27-Q2,0.4048\r
Oct-26,MX-SECONDAR-MUC-SEC,USD,FY27-Q3,0.3889\r
Oct-26,MX-SECONDAR-MUC-SEC,USD,FY27-Q4,0.383\r
Oct-26,NL-SECONDAR-MUC-SEC,USD,FY25-Q1,0.4167\r
Oct-26,NL-SECONDAR-MUC-SEC,USD,FY25-Q2,0.4005\r
Oct-26,NL-SECONDAR-MUC-SEC,USD,FY25-Q3,0.4108\r
Oct-26,NL-SECONDAR-MUC-SEC,USD,FY25-Q4,0.4174\r
Oct-26,NL-SECONDAR-MUC-SEC,USD,FY26-Q1,0.3975\r
Oct-26,NL-SECONDAR-MUC-SEC,USD,FY26-Q2,0.398\r
Oct-26,NL-SECONDAR-MUC-SEC,USD,FY26-Q3,0.3846\r
Oct-26,NL-SECONDAR-MUC-SEC,USD,FY26-Q4,0.4187\r
Oct-26,NL-SECONDAR-MUC-SEC,USD,FY27-Q1,0.3863\r
Oct-26,NL-SECONDAR-MUC-SEC,USD,FY27-Q2,0.4128\r
Oct-26,NL-SECONDAR-MUC-SEC,USD,FY27-Q3,0.4018\r
Oct-26,NL-SECONDAR-MUC-SEC,USD,FY27-Q4,0.4083\r
Oct-26,TR-SECONDAR-MUC-SEC,USD,FY25-Q1,0.3886\r
Oct-26,TR-SECONDAR-MUC-SEC,USD,FY25-Q2,0.3982\r
Oct-26,TR-SECONDAR-MUC-SEC,USD,FY25-Q3,0.4037\r
Oct-26,TR-SECONDAR-MUC-SEC,USD,FY25-Q4,0.3886\r
Oct-26,TR-SECONDAR-MUC-SEC,USD,FY26-Q1,0.4159\r
Oct-26,TR-SECONDAR-MUC-SEC,USD,FY26-Q2,0.3827\r
Oct-26,TR-SECONDAR-MUC-SEC,USD,FY26-Q3,0.3891\r
Oct-26,TR-SECONDAR-MUC-SEC,USD,FY26-Q4,0.3979\r
Oct-26,TR-SECONDAR-MUC-SEC,USD,FY27-Q1,0.3957\r
Oct-26,TR-SECONDAR-MUC-SEC,USD,FY27-Q2,0.4103\r
Oct-26,TR-SECONDAR-MUC-SEC,USD,FY27-Q3,0.4045\r
Oct-26,TR-SECONDAR-MUC-SEC,USD,FY27-Q4,0.4028\r
Oct-26,TR-SWEETENE-MUC-SWE,USD,FY25-Q1,0.5596\r
Oct-26,TR-SWEETENE-MUC-SWE,USD,FY25-Q2,0.5516\r
Oct-26,TR-SWEETENE-MUC-SWE,USD,FY25-Q3,0.5689\r
Oct-26,TR-SWEETENE-MUC-SWE,USD,FY25-Q4,0.57\r
Oct-26,TR-SWEETENE-MUC-SWE,USD,FY26-Q1,0.5453\r
Oct-26,TR-SWEETENE-MUC-SWE,USD,FY26-Q2,0.5511\r
Oct-26,TR-SWEETENE-MUC-SWE,USD,FY26-Q3,0.5696\r
Oct-26,TR-SWEETENE-MUC-SWE,USD,FY26-Q4,0.5794\r
Oct-26,TR-SWEETENE-MUC-SWE,USD,FY27-Q1,0.5727\r
Oct-26,TR-SWEETENE-MUC-SWE,USD,FY27-Q2,0.5595\r
Oct-26,TR-SWEETENE-MUC-SWE,USD,FY27-Q3,0.5875\r
Oct-26,TR-SWEETENE-MUC-SWE,USD,FY27-Q4,0.5764\r
Oct-26,NL-SWEETENE-MUC-SWE,USD,FY25-Q1,0.5755\r
Oct-26,NL-SWEETENE-MUC-SWE,USD,FY25-Q2,0.5478\r
Oct-26,NL-SWEETENE-MUC-SWE,USD,FY25-Q3,0.5513\r
Oct-26,NL-SWEETENE-MUC-SWE,USD,FY25-Q4,0.5461\r
Oct-26,NL-SWEETENE-MUC-SWE,USD,FY26-Q1,0.5767\r
Oct-26,NL-SWEETENE-MUC-SWE,USD,FY26-Q2,0.5691\r
Oct-26,NL-SWEETENE-MUC-SWE,USD,FY26-Q3,0.5474\r
Oct-26,NL-SWEETENE-MUC-SWE,USD,FY26-Q4,0.5636\r
Oct-26,NL-SWEETENE-MUC-SWE,USD,FY27-Q1,0.5676\r
Oct-26,NL-SWEETENE-MUC-SWE,USD,FY27-Q2,0.5354\r
Oct-26,NL-SWEETENE-MUC-SWE,USD,FY27-Q3,0.5577\r
Oct-26,NL-SWEETENE-MUC-SWE,USD,FY27-Q4,0.5879\r
Oct-26,DE-SWEETENE-MUC-SWE,USD,FY25-Q1,0.5346\r
Oct-26,DE-SWEETENE-MUC-SWE,USD,FY25-Q2,0.5648\r
Oct-26,DE-SWEETENE-MUC-SWE,USD,FY25-Q3,0.5656\r
Oct-26,DE-SWEETENE-MUC-SWE,USD,FY25-Q4,0.5363\r
Oct-26,DE-SWEETENE-MUC-SWE,USD,FY26-Q1,0.5829\r
Oct-26,DE-SWEETENE-MUC-SWE,USD,FY26-Q2,0.5879\r
Oct-26,DE-SWEETENE-MUC-SWE,USD,FY26-Q3,0.5513\r
Oct-26,DE-SWEETENE-MUC-SWE,USD,FY26-Q4,0.5371\r
Oct-26,DE-SWEETENE-MUC-SWE,USD,FY27-Q1,0.5798\r
Oct-26,DE-SWEETENE-MUC-SWE,USD,FY27-Q2,0.5374\r
Oct-26,DE-SWEETENE-MUC-SWE,USD,FY27-Q3,0.5479\r
Oct-26,DE-SWEETENE-MUC-SWE,USD,FY27-Q4,0.5648\r
Oct-26,GB-SWEETENE-MUC-SWE,USD,FY25-Q1,0.5841\r
Oct-26,GB-SWEETENE-MUC-SWE,USD,FY25-Q2,0.5324\r
Oct-26,GB-SWEETENE-MUC-SWE,USD,FY25-Q3,0.5324\r
Oct-26,GB-SWEETENE-MUC-SWE,USD,FY25-Q4,0.5465\r
Oct-26,GB-SWEETENE-MUC-SWE,USD,FY26-Q1,0.5357\r
Oct-26,GB-SWEETENE-MUC-SWE,USD,FY26-Q2,0.5588\r
Oct-26,GB-SWEETENE-MUC-SWE,USD,FY26-Q3,0.573\r
Oct-26,GB-SWEETENE-MUC-SWE,USD,FY26-Q4,0.5653\r
Oct-26,GB-SWEETENE-MUC-SWE,USD,FY27-Q1,0.5408\r
Oct-26,GB-SWEETENE-MUC-SWE,USD,FY27-Q2,0.5366\r
Oct-26,GB-SWEETENE-MUC-SWE,USD,FY27-Q3,0.5374\r
Oct-26,GB-SWEETENE-MUC-SWE,USD,FY27-Q4,0.5396\r
Oct-26,NL-JUICES-MUC-JUI,USD,FY25-Q1,0.6387\r
Oct-26,NL-JUICES-MUC-JUI,USD,FY25-Q2,0.6176\r
Oct-26,NL-JUICES-MUC-JUI,USD,FY25-Q3,0.6378\r
Oct-26,NL-JUICES-MUC-JUI,USD,FY25-Q4,0.6271\r
Oct-26,NL-JUICES-MUC-JUI,USD,FY26-Q1,0.6196\r
Oct-26,NL-JUICES-MUC-JUI,USD,FY26-Q2,0.6243\r
Oct-26,NL-JUICES-MUC-JUI,USD,FY26-Q3,0.6262\r
Oct-26,NL-JUICES-MUC-JUI,USD,FY26-Q4,0.6279\r
Oct-26,NL-JUICES-MUC-JUI,USD,FY27-Q1,0.6436\r
Oct-26,NL-JUICES-MUC-JUI,USD,FY27-Q2,0.6649\r
Oct-26,NL-JUICES-MUC-JUI,USD,FY27-Q3,0.6161\r
Oct-26,NL-JUICES-MUC-JUI,USD,FY27-Q4,0.6372\r
Oct-26,TR-FP-4001-S011,USD,FY25-Q1,0.455\r
Oct-26,TR-FP-4001-S011,USD,FY25-Q2,0.4356\r
Oct-26,TR-FP-4001-S011,USD,FY25-Q3,0.4559\r
Oct-26,TR-FP-4001-S011,USD,FY25-Q4,0.4403\r
Oct-26,TR-FP-4001-S011,USD,FY26-Q1,0.452\r
Oct-26,TR-FP-4001-S011,USD,FY26-Q2,0.4605\r
Oct-26,TR-FP-4001-S011,USD,FY26-Q3,0.43\r
Oct-26,TR-FP-4001-S011,USD,FY26-Q4,0.4268\r
Oct-26,TR-FP-4001-S011,USD,FY27-Q1,0.4562\r
Oct-26,TR-FP-4001-S011,USD,FY27-Q2,0.4508\r
Oct-26,TR-FP-4001-S011,USD,FY27-Q3,0.4542\r
Oct-26,TR-FP-4001-S011,USD,FY27-Q4,0.4409\r
Oct-26,NL-FP-4001-S015,USD,FY25-Q1,0.4185\r
Oct-26,NL-FP-4001-S015,USD,FY25-Q2,0.4564\r
Oct-26,NL-FP-4001-S015,USD,FY25-Q3,0.4551\r
Oct-26,NL-FP-4001-S015,USD,FY25-Q4,0.4466\r
Oct-26,NL-FP-4001-S015,USD,FY26-Q1,0.4458\r
Oct-26,NL-FP-4001-S015,USD,FY26-Q2,0.4618\r
Oct-26,NL-FP-4001-S015,USD,FY26-Q3,0.4525\r
Oct-26,NL-FP-4001-S015,USD,FY26-Q4,0.4385\r
Oct-26,NL-FP-4001-S015,USD,FY27-Q1,0.4385\r
Oct-26,NL-FP-4001-S015,USD,FY27-Q2,0.4461\r
Oct-26,NL-FP-4001-S015,USD,FY27-Q3,0.46\r
Oct-26,NL-FP-4001-S015,USD,FY27-Q4,0.4379\r
Oct-26,DE-FP-4002-S017,USD,FY25-Q1,0.4974\r
Oct-26,DE-FP-4002-S017,USD,FY25-Q2,0.4825\r
Oct-26,DE-FP-4002-S017,USD,FY25-Q3,0.4991\r
Oct-26,DE-FP-4002-S017,USD,FY25-Q4,0.4592\r
Oct-26,DE-FP-4002-S017,USD,FY26-Q1,0.4641\r
Oct-26,DE-FP-4002-S017,USD,FY26-Q2,0.4955\r
Oct-26,DE-FP-4002-S017,USD,FY26-Q3,0.4582\r
Oct-26,DE-FP-4002-S017,USD,FY26-Q4,0.4997\r
Oct-26,DE-FP-4002-S017,USD,FY27-Q1,0.4738\r
Oct-26,DE-FP-4002-S017,USD,FY27-Q2,0.4698\r
Oct-26,DE-FP-4002-S017,USD,FY27-Q3,0.4968\r
Oct-26,DE-FP-4002-S017,USD,FY27-Q4,0.456\r
Oct-26,PL-FP-4002-S011,USD,FY25-Q1,0.486\r
Oct-26,PL-FP-4002-S011,USD,FY25-Q2,0.4917\r
Oct-26,PL-FP-4002-S011,USD,FY25-Q3,0.4963\r
Oct-26,PL-FP-4002-S011,USD,FY25-Q4,0.4742\r
Oct-26,PL-FP-4002-S011,USD,FY26-Q1,0.4562\r
Oct-26,PL-FP-4002-S011,USD,FY26-Q2,0.4799\r
Oct-26,PL-FP-4002-S011,USD,FY26-Q3,0.4705\r
Oct-26,PL-FP-4002-S011,USD,FY26-Q4,0.4717\r
Oct-26,PL-FP-4002-S011,USD,FY27-Q1,0.4597\r
Oct-26,PL-FP-4002-S011,USD,FY27-Q2,0.4752\r
Oct-26,PL-FP-4002-S011,USD,FY27-Q3,0.4837\r
Oct-26,PL-FP-4002-S011,USD,FY27-Q4,0.472\r
Oct-26,MX-FP-4002-S017,USD,FY25-Q1,0.4641\r
Oct-26,MX-FP-4002-S017,USD,FY25-Q2,0.4788\r
Oct-26,MX-FP-4002-S017,USD,FY25-Q3,0.4622\r
Oct-26,MX-FP-4002-S017,USD,FY25-Q4,0.5016\r
Oct-26,MX-FP-4002-S017,USD,FY26-Q1,0.4676\r
Oct-26,MX-FP-4002-S017,USD,FY26-Q2,0.4564\r
Oct-26,MX-FP-4002-S017,USD,FY26-Q3,0.4971\r
Oct-26,MX-FP-4002-S017,USD,FY26-Q4,0.4785\r
Oct-26,MX-FP-4002-S017,USD,FY27-Q1,0.4851\r
Oct-26,MX-FP-4002-S017,USD,FY27-Q2,0.488\r
Oct-26,MX-FP-4002-S017,USD,FY27-Q3,0.4755\r
Oct-26,MX-FP-4002-S017,USD,FY27-Q4,0.4624\r
Oct-26,GB-FP-4002-S017,USD,FY25-Q1,0.4695\r
Oct-26,GB-FP-4002-S017,USD,FY25-Q2,0.5037\r
Oct-26,GB-FP-4002-S017,USD,FY25-Q3,0.4616\r
Oct-26,GB-FP-4002-S017,USD,FY25-Q4,0.47\r
Oct-26,GB-FP-4002-S017,USD,FY26-Q1,0.4986\r
Oct-26,GB-FP-4002-S017,USD,FY26-Q2,0.4688\r
Oct-26,GB-FP-4002-S017,USD,FY26-Q3,0.474\r
Oct-26,GB-FP-4002-S017,USD,FY26-Q4,0.4883\r
Oct-26,GB-FP-4002-S017,USD,FY27-Q1,0.4586\r
Oct-26,GB-FP-4002-S017,USD,FY27-Q2,0.4724\r
Oct-26,GB-FP-4002-S017,USD,FY27-Q3,0.4873\r
Oct-26,GB-FP-4002-S017,USD,FY27-Q4,0.4972\r
`,E=`cycle,key,quarter,forecast_volume\r
Nov-25,PKG-1001-GB03-TH-N90-GBP,FY25-Q4,9166.79\r
Nov-25,PKG-1001-GB03-TH-N90-GBP,FY26-Q1,10998.04\r
Nov-25,PKG-1001-GB03-TH-N90-GBP,FY26-Q2,12998.28\r
Nov-25,PKG-1001-GB03-TH-N90-GBP,FY26-Q3,14971.84\r
Nov-25,PKG-1001-GB03-TH-N90-GBP,FY26-Q4,9729.32\r
Nov-25,PKG-1001-GB03-TH-N90-GBP,FY27-Q1,9546.88\r
Nov-25,PKG-1001-GB03-TH-N90-GBP,FY27-Q2,12795.14\r
Nov-25,PKG-1001-GB03-TH-N90-GBP,FY27-Q3,14390.78\r
Nov-25,PKG-1001-GB03-TH-N90-GBP,FY27-Q4,9374.18\r
Nov-25,PKG-1001-TR05-TH-N60-TRY,FY25-Q4,5905.71\r
Nov-25,PKG-1001-TR05-TH-N60-TRY,FY26-Q1,6610.16\r
Nov-25,PKG-1001-TR05-TH-N60-TRY,FY26-Q2,8008.95\r
Nov-25,PKG-1001-TR05-TH-N60-TRY,FY26-Q3,8241.08\r
Nov-25,PKG-1001-TR05-TH-N60-TRY,FY26-Q4,5457.79\r
Nov-25,PKG-1001-TR05-TH-N60-TRY,FY27-Q1,6622.35\r
Nov-25,PKG-1001-TR05-TH-N60-TRY,FY27-Q2,8432.4\r
Nov-25,PKG-1001-TR05-TH-N60-TRY,FY27-Q3,9725.92\r
Nov-25,PKG-1001-TR05-TH-N60-TRY,FY27-Q4,5848.88\r
Nov-25,PKG-1002-DE01-TH-N30-EUR,FY25-Q4,10962.36\r
Nov-25,PKG-1002-DE01-TH-N30-EUR,FY26-Q1,11600.38\r
Nov-25,PKG-1002-DE01-TH-N30-EUR,FY26-Q2,14903.67\r
Nov-25,PKG-1002-DE01-TH-N30-EUR,FY26-Q3,19174.48\r
Nov-25,PKG-1002-DE01-TH-N30-EUR,FY26-Q4,11212.82\r
Nov-25,PKG-1002-DE01-TH-N30-EUR,FY27-Q1,12514.25\r
Nov-25,PKG-1002-DE01-TH-N30-EUR,FY27-Q2,17132.36\r
Nov-25,PKG-1002-DE01-TH-N30-EUR,FY27-Q3,19919.4\r
Nov-25,PKG-1002-DE01-TH-N30-EUR,FY27-Q4,11274.73\r
Nov-25,PKG-1002-PL04-TH-N90-USD,FY25-Q4,12154.8\r
Nov-25,PKG-1002-PL04-TH-N90-USD,FY26-Q1,15224.46\r
Nov-25,PKG-1002-PL04-TH-N90-USD,FY26-Q2,17685.47\r
Nov-25,PKG-1002-PL04-TH-N90-USD,FY26-Q3,22595.01\r
Nov-25,PKG-1002-PL04-TH-N90-USD,FY26-Q4,14009.13\r
Nov-25,PKG-1002-PL04-TH-N90-USD,FY27-Q1,16842.79\r
Nov-25,PKG-1002-PL04-TH-N90-USD,FY27-Q2,19579.07\r
Nov-25,PKG-1002-PL04-TH-N90-USD,FY27-Q3,22815.77\r
Nov-25,PKG-1002-PL04-TH-N90-USD,FY27-Q4,14879.96\r
Nov-25,PKG-1002-GB03-TH-N90-USD,FY25-Q4,13817.37\r
Nov-25,PKG-1002-GB03-TH-N90-USD,FY26-Q1,14938.42\r
Nov-25,PKG-1002-GB03-TH-N90-USD,FY26-Q2,20402.34\r
Nov-25,PKG-1002-GB03-TH-N90-USD,FY26-Q3,22490.45\r
Nov-25,PKG-1002-GB03-TH-N90-USD,FY26-Q4,14856.76\r
Nov-25,PKG-1002-GB03-TH-N90-USD,FY27-Q1,15322.9\r
Nov-25,PKG-1002-GB03-TH-N90-USD,FY27-Q2,20866.29\r
Nov-25,PKG-1002-GB03-TH-N90-USD,FY27-Q3,21333.7\r
Nov-25,PKG-1002-GB03-TH-N90-USD,FY27-Q4,13433.88\r
Nov-25,PKG-1003-PL04-TH-N90-PLN,FY25-Q4,15701.51\r
Nov-25,PKG-1003-PL04-TH-N90-PLN,FY26-Q1,16804.83\r
Nov-25,PKG-1003-PL04-TH-N90-PLN,FY26-Q2,21239.31\r
Nov-25,PKG-1003-PL04-TH-N90-PLN,FY26-Q3,23997.51\r
Nov-25,PKG-1003-PL04-TH-N90-PLN,FY26-Q4,14790.36\r
Nov-25,PKG-1003-PL04-TH-N90-PLN,FY27-Q1,17718.17\r
Nov-25,PKG-1003-PL04-TH-N90-PLN,FY27-Q2,21597.22\r
Nov-25,PKG-1003-PL04-TH-N90-PLN,FY27-Q3,24910.18\r
Nov-25,PKG-1003-PL04-TH-N90-PLN,FY27-Q4,15648.43\r
Nov-25,PKG-1003-TR05-TH-N30-TRY,FY25-Q4,10726.55\r
Nov-25,PKG-1003-TR05-TH-N30-TRY,FY26-Q1,13919.04\r
Nov-25,PKG-1003-TR05-TH-N30-TRY,FY26-Q2,17039.1\r
Nov-25,PKG-1003-TR05-TH-N30-TRY,FY26-Q3,20436.51\r
Nov-25,PKG-1003-TR05-TH-N30-TRY,FY26-Q4,12303.45\r
Nov-25,PKG-1003-TR05-TH-N30-TRY,FY27-Q1,13063.14\r
Nov-25,PKG-1003-TR05-TH-N30-TRY,FY27-Q2,17298.4\r
Nov-25,PKG-1003-TR05-TH-N30-TRY,FY27-Q3,17297.06\r
Nov-25,PKG-1003-TR05-TH-N30-TRY,FY27-Q4,13497.46\r
Nov-25,PKG-1004-PL04-TH-N30-PLN,FY25-Q4,9457.32\r
Nov-25,PKG-1004-PL04-TH-N30-PLN,FY26-Q1,10555.62\r
Nov-25,PKG-1004-PL04-TH-N30-PLN,FY26-Q2,13151.71\r
Nov-25,PKG-1004-PL04-TH-N30-PLN,FY26-Q3,14652.28\r
Nov-25,PKG-1004-PL04-TH-N30-PLN,FY26-Q4,9582.49\r
Nov-25,PKG-1004-PL04-TH-N30-PLN,FY27-Q1,10436.5\r
Nov-25,PKG-1004-PL04-TH-N30-PLN,FY27-Q2,14661.05\r
Nov-25,PKG-1004-PL04-TH-N30-PLN,FY27-Q3,14876.68\r
Nov-25,PKG-1004-PL04-TH-N30-PLN,FY27-Q4,9196.53\r
Nov-25,PKG-1004-NL02-TH-N90-EUR,FY25-Q4,5845.92\r
Nov-25,PKG-1004-NL02-TH-N90-EUR,FY26-Q1,6406.48\r
Nov-25,PKG-1004-NL02-TH-N90-EUR,FY26-Q2,8178.17\r
Nov-25,PKG-1004-NL02-TH-N90-EUR,FY26-Q3,9081.45\r
Nov-25,PKG-1004-NL02-TH-N90-EUR,FY26-Q4,6147.13\r
Nov-25,PKG-1004-NL02-TH-N90-EUR,FY27-Q1,6728.52\r
Nov-25,PKG-1004-NL02-TH-N90-EUR,FY27-Q2,9623.06\r
Nov-25,PKG-1004-NL02-TH-N90-EUR,FY27-Q3,9859.0\r
Nov-25,PKG-1004-NL02-TH-N90-EUR,FY27-Q4,5689.84\r
Nov-25,PKG-1004-MX06-TH-N60-MXN,FY25-Q4,7983.55\r
Nov-25,PKG-1004-MX06-TH-N60-MXN,FY26-Q1,8631.37\r
Nov-25,PKG-1004-MX06-TH-N60-MXN,FY26-Q2,12008.73\r
Nov-25,PKG-1004-MX06-TH-N60-MXN,FY26-Q3,14095.9\r
Nov-25,PKG-1004-MX06-TH-N60-MXN,FY26-Q4,7802.68\r
Nov-25,PKG-1004-MX06-TH-N60-MXN,FY27-Q1,10331.98\r
Nov-25,PKG-1004-MX06-TH-N60-MXN,FY27-Q2,13358.03\r
Nov-25,PKG-1004-MX06-TH-N60-MXN,FY27-Q3,13358.68\r
Nov-25,PKG-1004-MX06-TH-N60-MXN,FY27-Q4,9312.82\r
Nov-25,PKG-1005-TR05-TH-N30-TRY,FY25-Q4,15315.13\r
Nov-25,PKG-1005-TR05-TH-N30-TRY,FY26-Q1,13454.04\r
Nov-25,PKG-1005-TR05-TH-N30-TRY,FY26-Q2,19537.75\r
Nov-25,PKG-1005-TR05-TH-N30-TRY,FY26-Q3,24004.1\r
Nov-25,PKG-1005-TR05-TH-N30-TRY,FY26-Q4,14705.83\r
Nov-25,PKG-1005-TR05-TH-N30-TRY,FY27-Q1,14032.32\r
Nov-25,PKG-1005-TR05-TH-N30-TRY,FY27-Q2,18704.97\r
Nov-25,PKG-1005-TR05-TH-N30-TRY,FY27-Q3,0.0\r
Nov-25,PKG-1005-TR05-TH-N30-TRY,FY27-Q4,0.0\r
Nov-25,PKG-1005-PL04-TH-N90-PLN,FY25-Q4,7136.2\r
Nov-25,PKG-1005-PL04-TH-N90-PLN,FY26-Q1,8074.61\r
Nov-25,PKG-1005-PL04-TH-N90-PLN,FY26-Q2,9310.81\r
Nov-25,PKG-1005-PL04-TH-N90-PLN,FY26-Q3,11132.77\r
Nov-25,PKG-1005-PL04-TH-N90-PLN,FY26-Q4,7813.08\r
Nov-25,PKG-1005-PL04-TH-N90-PLN,FY27-Q1,8463.27\r
Nov-25,PKG-1005-PL04-TH-N90-PLN,FY27-Q2,10609.71\r
Nov-25,PKG-1005-PL04-TH-N90-PLN,FY27-Q3,0.0\r
Nov-25,PKG-1005-PL04-TH-N90-PLN,FY27-Q4,0.0\r
Nov-25,PKG-1005-GB03-TH-N90-GBP,FY25-Q4,7662.44\r
Nov-25,PKG-1005-GB03-TH-N90-GBP,FY26-Q1,8128.7\r
Nov-25,PKG-1005-GB03-TH-N90-GBP,FY26-Q2,10177.68\r
Nov-25,PKG-1005-GB03-TH-N90-GBP,FY26-Q3,10699.17\r
Nov-25,PKG-1005-GB03-TH-N90-GBP,FY26-Q4,6861.46\r
Nov-25,PKG-1005-GB03-TH-N90-GBP,FY27-Q1,8120.7\r
Nov-25,PKG-1005-GB03-TH-N90-GBP,FY27-Q2,10757.01\r
Nov-25,PKG-1005-GB03-TH-N90-GBP,FY27-Q3,12200.64\r
Nov-25,PKG-1005-GB03-TH-N90-GBP,FY27-Q4,7791.85\r
Nov-25,PKG-1006-GB03-TH-N90-GBP,FY25-Q4,442.47\r
Nov-25,PKG-1006-GB03-TH-N90-GBP,FY26-Q1,471.46\r
Nov-25,PKG-1006-GB03-TH-N90-GBP,FY26-Q2,574.68\r
Nov-25,PKG-1006-GB03-TH-N90-GBP,FY26-Q3,679.54\r
Nov-25,PKG-1006-GB03-TH-N90-GBP,FY26-Q4,456.62\r
Nov-25,PKG-1006-GB03-TH-N90-GBP,FY27-Q1,468.6\r
Nov-25,PKG-1006-GB03-TH-N90-GBP,FY27-Q2,631.69\r
Nov-25,PKG-1006-GB03-TH-N90-GBP,FY27-Q3,638.3\r
Nov-25,PKG-1006-GB03-TH-N90-GBP,FY27-Q4,439.44\r
Nov-25,PKG-1006-DE01-TH-N90-EUR,FY25-Q4,441.56\r
Nov-25,PKG-1006-DE01-TH-N90-EUR,FY26-Q1,491.87\r
Nov-25,PKG-1006-DE01-TH-N90-EUR,FY26-Q2,663.75\r
Nov-25,PKG-1006-DE01-TH-N90-EUR,FY26-Q3,715.91\r
Nov-25,PKG-1006-DE01-TH-N90-EUR,FY26-Q4,490.38\r
Nov-25,PKG-1006-DE01-TH-N90-EUR,FY27-Q1,546.99\r
Nov-25,PKG-1006-DE01-TH-N90-EUR,FY27-Q2,632.64\r
Nov-25,PKG-1006-DE01-TH-N90-EUR,FY27-Q3,751.62\r
Nov-25,PKG-1006-DE01-TH-N90-EUR,FY27-Q4,487.56\r
Nov-25,PKG-1006-NL02-TH-N60-EUR,FY25-Q4,900.39\r
Nov-25,PKG-1006-NL02-TH-N60-EUR,FY26-Q1,1003.11\r
Nov-25,PKG-1006-NL02-TH-N60-EUR,FY26-Q2,1375.61\r
Nov-25,PKG-1006-NL02-TH-N60-EUR,FY26-Q3,1555.43\r
Nov-25,PKG-1006-NL02-TH-N60-EUR,FY26-Q4,1067.11\r
Nov-25,PKG-1006-NL02-TH-N60-EUR,FY27-Q1,1051.82\r
Nov-25,PKG-1006-NL02-TH-N60-EUR,FY27-Q2,1474.51\r
Nov-25,PKG-1006-NL02-TH-N60-EUR,FY27-Q3,1492.12\r
Nov-25,PKG-1006-NL02-TH-N60-EUR,FY27-Q4,956.22\r
Nov-25,PKG-1007-MX06-KG-N60-MXN,FY25-Q4,26195.87\r
Nov-25,PKG-1007-MX06-KG-N60-MXN,FY26-Q1,27895.03\r
Nov-25,PKG-1007-MX06-KG-N60-MXN,FY26-Q2,35678.47\r
Nov-25,PKG-1007-MX06-KG-N60-MXN,FY26-Q3,37202.96\r
Nov-25,PKG-1007-MX06-KG-N60-MXN,FY26-Q4,27453.3\r
Nov-25,PKG-1007-MX06-KG-N60-MXN,FY27-Q1,27357.48\r
Nov-25,PKG-1007-MX06-KG-N60-MXN,FY27-Q2,38115.72\r
Nov-25,PKG-1007-MX06-KG-N60-MXN,FY27-Q3,37517.89\r
Nov-25,PKG-1007-MX06-KG-N60-MXN,FY27-Q4,27409.37\r
Nov-25,PKG-1007-NL02-KG-N90-EUR,FY25-Q4,36356.06\r
Nov-25,PKG-1007-NL02-KG-N90-EUR,FY26-Q1,42384.15\r
Nov-25,PKG-1007-NL02-KG-N90-EUR,FY26-Q2,58503.15\r
Nov-25,PKG-1007-NL02-KG-N90-EUR,FY26-Q3,55401.22\r
Nov-25,PKG-1007-NL02-KG-N90-EUR,FY26-Q4,36378.85\r
Nov-25,PKG-1007-NL02-KG-N90-EUR,FY27-Q1,42522.52\r
Nov-25,PKG-1007-NL02-KG-N90-EUR,FY27-Q2,51225.45\r
Nov-25,PKG-1007-NL02-KG-N90-EUR,FY27-Q3,60729.38\r
Nov-25,PKG-1007-NL02-KG-N90-EUR,FY27-Q4,35949.67\r
Nov-25,PKG-1007-TR05-KG-N30-TRY,FY25-Q4,33194.5\r
Nov-25,PKG-1007-TR05-KG-N30-TRY,FY26-Q1,38948.99\r
Nov-25,PKG-1007-TR05-KG-N30-TRY,FY26-Q2,51813.16\r
Nov-25,PKG-1007-TR05-KG-N30-TRY,FY26-Q3,57520.19\r
Nov-25,PKG-1007-TR05-KG-N30-TRY,FY26-Q4,35271.72\r
Nov-25,PKG-1007-TR05-KG-N30-TRY,FY27-Q1,39738.94\r
Nov-25,PKG-1007-TR05-KG-N30-TRY,FY27-Q2,53137.82\r
Nov-25,PKG-1007-TR05-KG-N30-TRY,FY27-Q3,60270.03\r
Nov-25,PKG-1007-TR05-KG-N30-TRY,FY27-Q4,37210.4\r
Nov-25,PKG-1008-DE01-TH-N60-EUR,FY25-Q4,212.11\r
Nov-25,PKG-1008-DE01-TH-N60-EUR,FY26-Q1,227.57\r
Nov-25,PKG-1008-DE01-TH-N60-EUR,FY26-Q2,304.7\r
Nov-25,PKG-1008-DE01-TH-N60-EUR,FY26-Q3,331.06\r
Nov-25,PKG-1008-DE01-TH-N60-EUR,FY26-Q4,214.34\r
Nov-25,PKG-1008-DE01-TH-N60-EUR,FY27-Q1,263.7\r
Nov-25,PKG-1008-DE01-TH-N60-EUR,FY27-Q2,345.79\r
Nov-25,PKG-1008-DE01-TH-N60-EUR,FY27-Q3,320.54\r
Nov-25,PKG-1008-DE01-TH-N60-EUR,FY27-Q4,222.55\r
Nov-25,PKG-1008-TR05-TH-N90-TRY,FY25-Q4,312.95\r
Nov-25,PKG-1008-TR05-TH-N90-TRY,FY26-Q1,324.0\r
Nov-25,PKG-1008-TR05-TH-N90-TRY,FY26-Q2,450.81\r
Nov-25,PKG-1008-TR05-TH-N90-TRY,FY26-Q3,515.71\r
Nov-25,PKG-1008-TR05-TH-N90-TRY,FY26-Q4,307.83\r
Nov-25,PKG-1008-TR05-TH-N90-TRY,FY27-Q1,340.48\r
Nov-25,PKG-1008-TR05-TH-N90-TRY,FY27-Q2,437.16\r
Nov-25,PKG-1008-TR05-TH-N90-TRY,FY27-Q3,0.0\r
Nov-25,PKG-1008-TR05-TH-N90-TRY,FY27-Q4,0.0\r
Nov-25,PKG-1009-NL02-TH-N30-EUR,FY25-Q4,12550.74\r
Nov-25,PKG-1009-NL02-TH-N30-EUR,FY26-Q1,14208.48\r
Nov-25,PKG-1009-NL02-TH-N30-EUR,FY26-Q2,18638.26\r
Nov-25,PKG-1009-NL02-TH-N30-EUR,FY26-Q3,19199.07\r
Nov-25,PKG-1009-NL02-TH-N30-EUR,FY26-Q4,12064.53\r
Nov-25,PKG-1009-NL02-TH-N30-EUR,FY27-Q1,14765.7\r
Nov-25,PKG-1009-NL02-TH-N30-EUR,FY27-Q2,19004.51\r
Nov-25,PKG-1009-NL02-TH-N30-EUR,FY27-Q3,0.0\r
Nov-25,PKG-1009-NL02-TH-N30-EUR,FY27-Q4,0.0\r
Nov-25,PKG-1009-DE01-TH-N90-EUR,FY25-Q4,3831.03\r
Nov-25,PKG-1009-DE01-TH-N90-EUR,FY26-Q1,4624.01\r
Nov-25,PKG-1009-DE01-TH-N90-EUR,FY26-Q2,6195.65\r
Nov-25,PKG-1009-DE01-TH-N90-EUR,FY26-Q3,6836.59\r
Nov-25,PKG-1009-DE01-TH-N90-EUR,FY26-Q4,4243.8\r
Nov-25,PKG-1009-DE01-TH-N90-EUR,FY27-Q1,5102.68\r
Nov-25,PKG-1009-DE01-TH-N90-EUR,FY27-Q2,5690.27\r
Nov-25,PKG-1009-DE01-TH-N90-EUR,FY27-Q3,6671.16\r
Nov-25,PKG-1009-DE01-TH-N90-EUR,FY27-Q4,4573.06\r
Nov-25,PKG-1009-PL04-TH-N30-PLN,FY25-Q4,5681.68\r
Nov-25,PKG-1009-PL04-TH-N30-PLN,FY26-Q1,6049.14\r
Nov-25,PKG-1009-PL04-TH-N30-PLN,FY26-Q2,8338.64\r
Nov-25,PKG-1009-PL04-TH-N30-PLN,FY26-Q3,9432.25\r
Nov-25,PKG-1009-PL04-TH-N30-PLN,FY26-Q4,6331.19\r
Nov-25,PKG-1009-PL04-TH-N30-PLN,FY27-Q1,6663.04\r
Nov-25,PKG-1009-PL04-TH-N30-PLN,FY27-Q2,9182.83\r
Nov-25,PKG-1009-PL04-TH-N30-PLN,FY27-Q3,9215.49\r
Nov-25,PKG-1009-PL04-TH-N30-PLN,FY27-Q4,6613.35\r
Nov-25,PKG-1009-TR05-TH-N90-TRY,FY25-Q4,7926.89\r
Nov-25,PKG-1009-TR05-TH-N90-TRY,FY26-Q1,8627.1\r
Nov-25,PKG-1009-TR05-TH-N90-TRY,FY26-Q2,12589.78\r
Nov-25,PKG-1009-TR05-TH-N90-TRY,FY26-Q3,12910.82\r
Nov-25,PKG-1009-TR05-TH-N90-TRY,FY26-Q4,8036.39\r
Nov-25,PKG-1009-TR05-TH-N90-TRY,FY27-Q1,9277.0\r
Nov-25,PKG-1009-TR05-TH-N90-TRY,FY27-Q2,11035.88\r
Nov-25,PKG-1009-TR05-TH-N90-TRY,FY27-Q3,13274.21\r
Nov-25,PKG-1009-TR05-TH-N90-TRY,FY27-Q4,8099.19\r
Nov-25,PKG-1010-PL04-EA-N30-PLN,FY25-Q4,25557.31\r
Nov-25,PKG-1010-PL04-EA-N30-PLN,FY26-Q1,29551.2\r
Nov-25,PKG-1010-PL04-EA-N30-PLN,FY26-Q2,38093.08\r
Nov-25,PKG-1010-PL04-EA-N30-PLN,FY26-Q3,42107.41\r
Nov-25,PKG-1010-PL04-EA-N30-PLN,FY26-Q4,26374.76\r
Nov-25,PKG-1010-PL04-EA-N30-PLN,FY27-Q1,30839.0\r
Nov-25,PKG-1010-PL04-EA-N30-PLN,FY27-Q2,40121.43\r
Nov-25,PKG-1010-PL04-EA-N30-PLN,FY27-Q3,48253.33\r
Nov-25,PKG-1010-PL04-EA-N30-PLN,FY27-Q4,27626.3\r
Nov-25,PKG-1010-GB03-EA-N30-GBP,FY25-Q4,23561.48\r
Nov-25,PKG-1010-GB03-EA-N30-GBP,FY26-Q1,24880.47\r
Nov-25,PKG-1010-GB03-EA-N30-GBP,FY26-Q2,36722.71\r
Nov-25,PKG-1010-GB03-EA-N30-GBP,FY26-Q3,35366.5\r
Nov-25,PKG-1010-GB03-EA-N30-GBP,FY26-Q4,25334.89\r
Nov-25,PKG-1010-GB03-EA-N30-GBP,FY27-Q1,27246.91\r
Nov-25,PKG-1010-GB03-EA-N30-GBP,FY27-Q2,35066.8\r
Nov-25,PKG-1010-GB03-EA-N30-GBP,FY27-Q3,36370.67\r
Nov-25,PKG-1010-GB03-EA-N30-GBP,FY27-Q4,25579.13\r
Nov-25,PKG-1010-MX06-EA-N60-MXN,FY25-Q4,10492.83\r
Nov-25,PKG-1010-MX06-EA-N60-MXN,FY26-Q1,12180.83\r
Nov-25,PKG-1010-MX06-EA-N60-MXN,FY26-Q2,18532.02\r
Nov-25,PKG-1010-MX06-EA-N60-MXN,FY26-Q3,16947.94\r
Nov-25,PKG-1010-MX06-EA-N60-MXN,FY26-Q4,11495.28\r
Nov-25,PKG-1010-MX06-EA-N60-MXN,FY27-Q1,13194.9\r
Nov-25,PKG-1010-MX06-EA-N60-MXN,FY27-Q2,18090.35\r
Nov-25,PKG-1010-MX06-EA-N60-MXN,FY27-Q3,20893.56\r
Nov-25,PKG-1010-MX06-EA-N60-MXN,FY27-Q4,13870.31\r
Nov-25,ING-2001-TR05-KG-N90-TRY,FY25-Q4,1312583.78\r
Nov-25,ING-2001-TR05-KG-N90-TRY,FY26-Q1,1367548.59\r
Nov-25,ING-2001-TR05-KG-N90-TRY,FY26-Q2,2064123.01\r
Nov-25,ING-2001-TR05-KG-N90-TRY,FY26-Q3,1842307.52\r
Nov-25,ING-2001-TR05-KG-N90-TRY,FY26-Q4,1416514.31\r
Nov-25,ING-2001-TR05-KG-N90-TRY,FY27-Q1,1430590.16\r
Nov-25,ING-2001-TR05-KG-N90-TRY,FY27-Q2,1863758.12\r
Nov-25,ING-2001-TR05-KG-N90-TRY,FY27-Q3,2346407.73\r
Nov-25,ING-2001-TR05-KG-N90-TRY,FY27-Q4,1484833.64\r
Nov-25,ING-2001-NL02-KG-N60-EUR,FY25-Q4,528756.92\r
Nov-25,ING-2001-NL02-KG-N60-EUR,FY26-Q1,604701.03\r
Nov-25,ING-2001-NL02-KG-N60-EUR,FY26-Q2,819818.45\r
Nov-25,ING-2001-NL02-KG-N60-EUR,FY26-Q3,826715.99\r
Nov-25,ING-2001-NL02-KG-N60-EUR,FY26-Q4,496421.13\r
Nov-25,ING-2001-NL02-KG-N60-EUR,FY27-Q1,599550.23\r
Nov-25,ING-2001-NL02-KG-N60-EUR,FY27-Q2,853947.48\r
Nov-25,ING-2001-NL02-KG-N60-EUR,FY27-Q3,964195.63\r
Nov-25,ING-2001-NL02-KG-N60-EUR,FY27-Q4,593671.38\r
Nov-25,ING-2001-NL02-KG-N90-EUR,FY25-Q4,625871.95\r
Nov-25,ING-2001-NL02-KG-N90-EUR,FY26-Q1,732069.63\r
Nov-25,ING-2001-NL02-KG-N90-EUR,FY26-Q2,977456.82\r
Nov-25,ING-2001-NL02-KG-N90-EUR,FY26-Q3,1136482.03\r
Nov-25,ING-2001-NL02-KG-N90-EUR,FY26-Q4,633023.0\r
Nov-25,ING-2001-NL02-KG-N90-EUR,FY27-Q1,750134.06\r
Nov-25,ING-2001-NL02-KG-N90-EUR,FY27-Q2,921641.07\r
Nov-25,ING-2001-NL02-KG-N90-EUR,FY27-Q3,1083894.14\r
Nov-25,ING-2001-NL02-KG-N90-EUR,FY27-Q4,657499.91\r
Nov-25,ING-2001-DE01-KG-N60-EUR,FY25-Q4,706320.55\r
Nov-25,ING-2001-DE01-KG-N60-EUR,FY26-Q1,828604.41\r
Nov-25,ING-2001-DE01-KG-N60-EUR,FY26-Q2,1240054.44\r
Nov-25,ING-2001-DE01-KG-N60-EUR,FY26-Q3,1233636.13\r
Nov-25,ING-2001-DE01-KG-N60-EUR,FY26-Q4,814818.07\r
Nov-25,ING-2001-DE01-KG-N60-EUR,FY27-Q1,854006.86\r
Nov-25,ING-2001-DE01-KG-N60-EUR,FY27-Q2,1157154.84\r
Nov-25,ING-2001-DE01-KG-N60-EUR,FY27-Q3,1236771.33\r
Nov-25,ING-2001-DE01-KG-N60-EUR,FY27-Q4,861526.93\r
Nov-25,ING-2001-DE01-KG-N90-EUR,FY25-Q4,309246.08\r
Nov-25,ING-2001-DE01-KG-N90-EUR,FY26-Q1,336076.8\r
Nov-25,ING-2001-DE01-KG-N90-EUR,FY26-Q2,445885.79\r
Nov-25,ING-2001-DE01-KG-N90-EUR,FY26-Q3,519546.25\r
Nov-25,ING-2001-DE01-KG-N90-EUR,FY26-Q4,342595.57\r
Nov-25,ING-2001-DE01-KG-N90-EUR,FY27-Q1,368919.19\r
Nov-25,ING-2001-DE01-KG-N90-EUR,FY27-Q2,417029.21\r
Nov-25,ING-2001-DE01-KG-N90-EUR,FY27-Q3,487625.42\r
Nov-25,ING-2001-DE01-KG-N90-EUR,FY27-Q4,338676.84\r
Nov-25,ING-2001-GB03-KG-N90-GBP,FY25-Q4,1296710.33\r
Nov-25,ING-2001-GB03-KG-N90-GBP,FY26-Q1,1543094.85\r
Nov-25,ING-2001-GB03-KG-N90-GBP,FY26-Q2,1863024.68\r
Nov-25,ING-2001-GB03-KG-N90-GBP,FY26-Q3,2221884.18\r
Nov-25,ING-2001-GB03-KG-N90-GBP,FY26-Q4,1468249.34\r
Nov-25,ING-2001-GB03-KG-N90-GBP,FY27-Q1,1688057.39\r
Nov-25,ING-2001-GB03-KG-N90-GBP,FY27-Q2,1829471.74\r
Nov-25,ING-2001-GB03-KG-N90-GBP,FY27-Q3,2117185.91\r
Nov-25,ING-2001-GB03-KG-N90-GBP,FY27-Q4,1535161.14\r
Nov-25,ING-2002-GB03-KG-N90-GBP,FY25-Q4,648878.78\r
Nov-25,ING-2002-GB03-KG-N90-GBP,FY26-Q1,829725.32\r
Nov-25,ING-2002-GB03-KG-N90-GBP,FY26-Q2,1019509.58\r
Nov-25,ING-2002-GB03-KG-N90-GBP,FY26-Q3,1092988.07\r
Nov-25,ING-2002-GB03-KG-N90-GBP,FY26-Q4,753427.59\r
Nov-25,ING-2002-GB03-KG-N90-GBP,FY27-Q1,770004.03\r
Nov-25,ING-2002-GB03-KG-N90-GBP,FY27-Q2,983833.4\r
Nov-25,ING-2002-GB03-KG-N90-GBP,FY27-Q3,1152639.32\r
Nov-25,ING-2002-GB03-KG-N90-GBP,FY27-Q4,779876.72\r
Nov-25,ING-2002-TR05-KG-N60-TRY,FY25-Q4,299771.36\r
Nov-25,ING-2002-TR05-KG-N60-TRY,FY26-Q1,333160.91\r
Nov-25,ING-2002-TR05-KG-N60-TRY,FY26-Q2,472120.76\r
Nov-25,ING-2002-TR05-KG-N60-TRY,FY26-Q3,529079.42\r
Nov-25,ING-2002-TR05-KG-N60-TRY,FY26-Q4,347027.04\r
Nov-25,ING-2002-TR05-KG-N60-TRY,FY27-Q1,356240.53\r
Nov-25,ING-2002-TR05-KG-N60-TRY,FY27-Q2,461482.7\r
Nov-25,ING-2002-TR05-KG-N60-TRY,FY27-Q3,484385.75\r
Nov-25,ING-2002-TR05-KG-N60-TRY,FY27-Q4,341250.87\r
Nov-25,ING-2002-TR05-KG-N90-TRY,FY25-Q4,165136.94\r
Nov-25,ING-2002-TR05-KG-N90-TRY,FY26-Q1,193949.94\r
Nov-25,ING-2002-TR05-KG-N90-TRY,FY26-Q2,256339.28\r
Nov-25,ING-2002-TR05-KG-N90-TRY,FY26-Q3,261884.35\r
Nov-25,ING-2002-TR05-KG-N90-TRY,FY26-Q4,181225.7\r
Nov-25,ING-2002-TR05-KG-N90-TRY,FY27-Q1,200607.4\r
Nov-25,ING-2002-TR05-KG-N90-TRY,FY27-Q2,273504.55\r
Nov-25,ING-2002-TR05-KG-N90-TRY,FY27-Q3,322356.54\r
Nov-25,ING-2002-TR05-KG-N90-TRY,FY27-Q4,197365.89\r
Nov-25,ING-2002-NL02-KG-N90-EUR,FY25-Q4,278805.89\r
Nov-25,ING-2002-NL02-KG-N90-EUR,FY26-Q1,280639.38\r
Nov-25,ING-2002-NL02-KG-N90-EUR,FY26-Q2,369843.53\r
Nov-25,ING-2002-NL02-KG-N90-EUR,FY26-Q3,432391.12\r
Nov-25,ING-2002-NL02-KG-N90-EUR,FY26-Q4,281369.99\r
Nov-25,ING-2002-NL02-KG-N90-EUR,FY27-Q1,345093.25\r
Nov-25,ING-2002-NL02-KG-N90-EUR,FY27-Q2,410618.21\r
Nov-25,ING-2002-NL02-KG-N90-EUR,FY27-Q3,402324.74\r
Nov-25,ING-2002-NL02-KG-N90-EUR,FY27-Q4,296572.16\r
Nov-25,ING-2003-NL02-KG-N60-EUR,FY25-Q4,55115.95\r
Nov-25,ING-2003-NL02-KG-N60-EUR,FY26-Q1,63030.57\r
Nov-25,ING-2003-NL02-KG-N60-EUR,FY26-Q2,77173.96\r
Nov-25,ING-2003-NL02-KG-N60-EUR,FY26-Q3,95061.81\r
Nov-25,ING-2003-NL02-KG-N60-EUR,FY26-Q4,55509.09\r
Nov-25,ING-2003-NL02-KG-N60-EUR,FY27-Q1,65100.09\r
Nov-25,ING-2003-NL02-KG-N60-EUR,FY27-Q2,96658.18\r
Nov-25,ING-2003-NL02-KG-N60-EUR,FY27-Q3,101961.88\r
Nov-25,ING-2003-NL02-KG-N60-EUR,FY27-Q4,58570.44\r
Nov-25,ING-2003-TR05-KG-N60-USD,FY25-Q4,96476.08\r
Nov-25,ING-2003-TR05-KG-N60-USD,FY26-Q1,105924.65\r
Nov-25,ING-2003-TR05-KG-N60-USD,FY26-Q2,137910.14\r
Nov-25,ING-2003-TR05-KG-N60-USD,FY26-Q3,162726.8\r
Nov-25,ING-2003-TR05-KG-N60-USD,FY26-Q4,101057.33\r
Nov-25,ING-2003-TR05-KG-N60-USD,FY27-Q1,111511.4\r
Nov-25,ING-2003-TR05-KG-N60-USD,FY27-Q2,137341.02\r
Nov-25,ING-2003-TR05-KG-N60-USD,FY27-Q3,158135.75\r
Nov-25,ING-2003-TR05-KG-N60-USD,FY27-Q4,103240.67\r
Nov-25,ING-2004-PL04-KG-N30-PLN,FY25-Q4,38344.25\r
Nov-25,ING-2004-PL04-KG-N30-PLN,FY26-Q1,42611.79\r
Nov-25,ING-2004-PL04-KG-N30-PLN,FY26-Q2,56617.41\r
Nov-25,ING-2004-PL04-KG-N30-PLN,FY26-Q3,62063.92\r
Nov-25,ING-2004-PL04-KG-N30-PLN,FY26-Q4,38087.96\r
Nov-25,ING-2004-PL04-KG-N30-PLN,FY27-Q1,46614.27\r
Nov-25,ING-2004-PL04-KG-N30-PLN,FY27-Q2,56738.07\r
Nov-25,ING-2004-PL04-KG-N30-PLN,FY27-Q3,64441.82\r
Nov-25,ING-2004-PL04-KG-N30-PLN,FY27-Q4,46289.13\r
Nov-25,ING-2004-GB03-KG-N90-GBP,FY25-Q4,88740.84\r
Nov-25,ING-2004-GB03-KG-N90-GBP,FY26-Q1,86248.08\r
Nov-25,ING-2004-GB03-KG-N90-GBP,FY26-Q2,114953.39\r
Nov-25,ING-2004-GB03-KG-N90-GBP,FY26-Q3,122586.91\r
Nov-25,ING-2004-GB03-KG-N90-GBP,FY26-Q4,91738.61\r
Nov-25,ING-2004-GB03-KG-N90-GBP,FY27-Q1,95604.43\r
Nov-25,ING-2004-GB03-KG-N90-GBP,FY27-Q2,125484.17\r
Nov-25,ING-2004-GB03-KG-N90-GBP,FY27-Q3,145532.48\r
Nov-25,ING-2004-GB03-KG-N90-GBP,FY27-Q4,91795.49\r
Nov-25,ING-2004-NL02-KG-N60-EUR,FY25-Q4,25390.07\r
Nov-25,ING-2004-NL02-KG-N60-EUR,FY26-Q1,27642.5\r
Nov-25,ING-2004-NL02-KG-N60-EUR,FY26-Q2,31838.79\r
Nov-25,ING-2004-NL02-KG-N60-EUR,FY26-Q3,39208.68\r
Nov-25,ING-2004-NL02-KG-N60-EUR,FY26-Q4,24888.45\r
Nov-25,ING-2004-NL02-KG-N60-EUR,FY27-Q1,26216.65\r
Nov-25,ING-2004-NL02-KG-N60-EUR,FY27-Q2,35302.39\r
Nov-25,ING-2004-NL02-KG-N60-EUR,FY27-Q3,35221.87\r
Nov-25,ING-2004-NL02-KG-N60-EUR,FY27-Q4,23166.66\r
Nov-25,ING-2004-DE01-KG-N60-EUR,FY25-Q4,31642.61\r
Nov-25,ING-2004-DE01-KG-N60-EUR,FY26-Q1,33589.95\r
Nov-25,ING-2004-DE01-KG-N60-EUR,FY26-Q2,48919.65\r
Nov-25,ING-2004-DE01-KG-N60-EUR,FY26-Q3,48906.67\r
Nov-25,ING-2004-DE01-KG-N60-EUR,FY26-Q4,36564.63\r
Nov-25,ING-2004-DE01-KG-N60-EUR,FY27-Q1,37706.23\r
Nov-25,ING-2004-DE01-KG-N60-EUR,FY27-Q2,50886.39\r
Nov-25,ING-2004-DE01-KG-N60-EUR,FY27-Q3,59812.58\r
Nov-25,ING-2004-DE01-KG-N60-EUR,FY27-Q4,32641.62\r
Nov-25,ING-2005-MX06-KG-N90-MXN,FY25-Q4,41972.64\r
Nov-25,ING-2005-MX06-KG-N90-MXN,FY26-Q1,40488.32\r
Nov-25,ING-2005-MX06-KG-N90-MXN,FY26-Q2,54249.53\r
Nov-25,ING-2005-MX06-KG-N90-MXN,FY26-Q3,57686.55\r
Nov-25,ING-2005-MX06-KG-N90-MXN,FY26-Q4,37770.47\r
Nov-25,ING-2005-MX06-KG-N90-MXN,FY27-Q1,45834.2\r
Nov-25,ING-2005-MX06-KG-N90-MXN,FY27-Q2,55784.84\r
Nov-25,ING-2005-MX06-KG-N90-MXN,FY27-Q3,64575.03\r
Nov-25,ING-2005-MX06-KG-N90-MXN,FY27-Q4,37728.13\r
Nov-25,ING-2005-GB03-KG-N60-GBP,FY25-Q4,23145.93\r
Nov-25,ING-2005-GB03-KG-N60-GBP,FY26-Q1,22950.77\r
Nov-25,ING-2005-GB03-KG-N60-GBP,FY26-Q2,35500.42\r
Nov-25,ING-2005-GB03-KG-N60-GBP,FY26-Q3,37325.65\r
Nov-25,ING-2005-GB03-KG-N60-GBP,FY26-Q4,24528.62\r
Nov-25,ING-2005-GB03-KG-N60-GBP,FY27-Q1,27380.18\r
Nov-25,ING-2005-GB03-KG-N60-GBP,FY27-Q2,35067.75\r
Nov-25,ING-2005-GB03-KG-N60-GBP,FY27-Q3,35458.6\r
Nov-25,ING-2005-GB03-KG-N60-GBP,FY27-Q4,24471.2\r
Nov-25,ING-2005-NL02-KG-N60-EUR,FY25-Q4,20321.67\r
Nov-25,ING-2005-NL02-KG-N60-EUR,FY26-Q1,21231.79\r
Nov-25,ING-2005-NL02-KG-N60-EUR,FY26-Q2,29599.42\r
Nov-25,ING-2005-NL02-KG-N60-EUR,FY26-Q3,29180.57\r
Nov-25,ING-2005-NL02-KG-N60-EUR,FY26-Q4,18969.41\r
Nov-25,ING-2005-NL02-KG-N60-EUR,FY27-Q1,21978.34\r
Nov-25,ING-2005-NL02-KG-N60-EUR,FY27-Q2,29653.56\r
Nov-25,ING-2005-NL02-KG-N60-EUR,FY27-Q3,34478.33\r
Nov-25,ING-2005-NL02-KG-N60-EUR,FY27-Q4,21207.16\r
Nov-25,ING-2006-GB03-KG-N90-GBP,FY25-Q4,441745.54\r
Nov-25,ING-2006-GB03-KG-N90-GBP,FY26-Q1,444868.73\r
Nov-25,ING-2006-GB03-KG-N90-GBP,FY26-Q2,626714.83\r
Nov-25,ING-2006-GB03-KG-N90-GBP,FY26-Q3,705121.8\r
Nov-25,ING-2006-GB03-KG-N90-GBP,FY26-Q4,493997.89\r
Nov-25,ING-2006-GB03-KG-N90-GBP,FY27-Q1,543770.07\r
Nov-25,ING-2006-GB03-KG-N90-GBP,FY27-Q2,618946.52\r
Nov-25,ING-2006-GB03-KG-N90-GBP,FY27-Q3,772922.06\r
Nov-25,ING-2006-GB03-KG-N90-GBP,FY27-Q4,423922.6\r
Nov-25,ING-2006-NL02-KG-N90-EUR,FY25-Q4,470258.95\r
Nov-25,ING-2006-NL02-KG-N90-EUR,FY26-Q1,505352.4\r
Nov-25,ING-2006-NL02-KG-N90-EUR,FY26-Q2,677427.26\r
Nov-25,ING-2006-NL02-KG-N90-EUR,FY26-Q3,631422.08\r
Nov-25,ING-2006-NL02-KG-N90-EUR,FY26-Q4,441450.78\r
Nov-25,ING-2006-NL02-KG-N90-EUR,FY27-Q1,551605.11\r
Nov-25,ING-2006-NL02-KG-N90-EUR,FY27-Q2,675506.97\r
Nov-25,ING-2006-NL02-KG-N90-EUR,FY27-Q3,728759.72\r
Nov-25,ING-2006-NL02-KG-N90-EUR,FY27-Q4,423544.36\r
Nov-25,ING-2006-DE01-KG-N60-EUR,FY25-Q4,337779.08\r
Nov-25,ING-2006-DE01-KG-N60-EUR,FY26-Q1,329894.35\r
Nov-25,ING-2006-DE01-KG-N60-EUR,FY26-Q2,517838.61\r
Nov-25,ING-2006-DE01-KG-N60-EUR,FY26-Q3,543713.99\r
Nov-25,ING-2006-DE01-KG-N60-EUR,FY26-Q4,332547.64\r
Nov-25,ING-2006-DE01-KG-N60-EUR,FY27-Q1,405704.78\r
Nov-25,ING-2006-DE01-KG-N60-EUR,FY27-Q2,473207.61\r
Nov-25,ING-2006-DE01-KG-N60-EUR,FY27-Q3,539291.94\r
Nov-25,ING-2006-DE01-KG-N60-EUR,FY27-Q4,320010.86\r
Nov-25,ING-2006-PL04-KG-N30-PLN,FY25-Q4,570589.35\r
Nov-25,ING-2006-PL04-KG-N30-PLN,FY26-Q1,680010.05\r
Nov-25,ING-2006-PL04-KG-N30-PLN,FY26-Q2,818802.06\r
Nov-25,ING-2006-PL04-KG-N30-PLN,FY26-Q3,968687.8\r
Nov-25,ING-2006-PL04-KG-N30-PLN,FY26-Q4,675362.59\r
Nov-25,ING-2006-PL04-KG-N30-PLN,FY27-Q1,678302.88\r
Nov-25,ING-2006-PL04-KG-N30-PLN,FY27-Q2,878966.08\r
Nov-25,ING-2006-PL04-KG-N30-PLN,FY27-Q3,1033810.62\r
Nov-25,ING-2006-PL04-KG-N30-PLN,FY27-Q4,602348.15\r
Nov-25,ING-2007-GB03-KG-N90-GBP,FY25-Q4,1039.52\r
Nov-25,ING-2007-GB03-KG-N90-GBP,FY26-Q1,1014.26\r
Nov-25,ING-2007-GB03-KG-N90-GBP,FY26-Q2,1549.8\r
Nov-25,ING-2007-GB03-KG-N90-GBP,FY26-Q3,1476.76\r
Nov-25,ING-2007-GB03-KG-N90-GBP,FY26-Q4,970.06\r
Nov-25,ING-2007-GB03-KG-N90-GBP,FY27-Q1,1028.64\r
Nov-25,ING-2007-GB03-KG-N90-GBP,FY27-Q2,1556.44\r
Nov-25,ING-2007-GB03-KG-N90-GBP,FY27-Q3,1681.31\r
Nov-25,ING-2007-GB03-KG-N90-GBP,FY27-Q4,1070.71\r
Nov-25,ING-2007-TR05-KG-N30-TRY,FY25-Q4,1299.77\r
Nov-25,ING-2007-TR05-KG-N30-TRY,FY26-Q1,1495.36\r
Nov-25,ING-2007-TR05-KG-N30-TRY,FY26-Q2,2072.14\r
Nov-25,ING-2007-TR05-KG-N30-TRY,FY26-Q3,2100.18\r
Nov-25,ING-2007-TR05-KG-N30-TRY,FY26-Q4,1379.88\r
Nov-25,ING-2007-TR05-KG-N30-TRY,FY27-Q1,1532.65\r
Nov-25,ING-2007-TR05-KG-N30-TRY,FY27-Q2,1871.69\r
Nov-25,ING-2007-TR05-KG-N30-TRY,FY27-Q3,2130.54\r
Nov-25,ING-2007-TR05-KG-N30-TRY,FY27-Q4,1619.48\r
Nov-25,ING-2007-NL02-KG-N90-EUR,FY25-Q4,1341.39\r
Nov-25,ING-2007-NL02-KG-N90-EUR,FY26-Q1,1380.74\r
Nov-25,ING-2007-NL02-KG-N90-EUR,FY26-Q2,1847.61\r
Nov-25,ING-2007-NL02-KG-N90-EUR,FY26-Q3,2236.03\r
Nov-25,ING-2007-NL02-KG-N90-EUR,FY26-Q4,1560.08\r
Nov-25,ING-2007-NL02-KG-N90-EUR,FY27-Q1,1649.62\r
Nov-25,ING-2007-NL02-KG-N90-EUR,FY27-Q2,2092.31\r
Nov-25,ING-2007-NL02-KG-N90-EUR,FY27-Q3,2356.09\r
Nov-25,ING-2007-NL02-KG-N90-EUR,FY27-Q4,1410.52\r
Nov-25,FF-3001-DE01-L-N60-EUR,FY25-Q4,8789.47\r
Nov-25,FF-3001-DE01-L-N60-EUR,FY26-Q1,8418.77\r
Nov-25,FF-3001-DE01-L-N60-EUR,FY26-Q2,11685.76\r
Nov-25,FF-3001-DE01-L-N60-EUR,FY26-Q3,12138.21\r
Nov-25,FF-3001-DE01-L-N60-EUR,FY26-Q4,8051.75\r
Nov-25,FF-3001-DE01-L-N60-EUR,FY27-Q1,8904.61\r
Nov-25,FF-3001-DE01-L-N60-EUR,FY27-Q2,12309.57\r
Nov-25,FF-3001-DE01-L-N60-EUR,FY27-Q3,14350.9\r
Nov-25,FF-3001-DE01-L-N60-EUR,FY27-Q4,8666.79\r
Nov-25,FF-3001-PL04-L-N90-PLN,FY25-Q4,3633.48\r
Nov-25,FF-3001-PL04-L-N90-PLN,FY26-Q1,4134.42\r
Nov-25,FF-3001-PL04-L-N90-PLN,FY26-Q2,5849.91\r
Nov-25,FF-3001-PL04-L-N90-PLN,FY26-Q3,6101.55\r
Nov-25,FF-3001-PL04-L-N90-PLN,FY26-Q4,3841.55\r
Nov-25,FF-3001-PL04-L-N90-PLN,FY27-Q1,4493.58\r
Nov-25,FF-3001-PL04-L-N90-PLN,FY27-Q2,5647.79\r
Nov-25,FF-3001-PL04-L-N90-PLN,FY27-Q3,6211.51\r
Nov-25,FF-3001-PL04-L-N90-PLN,FY27-Q4,4102.89\r
Nov-25,FF-3001-GB03-L-N60-GBP,FY25-Q4,7969.31\r
Nov-25,FF-3001-GB03-L-N60-GBP,FY26-Q1,8882.41\r
Nov-25,FF-3001-GB03-L-N60-GBP,FY26-Q2,11241.02\r
Nov-25,FF-3001-GB03-L-N60-GBP,FY26-Q3,11783.35\r
Nov-25,FF-3001-GB03-L-N60-GBP,FY26-Q4,8554.68\r
Nov-25,FF-3001-GB03-L-N60-GBP,FY27-Q1,8292.21\r
Nov-25,FF-3001-GB03-L-N60-GBP,FY27-Q2,11409.24\r
Nov-25,FF-3001-GB03-L-N60-GBP,FY27-Q3,12111.86\r
Nov-25,FF-3001-GB03-L-N60-GBP,FY27-Q4,7923.78\r
Nov-25,FF-3001-TR05-L-N90-TRY,FY25-Q4,10459.78\r
Nov-25,FF-3001-TR05-L-N90-TRY,FY26-Q1,10967.17\r
Nov-25,FF-3001-TR05-L-N90-TRY,FY26-Q2,16823.63\r
Nov-25,FF-3001-TR05-L-N90-TRY,FY26-Q3,15173.04\r
Nov-25,FF-3001-TR05-L-N90-TRY,FY26-Q4,10768.15\r
Nov-25,FF-3001-TR05-L-N90-TRY,FY27-Q1,12062.2\r
Nov-25,FF-3001-TR05-L-N90-TRY,FY27-Q2,15366.2\r
Nov-25,FF-3001-TR05-L-N90-TRY,FY27-Q3,17198.96\r
Nov-25,FF-3001-TR05-L-N90-TRY,FY27-Q4,11005.59\r
Nov-25,FF-3002-GB03-L-N60-GBP,FY25-Q4,5878.37\r
Nov-25,FF-3002-GB03-L-N60-GBP,FY26-Q1,5726.92\r
Nov-25,FF-3002-GB03-L-N60-GBP,FY26-Q2,8493.48\r
Nov-25,FF-3002-GB03-L-N60-GBP,FY26-Q3,8215.87\r
Nov-25,FF-3002-GB03-L-N60-GBP,FY26-Q4,5489.67\r
Nov-25,FF-3002-GB03-L-N60-GBP,FY27-Q1,6172.22\r
Nov-25,FF-3002-GB03-L-N60-GBP,FY27-Q2,8129.62\r
Nov-25,FF-3002-GB03-L-N60-GBP,FY27-Q3,9393.7\r
Nov-25,FF-3002-GB03-L-N60-GBP,FY27-Q4,5911.78\r
Nov-25,FF-3002-MX06-L-N60-MXN,FY25-Q4,2522.44\r
Nov-25,FF-3002-MX06-L-N60-MXN,FY26-Q1,2807.16\r
Nov-25,FF-3002-MX06-L-N60-MXN,FY26-Q2,3375.88\r
Nov-25,FF-3002-MX06-L-N60-MXN,FY26-Q3,3624.03\r
Nov-25,FF-3002-MX06-L-N60-MXN,FY26-Q4,2479.67\r
Nov-25,FF-3002-MX06-L-N60-MXN,FY27-Q1,2577.93\r
Nov-25,FF-3002-MX06-L-N60-MXN,FY27-Q2,3491.07\r
Nov-25,FF-3002-MX06-L-N60-MXN,FY27-Q3,3430.79\r
Nov-25,FF-3002-MX06-L-N60-MXN,FY27-Q4,2474.89\r
Nov-25,FF-3002-PL04-L-N60-PLN,FY25-Q4,5226.2\r
Nov-25,FF-3002-PL04-L-N60-PLN,FY26-Q1,5437.0\r
Nov-25,FF-3002-PL04-L-N60-PLN,FY26-Q2,7571.24\r
Nov-25,FF-3002-PL04-L-N60-PLN,FY26-Q3,8348.14\r
Nov-25,FF-3002-PL04-L-N60-PLN,FY26-Q4,5827.37\r
Nov-25,FF-3002-PL04-L-N60-PLN,FY27-Q1,6179.62\r
Nov-25,FF-3002-PL04-L-N60-PLN,FY27-Q2,8339.1\r
Nov-25,FF-3002-PL04-L-N60-PLN,FY27-Q3,8465.71\r
Nov-25,FF-3002-PL04-L-N60-PLN,FY27-Q4,5591.46\r
Nov-25,FF-3002-TR05-L-N60-TRY,FY25-Q4,1585.33\r
Nov-25,FF-3002-TR05-L-N60-TRY,FY26-Q1,1799.29\r
Nov-25,FF-3002-TR05-L-N60-TRY,FY26-Q2,2268.15\r
Nov-25,FF-3002-TR05-L-N60-TRY,FY26-Q3,2273.5\r
Nov-25,FF-3002-TR05-L-N60-TRY,FY26-Q4,1579.52\r
Nov-25,FF-3002-TR05-L-N60-TRY,FY27-Q1,1935.29\r
Nov-25,FF-3002-TR05-L-N60-TRY,FY27-Q2,2602.07\r
Nov-25,FF-3002-TR05-L-N60-TRY,FY27-Q3,2764.38\r
Nov-25,FF-3002-TR05-L-N60-TRY,FY27-Q4,1725.47\r
Nov-25,FF-3002-TR05-L-N90-TRY,FY25-Q4,2319.25\r
Nov-25,FF-3002-TR05-L-N90-TRY,FY26-Q1,2891.82\r
Nov-25,FF-3002-TR05-L-N90-TRY,FY26-Q2,3545.44\r
Nov-25,FF-3002-TR05-L-N90-TRY,FY26-Q3,3565.37\r
Nov-25,FF-3002-TR05-L-N90-TRY,FY26-Q4,2661.71\r
Nov-25,FF-3002-TR05-L-N90-TRY,FY27-Q1,2780.09\r
Nov-25,FF-3002-TR05-L-N90-TRY,FY27-Q2,3840.49\r
Nov-25,FF-3002-TR05-L-N90-TRY,FY27-Q3,4098.05\r
Nov-25,FF-3002-TR05-L-N90-TRY,FY27-Q4,2488.71\r
Nov-25,FF-3003-MX06-KG-N60-MXN,FY25-Q4,19946.96\r
Nov-25,FF-3003-MX06-KG-N60-MXN,FY26-Q1,20852.13\r
Nov-25,FF-3003-MX06-KG-N60-MXN,FY26-Q2,28289.89\r
Nov-25,FF-3003-MX06-KG-N60-MXN,FY26-Q3,28932.0\r
Nov-25,FF-3003-MX06-KG-N60-MXN,FY26-Q4,19237.61\r
Nov-25,FF-3003-MX06-KG-N60-MXN,FY27-Q1,21138.34\r
Nov-25,FF-3003-MX06-KG-N60-MXN,FY27-Q2,29175.49\r
Nov-25,FF-3003-MX06-KG-N60-MXN,FY27-Q3,29330.77\r
Nov-25,FF-3003-MX06-KG-N60-MXN,FY27-Q4,0.0\r
Nov-25,FF-3003-TR05-KG-N60-TRY,FY25-Q4,16410.95\r
Nov-25,FF-3003-TR05-KG-N60-TRY,FY26-Q1,16216.36\r
Nov-25,FF-3003-TR05-KG-N60-TRY,FY26-Q2,22067.55\r
Nov-25,FF-3003-TR05-KG-N60-TRY,FY26-Q3,23887.68\r
Nov-25,FF-3003-TR05-KG-N60-TRY,FY26-Q4,18146.87\r
Nov-25,FF-3003-TR05-KG-N60-TRY,FY27-Q1,18890.04\r
Nov-25,FF-3003-TR05-KG-N60-TRY,FY27-Q2,24313.8\r
Nov-25,FF-3003-TR05-KG-N60-TRY,FY27-Q3,24487.94\r
Nov-25,FF-3003-TR05-KG-N60-TRY,FY27-Q4,17610.44\r
Nov-25,FF-3003-PL04-KG-N60-PLN,FY25-Q4,25319.72\r
Nov-25,FF-3003-PL04-KG-N60-PLN,FY26-Q1,28830.54\r
Nov-25,FF-3003-PL04-KG-N60-PLN,FY26-Q2,38918.65\r
Nov-25,FF-3003-PL04-KG-N60-PLN,FY26-Q3,37326.43\r
Nov-25,FF-3003-PL04-KG-N60-PLN,FY26-Q4,27103.95\r
Nov-25,FF-3003-PL04-KG-N60-PLN,FY27-Q1,27230.74\r
Nov-25,FF-3003-PL04-KG-N60-PLN,FY27-Q2,37034.69\r
Nov-25,FF-3003-PL04-KG-N60-PLN,FY27-Q3,38871.95\r
Nov-25,FF-3003-PL04-KG-N60-PLN,FY27-Q4,29205.82\r
Nov-25,FF-3003-NL02-KG-N30-EUR,FY25-Q4,20821.33\r
Nov-25,FF-3003-NL02-KG-N30-EUR,FY26-Q1,24206.78\r
Nov-25,FF-3003-NL02-KG-N30-EUR,FY26-Q2,29445.66\r
Nov-25,FF-3003-NL02-KG-N30-EUR,FY26-Q3,30735.36\r
Nov-25,FF-3003-NL02-KG-N30-EUR,FY26-Q4,20694.37\r
Nov-25,FF-3003-NL02-KG-N30-EUR,FY27-Q1,24067.75\r
Nov-25,FF-3003-NL02-KG-N30-EUR,FY27-Q2,29158.25\r
Nov-25,FF-3003-NL02-KG-N30-EUR,FY27-Q3,34383.27\r
Nov-25,FF-3003-NL02-KG-N30-EUR,FY27-Q4,21056.66\r
Nov-25,FP-4001-MX06-TH-N60-USD,FY25-Q4,857.78\r
Nov-25,FP-4001-MX06-TH-N60-USD,FY26-Q1,780.42\r
Nov-25,FP-4001-MX06-TH-N60-USD,FY26-Q2,1056.56\r
Nov-25,FP-4001-MX06-TH-N60-USD,FY26-Q3,1193.82\r
Nov-25,FP-4001-MX06-TH-N60-USD,FY26-Q4,775.99\r
Nov-25,FP-4001-MX06-TH-N60-USD,FY27-Q1,795.25\r
Nov-25,FP-4001-MX06-TH-N60-USD,FY27-Q2,1098.55\r
Nov-25,FP-4001-MX06-TH-N60-USD,FY27-Q3,1312.13\r
Nov-25,FP-4001-MX06-TH-N60-USD,FY27-Q4,826.16\r
Nov-25,FP-4001-TR05-TH-N60-TRY,FY25-Q4,495.7\r
Nov-25,FP-4001-TR05-TH-N60-TRY,FY26-Q1,508.55\r
Nov-25,FP-4001-TR05-TH-N60-TRY,FY26-Q2,703.87\r
Nov-25,FP-4001-TR05-TH-N60-TRY,FY26-Q3,725.08\r
Nov-25,FP-4001-TR05-TH-N60-TRY,FY26-Q4,432.57\r
Nov-25,FP-4001-TR05-TH-N60-TRY,FY27-Q1,521.89\r
Nov-25,FP-4001-TR05-TH-N60-TRY,FY27-Q2,655.2\r
Nov-25,FP-4001-TR05-TH-N60-TRY,FY27-Q3,749.7\r
Nov-25,FP-4001-TR05-TH-N60-TRY,FY27-Q4,457.96\r
Nov-25,FP-4001-NL02-TH-N60-EUR,FY25-Q4,1183.41\r
Nov-25,FP-4001-NL02-TH-N60-EUR,FY26-Q1,1252.91\r
Nov-25,FP-4001-NL02-TH-N60-EUR,FY26-Q2,1592.37\r
Nov-25,FP-4001-NL02-TH-N60-EUR,FY26-Q3,1713.08\r
Nov-25,FP-4001-NL02-TH-N60-EUR,FY26-Q4,1343.47\r
Nov-25,FP-4001-NL02-TH-N60-EUR,FY27-Q1,1411.01\r
Nov-25,FP-4001-NL02-TH-N60-EUR,FY27-Q2,1799.31\r
Nov-25,FP-4001-NL02-TH-N60-EUR,FY27-Q3,2019.19\r
Nov-25,FP-4001-NL02-TH-N60-EUR,FY27-Q4,1321.34\r
Nov-25,FP-4002-DE01-TH-N90-EUR,FY25-Q4,823.12\r
Nov-25,FP-4002-DE01-TH-N90-EUR,FY26-Q1,847.95\r
Nov-25,FP-4002-DE01-TH-N90-EUR,FY26-Q2,1376.26\r
Nov-25,FP-4002-DE01-TH-N90-EUR,FY26-Q3,1232.55\r
Nov-25,FP-4002-DE01-TH-N90-EUR,FY26-Q4,828.62\r
Nov-25,FP-4002-DE01-TH-N90-EUR,FY27-Q1,951.71\r
Nov-25,FP-4002-DE01-TH-N90-EUR,FY27-Q2,1208.96\r
Nov-25,FP-4002-DE01-TH-N90-EUR,FY27-Q3,1406.19\r
Nov-25,FP-4002-DE01-TH-N90-EUR,FY27-Q4,952.79\r
Nov-25,FP-4002-PL04-TH-N60-PLN,FY25-Q4,947.66\r
Nov-25,FP-4002-PL04-TH-N60-PLN,FY26-Q1,1019.89\r
Nov-25,FP-4002-PL04-TH-N60-PLN,FY26-Q2,1423.17\r
Nov-25,FP-4002-PL04-TH-N60-PLN,FY26-Q3,1411.48\r
Nov-25,FP-4002-PL04-TH-N60-PLN,FY26-Q4,960.74\r
Nov-25,FP-4002-PL04-TH-N60-PLN,FY27-Q1,1083.31\r
Nov-25,FP-4002-PL04-TH-N60-PLN,FY27-Q2,1523.17\r
Nov-25,FP-4002-PL04-TH-N60-PLN,FY27-Q3,1688.03\r
Nov-25,FP-4002-PL04-TH-N60-PLN,FY27-Q4,1067.08\r
Nov-25,FP-4002-MX06-TH-N60-MXN,FY25-Q4,320.43\r
Nov-25,FP-4002-MX06-TH-N60-MXN,FY26-Q1,360.0\r
Nov-25,FP-4002-MX06-TH-N60-MXN,FY26-Q2,519.39\r
Nov-25,FP-4002-MX06-TH-N60-MXN,FY26-Q3,520.16\r
Nov-25,FP-4002-MX06-TH-N60-MXN,FY26-Q4,363.4\r
Nov-25,FP-4002-MX06-TH-N60-MXN,FY27-Q1,361.25\r
Nov-25,FP-4002-MX06-TH-N60-MXN,FY27-Q2,491.5\r
Nov-25,FP-4002-MX06-TH-N60-MXN,FY27-Q3,539.2\r
Nov-25,FP-4002-MX06-TH-N60-MXN,FY27-Q4,324.4\r
Nov-25,FP-4002-GB03-TH-N60-GBP,FY25-Q4,861.4\r
Nov-25,FP-4002-GB03-TH-N60-GBP,FY26-Q1,966.96\r
Nov-25,FP-4002-GB03-TH-N60-GBP,FY26-Q2,1352.7\r
Nov-25,FP-4002-GB03-TH-N60-GBP,FY26-Q3,1461.55\r
Nov-25,FP-4002-GB03-TH-N60-GBP,FY26-Q4,974.61\r
Nov-25,FP-4002-GB03-TH-N60-GBP,FY27-Q1,1056.54\r
Nov-25,FP-4002-GB03-TH-N60-GBP,FY27-Q2,1366.31\r
Nov-25,FP-4002-GB03-TH-N60-GBP,FY27-Q3,1483.91\r
Nov-25,FP-4002-GB03-TH-N60-GBP,FY27-Q4,0.0\r
Nov-25,PKG-5009-NL02-TH-N30-EUR,FY25-Q4,0.0\r
Nov-25,PKG-5009-NL02-TH-N30-EUR,FY26-Q1,0.0\r
Nov-25,PKG-5009-NL02-TH-N30-EUR,FY26-Q2,0.0\r
Nov-25,PKG-5009-NL02-TH-N30-EUR,FY26-Q3,0.0\r
Nov-25,PKG-5009-NL02-TH-N30-EUR,FY26-Q4,0.0\r
Nov-25,PKG-5009-NL02-TH-N30-EUR,FY27-Q1,0.0\r
Nov-25,PKG-5009-NL02-TH-N30-EUR,FY27-Q2,0.0\r
Nov-25,PKG-5009-NL02-TH-N30-EUR,FY27-Q3,0.0\r
Nov-25,PKG-5009-NL02-TH-N30-EUR,FY27-Q4,0.0\r
Nov-25,PKG-5005-TR05-TH-N30-TRY,FY25-Q4,0.0\r
Nov-25,PKG-5005-TR05-TH-N30-TRY,FY26-Q1,0.0\r
Nov-25,PKG-5005-TR05-TH-N30-TRY,FY26-Q2,0.0\r
Nov-25,PKG-5005-TR05-TH-N30-TRY,FY26-Q3,0.0\r
Nov-25,PKG-5005-TR05-TH-N30-TRY,FY26-Q4,0.0\r
Nov-25,PKG-5005-TR05-TH-N30-TRY,FY27-Q1,0.0\r
Nov-25,PKG-5005-TR05-TH-N30-TRY,FY27-Q2,0.0\r
Nov-25,PKG-5005-TR05-TH-N30-TRY,FY27-Q3,0.0\r
Nov-25,PKG-5005-TR05-TH-N30-TRY,FY27-Q4,0.0\r
Nov-25,PKG-5005-PL04-TH-N90-PLN,FY25-Q4,0.0\r
Nov-25,PKG-5005-PL04-TH-N90-PLN,FY26-Q1,0.0\r
Nov-25,PKG-5005-PL04-TH-N90-PLN,FY26-Q2,0.0\r
Nov-25,PKG-5005-PL04-TH-N90-PLN,FY26-Q3,0.0\r
Nov-25,PKG-5005-PL04-TH-N90-PLN,FY26-Q4,0.0\r
Nov-25,PKG-5005-PL04-TH-N90-PLN,FY27-Q1,0.0\r
Nov-25,PKG-5005-PL04-TH-N90-PLN,FY27-Q2,0.0\r
Nov-25,PKG-5005-PL04-TH-N90-PLN,FY27-Q3,0.0\r
Nov-25,PKG-5005-PL04-TH-N90-PLN,FY27-Q4,0.0\r
Nov-25,PKG-5008-TR05-TH-N90-TRY,FY25-Q4,0.0\r
Nov-25,PKG-5008-TR05-TH-N90-TRY,FY26-Q1,0.0\r
Nov-25,PKG-5008-TR05-TH-N90-TRY,FY26-Q2,0.0\r
Nov-25,PKG-5008-TR05-TH-N90-TRY,FY26-Q3,0.0\r
Nov-25,PKG-5008-TR05-TH-N90-TRY,FY26-Q4,0.0\r
Nov-25,PKG-5008-TR05-TH-N90-TRY,FY27-Q1,0.0\r
Nov-25,PKG-5008-TR05-TH-N90-TRY,FY27-Q2,0.0\r
Nov-25,PKG-5008-TR05-TH-N90-TRY,FY27-Q3,0.0\r
Nov-25,PKG-5008-TR05-TH-N90-TRY,FY27-Q4,0.0\r
Feb-26,PKG-1001-GB03-TH-N90-GBP,FY26-Q1,10405.38\r
Feb-26,PKG-1001-GB03-TH-N90-GBP,FY26-Q2,12880.14\r
Feb-26,PKG-1001-GB03-TH-N90-GBP,FY26-Q3,14426.29\r
Feb-26,PKG-1001-GB03-TH-N90-GBP,FY26-Q4,9775.96\r
Feb-26,PKG-1001-GB03-TH-N90-GBP,FY27-Q1,9805.31\r
Feb-26,PKG-1001-GB03-TH-N90-GBP,FY27-Q2,13211.71\r
Feb-26,PKG-1001-GB03-TH-N90-GBP,FY27-Q3,15114.87\r
Feb-26,PKG-1001-GB03-TH-N90-GBP,FY27-Q4,9138.31\r
Feb-26,PKG-1001-TR05-TH-N60-TRY,FY26-Q1,6469.17\r
Feb-26,PKG-1001-TR05-TH-N60-TRY,FY26-Q2,7963.98\r
Feb-26,PKG-1001-TR05-TH-N60-TRY,FY26-Q3,8566.62\r
Feb-26,PKG-1001-TR05-TH-N60-TRY,FY26-Q4,5606.38\r
Feb-26,PKG-1001-TR05-TH-N60-TRY,FY27-Q1,6753.18\r
Feb-26,PKG-1001-TR05-TH-N60-TRY,FY27-Q2,8741.66\r
Feb-26,PKG-1001-TR05-TH-N60-TRY,FY27-Q3,9214.12\r
Feb-26,PKG-1001-TR05-TH-N60-TRY,FY27-Q4,5773.75\r
Feb-26,PKG-1002-DE01-TH-N30-EUR,FY26-Q1,11476.41\r
Feb-26,PKG-1002-DE01-TH-N30-EUR,FY26-Q2,14304.3\r
Feb-26,PKG-1002-DE01-TH-N30-EUR,FY26-Q3,18524.01\r
Feb-26,PKG-1002-DE01-TH-N30-EUR,FY26-Q4,11220.69\r
Feb-26,PKG-1002-DE01-TH-N30-EUR,FY27-Q1,12805.04\r
Feb-26,PKG-1002-DE01-TH-N30-EUR,FY27-Q2,17176.17\r
Feb-26,PKG-1002-DE01-TH-N30-EUR,FY27-Q3,18753.07\r
Feb-26,PKG-1002-DE01-TH-N30-EUR,FY27-Q4,12449.91\r
Feb-26,PKG-1002-PL04-TH-N90-USD,FY26-Q1,16204.01\r
Feb-26,PKG-1002-PL04-TH-N90-USD,FY26-Q2,17582.6\r
Feb-26,PKG-1002-PL04-TH-N90-USD,FY26-Q3,22083.67\r
Feb-26,PKG-1002-PL04-TH-N90-USD,FY26-Q4,15141.66\r
Feb-26,PKG-1002-PL04-TH-N90-USD,FY27-Q1,16849.13\r
Feb-26,PKG-1002-PL04-TH-N90-USD,FY27-Q2,17985.65\r
Feb-26,PKG-1002-PL04-TH-N90-USD,FY27-Q3,24109.03\r
Feb-26,PKG-1002-PL04-TH-N90-USD,FY27-Q4,15595.7\r
Feb-26,PKG-1002-GB03-TH-N90-USD,FY26-Q1,14882.56\r
Feb-26,PKG-1002-GB03-TH-N90-USD,FY26-Q2,19818.57\r
Feb-26,PKG-1002-GB03-TH-N90-USD,FY26-Q3,23021.67\r
Feb-26,PKG-1002-GB03-TH-N90-USD,FY26-Q4,13931.75\r
Feb-26,PKG-1002-GB03-TH-N90-USD,FY27-Q1,16363.12\r
Feb-26,PKG-1002-GB03-TH-N90-USD,FY27-Q2,20677.05\r
Feb-26,PKG-1002-GB03-TH-N90-USD,FY27-Q3,22229.82\r
Feb-26,PKG-1002-GB03-TH-N90-USD,FY27-Q4,14283.29\r
Feb-26,PKG-1003-PL04-TH-N90-PLN,FY26-Q1,15966.82\r
Feb-26,PKG-1003-PL04-TH-N90-PLN,FY26-Q2,22174.7\r
Feb-26,PKG-1003-PL04-TH-N90-PLN,FY26-Q3,25579.75\r
Feb-26,PKG-1003-PL04-TH-N90-PLN,FY26-Q4,15696.77\r
Feb-26,PKG-1003-PL04-TH-N90-PLN,FY27-Q1,17766.0\r
Feb-26,PKG-1003-PL04-TH-N90-PLN,FY27-Q2,22857.93\r
Feb-26,PKG-1003-PL04-TH-N90-PLN,FY27-Q3,22687.02\r
Feb-26,PKG-1003-PL04-TH-N90-PLN,FY27-Q4,15190.09\r
Feb-26,PKG-1003-TR05-TH-N30-TRY,FY26-Q1,12519.01\r
Feb-26,PKG-1003-TR05-TH-N30-TRY,FY26-Q2,17034.97\r
Feb-26,PKG-1003-TR05-TH-N30-TRY,FY26-Q3,18578.28\r
Feb-26,PKG-1003-TR05-TH-N30-TRY,FY26-Q4,12396.65\r
Feb-26,PKG-1003-TR05-TH-N30-TRY,FY27-Q1,13267.8\r
Feb-26,PKG-1003-TR05-TH-N30-TRY,FY27-Q2,17804.51\r
Feb-26,PKG-1003-TR05-TH-N30-TRY,FY27-Q3,17699.16\r
Feb-26,PKG-1003-TR05-TH-N30-TRY,FY27-Q4,12309.98\r
Feb-26,PKG-1004-PL04-TH-N30-PLN,FY26-Q1,10568.46\r
Feb-26,PKG-1004-PL04-TH-N30-PLN,FY26-Q2,14019.79\r
Feb-26,PKG-1004-PL04-TH-N30-PLN,FY26-Q3,13096.79\r
Feb-26,PKG-1004-PL04-TH-N30-PLN,FY26-Q4,10078.19\r
Feb-26,PKG-1004-PL04-TH-N30-PLN,FY27-Q1,9925.16\r
Feb-26,PKG-1004-PL04-TH-N30-PLN,FY27-Q2,14361.15\r
Feb-26,PKG-1004-PL04-TH-N30-PLN,FY27-Q3,14673.4\r
Feb-26,PKG-1004-PL04-TH-N30-PLN,FY27-Q4,9975.04\r
Feb-26,PKG-1004-NL02-TH-N90-EUR,FY26-Q1,6321.49\r
Feb-26,PKG-1004-NL02-TH-N90-EUR,FY26-Q2,8329.32\r
Feb-26,PKG-1004-NL02-TH-N90-EUR,FY26-Q3,8952.25\r
Feb-26,PKG-1004-NL02-TH-N90-EUR,FY26-Q4,5705.97\r
Feb-26,PKG-1004-NL02-TH-N90-EUR,FY27-Q1,6599.39\r
Feb-26,PKG-1004-NL02-TH-N90-EUR,FY27-Q2,9542.4\r
Feb-26,PKG-1004-NL02-TH-N90-EUR,FY27-Q3,9183.68\r
Feb-26,PKG-1004-NL02-TH-N90-EUR,FY27-Q4,5831.34\r
Feb-26,PKG-1004-MX06-TH-N60-MXN,FY26-Q1,9247.43\r
Feb-26,PKG-1004-MX06-TH-N60-MXN,FY26-Q2,12473.9\r
Feb-26,PKG-1004-MX06-TH-N60-MXN,FY26-Q3,14354.03\r
Feb-26,PKG-1004-MX06-TH-N60-MXN,FY26-Q4,8005.23\r
Feb-26,PKG-1004-MX06-TH-N60-MXN,FY27-Q1,10006.23\r
Feb-26,PKG-1004-MX06-TH-N60-MXN,FY27-Q2,12412.41\r
Feb-26,PKG-1004-MX06-TH-N60-MXN,FY27-Q3,13106.13\r
Feb-26,PKG-1004-MX06-TH-N60-MXN,FY27-Q4,9326.19\r
Feb-26,PKG-1005-TR05-TH-N30-TRY,FY26-Q1,13609.68\r
Feb-26,PKG-1005-TR05-TH-N30-TRY,FY26-Q2,17991.25\r
Feb-26,PKG-1005-TR05-TH-N30-TRY,FY26-Q3,22339.72\r
Feb-26,PKG-1005-TR05-TH-N30-TRY,FY26-Q4,14765.51\r
Feb-26,PKG-1005-TR05-TH-N30-TRY,FY27-Q1,14303.73\r
Feb-26,PKG-1005-TR05-TH-N30-TRY,FY27-Q2,20756.92\r
Feb-26,PKG-1005-TR05-TH-N30-TRY,FY27-Q3,0.0\r
Feb-26,PKG-1005-TR05-TH-N30-TRY,FY27-Q4,0.0\r
Feb-26,PKG-1005-PL04-TH-N90-PLN,FY26-Q1,8093.27\r
Feb-26,PKG-1005-PL04-TH-N90-PLN,FY26-Q2,9960.88\r
Feb-26,PKG-1005-PL04-TH-N90-PLN,FY26-Q3,11642.48\r
Feb-26,PKG-1005-PL04-TH-N90-PLN,FY26-Q4,7481.62\r
Feb-26,PKG-1005-PL04-TH-N90-PLN,FY27-Q1,8406.51\r
Feb-26,PKG-1005-PL04-TH-N90-PLN,FY27-Q2,10435.27\r
Feb-26,PKG-1005-PL04-TH-N90-PLN,FY27-Q3,0.0\r
Feb-26,PKG-1005-PL04-TH-N90-PLN,FY27-Q4,0.0\r
Feb-26,PKG-1005-GB03-TH-N90-GBP,FY26-Q1,7770.22\r
Feb-26,PKG-1005-GB03-TH-N90-GBP,FY26-Q2,11161.31\r
Feb-26,PKG-1005-GB03-TH-N90-GBP,FY26-Q3,10642.58\r
Feb-26,PKG-1005-GB03-TH-N90-GBP,FY26-Q4,7700.27\r
Feb-26,PKG-1005-GB03-TH-N90-GBP,FY27-Q1,8386.78\r
Feb-26,PKG-1005-GB03-TH-N90-GBP,FY27-Q2,11201.43\r
Feb-26,PKG-1005-GB03-TH-N90-GBP,FY27-Q3,12762.19\r
Feb-26,PKG-1005-GB03-TH-N90-GBP,FY27-Q4,7750.93\r
Feb-26,PKG-1006-GB03-TH-N90-GBP,FY26-Q1,443.59\r
Feb-26,PKG-1006-GB03-TH-N90-GBP,FY26-Q2,568.94\r
Feb-26,PKG-1006-GB03-TH-N90-GBP,FY26-Q3,742.99\r
Feb-26,PKG-1006-GB03-TH-N90-GBP,FY26-Q4,414.99\r
Feb-26,PKG-1006-GB03-TH-N90-GBP,FY27-Q1,496.52\r
Feb-26,PKG-1006-GB03-TH-N90-GBP,FY27-Q2,624.53\r
Feb-26,PKG-1006-GB03-TH-N90-GBP,FY27-Q3,658.98\r
Feb-26,PKG-1006-GB03-TH-N90-GBP,FY27-Q4,444.52\r
Feb-26,PKG-1006-DE01-TH-N90-EUR,FY26-Q1,489.06\r
Feb-26,PKG-1006-DE01-TH-N90-EUR,FY26-Q2,666.4\r
Feb-26,PKG-1006-DE01-TH-N90-EUR,FY26-Q3,660.63\r
Feb-26,PKG-1006-DE01-TH-N90-EUR,FY26-Q4,485.22\r
Feb-26,PKG-1006-DE01-TH-N90-EUR,FY27-Q1,552.28\r
Feb-26,PKG-1006-DE01-TH-N90-EUR,FY27-Q2,653.48\r
Feb-26,PKG-1006-DE01-TH-N90-EUR,FY27-Q3,773.67\r
Feb-26,PKG-1006-DE01-TH-N90-EUR,FY27-Q4,538.64\r
Feb-26,PKG-1006-NL02-TH-N60-EUR,FY26-Q1,995.43\r
Feb-26,PKG-1006-NL02-TH-N60-EUR,FY26-Q2,1357.54\r
Feb-26,PKG-1006-NL02-TH-N60-EUR,FY26-Q3,1545.53\r
Feb-26,PKG-1006-NL02-TH-N60-EUR,FY26-Q4,964.9\r
Feb-26,PKG-1006-NL02-TH-N60-EUR,FY27-Q1,1033.82\r
Feb-26,PKG-1006-NL02-TH-N60-EUR,FY27-Q2,1572.21\r
Feb-26,PKG-1006-NL02-TH-N60-EUR,FY27-Q3,1615.56\r
Feb-26,PKG-1006-NL02-TH-N60-EUR,FY27-Q4,958.75\r
Feb-26,PKG-1007-MX06-KG-N60-MXN,FY26-Q1,24906.42\r
Feb-26,PKG-1007-MX06-KG-N60-MXN,FY26-Q2,34729.04\r
Feb-26,PKG-1007-MX06-KG-N60-MXN,FY26-Q3,35642.25\r
Feb-26,PKG-1007-MX06-KG-N60-MXN,FY26-Q4,26619.23\r
Feb-26,PKG-1007-MX06-KG-N60-MXN,FY27-Q1,27398.15\r
Feb-26,PKG-1007-MX06-KG-N60-MXN,FY27-Q2,38454.19\r
Feb-26,PKG-1007-MX06-KG-N60-MXN,FY27-Q3,36821.24\r
Feb-26,PKG-1007-MX06-KG-N60-MXN,FY27-Q4,28040.04\r
Feb-26,PKG-1007-NL02-KG-N90-EUR,FY26-Q1,37984.29\r
Feb-26,PKG-1007-NL02-KG-N90-EUR,FY26-Q2,58306.14\r
Feb-26,PKG-1007-NL02-KG-N90-EUR,FY26-Q3,55869.89\r
Feb-26,PKG-1007-NL02-KG-N90-EUR,FY26-Q4,36805.62\r
Feb-26,PKG-1007-NL02-KG-N90-EUR,FY27-Q1,43083.52\r
Feb-26,PKG-1007-NL02-KG-N90-EUR,FY27-Q2,51052.21\r
Feb-26,PKG-1007-NL02-KG-N90-EUR,FY27-Q3,63090.2\r
Feb-26,PKG-1007-NL02-KG-N90-EUR,FY27-Q4,39035.7\r
Feb-26,PKG-1007-TR05-KG-N30-TRY,FY26-Q1,35242.28\r
Feb-26,PKG-1007-TR05-KG-N30-TRY,FY26-Q2,52733.67\r
Feb-26,PKG-1007-TR05-KG-N30-TRY,FY26-Q3,57805.47\r
Feb-26,PKG-1007-TR05-KG-N30-TRY,FY26-Q4,36011.84\r
Feb-26,PKG-1007-TR05-KG-N30-TRY,FY27-Q1,43406.24\r
Feb-26,PKG-1007-TR05-KG-N30-TRY,FY27-Q2,55871.76\r
Feb-26,PKG-1007-TR05-KG-N30-TRY,FY27-Q3,58007.2\r
Feb-26,PKG-1007-TR05-KG-N30-TRY,FY27-Q4,35723.82\r
Feb-26,PKG-1008-DE01-TH-N60-EUR,FY26-Q1,222.08\r
Feb-26,PKG-1008-DE01-TH-N60-EUR,FY26-Q2,340.41\r
Feb-26,PKG-1008-DE01-TH-N60-EUR,FY26-Q3,363.29\r
Feb-26,PKG-1008-DE01-TH-N60-EUR,FY26-Q4,216.21\r
Feb-26,PKG-1008-DE01-TH-N60-EUR,FY27-Q1,250.68\r
Feb-26,PKG-1008-DE01-TH-N60-EUR,FY27-Q2,331.13\r
Feb-26,PKG-1008-DE01-TH-N60-EUR,FY27-Q3,301.83\r
Feb-26,PKG-1008-DE01-TH-N60-EUR,FY27-Q4,214.08\r
Feb-26,PKG-1008-TR05-TH-N90-TRY,FY26-Q1,354.89\r
Feb-26,PKG-1008-TR05-TH-N90-TRY,FY26-Q2,466.05\r
Feb-26,PKG-1008-TR05-TH-N90-TRY,FY26-Q3,515.09\r
Feb-26,PKG-1008-TR05-TH-N90-TRY,FY26-Q4,329.65\r
Feb-26,PKG-1008-TR05-TH-N90-TRY,FY27-Q1,355.8\r
Feb-26,PKG-1008-TR05-TH-N90-TRY,FY27-Q2,458.16\r
Feb-26,PKG-1008-TR05-TH-N90-TRY,FY27-Q3,0.0\r
Feb-26,PKG-1008-TR05-TH-N90-TRY,FY27-Q4,0.0\r
Feb-26,PKG-1009-NL02-TH-N30-EUR,FY26-Q1,13953.33\r
Feb-26,PKG-1009-NL02-TH-N30-EUR,FY26-Q2,17773.7\r
Feb-26,PKG-1009-NL02-TH-N30-EUR,FY26-Q3,20118.46\r
Feb-26,PKG-1009-NL02-TH-N30-EUR,FY26-Q4,12954.19\r
Feb-26,PKG-1009-NL02-TH-N30-EUR,FY27-Q1,14036.58\r
Feb-26,PKG-1009-NL02-TH-N30-EUR,FY27-Q2,20077.6\r
Feb-26,PKG-1009-NL02-TH-N30-EUR,FY27-Q3,0.0\r
Feb-26,PKG-1009-NL02-TH-N30-EUR,FY27-Q4,0.0\r
Feb-26,PKG-1009-DE01-TH-N90-EUR,FY26-Q1,4119.71\r
Feb-26,PKG-1009-DE01-TH-N90-EUR,FY26-Q2,6476.16\r
Feb-26,PKG-1009-DE01-TH-N90-EUR,FY26-Q3,7250.12\r
Feb-26,PKG-1009-DE01-TH-N90-EUR,FY26-Q4,4248.45\r
Feb-26,PKG-1009-DE01-TH-N90-EUR,FY27-Q1,5034.15\r
Feb-26,PKG-1009-DE01-TH-N90-EUR,FY27-Q2,5751.37\r
Feb-26,PKG-1009-DE01-TH-N90-EUR,FY27-Q3,6529.22\r
Feb-26,PKG-1009-DE01-TH-N90-EUR,FY27-Q4,4250.51\r
Feb-26,PKG-1009-PL04-TH-N30-PLN,FY26-Q1,5895.18\r
Feb-26,PKG-1009-PL04-TH-N30-PLN,FY26-Q2,8833.28\r
Feb-26,PKG-1009-PL04-TH-N30-PLN,FY26-Q3,8733.66\r
Feb-26,PKG-1009-PL04-TH-N30-PLN,FY26-Q4,5965.95\r
Feb-26,PKG-1009-PL04-TH-N30-PLN,FY27-Q1,7015.32\r
Feb-26,PKG-1009-PL04-TH-N30-PLN,FY27-Q2,9292.89\r
Feb-26,PKG-1009-PL04-TH-N30-PLN,FY27-Q3,9542.61\r
Feb-26,PKG-1009-PL04-TH-N30-PLN,FY27-Q4,6566.96\r
Feb-26,PKG-1009-TR05-TH-N90-TRY,FY26-Q1,8963.26\r
Feb-26,PKG-1009-TR05-TH-N90-TRY,FY26-Q2,12631.47\r
Feb-26,PKG-1009-TR05-TH-N90-TRY,FY26-Q3,12624.07\r
Feb-26,PKG-1009-TR05-TH-N90-TRY,FY26-Q4,8040.15\r
Feb-26,PKG-1009-TR05-TH-N90-TRY,FY27-Q1,9280.39\r
Feb-26,PKG-1009-TR05-TH-N90-TRY,FY27-Q2,10529.95\r
Feb-26,PKG-1009-TR05-TH-N90-TRY,FY27-Q3,12688.0\r
Feb-26,PKG-1009-TR05-TH-N90-TRY,FY27-Q4,8145.5\r
Feb-26,PKG-1010-PL04-EA-N30-PLN,FY26-Q1,28627.23\r
Feb-26,PKG-1010-PL04-EA-N30-PLN,FY26-Q2,36893.86\r
Feb-26,PKG-1010-PL04-EA-N30-PLN,FY26-Q3,39914.33\r
Feb-26,PKG-1010-PL04-EA-N30-PLN,FY26-Q4,28331.83\r
Feb-26,PKG-1010-PL04-EA-N30-PLN,FY27-Q1,28911.86\r
Feb-26,PKG-1010-PL04-EA-N30-PLN,FY27-Q2,36970.06\r
Feb-26,PKG-1010-PL04-EA-N30-PLN,FY27-Q3,47334.47\r
Feb-26,PKG-1010-PL04-EA-N30-PLN,FY27-Q4,30334.26\r
Feb-26,PKG-1010-GB03-EA-N30-GBP,FY26-Q1,27000.71\r
Feb-26,PKG-1010-GB03-EA-N30-GBP,FY26-Q2,36845.2\r
Feb-26,PKG-1010-GB03-EA-N30-GBP,FY26-Q3,37901.21\r
Feb-26,PKG-1010-GB03-EA-N30-GBP,FY26-Q4,23889.29\r
Feb-26,PKG-1010-GB03-EA-N30-GBP,FY27-Q1,27825.9\r
Feb-26,PKG-1010-GB03-EA-N30-GBP,FY27-Q2,34831.93\r
Feb-26,PKG-1010-GB03-EA-N30-GBP,FY27-Q3,38046.65\r
Feb-26,PKG-1010-GB03-EA-N30-GBP,FY27-Q4,26293.11\r
Feb-26,PKG-1010-MX06-EA-N60-MXN,FY26-Q1,12786.24\r
Feb-26,PKG-1010-MX06-EA-N60-MXN,FY26-Q2,18571.18\r
Feb-26,PKG-1010-MX06-EA-N60-MXN,FY26-Q3,17517.29\r
Feb-26,PKG-1010-MX06-EA-N60-MXN,FY26-Q4,10705.88\r
Feb-26,PKG-1010-MX06-EA-N60-MXN,FY27-Q1,13212.49\r
Feb-26,PKG-1010-MX06-EA-N60-MXN,FY27-Q2,16996.36\r
Feb-26,PKG-1010-MX06-EA-N60-MXN,FY27-Q3,19361.85\r
Feb-26,PKG-1010-MX06-EA-N60-MXN,FY27-Q4,13794.24\r
Feb-26,ING-2001-TR05-KG-N90-TRY,FY26-Q1,1399133.2\r
Feb-26,ING-2001-TR05-KG-N90-TRY,FY26-Q2,1887678.62\r
Feb-26,ING-2001-TR05-KG-N90-TRY,FY26-Q3,2040601.32\r
Feb-26,ING-2001-TR05-KG-N90-TRY,FY26-Q4,1437694.12\r
Feb-26,ING-2001-TR05-KG-N90-TRY,FY27-Q1,1406601.1\r
Feb-26,ING-2001-TR05-KG-N90-TRY,FY27-Q2,1791332.15\r
Feb-26,ING-2001-TR05-KG-N90-TRY,FY27-Q3,2273515.52\r
Feb-26,ING-2001-TR05-KG-N90-TRY,FY27-Q4,1474112.44\r
Feb-26,ING-2001-NL02-KG-N60-EUR,FY26-Q1,591816.39\r
Feb-26,ING-2001-NL02-KG-N60-EUR,FY26-Q2,784394.21\r
Feb-26,ING-2001-NL02-KG-N60-EUR,FY26-Q3,774487.08\r
Feb-26,ING-2001-NL02-KG-N60-EUR,FY26-Q4,520148.16\r
Feb-26,ING-2001-NL02-KG-N60-EUR,FY27-Q1,620813.79\r
Feb-26,ING-2001-NL02-KG-N60-EUR,FY27-Q2,790372.58\r
Feb-26,ING-2001-NL02-KG-N60-EUR,FY27-Q3,973161.54\r
Feb-26,ING-2001-NL02-KG-N60-EUR,FY27-Q4,604998.61\r
Feb-26,ING-2001-NL02-KG-N90-EUR,FY26-Q1,790013.36\r
Feb-26,ING-2001-NL02-KG-N90-EUR,FY26-Q2,928338.71\r
Feb-26,ING-2001-NL02-KG-N90-EUR,FY26-Q3,1114535.66\r
Feb-26,ING-2001-NL02-KG-N90-EUR,FY26-Q4,655449.36\r
Feb-26,ING-2001-NL02-KG-N90-EUR,FY27-Q1,765432.37\r
Feb-26,ING-2001-NL02-KG-N90-EUR,FY27-Q2,992218.96\r
Feb-26,ING-2001-NL02-KG-N90-EUR,FY27-Q3,1066853.22\r
Feb-26,ING-2001-NL02-KG-N90-EUR,FY27-Q4,637572.73\r
Feb-26,ING-2001-DE01-KG-N60-EUR,FY26-Q1,878988.21\r
Feb-26,ING-2001-DE01-KG-N60-EUR,FY26-Q2,1234619.24\r
Feb-26,ING-2001-DE01-KG-N60-EUR,FY26-Q3,1160980.26\r
Feb-26,ING-2001-DE01-KG-N60-EUR,FY26-Q4,753034.02\r
Feb-26,ING-2001-DE01-KG-N60-EUR,FY27-Q1,902184.76\r
Feb-26,ING-2001-DE01-KG-N60-EUR,FY27-Q2,1206506.03\r
Feb-26,ING-2001-DE01-KG-N60-EUR,FY27-Q3,1283780.89\r
Feb-26,ING-2001-DE01-KG-N60-EUR,FY27-Q4,802073.09\r
Feb-26,ING-2001-DE01-KG-N90-EUR,FY26-Q1,339887.5\r
Feb-26,ING-2001-DE01-KG-N90-EUR,FY26-Q2,433001.0\r
Feb-26,ING-2001-DE01-KG-N90-EUR,FY26-Q3,478235.69\r
Feb-26,ING-2001-DE01-KG-N90-EUR,FY26-Q4,342731.56\r
Feb-26,ING-2001-DE01-KG-N90-EUR,FY27-Q1,363995.96\r
Feb-26,ING-2001-DE01-KG-N90-EUR,FY27-Q2,449483.7\r
Feb-26,ING-2001-DE01-KG-N90-EUR,FY27-Q3,510489.37\r
Feb-26,ING-2001-DE01-KG-N90-EUR,FY27-Q4,328652.25\r
Feb-26,ING-2001-GB03-KG-N90-GBP,FY26-Q1,1590845.49\r
Feb-26,ING-2001-GB03-KG-N90-GBP,FY26-Q2,1868699.72\r
Feb-26,ING-2001-GB03-KG-N90-GBP,FY26-Q3,2278195.3\r
Feb-26,ING-2001-GB03-KG-N90-GBP,FY26-Q4,1399795.11\r
Feb-26,ING-2001-GB03-KG-N90-GBP,FY27-Q1,1722059.34\r
Feb-26,ING-2001-GB03-KG-N90-GBP,FY27-Q2,2056211.29\r
Feb-26,ING-2001-GB03-KG-N90-GBP,FY27-Q3,2202282.29\r
Feb-26,ING-2001-GB03-KG-N90-GBP,FY27-Q4,1425637.17\r
Feb-26,ING-2002-GB03-KG-N90-GBP,FY26-Q1,816011.72\r
Feb-26,ING-2002-GB03-KG-N90-GBP,FY26-Q2,984378.48\r
Feb-26,ING-2002-GB03-KG-N90-GBP,FY26-Q3,1066625.49\r
Feb-26,ING-2002-GB03-KG-N90-GBP,FY26-Q4,709403.62\r
Feb-26,ING-2002-GB03-KG-N90-GBP,FY27-Q1,831267.95\r
Feb-26,ING-2002-GB03-KG-N90-GBP,FY27-Q2,1009330.39\r
Feb-26,ING-2002-GB03-KG-N90-GBP,FY27-Q3,1073734.24\r
Feb-26,ING-2002-GB03-KG-N90-GBP,FY27-Q4,721308.18\r
Feb-26,ING-2002-TR05-KG-N60-TRY,FY26-Q1,347066.15\r
Feb-26,ING-2002-TR05-KG-N60-TRY,FY26-Q2,472859.31\r
Feb-26,ING-2002-TR05-KG-N60-TRY,FY26-Q3,532972.88\r
Feb-26,ING-2002-TR05-KG-N60-TRY,FY26-Q4,339869.06\r
Feb-26,ING-2002-TR05-KG-N60-TRY,FY27-Q1,346572.52\r
Feb-26,ING-2002-TR05-KG-N60-TRY,FY27-Q2,452077.74\r
Feb-26,ING-2002-TR05-KG-N60-TRY,FY27-Q3,493705.62\r
Feb-26,ING-2002-TR05-KG-N60-TRY,FY27-Q4,347550.52\r
Feb-26,ING-2002-TR05-KG-N90-TRY,FY26-Q1,193836.78\r
Feb-26,ING-2002-TR05-KG-N90-TRY,FY26-Q2,269993.14\r
Feb-26,ING-2002-TR05-KG-N90-TRY,FY26-Q3,265051.46\r
Feb-26,ING-2002-TR05-KG-N90-TRY,FY26-Q4,199265.39\r
Feb-26,ING-2002-TR05-KG-N90-TRY,FY27-Q1,203402.1\r
Feb-26,ING-2002-TR05-KG-N90-TRY,FY27-Q2,270088.14\r
Feb-26,ING-2002-TR05-KG-N90-TRY,FY27-Q3,314841.08\r
Feb-26,ING-2002-TR05-KG-N90-TRY,FY27-Q4,198227.88\r
Feb-26,ING-2002-NL02-KG-N90-EUR,FY26-Q1,297731.08\r
Feb-26,ING-2002-NL02-KG-N90-EUR,FY26-Q2,368750.53\r
Feb-26,ING-2002-NL02-KG-N90-EUR,FY26-Q3,417612.93\r
Feb-26,ING-2002-NL02-KG-N90-EUR,FY26-Q4,295808.0\r
Feb-26,ING-2002-NL02-KG-N90-EUR,FY27-Q1,341717.37\r
Feb-26,ING-2002-NL02-KG-N90-EUR,FY27-Q2,372920.21\r
Feb-26,ING-2002-NL02-KG-N90-EUR,FY27-Q3,442885.01\r
Feb-26,ING-2002-NL02-KG-N90-EUR,FY27-Q4,293877.15\r
Feb-26,ING-2003-NL02-KG-N60-EUR,FY26-Q1,59322.95\r
Feb-26,ING-2003-NL02-KG-N60-EUR,FY26-Q2,81009.37\r
Feb-26,ING-2003-NL02-KG-N60-EUR,FY26-Q3,89996.49\r
Feb-26,ING-2003-NL02-KG-N60-EUR,FY26-Q4,57727.61\r
Feb-26,ING-2003-NL02-KG-N60-EUR,FY27-Q1,62743.7\r
Feb-26,ING-2003-NL02-KG-N60-EUR,FY27-Q2,89896.75\r
Feb-26,ING-2003-NL02-KG-N60-EUR,FY27-Q3,105540.45\r
Feb-26,ING-2003-NL02-KG-N60-EUR,FY27-Q4,58719.45\r
Feb-26,ING-2003-TR05-KG-N60-USD,FY26-Q1,105175.06\r
Feb-26,ING-2003-TR05-KG-N60-USD,FY26-Q2,142370.97\r
Feb-26,ING-2003-TR05-KG-N60-USD,FY26-Q3,151344.59\r
Feb-26,ING-2003-TR05-KG-N60-USD,FY26-Q4,98895.04\r
Feb-26,ING-2003-TR05-KG-N60-USD,FY27-Q1,114006.66\r
Feb-26,ING-2003-TR05-KG-N60-USD,FY27-Q2,136784.45\r
Feb-26,ING-2003-TR05-KG-N60-USD,FY27-Q3,156688.32\r
Feb-26,ING-2003-TR05-KG-N60-USD,FY27-Q4,105544.24\r
Feb-26,ING-2004-PL04-KG-N30-PLN,FY26-Q1,44227.42\r
Feb-26,ING-2004-PL04-KG-N30-PLN,FY26-Q2,61061.06\r
Feb-26,ING-2004-PL04-KG-N30-PLN,FY26-Q3,62151.98\r
Feb-26,ING-2004-PL04-KG-N30-PLN,FY26-Q4,39461.69\r
Feb-26,ING-2004-PL04-KG-N30-PLN,FY27-Q1,47541.85\r
Feb-26,ING-2004-PL04-KG-N30-PLN,FY27-Q2,59308.86\r
Feb-26,ING-2004-PL04-KG-N30-PLN,FY27-Q3,64456.62\r
Feb-26,ING-2004-PL04-KG-N30-PLN,FY27-Q4,47347.27\r
Feb-26,ING-2004-GB03-KG-N90-GBP,FY26-Q1,87101.34\r
Feb-26,ING-2004-GB03-KG-N90-GBP,FY26-Q2,116749.16\r
Feb-26,ING-2004-GB03-KG-N90-GBP,FY26-Q3,130546.31\r
Feb-26,ING-2004-GB03-KG-N90-GBP,FY26-Q4,91671.33\r
Feb-26,ING-2004-GB03-KG-N90-GBP,FY27-Q1,97647.13\r
Feb-26,ING-2004-GB03-KG-N90-GBP,FY27-Q2,120675.95\r
Feb-26,ING-2004-GB03-KG-N90-GBP,FY27-Q3,151456.06\r
Feb-26,ING-2004-GB03-KG-N90-GBP,FY27-Q4,97324.14\r
Feb-26,ING-2004-NL02-KG-N60-EUR,FY26-Q1,27757.53\r
Feb-26,ING-2004-NL02-KG-N60-EUR,FY26-Q2,31615.6\r
Feb-26,ING-2004-NL02-KG-N60-EUR,FY26-Q3,38688.86\r
Feb-26,ING-2004-NL02-KG-N60-EUR,FY26-Q4,26260.62\r
Feb-26,ING-2004-NL02-KG-N60-EUR,FY27-Q1,25240.61\r
Feb-26,ING-2004-NL02-KG-N60-EUR,FY27-Q2,35150.13\r
Feb-26,ING-2004-NL02-KG-N60-EUR,FY27-Q3,38279.14\r
Feb-26,ING-2004-NL02-KG-N60-EUR,FY27-Q4,24167.68\r
Feb-26,ING-2004-DE01-KG-N60-EUR,FY26-Q1,34035.06\r
Feb-26,ING-2004-DE01-KG-N60-EUR,FY26-Q2,46764.57\r
Feb-26,ING-2004-DE01-KG-N60-EUR,FY26-Q3,48814.08\r
Feb-26,ING-2004-DE01-KG-N60-EUR,FY26-Q4,34852.01\r
Feb-26,ING-2004-DE01-KG-N60-EUR,FY27-Q1,36378.74\r
Feb-26,ING-2004-DE01-KG-N60-EUR,FY27-Q2,48208.9\r
Feb-26,ING-2004-DE01-KG-N60-EUR,FY27-Q3,54807.94\r
Feb-26,ING-2004-DE01-KG-N60-EUR,FY27-Q4,34080.51\r
Feb-26,ING-2005-MX06-KG-N90-MXN,FY26-Q1,41497.33\r
Feb-26,ING-2005-MX06-KG-N90-MXN,FY26-Q2,53327.47\r
Feb-26,ING-2005-MX06-KG-N90-MXN,FY26-Q3,58424.11\r
Feb-26,ING-2005-MX06-KG-N90-MXN,FY26-Q4,38202.15\r
Feb-26,ING-2005-MX06-KG-N90-MXN,FY27-Q1,46461.06\r
Feb-26,ING-2005-MX06-KG-N90-MXN,FY27-Q2,50289.19\r
Feb-26,ING-2005-MX06-KG-N90-MXN,FY27-Q3,64541.35\r
Feb-26,ING-2005-MX06-KG-N90-MXN,FY27-Q4,39394.42\r
Feb-26,ING-2005-GB03-KG-N60-GBP,FY26-Q1,24251.51\r
Feb-26,ING-2005-GB03-KG-N60-GBP,FY26-Q2,34687.67\r
Feb-26,ING-2005-GB03-KG-N60-GBP,FY26-Q3,38636.1\r
Feb-26,ING-2005-GB03-KG-N60-GBP,FY26-Q4,25945.81\r
Feb-26,ING-2005-GB03-KG-N60-GBP,FY27-Q1,26138.81\r
Feb-26,ING-2005-GB03-KG-N60-GBP,FY27-Q2,34465.91\r
Feb-26,ING-2005-GB03-KG-N60-GBP,FY27-Q3,34705.15\r
Feb-26,ING-2005-GB03-KG-N60-GBP,FY27-Q4,24624.54\r
Feb-26,ING-2005-NL02-KG-N60-EUR,FY26-Q1,21915.77\r
Feb-26,ING-2005-NL02-KG-N60-EUR,FY26-Q2,30382.82\r
Feb-26,ING-2005-NL02-KG-N60-EUR,FY26-Q3,31272.64\r
Feb-26,ING-2005-NL02-KG-N60-EUR,FY26-Q4,19545.67\r
Feb-26,ING-2005-NL02-KG-N60-EUR,FY27-Q1,20900.99\r
Feb-26,ING-2005-NL02-KG-N60-EUR,FY27-Q2,30875.9\r
Feb-26,ING-2005-NL02-KG-N60-EUR,FY27-Q3,34934.36\r
Feb-26,ING-2005-NL02-KG-N60-EUR,FY27-Q4,21870.15\r
Feb-26,ING-2006-GB03-KG-N90-GBP,FY26-Q1,489324.28\r
Feb-26,ING-2006-GB03-KG-N90-GBP,FY26-Q2,677266.31\r
Feb-26,ING-2006-GB03-KG-N90-GBP,FY26-Q3,760625.12\r
Feb-26,ING-2006-GB03-KG-N90-GBP,FY26-Q4,486368.7\r
Feb-26,ING-2006-GB03-KG-N90-GBP,FY27-Q1,511521.73\r
Feb-26,ING-2006-GB03-KG-N90-GBP,FY27-Q2,603490.95\r
Feb-26,ING-2006-GB03-KG-N90-GBP,FY27-Q3,701668.59\r
Feb-26,ING-2006-GB03-KG-N90-GBP,FY27-Q4,446825.05\r
Feb-26,ING-2006-NL02-KG-N90-EUR,FY26-Q1,468497.92\r
Feb-26,ING-2006-NL02-KG-N90-EUR,FY26-Q2,639700.53\r
Feb-26,ING-2006-NL02-KG-N90-EUR,FY26-Q3,626887.67\r
Feb-26,ING-2006-NL02-KG-N90-EUR,FY26-Q4,431306.9\r
Feb-26,ING-2006-NL02-KG-N90-EUR,FY27-Q1,529040.92\r
Feb-26,ING-2006-NL02-KG-N90-EUR,FY27-Q2,628327.6\r
Feb-26,ING-2006-NL02-KG-N90-EUR,FY27-Q3,707233.04\r
Feb-26,ING-2006-NL02-KG-N90-EUR,FY27-Q4,408228.8\r
Feb-26,ING-2006-DE01-KG-N60-EUR,FY26-Q1,344465.63\r
Feb-26,ING-2006-DE01-KG-N60-EUR,FY26-Q2,465978.01\r
Feb-26,ING-2006-DE01-KG-N60-EUR,FY26-Q3,572979.12\r
Feb-26,ING-2006-DE01-KG-N60-EUR,FY26-Q4,348558.6\r
Feb-26,ING-2006-DE01-KG-N60-EUR,FY27-Q1,408663.57\r
Feb-26,ING-2006-DE01-KG-N60-EUR,FY27-Q2,529919.14\r
Feb-26,ING-2006-DE01-KG-N60-EUR,FY27-Q3,549571.9\r
Feb-26,ING-2006-DE01-KG-N60-EUR,FY27-Q4,332511.72\r
Feb-26,ING-2006-PL04-KG-N30-PLN,FY26-Q1,672543.82\r
Feb-26,ING-2006-PL04-KG-N30-PLN,FY26-Q2,833499.19\r
Feb-26,ING-2006-PL04-KG-N30-PLN,FY26-Q3,967700.19\r
Feb-26,ING-2006-PL04-KG-N30-PLN,FY26-Q4,627622.65\r
Feb-26,ING-2006-PL04-KG-N30-PLN,FY27-Q1,703501.15\r
Feb-26,ING-2006-PL04-KG-N30-PLN,FY27-Q2,881034.69\r
Feb-26,ING-2006-PL04-KG-N30-PLN,FY27-Q3,1029910.75\r
Feb-26,ING-2006-PL04-KG-N30-PLN,FY27-Q4,625144.11\r
Feb-26,ING-2007-GB03-KG-N90-GBP,FY26-Q1,1070.38\r
Feb-26,ING-2007-GB03-KG-N90-GBP,FY26-Q2,1520.48\r
Feb-26,ING-2007-GB03-KG-N90-GBP,FY26-Q3,1466.39\r
Feb-26,ING-2007-GB03-KG-N90-GBP,FY26-Q4,1021.58\r
Feb-26,ING-2007-GB03-KG-N90-GBP,FY27-Q1,1098.4\r
Feb-26,ING-2007-GB03-KG-N90-GBP,FY27-Q2,1571.14\r
Feb-26,ING-2007-GB03-KG-N90-GBP,FY27-Q3,1673.11\r
Feb-26,ING-2007-GB03-KG-N90-GBP,FY27-Q4,1054.75\r
Feb-26,ING-2007-TR05-KG-N30-TRY,FY26-Q1,1494.54\r
Feb-26,ING-2007-TR05-KG-N30-TRY,FY26-Q2,1960.59\r
Feb-26,ING-2007-TR05-KG-N30-TRY,FY26-Q3,2077.88\r
Feb-26,ING-2007-TR05-KG-N30-TRY,FY26-Q4,1416.71\r
Feb-26,ING-2007-TR05-KG-N30-TRY,FY27-Q1,1499.0\r
Feb-26,ING-2007-TR05-KG-N30-TRY,FY27-Q2,1883.73\r
Feb-26,ING-2007-TR05-KG-N30-TRY,FY27-Q3,2166.91\r
Feb-26,ING-2007-TR05-KG-N30-TRY,FY27-Q4,1512.91\r
Feb-26,ING-2007-NL02-KG-N90-EUR,FY26-Q1,1530.59\r
Feb-26,ING-2007-NL02-KG-N90-EUR,FY26-Q2,1893.29\r
Feb-26,ING-2007-NL02-KG-N90-EUR,FY26-Q3,2357.25\r
Feb-26,ING-2007-NL02-KG-N90-EUR,FY26-Q4,1550.72\r
Feb-26,ING-2007-NL02-KG-N90-EUR,FY27-Q1,1633.61\r
Feb-26,ING-2007-NL02-KG-N90-EUR,FY27-Q2,2004.88\r
Feb-26,ING-2007-NL02-KG-N90-EUR,FY27-Q3,2391.11\r
Feb-26,ING-2007-NL02-KG-N90-EUR,FY27-Q4,1380.7\r
Feb-26,FF-3001-DE01-L-N60-EUR,FY26-Q1,8337.82\r
Feb-26,FF-3001-DE01-L-N60-EUR,FY26-Q2,11592.12\r
Feb-26,FF-3001-DE01-L-N60-EUR,FY26-Q3,13243.06\r
Feb-26,FF-3001-DE01-L-N60-EUR,FY26-Q4,8691.51\r
Feb-26,FF-3001-DE01-L-N60-EUR,FY27-Q1,9522.93\r
Feb-26,FF-3001-DE01-L-N60-EUR,FY27-Q2,13260.43\r
Feb-26,FF-3001-DE01-L-N60-EUR,FY27-Q3,13281.13\r
Feb-26,FF-3001-DE01-L-N60-EUR,FY27-Q4,8752.93\r
Feb-26,FF-3001-PL04-L-N90-PLN,FY26-Q1,4389.49\r
Feb-26,FF-3001-PL04-L-N90-PLN,FY26-Q2,5618.97\r
Feb-26,FF-3001-PL04-L-N90-PLN,FY26-Q3,6145.58\r
Feb-26,FF-3001-PL04-L-N90-PLN,FY26-Q4,3730.16\r
Feb-26,FF-3001-PL04-L-N90-PLN,FY27-Q1,4381.77\r
Feb-26,FF-3001-PL04-L-N90-PLN,FY27-Q2,5890.81\r
Feb-26,FF-3001-PL04-L-N90-PLN,FY27-Q3,6337.44\r
Feb-26,FF-3001-PL04-L-N90-PLN,FY27-Q4,3941.88\r
Feb-26,FF-3001-GB03-L-N60-GBP,FY26-Q1,8280.47\r
Feb-26,FF-3001-GB03-L-N60-GBP,FY26-Q2,11572.32\r
Feb-26,FF-3001-GB03-L-N60-GBP,FY26-Q3,11796.99\r
Feb-26,FF-3001-GB03-L-N60-GBP,FY26-Q4,8356.47\r
Feb-26,FF-3001-GB03-L-N60-GBP,FY27-Q1,8505.77\r
Feb-26,FF-3001-GB03-L-N60-GBP,FY27-Q2,11517.42\r
Feb-26,FF-3001-GB03-L-N60-GBP,FY27-Q3,12204.54\r
Feb-26,FF-3001-GB03-L-N60-GBP,FY27-Q4,8450.47\r
Feb-26,FF-3001-TR05-L-N90-TRY,FY26-Q1,11743.51\r
Feb-26,FF-3001-TR05-L-N90-TRY,FY26-Q2,16376.66\r
Feb-26,FF-3001-TR05-L-N90-TRY,FY26-Q3,15310.16\r
Feb-26,FF-3001-TR05-L-N90-TRY,FY26-Q4,10844.43\r
Feb-26,FF-3001-TR05-L-N90-TRY,FY27-Q1,11940.2\r
Feb-26,FF-3001-TR05-L-N90-TRY,FY27-Q2,15507.37\r
Feb-26,FF-3001-TR05-L-N90-TRY,FY27-Q3,16677.24\r
Feb-26,FF-3001-TR05-L-N90-TRY,FY27-Q4,10109.85\r
Feb-26,FF-3002-GB03-L-N60-GBP,FY26-Q1,6153.72\r
Feb-26,FF-3002-GB03-L-N60-GBP,FY26-Q2,8220.44\r
Feb-26,FF-3002-GB03-L-N60-GBP,FY26-Q3,8691.47\r
Feb-26,FF-3002-GB03-L-N60-GBP,FY26-Q4,5190.78\r
Feb-26,FF-3002-GB03-L-N60-GBP,FY27-Q1,6044.71\r
Feb-26,FF-3002-GB03-L-N60-GBP,FY27-Q2,8259.48\r
Feb-26,FF-3002-GB03-L-N60-GBP,FY27-Q3,9172.45\r
Feb-26,FF-3002-GB03-L-N60-GBP,FY27-Q4,6287.65\r
Feb-26,FF-3002-MX06-L-N60-MXN,FY26-Q1,2737.95\r
Feb-26,FF-3002-MX06-L-N60-MXN,FY26-Q2,3563.57\r
Feb-26,FF-3002-MX06-L-N60-MXN,FY26-Q3,3603.38\r
Feb-26,FF-3002-MX06-L-N60-MXN,FY26-Q4,2358.33\r
Feb-26,FF-3002-MX06-L-N60-MXN,FY27-Q1,2677.23\r
Feb-26,FF-3002-MX06-L-N60-MXN,FY27-Q2,3622.0\r
Feb-26,FF-3002-MX06-L-N60-MXN,FY27-Q3,3723.97\r
Feb-26,FF-3002-MX06-L-N60-MXN,FY27-Q4,2679.55\r
Feb-26,FF-3002-PL04-L-N60-PLN,FY26-Q1,5626.47\r
Feb-26,FF-3002-PL04-L-N60-PLN,FY26-Q2,7199.03\r
Feb-26,FF-3002-PL04-L-N60-PLN,FY26-Q3,8563.68\r
Feb-26,FF-3002-PL04-L-N60-PLN,FY26-Q4,5969.59\r
Feb-26,FF-3002-PL04-L-N60-PLN,FY27-Q1,6312.72\r
Feb-26,FF-3002-PL04-L-N60-PLN,FY27-Q2,8475.77\r
Feb-26,FF-3002-PL04-L-N60-PLN,FY27-Q3,7847.66\r
Feb-26,FF-3002-PL04-L-N60-PLN,FY27-Q4,5185.91\r
Feb-26,FF-3002-TR05-L-N60-TRY,FY26-Q1,1825.43\r
Feb-26,FF-3002-TR05-L-N60-TRY,FY26-Q2,2265.83\r
Feb-26,FF-3002-TR05-L-N60-TRY,FY26-Q3,2381.84\r
Feb-26,FF-3002-TR05-L-N60-TRY,FY26-Q4,1665.89\r
Feb-26,FF-3002-TR05-L-N60-TRY,FY27-Q1,1956.14\r
Feb-26,FF-3002-TR05-L-N60-TRY,FY27-Q2,2631.84\r
Feb-26,FF-3002-TR05-L-N60-TRY,FY27-Q3,2698.31\r
Feb-26,FF-3002-TR05-L-N60-TRY,FY27-Q4,1743.15\r
Feb-26,FF-3002-TR05-L-N90-TRY,FY26-Q1,2907.3\r
Feb-26,FF-3002-TR05-L-N90-TRY,FY26-Q2,3312.44\r
Feb-26,FF-3002-TR05-L-N90-TRY,FY26-Q3,3514.56\r
Feb-26,FF-3002-TR05-L-N90-TRY,FY26-Q4,2616.62\r
Feb-26,FF-3002-TR05-L-N90-TRY,FY27-Q1,2926.21\r
Feb-26,FF-3002-TR05-L-N90-TRY,FY27-Q2,3866.68\r
Feb-26,FF-3002-TR05-L-N90-TRY,FY27-Q3,4373.52\r
Feb-26,FF-3002-TR05-L-N90-TRY,FY27-Q4,2616.0\r
Feb-26,FF-3003-MX06-KG-N60-MXN,FY26-Q1,20866.56\r
Feb-26,FF-3003-MX06-KG-N60-MXN,FY26-Q2,28417.58\r
Feb-26,FF-3003-MX06-KG-N60-MXN,FY26-Q3,29876.0\r
Feb-26,FF-3003-MX06-KG-N60-MXN,FY26-Q4,18805.44\r
Feb-26,FF-3003-MX06-KG-N60-MXN,FY27-Q1,19847.61\r
Feb-26,FF-3003-MX06-KG-N60-MXN,FY27-Q2,29889.8\r
Feb-26,FF-3003-MX06-KG-N60-MXN,FY27-Q3,30354.01\r
Feb-26,FF-3003-MX06-KG-N60-MXN,FY27-Q4,0.0\r
Feb-26,FF-3003-TR05-KG-N60-TRY,FY26-Q1,16727.79\r
Feb-26,FF-3003-TR05-KG-N60-TRY,FY26-Q2,23432.45\r
Feb-26,FF-3003-TR05-KG-N60-TRY,FY26-Q3,26125.32\r
Feb-26,FF-3003-TR05-KG-N60-TRY,FY26-Q4,16945.95\r
Feb-26,FF-3003-TR05-KG-N60-TRY,FY27-Q1,19207.25\r
Feb-26,FF-3003-TR05-KG-N60-TRY,FY27-Q2,24439.36\r
Feb-26,FF-3003-TR05-KG-N60-TRY,FY27-Q3,24403.67\r
Feb-26,FF-3003-TR05-KG-N60-TRY,FY27-Q4,17561.93\r
Feb-26,FF-3003-PL04-KG-N60-PLN,FY26-Q1,27258.11\r
Feb-26,FF-3003-PL04-KG-N60-PLN,FY26-Q2,35926.76\r
Feb-26,FF-3003-PL04-KG-N60-PLN,FY26-Q3,37028.4\r
Feb-26,FF-3003-PL04-KG-N60-PLN,FY26-Q4,25271.09\r
Feb-26,FF-3003-PL04-KG-N60-PLN,FY27-Q1,29173.55\r
Feb-26,FF-3003-PL04-KG-N60-PLN,FY27-Q2,37471.42\r
Feb-26,FF-3003-PL04-KG-N60-PLN,FY27-Q3,40812.87\r
Feb-26,FF-3003-PL04-KG-N60-PLN,FY27-Q4,26979.23\r
Feb-26,FF-3003-NL02-KG-N30-EUR,FY26-Q1,24482.72\r
Feb-26,FF-3003-NL02-KG-N30-EUR,FY26-Q2,27843.86\r
Feb-26,FF-3003-NL02-KG-N30-EUR,FY26-Q3,32378.16\r
Feb-26,FF-3003-NL02-KG-N30-EUR,FY26-Q4,20808.23\r
Feb-26,FF-3003-NL02-KG-N30-EUR,FY27-Q1,24544.98\r
Feb-26,FF-3003-NL02-KG-N30-EUR,FY27-Q2,30314.22\r
Feb-26,FF-3003-NL02-KG-N30-EUR,FY27-Q3,35347.53\r
Feb-26,FF-3003-NL02-KG-N30-EUR,FY27-Q4,19505.48\r
Feb-26,FP-4001-MX06-TH-N60-USD,FY26-Q1,840.65\r
Feb-26,FP-4001-MX06-TH-N60-USD,FY26-Q2,1073.87\r
Feb-26,FP-4001-MX06-TH-N60-USD,FY26-Q3,1212.23\r
Feb-26,FP-4001-MX06-TH-N60-USD,FY26-Q4,789.29\r
Feb-26,FP-4001-MX06-TH-N60-USD,FY27-Q1,876.77\r
Feb-26,FP-4001-MX06-TH-N60-USD,FY27-Q2,1054.23\r
Feb-26,FP-4001-MX06-TH-N60-USD,FY27-Q3,1339.39\r
Feb-26,FP-4001-MX06-TH-N60-USD,FY27-Q4,822.0\r
Feb-26,FP-4001-TR05-TH-N60-TRY,FY26-Q1,492.72\r
Feb-26,FP-4001-TR05-TH-N60-TRY,FY26-Q2,674.79\r
Feb-26,FP-4001-TR05-TH-N60-TRY,FY26-Q3,739.24\r
Feb-26,FP-4001-TR05-TH-N60-TRY,FY26-Q4,421.65\r
Feb-26,FP-4001-TR05-TH-N60-TRY,FY27-Q1,478.18\r
Feb-26,FP-4001-TR05-TH-N60-TRY,FY27-Q2,642.93\r
Feb-26,FP-4001-TR05-TH-N60-TRY,FY27-Q3,747.85\r
Feb-26,FP-4001-TR05-TH-N60-TRY,FY27-Q4,472.85\r
Feb-26,FP-4001-NL02-TH-N60-EUR,FY26-Q1,1312.51\r
Feb-26,FP-4001-NL02-TH-N60-EUR,FY26-Q2,1659.52\r
Feb-26,FP-4001-NL02-TH-N60-EUR,FY26-Q3,1722.36\r
Feb-26,FP-4001-NL02-TH-N60-EUR,FY26-Q4,1338.91\r
Feb-26,FP-4001-NL02-TH-N60-EUR,FY27-Q1,1459.13\r
Feb-26,FP-4001-NL02-TH-N60-EUR,FY27-Q2,1968.53\r
Feb-26,FP-4001-NL02-TH-N60-EUR,FY27-Q3,2024.51\r
Feb-26,FP-4001-NL02-TH-N60-EUR,FY27-Q4,1335.37\r
Feb-26,FP-4002-DE01-TH-N90-EUR,FY26-Q1,895.4\r
Feb-26,FP-4002-DE01-TH-N90-EUR,FY26-Q2,1254.39\r
Feb-26,FP-4002-DE01-TH-N90-EUR,FY26-Q3,1350.26\r
Feb-26,FP-4002-DE01-TH-N90-EUR,FY26-Q4,871.12\r
Feb-26,FP-4002-DE01-TH-N90-EUR,FY27-Q1,928.72\r
Feb-26,FP-4002-DE01-TH-N90-EUR,FY27-Q2,1274.57\r
Feb-26,FP-4002-DE01-TH-N90-EUR,FY27-Q3,1323.92\r
Feb-26,FP-4002-DE01-TH-N90-EUR,FY27-Q4,936.25\r
Feb-26,FP-4002-PL04-TH-N60-PLN,FY26-Q1,1043.82\r
Feb-26,FP-4002-PL04-TH-N60-PLN,FY26-Q2,1520.94\r
Feb-26,FP-4002-PL04-TH-N60-PLN,FY26-Q3,1497.58\r
Feb-26,FP-4002-PL04-TH-N60-PLN,FY26-Q4,1015.78\r
Feb-26,FP-4002-PL04-TH-N60-PLN,FY27-Q1,1149.06\r
Feb-26,FP-4002-PL04-TH-N60-PLN,FY27-Q2,1506.96\r
Feb-26,FP-4002-PL04-TH-N60-PLN,FY27-Q3,1586.58\r
Feb-26,FP-4002-PL04-TH-N60-PLN,FY27-Q4,1107.16\r
Feb-26,FP-4002-MX06-TH-N60-MXN,FY26-Q1,357.39\r
Feb-26,FP-4002-MX06-TH-N60-MXN,FY26-Q2,505.67\r
Feb-26,FP-4002-MX06-TH-N60-MXN,FY26-Q3,558.06\r
Feb-26,FP-4002-MX06-TH-N60-MXN,FY26-Q4,360.14\r
Feb-26,FP-4002-MX06-TH-N60-MXN,FY27-Q1,359.33\r
Feb-26,FP-4002-MX06-TH-N60-MXN,FY27-Q2,516.41\r
Feb-26,FP-4002-MX06-TH-N60-MXN,FY27-Q3,516.77\r
Feb-26,FP-4002-MX06-TH-N60-MXN,FY27-Q4,348.3\r
Feb-26,FP-4002-GB03-TH-N60-GBP,FY26-Q1,983.04\r
Feb-26,FP-4002-GB03-TH-N60-GBP,FY26-Q2,1337.67\r
Feb-26,FP-4002-GB03-TH-N60-GBP,FY26-Q3,1433.1\r
Feb-26,FP-4002-GB03-TH-N60-GBP,FY26-Q4,962.5\r
Feb-26,FP-4002-GB03-TH-N60-GBP,FY27-Q1,1053.2\r
Feb-26,FP-4002-GB03-TH-N60-GBP,FY27-Q2,1455.77\r
Feb-26,FP-4002-GB03-TH-N60-GBP,FY27-Q3,1515.77\r
Feb-26,FP-4002-GB03-TH-N60-GBP,FY27-Q4,0.0\r
Feb-26,PKG-5009-NL02-TH-N30-EUR,FY26-Q1,0.0\r
Feb-26,PKG-5009-NL02-TH-N30-EUR,FY26-Q2,0.0\r
Feb-26,PKG-5009-NL02-TH-N30-EUR,FY26-Q3,0.0\r
Feb-26,PKG-5009-NL02-TH-N30-EUR,FY26-Q4,0.0\r
Feb-26,PKG-5009-NL02-TH-N30-EUR,FY27-Q1,0.0\r
Feb-26,PKG-5009-NL02-TH-N30-EUR,FY27-Q2,0.0\r
Feb-26,PKG-5009-NL02-TH-N30-EUR,FY27-Q3,0.0\r
Feb-26,PKG-5009-NL02-TH-N30-EUR,FY27-Q4,0.0\r
Feb-26,PKG-5005-TR05-TH-N30-TRY,FY26-Q1,0.0\r
Feb-26,PKG-5005-TR05-TH-N30-TRY,FY26-Q2,0.0\r
Feb-26,PKG-5005-TR05-TH-N30-TRY,FY26-Q3,0.0\r
Feb-26,PKG-5005-TR05-TH-N30-TRY,FY26-Q4,0.0\r
Feb-26,PKG-5005-TR05-TH-N30-TRY,FY27-Q1,0.0\r
Feb-26,PKG-5005-TR05-TH-N30-TRY,FY27-Q2,0.0\r
Feb-26,PKG-5005-TR05-TH-N30-TRY,FY27-Q3,0.0\r
Feb-26,PKG-5005-TR05-TH-N30-TRY,FY27-Q4,0.0\r
Feb-26,PKG-5005-PL04-TH-N90-PLN,FY26-Q1,0.0\r
Feb-26,PKG-5005-PL04-TH-N90-PLN,FY26-Q2,0.0\r
Feb-26,PKG-5005-PL04-TH-N90-PLN,FY26-Q3,0.0\r
Feb-26,PKG-5005-PL04-TH-N90-PLN,FY26-Q4,0.0\r
Feb-26,PKG-5005-PL04-TH-N90-PLN,FY27-Q1,0.0\r
Feb-26,PKG-5005-PL04-TH-N90-PLN,FY27-Q2,0.0\r
Feb-26,PKG-5005-PL04-TH-N90-PLN,FY27-Q3,0.0\r
Feb-26,PKG-5005-PL04-TH-N90-PLN,FY27-Q4,0.0\r
Feb-26,PKG-5008-TR05-TH-N90-TRY,FY26-Q1,0.0\r
Feb-26,PKG-5008-TR05-TH-N90-TRY,FY26-Q2,0.0\r
Feb-26,PKG-5008-TR05-TH-N90-TRY,FY26-Q3,0.0\r
Feb-26,PKG-5008-TR05-TH-N90-TRY,FY26-Q4,0.0\r
Feb-26,PKG-5008-TR05-TH-N90-TRY,FY27-Q1,0.0\r
Feb-26,PKG-5008-TR05-TH-N90-TRY,FY27-Q2,0.0\r
Feb-26,PKG-5008-TR05-TH-N90-TRY,FY27-Q3,0.0\r
Feb-26,PKG-5008-TR05-TH-N90-TRY,FY27-Q4,0.0\r
Aug-26,PKG-1001-GB03-TH-N90-GBP,FY26-Q3,14884.66\r
Aug-26,PKG-1001-GB03-TH-N90-GBP,FY26-Q4,9367.27\r
Aug-26,PKG-1001-GB03-TH-N90-GBP,FY27-Q1,9563.01\r
Aug-26,PKG-1001-GB03-TH-N90-GBP,FY27-Q2,13535.38\r
Aug-26,PKG-1001-GB03-TH-N90-GBP,FY27-Q3,14618.64\r
Aug-26,PKG-1001-GB03-TH-N90-GBP,FY27-Q4,9375.34\r
Aug-26,PKG-1001-TR05-TH-N60-TRY,FY26-Q3,8432.19\r
Aug-26,PKG-1001-TR05-TH-N60-TRY,FY26-Q4,5733.78\r
Aug-26,PKG-1001-TR05-TH-N60-TRY,FY27-Q1,6747.22\r
Aug-26,PKG-1001-TR05-TH-N60-TRY,FY27-Q2,8702.16\r
Aug-26,PKG-1001-TR05-TH-N60-TRY,FY27-Q3,10010.06\r
Aug-26,PKG-1001-TR05-TH-N60-TRY,FY27-Q4,5974.73\r
Aug-26,PKG-1002-DE01-TH-N30-EUR,FY26-Q3,17982.72\r
Aug-26,PKG-1002-DE01-TH-N30-EUR,FY26-Q4,11521.54\r
Aug-26,PKG-1002-DE01-TH-N30-EUR,FY27-Q1,12668.95\r
Aug-26,PKG-1002-DE01-TH-N30-EUR,FY27-Q2,17430.41\r
Aug-26,PKG-1002-DE01-TH-N30-EUR,FY27-Q3,18187.67\r
Aug-26,PKG-1002-DE01-TH-N30-EUR,FY27-Q4,12349.69\r
Aug-26,PKG-1002-PL04-TH-N90-USD,FY26-Q3,20911.06\r
Aug-26,PKG-1002-PL04-TH-N90-USD,FY26-Q4,14831.56\r
Aug-26,PKG-1002-PL04-TH-N90-USD,FY27-Q1,16159.35\r
Aug-26,PKG-1002-PL04-TH-N90-USD,FY27-Q2,19116.28\r
Aug-26,PKG-1002-PL04-TH-N90-USD,FY27-Q3,23672.43\r
Aug-26,PKG-1002-PL04-TH-N90-USD,FY27-Q4,14480.4\r
Aug-26,PKG-1002-GB03-TH-N90-USD,FY26-Q3,22216.54\r
Aug-26,PKG-1002-GB03-TH-N90-USD,FY26-Q4,13650.97\r
Aug-26,PKG-1002-GB03-TH-N90-USD,FY27-Q1,14696.99\r
Aug-26,PKG-1002-GB03-TH-N90-USD,FY27-Q2,21261.9\r
Aug-26,PKG-1002-GB03-TH-N90-USD,FY27-Q3,20956.56\r
Aug-26,PKG-1002-GB03-TH-N90-USD,FY27-Q4,14192.49\r
Aug-26,PKG-1003-PL04-TH-N90-PLN,FY26-Q3,23983.24\r
Aug-26,PKG-1003-PL04-TH-N90-PLN,FY26-Q4,14220.2\r
Aug-26,PKG-1003-PL04-TH-N90-PLN,FY27-Q1,18321.12\r
Aug-26,PKG-1003-PL04-TH-N90-PLN,FY27-Q2,21520.03\r
Aug-26,PKG-1003-PL04-TH-N90-PLN,FY27-Q3,24670.76\r
Aug-26,PKG-1003-PL04-TH-N90-PLN,FY27-Q4,15485.33\r
Aug-26,PKG-1003-TR05-TH-N30-TRY,FY26-Q3,19362.06\r
Aug-26,PKG-1003-TR05-TH-N30-TRY,FY26-Q4,12368.38\r
Aug-26,PKG-1003-TR05-TH-N30-TRY,FY27-Q1,12532.26\r
Aug-26,PKG-1003-TR05-TH-N30-TRY,FY27-Q2,16313.15\r
Aug-26,PKG-1003-TR05-TH-N30-TRY,FY27-Q3,17342.39\r
Aug-26,PKG-1003-TR05-TH-N30-TRY,FY27-Q4,12615.96\r
Aug-26,PKG-1004-PL04-TH-N30-PLN,FY26-Q3,14551.17\r
Aug-26,PKG-1004-PL04-TH-N30-PLN,FY26-Q4,9817.21\r
Aug-26,PKG-1004-PL04-TH-N30-PLN,FY27-Q1,10254.11\r
Aug-26,PKG-1004-PL04-TH-N30-PLN,FY27-Q2,13304.35\r
Aug-26,PKG-1004-PL04-TH-N30-PLN,FY27-Q3,14266.92\r
Aug-26,PKG-1004-PL04-TH-N30-PLN,FY27-Q4,10122.76\r
Aug-26,PKG-1004-NL02-TH-N90-EUR,FY26-Q3,8996.37\r
Aug-26,PKG-1004-NL02-TH-N90-EUR,FY26-Q4,5845.1\r
Aug-26,PKG-1004-NL02-TH-N90-EUR,FY27-Q1,6133.74\r
Aug-26,PKG-1004-NL02-TH-N90-EUR,FY27-Q2,9645.61\r
Aug-26,PKG-1004-NL02-TH-N90-EUR,FY27-Q3,9653.63\r
Aug-26,PKG-1004-NL02-TH-N90-EUR,FY27-Q4,5582.92\r
Aug-26,PKG-1004-MX06-TH-N60-MXN,FY26-Q3,13920.37\r
Aug-26,PKG-1004-MX06-TH-N60-MXN,FY26-Q4,8437.43\r
Aug-26,PKG-1004-MX06-TH-N60-MXN,FY27-Q1,10627.79\r
Aug-26,PKG-1004-MX06-TH-N60-MXN,FY27-Q2,12948.93\r
Aug-26,PKG-1004-MX06-TH-N60-MXN,FY27-Q3,12984.06\r
Aug-26,PKG-1004-MX06-TH-N60-MXN,FY27-Q4,8797.61\r
Aug-26,PKG-1005-TR05-TH-N30-TRY,FY26-Q3,0.0\r
Aug-26,PKG-1005-TR05-TH-N30-TRY,FY26-Q4,0.0\r
Aug-26,PKG-1005-TR05-TH-N30-TRY,FY27-Q1,0.0\r
Aug-26,PKG-1005-TR05-TH-N30-TRY,FY27-Q2,0.0\r
Aug-26,PKG-1005-TR05-TH-N30-TRY,FY27-Q3,0.0\r
Aug-26,PKG-1005-TR05-TH-N30-TRY,FY27-Q4,0.0\r
Aug-26,PKG-1005-PL04-TH-N90-PLN,FY26-Q3,0.0\r
Aug-26,PKG-1005-PL04-TH-N90-PLN,FY26-Q4,0.0\r
Aug-26,PKG-1005-PL04-TH-N90-PLN,FY27-Q1,0.0\r
Aug-26,PKG-1005-PL04-TH-N90-PLN,FY27-Q2,0.0\r
Aug-26,PKG-1005-PL04-TH-N90-PLN,FY27-Q3,0.0\r
Aug-26,PKG-1005-PL04-TH-N90-PLN,FY27-Q4,0.0\r
Aug-26,PKG-1005-GB03-TH-N90-GBP,FY26-Q3,10905.06\r
Aug-26,PKG-1005-GB03-TH-N90-GBP,FY26-Q4,7157.02\r
Aug-26,PKG-1005-GB03-TH-N90-GBP,FY27-Q1,7484.03\r
Aug-26,PKG-1005-GB03-TH-N90-GBP,FY27-Q2,10985.61\r
Aug-26,PKG-1005-GB03-TH-N90-GBP,FY27-Q3,12719.38\r
Aug-26,PKG-1005-GB03-TH-N90-GBP,FY27-Q4,7394.22\r
Aug-26,PKG-1006-GB03-TH-N90-GBP,FY26-Q3,669.76\r
Aug-26,PKG-1006-GB03-TH-N90-GBP,FY26-Q4,409.44\r
Aug-26,PKG-1006-GB03-TH-N90-GBP,FY27-Q1,459.23\r
Aug-26,PKG-1006-GB03-TH-N90-GBP,FY27-Q2,597.87\r
Aug-26,PKG-1006-GB03-TH-N90-GBP,FY27-Q3,702.6\r
Aug-26,PKG-1006-GB03-TH-N90-GBP,FY27-Q4,453.51\r
Aug-26,PKG-1006-DE01-TH-N90-EUR,FY26-Q3,656.4\r
Aug-26,PKG-1006-DE01-TH-N90-EUR,FY26-Q4,483.48\r
Aug-26,PKG-1006-DE01-TH-N90-EUR,FY27-Q1,520.94\r
Aug-26,PKG-1006-DE01-TH-N90-EUR,FY27-Q2,672.42\r
Aug-26,PKG-1006-DE01-TH-N90-EUR,FY27-Q3,689.19\r
Aug-26,PKG-1006-DE01-TH-N90-EUR,FY27-Q4,540.74\r
Aug-26,PKG-1006-NL02-TH-N60-EUR,FY26-Q3,1621.05\r
Aug-26,PKG-1006-NL02-TH-N60-EUR,FY26-Q4,975.38\r
Aug-26,PKG-1006-NL02-TH-N60-EUR,FY27-Q1,1011.53\r
Aug-26,PKG-1006-NL02-TH-N60-EUR,FY27-Q2,1536.85\r
Aug-26,PKG-1006-NL02-TH-N60-EUR,FY27-Q3,1626.89\r
Aug-26,PKG-1006-NL02-TH-N60-EUR,FY27-Q4,1003.89\r
Aug-26,PKG-1007-MX06-KG-N60-MXN,FY26-Q3,36179.77\r
Aug-26,PKG-1007-MX06-KG-N60-MXN,FY26-Q4,25993.98\r
Aug-26,PKG-1007-MX06-KG-N60-MXN,FY27-Q1,29066.94\r
Aug-26,PKG-1007-MX06-KG-N60-MXN,FY27-Q2,38993.25\r
Aug-26,PKG-1007-MX06-KG-N60-MXN,FY27-Q3,39710.73\r
Aug-26,PKG-1007-MX06-KG-N60-MXN,FY27-Q4,27095.31\r
Aug-26,PKG-1007-NL02-KG-N90-EUR,FY26-Q3,55132.18\r
Aug-26,PKG-1007-NL02-KG-N90-EUR,FY26-Q4,35031.3\r
Aug-26,PKG-1007-NL02-KG-N90-EUR,FY27-Q1,42346.4\r
Aug-26,PKG-1007-NL02-KG-N90-EUR,FY27-Q2,52334.23\r
Aug-26,PKG-1007-NL02-KG-N90-EUR,FY27-Q3,63493.1\r
Aug-26,PKG-1007-NL02-KG-N90-EUR,FY27-Q4,36765.96\r
Aug-26,PKG-1007-TR05-KG-N30-TRY,FY26-Q3,54606.15\r
Aug-26,PKG-1007-TR05-KG-N30-TRY,FY26-Q4,38827.05\r
Aug-26,PKG-1007-TR05-KG-N30-TRY,FY27-Q1,40348.54\r
Aug-26,PKG-1007-TR05-KG-N30-TRY,FY27-Q2,54219.29\r
Aug-26,PKG-1007-TR05-KG-N30-TRY,FY27-Q3,63237.3\r
Aug-26,PKG-1007-TR05-KG-N30-TRY,FY27-Q4,34735.02\r
Aug-26,PKG-1008-DE01-TH-N60-EUR,FY26-Q3,331.95\r
Aug-26,PKG-1008-DE01-TH-N60-EUR,FY26-Q4,203.46\r
Aug-26,PKG-1008-DE01-TH-N60-EUR,FY27-Q1,260.1\r
Aug-26,PKG-1008-DE01-TH-N60-EUR,FY27-Q2,326.46\r
Aug-26,PKG-1008-DE01-TH-N60-EUR,FY27-Q3,329.79\r
Aug-26,PKG-1008-DE01-TH-N60-EUR,FY27-Q4,207.53\r
Aug-26,PKG-1008-TR05-TH-N90-TRY,FY26-Q3,0.0\r
Aug-26,PKG-1008-TR05-TH-N90-TRY,FY26-Q4,0.0\r
Aug-26,PKG-1008-TR05-TH-N90-TRY,FY27-Q1,0.0\r
Aug-26,PKG-1008-TR05-TH-N90-TRY,FY27-Q2,0.0\r
Aug-26,PKG-1008-TR05-TH-N90-TRY,FY27-Q3,0.0\r
Aug-26,PKG-1008-TR05-TH-N90-TRY,FY27-Q4,0.0\r
Aug-26,PKG-1009-NL02-TH-N30-EUR,FY26-Q3,0.0\r
Aug-26,PKG-1009-NL02-TH-N30-EUR,FY26-Q4,0.0\r
Aug-26,PKG-1009-NL02-TH-N30-EUR,FY27-Q1,0.0\r
Aug-26,PKG-1009-NL02-TH-N30-EUR,FY27-Q2,0.0\r
Aug-26,PKG-1009-NL02-TH-N30-EUR,FY27-Q3,0.0\r
Aug-26,PKG-1009-NL02-TH-N30-EUR,FY27-Q4,0.0\r
Aug-26,PKG-1009-DE01-TH-N90-EUR,FY26-Q3,6572.55\r
Aug-26,PKG-1009-DE01-TH-N90-EUR,FY26-Q4,4294.76\r
Aug-26,PKG-1009-DE01-TH-N90-EUR,FY27-Q1,5169.79\r
Aug-26,PKG-1009-DE01-TH-N90-EUR,FY27-Q2,5822.52\r
Aug-26,PKG-1009-DE01-TH-N90-EUR,FY27-Q3,6597.81\r
Aug-26,PKG-1009-DE01-TH-N90-EUR,FY27-Q4,4537.77\r
Aug-26,PKG-1009-PL04-TH-N30-PLN,FY26-Q3,9129.21\r
Aug-26,PKG-1009-PL04-TH-N30-PLN,FY26-Q4,6331.67\r
Aug-26,PKG-1009-PL04-TH-N30-PLN,FY27-Q1,6626.68\r
Aug-26,PKG-1009-PL04-TH-N30-PLN,FY27-Q2,9426.16\r
Aug-26,PKG-1009-PL04-TH-N30-PLN,FY27-Q3,8848.51\r
Aug-26,PKG-1009-PL04-TH-N30-PLN,FY27-Q4,6069.54\r
Aug-26,PKG-1009-TR05-TH-N90-TRY,FY26-Q3,12987.0\r
Aug-26,PKG-1009-TR05-TH-N90-TRY,FY26-Q4,7604.67\r
Aug-26,PKG-1009-TR05-TH-N90-TRY,FY27-Q1,8796.47\r
Aug-26,PKG-1009-TR05-TH-N90-TRY,FY27-Q2,11498.83\r
Aug-26,PKG-1009-TR05-TH-N90-TRY,FY27-Q3,12662.21\r
Aug-26,PKG-1009-TR05-TH-N90-TRY,FY27-Q4,8184.5\r
Aug-26,PKG-1010-PL04-EA-N30-PLN,FY26-Q3,42063.69\r
Aug-26,PKG-1010-PL04-EA-N30-PLN,FY26-Q4,26963.77\r
Aug-26,PKG-1010-PL04-EA-N30-PLN,FY27-Q1,28354.04\r
Aug-26,PKG-1010-PL04-EA-N30-PLN,FY27-Q2,40888.34\r
Aug-26,PKG-1010-PL04-EA-N30-PLN,FY27-Q3,43870.24\r
Aug-26,PKG-1010-PL04-EA-N30-PLN,FY27-Q4,28459.98\r
Aug-26,PKG-1010-GB03-EA-N30-GBP,FY26-Q3,35114.86\r
Aug-26,PKG-1010-GB03-EA-N30-GBP,FY26-Q4,22997.08\r
Aug-26,PKG-1010-GB03-EA-N30-GBP,FY27-Q1,25156.18\r
Aug-26,PKG-1010-GB03-EA-N30-GBP,FY27-Q2,33599.64\r
Aug-26,PKG-1010-GB03-EA-N30-GBP,FY27-Q3,39953.57\r
Aug-26,PKG-1010-GB03-EA-N30-GBP,FY27-Q4,24513.36\r
Aug-26,PKG-1010-MX06-EA-N60-MXN,FY26-Q3,17552.77\r
Aug-26,PKG-1010-MX06-EA-N60-MXN,FY26-Q4,11525.91\r
Aug-26,PKG-1010-MX06-EA-N60-MXN,FY27-Q1,12971.65\r
Aug-26,PKG-1010-MX06-EA-N60-MXN,FY27-Q2,18170.87\r
Aug-26,PKG-1010-MX06-EA-N60-MXN,FY27-Q3,21207.78\r
Aug-26,PKG-1010-MX06-EA-N60-MXN,FY27-Q4,12705.95\r
Aug-26,ING-2001-TR05-KG-N90-TRY,FY26-Q3,1981447.83\r
Aug-26,ING-2001-TR05-KG-N90-TRY,FY26-Q4,1429408.49\r
Aug-26,ING-2001-TR05-KG-N90-TRY,FY27-Q1,1488857.95\r
Aug-26,ING-2001-TR05-KG-N90-TRY,FY27-Q2,1805732.27\r
Aug-26,ING-2001-TR05-KG-N90-TRY,FY27-Q3,2246775.3\r
Aug-26,ING-2001-TR05-KG-N90-TRY,FY27-Q4,1357771.75\r
Aug-26,ING-2001-NL02-KG-N60-EUR,FY26-Q3,830500.03\r
Aug-26,ING-2001-NL02-KG-N60-EUR,FY26-Q4,510507.2\r
Aug-26,ING-2001-NL02-KG-N60-EUR,FY27-Q1,630816.53\r
Aug-26,ING-2001-NL02-KG-N60-EUR,FY27-Q2,797202.69\r
Aug-26,ING-2001-NL02-KG-N60-EUR,FY27-Q3,957479.87\r
Aug-26,ING-2001-NL02-KG-N60-EUR,FY27-Q4,573303.23\r
Aug-26,ING-2001-NL02-KG-N90-EUR,FY26-Q3,1149476.62\r
Aug-26,ING-2001-NL02-KG-N90-EUR,FY26-Q4,672434.86\r
Aug-26,ING-2001-NL02-KG-N90-EUR,FY27-Q1,749411.85\r
Aug-26,ING-2001-NL02-KG-N90-EUR,FY27-Q2,946324.64\r
Aug-26,ING-2001-NL02-KG-N90-EUR,FY27-Q3,1126204.15\r
Aug-26,ING-2001-NL02-KG-N90-EUR,FY27-Q4,694020.02\r
Aug-26,ING-2001-DE01-KG-N60-EUR,FY26-Q3,1243337.74\r
Aug-26,ING-2001-DE01-KG-N60-EUR,FY26-Q4,806646.3\r
Aug-26,ING-2001-DE01-KG-N60-EUR,FY27-Q1,896640.35\r
Aug-26,ING-2001-DE01-KG-N60-EUR,FY27-Q2,1250827.91\r
Aug-26,ING-2001-DE01-KG-N60-EUR,FY27-Q3,1317308.68\r
Aug-26,ING-2001-DE01-KG-N60-EUR,FY27-Q4,815724.9\r
Aug-26,ING-2001-DE01-KG-N90-EUR,FY26-Q3,477806.4\r
Aug-26,ING-2001-DE01-KG-N90-EUR,FY26-Q4,336415.65\r
Aug-26,ING-2001-DE01-KG-N90-EUR,FY27-Q1,343664.1\r
Aug-26,ING-2001-DE01-KG-N90-EUR,FY27-Q2,439721.35\r
Aug-26,ING-2001-DE01-KG-N90-EUR,FY27-Q3,524657.48\r
Aug-26,ING-2001-DE01-KG-N90-EUR,FY27-Q4,330001.17\r
Aug-26,ING-2001-GB03-KG-N90-GBP,FY26-Q3,2377039.8\r
Aug-26,ING-2001-GB03-KG-N90-GBP,FY26-Q4,1384658.29\r
Aug-26,ING-2001-GB03-KG-N90-GBP,FY27-Q1,1697041.54\r
Aug-26,ING-2001-GB03-KG-N90-GBP,FY27-Q2,1986146.76\r
Aug-26,ING-2001-GB03-KG-N90-GBP,FY27-Q3,2236698.94\r
Aug-26,ING-2001-GB03-KG-N90-GBP,FY27-Q4,1460203.84\r
Aug-26,ING-2002-GB03-KG-N90-GBP,FY26-Q3,1052047.11\r
Aug-26,ING-2002-GB03-KG-N90-GBP,FY26-Q4,781693.16\r
Aug-26,ING-2002-GB03-KG-N90-GBP,FY27-Q1,745644.35\r
Aug-26,ING-2002-GB03-KG-N90-GBP,FY27-Q2,974840.07\r
Aug-26,ING-2002-GB03-KG-N90-GBP,FY27-Q3,1103947.64\r
Aug-26,ING-2002-GB03-KG-N90-GBP,FY27-Q4,746014.51\r
Aug-26,ING-2002-TR05-KG-N60-TRY,FY26-Q3,487243.16\r
Aug-26,ING-2002-TR05-KG-N60-TRY,FY26-Q4,358279.92\r
Aug-26,ING-2002-TR05-KG-N60-TRY,FY27-Q1,321260.25\r
Aug-26,ING-2002-TR05-KG-N60-TRY,FY27-Q2,496617.42\r
Aug-26,ING-2002-TR05-KG-N60-TRY,FY27-Q3,526697.52\r
Aug-26,ING-2002-TR05-KG-N60-TRY,FY27-Q4,336112.34\r
Aug-26,ING-2002-TR05-KG-N90-TRY,FY26-Q3,260810.83\r
Aug-26,ING-2002-TR05-KG-N90-TRY,FY26-Q4,198310.96\r
Aug-26,ING-2002-TR05-KG-N90-TRY,FY27-Q1,199042.86\r
Aug-26,ING-2002-TR05-KG-N90-TRY,FY27-Q2,277007.52\r
Aug-26,ING-2002-TR05-KG-N90-TRY,FY27-Q3,315282.15\r
Aug-26,ING-2002-TR05-KG-N90-TRY,FY27-Q4,192545.4\r
Aug-26,ING-2002-NL02-KG-N90-EUR,FY26-Q3,442794.56\r
Aug-26,ING-2002-NL02-KG-N90-EUR,FY26-Q4,304657.52\r
Aug-26,ING-2002-NL02-KG-N90-EUR,FY27-Q1,346666.79\r
Aug-26,ING-2002-NL02-KG-N90-EUR,FY27-Q2,407006.9\r
Aug-26,ING-2002-NL02-KG-N90-EUR,FY27-Q3,426249.31\r
Aug-26,ING-2002-NL02-KG-N90-EUR,FY27-Q4,312436.84\r
Aug-26,ING-2003-NL02-KG-N60-EUR,FY26-Q3,96350.48\r
Aug-26,ING-2003-NL02-KG-N60-EUR,FY26-Q4,58481.32\r
Aug-26,ING-2003-NL02-KG-N60-EUR,FY27-Q1,61027.67\r
Aug-26,ING-2003-NL02-KG-N60-EUR,FY27-Q2,97023.97\r
Aug-26,ING-2003-NL02-KG-N60-EUR,FY27-Q3,100882.83\r
Aug-26,ING-2003-NL02-KG-N60-EUR,FY27-Q4,62223.59\r
Aug-26,ING-2003-TR05-KG-N60-USD,FY26-Q3,157672.59\r
Aug-26,ING-2003-TR05-KG-N60-USD,FY26-Q4,98178.61\r
Aug-26,ING-2003-TR05-KG-N60-USD,FY27-Q1,125324.71\r
Aug-26,ING-2003-TR05-KG-N60-USD,FY27-Q2,142960.22\r
Aug-26,ING-2003-TR05-KG-N60-USD,FY27-Q3,154767.94\r
Aug-26,ING-2003-TR05-KG-N60-USD,FY27-Q4,103273.16\r
Aug-26,ING-2004-PL04-KG-N30-PLN,FY26-Q3,65622.9\r
Aug-26,ING-2004-PL04-KG-N30-PLN,FY26-Q4,37847.23\r
Aug-26,ING-2004-PL04-KG-N30-PLN,FY27-Q1,45160.12\r
Aug-26,ING-2004-PL04-KG-N30-PLN,FY27-Q2,57693.2\r
Aug-26,ING-2004-PL04-KG-N30-PLN,FY27-Q3,62791.58\r
Aug-26,ING-2004-PL04-KG-N30-PLN,FY27-Q4,43329.93\r
Aug-26,ING-2004-GB03-KG-N90-GBP,FY26-Q3,126784.67\r
Aug-26,ING-2004-GB03-KG-N90-GBP,FY26-Q4,91522.67\r
Aug-26,ING-2004-GB03-KG-N90-GBP,FY27-Q1,94568.52\r
Aug-26,ING-2004-GB03-KG-N90-GBP,FY27-Q2,122627.1\r
Aug-26,ING-2004-GB03-KG-N90-GBP,FY27-Q3,144244.82\r
Aug-26,ING-2004-GB03-KG-N90-GBP,FY27-Q4,90684.87\r
Aug-26,ING-2004-NL02-KG-N60-EUR,FY26-Q3,37022.51\r
Aug-26,ING-2004-NL02-KG-N60-EUR,FY26-Q4,26497.83\r
Aug-26,ING-2004-NL02-KG-N60-EUR,FY27-Q1,27082.5\r
Aug-26,ING-2004-NL02-KG-N60-EUR,FY27-Q2,33069.3\r
Aug-26,ING-2004-NL02-KG-N60-EUR,FY27-Q3,35159.87\r
Aug-26,ING-2004-NL02-KG-N60-EUR,FY27-Q4,23239.22\r
Aug-26,ING-2004-DE01-KG-N60-EUR,FY26-Q3,48669.56\r
Aug-26,ING-2004-DE01-KG-N60-EUR,FY26-Q4,38176.56\r
Aug-26,ING-2004-DE01-KG-N60-EUR,FY27-Q1,37433.26\r
Aug-26,ING-2004-DE01-KG-N60-EUR,FY27-Q2,51086.08\r
Aug-26,ING-2004-DE01-KG-N60-EUR,FY27-Q3,59411.69\r
Aug-26,ING-2004-DE01-KG-N60-EUR,FY27-Q4,35052.91\r
Aug-26,ING-2005-MX06-KG-N90-MXN,FY26-Q3,63884.02\r
Aug-26,ING-2005-MX06-KG-N90-MXN,FY26-Q4,40046.56\r
Aug-26,ING-2005-MX06-KG-N90-MXN,FY27-Q1,46456.84\r
Aug-26,ING-2005-MX06-KG-N90-MXN,FY27-Q2,54001.22\r
Aug-26,ING-2005-MX06-KG-N90-MXN,FY27-Q3,63693.28\r
Aug-26,ING-2005-MX06-KG-N90-MXN,FY27-Q4,40275.93\r
Aug-26,ING-2005-GB03-KG-N60-GBP,FY26-Q3,40044.63\r
Aug-26,ING-2005-GB03-KG-N60-GBP,FY26-Q4,25764.98\r
Aug-26,ING-2005-GB03-KG-N60-GBP,FY27-Q1,27624.31\r
Aug-26,ING-2005-GB03-KG-N60-GBP,FY27-Q2,35829.73\r
Aug-26,ING-2005-GB03-KG-N60-GBP,FY27-Q3,38518.7\r
Aug-26,ING-2005-GB03-KG-N60-GBP,FY27-Q4,22405.66\r
Aug-26,ING-2005-NL02-KG-N60-EUR,FY26-Q3,31953.04\r
Aug-26,ING-2005-NL02-KG-N60-EUR,FY26-Q4,20342.76\r
Aug-26,ING-2005-NL02-KG-N60-EUR,FY27-Q1,21134.22\r
Aug-26,ING-2005-NL02-KG-N60-EUR,FY27-Q2,29123.83\r
Aug-26,ING-2005-NL02-KG-N60-EUR,FY27-Q3,32787.29\r
Aug-26,ING-2005-NL02-KG-N60-EUR,FY27-Q4,22473.59\r
Aug-26,ING-2006-GB03-KG-N90-GBP,FY26-Q3,781179.51\r
Aug-26,ING-2006-GB03-KG-N90-GBP,FY26-Q4,452967.86\r
Aug-26,ING-2006-GB03-KG-N90-GBP,FY27-Q1,534555.51\r
Aug-26,ING-2006-GB03-KG-N90-GBP,FY27-Q2,592259.62\r
Aug-26,ING-2006-GB03-KG-N90-GBP,FY27-Q3,742138.17\r
Aug-26,ING-2006-GB03-KG-N90-GBP,FY27-Q4,463401.35\r
Aug-26,ING-2006-NL02-KG-N90-EUR,FY26-Q3,629059.26\r
Aug-26,ING-2006-NL02-KG-N90-EUR,FY26-Q4,436003.72\r
Aug-26,ING-2006-NL02-KG-N90-EUR,FY27-Q1,555986.75\r
Aug-26,ING-2006-NL02-KG-N90-EUR,FY27-Q2,632164.36\r
Aug-26,ING-2006-NL02-KG-N90-EUR,FY27-Q3,713656.39\r
Aug-26,ING-2006-NL02-KG-N90-EUR,FY27-Q4,418990.24\r
Aug-26,ING-2006-DE01-KG-N60-EUR,FY26-Q3,548229.76\r
Aug-26,ING-2006-DE01-KG-N60-EUR,FY26-Q4,344113.96\r
Aug-26,ING-2006-DE01-KG-N60-EUR,FY27-Q1,398072.6\r
Aug-26,ING-2006-DE01-KG-N60-EUR,FY27-Q2,529148.13\r
Aug-26,ING-2006-DE01-KG-N60-EUR,FY27-Q3,573768.55\r
Aug-26,ING-2006-DE01-KG-N60-EUR,FY27-Q4,352699.82\r
Aug-26,ING-2006-PL04-KG-N30-PLN,FY26-Q3,922283.91\r
Aug-26,ING-2006-PL04-KG-N30-PLN,FY26-Q4,644783.58\r
Aug-26,ING-2006-PL04-KG-N30-PLN,FY27-Q1,679535.38\r
Aug-26,ING-2006-PL04-KG-N30-PLN,FY27-Q2,974838.13\r
Aug-26,ING-2006-PL04-KG-N30-PLN,FY27-Q3,1034066.46\r
Aug-26,ING-2006-PL04-KG-N30-PLN,FY27-Q4,609946.16\r
Aug-26,ING-2007-GB03-KG-N90-GBP,FY26-Q3,1479.24\r
Aug-26,ING-2007-GB03-KG-N90-GBP,FY26-Q4,1055.82\r
Aug-26,ING-2007-GB03-KG-N90-GBP,FY27-Q1,1005.95\r
Aug-26,ING-2007-GB03-KG-N90-GBP,FY27-Q2,1528.84\r
Aug-26,ING-2007-GB03-KG-N90-GBP,FY27-Q3,1632.47\r
Aug-26,ING-2007-GB03-KG-N90-GBP,FY27-Q4,1022.41\r
Aug-26,ING-2007-TR05-KG-N30-TRY,FY26-Q3,2261.69\r
Aug-26,ING-2007-TR05-KG-N30-TRY,FY26-Q4,1314.35\r
Aug-26,ING-2007-TR05-KG-N30-TRY,FY27-Q1,1569.98\r
Aug-26,ING-2007-TR05-KG-N30-TRY,FY27-Q2,1886.03\r
Aug-26,ING-2007-TR05-KG-N30-TRY,FY27-Q3,2098.0\r
Aug-26,ING-2007-TR05-KG-N30-TRY,FY27-Q4,1596.27\r
Aug-26,ING-2007-NL02-KG-N90-EUR,FY26-Q3,2301.54\r
Aug-26,ING-2007-NL02-KG-N90-EUR,FY26-Q4,1617.82\r
Aug-26,ING-2007-NL02-KG-N90-EUR,FY27-Q1,1615.09\r
Aug-26,ING-2007-NL02-KG-N90-EUR,FY27-Q2,2184.4\r
Aug-26,ING-2007-NL02-KG-N90-EUR,FY27-Q3,2525.99\r
Aug-26,ING-2007-NL02-KG-N90-EUR,FY27-Q4,1422.25\r
Aug-26,FF-3001-DE01-L-N60-EUR,FY26-Q3,12174.42\r
Aug-26,FF-3001-DE01-L-N60-EUR,FY26-Q4,8715.16\r
Aug-26,FF-3001-DE01-L-N60-EUR,FY27-Q1,9655.77\r
Aug-26,FF-3001-DE01-L-N60-EUR,FY27-Q2,12947.16\r
Aug-26,FF-3001-DE01-L-N60-EUR,FY27-Q3,14077.65\r
Aug-26,FF-3001-DE01-L-N60-EUR,FY27-Q4,8160.48\r
Aug-26,FF-3001-PL04-L-N90-PLN,FY26-Q3,5906.19\r
Aug-26,FF-3001-PL04-L-N90-PLN,FY26-Q4,3880.92\r
Aug-26,FF-3001-PL04-L-N90-PLN,FY27-Q1,4085.96\r
Aug-26,FF-3001-PL04-L-N90-PLN,FY27-Q2,5851.35\r
Aug-26,FF-3001-PL04-L-N90-PLN,FY27-Q3,6415.95\r
Aug-26,FF-3001-PL04-L-N90-PLN,FY27-Q4,3821.48\r
Aug-26,FF-3001-GB03-L-N60-GBP,FY26-Q3,11694.27\r
Aug-26,FF-3001-GB03-L-N60-GBP,FY26-Q4,8339.13\r
Aug-26,FF-3001-GB03-L-N60-GBP,FY27-Q1,8035.34\r
Aug-26,FF-3001-GB03-L-N60-GBP,FY27-Q2,11842.5\r
Aug-26,FF-3001-GB03-L-N60-GBP,FY27-Q3,11884.57\r
Aug-26,FF-3001-GB03-L-N60-GBP,FY27-Q4,8318.37\r
Aug-26,FF-3001-TR05-L-N90-TRY,FY26-Q3,15548.02\r
Aug-26,FF-3001-TR05-L-N90-TRY,FY26-Q4,10927.38\r
Aug-26,FF-3001-TR05-L-N90-TRY,FY27-Q1,13340.44\r
Aug-26,FF-3001-TR05-L-N90-TRY,FY27-Q2,15135.74\r
Aug-26,FF-3001-TR05-L-N90-TRY,FY27-Q3,16678.13\r
Aug-26,FF-3001-TR05-L-N90-TRY,FY27-Q4,11236.27\r
Aug-26,FF-3002-GB03-L-N60-GBP,FY26-Q3,8848.39\r
Aug-26,FF-3002-GB03-L-N60-GBP,FY26-Q4,5589.62\r
Aug-26,FF-3002-GB03-L-N60-GBP,FY27-Q1,6778.29\r
Aug-26,FF-3002-GB03-L-N60-GBP,FY27-Q2,7546.84\r
Aug-26,FF-3002-GB03-L-N60-GBP,FY27-Q3,8848.22\r
Aug-26,FF-3002-GB03-L-N60-GBP,FY27-Q4,6469.37\r
Aug-26,FF-3002-MX06-L-N60-MXN,FY26-Q3,3612.12\r
Aug-26,FF-3002-MX06-L-N60-MXN,FY26-Q4,2501.44\r
Aug-26,FF-3002-MX06-L-N60-MXN,FY27-Q1,2646.49\r
Aug-26,FF-3002-MX06-L-N60-MXN,FY27-Q2,3513.97\r
Aug-26,FF-3002-MX06-L-N60-MXN,FY27-Q3,3459.66\r
Aug-26,FF-3002-MX06-L-N60-MXN,FY27-Q4,2759.92\r
Aug-26,FF-3002-PL04-L-N60-PLN,FY26-Q3,7970.82\r
Aug-26,FF-3002-PL04-L-N60-PLN,FY26-Q4,5706.67\r
Aug-26,FF-3002-PL04-L-N60-PLN,FY27-Q1,6252.63\r
Aug-26,FF-3002-PL04-L-N60-PLN,FY27-Q2,8530.14\r
Aug-26,FF-3002-PL04-L-N60-PLN,FY27-Q3,8146.38\r
Aug-26,FF-3002-PL04-L-N60-PLN,FY27-Q4,5263.29\r
Aug-26,FF-3002-TR05-L-N60-TRY,FY26-Q3,2231.87\r
Aug-26,FF-3002-TR05-L-N60-TRY,FY26-Q4,1544.88\r
Aug-26,FF-3002-TR05-L-N60-TRY,FY27-Q1,1899.03\r
Aug-26,FF-3002-TR05-L-N60-TRY,FY27-Q2,2605.08\r
Aug-26,FF-3002-TR05-L-N60-TRY,FY27-Q3,2673.57\r
Aug-26,FF-3002-TR05-L-N60-TRY,FY27-Q4,1683.39\r
Aug-26,FF-3002-TR05-L-N90-TRY,FY26-Q3,3656.43\r
Aug-26,FF-3002-TR05-L-N90-TRY,FY26-Q4,2578.67\r
Aug-26,FF-3002-TR05-L-N90-TRY,FY27-Q1,2829.89\r
Aug-26,FF-3002-TR05-L-N90-TRY,FY27-Q2,3588.64\r
Aug-26,FF-3002-TR05-L-N90-TRY,FY27-Q3,4262.12\r
Aug-26,FF-3002-TR05-L-N90-TRY,FY27-Q4,2449.33\r
Aug-26,FF-3003-MX06-KG-N60-MXN,FY26-Q3,31594.35\r
Aug-26,FF-3003-MX06-KG-N60-MXN,FY26-Q4,18662.79\r
Aug-26,FF-3003-MX06-KG-N60-MXN,FY27-Q1,20922.47\r
Aug-26,FF-3003-MX06-KG-N60-MXN,FY27-Q2,29106.86\r
Aug-26,FF-3003-MX06-KG-N60-MXN,FY27-Q3,30952.1\r
Aug-26,FF-3003-MX06-KG-N60-MXN,FY27-Q4,0.0\r
Aug-26,FF-3003-TR05-KG-N60-TRY,FY26-Q3,25224.2\r
Aug-26,FF-3003-TR05-KG-N60-TRY,FY26-Q4,16882.6\r
Aug-26,FF-3003-TR05-KG-N60-TRY,FY27-Q1,19517.07\r
Aug-26,FF-3003-TR05-KG-N60-TRY,FY27-Q2,23507.67\r
Aug-26,FF-3003-TR05-KG-N60-TRY,FY27-Q3,24324.67\r
Aug-26,FF-3003-TR05-KG-N60-TRY,FY27-Q4,17786.03\r
Aug-26,FF-3003-PL04-KG-N60-PLN,FY26-Q3,37396.33\r
Aug-26,FF-3003-PL04-KG-N60-PLN,FY26-Q4,25385.53\r
Aug-26,FF-3003-PL04-KG-N60-PLN,FY27-Q1,27098.82\r
Aug-26,FF-3003-PL04-KG-N60-PLN,FY27-Q2,37571.41\r
Aug-26,FF-3003-PL04-KG-N60-PLN,FY27-Q3,41360.76\r
Aug-26,FF-3003-PL04-KG-N60-PLN,FY27-Q4,29408.16\r
Aug-26,FF-3003-NL02-KG-N30-EUR,FY26-Q3,30924.15\r
Aug-26,FF-3003-NL02-KG-N30-EUR,FY26-Q4,22896.95\r
Aug-26,FF-3003-NL02-KG-N30-EUR,FY27-Q1,24278.17\r
Aug-26,FF-3003-NL02-KG-N30-EUR,FY27-Q2,29458.73\r
Aug-26,FF-3003-NL02-KG-N30-EUR,FY27-Q3,35865.33\r
Aug-26,FF-3003-NL02-KG-N30-EUR,FY27-Q4,19134.8\r
Aug-26,FP-4001-MX06-TH-N60-USD,FY26-Q3,1229.0\r
Aug-26,FP-4001-MX06-TH-N60-USD,FY26-Q4,834.26\r
Aug-26,FP-4001-MX06-TH-N60-USD,FY27-Q1,832.65\r
Aug-26,FP-4001-MX06-TH-N60-USD,FY27-Q2,1051.82\r
Aug-26,FP-4001-MX06-TH-N60-USD,FY27-Q3,1321.41\r
Aug-26,FP-4001-MX06-TH-N60-USD,FY27-Q4,757.19\r
Aug-26,FP-4001-TR05-TH-N60-TRY,FY26-Q3,728.38\r
Aug-26,FP-4001-TR05-TH-N60-TRY,FY26-Q4,438.15\r
Aug-26,FP-4001-TR05-TH-N60-TRY,FY27-Q1,511.16\r
Aug-26,FP-4001-TR05-TH-N60-TRY,FY27-Q2,667.69\r
Aug-26,FP-4001-TR05-TH-N60-TRY,FY27-Q3,711.82\r
Aug-26,FP-4001-TR05-TH-N60-TRY,FY27-Q4,452.27\r
Aug-26,FP-4001-NL02-TH-N60-EUR,FY26-Q3,1723.7\r
Aug-26,FP-4001-NL02-TH-N60-EUR,FY26-Q4,1283.8\r
Aug-26,FP-4001-NL02-TH-N60-EUR,FY27-Q1,1352.29\r
Aug-26,FP-4001-NL02-TH-N60-EUR,FY27-Q2,1961.35\r
Aug-26,FP-4001-NL02-TH-N60-EUR,FY27-Q3,2032.2\r
Aug-26,FP-4001-NL02-TH-N60-EUR,FY27-Q4,1293.39\r
Aug-26,FP-4002-DE01-TH-N90-EUR,FY26-Q3,1304.3\r
Aug-26,FP-4002-DE01-TH-N90-EUR,FY26-Q4,915.33\r
Aug-26,FP-4002-DE01-TH-N90-EUR,FY27-Q1,946.31\r
Aug-26,FP-4002-DE01-TH-N90-EUR,FY27-Q2,1218.72\r
Aug-26,FP-4002-DE01-TH-N90-EUR,FY27-Q3,1291.84\r
Aug-26,FP-4002-DE01-TH-N90-EUR,FY27-Q4,873.42\r
Aug-26,FP-4002-PL04-TH-N60-PLN,FY26-Q3,1552.85\r
Aug-26,FP-4002-PL04-TH-N60-PLN,FY26-Q4,998.39\r
Aug-26,FP-4002-PL04-TH-N60-PLN,FY27-Q1,1155.3\r
Aug-26,FP-4002-PL04-TH-N60-PLN,FY27-Q2,1497.91\r
Aug-26,FP-4002-PL04-TH-N60-PLN,FY27-Q3,1639.41\r
Aug-26,FP-4002-PL04-TH-N60-PLN,FY27-Q4,1133.29\r
Aug-26,FP-4002-MX06-TH-N60-MXN,FY26-Q3,512.41\r
Aug-26,FP-4002-MX06-TH-N60-MXN,FY26-Q4,340.55\r
Aug-26,FP-4002-MX06-TH-N60-MXN,FY27-Q1,372.39\r
Aug-26,FP-4002-MX06-TH-N60-MXN,FY27-Q2,471.42\r
Aug-26,FP-4002-MX06-TH-N60-MXN,FY27-Q3,554.85\r
Aug-26,FP-4002-MX06-TH-N60-MXN,FY27-Q4,354.13\r
Aug-26,FP-4002-GB03-TH-N60-GBP,FY26-Q3,1441.65\r
Aug-26,FP-4002-GB03-TH-N60-GBP,FY26-Q4,917.46\r
Aug-26,FP-4002-GB03-TH-N60-GBP,FY27-Q1,1034.49\r
Aug-26,FP-4002-GB03-TH-N60-GBP,FY27-Q2,1359.46\r
Aug-26,FP-4002-GB03-TH-N60-GBP,FY27-Q3,1545.54\r
Aug-26,FP-4002-GB03-TH-N60-GBP,FY27-Q4,0.0\r
Aug-26,PKG-5009-NL02-TH-N30-EUR,FY26-Q3,19158.18\r
Aug-26,PKG-5009-NL02-TH-N30-EUR,FY26-Q4,11884.15\r
Aug-26,PKG-5009-NL02-TH-N30-EUR,FY27-Q1,13998.66\r
Aug-26,PKG-5009-NL02-TH-N30-EUR,FY27-Q2,18109.63\r
Aug-26,PKG-5009-NL02-TH-N30-EUR,FY27-Q3,20041.85\r
Aug-26,PKG-5009-NL02-TH-N30-EUR,FY27-Q4,12111.97\r
Aug-26,PKG-5005-TR05-TH-N30-TRY,FY26-Q3,20909.08\r
Aug-26,PKG-5005-TR05-TH-N30-TRY,FY26-Q4,13629.76\r
Aug-26,PKG-5005-TR05-TH-N30-TRY,FY27-Q1,16274.74\r
Aug-26,PKG-5005-TR05-TH-N30-TRY,FY27-Q2,18970.61\r
Aug-26,PKG-5005-TR05-TH-N30-TRY,FY27-Q3,20391.13\r
Aug-26,PKG-5005-TR05-TH-N30-TRY,FY27-Q4,14437.84\r
Aug-26,PKG-5005-PL04-TH-N90-PLN,FY26-Q3,11970.49\r
Aug-26,PKG-5005-PL04-TH-N90-PLN,FY26-Q4,7012.3\r
Aug-26,PKG-5005-PL04-TH-N90-PLN,FY27-Q1,7771.75\r
Aug-26,PKG-5005-PL04-TH-N90-PLN,FY27-Q2,10940.91\r
Aug-26,PKG-5005-PL04-TH-N90-PLN,FY27-Q3,11261.2\r
Aug-26,PKG-5005-PL04-TH-N90-PLN,FY27-Q4,7646.07\r
Aug-26,PKG-5008-TR05-TH-N90-TRY,FY26-Q3,529.72\r
Aug-26,PKG-5008-TR05-TH-N90-TRY,FY26-Q4,331.11\r
Aug-26,PKG-5008-TR05-TH-N90-TRY,FY27-Q1,364.19\r
Aug-26,PKG-5008-TR05-TH-N90-TRY,FY27-Q2,460.98\r
Aug-26,PKG-5008-TR05-TH-N90-TRY,FY27-Q3,487.59\r
Aug-26,PKG-5008-TR05-TH-N90-TRY,FY27-Q4,346.02\r
Oct-26,PKG-1001-GB03-TH-N90-GBP,FY26-Q4,9654.88\r
Oct-26,PKG-1001-GB03-TH-N90-GBP,FY27-Q1,9717.59\r
Oct-26,PKG-1001-GB03-TH-N90-GBP,FY27-Q2,12495.05\r
Oct-26,PKG-1001-GB03-TH-N90-GBP,FY27-Q3,14979.51\r
Oct-26,PKG-1001-GB03-TH-N90-GBP,FY27-Q4,8880.2\r
Oct-26,PKG-1001-TR05-TH-N60-TRY,FY26-Q4,5885.11\r
Oct-26,PKG-1001-TR05-TH-N60-TRY,FY27-Q1,6883.57\r
Oct-26,PKG-1001-TR05-TH-N60-TRY,FY27-Q2,9050.34\r
Oct-26,PKG-1001-TR05-TH-N60-TRY,FY27-Q3,9828.48\r
Oct-26,PKG-1001-TR05-TH-N60-TRY,FY27-Q4,6019.34\r
Oct-26,PKG-1002-DE01-TH-N30-EUR,FY26-Q4,11784.19\r
Oct-26,PKG-1002-DE01-TH-N30-EUR,FY27-Q1,12678.02\r
Oct-26,PKG-1002-DE01-TH-N30-EUR,FY27-Q2,17249.31\r
Oct-26,PKG-1002-DE01-TH-N30-EUR,FY27-Q3,18306.81\r
Oct-26,PKG-1002-DE01-TH-N30-EUR,FY27-Q4,12468.19\r
Oct-26,PKG-1002-PL04-TH-N90-USD,FY26-Q4,14565.54\r
Oct-26,PKG-1002-PL04-TH-N90-USD,FY27-Q1,16406.79\r
Oct-26,PKG-1002-PL04-TH-N90-USD,FY27-Q2,19608.81\r
Oct-26,PKG-1002-PL04-TH-N90-USD,FY27-Q3,22664.2\r
Oct-26,PKG-1002-PL04-TH-N90-USD,FY27-Q4,13891.81\r
Oct-26,PKG-1002-GB03-TH-N90-USD,FY26-Q4,14294.33\r
Oct-26,PKG-1002-GB03-TH-N90-USD,FY27-Q1,15450.43\r
Oct-26,PKG-1002-GB03-TH-N90-USD,FY27-Q2,21766.47\r
Oct-26,PKG-1002-GB03-TH-N90-USD,FY27-Q3,22153.8\r
Oct-26,PKG-1002-GB03-TH-N90-USD,FY27-Q4,14136.19\r
Oct-26,PKG-1003-PL04-TH-N90-PLN,FY26-Q4,15889.66\r
Oct-26,PKG-1003-PL04-TH-N90-PLN,FY27-Q1,17306.56\r
Oct-26,PKG-1003-PL04-TH-N90-PLN,FY27-Q2,23555.67\r
Oct-26,PKG-1003-PL04-TH-N90-PLN,FY27-Q3,22623.88\r
Oct-26,PKG-1003-PL04-TH-N90-PLN,FY27-Q4,14862.78\r
Oct-26,PKG-1003-TR05-TH-N30-TRY,FY26-Q4,11998.63\r
Oct-26,PKG-1003-TR05-TH-N30-TRY,FY27-Q1,12838.64\r
Oct-26,PKG-1003-TR05-TH-N30-TRY,FY27-Q2,16279.44\r
Oct-26,PKG-1003-TR05-TH-N30-TRY,FY27-Q3,17349.84\r
Oct-26,PKG-1003-TR05-TH-N30-TRY,FY27-Q4,13487.87\r
Oct-26,PKG-1004-PL04-TH-N30-PLN,FY26-Q4,9733.07\r
Oct-26,PKG-1004-PL04-TH-N30-PLN,FY27-Q1,9668.46\r
Oct-26,PKG-1004-PL04-TH-N30-PLN,FY27-Q2,13586.01\r
Oct-26,PKG-1004-PL04-TH-N30-PLN,FY27-Q3,14339.81\r
Oct-26,PKG-1004-PL04-TH-N30-PLN,FY27-Q4,10162.78\r
Oct-26,PKG-1004-NL02-TH-N90-EUR,FY26-Q4,5486.77\r
Oct-26,PKG-1004-NL02-TH-N90-EUR,FY27-Q1,6714.53\r
Oct-26,PKG-1004-NL02-TH-N90-EUR,FY27-Q2,9458.42\r
Oct-26,PKG-1004-NL02-TH-N90-EUR,FY27-Q3,9931.09\r
Oct-26,PKG-1004-NL02-TH-N90-EUR,FY27-Q4,5640.57\r
Oct-26,PKG-1004-MX06-TH-N60-MXN,FY26-Q4,8021.42\r
Oct-26,PKG-1004-MX06-TH-N60-MXN,FY27-Q1,10484.01\r
Oct-26,PKG-1004-MX06-TH-N60-MXN,FY27-Q2,13566.64\r
Oct-26,PKG-1004-MX06-TH-N60-MXN,FY27-Q3,14501.38\r
Oct-26,PKG-1004-MX06-TH-N60-MXN,FY27-Q4,9352.41\r
Oct-26,PKG-1005-TR05-TH-N30-TRY,FY26-Q4,0.0\r
Oct-26,PKG-1005-TR05-TH-N30-TRY,FY27-Q1,0.0\r
Oct-26,PKG-1005-TR05-TH-N30-TRY,FY27-Q2,0.0\r
Oct-26,PKG-1005-TR05-TH-N30-TRY,FY27-Q3,0.0\r
Oct-26,PKG-1005-TR05-TH-N30-TRY,FY27-Q4,0.0\r
Oct-26,PKG-1005-PL04-TH-N90-PLN,FY26-Q4,0.0\r
Oct-26,PKG-1005-PL04-TH-N90-PLN,FY27-Q1,0.0\r
Oct-26,PKG-1005-PL04-TH-N90-PLN,FY27-Q2,0.0\r
Oct-26,PKG-1005-PL04-TH-N90-PLN,FY27-Q3,0.0\r
Oct-26,PKG-1005-PL04-TH-N90-PLN,FY27-Q4,0.0\r
Oct-26,PKG-1005-GB03-TH-N90-GBP,FY26-Q4,7064.56\r
Oct-26,PKG-1005-GB03-TH-N90-GBP,FY27-Q1,7718.58\r
Oct-26,PKG-1005-GB03-TH-N90-GBP,FY27-Q2,11249.57\r
Oct-26,PKG-1005-GB03-TH-N90-GBP,FY27-Q3,11898.11\r
Oct-26,PKG-1005-GB03-TH-N90-GBP,FY27-Q4,7458.21\r
Oct-26,PKG-1006-GB03-TH-N90-GBP,FY26-Q4,406.46\r
Oct-26,PKG-1006-GB03-TH-N90-GBP,FY27-Q1,474.97\r
Oct-26,PKG-1006-GB03-TH-N90-GBP,FY27-Q2,665.15\r
Oct-26,PKG-1006-GB03-TH-N90-GBP,FY27-Q3,633.81\r
Oct-26,PKG-1006-GB03-TH-N90-GBP,FY27-Q4,440.39\r
Oct-26,PKG-1006-DE01-TH-N90-EUR,FY26-Q4,504.52\r
Oct-26,PKG-1006-DE01-TH-N90-EUR,FY27-Q1,550.37\r
Oct-26,PKG-1006-DE01-TH-N90-EUR,FY27-Q2,651.74\r
Oct-26,PKG-1006-DE01-TH-N90-EUR,FY27-Q3,747.89\r
Oct-26,PKG-1006-DE01-TH-N90-EUR,FY27-Q4,498.64\r
Oct-26,PKG-1006-NL02-TH-N60-EUR,FY26-Q4,975.75\r
Oct-26,PKG-1006-NL02-TH-N60-EUR,FY27-Q1,1039.47\r
Oct-26,PKG-1006-NL02-TH-N60-EUR,FY27-Q2,1563.6\r
Oct-26,PKG-1006-NL02-TH-N60-EUR,FY27-Q3,1534.51\r
Oct-26,PKG-1006-NL02-TH-N60-EUR,FY27-Q4,956.81\r
Oct-26,PKG-1007-MX06-KG-N60-MXN,FY26-Q4,26049.3\r
Oct-26,PKG-1007-MX06-KG-N60-MXN,FY27-Q1,30401.8\r
Oct-26,PKG-1007-MX06-KG-N60-MXN,FY27-Q2,36299.17\r
Oct-26,PKG-1007-MX06-KG-N60-MXN,FY27-Q3,38378.14\r
Oct-26,PKG-1007-MX06-KG-N60-MXN,FY27-Q4,25699.68\r
Oct-26,PKG-1007-NL02-KG-N90-EUR,FY26-Q4,37201.04\r
Oct-26,PKG-1007-NL02-KG-N90-EUR,FY27-Q1,41972.22\r
Oct-26,PKG-1007-NL02-KG-N90-EUR,FY27-Q2,53697.5\r
Oct-26,PKG-1007-NL02-KG-N90-EUR,FY27-Q3,57944.79\r
Oct-26,PKG-1007-NL02-KG-N90-EUR,FY27-Q4,35976.39\r
Oct-26,PKG-1007-TR05-KG-N30-TRY,FY26-Q4,37041.5\r
Oct-26,PKG-1007-TR05-KG-N30-TRY,FY27-Q1,39446.93\r
Oct-26,PKG-1007-TR05-KG-N30-TRY,FY27-Q2,53716.52\r
Oct-26,PKG-1007-TR05-KG-N30-TRY,FY27-Q3,58115.24\r
Oct-26,PKG-1007-TR05-KG-N30-TRY,FY27-Q4,36928.57\r
Oct-26,PKG-1008-DE01-TH-N60-EUR,FY26-Q4,226.97\r
Oct-26,PKG-1008-DE01-TH-N60-EUR,FY27-Q1,242.86\r
Oct-26,PKG-1008-DE01-TH-N60-EUR,FY27-Q2,339.84\r
Oct-26,PKG-1008-DE01-TH-N60-EUR,FY27-Q3,330.46\r
Oct-26,PKG-1008-DE01-TH-N60-EUR,FY27-Q4,219.94\r
Oct-26,PKG-1008-TR05-TH-N90-TRY,FY26-Q4,0.0\r
Oct-26,PKG-1008-TR05-TH-N90-TRY,FY27-Q1,0.0\r
Oct-26,PKG-1008-TR05-TH-N90-TRY,FY27-Q2,0.0\r
Oct-26,PKG-1008-TR05-TH-N90-TRY,FY27-Q3,0.0\r
Oct-26,PKG-1008-TR05-TH-N90-TRY,FY27-Q4,0.0\r
Oct-26,PKG-1009-NL02-TH-N30-EUR,FY26-Q4,0.0\r
Oct-26,PKG-1009-NL02-TH-N30-EUR,FY27-Q1,0.0\r
Oct-26,PKG-1009-NL02-TH-N30-EUR,FY27-Q2,0.0\r
Oct-26,PKG-1009-NL02-TH-N30-EUR,FY27-Q3,0.0\r
Oct-26,PKG-1009-NL02-TH-N30-EUR,FY27-Q4,0.0\r
Oct-26,PKG-1009-DE01-TH-N90-EUR,FY26-Q4,4024.89\r
Oct-26,PKG-1009-DE01-TH-N90-EUR,FY27-Q1,5213.38\r
Oct-26,PKG-1009-DE01-TH-N90-EUR,FY27-Q2,5790.37\r
Oct-26,PKG-1009-DE01-TH-N90-EUR,FY27-Q3,6764.79\r
Oct-26,PKG-1009-DE01-TH-N90-EUR,FY27-Q4,4421.31\r
Oct-26,PKG-1009-PL04-TH-N30-PLN,FY26-Q4,6394.73\r
Oct-26,PKG-1009-PL04-TH-N30-PLN,FY27-Q1,7124.56\r
Oct-26,PKG-1009-PL04-TH-N30-PLN,FY27-Q2,8712.11\r
Oct-26,PKG-1009-PL04-TH-N30-PLN,FY27-Q3,9363.9\r
Oct-26,PKG-1009-PL04-TH-N30-PLN,FY27-Q4,6537.7\r
Oct-26,PKG-1009-TR05-TH-N90-TRY,FY26-Q4,7562.43\r
Oct-26,PKG-1009-TR05-TH-N90-TRY,FY27-Q1,8820.34\r
Oct-26,PKG-1009-TR05-TH-N90-TRY,FY27-Q2,11636.09\r
Oct-26,PKG-1009-TR05-TH-N90-TRY,FY27-Q3,13906.66\r
Oct-26,PKG-1009-TR05-TH-N90-TRY,FY27-Q4,8809.85\r
Oct-26,PKG-1010-PL04-EA-N30-PLN,FY26-Q4,28220.65\r
Oct-26,PKG-1010-PL04-EA-N30-PLN,FY27-Q1,29886.91\r
Oct-26,PKG-1010-PL04-EA-N30-PLN,FY27-Q2,38742.53\r
Oct-26,PKG-1010-PL04-EA-N30-PLN,FY27-Q3,46093.47\r
Oct-26,PKG-1010-PL04-EA-N30-PLN,FY27-Q4,28686.15\r
Oct-26,PKG-1010-GB03-EA-N30-GBP,FY26-Q4,25546.16\r
Oct-26,PKG-1010-GB03-EA-N30-GBP,FY27-Q1,25506.95\r
Oct-26,PKG-1010-GB03-EA-N30-GBP,FY27-Q2,32325.54\r
Oct-26,PKG-1010-GB03-EA-N30-GBP,FY27-Q3,40357.68\r
Oct-26,PKG-1010-GB03-EA-N30-GBP,FY27-Q4,25374.68\r
Oct-26,PKG-1010-MX06-EA-N60-MXN,FY26-Q4,10742.08\r
Oct-26,PKG-1010-MX06-EA-N60-MXN,FY27-Q1,12373.76\r
Oct-26,PKG-1010-MX06-EA-N60-MXN,FY27-Q2,18148.23\r
Oct-26,PKG-1010-MX06-EA-N60-MXN,FY27-Q3,21048.41\r
Oct-26,PKG-1010-MX06-EA-N60-MXN,FY27-Q4,13233.54\r
Oct-26,ING-2001-TR05-KG-N90-TRY,FY26-Q4,1437195.94\r
Oct-26,ING-2001-TR05-KG-N90-TRY,FY27-Q1,1556637.33\r
Oct-26,ING-2001-TR05-KG-N90-TRY,FY27-Q2,1840624.85\r
Oct-26,ING-2001-TR05-KG-N90-TRY,FY27-Q3,2326948.23\r
Oct-26,ING-2001-TR05-KG-N90-TRY,FY27-Q4,1457319.91\r
Oct-26,ING-2001-NL02-KG-N60-EUR,FY26-Q4,527920.81\r
Oct-26,ING-2001-NL02-KG-N60-EUR,FY27-Q1,604791.06\r
Oct-26,ING-2001-NL02-KG-N60-EUR,FY27-Q2,826237.22\r
Oct-26,ING-2001-NL02-KG-N60-EUR,FY27-Q3,868042.91\r
Oct-26,ING-2001-NL02-KG-N60-EUR,FY27-Q4,584326.1\r
Oct-26,ING-2001-NL02-KG-N90-EUR,FY26-Q4,663625.4\r
Oct-26,ING-2001-NL02-KG-N90-EUR,FY27-Q1,730443.91\r
Oct-26,ING-2001-NL02-KG-N90-EUR,FY27-Q2,966976.19\r
Oct-26,ING-2001-NL02-KG-N90-EUR,FY27-Q3,1050361.16\r
Oct-26,ING-2001-NL02-KG-N90-EUR,FY27-Q4,649837.58\r
Oct-26,ING-2001-DE01-KG-N60-EUR,FY26-Q4,745843.38\r
Oct-26,ING-2001-DE01-KG-N60-EUR,FY27-Q1,908889.7\r
Oct-26,ING-2001-DE01-KG-N60-EUR,FY27-Q2,1200917.55\r
Oct-26,ING-2001-DE01-KG-N60-EUR,FY27-Q3,1319738.21\r
Oct-26,ING-2001-DE01-KG-N60-EUR,FY27-Q4,872755.52\r
Oct-26,ING-2001-DE01-KG-N90-EUR,FY26-Q4,324687.29\r
Oct-26,ING-2001-DE01-KG-N90-EUR,FY27-Q1,371095.1\r
Oct-26,ING-2001-DE01-KG-N90-EUR,FY27-Q2,467172.04\r
Oct-26,ING-2001-DE01-KG-N90-EUR,FY27-Q3,528219.82\r
Oct-26,ING-2001-DE01-KG-N90-EUR,FY27-Q4,339168.42\r
Oct-26,ING-2001-GB03-KG-N90-GBP,FY26-Q4,1380473.65\r
Oct-26,ING-2001-GB03-KG-N90-GBP,FY27-Q1,1593271.55\r
Oct-26,ING-2001-GB03-KG-N90-GBP,FY27-Q2,2019728.74\r
Oct-26,ING-2001-GB03-KG-N90-GBP,FY27-Q3,2130883.47\r
Oct-26,ING-2001-GB03-KG-N90-GBP,FY27-Q4,1475744.27\r
Oct-26,ING-2002-GB03-KG-N90-GBP,FY26-Q4,725412.09\r
Oct-26,ING-2002-GB03-KG-N90-GBP,FY27-Q1,750957.17\r
Oct-26,ING-2002-GB03-KG-N90-GBP,FY27-Q2,1073516.33\r
Oct-26,ING-2002-GB03-KG-N90-GBP,FY27-Q3,1105516.09\r
Oct-26,ING-2002-GB03-KG-N90-GBP,FY27-Q4,745978.09\r
Oct-26,ING-2002-TR05-KG-N60-TRY,FY26-Q4,339180.08\r
Oct-26,ING-2002-TR05-KG-N60-TRY,FY27-Q1,350868.73\r
Oct-26,ING-2002-TR05-KG-N60-TRY,FY27-Q2,481409.07\r
Oct-26,ING-2002-TR05-KG-N60-TRY,FY27-Q3,480189.9\r
Oct-26,ING-2002-TR05-KG-N60-TRY,FY27-Q4,334032.02\r
Oct-26,ING-2002-TR05-KG-N90-TRY,FY26-Q4,178911.85\r
Oct-26,ING-2002-TR05-KG-N90-TRY,FY27-Q1,206668.93\r
Oct-26,ING-2002-TR05-KG-N90-TRY,FY27-Q2,256430.95\r
Oct-26,ING-2002-TR05-KG-N90-TRY,FY27-Q3,288813.88\r
Oct-26,ING-2002-TR05-KG-N90-TRY,FY27-Q4,191765.8\r
Oct-26,ING-2002-NL02-KG-N90-EUR,FY26-Q4,275466.28\r
Oct-26,ING-2002-NL02-KG-N90-EUR,FY27-Q1,315926.63\r
Oct-26,ING-2002-NL02-KG-N90-EUR,FY27-Q2,375359.62\r
Oct-26,ING-2002-NL02-KG-N90-EUR,FY27-Q3,412542.85\r
Oct-26,ING-2002-NL02-KG-N90-EUR,FY27-Q4,293801.58\r
Oct-26,ING-2003-NL02-KG-N60-EUR,FY26-Q4,53926.59\r
Oct-26,ING-2003-NL02-KG-N60-EUR,FY27-Q1,65815.41\r
Oct-26,ING-2003-NL02-KG-N60-EUR,FY27-Q2,88451.11\r
Oct-26,ING-2003-NL02-KG-N60-EUR,FY27-Q3,96029.38\r
Oct-26,ING-2003-NL02-KG-N60-EUR,FY27-Q4,59769.26\r
Oct-26,ING-2003-TR05-KG-N60-USD,FY26-Q4,92910.16\r
Oct-26,ING-2003-TR05-KG-N60-USD,FY27-Q1,114462.62\r
Oct-26,ING-2003-TR05-KG-N60-USD,FY27-Q2,146033.09\r
Oct-26,ING-2003-TR05-KG-N60-USD,FY27-Q3,158574.2\r
Oct-26,ING-2003-TR05-KG-N60-USD,FY27-Q4,109001.08\r
Oct-26,ING-2004-PL04-KG-N30-PLN,FY26-Q4,39702.37\r
Oct-26,ING-2004-PL04-KG-N30-PLN,FY27-Q1,46347.34\r
Oct-26,ING-2004-PL04-KG-N30-PLN,FY27-Q2,59542.14\r
Oct-26,ING-2004-PL04-KG-N30-PLN,FY27-Q3,63530.11\r
Oct-26,ING-2004-PL04-KG-N30-PLN,FY27-Q4,44376.2\r
Oct-26,ING-2004-GB03-KG-N90-GBP,FY26-Q4,90316.62\r
Oct-26,ING-2004-GB03-KG-N90-GBP,FY27-Q1,94512.6\r
Oct-26,ING-2004-GB03-KG-N90-GBP,FY27-Q2,116697.05\r
Oct-26,ING-2004-GB03-KG-N90-GBP,FY27-Q3,148936.7\r
Oct-26,ING-2004-GB03-KG-N90-GBP,FY27-Q4,93727.88\r
Oct-26,ING-2004-NL02-KG-N60-EUR,FY26-Q4,26915.48\r
Oct-26,ING-2004-NL02-KG-N60-EUR,FY27-Q1,27734.3\r
Oct-26,ING-2004-NL02-KG-N60-EUR,FY27-Q2,33753.37\r
Oct-26,ING-2004-NL02-KG-N60-EUR,FY27-Q3,34938.11\r
Oct-26,ING-2004-NL02-KG-N60-EUR,FY27-Q4,22476.68\r
Oct-26,ING-2004-DE01-KG-N60-EUR,FY26-Q4,36116.04\r
Oct-26,ING-2004-DE01-KG-N60-EUR,FY27-Q1,34616.82\r
Oct-26,ING-2004-DE01-KG-N60-EUR,FY27-Q2,49514.5\r
Oct-26,ING-2004-DE01-KG-N60-EUR,FY27-Q3,58618.38\r
Oct-26,ING-2004-DE01-KG-N60-EUR,FY27-Q4,34709.98\r
Oct-26,ING-2005-MX06-KG-N90-MXN,FY26-Q4,38755.48\r
Oct-26,ING-2005-MX06-KG-N90-MXN,FY27-Q1,46170.18\r
Oct-26,ING-2005-MX06-KG-N90-MXN,FY27-Q2,51877.34\r
Oct-26,ING-2005-MX06-KG-N90-MXN,FY27-Q3,63769.97\r
Oct-26,ING-2005-MX06-KG-N90-MXN,FY27-Q4,36571.56\r
Oct-26,ING-2005-GB03-KG-N60-GBP,FY26-Q4,25247.17\r
Oct-26,ING-2005-GB03-KG-N60-GBP,FY27-Q1,27326.84\r
Oct-26,ING-2005-GB03-KG-N60-GBP,FY27-Q2,34487.37\r
Oct-26,ING-2005-GB03-KG-N60-GBP,FY27-Q3,37919.92\r
Oct-26,ING-2005-GB03-KG-N60-GBP,FY27-Q4,23631.12\r
Oct-26,ING-2005-NL02-KG-N60-EUR,FY26-Q4,19473.19\r
Oct-26,ING-2005-NL02-KG-N60-EUR,FY27-Q1,21448.01\r
Oct-26,ING-2005-NL02-KG-N60-EUR,FY27-Q2,29447.73\r
Oct-26,ING-2005-NL02-KG-N60-EUR,FY27-Q3,34123.28\r
Oct-26,ING-2005-NL02-KG-N60-EUR,FY27-Q4,21974.37\r
Oct-26,ING-2006-GB03-KG-N90-GBP,FY26-Q4,496907.27\r
Oct-26,ING-2006-GB03-KG-N90-GBP,FY27-Q1,509503.8\r
Oct-26,ING-2006-GB03-KG-N90-GBP,FY27-Q2,624883.38\r
Oct-26,ING-2006-GB03-KG-N90-GBP,FY27-Q3,729357.77\r
Oct-26,ING-2006-GB03-KG-N90-GBP,FY27-Q4,471314.66\r
Oct-26,ING-2006-NL02-KG-N90-EUR,FY26-Q4,411974.61\r
Oct-26,ING-2006-NL02-KG-N90-EUR,FY27-Q1,500867.32\r
Oct-26,ING-2006-NL02-KG-N90-EUR,FY27-Q2,679357.98\r
Oct-26,ING-2006-NL02-KG-N90-EUR,FY27-Q3,724220.33\r
Oct-26,ING-2006-NL02-KG-N90-EUR,FY27-Q4,421850.86\r
Oct-26,ING-2006-DE01-KG-N60-EUR,FY26-Q4,332346.24\r
Oct-26,ING-2006-DE01-KG-N60-EUR,FY27-Q1,413739.81\r
Oct-26,ING-2006-DE01-KG-N60-EUR,FY27-Q2,478572.76\r
Oct-26,ING-2006-DE01-KG-N60-EUR,FY27-Q3,577523.62\r
Oct-26,ING-2006-DE01-KG-N60-EUR,FY27-Q4,347849.76\r
Oct-26,ING-2006-PL04-KG-N30-PLN,FY26-Q4,649988.14\r
Oct-26,ING-2006-PL04-KG-N30-PLN,FY27-Q1,706128.24\r
Oct-26,ING-2006-PL04-KG-N30-PLN,FY27-Q2,972430.18\r
Oct-26,ING-2006-PL04-KG-N30-PLN,FY27-Q3,1023525.85\r
Oct-26,ING-2006-PL04-KG-N30-PLN,FY27-Q4,601578.2\r
Oct-26,ING-2007-GB03-KG-N90-GBP,FY26-Q4,1074.08\r
Oct-26,ING-2007-GB03-KG-N90-GBP,FY27-Q1,1098.54\r
Oct-26,ING-2007-GB03-KG-N90-GBP,FY27-Q2,1429.52\r
Oct-26,ING-2007-GB03-KG-N90-GBP,FY27-Q3,1768.58\r
Oct-26,ING-2007-GB03-KG-N90-GBP,FY27-Q4,1026.34\r
Oct-26,ING-2007-TR05-KG-N30-TRY,FY26-Q4,1352.27\r
Oct-26,ING-2007-TR05-KG-N30-TRY,FY27-Q1,1560.2\r
Oct-26,ING-2007-TR05-KG-N30-TRY,FY27-Q2,2039.94\r
Oct-26,ING-2007-TR05-KG-N30-TRY,FY27-Q3,2157.8\r
Oct-26,ING-2007-TR05-KG-N30-TRY,FY27-Q4,1463.55\r
Oct-26,ING-2007-NL02-KG-N90-EUR,FY26-Q4,1508.91\r
Oct-26,ING-2007-NL02-KG-N90-EUR,FY27-Q1,1633.56\r
Oct-26,ING-2007-NL02-KG-N90-EUR,FY27-Q2,2181.2\r
Oct-26,ING-2007-NL02-KG-N90-EUR,FY27-Q3,2402.93\r
Oct-26,ING-2007-NL02-KG-N90-EUR,FY27-Q4,1379.53\r
Oct-26,FF-3001-DE01-L-N60-EUR,FY26-Q4,8125.31\r
Oct-26,FF-3001-DE01-L-N60-EUR,FY27-Q1,9463.54\r
Oct-26,FF-3001-DE01-L-N60-EUR,FY27-Q2,13134.99\r
Oct-26,FF-3001-DE01-L-N60-EUR,FY27-Q3,14349.46\r
Oct-26,FF-3001-DE01-L-N60-EUR,FY27-Q4,8491.17\r
Oct-26,FF-3001-PL04-L-N90-PLN,FY26-Q4,3802.02\r
Oct-26,FF-3001-PL04-L-N90-PLN,FY27-Q1,4154.27\r
Oct-26,FF-3001-PL04-L-N90-PLN,FY27-Q2,5943.46\r
Oct-26,FF-3001-PL04-L-N90-PLN,FY27-Q3,6181.87\r
Oct-26,FF-3001-PL04-L-N90-PLN,FY27-Q4,4053.3\r
Oct-26,FF-3001-GB03-L-N60-GBP,FY26-Q4,9001.54\r
Oct-26,FF-3001-GB03-L-N60-GBP,FY27-Q1,8231.75\r
Oct-26,FF-3001-GB03-L-N60-GBP,FY27-Q2,11720.28\r
Oct-26,FF-3001-GB03-L-N60-GBP,FY27-Q3,12385.09\r
Oct-26,FF-3001-GB03-L-N60-GBP,FY27-Q4,7966.26\r
Oct-26,FF-3001-TR05-L-N90-TRY,FY26-Q4,10802.49\r
Oct-26,FF-3001-TR05-L-N90-TRY,FY27-Q1,12052.64\r
Oct-26,FF-3001-TR05-L-N90-TRY,FY27-Q2,14840.89\r
Oct-26,FF-3001-TR05-L-N90-TRY,FY27-Q3,17308.12\r
Oct-26,FF-3001-TR05-L-N90-TRY,FY27-Q4,10793.87\r
Oct-26,FF-3002-GB03-L-N60-GBP,FY26-Q4,5134.54\r
Oct-26,FF-3002-GB03-L-N60-GBP,FY27-Q1,6199.51\r
Oct-26,FF-3002-GB03-L-N60-GBP,FY27-Q2,7897.29\r
Oct-26,FF-3002-GB03-L-N60-GBP,FY27-Q3,9199.26\r
Oct-26,FF-3002-GB03-L-N60-GBP,FY27-Q4,5857.09\r
Oct-26,FF-3002-MX06-L-N60-MXN,FY26-Q4,2598.23\r
Oct-26,FF-3002-MX06-L-N60-MXN,FY27-Q1,2555.79\r
Oct-26,FF-3002-MX06-L-N60-MXN,FY27-Q2,3720.61\r
Oct-26,FF-3002-MX06-L-N60-MXN,FY27-Q3,3596.94\r
Oct-26,FF-3002-MX06-L-N60-MXN,FY27-Q4,2546.04\r
Oct-26,FF-3002-PL04-L-N60-PLN,FY26-Q4,5881.6\r
Oct-26,FF-3002-PL04-L-N60-PLN,FY27-Q1,5967.05\r
Oct-26,FF-3002-PL04-L-N60-PLN,FY27-Q2,8003.72\r
Oct-26,FF-3002-PL04-L-N60-PLN,FY27-Q3,8357.16\r
Oct-26,FF-3002-PL04-L-N60-PLN,FY27-Q4,5512.95\r
Oct-26,FF-3002-TR05-L-N60-TRY,FY26-Q4,1672.64\r
Oct-26,FF-3002-TR05-L-N60-TRY,FY27-Q1,2055.77\r
Oct-26,FF-3002-TR05-L-N60-TRY,FY27-Q2,2413.55\r
Oct-26,FF-3002-TR05-L-N60-TRY,FY27-Q3,2833.88\r
Oct-26,FF-3002-TR05-L-N60-TRY,FY27-Q4,1651.17\r
Oct-26,FF-3002-TR05-L-N90-TRY,FY26-Q4,2431.96\r
Oct-26,FF-3002-TR05-L-N90-TRY,FY27-Q1,2791.01\r
Oct-26,FF-3002-TR05-L-N90-TRY,FY27-Q2,3591.13\r
Oct-26,FF-3002-TR05-L-N90-TRY,FY27-Q3,4343.3\r
Oct-26,FF-3002-TR05-L-N90-TRY,FY27-Q4,2435.02\r
Oct-26,FF-3003-MX06-KG-N60-MXN,FY26-Q4,0.0\r
Oct-26,FF-3003-MX06-KG-N60-MXN,FY27-Q1,0.0\r
Oct-26,FF-3003-MX06-KG-N60-MXN,FY27-Q2,0.0\r
Oct-26,FF-3003-MX06-KG-N60-MXN,FY27-Q3,0.0\r
Oct-26,FF-3003-MX06-KG-N60-MXN,FY27-Q4,0.0\r
Oct-26,FF-3003-TR05-KG-N60-TRY,FY26-Q4,17061.2\r
Oct-26,FF-3003-TR05-KG-N60-TRY,FY27-Q1,18856.5\r
Oct-26,FF-3003-TR05-KG-N60-TRY,FY27-Q2,22545.71\r
Oct-26,FF-3003-TR05-KG-N60-TRY,FY27-Q3,23377.6\r
Oct-26,FF-3003-TR05-KG-N60-TRY,FY27-Q4,17475.57\r
Oct-26,FF-3003-PL04-KG-N60-PLN,FY26-Q4,25075.97\r
Oct-26,FF-3003-PL04-KG-N60-PLN,FY27-Q1,28620.95\r
Oct-26,FF-3003-PL04-KG-N60-PLN,FY27-Q2,38002.61\r
Oct-26,FF-3003-PL04-KG-N60-PLN,FY27-Q3,42247.67\r
Oct-26,FF-3003-PL04-KG-N60-PLN,FY27-Q4,27271.31\r
Oct-26,FF-3003-NL02-KG-N30-EUR,FY26-Q4,20895.11\r
Oct-26,FF-3003-NL02-KG-N30-EUR,FY27-Q1,24495.36\r
Oct-26,FF-3003-NL02-KG-N30-EUR,FY27-Q2,28684.21\r
Oct-26,FF-3003-NL02-KG-N30-EUR,FY27-Q3,34184.64\r
Oct-26,FF-3003-NL02-KG-N30-EUR,FY27-Q4,19863.66\r
Oct-26,FP-4001-MX06-TH-N60-USD,FY26-Q4,784.31\r
Oct-26,FP-4001-MX06-TH-N60-USD,FY27-Q1,822.1\r
Oct-26,FP-4001-MX06-TH-N60-USD,FY27-Q2,1117.26\r
Oct-26,FP-4001-MX06-TH-N60-USD,FY27-Q3,1306.17\r
Oct-26,FP-4001-MX06-TH-N60-USD,FY27-Q4,751.9\r
Oct-26,FP-4001-TR05-TH-N60-TRY,FY26-Q4,411.04\r
Oct-26,FP-4001-TR05-TH-N60-TRY,FY27-Q1,482.85\r
Oct-26,FP-4001-TR05-TH-N60-TRY,FY27-Q2,646.59\r
Oct-26,FP-4001-TR05-TH-N60-TRY,FY27-Q3,691.87\r
Oct-26,FP-4001-TR05-TH-N60-TRY,FY27-Q4,437.18\r
Oct-26,FP-4001-NL02-TH-N60-EUR,FY26-Q4,1266.37\r
Oct-26,FP-4001-NL02-TH-N60-EUR,FY27-Q1,1325.18\r
Oct-26,FP-4001-NL02-TH-N60-EUR,FY27-Q2,1771.93\r
Oct-26,FP-4001-NL02-TH-N60-EUR,FY27-Q3,2012.75\r
Oct-26,FP-4001-NL02-TH-N60-EUR,FY27-Q4,1339.59\r
Oct-26,FP-4002-DE01-TH-N90-EUR,FY26-Q4,877.77\r
Oct-26,FP-4002-DE01-TH-N90-EUR,FY27-Q1,968.76\r
Oct-26,FP-4002-DE01-TH-N90-EUR,FY27-Q2,1310.32\r
Oct-26,FP-4002-DE01-TH-N90-EUR,FY27-Q3,1300.08\r
Oct-26,FP-4002-DE01-TH-N90-EUR,FY27-Q4,954.53\r
Oct-26,FP-4002-PL04-TH-N60-PLN,FY26-Q4,930.31\r
Oct-26,FP-4002-PL04-TH-N60-PLN,FY27-Q1,1073.69\r
Oct-26,FP-4002-PL04-TH-N60-PLN,FY27-Q2,1368.45\r
Oct-26,FP-4002-PL04-TH-N60-PLN,FY27-Q3,1677.32\r
Oct-26,FP-4002-PL04-TH-N60-PLN,FY27-Q4,1113.3\r
Oct-26,FP-4002-MX06-TH-N60-MXN,FY26-Q4,354.01\r
Oct-26,FP-4002-MX06-TH-N60-MXN,FY27-Q1,362.55\r
Oct-26,FP-4002-MX06-TH-N60-MXN,FY27-Q2,485.07\r
Oct-26,FP-4002-MX06-TH-N60-MXN,FY27-Q3,550.28\r
Oct-26,FP-4002-MX06-TH-N60-MXN,FY27-Q4,330.0\r
Oct-26,FP-4002-GB03-TH-N60-GBP,FY26-Q4,0.0\r
Oct-26,FP-4002-GB03-TH-N60-GBP,FY27-Q1,0.0\r
Oct-26,FP-4002-GB03-TH-N60-GBP,FY27-Q2,0.0\r
Oct-26,FP-4002-GB03-TH-N60-GBP,FY27-Q3,0.0\r
Oct-26,FP-4002-GB03-TH-N60-GBP,FY27-Q4,0.0\r
Oct-26,PKG-5009-NL02-TH-N30-EUR,FY26-Q4,12382.47\r
Oct-26,PKG-5009-NL02-TH-N30-EUR,FY27-Q1,13464.28\r
Oct-26,PKG-5009-NL02-TH-N30-EUR,FY27-Q2,18756.47\r
Oct-26,PKG-5009-NL02-TH-N30-EUR,FY27-Q3,20118.7\r
Oct-26,PKG-5009-NL02-TH-N30-EUR,FY27-Q4,12251.6\r
Oct-26,PKG-5005-TR05-TH-N30-TRY,FY26-Q4,13438.68\r
Oct-26,PKG-5005-TR05-TH-N30-TRY,FY27-Q1,15975.57\r
Oct-26,PKG-5005-TR05-TH-N30-TRY,FY27-Q2,19201.09\r
Oct-26,PKG-5005-TR05-TH-N30-TRY,FY27-Q3,20093.9\r
Oct-26,PKG-5005-TR05-TH-N30-TRY,FY27-Q4,15102.11\r
Oct-26,PKG-5005-PL04-TH-N90-PLN,FY26-Q4,7090.96\r
Oct-26,PKG-5005-PL04-TH-N90-PLN,FY27-Q1,8286.66\r
Oct-26,PKG-5005-PL04-TH-N90-PLN,FY27-Q2,10693.77\r
Oct-26,PKG-5005-PL04-TH-N90-PLN,FY27-Q3,11583.0\r
Oct-26,PKG-5005-PL04-TH-N90-PLN,FY27-Q4,7564.84\r
Oct-26,PKG-5008-TR05-TH-N90-TRY,FY26-Q4,316.14\r
Oct-26,PKG-5008-TR05-TH-N90-TRY,FY27-Q1,380.95\r
Oct-26,PKG-5008-TR05-TH-N90-TRY,FY27-Q2,464.52\r
Oct-26,PKG-5008-TR05-TH-N90-TRY,FY27-Q3,517.47\r
Oct-26,PKG-5008-TR05-TH-N90-TRY,FY27-Q4,365.56\r
`,D=`cycle,currency,quarter,avg_eur,end_eur,avg_usd,end_usd\r
Nov-25,EUR,FY25-Q1,1.0,1.0,0.93,0.93\r
Nov-25,EUR,FY25-Q2,1.0,1.0,0.91,0.89\r
Nov-25,EUR,FY25-Q3,1.0,1.0,0.875,0.86\r
Nov-25,EUR,FY25-Q4,1.0,1.0,0.863353,0.866707\r
Nov-25,EUR,FY26-Q1,1.0,1.0,0.858463,0.850221\r
Nov-25,EUR,FY26-Q2,1.0,1.0,0.85564,0.861059\r
Nov-25,EUR,FY26-Q3,1.0,1.0,0.862138,0.863217\r
Nov-25,EUR,FY26-Q4,1.0,1.0,0.868098,0.872978\r
Nov-25,EUR,FY27-Q1,1.0,1.0,0.875077,0.877176\r
Nov-25,EUR,FY27-Q2,1.0,1.0,0.876889,0.876602\r
Nov-25,EUR,FY27-Q3,1.0,1.0,0.87442,0.872239\r
Nov-25,EUR,FY27-Q4,1.0,1.0,0.871282,0.870325\r
Nov-25,USD,FY25-Q1,1.075269,1.075269,1.0,1.0\r
Nov-25,USD,FY25-Q2,1.098901,1.123596,1.0,1.0\r
Nov-25,USD,FY25-Q3,1.142857,1.162791,1.0,1.0\r
Nov-25,USD,FY25-Q4,1.158275,1.153793,1.0,1.0\r
Nov-25,USD,FY26-Q1,1.164872,1.176165,1.0,1.0\r
Nov-25,USD,FY26-Q2,1.168716,1.161361,1.0,1.0\r
Nov-25,USD,FY26-Q3,1.159907,1.158457,1.0,1.0\r
Nov-25,USD,FY26-Q4,1.151944,1.145504,1.0,1.0\r
Nov-25,USD,FY27-Q1,1.142756,1.140022,1.0,1.0\r
Nov-25,USD,FY27-Q2,1.140395,1.140768,1.0,1.0\r
Nov-25,USD,FY27-Q3,1.143615,1.146475,1.0,1.0\r
Nov-25,USD,FY27-Q4,1.147734,1.148996,1.0,1.0\r
Nov-25,GBP,FY25-Q1,0.840336,0.840336,0.781512,0.781512\r
Nov-25,GBP,FY25-Q2,0.843882,0.847458,0.767933,0.754237\r
Nov-25,GBP,FY25-Q3,0.854701,0.862069,0.747863,0.741379\r
Nov-25,GBP,FY25-Q4,0.854772,0.847598,0.73797,0.734619\r
Nov-25,GBP,FY26-Q1,0.85501,0.862554,0.733995,0.733361\r
Nov-25,GBP,FY26-Q2,0.86508,0.867622,0.740197,0.747073\r
Nov-25,GBP,FY26-Q3,0.87482,0.882139,0.754216,0.761478\r
Nov-25,GBP,FY26-Q4,0.87791,0.873722,0.762112,0.76274\r
Nov-25,GBP,FY27-Q1,0.8774,0.881109,0.767793,0.772888\r
Nov-25,GBP,FY27-Q2,0.87223,0.863529,0.764849,0.756972\r
Nov-25,GBP,FY27-Q3,0.866604,0.869701,0.757776,0.758587\r
Nov-25,GBP,FY27-Q4,0.872024,0.874359,0.759779,0.760977\r
Nov-25,PLN,FY25-Q1,4.310345,4.310345,4.00862,4.00862\r
Nov-25,PLN,FY25-Q2,4.282655,4.255319,3.897216,3.787232\r
Nov-25,PLN,FY25-Q3,4.264392,4.273504,3.731343,3.675212\r
Nov-25,PLN,FY25-Q4,4.269874,4.26625,3.686408,3.697587\r
Nov-25,PLN,FY26-Q1,4.244325,4.222623,3.643598,3.590162\r
Nov-25,PLN,FY26-Q2,4.256339,4.290597,3.641893,3.694456\r
Nov-25,PLN,FY26-Q3,4.28836,4.286126,3.697158,3.699858\r
Nov-25,PLN,FY26-Q4,4.237346,4.189664,3.678431,3.657485\r
Nov-25,PLN,FY27-Q1,4.203736,4.217903,3.678595,3.699844\r
Nov-25,PLN,FY27-Q2,4.20922,4.200573,3.691019,3.682232\r
Nov-25,PLN,FY27-Q3,4.189604,4.178692,3.663474,3.644817\r
Nov-25,PLN,FY27-Q4,4.156504,4.13455,3.621487,3.598402\r
Nov-25,TRY,FY25-Q1,37.037037,37.037037,34.444439,34.444439\r
Nov-25,TRY,FY25-Q2,39.840637,43.103448,36.254983,38.362052\r
Nov-25,TRY,FY25-Q3,44.94382,46.948357,39.325847,40.375577\r
Nov-25,TRY,FY25-Q4,47.815066,48.714377,41.281273,42.221072\r
Nov-25,TRY,FY26-Q1,50.171158,51.717753,43.070104,43.971512\r
Nov-25,TRY,FY26-Q2,52.38433,53.068315,44.822121,45.694935\r
Nov-25,TRY,FY26-Q3,54.397986,55.796002,46.898575,48.164068\r
Nov-25,TRY,FY26-Q4,57.050771,58.363273,49.525646,50.949864\r
Nov-25,TRY,FY27-Q1,59.029202,59.710502,51.655123,52.376623\r
Nov-25,TRY,FY27-Q2,61.169619,62.701832,53.638975,54.964578\r
Nov-25,TRY,FY27-Q3,63.526483,64.373114,55.548837,56.148729\r
Nov-25,TRY,FY27-Q4,65.820444,67.334352,57.34817,58.602773\r
Nov-25,MXN,FY25-Q1,21.73913,21.73913,20.217387,20.217387\r
Nov-25,MXN,FY25-Q2,21.691974,21.645022,19.739698,19.264061\r
Nov-25,MXN,FY25-Q3,21.73913,21.834061,19.021741,18.777288\r
Nov-25,MXN,FY25-Q4,21.615128,21.400541,18.661482,18.54799\r
Nov-25,MXN,FY26-Q1,21.477752,21.555521,18.437864,18.326953\r
Nov-25,MXN,FY26-Q2,21.965018,22.390375,18.794145,19.279427\r
Nov-25,MXN,FY26-Q3,22.215951,22.044223,19.153217,19.028952\r
Nov-25,MXN,FY26-Q4,21.963384,21.883137,19.066364,19.103501\r
Nov-25,MXN,FY27-Q1,21.809817,21.736986,19.085279,19.067164\r
Nov-25,MXN,FY27-Q2,21.767814,21.79873,19.08796,19.10882\r
Nov-25,MXN,FY27-Q3,21.977747,22.159729,19.217785,19.328576\r
Nov-25,MXN,FY27-Q4,22.291075,22.423986,19.421813,19.516157\r
Feb-26,EUR,FY25-Q1,1.0,1.0,0.93,0.93\r
Feb-26,EUR,FY25-Q2,1.0,1.0,0.91,0.89\r
Feb-26,EUR,FY25-Q3,1.0,1.0,0.875,0.86\r
Feb-26,EUR,FY25-Q4,1.0,1.0,0.861,0.862\r
Feb-26,EUR,FY26-Q1,1.0,1.0,0.858301,0.854602\r
Feb-26,EUR,FY26-Q2,1.0,1.0,0.851508,0.848415\r
Feb-26,EUR,FY26-Q3,1.0,1.0,0.853822,0.85923\r
Feb-26,EUR,FY26-Q4,1.0,1.0,0.862475,0.86572\r
Feb-26,EUR,FY27-Q1,1.0,1.0,0.86287,0.86002\r
Feb-26,EUR,FY27-Q2,1.0,1.0,0.860871,0.861722\r
Feb-26,EUR,FY27-Q3,1.0,1.0,0.865723,0.869724\r
Feb-26,EUR,FY27-Q4,1.0,1.0,0.870331,0.870938\r
Feb-26,USD,FY25-Q1,1.075269,1.075269,1.0,1.0\r
Feb-26,USD,FY25-Q2,1.098901,1.123596,1.0,1.0\r
Feb-26,USD,FY25-Q3,1.142857,1.162791,1.0,1.0\r
Feb-26,USD,FY25-Q4,1.16144,1.160093,1.0,1.0\r
Feb-26,USD,FY26-Q1,1.165093,1.170136,1.0,1.0\r
Feb-26,USD,FY26-Q2,1.174387,1.178669,1.0,1.0\r
Feb-26,USD,FY26-Q3,1.171204,1.163833,1.0,1.0\r
Feb-26,USD,FY26-Q4,1.159454,1.155108,1.0,1.0\r
Feb-26,USD,FY27-Q1,1.158923,1.162763,1.0,1.0\r
Feb-26,USD,FY27-Q2,1.161614,1.160467,1.0,1.0\r
Feb-26,USD,FY27-Q3,1.155104,1.14979,1.0,1.0\r
Feb-26,USD,FY27-Q4,1.148988,1.148187,1.0,1.0\r
Feb-26,GBP,FY25-Q1,0.840336,0.840336,0.781512,0.781512\r
Feb-26,GBP,FY25-Q2,0.843882,0.847458,0.767933,0.754237\r
Feb-26,GBP,FY25-Q3,0.854701,0.862069,0.747863,0.741379\r
Feb-26,GBP,FY25-Q4,0.859107,0.856164,0.739691,0.738013\r
Feb-26,GBP,FY26-Q1,0.861589,0.867082,0.739502,0.74101\r
Feb-26,GBP,FY26-Q2,0.870129,0.873198,0.740922,0.740834\r
Feb-26,GBP,FY26-Q3,0.878153,0.883164,0.749787,0.758841\r
Feb-26,GBP,FY26-Q4,0.875362,0.867696,0.754978,0.751182\r
Feb-26,GBP,FY27-Q1,0.870657,0.873638,0.751264,0.751347\r
Feb-26,GBP,FY27-Q2,0.870704,0.867789,0.749564,0.747793\r
Feb-26,GBP,FY27-Q3,0.87046,0.873147,0.753577,0.759397\r
Feb-26,GBP,FY27-Q4,0.875073,0.877008,0.761603,0.76382\r
Feb-26,PLN,FY25-Q1,4.310345,4.310345,4.00862,4.00862\r
Feb-26,PLN,FY25-Q2,4.282655,4.255319,3.897216,3.787232\r
Feb-26,PLN,FY25-Q3,4.264392,4.273504,3.731343,3.675212\r
Feb-26,PLN,FY25-Q4,4.264392,4.255319,3.671642,3.668084\r
Feb-26,PLN,FY26-Q1,4.226978,4.199012,3.628018,3.588482\r
Feb-26,PLN,FY26-Q2,4.220353,4.241912,3.593665,3.5989\r
Feb-26,PLN,FY26-Q3,4.239278,4.236647,3.61959,3.640253\r
Feb-26,PLN,FY26-Q4,4.22932,4.222018,3.647682,3.655085\r
Feb-26,PLN,FY27-Q1,4.208324,4.194718,3.631237,3.607543\r
Feb-26,PLN,FY27-Q2,4.18469,4.174709,3.602479,3.597439\r
Feb-26,PLN,FY27-Q3,4.201724,4.22909,3.637529,3.678141\r
Feb-26,PLN,FY27-Q4,4.216444,4.203872,3.669702,3.661313\r
Feb-26,TRY,FY25-Q1,37.037037,37.037037,34.444439,34.444439\r
Feb-26,TRY,FY25-Q2,39.840637,43.103448,36.254983,38.362052\r
Feb-26,TRY,FY25-Q3,44.94382,46.948357,39.325847,40.375577\r
Feb-26,TRY,FY25-Q4,48.076923,49.261084,41.394237,42.463047\r
Feb-26,TRY,FY26-Q1,49.962076,50.683307,42.882479,43.314031\r
Feb-26,TRY,FY26-Q2,51.949536,53.280655,44.235449,45.204086\r
Feb-26,TRY,FY26-Q3,54.121697,54.989717,46.210308,47.248804\r
Feb-26,TRY,FY26-Q4,56.339658,57.757546,48.591542,50.001858\r
Feb-26,TRY,FY27-Q1,59.097351,60.500792,50.993337,52.031921\r
Feb-26,TRY,FY27-Q2,61.180961,61.876597,52.668925,53.320428\r
Feb-26,TRY,FY27-Q3,63.208135,64.598242,54.720731,56.182644\r
Feb-26,TRY,FY27-Q4,65.940992,67.340749,57.390497,58.649635\r
Feb-26,MXN,FY25-Q1,21.73913,21.73913,20.217387,20.217387\r
Feb-26,MXN,FY25-Q2,21.691974,21.645022,19.739698,19.264061\r
Feb-26,MXN,FY25-Q3,21.73913,21.834061,19.021741,18.777288\r
Feb-26,MXN,FY25-Q4,21.645022,21.459227,18.636367,18.497851\r
Feb-26,MXN,FY26-Q1,21.450542,21.441864,18.411013,18.324249\r
Feb-26,MXN,FY26-Q2,21.691642,21.947309,18.470608,18.620418\r
Feb-26,MXN,FY26-Q3,21.913025,21.878848,18.709828,18.798958\r
Feb-26,MXN,FY26-Q4,21.904119,21.92945,18.891753,18.984762\r
Feb-26,MXN,FY27-Q1,21.829103,21.72967,18.83568,18.687961\r
Feb-26,MXN,FY27-Q2,21.761462,21.793347,18.733815,18.779808\r
Feb-26,MXN,FY27-Q3,21.861526,21.930134,18.926024,19.073165\r
Feb-26,MXN,FY27-Q4,22.097883,22.268217,19.232475,19.394242\r
Aug-26,EUR,FY25-Q1,1.0,1.0,0.93,0.93\r
Aug-26,EUR,FY25-Q2,1.0,1.0,0.91,0.89\r
Aug-26,EUR,FY25-Q3,1.0,1.0,0.875,0.86\r
Aug-26,EUR,FY25-Q4,1.0,1.0,0.861,0.862\r
Aug-26,EUR,FY26-Q1,1.0,1.0,0.857,0.852\r
Aug-26,EUR,FY26-Q2,1.0,1.0,0.855,0.858\r
Aug-26,EUR,FY26-Q3,1.0,1.0,0.857643,0.857287\r
Aug-26,EUR,FY26-Q4,1.0,1.0,0.865053,0.87282\r
Aug-26,EUR,FY27-Q1,1.0,1.0,0.872731,0.872642\r
Aug-26,EUR,FY27-Q2,1.0,1.0,0.877532,0.88242\r
Aug-26,EUR,FY27-Q3,1.0,1.0,0.881751,0.881082\r
Aug-26,EUR,FY27-Q4,1.0,1.0,0.881783,0.882483\r
Aug-26,USD,FY25-Q1,1.075269,1.075269,1.0,1.0\r
Aug-26,USD,FY25-Q2,1.098901,1.123596,1.0,1.0\r
Aug-26,USD,FY25-Q3,1.142857,1.162791,1.0,1.0\r
Aug-26,USD,FY25-Q4,1.16144,1.160093,1.0,1.0\r
Aug-26,USD,FY26-Q1,1.166861,1.173709,1.0,1.0\r
Aug-26,USD,FY26-Q2,1.169591,1.165501,1.0,1.0\r
Aug-26,USD,FY26-Q3,1.165986,1.166471,1.0,1.0\r
Aug-26,USD,FY26-Q4,1.155998,1.145711,1.0,1.0\r
Aug-26,USD,FY27-Q1,1.145828,1.145945,1.0,1.0\r
Aug-26,USD,FY27-Q2,1.13956,1.133247,1.0,1.0\r
Aug-26,USD,FY27-Q3,1.134107,1.134968,1.0,1.0\r
Aug-26,USD,FY27-Q4,1.134066,1.133166,1.0,1.0\r
Aug-26,GBP,FY25-Q1,0.840336,0.840336,0.781512,0.781512\r
Aug-26,GBP,FY25-Q2,0.843882,0.847458,0.767933,0.754237\r
Aug-26,GBP,FY25-Q3,0.854701,0.862069,0.747863,0.741379\r
Aug-26,GBP,FY25-Q4,0.859107,0.856164,0.739691,0.738013\r
Aug-26,GBP,FY26-Q1,0.862069,0.868056,0.738793,0.739584\r
Aug-26,GBP,FY26-Q2,0.865801,0.863558,0.74026,0.740933\r
Aug-26,GBP,FY26-Q3,0.870371,0.877292,0.746468,0.752091\r
Aug-26,GBP,FY26-Q4,0.875128,0.872974,0.757032,0.76195\r
Aug-26,GBP,FY27-Q1,0.873006,0.873037,0.7619,0.761849\r
Aug-26,GBP,FY27-Q2,0.867699,0.862426,0.761433,0.761022\r
Aug-26,GBP,FY27-Q3,0.864519,0.866623,0.762291,0.763566\r
Aug-26,GBP,FY27-Q4,0.869262,0.871917,0.7665,0.769452\r
Aug-26,PLN,FY25-Q1,4.310345,4.310345,4.00862,4.00862\r
Aug-26,PLN,FY25-Q2,4.282655,4.255319,3.897216,3.787232\r
Aug-26,PLN,FY25-Q3,4.264392,4.273504,3.731343,3.675212\r
Aug-26,PLN,FY25-Q4,4.264392,4.255319,3.671642,3.668084\r
Aug-26,PLN,FY26-Q1,4.246285,4.237288,3.639067,3.610169\r
Aug-26,PLN,FY26-Q2,4.246285,4.255319,3.630573,3.651064\r
Aug-26,PLN,FY26-Q3,4.252815,4.250313,3.647398,3.643737\r
Aug-26,PLN,FY26-Q4,4.221085,4.192256,3.651464,3.659087\r
Aug-26,PLN,FY27-Q1,4.199781,4.207333,3.66528,3.671496\r
Aug-26,PLN,FY27-Q2,4.221544,4.23585,3.704539,3.737799\r
Aug-26,PLN,FY27-Q3,4.194087,4.15314,3.69814,3.659257\r
Aug-26,PLN,FY27-Q4,4.179136,4.205459,3.685091,3.711247\r
Aug-26,TRY,FY25-Q1,37.037037,37.037037,34.444439,34.444439\r
Aug-26,TRY,FY25-Q2,39.840637,43.103448,36.254983,38.362052\r
Aug-26,TRY,FY25-Q3,44.94382,46.948357,39.325847,40.375577\r
Aug-26,TRY,FY25-Q4,48.076923,49.261084,41.394237,42.463047\r
Aug-26,TRY,FY26-Q1,50.251256,51.282051,43.065332,43.692304\r
Aug-26,TRY,FY26-Q2,52.356021,53.475936,44.764384,45.88236\r
Aug-26,TRY,FY26-Q3,54.399591,55.355715,46.655441,47.455715\r
Aug-26,TRY,FY26-Q4,56.543084,57.782506,48.912787,50.433753\r
Aug-26,TRY,FY27-Q1,59.272684,60.841759,51.729129,53.093088\r
Aug-26,TRY,FY27-Q2,61.896313,62.988068,54.315975,55.581941\r
Aug-26,TRY,FY27-Q3,63.77395,64.57969,56.232745,56.90001\r
Aug-26,TRY,FY27-Q4,65.664227,66.785812,57.901592,58.93736\r
Aug-26,MXN,FY25-Q1,21.73913,21.73913,20.217387,20.217387\r
Aug-26,MXN,FY25-Q2,21.691974,21.645022,19.739698,19.264061\r
Aug-26,MXN,FY25-Q3,21.73913,21.834061,19.021741,18.777288\r
Aug-26,MXN,FY25-Q4,21.645022,21.459227,18.636367,18.497851\r
Aug-26,MXN,FY26-Q1,21.574973,21.691974,18.489754,18.481561\r
Aug-26,MXN,FY26-Q2,21.905805,22.123894,18.729458,18.982304\r
Aug-26,MXN,FY26-Q3,22.029541,21.935989,18.893487,18.80543\r
Aug-26,MXN,FY26-Q4,21.883109,21.830483,18.930058,19.054092\r
Aug-26,MXN,FY27-Q1,21.96674,22.104708,19.171062,19.289502\r
Aug-26,MXN,FY27-Q2,22.048081,21.991744,19.34789,19.405958\r
Aug-26,MXN,FY27-Q3,22.006846,22.021968,19.404559,19.403162\r
Aug-26,MXN,FY27-Q4,21.997257,21.972601,19.396805,19.390452\r
Oct-26,EUR,FY25-Q1,1.0,1.0,0.93,0.93\r
Oct-26,EUR,FY25-Q2,1.0,1.0,0.91,0.89\r
Oct-26,EUR,FY25-Q3,1.0,1.0,0.875,0.86\r
Oct-26,EUR,FY25-Q4,1.0,1.0,0.861,0.862\r
Oct-26,EUR,FY26-Q1,1.0,1.0,0.857,0.852\r
Oct-26,EUR,FY26-Q2,1.0,1.0,0.855,0.858\r
Oct-26,EUR,FY26-Q3,1.0,1.0,0.8595,0.861\r
Oct-26,EUR,FY26-Q4,1.0,1.0,0.864188,0.867376\r
Oct-26,EUR,FY27-Q1,1.0,1.0,0.868792,0.870208\r
Oct-26,EUR,FY27-Q2,1.0,1.0,0.868784,0.867361\r
Oct-26,EUR,FY27-Q3,1.0,1.0,0.874661,0.881961\r
Oct-26,EUR,FY27-Q4,1.0,1.0,0.877215,0.872468\r
Oct-26,USD,FY25-Q1,1.075269,1.075269,1.0,1.0\r
Oct-26,USD,FY25-Q2,1.098901,1.123596,1.0,1.0\r
Oct-26,USD,FY25-Q3,1.142857,1.162791,1.0,1.0\r
Oct-26,USD,FY25-Q4,1.16144,1.160093,1.0,1.0\r
Oct-26,USD,FY26-Q1,1.166861,1.173709,1.0,1.0\r
Oct-26,USD,FY26-Q2,1.169591,1.165501,1.0,1.0\r
Oct-26,USD,FY26-Q3,1.163467,1.16144,1.0,1.0\r
Oct-26,USD,FY26-Q4,1.157155,1.152902,1.0,1.0\r
Oct-26,USD,FY27-Q1,1.151024,1.149151,1.0,1.0\r
Oct-26,USD,FY27-Q2,1.151034,1.152922,1.0,1.0\r
Oct-26,USD,FY27-Q3,1.1433,1.133837,1.0,1.0\r
Oct-26,USD,FY27-Q4,1.139972,1.146174,1.0,1.0\r
Oct-26,GBP,FY25-Q1,0.840336,0.840336,0.781512,0.781512\r
Oct-26,GBP,FY25-Q2,0.843882,0.847458,0.767933,0.754237\r
Oct-26,GBP,FY25-Q3,0.854701,0.862069,0.747863,0.741379\r
Oct-26,GBP,FY25-Q4,0.859107,0.856164,0.739691,0.738013\r
Oct-26,GBP,FY26-Q1,0.862069,0.868056,0.738793,0.739584\r
Oct-26,GBP,FY26-Q2,0.865801,0.863558,0.74026,0.740933\r
Oct-26,GBP,FY26-Q3,0.869565,0.875657,0.747391,0.753941\r
Oct-26,GBP,FY26-Q4,0.876686,0.877718,0.757622,0.761312\r
Oct-26,GBP,FY27-Q1,0.872481,0.867306,0.758004,0.754736\r
Oct-26,GBP,FY27-Q2,0.872788,0.878339,0.758264,0.761837\r
Oct-26,GBP,FY27-Q3,0.871873,0.865501,0.762593,0.763338\r
Oct-26,GBP,FY27-Q4,0.866279,0.867058,0.759913,0.75648\r
Oct-26,PLN,FY25-Q1,4.310345,4.310345,4.00862,4.00862\r
Oct-26,PLN,FY25-Q2,4.282655,4.255319,3.897216,3.787232\r
Oct-26,PLN,FY25-Q3,4.264392,4.273504,3.731343,3.675212\r
Oct-26,PLN,FY25-Q4,4.264392,4.255319,3.671642,3.668084\r
Oct-26,PLN,FY26-Q1,4.246285,4.237288,3.639067,3.610169\r
Oct-26,PLN,FY26-Q2,4.246285,4.255319,3.630573,3.651064\r
Oct-26,PLN,FY26-Q3,4.246285,4.237288,3.649682,3.648306\r
Oct-26,PLN,FY26-Q4,4.245789,4.254324,3.669162,3.6901\r
Oct-26,PLN,FY27-Q1,4.254672,4.255019,3.696423,3.70275\r
Oct-26,PLN,FY27-Q2,4.241837,4.228736,3.68524,3.667842\r
Oct-26,PLN,FY27-Q3,4.201158,4.173937,3.674589,3.68125\r
Oct-26,PLN,FY27-Q4,4.177088,4.180245,3.664202,3.647129\r
Oct-26,TRY,FY25-Q1,37.037037,37.037037,34.444439,34.444439\r
Oct-26,TRY,FY25-Q2,39.840637,43.103448,36.254983,38.362052\r
Oct-26,TRY,FY25-Q3,44.94382,46.948357,39.325847,40.375577\r
Oct-26,TRY,FY25-Q4,48.076923,49.261084,41.394237,42.463047\r
Oct-26,TRY,FY26-Q1,50.251256,51.282051,43.065332,43.692304\r
Oct-26,TRY,FY26-Q2,52.356021,53.475936,44.764384,45.88236\r
Oct-26,TRY,FY26-Q3,54.495913,55.555556,46.839243,47.833341\r
Oct-26,TRY,FY26-Q4,56.6124,57.710234,48.923783,50.056496\r
Oct-26,TRY,FY27-Q1,59.261497,60.89846,51.485892,52.994306\r
Oct-26,TRY,FY27-Q2,61.92981,62.996694,53.803632,54.640899\r
Oct-26,TRY,FY27-Q3,64.117131,65.278145,56.080758,57.572777\r
Oct-26,TRY,FY27-Q4,66.05033,66.841004,57.940309,58.316629\r
Oct-26,MXN,FY25-Q1,21.73913,21.73913,20.217387,20.217387\r
Oct-26,MXN,FY25-Q2,21.691974,21.645022,19.739698,19.264061\r
Oct-26,MXN,FY25-Q3,21.73913,21.834061,19.021741,18.777288\r
Oct-26,MXN,FY25-Q4,21.645022,21.459227,18.636367,18.497851\r
Oct-26,MXN,FY26-Q1,21.574973,21.691974,18.489754,18.481561\r
Oct-26,MXN,FY26-Q2,21.905805,22.123894,18.729458,18.982304\r
Oct-26,MXN,FY26-Q3,22.0022,21.881838,18.910893,18.840266\r
Oct-26,MXN,FY26-Q4,21.890693,21.899555,18.917684,18.995157\r
Oct-26,MXN,FY27-Q1,21.834945,21.770714,18.970017,18.945042\r
Oct-26,MXN,FY27-Q2,21.880006,21.9904,19.009001,19.073623\r
Oct-26,MXN,FY27-Q3,22.006615,22.022855,19.248329,19.423299\r
Oct-26,MXN,FY27-Q4,22.047296,22.071791,19.340208,19.256929\r
`,O=`category,percentage\r
Packaging,0.8\r
Food Ingredients,0.8\r
F&F,0.8\r
Finished Products,0.8\r
`,k=`key,material_code,material,category,site,country,country_code,uom,payment_term,oc,lc,supplier,supplier_code,market,pam_key,creation_date,purchase_commodity,muc,gli_excluded\r
PKG-1001-GB03-TH-N90-GBP,PKG-1001,PKG-1001 Aluminium can 330ml,Packaging,GB03 Leeds plant,United Kingdom,GB,TH,N90,GBP,GBP,Supplier 04,S004,,PAM-PKG-1001-GB03-TH,2018-10-15,CANS,MUC-CAN,False\r
PKG-1001-TR05-TH-N60-TRY,PKG-1001,PKG-1001 Aluminium can 330ml,Packaging,TR05 Izmir plant,Türkiye,TR,TH,N60,TRY,TRY,Supplier 15,S015,,PAM-PKG-1001-TR05-TH,2018-01-15,CANS,MUC-CAN,False\r
PKG-1002-DE01-TH-N30-EUR,PKG-1002,PKG-1002 Aluminium can end 202,Packaging,DE01 Mönchengladbach plant,Germany,DE,TH,N30,EUR,EUR,Supplier 12,S012,,PAM-PKG-1002-DE01-TH,2020-07-15,CANS,MUC-CAN,False\r
PKG-1002-PL04-TH-N90-USD,PKG-1002,PKG-1002 Aluminium can end 202,Packaging,PL04 Poznań plant,Poland,PL,TH,N90,USD,PLN,Supplier 10,S010,,PAM-PKG-1002-PL04-TH,2022-03-15,CANS,MUC-CAN,False\r
PKG-1002-GB03-TH-N90-USD,PKG-1002,PKG-1002 Aluminium can end 202,Packaging,GB03 Leeds plant,United Kingdom,GB,TH,N90,USD,GBP,Supplier 15,S015,,PAM-PKG-1002-GB03-TH,2021-02-15,CANS,MUC-CAN,False\r
PKG-1003-PL04-TH-N90-PLN,PKG-1003,PKG-1003 PET preform 25g,Packaging,PL04 Poznań plant,Poland,PL,TH,N90,PLN,PLN,Supplier 13,S013,,PAM-PKG-1003-PL04-TH,2019-07-15,PET,MUC-PET,False\r
PKG-1003-TR05-TH-N30-TRY,PKG-1003,PKG-1003 PET preform 25g,Packaging,TR05 Izmir plant,Türkiye,TR,TH,N30,TRY,TRY,Supplier 05,S005,,PAM-PKG-1003-TR05-TH,2015-12-15,PET,MUC-PET,False\r
PKG-1004-PL04-TH-N30-PLN,PKG-1004,PKG-1004 PET preform 38g,Packaging,PL04 Poznań plant,Poland,PL,TH,N30,PLN,PLN,Supplier 04,S004,,PAM-PKG-1004-PL04-TH,2022-11-15,PET,MUC-PET,False\r
PKG-1004-NL02-TH-N90-EUR,PKG-1004,PKG-1004 PET preform 38g,Packaging,NL02 Rotterdam plant,Netherlands,NL,TH,N90,EUR,EUR,Supplier 13,S013,,PAM-PKG-1004-NL02-TH,2019-09-15,PET,MUC-PET,False\r
PKG-1004-MX06-TH-N60-MXN,PKG-1004,PKG-1004 PET preform 38g,Packaging,MX06 Monterrey plant,Mexico,MX,TH,N60,MXN,MXN,Supplier 10,S010,,PAM-PKG-1004-MX06-TH,2019-01-15,PET,MUC-PET,False\r
PKG-1005-TR05-TH-N30-TRY,PKG-1005,PKG-1005 HDPE closure 28mm,Packaging,TR05 Izmir plant,Türkiye,TR,TH,N30,TRY,TRY,Supplier 16,S016,,PAM-PKG-1005-TR05-TH,2022-09-15,CLOSURES,MUC-CLO,False\r
PKG-1005-PL04-TH-N90-PLN,PKG-1005,PKG-1005 HDPE closure 28mm,Packaging,PL04 Poznań plant,Poland,PL,TH,N90,PLN,PLN,Supplier 10,S010,,PAM-PKG-1005-PL04-TH,2020-08-15,CLOSURES,MUC-CLO,False\r
PKG-1005-GB03-TH-N90-GBP,PKG-1005,PKG-1005 HDPE closure 28mm,Packaging,GB03 Leeds plant,United Kingdom,GB,TH,N90,GBP,GBP,Supplier 06,S006,,PAM-PKG-1005-GB03-TH,2021-12-15,CLOSURES,MUC-CLO,False\r
PKG-1006-GB03-TH-N90-GBP,PKG-1006,PKG-1006 Glass bottle 250ml,Packaging,GB03 Leeds plant,United Kingdom,GB,TH,N90,GBP,GBP,Supplier 14,S014,,PAM-PKG-1006-GB03-TH,2017-08-15,GLASS,MUC-GLA,False\r
PKG-1006-DE01-TH-N90-EUR,PKG-1006,PKG-1006 Glass bottle 250ml,Packaging,DE01 Mönchengladbach plant,Germany,DE,TH,N90,EUR,EUR,Supplier 03,S003,,PAM-PKG-1006-DE01-TH,2018-04-15,GLASS,MUC-GLA,False\r
PKG-1006-NL02-TH-N60-EUR,PKG-1006,PKG-1006 Glass bottle 250ml,Packaging,NL02 Rotterdam plant,Netherlands,NL,TH,N60,EUR,EUR,Supplier 12,S012,,PAM-PKG-1006-NL02-TH,2017-01-15,GLASS,MUC-GLA,False\r
PKG-1007-MX06-KG-N60-MXN,PKG-1007,PKG-1007 Shrink film,Packaging,MX06 Monterrey plant,Mexico,MX,KG,N60,MXN,MXN,Supplier 05,S005,,PAM-PKG-1007-MX06-KG,2019-02-15,SECONDAR,MUC-SEC,False\r
PKG-1007-NL02-KG-N90-EUR,PKG-1007,PKG-1007 Shrink film,Packaging,NL02 Rotterdam plant,Netherlands,NL,KG,N90,EUR,EUR,Supplier 10,S010,,PAM-PKG-1007-NL02-KG,2021-07-15,SECONDAR,MUC-SEC,False\r
PKG-1007-TR05-KG-N30-TRY,PKG-1007,PKG-1007 Shrink film,Packaging,TR05 Izmir plant,Türkiye,TR,KG,N30,TRY,TRY,Supplier 04,S004,,PAM-PKG-1007-TR05-KG,2021-02-15,SECONDAR,MUC-SEC,False\r
PKG-1008-DE01-TH-N60-EUR,PKG-1008,PKG-1008 Carton tray 24-pack,Packaging,DE01 Mönchengladbach plant,Germany,DE,TH,N60,EUR,EUR,Supplier 11,S011,,PAM-PKG-1008-DE01-TH,2019-08-15,SECONDAR,MUC-SEC,False\r
PKG-1008-TR05-TH-N90-TRY,PKG-1008,PKG-1008 Carton tray 24-pack,Packaging,TR05 Izmir plant,Türkiye,TR,TH,N90,TRY,TRY,Supplier 06,S006,,PAM-PKG-1008-TR05-TH,2017-10-15,SECONDAR,MUC-SEC,False\r
PKG-1009-NL02-TH-N30-EUR,PKG-1009,PKG-1009 Wrap-around label,Packaging,NL02 Rotterdam plant,Netherlands,NL,TH,N30,EUR,EUR,Supplier 06,S006,,PAM-PKG-1009-NL02-TH,2015-11-15,LABELS,MUC-LAB,False\r
PKG-1009-DE01-TH-N90-EUR,PKG-1009,PKG-1009 Wrap-around label,Packaging,DE01 Mönchengladbach plant,Germany,DE,TH,N90,EUR,EUR,Supplier 07,S007,,PAM-PKG-1009-DE01-TH,2022-12-15,LABELS,MUC-LAB,False\r
PKG-1009-PL04-TH-N30-PLN,PKG-1009,PKG-1009 Wrap-around label,Packaging,PL04 Poznań plant,Poland,PL,TH,N30,PLN,PLN,Supplier 17,S017,,PAM-PKG-1009-PL04-TH,2017-03-15,LABELS,MUC-LAB,False\r
PKG-1009-TR05-TH-N90-TRY,PKG-1009,PKG-1009 Wrap-around label,Packaging,TR05 Izmir plant,Türkiye,TR,TH,N90,TRY,TRY,Supplier 14,S014,,PAM-PKG-1009-TR05-TH,2016-07-15,LABELS,MUC-LAB,False\r
PKG-1010-PL04-EA-N30-PLN,PKG-1010,PKG-1010 Bag-in-box 10L,Packaging,PL04 Poznań plant,Poland,PL,EA,N30,PLN,PLN,Supplier 11,S011,,PAM-PKG-1010-PL04-EA,2022-08-15,SECONDAR,MUC-SEC,False\r
PKG-1010-GB03-EA-N30-GBP,PKG-1010,PKG-1010 Bag-in-box 10L,Packaging,GB03 Leeds plant,United Kingdom,GB,EA,N30,GBP,GBP,Supplier 07,S007,,PAM-PKG-1010-GB03-EA,2018-01-15,SECONDAR,MUC-SEC,False\r
PKG-1010-MX06-EA-N60-MXN,PKG-1010,PKG-1010 Bag-in-box 10L,Packaging,MX06 Monterrey plant,Mexico,MX,EA,N60,MXN,MXN,Supplier 18,S018,,PAM-PKG-1010-MX06-EA,2017-01-15,SECONDAR,MUC-SEC,False\r
ING-2001-TR05-KG-N90-TRY,ING-2001,ING-2001 Crystal sugar,Food Ingredients,TR05 Izmir plant,Türkiye,TR,KG,N90,TRY,TRY,Supplier 07,S007,,PAM-ING-2001-TR05-KG,2019-10-15,SWEETENE,MUC-SWE,False\r
ING-2001-NL02-KG-N60-EUR,ING-2001,ING-2001 Crystal sugar,Food Ingredients,NL02 Rotterdam plant,Netherlands,NL,KG,N60,EUR,EUR,Supplier 06,S006,,PAM-ING-2001-NL02-KG,2016-11-15,SWEETENE,MUC-SWE,False\r
ING-2001-NL02-KG-N90-EUR,ING-2001,ING-2001 Crystal sugar,Food Ingredients,NL02 Rotterdam plant,Netherlands,NL,KG,N90,EUR,EUR,Supplier 06,S006,,PAM-ING-2001-NL02-KG,2016-09-15,SWEETENE,MUC-SWE,False\r
ING-2001-DE01-KG-N60-EUR,ING-2001,ING-2001 Crystal sugar,Food Ingredients,DE01 Mönchengladbach plant,Germany,DE,KG,N60,EUR,EUR,Supplier 03,S003,,PAM-ING-2001-DE01-KG,2015-07-15,SWEETENE,MUC-SWE,False\r
ING-2001-DE01-KG-N90-EUR,ING-2001,ING-2001 Crystal sugar,Food Ingredients,DE01 Mönchengladbach plant,Germany,DE,KG,N90,EUR,EUR,Supplier 03,S003,,PAM-ING-2001-DE01-KG,2015-01-15,SWEETENE,MUC-SWE,False\r
ING-2001-GB03-KG-N90-GBP,ING-2001,ING-2001 Crystal sugar,Food Ingredients,GB03 Leeds plant,United Kingdom,GB,KG,N90,GBP,GBP,Supplier 12,S012,,PAM-ING-2001-GB03-KG,2020-08-15,SWEETENE,MUC-SWE,False\r
ING-2002-GB03-KG-N90-GBP,ING-2002,ING-2002 HFCS 55,Food Ingredients,GB03 Leeds plant,United Kingdom,GB,KG,N90,GBP,GBP,Supplier 04,S004,,PAM-ING-2002-GB03-KG,2020-09-15,SWEETENE,MUC-SWE,False\r
ING-2002-TR05-KG-N60-TRY,ING-2002,ING-2002 HFCS 55,Food Ingredients,TR05 Izmir plant,Türkiye,TR,KG,N60,TRY,TRY,Supplier 01,S001,,PAM-ING-2002-TR05-KG,2019-12-15,SWEETENE,MUC-SWE,False\r
ING-2002-TR05-KG-N90-TRY,ING-2002,ING-2002 HFCS 55,Food Ingredients,TR05 Izmir plant,Türkiye,TR,KG,N90,TRY,TRY,Supplier 01,S001,,PAM-ING-2002-TR05-KG,2016-05-15,SWEETENE,MUC-SWE,False\r
ING-2002-NL02-KG-N90-EUR,ING-2002,ING-2002 HFCS 55,Food Ingredients,NL02 Rotterdam plant,Netherlands,NL,KG,N90,EUR,EUR,Supplier 07,S007,,PAM-ING-2002-NL02-KG,2015-12-15,SWEETENE,MUC-SWE,False\r
ING-2003-NL02-KG-N60-EUR,ING-2003,ING-2003 Orange juice concentrate,Food Ingredients,NL02 Rotterdam plant,Netherlands,NL,KG,N60,EUR,EUR,Supplier 10,S010,,PAM-ING-2003-NL02-KG,2015-07-15,JUICES,MUC-JUI,False\r
ING-2003-TR05-KG-N60-USD,ING-2003,ING-2003 Orange juice concentrate,Food Ingredients,TR05 Izmir plant,Türkiye,TR,KG,N60,USD,TRY,Supplier 05,S005,,PAM-ING-2003-TR05-KG,2017-09-15,JUICES,MUC-JUI,False\r
ING-2004-PL04-KG-N30-PLN,ING-2004,ING-2004 Apple juice concentrate,Food Ingredients,PL04 Poznań plant,Poland,PL,KG,N30,PLN,PLN,Supplier 01,S001,,PAM-ING-2004-PL04-KG,2019-09-15,JUICES,MUC-JUI,False\r
ING-2004-GB03-KG-N90-GBP,ING-2004,ING-2004 Apple juice concentrate,Food Ingredients,GB03 Leeds plant,United Kingdom,GB,KG,N90,GBP,GBP,Supplier 03,S003,,PAM-ING-2004-GB03-KG,2017-09-15,JUICES,MUC-JUI,False\r
ING-2004-NL02-KG-N60-EUR,ING-2004,ING-2004 Apple juice concentrate,Food Ingredients,NL02 Rotterdam plant,Netherlands,NL,KG,N60,EUR,EUR,Supplier 11,S011,,PAM-ING-2004-NL02-KG,2020-01-15,JUICES,MUC-JUI,False\r
ING-2004-DE01-KG-N60-EUR,ING-2004,ING-2004 Apple juice concentrate,Food Ingredients,DE01 Mönchengladbach plant,Germany,DE,KG,N60,EUR,EUR,Supplier 02,S002,,PAM-ING-2004-DE01-KG,2018-11-15,JUICES,MUC-JUI,False\r
ING-2005-MX06-KG-N90-MXN,ING-2005,ING-2005 Citric acid,Food Ingredients,MX06 Monterrey plant,Mexico,MX,KG,N90,MXN,MXN,Supplier 09,S009,,PAM-ING-2005-MX06-KG,2020-04-15,ACIDS,MUC-ACI,False\r
ING-2005-GB03-KG-N60-GBP,ING-2005,ING-2005 Citric acid,Food Ingredients,GB03 Leeds plant,United Kingdom,GB,KG,N60,GBP,GBP,Supplier 10,S010,,PAM-ING-2005-GB03-KG,2018-03-15,ACIDS,MUC-ACI,False\r
ING-2005-NL02-KG-N60-EUR,ING-2005,ING-2005 Citric acid,Food Ingredients,NL02 Rotterdam plant,Netherlands,NL,KG,N60,EUR,EUR,Supplier 17,S017,,PAM-ING-2005-NL02-KG,2021-01-15,ACIDS,MUC-ACI,False\r
ING-2006-GB03-KG-N90-GBP,ING-2006,ING-2006 CO2 liquid,Food Ingredients,GB03 Leeds plant,United Kingdom,GB,KG,N90,GBP,GBP,Supplier 07,S007,,PAM-ING-2006-GB03-KG,2019-10-15,GASES,MUC-GAS,False\r
ING-2006-NL02-KG-N90-EUR,ING-2006,ING-2006 CO2 liquid,Food Ingredients,NL02 Rotterdam plant,Netherlands,NL,KG,N90,EUR,EUR,Supplier 06,S006,,PAM-ING-2006-NL02-KG,2016-02-15,GASES,MUC-GAS,False\r
ING-2006-DE01-KG-N60-EUR,ING-2006,ING-2006 CO2 liquid,Food Ingredients,DE01 Mönchengladbach plant,Germany,DE,KG,N60,EUR,EUR,Supplier 02,S002,,PAM-ING-2006-DE01-KG,2018-03-15,GASES,MUC-GAS,False\r
ING-2006-PL04-KG-N30-PLN,ING-2006,ING-2006 CO2 liquid,Food Ingredients,PL04 Poznań plant,Poland,PL,KG,N30,PLN,PLN,Supplier 13,S013,,PAM-ING-2006-PL04-KG,2018-12-15,GASES,MUC-GAS,False\r
ING-2007-GB03-KG-N90-GBP,ING-2007,ING-2007 Sucralose,Food Ingredients,GB03 Leeds plant,United Kingdom,GB,KG,N90,GBP,GBP,Supplier 17,S017,,PAM-ING-2007-GB03-KG,2015-03-15,SWEETENE,MUC-SWE,False\r
ING-2007-TR05-KG-N30-TRY,ING-2007,ING-2007 Sucralose,Food Ingredients,TR05 Izmir plant,Türkiye,TR,KG,N30,TRY,TRY,Supplier 17,S017,,PAM-ING-2007-TR05-KG,2015-06-15,SWEETENE,MUC-SWE,False\r
ING-2007-NL02-KG-N90-EUR,ING-2007,ING-2007 Sucralose,Food Ingredients,NL02 Rotterdam plant,Netherlands,NL,KG,N90,EUR,EUR,Supplier 08,S008,,PAM-ING-2007-NL02-KG,2017-02-15,SWEETENE,MUC-SWE,False\r
FF-3001-DE01-L-N60-EUR,FF-3001,FF-3001 Cola flavour concentrate,F&F,DE01 Mönchengladbach plant,Germany,DE,L,N60,EUR,EUR,Supplier 12,S012,,PAM-FF-3001-DE01-L,2022-08-15,FLAVOURS,MUC-FLA,False\r
FF-3001-PL04-L-N90-PLN,FF-3001,FF-3001 Cola flavour concentrate,F&F,PL04 Poznań plant,Poland,PL,L,N90,PLN,PLN,Supplier 12,S012,,PAM-FF-3001-PL04-L,2016-02-15,FLAVOURS,MUC-FLA,False\r
FF-3001-GB03-L-N60-GBP,FF-3001,FF-3001 Cola flavour concentrate,F&F,GB03 Leeds plant,United Kingdom,GB,L,N60,GBP,GBP,Supplier 08,S008,,PAM-FF-3001-GB03-L,2017-06-15,FLAVOURS,MUC-FLA,False\r
FF-3001-TR05-L-N90-TRY,FF-3001,FF-3001 Cola flavour concentrate,F&F,TR05 Izmir plant,Türkiye,TR,L,N90,TRY,TRY,Supplier 16,S016,,PAM-FF-3001-TR05-L,2021-06-15,FLAVOURS,MUC-FLA,False\r
FF-3002-GB03-L-N60-GBP,FF-3002,FF-3002 Lemon-lime flavour,F&F,GB03 Leeds plant,United Kingdom,GB,L,N60,GBP,GBP,Supplier 15,S015,,PAM-FF-3002-GB03-L,2017-07-15,FLAVOURS,MUC-FLA,False\r
FF-3002-MX06-L-N60-MXN,FF-3002,FF-3002 Lemon-lime flavour,F&F,MX06 Monterrey plant,Mexico,MX,L,N60,MXN,MXN,Supplier 18,S018,,PAM-FF-3002-MX06-L,2019-04-15,FLAVOURS,MUC-FLA,False\r
FF-3002-PL04-L-N60-PLN,FF-3002,FF-3002 Lemon-lime flavour,F&F,PL04 Poznań plant,Poland,PL,L,N60,PLN,PLN,Supplier 15,S015,,PAM-FF-3002-PL04-L,2021-07-15,FLAVOURS,MUC-FLA,False\r
FF-3002-TR05-L-N60-TRY,FF-3002,FF-3002 Lemon-lime flavour,F&F,TR05 Izmir plant,Türkiye,TR,L,N60,TRY,TRY,Supplier 18,S018,,PAM-FF-3002-TR05-L,2018-07-15,FLAVOURS,MUC-FLA,False\r
FF-3002-TR05-L-N90-TRY,FF-3002,FF-3002 Lemon-lime flavour,F&F,TR05 Izmir plant,Türkiye,TR,L,N90,TRY,TRY,Supplier 18,S018,,PAM-FF-3002-TR05-L,2017-01-15,FLAVOURS,MUC-FLA,False\r
FF-3003-MX06-KG-N60-MXN,FF-3003,FF-3003 Caramel colour,F&F,MX06 Monterrey plant,Mexico,MX,KG,N60,MXN,MXN,Supplier 11,S011,,PAM-FF-3003-MX06-KG,2015-01-15,COLOURS,MUC-COL,False\r
FF-3003-TR05-KG-N60-TRY,FF-3003,FF-3003 Caramel colour,F&F,TR05 Izmir plant,Türkiye,TR,KG,N60,TRY,TRY,Supplier 11,S011,,PAM-FF-3003-TR05-KG,2015-04-15,COLOURS,MUC-COL,False\r
FF-3003-PL04-KG-N60-PLN,FF-3003,FF-3003 Caramel colour,F&F,PL04 Poznań plant,Poland,PL,KG,N60,PLN,PLN,Supplier 03,S003,,PAM-FF-3003-PL04-KG,2018-09-15,COLOURS,MUC-COL,False\r
FF-3003-NL02-KG-N30-EUR,FF-3003,FF-3003 Caramel colour,F&F,NL02 Rotterdam plant,Netherlands,NL,KG,N30,EUR,EUR,Supplier 15,S015,,PAM-FF-3003-NL02-KG,2018-10-15,COLOURS,MUC-COL,False\r
FP-4001-MX06-TH-N60-USD,FP-4001,FP-4001 Co-packed energy drink 250ml,Finished Products,MX06 Monterrey plant,Mexico,MX,TH,N60,USD,MXN,Supplier 02,S002,Retail,PAM-FP-4001-MX06-TH,2018-08-15,CO-PACK,MUC-CO-,False\r
FP-4001-TR05-TH-N60-TRY,FP-4001,FP-4001 Co-packed energy drink 250ml,Finished Products,TR05 Izmir plant,Türkiye,TR,TH,N60,TRY,TRY,Supplier 11,S011,On-trade,PAM-FP-4001-TR05-TH,2015-11-15,CO-PACK,MUC-CO-,False\r
FP-4001-NL02-TH-N60-EUR,FP-4001,FP-4001 Co-packed energy drink 250ml,Finished Products,NL02 Rotterdam plant,Netherlands,NL,TH,N60,EUR,EUR,Supplier 15,S015,Retail,PAM-FP-4001-NL02-TH,2020-05-15,CO-PACK,MUC-CO-,False\r
FP-4002-DE01-TH-N90-EUR,FP-4002,FP-4002 Co-packed iced tea 500ml PET,Finished Products,DE01 Mönchengladbach plant,Germany,DE,TH,N90,EUR,EUR,Supplier 17,S017,On-trade,PAM-FP-4002-DE01-TH,2022-10-15,CO-PACK,MUC-CO-,False\r
FP-4002-PL04-TH-N60-PLN,FP-4002,FP-4002 Co-packed iced tea 500ml PET,Finished Products,PL04 Poznań plant,Poland,PL,TH,N60,PLN,PLN,Supplier 11,S011,On-trade,PAM-FP-4002-PL04-TH,2017-02-15,CO-PACK,MUC-CO-,False\r
FP-4002-MX06-TH-N60-MXN,FP-4002,FP-4002 Co-packed iced tea 500ml PET,Finished Products,MX06 Monterrey plant,Mexico,MX,TH,N60,MXN,MXN,Supplier 17,S017,On-trade,PAM-FP-4002-MX06-TH,2016-10-15,CO-PACK,MUC-CO-,False\r
FP-4002-GB03-TH-N60-GBP,FP-4002,FP-4002 Co-packed iced tea 500ml PET,Finished Products,GB03 Leeds plant,United Kingdom,GB,TH,N60,GBP,GBP,Supplier 17,S017,Retail,PAM-FP-4002-GB03-TH,2018-05-15,CO-PACK,MUC-CO-,False\r
PKG-5009-NL02-TH-N30-EUR,PKG-5009,PKG-5009 Wrap-around label (new spec),Packaging,NL02 Rotterdam plant,Netherlands,NL,TH,N30,EUR,EUR,Supplier 06,S006,,PAM-PKG-1009-NL02-TH,2026-05-20,LABELS,MUC-LAB,False\r
PKG-5005-TR05-TH-N30-TRY,PKG-5005,PKG-5005 HDPE closure 28mm (new spec),Packaging,TR05 Izmir plant,Türkiye,TR,TH,N30,TRY,TRY,Supplier 16,S016,,PAM-PKG-1005-TR05-TH,2026-05-20,CLOSURES,MUC-CLO,False\r
PKG-5005-PL04-TH-N90-PLN,PKG-5005,PKG-5005 HDPE closure 28mm (new spec),Packaging,PL04 Poznań plant,Poland,PL,TH,N90,PLN,PLN,Supplier 10,S010,,PAM-PKG-1005-PL04-TH,2026-05-20,CLOSURES,MUC-CLO,False\r
PKG-5008-TR05-TH-N90-TRY,PKG-5008,PKG-5008 Carton tray 24-pack (new spec),Packaging,TR05 Izmir plant,Türkiye,TR,TH,N90,TRY,TRY,Supplier 06,S006,,PAM-PKG-1008-TR05-TH,2026-05-20,SECONDAR,MUC-SEC,False\r
`,A=`cycle,key,quarter,override_price_oc\r
Oct-26,ING-2002-TR05-KG-N90-TRY,FY27-Q2,40.177855\r
Oct-26,ING-2002-NL02-KG-N90-EUR,FY27-Q3,0.567558\r
Oct-26,ING-2003-TR05-KG-N60-USD,FY27-Q1,2.21623\r
Oct-26,FP-4002-DE01-TH-N90-EUR,FY26-Q4,300.661905\r
`,j=`key,quarter,price_oc,volume,source,gli_type\r
PKG-1001-GB03-TH-N90-GBP,FY25-Q1,74.051893,10622.74,Actualized Price,Existing\r
PKG-1001-GB03-TH-N90-GBP,FY25-Q2,72.251001,12294.33,Actualized Price,Existing\r
PKG-1001-GB03-TH-N90-GBP,FY25-Q3,75.135319,14431.37,Actualized Price,Existing\r
PKG-1001-GB03-TH-N90-GBP,FY25-Q4,81.050025,9475.72,PQ Actualized Price,Existing\r
PKG-1001-GB03-TH-N90-GBP,FY26-Q1,83.849527,10668.35,Index Applied on Pre. Quarter Price,Existing\r
PKG-1001-GB03-TH-N90-GBP,FY26-Q2,77.856019,12752.38,Index Applied on Pre. Quarter Price,Existing\r
PKG-1001-GB03-TH-N90-GBP,FY26-Q3,85.013597,14626.75,Index Applied on Pre. Quarter Price,Existing\r
PKG-1001-GB03-TH-N90-GBP,FY26-Q4,85.313322,9480.46,Index Applied on Pre. Quarter Price,Existing\r
PKG-1001-GB03-TH-N90-GBP,FY27-Q1,89.001113,10088.42,Index Applied on Pre. Quarter Price,Existing\r
PKG-1001-GB03-TH-N90-GBP,FY27-Q2,85.539923,12882.68,Index Applied on Pre. Quarter Price,Existing\r
PKG-1001-GB03-TH-N90-GBP,FY27-Q3,87.698535,14309.51,Index Applied on Pre. Quarter Price,Existing\r
PKG-1001-GB03-TH-N90-GBP,FY27-Q4,88.136166,9339.68,Index Applied on Pre. Quarter Price,Existing\r
PKG-1001-TR05-TH-N60-TRY,FY25-Q1,3258.726668,6274.87,Actualized Price,Existing\r
PKG-1001-TR05-TH-N60-TRY,FY25-Q2,3685.216922,8065.17,Actualized Price,Existing\r
PKG-1001-TR05-TH-N60-TRY,FY25-Q3,4121.395411,8387.94,Actualized Price,Existing\r
PKG-1001-TR05-TH-N60-TRY,FY25-Q4,4374.928614,5758.17,PQ Actualized Price,Existing\r
PKG-1001-TR05-TH-N60-TRY,FY26-Q1,4876.527799,6557.1,Index Applied on Pre. Quarter Price,Existing\r
PKG-1001-TR05-TH-N60-TRY,FY26-Q2,5259.478528,8051.09,Index Applied on Pre. Quarter Price,Existing\r
PKG-1001-TR05-TH-N60-TRY,FY26-Q3,5396.852225,8412.18,Index Applied on Pre. Quarter Price,Existing\r
PKG-1001-TR05-TH-N60-TRY,FY26-Q4,5832.694826,5561.07,Index Applied on Pre. Quarter Price,Existing\r
PKG-1001-TR05-TH-N60-TRY,FY27-Q1,6369.103619,6600.94,Index Applied on Pre. Quarter Price,Existing\r
PKG-1001-TR05-TH-N60-TRY,FY27-Q2,6557.137757,8737.65,Index Applied on Pre. Quarter Price,Existing\r
PKG-1001-TR05-TH-N60-TRY,FY27-Q3,6894.948932,9658.76,Index Applied on Pre. Quarter Price,Existing\r
PKG-1001-TR05-TH-N60-TRY,FY27-Q4,7288.971589,5861.13,Index Applied on Pre. Quarter Price,Existing\r
PKG-1002-DE01-TH-N30-EUR,FY25-Q1,30.79792,12217.88,Actualized Price,Existing\r
PKG-1002-DE01-TH-N30-EUR,FY25-Q2,29.531408,14695.79,Actualized Price,Existing\r
PKG-1002-DE01-TH-N30-EUR,FY25-Q3,29.921298,16550.2,Actualized Price,Existing\r
PKG-1002-DE01-TH-N30-EUR,FY25-Q4,31.577406,11482.74,PQ Actualized Price,Existing\r
PKG-1002-DE01-TH-N30-EUR,FY26-Q1,32.389236,11679.48,Index Applied on Pre. Quarter Price,Existing\r
PKG-1002-DE01-TH-N30-EUR,FY26-Q2,30.848592,15184.04,Index Applied on Pre. Quarter Price,Existing\r
PKG-1002-DE01-TH-N30-EUR,FY26-Q3,30.806857,18419.53,Index Applied on Pre. Quarter Price,Existing\r
PKG-1002-DE01-TH-N30-EUR,FY26-Q4,32.223398,11178.7,Index Applied on Pre. Quarter Price,Existing\r
PKG-1002-DE01-TH-N30-EUR,FY27-Q1,32.20564,13124.95,Index Applied on Pre. Quarter Price,Existing\r
PKG-1002-DE01-TH-N30-EUR,FY27-Q2,31.597992,16748.48,Index Applied on Pre. Quarter Price,Existing\r
PKG-1002-DE01-TH-N30-EUR,FY27-Q3,31.024764,18897.84,Index Applied on Pre. Quarter Price,Existing\r
PKG-1002-DE01-TH-N30-EUR,FY27-Q4,33.166614,11839.96,Index Applied on Pre. Quarter Price,Existing\r
PKG-1002-PL04-TH-N90-USD,FY25-Q1,32.314702,14514.2,Actualized Price,Existing\r
PKG-1002-PL04-TH-N90-USD,FY25-Q2,32.671843,19345.55,Actualized Price,Existing\r
PKG-1002-PL04-TH-N90-USD,FY25-Q3,34.568395,21916.75,Actualized Price,Existing\r
PKG-1002-PL04-TH-N90-USD,FY25-Q4,35.457196,12882.82,PQ Actualized Price,Existing\r
PKG-1002-PL04-TH-N90-USD,FY26-Q1,37.271047,15528.61,Index Applied on Pre. Quarter Price,Existing\r
PKG-1002-PL04-TH-N90-USD,FY26-Q2,37.018105,18693.05,Index Applied on Pre. Quarter Price,Existing\r
PKG-1002-PL04-TH-N90-USD,FY26-Q3,36.882638,21808.3,Index Applied on Pre. Quarter Price,Existing\r
PKG-1002-PL04-TH-N90-USD,FY26-Q4,38.390549,14903.05,Index Applied on Pre. Quarter Price,Existing\r
PKG-1002-PL04-TH-N90-USD,FY27-Q1,38.907978,16563.5,Index Applied on Pre. Quarter Price,Existing\r
PKG-1002-PL04-TH-N90-USD,FY27-Q2,40.172574,18876.67,Index Applied on Pre. Quarter Price,Existing\r
PKG-1002-PL04-TH-N90-USD,FY27-Q3,38.95777,23459.95,Index Applied on Pre. Quarter Price,Existing\r
PKG-1002-PL04-TH-N90-USD,FY27-Q4,38.874402,14731.37,Index Applied on Pre. Quarter Price,Existing\r
PKG-1002-GB03-TH-N90-USD,FY25-Q1,29.207074,15277.52,Actualized Price,Existing\r
PKG-1002-GB03-TH-N90-USD,FY25-Q2,29.488078,18246.6,Actualized Price,Existing\r
PKG-1002-GB03-TH-N90-USD,FY25-Q3,31.155664,19079.59,Actualized Price,Existing\r
PKG-1002-GB03-TH-N90-USD,FY25-Q4,33.352844,14161.0,PQ Actualized Price,Existing\r
PKG-1002-GB03-TH-N90-USD,FY26-Q1,33.051355,14849.78,Index Applied on Pre. Quarter Price,Existing\r
PKG-1002-GB03-TH-N90-USD,FY26-Q2,32.04716,20166.84,Index Applied on Pre. Quarter Price,Existing\r
PKG-1002-GB03-TH-N90-USD,FY26-Q3,33.104215,22488.39,Index Applied on Pre. Quarter Price,Existing\r
PKG-1002-GB03-TH-N90-USD,FY26-Q4,33.586341,14046.92,Index Applied on Pre. Quarter Price,Existing\r
PKG-1002-GB03-TH-N90-USD,FY27-Q1,33.717205,15507.04,Index Applied on Pre. Quarter Price,Existing\r
PKG-1002-GB03-TH-N90-USD,FY27-Q2,33.442409,21137.7,Index Applied on Pre. Quarter Price,Existing\r
PKG-1002-GB03-TH-N90-USD,FY27-Q3,35.712776,22232.4,Index Applied on Pre. Quarter Price,Existing\r
PKG-1002-GB03-TH-N90-USD,FY27-Q4,35.088859,13893.3,Index Applied on Pre. Quarter Price,Existing\r
PKG-1003-PL04-TH-N90-PLN,FY25-Q1,194.222074,15466.15,Actualized Price,Existing\r
PKG-1003-PL04-TH-N90-PLN,FY25-Q2,188.348042,20743.89,Actualized Price,Existing\r
PKG-1003-PL04-TH-N90-PLN,FY25-Q3,184.708604,23756.9,Actualized Price,Existing\r
PKG-1003-PL04-TH-N90-PLN,FY25-Q4,176.005737,14961.65,PQ Actualized Price,Existing\r
PKG-1003-PL04-TH-N90-PLN,FY26-Q1,187.75741,15979.23,Index Applied on Pre. Quarter Price,Existing\r
PKG-1003-PL04-TH-N90-PLN,FY26-Q2,190.945627,21754.86,Index Applied on Pre. Quarter Price,Existing\r
PKG-1003-PL04-TH-N90-PLN,FY26-Q3,193.613632,24786.12,Index Applied on Pre. Quarter Price,Existing\r
PKG-1003-PL04-TH-N90-PLN,FY26-Q4,195.219236,15100.98,Index Applied on Pre. Quarter Price,Existing\r
PKG-1003-PL04-TH-N90-PLN,FY27-Q1,204.53348,17322.51,Index Applied on Pre. Quarter Price,Existing\r
PKG-1003-PL04-TH-N90-PLN,FY27-Q2,195.110203,22341.35,Index Applied on Pre. Quarter Price,Existing\r
PKG-1003-PL04-TH-N90-PLN,FY27-Q3,196.213934,23938.21,Index Applied on Pre. Quarter Price,Existing\r
PKG-1003-PL04-TH-N90-PLN,FY27-Q4,199.801384,15745.09,Index Applied on Pre. Quarter Price,Existing\r
PKG-1003-TR05-TH-N30-TRY,FY25-Q1,1654.249487,11647.97,Actualized Price,Existing\r
PKG-1003-TR05-TH-N30-TRY,FY25-Q2,1898.054395,15425.17,Actualized Price,Existing\r
PKG-1003-TR05-TH-N30-TRY,FY25-Q3,2026.191624,16697.15,Actualized Price,Existing\r
PKG-1003-TR05-TH-N30-TRY,FY25-Q4,2051.371806,11214.09,PQ Actualized Price,Existing\r
PKG-1003-TR05-TH-N30-TRY,FY26-Q1,2209.822248,13306.02,Index Applied on Pre. Quarter Price,Existing\r
PKG-1003-TR05-TH-N30-TRY,FY26-Q2,2511.824467,16984.22,Index Applied on Pre. Quarter Price,Existing\r
PKG-1003-TR05-TH-N30-TRY,FY26-Q3,2550.406139,19424.9,Index Applied on Pre. Quarter Price,Existing\r
PKG-1003-TR05-TH-N30-TRY,FY26-Q4,2803.072096,12324.62,Index Applied on Pre. Quarter Price,Existing\r
PKG-1003-TR05-TH-N30-TRY,FY27-Q1,2794.910964,12874.95,Index Applied on Pre. Quarter Price,Existing\r
PKG-1003-TR05-TH-N30-TRY,FY27-Q2,3038.425214,17162.43,Index Applied on Pre. Quarter Price,Existing\r
PKG-1003-TR05-TH-N30-TRY,FY27-Q3,3227.683565,18304.46,Index Applied on Pre. Quarter Price,Existing\r
PKG-1003-TR05-TH-N30-TRY,FY27-Q4,3468.083378,12992.78,Index Applied on Pre. Quarter Price,Existing\r
PKG-1004-PL04-TH-N30-PLN,FY25-Q1,263.790642,10442.0,Actualized Price,Existing\r
PKG-1004-PL04-TH-N30-PLN,FY25-Q2,257.989412,13271.82,Actualized Price,Existing\r
PKG-1004-PL04-TH-N30-PLN,FY25-Q3,255.157228,14264.47,Actualized Price,Existing\r
PKG-1004-PL04-TH-N30-PLN,FY25-Q4,248.425201,9587.96,PQ Actualized Price,Existing\r
PKG-1004-PL04-TH-N30-PLN,FY26-Q1,262.028293,10870.14,Index Applied on Pre. Quarter Price,Existing\r
PKG-1004-PL04-TH-N30-PLN,FY26-Q2,280.850197,13816.03,Index Applied on Pre. Quarter Price,Existing\r
PKG-1004-PL04-TH-N30-PLN,FY26-Q3,285.024593,13854.93,Index Applied on Pre. Quarter Price,Existing\r
PKG-1004-PL04-TH-N30-PLN,FY26-Q4,276.310594,9587.77,Index Applied on Pre. Quarter Price,Existing\r
PKG-1004-PL04-TH-N30-PLN,FY27-Q1,292.096878,10077.76,Index Applied on Pre. Quarter Price,Existing\r
PKG-1004-PL04-TH-N30-PLN,FY27-Q2,300.856719,13972.47,Index Applied on Pre. Quarter Price,Existing\r
PKG-1004-PL04-TH-N30-PLN,FY27-Q3,289.429322,14523.85,Index Applied on Pre. Quarter Price,Existing\r
PKG-1004-PL04-TH-N30-PLN,FY27-Q4,294.202309,9665.29,Index Applied on Pre. Quarter Price,Existing\r
PKG-1004-NL02-TH-N90-EUR,FY25-Q1,65.633343,6427.13,Actualized Price,Existing\r
PKG-1004-NL02-TH-N90-EUR,FY25-Q2,64.431979,8265.48,Actualized Price,Existing\r
PKG-1004-NL02-TH-N90-EUR,FY25-Q3,62.879637,8487.53,Actualized Price,Existing\r
PKG-1004-NL02-TH-N90-EUR,FY25-Q4,60.571836,5977.6,PQ Actualized Price,Existing\r
PKG-1004-NL02-TH-N90-EUR,FY26-Q1,63.333535,6251.09,Index Applied on Pre. Quarter Price,Existing\r
PKG-1004-NL02-TH-N90-EUR,FY26-Q2,63.780249,8254.83,Index Applied on Pre. Quarter Price,Existing\r
PKG-1004-NL02-TH-N90-EUR,FY26-Q3,67.06497,8930.6,Index Applied on Pre. Quarter Price,Existing\r
PKG-1004-NL02-TH-N90-EUR,FY26-Q4,66.819259,5805.42,Index Applied on Pre. Quarter Price,Existing\r
PKG-1004-NL02-TH-N90-EUR,FY27-Q1,67.091647,6417.46,Index Applied on Pre. Quarter Price,Existing\r
PKG-1004-NL02-TH-N90-EUR,FY27-Q2,68.038215,9452.75,Index Applied on Pre. Quarter Price,Existing\r
PKG-1004-NL02-TH-N90-EUR,FY27-Q3,70.323903,9502.14,Index Applied on Pre. Quarter Price,Existing\r
PKG-1004-NL02-TH-N90-EUR,FY27-Q4,70.306241,5881.37,Index Applied on Pre. Quarter Price,Existing\r
PKG-1004-MX06-TH-N60-MXN,FY25-Q1,1203.137529,8532.41,Actualized Price,Existing\r
PKG-1004-MX06-TH-N60-MXN,FY25-Q2,1178.50137,12092.89,Actualized Price,Existing\r
PKG-1004-MX06-TH-N60-MXN,FY25-Q3,1162.618326,13370.41,Actualized Price,Existing\r
PKG-1004-MX06-TH-N60-MXN,FY25-Q4,1119.880403,7903.46,PQ Actualized Price,Existing\r
PKG-1004-MX06-TH-N60-MXN,FY26-Q1,1145.003279,8816.53,Index Applied on Pre. Quarter Price,Existing\r
PKG-1004-MX06-TH-N60-MXN,FY26-Q2,1277.054534,12460.15,Index Applied on Pre. Quarter Price,Existing\r
PKG-1004-MX06-TH-N60-MXN,FY26-Q3,1210.148455,13748.23,Index Applied on Pre. Quarter Price,Existing\r
PKG-1004-MX06-TH-N60-MXN,FY26-Q4,1223.239844,7982.71,Index Applied on Pre. Quarter Price,Existing\r
PKG-1004-MX06-TH-N60-MXN,FY27-Q1,1237.853856,10053.69,Index Applied on Pre. Quarter Price,Existing\r
PKG-1004-MX06-TH-N60-MXN,FY27-Q2,1316.215974,13125.74,Index Applied on Pre. Quarter Price,Existing\r
PKG-1004-MX06-TH-N60-MXN,FY27-Q3,1295.392149,13763.11,Index Applied on Pre. Quarter Price,Existing\r
PKG-1004-MX06-TH-N60-MXN,FY27-Q4,1378.942305,9205.86,Index Applied on Pre. Quarter Price,Existing\r
PKG-1005-TR05-TH-N30-TRY,FY25-Q1,364.141021,14679.93,Actualized Price,Existing\r
PKG-1005-TR05-TH-N30-TRY,FY25-Q2,420.308913,20297.13,Actualized Price,Existing\r
PKG-1005-TR05-TH-N30-TRY,FY25-Q3,454.000031,22139.74,Actualized Price,Existing\r
PKG-1005-TR05-TH-N30-TRY,FY25-Q4,495.806459,14524.75,PQ Actualized Price,Existing\r
PKG-1005-TR05-TH-N30-TRY,FY26-Q1,526.702619,14223.88,Index Applied on Pre. Quarter Price,Existing\r
PKG-1005-TR05-TH-N30-TRY,FY26-Q2,553.313522,19041.38,Index Applied on Pre. Quarter Price,Existing\r
PKG-1005-TR05-TH-N30-TRY,FY26-Q3,560.36846,0.0,Index Applied on Pre. Quarter Price,Existing\r
PKG-1005-TR05-TH-N30-TRY,FY26-Q4,569.125608,0.0,Index Applied on Pre. Quarter Price,Existing\r
PKG-1005-TR05-TH-N30-TRY,FY27-Q1,599.462383,0.0,Index Applied on Pre. Quarter Price,Existing\r
PKG-1005-TR05-TH-N30-TRY,FY27-Q2,638.237984,0.0,Index Applied on Pre. Quarter Price,Existing\r
PKG-1005-TR05-TH-N30-TRY,FY27-Q3,656.587479,0.0,Index Applied on Pre. Quarter Price,Existing\r
PKG-1005-TR05-TH-N30-TRY,FY27-Q4,721.203117,0.0,Index Applied on Pre. Quarter Price,Existing\r
PKG-1005-PL04-TH-N90-PLN,FY25-Q1,43.688047,7942.8,Actualized Price,Existing\r
PKG-1005-PL04-TH-N90-PLN,FY25-Q2,42.972639,10781.56,Actualized Price,Existing\r
PKG-1005-PL04-TH-N90-PLN,FY25-Q3,42.994113,11396.44,Actualized Price,Existing\r
PKG-1005-PL04-TH-N90-PLN,FY25-Q4,41.583829,7317.12,PQ Actualized Price,Existing\r
PKG-1005-PL04-TH-N90-PLN,FY26-Q1,43.3276,8093.73,Index Applied on Pre. Quarter Price,Existing\r
PKG-1005-PL04-TH-N90-PLN,FY26-Q2,43.406206,9826.04,Index Applied on Pre. Quarter Price,Existing\r
PKG-1005-PL04-TH-N90-PLN,FY26-Q3,46.332366,0.0,Index Applied on Pre. Quarter Price,Existing\r
PKG-1005-PL04-TH-N90-PLN,FY26-Q4,44.812536,0.0,Index Applied on Pre. Quarter Price,Existing\r
PKG-1005-PL04-TH-N90-PLN,FY27-Q1,46.162327,0.0,Index Applied on Pre. Quarter Price,Existing\r
PKG-1005-PL04-TH-N90-PLN,FY27-Q2,45.583263,0.0,Index Applied on Pre. Quarter Price,Existing\r
PKG-1005-PL04-TH-N90-PLN,FY27-Q3,48.363889,0.0,Index Applied on Pre. Quarter Price,Existing\r
PKG-1005-PL04-TH-N90-PLN,FY27-Q4,48.277376,0.0,Index Applied on Pre. Quarter Price,Existing\r
PKG-1005-GB03-TH-N90-GBP,FY25-Q1,7.772934,8004.46,Actualized Price,Existing\r
PKG-1005-GB03-TH-N90-GBP,FY25-Q2,7.751078,9996.86,Actualized Price,Existing\r
PKG-1005-GB03-TH-N90-GBP,FY25-Q3,7.79568,11116.47,Actualized Price,Existing\r
PKG-1005-GB03-TH-N90-GBP,FY25-Q4,7.965383,7589.25,PQ Actualized Price,Existing\r
PKG-1005-GB03-TH-N90-GBP,FY26-Q1,8.325034,7900.24,Index Applied on Pre. Quarter Price,Existing\r
PKG-1005-GB03-TH-N90-GBP,FY26-Q2,8.242049,10689.42,Index Applied on Pre. Quarter Price,Existing\r
PKG-1005-GB03-TH-N90-GBP,FY26-Q3,7.972067,11275.81,Index Applied on Pre. Quarter Price,Existing\r
PKG-1005-GB03-TH-N90-GBP,FY26-Q4,8.183731,7276.46,Index Applied on Pre. Quarter Price,Existing\r
PKG-1005-GB03-TH-N90-GBP,FY27-Q1,8.418423,7959.61,Index Applied on Pre. Quarter Price,Existing\r
PKG-1005-GB03-TH-N90-GBP,FY27-Q2,8.200254,10753.72,Index Applied on Pre. Quarter Price,Existing\r
PKG-1005-GB03-TH-N90-GBP,FY27-Q3,8.394295,12390.33,Index Applied on Pre. Quarter Price,Existing\r
PKG-1005-GB03-TH-N90-GBP,FY27-Q4,8.526821,7445.93,Index Applied on Pre. Quarter Price,Existing\r
PKG-1006-GB03-TH-N90-GBP,FY25-Q1,164.780995,483.81,Actualized Price,Existing\r
PKG-1006-GB03-TH-N90-GBP,FY25-Q2,168.528458,616.67,Actualized Price,Existing\r
PKG-1006-GB03-TH-N90-GBP,FY25-Q3,170.779365,644.16,Actualized Price,Existing\r
PKG-1006-GB03-TH-N90-GBP,FY25-Q4,165.751451,435.0,PQ Actualized Price,Existing\r
PKG-1006-GB03-TH-N90-GBP,FY26-Q1,175.473292,469.06,Index Applied on Pre. Quarter Price,Existing\r
PKG-1006-GB03-TH-N90-GBP,FY26-Q2,181.137811,568.63,Index Applied on Pre. Quarter Price,Existing\r
PKG-1006-GB03-TH-N90-GBP,FY26-Q3,181.043559,709.3,Index Applied on Pre. Quarter Price,Existing\r
PKG-1006-GB03-TH-N90-GBP,FY26-Q4,181.66554,431.67,Index Applied on Pre. Quarter Price,Existing\r
PKG-1006-GB03-TH-N90-GBP,FY27-Q1,187.567353,487.57,Index Applied on Pre. Quarter Price,Existing\r
PKG-1006-GB03-TH-N90-GBP,FY27-Q2,188.254531,630.19,Index Applied on Pre. Quarter Price,Existing\r
PKG-1006-GB03-TH-N90-GBP,FY27-Q3,176.729707,671.45,Index Applied on Pre. Quarter Price,Existing\r
PKG-1006-GB03-TH-N90-GBP,FY27-Q4,188.119859,464.62,Index Applied on Pre. Quarter Price,Existing\r
PKG-1006-DE01-TH-N90-EUR,FY25-Q1,164.931269,494.54,Actualized Price,Existing\r
PKG-1006-DE01-TH-N90-EUR,FY25-Q2,167.550725,612.6,Actualized Price,Existing\r
PKG-1006-DE01-TH-N90-EUR,FY25-Q3,167.196267,667.95,Actualized Price,Existing\r
PKG-1006-DE01-TH-N90-EUR,FY25-Q4,174.934965,465.39,PQ Actualized Price,Existing\r
PKG-1006-DE01-TH-N90-EUR,FY26-Q1,172.463671,507.63,Index Applied on Pre. Quarter Price,Existing\r
PKG-1006-DE01-TH-N90-EUR,FY26-Q2,171.695666,657.87,Index Applied on Pre. Quarter Price,Existing\r
PKG-1006-DE01-TH-N90-EUR,FY26-Q3,180.155161,697.76,Index Applied on Pre. Quarter Price,Existing\r
PKG-1006-DE01-TH-N90-EUR,FY26-Q4,172.188652,481.9,Index Applied on Pre. Quarter Price,Existing\r
PKG-1006-DE01-TH-N90-EUR,FY27-Q1,173.21188,524.11,Index Applied on Pre. Quarter Price,Existing\r
PKG-1006-DE01-TH-N90-EUR,FY27-Q2,181.236745,649.79,Index Applied on Pre. Quarter Price,Existing\r
PKG-1006-DE01-TH-N90-EUR,FY27-Q3,174.219694,731.33,Index Applied on Pre. Quarter Price,Existing\r
PKG-1006-DE01-TH-N90-EUR,FY27-Q4,184.788138,511.27,Index Applied on Pre. Quarter Price,Existing\r
PKG-1006-NL02-TH-N60-EUR,FY25-Q1,172.474417,1062.55,Actualized Price,Existing\r
PKG-1006-NL02-TH-N60-EUR,FY25-Q2,175.914544,1394.25,Actualized Price,Existing\r
PKG-1006-NL02-TH-N60-EUR,FY25-Q3,176.244576,1407.52,Actualized Price,Existing\r
PKG-1006-NL02-TH-N60-EUR,FY25-Q4,181.837341,948.03,PQ Actualized Price,Existing\r
PKG-1006-NL02-TH-N60-EUR,FY26-Q1,186.959059,1040.8,Index Applied on Pre. Quarter Price,Existing\r
PKG-1006-NL02-TH-N60-EUR,FY26-Q2,186.537071,1364.0,Index Applied on Pre. Quarter Price,Existing\r
PKG-1006-NL02-TH-N60-EUR,FY26-Q3,196.571796,1558.17,Index Applied on Pre. Quarter Price,Existing\r
PKG-1006-NL02-TH-N60-EUR,FY26-Q4,185.22002,1015.26,Index Applied on Pre. Quarter Price,Existing\r
PKG-1006-NL02-TH-N60-EUR,FY27-Q1,195.278045,1046.91,Index Applied on Pre. Quarter Price,Existing\r
PKG-1006-NL02-TH-N60-EUR,FY27-Q2,197.920758,1512.26,Index Applied on Pre. Quarter Price,Existing\r
PKG-1006-NL02-TH-N60-EUR,FY27-Q3,198.319892,1561.75,Index Applied on Pre. Quarter Price,Existing\r
PKG-1006-NL02-TH-N60-EUR,FY27-Q4,192.133614,969.83,Index Applied on Pre. Quarter Price,Existing\r
PKG-1007-MX06-KG-N60-MXN,FY25-Q1,42.048417,25939.34,Actualized Price,Existing\r
PKG-1007-MX06-KG-N60-MXN,FY25-Q2,41.300015,35627.8,Actualized Price,Existing\r
PKG-1007-MX06-KG-N60-MXN,FY25-Q3,41.092929,39130.97,Actualized Price,Existing\r
PKG-1007-MX06-KG-N60-MXN,FY25-Q4,41.692363,25346.48,PQ Actualized Price,Existing\r
PKG-1007-MX06-KG-N60-MXN,FY26-Q1,41.997658,26380.09,Index Applied on Pre. Quarter Price,Existing\r
PKG-1007-MX06-KG-N60-MXN,FY26-Q2,44.206855,33720.31,Index Applied on Pre. Quarter Price,Existing\r
PKG-1007-MX06-KG-N60-MXN,FY26-Q3,42.218287,35989.44,Index Applied on Pre. Quarter Price,Existing\r
PKG-1007-MX06-KG-N60-MXN,FY26-Q4,41.448054,25963.38,Index Applied on Pre. Quarter Price,Existing\r
PKG-1007-MX06-KG-N60-MXN,FY27-Q1,43.65284,28776.45,Index Applied on Pre. Quarter Price,Existing\r
PKG-1007-MX06-KG-N60-MXN,FY27-Q2,42.708994,37717.68,Index Applied on Pre. Quarter Price,Existing\r
PKG-1007-MX06-KG-N60-MXN,FY27-Q3,41.054023,39106.35,Index Applied on Pre. Quarter Price,Existing\r
PKG-1007-MX06-KG-N60-MXN,FY27-Q4,42.652496,27333.1,Index Applied on Pre. Quarter Price,Existing\r
PKG-1007-NL02-KG-N90-EUR,FY25-Q1,2.10163,41095.22,Actualized Price,Existing\r
PKG-1007-NL02-KG-N90-EUR,FY25-Q2,2.075496,49394.68,Actualized Price,Existing\r
PKG-1007-NL02-KG-N90-EUR,FY25-Q3,2.049479,57794.16,Actualized Price,Existing\r
PKG-1007-NL02-KG-N90-EUR,FY25-Q4,1.983075,36815.21,PQ Actualized Price,Existing\r
PKG-1007-NL02-KG-N90-EUR,FY26-Q1,2.174633,40232.32,Index Applied on Pre. Quarter Price,Existing\r
PKG-1007-NL02-KG-N90-EUR,FY26-Q2,2.076966,57433.93,Index Applied on Pre. Quarter Price,Existing\r
PKG-1007-NL02-KG-N90-EUR,FY26-Q3,2.109997,57441.52,Index Applied on Pre. Quarter Price,Existing\r
PKG-1007-NL02-KG-N90-EUR,FY26-Q4,2.152705,37100.43,Index Applied on Pre. Quarter Price,Existing\r
PKG-1007-NL02-KG-N90-EUR,FY27-Q1,2.085715,42630.88,Index Applied on Pre. Quarter Price,Existing\r
PKG-1007-NL02-KG-N90-EUR,FY27-Q2,2.122597,51861.05,Index Applied on Pre. Quarter Price,Existing\r
PKG-1007-NL02-KG-N90-EUR,FY27-Q3,2.10064,61427.9,Index Applied on Pre. Quarter Price,Existing\r
PKG-1007-NL02-KG-N90-EUR,FY27-Q4,2.086088,37919.43,Index Applied on Pre. Quarter Price,Existing\r
PKG-1007-TR05-KG-N30-TRY,FY25-Q1,65.816298,36685.51,Actualized Price,Existing\r
PKG-1007-TR05-KG-N30-TRY,FY25-Q2,75.857982,50656.18,Actualized Price,Existing\r
PKG-1007-TR05-KG-N30-TRY,FY25-Q3,81.81961,53610.67,Actualized Price,Existing\r
PKG-1007-TR05-KG-N30-TRY,FY25-Q4,83.431917,33571.74,PQ Actualized Price,Existing\r
PKG-1007-TR05-KG-N30-TRY,FY26-Q1,94.073769,37044.67,Index Applied on Pre. Quarter Price,Existing\r
PKG-1007-TR05-KG-N30-TRY,FY26-Q2,96.394031,50420.42,Index Applied on Pre. Quarter Price,Existing\r
PKG-1007-TR05-KG-N30-TRY,FY26-Q3,96.92542,55524.83,Index Applied on Pre. Quarter Price,Existing\r
PKG-1007-TR05-KG-N30-TRY,FY26-Q4,109.00851,37521.14,Index Applied on Pre. Quarter Price,Existing\r
PKG-1007-TR05-KG-N30-TRY,FY27-Q1,111.052744,40970.27,Index Applied on Pre. Quarter Price,Existing\r
PKG-1007-TR05-KG-N30-TRY,FY27-Q2,113.907959,55546.02,Index Applied on Pre. Quarter Price,Existing\r
PKG-1007-TR05-KG-N30-TRY,FY27-Q3,117.531725,61453.01,Index Applied on Pre. Quarter Price,Existing\r
PKG-1007-TR05-KG-N30-TRY,FY27-Q4,123.549065,36788.14,Index Applied on Pre. Quarter Price,Existing\r
PKG-1008-DE01-TH-N60-EUR,FY25-Q1,276.94288,233.44,Actualized Price,Existing\r
PKG-1008-DE01-TH-N60-EUR,FY25-Q2,278.890832,297.41,Actualized Price,Existing\r
PKG-1008-DE01-TH-N60-EUR,FY25-Q3,280.847955,316.92,Actualized Price,Existing\r
PKG-1008-DE01-TH-N60-EUR,FY25-Q4,293.97499,203.95,PQ Actualized Price,Existing\r
PKG-1008-DE01-TH-N60-EUR,FY26-Q1,306.008444,232.69,Index Applied on Pre. Quarter Price,Existing\r
PKG-1008-DE01-TH-N60-EUR,FY26-Q2,298.456189,323.62,Index Applied on Pre. Quarter Price,Existing\r
PKG-1008-DE01-TH-N60-EUR,FY26-Q3,296.449464,347.42,Index Applied on Pre. Quarter Price,Existing\r
PKG-1008-DE01-TH-N60-EUR,FY26-Q4,300.713951,214.88,Index Applied on Pre. Quarter Price,Existing\r
PKG-1008-DE01-TH-N60-EUR,FY27-Q1,321.451905,254.17,Index Applied on Pre. Quarter Price,Existing\r
PKG-1008-DE01-TH-N60-EUR,FY27-Q2,318.109364,331.08,Index Applied on Pre. Quarter Price,Existing\r
PKG-1008-DE01-TH-N60-EUR,FY27-Q3,322.935022,320.49,Index Applied on Pre. Quarter Price,Existing\r
PKG-1008-DE01-TH-N60-EUR,FY27-Q4,320.243364,216.68,Index Applied on Pre. Quarter Price,Existing\r
PKG-1008-TR05-TH-N90-TRY,FY25-Q1,10706.65855,336.31,Actualized Price,Existing\r
PKG-1008-TR05-TH-N90-TRY,FY25-Q2,12411.183312,457.14,Actualized Price,Existing\r
PKG-1008-TR05-TH-N90-TRY,FY25-Q3,13464.741657,495.33,Actualized Price,Existing\r
PKG-1008-TR05-TH-N90-TRY,FY25-Q4,14702.680747,306.25,PQ Actualized Price,Existing\r
PKG-1008-TR05-TH-N90-TRY,FY26-Q1,14727.688048,342.68,Index Applied on Pre. Quarter Price,Existing\r
PKG-1008-TR05-TH-N90-TRY,FY26-Q2,15709.054603,447.71,Index Applied on Pre. Quarter Price,Existing\r
PKG-1008-TR05-TH-N90-TRY,FY26-Q3,16312.011181,0.0,Index Applied on Pre. Quarter Price,Existing\r
PKG-1008-TR05-TH-N90-TRY,FY26-Q4,17410.325709,0.0,Index Applied on Pre. Quarter Price,Existing\r
PKG-1008-TR05-TH-N90-TRY,FY27-Q1,17354.019411,0.0,Index Applied on Pre. Quarter Price,Existing\r
PKG-1008-TR05-TH-N90-TRY,FY27-Q2,18902.828542,0.0,Index Applied on Pre. Quarter Price,Existing\r
PKG-1008-TR05-TH-N90-TRY,FY27-Q3,19071.196192,0.0,Index Applied on Pre. Quarter Price,Existing\r
PKG-1008-TR05-TH-N90-TRY,FY27-Q4,20028.770997,0.0,Index Applied on Pre. Quarter Price,Existing\r
PKG-1009-NL02-TH-N30-EUR,FY25-Q1,6.221077,14010.6,Actualized Price,Existing\r
PKG-1009-NL02-TH-N30-EUR,FY25-Q2,6.209407,18222.12,Actualized Price,Existing\r
PKG-1009-NL02-TH-N30-EUR,FY25-Q3,6.19766,19016.1,Actualized Price,Existing\r
PKG-1009-NL02-TH-N30-EUR,FY25-Q4,6.397645,12067.62,PQ Actualized Price,Existing\r
PKG-1009-NL02-TH-N30-EUR,FY26-Q1,6.251634,13847.7,Index Applied on Pre. Quarter Price,Existing\r
PKG-1009-NL02-TH-N30-EUR,FY26-Q2,6.588109,18771.59,Index Applied on Pre. Quarter Price,Existing\r
PKG-1009-NL02-TH-N30-EUR,FY26-Q3,6.396568,0.0,Index Applied on Pre. Quarter Price,Existing\r
PKG-1009-NL02-TH-N30-EUR,FY26-Q4,6.67842,0.0,Index Applied on Pre. Quarter Price,Existing\r
PKG-1009-NL02-TH-N30-EUR,FY27-Q1,6.658127,0.0,Index Applied on Pre. Quarter Price,Existing\r
PKG-1009-NL02-TH-N30-EUR,FY27-Q2,6.326043,0.0,Index Applied on Pre. Quarter Price,Existing\r
PKG-1009-NL02-TH-N30-EUR,FY27-Q3,6.586011,0.0,Index Applied on Pre. Quarter Price,Existing\r
PKG-1009-NL02-TH-N30-EUR,FY27-Q4,6.882315,0.0,Index Applied on Pre. Quarter Price,Existing\r
PKG-1009-DE01-TH-N90-EUR,FY25-Q1,6.400728,4209.04,Actualized Price,Existing\r
PKG-1009-DE01-TH-N90-EUR,FY25-Q2,6.410964,6105.94,Actualized Price,Existing\r
PKG-1009-DE01-TH-N90-EUR,FY25-Q3,6.421113,6307.39,Actualized Price,Existing\r
PKG-1009-DE01-TH-N90-EUR,FY25-Q4,6.303669,3926.49,PQ Actualized Price,Existing\r
PKG-1009-DE01-TH-N90-EUR,FY26-Q1,6.840038,4363.52,Index Applied on Pre. Quarter Price,Existing\r
PKG-1009-DE01-TH-N90-EUR,FY26-Q2,6.671197,6272.92,Index Applied on Pre. Quarter Price,Existing\r
PKG-1009-DE01-TH-N90-EUR,FY26-Q3,6.662232,6963.52,Index Applied on Pre. Quarter Price,Existing\r
PKG-1009-DE01-TH-N90-EUR,FY26-Q4,6.778835,4222.95,Index Applied on Pre. Quarter Price,Existing\r
PKG-1009-DE01-TH-N90-EUR,FY27-Q1,6.95663,5018.1,Index Applied on Pre. Quarter Price,Existing\r
PKG-1009-DE01-TH-N90-EUR,FY27-Q2,6.845866,5798.11,Index Applied on Pre. Quarter Price,Existing\r
PKG-1009-DE01-TH-N90-EUR,FY27-Q3,6.925717,6873.45,Index Applied on Pre. Quarter Price,Existing\r
PKG-1009-DE01-TH-N90-EUR,FY27-Q4,7.124643,4345.61,Index Applied on Pre. Quarter Price,Existing\r
PKG-1009-PL04-TH-N30-PLN,FY25-Q1,27.488626,6711.7,Actualized Price,Existing\r
PKG-1009-PL04-TH-N30-PLN,FY25-Q2,26.999709,7675.82,Actualized Price,Existing\r
PKG-1009-PL04-TH-N30-PLN,FY25-Q3,26.976773,9216.51,Actualized Price,Existing\r
PKG-1009-PL04-TH-N30-PLN,FY25-Q4,26.581525,5765.94,PQ Actualized Price,Existing\r
PKG-1009-PL04-TH-N30-PLN,FY26-Q1,27.114387,6077.4,Index Applied on Pre. Quarter Price,Existing\r
PKG-1009-PL04-TH-N30-PLN,FY26-Q2,27.859748,8451.67,Index Applied on Pre. Quarter Price,Existing\r
PKG-1009-PL04-TH-N30-PLN,FY26-Q3,28.479109,8982.9,Index Applied on Pre. Quarter Price,Existing\r
PKG-1009-PL04-TH-N30-PLN,FY26-Q4,27.171627,6317.05,Index Applied on Pre. Quarter Price,Existing\r
PKG-1009-PL04-TH-N30-PLN,FY27-Q1,28.543142,6751.88,Index Applied on Pre. Quarter Price,Existing\r
PKG-1009-PL04-TH-N30-PLN,FY27-Q2,28.054977,9022.15,Index Applied on Pre. Quarter Price,Existing\r
PKG-1009-PL04-TH-N30-PLN,FY27-Q3,27.32815,9122.98,Index Applied on Pre. Quarter Price,Existing\r
PKG-1009-PL04-TH-N30-PLN,FY27-Q4,27.890981,6453.34,Index Applied on Pre. Quarter Price,Existing\r
PKG-1009-TR05-TH-N90-TRY,FY25-Q1,218.488453,9001.45,Actualized Price,Existing\r
PKG-1009-TR05-TH-N90-TRY,FY25-Q2,252.939651,11058.46,Actualized Price,Existing\r
PKG-1009-TR05-TH-N90-TRY,FY25-Q3,274.050714,12124.2,Actualized Price,Existing\r
PKG-1009-TR05-TH-N90-TRY,FY25-Q4,294.28725,8138.96,PQ Actualized Price,Existing\r
PKG-1009-TR05-TH-N90-TRY,FY26-Q1,315.60942,8688.98,Index Applied on Pre. Quarter Price,Existing\r
PKG-1009-TR05-TH-N90-TRY,FY26-Q2,323.47272,12205.92,Index Applied on Pre. Quarter Price,Existing\r
PKG-1009-TR05-TH-N90-TRY,FY26-Q3,346.235453,13074.22,Index Applied on Pre. Quarter Price,Existing\r
PKG-1009-TR05-TH-N90-TRY,FY26-Q4,350.013893,7922.7,Index Applied on Pre. Quarter Price,Existing\r
PKG-1009-TR05-TH-N90-TRY,FY27-Q1,362.847381,9070.37,Index Applied on Pre. Quarter Price,Existing\r
PKG-1009-TR05-TH-N90-TRY,FY27-Q2,386.308191,11168.57,Index Applied on Pre. Quarter Price,Existing\r
PKG-1009-TR05-TH-N90-TRY,FY27-Q3,384.806132,13214.44,Index Applied on Pre. Quarter Price,Existing\r
PKG-1009-TR05-TH-N90-TRY,FY27-Q4,408.428599,8566.93,Index Applied on Pre. Quarter Price,Existing\r
PKG-1010-PL04-EA-N30-PLN,FY25-Q1,6.189466,27909.99,Actualized Price,Existing\r
PKG-1010-PL04-EA-N30-PLN,FY25-Q2,6.161417,39383.36,Actualized Price,Existing\r
PKG-1010-PL04-EA-N30-PLN,FY25-Q3,6.239359,43261.08,Actualized Price,Existing\r
PKG-1010-PL04-EA-N30-PLN,FY25-Q4,6.393557,26530.62,PQ Actualized Price,Existing\r
PKG-1010-PL04-EA-N30-PLN,FY26-Q1,6.577819,29688.83,Pre. Quarter Price,Existing\r
PKG-1010-PL04-EA-N30-PLN,FY26-Q2,6.532394,37552.56,Pre. Quarter Price,Existing\r
PKG-1010-PL04-EA-N30-PLN,FY26-Q3,6.33349,40526.08,Pre. Quarter Price,Existing\r
PKG-1010-PL04-EA-N30-PLN,FY26-Q4,6.48261,27940.21,Pre. Quarter Price,Existing\r
PKG-1010-PL04-EA-N30-PLN,FY27-Q1,6.599039,29787.27,Pre. Quarter Price,Existing\r
PKG-1010-PL04-EA-N30-PLN,FY27-Q2,6.889579,38684.85,Pre. Quarter Price,Existing\r
PKG-1010-PL04-EA-N30-PLN,FY27-Q3,6.707486,45788.38,Pre. Quarter Price,Existing\r
PKG-1010-PL04-EA-N30-PLN,FY27-Q4,6.517077,28900.76,Pre. Quarter Price,Existing\r
PKG-1010-GB03-EA-N30-GBP,FY25-Q1,1.445549,26242.54,Actualized Price,Existing\r
PKG-1010-GB03-EA-N30-GBP,FY25-Q2,1.465995,33068.75,Actualized Price,Existing\r
PKG-1010-GB03-EA-N30-GBP,FY25-Q3,1.499655,35776.82,Actualized Price,Existing\r
PKG-1010-GB03-EA-N30-GBP,FY25-Q4,1.512025,23447.82,PQ Actualized Price,Existing\r
PKG-1010-GB03-EA-N30-GBP,FY26-Q1,1.605846,26177.08,Pre. Quarter Price,Existing\r
PKG-1010-GB03-EA-N30-GBP,FY26-Q2,1.518058,34832.17,Pre. Quarter Price,Existing\r
PKG-1010-GB03-EA-N30-GBP,FY26-Q3,1.634637,36755.23,Pre. Quarter Price,Existing\r
PKG-1010-GB03-EA-N30-GBP,FY26-Q4,1.553625,24198.47,Pre. Quarter Price,Existing\r
PKG-1010-GB03-EA-N30-GBP,FY27-Q1,1.637831,26635.32,Pre. Quarter Price,Existing\r
PKG-1010-GB03-EA-N30-GBP,FY27-Q2,1.645176,34193.73,Pre. Quarter Price,Existing\r
PKG-1010-GB03-EA-N30-GBP,FY27-Q3,1.600382,38482.45,Pre. Quarter Price,Existing\r
PKG-1010-GB03-EA-N30-GBP,FY27-Q4,1.680124,24810.54,Pre. Quarter Price,Existing\r
PKG-1010-MX06-EA-N60-MXN,FY25-Q1,32.935109,12484.63,Actualized Price,Existing\r
PKG-1010-MX06-EA-N60-MXN,FY25-Q2,32.927508,17168.64,Actualized Price,Existing\r
PKG-1010-MX06-EA-N60-MXN,FY25-Q3,33.351799,18980.5,Actualized Price,Existing\r
PKG-1010-MX06-EA-N60-MXN,FY25-Q4,33.668511,11042.11,PQ Actualized Price,Existing\r
PKG-1010-MX06-EA-N60-MXN,FY26-Q1,34.160724,12489.51,Pre. Quarter Price,Existing\r
PKG-1010-MX06-EA-N60-MXN,FY26-Q2,34.256738,17686.27,Pre. Quarter Price,Existing\r
PKG-1010-MX06-EA-N60-MXN,FY26-Q3,34.279471,17052.05,Pre. Quarter Price,Existing\r
PKG-1010-MX06-EA-N60-MXN,FY26-Q4,35.845522,11309.01,Pre. Quarter Price,Existing\r
PKG-1010-MX06-EA-N60-MXN,FY27-Q1,36.23702,12694.9,Pre. Quarter Price,Existing\r
PKG-1010-MX06-EA-N60-MXN,FY27-Q2,36.268037,17823.13,Pre. Quarter Price,Existing\r
PKG-1010-MX06-EA-N60-MXN,FY27-Q3,36.825496,20012.39,Pre. Quarter Price,Existing\r
PKG-1010-MX06-EA-N60-MXN,FY27-Q4,36.209531,13167.66,Pre. Quarter Price,Existing\r
ING-2001-TR05-KG-N90-TRY,FY25-Q1,22.021072,1422009.29,Actualized Price,Existing\r
ING-2001-TR05-KG-N90-TRY,FY25-Q2,24.238411,1870695.65,Actualized Price,Existing\r
ING-2001-TR05-KG-N90-TRY,FY25-Q3,24.79979,2039093.35,Actualized Price,Existing\r
ING-2001-TR05-KG-N90-TRY,FY25-Q4,25.822957,1243310.59,PQ Actualized Price,Existing\r
ING-2001-TR05-KG-N90-TRY,FY26-Q1,25.916801,1378379.5,Index Applied on Pre. Quarter Price,Existing\r
ING-2001-TR05-KG-N90-TRY,FY26-Q2,28.083395,2005241.09,Index Applied on Pre. Quarter Price,Existing\r
ING-2001-TR05-KG-N90-TRY,FY26-Q3,29.305653,1942438.67,Index Applied on Pre. Quarter Price,Existing\r
ING-2001-TR05-KG-N90-TRY,FY26-Q4,30.006267,1399540.86,Index Applied on Pre. Quarter Price,Existing\r
ING-2001-TR05-KG-N90-TRY,FY27-Q1,31.339763,1475524.07,Index Applied on Pre. Quarter Price,Existing\r
ING-2001-TR05-KG-N90-TRY,FY27-Q2,32.741003,1852953.38,Index Applied on Pre. Quarter Price,Existing\r
ING-2001-TR05-KG-N90-TRY,FY27-Q3,35.081381,2266458.7,Index Applied on Pre. Quarter Price,Existing\r
ING-2001-TR05-KG-N90-TRY,FY27-Q4,35.966313,1406490.84,Index Applied on Pre. Quarter Price,Existing\r
ING-2001-NL02-KG-N60-EUR,FY25-Q1,0.566242,546630.01,Actualized Price,Existing\r
ING-2001-NL02-KG-N60-EUR,FY25-Q2,0.542325,739984.16,Actualized Price,Existing\r
ING-2001-NL02-KG-N60-EUR,FY25-Q3,0.515896,837420.89,Actualized Price,Existing\r
ING-2001-NL02-KG-N60-EUR,FY25-Q4,0.509385,540314.57,PQ Actualized Price,Existing\r
ING-2001-NL02-KG-N60-EUR,FY26-Q1,0.493182,596022.45,Index Applied on Pre. Quarter Price,Existing\r
ING-2001-NL02-KG-N60-EUR,FY26-Q2,0.513835,800953.11,Index Applied on Pre. Quarter Price,Existing\r
ING-2001-NL02-KG-N60-EUR,FY26-Q3,0.533483,815609.38,Index Applied on Pre. Quarter Price,Existing\r
ING-2001-NL02-KG-N60-EUR,FY26-Q4,0.545799,525699.89,Index Applied on Pre. Quarter Price,Existing\r
ING-2001-NL02-KG-N60-EUR,FY27-Q1,0.560903,616748.96,Index Applied on Pre. Quarter Price,Existing\r
ING-2001-NL02-KG-N60-EUR,FY27-Q2,0.566945,816874.89,Index Applied on Pre. Quarter Price,Existing\r
ING-2001-NL02-KG-N60-EUR,FY27-Q3,0.59525,920287.67,Index Applied on Pre. Quarter Price,Existing\r
ING-2001-NL02-KG-N60-EUR,FY27-Q4,0.611496,572725.65,Index Applied on Pre. Quarter Price,Existing\r
ING-2001-NL02-KG-N90-EUR,FY25-Q1,0.600768,737537.67,Actualized Price,Existing\r
ING-2001-NL02-KG-N90-EUR,FY25-Q2,0.567809,914521.68,Actualized Price,Existing\r
ING-2001-NL02-KG-N90-EUR,FY25-Q3,0.533019,1069315.65,Actualized Price,Existing\r
ING-2001-NL02-KG-N90-EUR,FY25-Q4,0.511091,651562.36,PQ Actualized Price,Existing\r
ING-2001-NL02-KG-N90-EUR,FY26-Q1,0.495712,747964.41,Index Applied on Pre. Quarter Price,Existing\r
ING-2001-NL02-KG-N90-EUR,FY26-Q2,0.51084,946570.62,Index Applied on Pre. Quarter Price,Existing\r
ING-2001-NL02-KG-N90-EUR,FY26-Q3,0.540163,1085622.36,Index Applied on Pre. Quarter Price,Existing\r
ING-2001-NL02-KG-N90-EUR,FY26-Q4,0.541934,654926.79,Index Applied on Pre. Quarter Price,Existing\r
ING-2001-NL02-KG-N90-EUR,FY27-Q1,0.539935,763568.47,Index Applied on Pre. Quarter Price,Existing\r
ING-2001-NL02-KG-N90-EUR,FY27-Q2,0.535931,939966.89,Index Applied on Pre. Quarter Price,Existing\r
ING-2001-NL02-KG-N90-EUR,FY27-Q3,0.55501,1071713.42,Index Applied on Pre. Quarter Price,Existing\r
ING-2001-NL02-KG-N90-EUR,FY27-Q4,0.534349,671168.38,Index Applied on Pre. Quarter Price,Existing\r
ING-2001-DE01-KG-N60-EUR,FY25-Q1,0.67619,910481.4,Actualized Price,Existing\r
ING-2001-DE01-KG-N60-EUR,FY25-Q2,0.641325,1135384.96,Actualized Price,Existing\r
ING-2001-DE01-KG-N60-EUR,FY25-Q3,0.604134,1160455.97,Actualized Price,Existing\r
ING-2001-DE01-KG-N60-EUR,FY25-Q4,0.613386,746979.46,PQ Actualized Price,Existing\r
ING-2001-DE01-KG-N60-EUR,FY26-Q1,0.564997,829351.02,Index Applied on Pre. Quarter Price,Existing\r
ING-2001-DE01-KG-N60-EUR,FY26-Q2,0.58656,1172593.0,Index Applied on Pre. Quarter Price,Existing\r
ING-2001-DE01-KG-N60-EUR,FY26-Q3,0.63065,1217717.97,Index Applied on Pre. Quarter Price,Existing\r
ING-2001-DE01-KG-N60-EUR,FY26-Q4,0.6204,774511.81,Index Applied on Pre. Quarter Price,Existing\r
ING-2001-DE01-KG-N60-EUR,FY27-Q1,0.636926,858365.36,Index Applied on Pre. Quarter Price,Existing\r
ING-2001-DE01-KG-N60-EUR,FY27-Q2,0.632919,1184132.78,Index Applied on Pre. Quarter Price,Existing\r
ING-2001-DE01-KG-N60-EUR,FY27-Q3,0.635102,1313312.25,Index Applied on Pre. Quarter Price,Existing\r
ING-2001-DE01-KG-N60-EUR,FY27-Q4,0.656747,826771.57,Index Applied on Pre. Quarter Price,Existing\r
ING-2001-DE01-KG-N90-EUR,FY25-Q1,0.571156,324883.48,Actualized Price,Existing\r
ING-2001-DE01-KG-N90-EUR,FY25-Q2,0.540398,399878.62,Actualized Price,Existing\r
ING-2001-DE01-KG-N90-EUR,FY25-Q3,0.50783,483194.35,Actualized Price,Existing\r
ING-2001-DE01-KG-N90-EUR,FY25-Q4,0.502969,315653.75,PQ Actualized Price,Existing\r
ING-2001-DE01-KG-N90-EUR,FY26-Q1,0.499812,336260.24,Index Applied on Pre. Quarter Price,Existing\r
ING-2001-DE01-KG-N90-EUR,FY26-Q2,0.514542,459508.94,Index Applied on Pre. Quarter Price,Existing\r
ING-2001-DE01-KG-N90-EUR,FY26-Q3,0.489782,501039.46,Index Applied on Pre. Quarter Price,Existing\r
ING-2001-DE01-KG-N90-EUR,FY26-Q4,0.522064,326244.56,Index Applied on Pre. Quarter Price,Existing\r
ING-2001-DE01-KG-N90-EUR,FY27-Q1,0.538829,350606.48,Index Applied on Pre. Quarter Price,Existing\r
ING-2001-DE01-KG-N90-EUR,FY27-Q2,0.506649,441404.77,Index Applied on Pre. Quarter Price,Existing\r
ING-2001-DE01-KG-N90-EUR,FY27-Q3,0.543958,511090.26,Index Applied on Pre. Quarter Price,Existing\r
ING-2001-DE01-KG-N90-EUR,FY27-Q4,0.537955,334933.54,Index Applied on Pre. Quarter Price,Existing\r
ING-2001-GB03-KG-N90-GBP,FY25-Q1,0.538512,1378895.94,Actualized Price,Existing\r
ING-2001-GB03-KG-N90-GBP,FY25-Q2,0.518399,1990702.47,Actualized Price,Existing\r
ING-2001-GB03-KG-N90-GBP,FY25-Q3,0.499963,2117861.14,Actualized Price,Existing\r
ING-2001-GB03-KG-N90-GBP,FY25-Q4,0.491442,1277350.98,PQ Actualized Price,Existing\r
ING-2001-GB03-KG-N90-GBP,FY26-Q1,0.495397,1560363.77,Index Applied on Pre. Quarter Price,Existing\r
ING-2001-GB03-KG-N90-GBP,FY26-Q2,0.49068,1894386.53,Index Applied on Pre. Quarter Price,Existing\r
ING-2001-GB03-KG-N90-GBP,FY26-Q3,0.51573,2257806.39,Index Applied on Pre. Quarter Price,Existing\r
ING-2001-GB03-KG-N90-GBP,FY26-Q4,0.524634,1453644.78,Index Applied on Pre. Quarter Price,Existing\r
ING-2001-GB03-KG-N90-GBP,FY27-Q1,0.551404,1628152.53,Index Applied on Pre. Quarter Price,Existing\r
ING-2001-GB03-KG-N90-GBP,FY27-Q2,0.534595,1942525.32,Index Applied on Pre. Quarter Price,Existing\r
ING-2001-GB03-KG-N90-GBP,FY27-Q3,0.58278,2159884.61,Index Applied on Pre. Quarter Price,Existing\r
ING-2001-GB03-KG-N90-GBP,FY27-Q4,0.569589,1504587.0,Index Applied on Pre. Quarter Price,Existing\r
ING-2002-GB03-KG-N90-GBP,FY25-Q1,0.485252,754899.23,Actualized Price,Existing\r
ING-2002-GB03-KG-N90-GBP,FY25-Q2,0.475264,896515.88,Actualized Price,Existing\r
ING-2002-GB03-KG-N90-GBP,FY25-Q3,0.472799,1004553.31,Actualized Price,Existing\r
ING-2002-GB03-KG-N90-GBP,FY25-Q4,0.48397,669918.86,PQ Actualized Price,Existing\r
ING-2002-GB03-KG-N90-GBP,FY26-Q1,0.49418,812127.3,Index Applied on Pre. Quarter Price,Existing\r
ING-2002-GB03-KG-N90-GBP,FY26-Q2,0.489807,1016621.5,Index Applied on Pre. Quarter Price,Existing\r
ING-2002-GB03-KG-N90-GBP,FY26-Q3,0.512574,1097193.99,Index Applied on Pre. Quarter Price,Existing\r
ING-2002-GB03-KG-N90-GBP,FY26-Q4,0.50202,741913.62,Index Applied on Pre. Quarter Price,Existing\r
ING-2002-GB03-KG-N90-GBP,FY27-Q1,0.545778,791600.57,Index Applied on Pre. Quarter Price,Existing\r
ING-2002-GB03-KG-N90-GBP,FY27-Q2,0.525266,1018996.32,Index Applied on Pre. Quarter Price,Existing\r
ING-2002-GB03-KG-N90-GBP,FY27-Q3,0.517624,1139983.17,Index Applied on Pre. Quarter Price,Existing\r
ING-2002-GB03-KG-N90-GBP,FY27-Q4,0.541588,748017.31,Index Applied on Pre. Quarter Price,Existing\r
ING-2002-TR05-KG-N60-TRY,FY25-Q1,19.814678,318285.0,Actualized Price,Existing\r
ING-2002-TR05-KG-N60-TRY,FY25-Q2,22.548799,464678.76,Actualized Price,Existing\r
ING-2002-TR05-KG-N60-TRY,FY25-Q3,24.182894,510469.51,Actualized Price,Existing\r
ING-2002-TR05-KG-N60-TRY,FY25-Q4,26.90755,316501.58,PQ Actualized Price,Existing\r
ING-2002-TR05-KG-N60-TRY,FY26-Q1,29.477174,351058.03,Index Applied on Pre. Quarter Price,Existing\r
ING-2002-TR05-KG-N60-TRY,FY26-Q2,29.595128,463506.67,Index Applied on Pre. Quarter Price,Existing\r
ING-2002-TR05-KG-N60-TRY,FY26-Q3,31.198532,515345.45,Index Applied on Pre. Quarter Price,Existing\r
ING-2002-TR05-KG-N60-TRY,FY26-Q4,33.549536,344578.6,Index Applied on Pre. Quarter Price,Existing\r
ING-2002-TR05-KG-N60-TRY,FY27-Q1,35.437168,336879.89,Index Applied on Pre. Quarter Price,Existing\r
ING-2002-TR05-KG-N60-TRY,FY27-Q2,37.422583,474511.86,Index Applied on Pre. Quarter Price,Existing\r
ING-2002-TR05-KG-N60-TRY,FY27-Q3,39.354278,507886.1,Index Applied on Pre. Quarter Price,Existing\r
ING-2002-TR05-KG-N60-TRY,FY27-Q4,41.503289,351537.68,Index Applied on Pre. Quarter Price,Existing\r
ING-2002-TR05-KG-N90-TRY,FY25-Q1,21.774633,194939.06,Actualized Price,Existing\r
ING-2002-TR05-KG-N90-TRY,FY25-Q2,24.838416,269654.08,Actualized Price,Existing\r
ING-2002-TR05-KG-N90-TRY,FY25-Q3,26.702099,295364.77,Actualized Price,Existing\r
ING-2002-TR05-KG-N90-TRY,FY25-Q4,29.288192,175474.19,PQ Actualized Price,Existing\r
ING-2002-TR05-KG-N90-TRY,FY26-Q1,32.585311,193296.38,Index Applied on Pre. Quarter Price,Existing\r
ING-2002-TR05-KG-N90-TRY,FY26-Q2,33.34152,261015.55,Index Applied on Pre. Quarter Price,Existing\r
ING-2002-TR05-KG-N90-TRY,FY26-Q3,35.301268,270754.88,Index Applied on Pre. Quarter Price,Existing\r
ING-2002-TR05-KG-N90-TRY,FY26-Q4,37.438454,188207.76,Index Applied on Pre. Quarter Price,Existing\r
ING-2002-TR05-KG-N90-TRY,FY27-Q1,38.460572,203093.81,Index Applied on Pre. Quarter Price,Existing\r
ING-2002-TR05-KG-N90-TRY,FY27-Q2,43.337042,266106.82,Index Applied on Pre. Quarter Price,Existing\r
ING-2002-TR05-KG-N90-TRY,FY27-Q3,45.635217,306708.12,Index Applied on Pre. Quarter Price,Existing\r
ING-2002-TR05-KG-N90-TRY,FY27-Q4,45.661236,196799.5,Index Applied on Pre. Quarter Price,Existing\r
ING-2002-NL02-KG-N90-EUR,FY25-Q1,0.615654,303760.27,Actualized Price,Existing\r
ING-2002-NL02-KG-N90-EUR,FY25-Q2,0.59505,368382.33,Actualized Price,Existing\r
ING-2002-NL02-KG-N90-EUR,FY25-Q3,0.579144,408741.81,Actualized Price,Existing\r
ING-2002-NL02-KG-N90-EUR,FY25-Q4,0.580573,268228.82,PQ Actualized Price,Existing\r
ING-2002-NL02-KG-N90-EUR,FY26-Q1,0.618662,282451.01,Index Applied on Pre. Quarter Price,Existing\r
ING-2002-NL02-KG-N90-EUR,FY26-Q2,0.60645,383065.02,Index Applied on Pre. Quarter Price,Existing\r
ING-2002-NL02-KG-N90-EUR,FY26-Q3,0.623885,427718.07,Index Applied on Pre. Quarter Price,Existing\r
ING-2002-NL02-KG-N90-EUR,FY26-Q4,0.595892,289218.55,Index Applied on Pre. Quarter Price,Existing\r
ING-2002-NL02-KG-N90-EUR,FY27-Q1,0.616042,328161.16,Index Applied on Pre. Quarter Price,Existing\r
ING-2002-NL02-KG-N90-EUR,FY27-Q2,0.62246,388249.44,Index Applied on Pre. Quarter Price,Existing\r
ING-2002-NL02-KG-N90-EUR,FY27-Q3,0.642512,426316.19,Index Applied on Pre. Quarter Price,Existing\r
ING-2002-NL02-KG-N90-EUR,FY27-Q4,0.61371,295491.35,Index Applied on Pre. Quarter Price,Existing\r
ING-2003-NL02-KG-N60-EUR,FY25-Q1,3.287002,65188.81,Actualized Price,Existing\r
ING-2003-NL02-KG-N60-EUR,FY25-Q2,2.546178,86296.38,Actualized Price,Existing\r
ING-2003-NL02-KG-N60-EUR,FY25-Q3,2.204886,84417.84,Actualized Price,Existing\r
ING-2003-NL02-KG-N60-EUR,FY25-Q4,2.124735,56828.88,PQ Actualized Price,Existing\r
ING-2003-NL02-KG-N60-EUR,FY26-Q1,2.119458,62084.5,Index Applied on Pre. Quarter Price,Existing\r
ING-2003-NL02-KG-N60-EUR,FY26-Q2,2.013471,81443.4,Index Applied on Pre. Quarter Price,Existing\r
ING-2003-NL02-KG-N60-EUR,FY26-Q3,1.94948,91049.88,Index Applied on Pre. Quarter Price,Existing\r
ING-2003-NL02-KG-N60-EUR,FY26-Q4,2.040929,56627.43,Index Applied on Pre. Quarter Price,Existing\r
ING-2003-NL02-KG-N60-EUR,FY27-Q1,2.053882,64814.15,Index Applied on Pre. Quarter Price,Existing\r
ING-2003-NL02-KG-N60-EUR,FY27-Q2,2.19009,92793.17,Index Applied on Pre. Quarter Price,Existing\r
ING-2003-NL02-KG-N60-EUR,FY27-Q3,2.191772,100073.49,Index Applied on Pre. Quarter Price,Existing\r
ING-2003-NL02-KG-N60-EUR,FY27-Q4,2.277207,60431.98,Index Applied on Pre. Quarter Price,Existing\r
ING-2003-TR05-KG-N60-USD,FY25-Q1,3.118286,100208.14,Actualized Price,Existing\r
ING-2003-TR05-KG-N60-USD,FY25-Q2,2.531185,144878.51,Actualized Price,Existing\r
ING-2003-TR05-KG-N60-USD,FY25-Q3,2.274779,147313.73,Actualized Price,Existing\r
ING-2003-TR05-KG-N60-USD,FY25-Q4,2.195269,102477.39,PQ Actualized Price,Existing\r
ING-2003-TR05-KG-N60-USD,FY26-Q1,2.245475,109640.74,Index Applied on Pre. Quarter Price,Existing\r
ING-2003-TR05-KG-N60-USD,FY26-Q2,2.157114,140948.32,Index Applied on Pre. Quarter Price,Existing\r
ING-2003-TR05-KG-N60-USD,FY26-Q3,2.09787,159336.69,Index Applied on Pre. Quarter Price,Existing\r
ING-2003-TR05-KG-N60-USD,FY26-Q4,2.07246,95491.31,Index Applied on Pre. Quarter Price,Existing\r
ING-2003-TR05-KG-N60-USD,FY27-Q1,2.264337,118426.07,Index Applied on Pre. Quarter Price,Existing\r
ING-2003-TR05-KG-N60-USD,FY27-Q2,2.299385,141525.15,Index Applied on Pre. Quarter Price,Existing\r
ING-2003-TR05-KG-N60-USD,FY27-Q3,2.239391,155917.67,Index Applied on Pre. Quarter Price,Existing\r
ING-2003-TR05-KG-N60-USD,FY27-Q4,2.243187,105930.79,Index Applied on Pre. Quarter Price,Existing\r
ING-2004-PL04-KG-N30-PLN,FY25-Q1,7.020085,42317.53,Actualized Price,Existing\r
ING-2004-PL04-KG-N30-PLN,FY25-Q2,6.928148,57459.36,Actualized Price,Existing\r
ING-2004-PL04-KG-N30-PLN,FY25-Q3,6.955428,63153.58,Actualized Price,Existing\r
ING-2004-PL04-KG-N30-PLN,FY25-Q4,7.230096,40768.64,PQ Actualized Price,Existing\r
ING-2004-PL04-KG-N30-PLN,FY26-Q1,6.886595,44610.81,Pre. Quarter Price,Existing\r
ING-2004-PL04-KG-N30-PLN,FY26-Q2,7.131309,58397.26,Pre. Quarter Price,Existing\r
ING-2004-PL04-KG-N30-PLN,FY26-Q3,7.278725,65600.24,Pre. Quarter Price,Existing\r
ING-2004-PL04-KG-N30-PLN,FY26-Q4,6.90132,39446.73,Pre. Quarter Price,Existing\r
ING-2004-PL04-KG-N30-PLN,FY27-Q1,7.047387,47991.2,Pre. Quarter Price,Existing\r
ING-2004-PL04-KG-N30-PLN,FY27-Q2,6.85255,59089.81,Pre. Quarter Price,Existing\r
ING-2004-PL04-KG-N30-PLN,FY27-Q3,6.777046,62370.14,Pre. Quarter Price,Existing\r
ING-2004-PL04-KG-N30-PLN,FY27-Q4,6.889579,45597.36,Pre. Quarter Price,Existing\r
ING-2004-GB03-KG-N90-GBP,FY25-Q1,1.236594,93943.71,Actualized Price,Existing\r
ING-2004-GB03-KG-N90-GBP,FY25-Q2,1.258082,121342.19,Actualized Price,Existing\r
ING-2004-GB03-KG-N90-GBP,FY25-Q3,1.291072,132186.29,Actualized Price,Existing\r
ING-2004-GB03-KG-N90-GBP,FY25-Q4,1.323778,90588.21,PQ Actualized Price,Existing\r
ING-2004-GB03-KG-N90-GBP,FY26-Q1,1.406577,89096.76,Pre. Quarter Price,Existing\r
ING-2004-GB03-KG-N90-GBP,FY26-Q2,1.347359,117562.62,Pre. Quarter Price,Existing\r
ING-2004-GB03-KG-N90-GBP,FY26-Q3,1.356362,126552.37,Pre. Quarter Price,Existing\r
ING-2004-GB03-KG-N90-GBP,FY26-Q4,1.370466,94048.33,Pre. Quarter Price,Existing\r
ING-2004-GB03-KG-N90-GBP,FY27-Q1,1.372219,97187.96,Pre. Quarter Price,Existing\r
ING-2004-GB03-KG-N90-GBP,FY27-Q2,1.450693,119554.45,Pre. Quarter Price,Existing\r
ING-2004-GB03-KG-N90-GBP,FY27-Q3,1.443501,143872.27,Pre. Quarter Price,Existing\r
ING-2004-GB03-KG-N90-GBP,FY27-Q4,1.455873,92329.72,Pre. Quarter Price,Existing\r
ING-2004-NL02-KG-N60-EUR,FY25-Q1,1.692464,25603.08,Actualized Price,Existing\r
ING-2004-NL02-KG-N60-EUR,FY25-Q2,1.712107,31222.26,Actualized Price,Existing\r
ING-2004-NL02-KG-N60-EUR,FY25-Q3,1.731979,34827.6,Actualized Price,Existing\r
ING-2004-NL02-KG-N60-EUR,FY25-Q4,1.798681,25461.16,PQ Actualized Price,Existing\r
ING-2004-NL02-KG-N60-EUR,FY26-Q1,1.795189,27114.45,Pre. Quarter Price,Existing\r
ING-2004-NL02-KG-N60-EUR,FY26-Q2,1.875594,32436.1,Pre. Quarter Price,Existing\r
ING-2004-NL02-KG-N60-EUR,FY26-Q3,1.892587,38552.46,Pre. Quarter Price,Existing\r
ING-2004-NL02-KG-N60-EUR,FY26-Q4,1.963032,25924.91,Pre. Quarter Price,Existing\r
ING-2004-NL02-KG-N60-EUR,FY27-Q1,1.934254,26427.57,Pre. Quarter Price,Existing\r
ING-2004-NL02-KG-N60-EUR,FY27-Q2,1.870677,34083.79,Pre. Quarter Price,Existing\r
ING-2004-NL02-KG-N60-EUR,FY27-Q3,1.915132,36292.45,Pre. Quarter Price,Existing\r
ING-2004-NL02-KG-N60-EUR,FY27-Q4,2.019741,23520.22,Pre. Quarter Price,Existing\r
ING-2004-DE01-KG-N60-EUR,FY25-Q1,1.639272,33322.5,Actualized Price,Existing\r
ING-2004-DE01-KG-N60-EUR,FY25-Q2,1.651425,49375.66,Actualized Price,Existing\r
ING-2004-DE01-KG-N60-EUR,FY25-Q3,1.663668,49234.0,Actualized Price,Existing\r
ING-2004-DE01-KG-N60-EUR,FY25-Q4,1.672812,30881.53,PQ Actualized Price,Existing\r
ING-2004-DE01-KG-N60-EUR,FY26-Q1,1.780668,35033.28,Pre. Quarter Price,Existing\r
ING-2004-DE01-KG-N60-EUR,FY26-Q2,1.805886,47476.97,Pre. Quarter Price,Existing\r
ING-2004-DE01-KG-N60-EUR,FY26-Q3,1.828091,51626.64,Pre. Quarter Price,Existing\r
ING-2004-DE01-KG-N60-EUR,FY26-Q4,1.804491,36138.7,Pre. Quarter Price,Existing\r
ING-2004-DE01-KG-N60-EUR,FY27-Q1,1.773683,36115.21,Pre. Quarter Price,Existing\r
ING-2004-DE01-KG-N60-EUR,FY27-Q2,1.823286,49883.53,Pre. Quarter Price,Existing\r
ING-2004-DE01-KG-N60-EUR,FY27-Q3,1.850772,56759.77,Pre. Quarter Price,Existing\r
ING-2004-DE01-KG-N60-EUR,FY27-Q4,1.857782,33119.91,Pre. Quarter Price,Existing\r
ING-2005-MX06-KG-N90-MXN,FY25-Q1,29.473195,44028.85,Actualized Price,Existing\r
ING-2005-MX06-KG-N90-MXN,FY25-Q2,29.411225,50165.71,Actualized Price,Existing\r
ING-2005-MX06-KG-N90-MXN,FY25-Q3,29.734432,60694.43,Actualized Price,Existing\r
ING-2005-MX06-KG-N90-MXN,FY25-Q4,29.173374,40228.02,PQ Actualized Price,Existing\r
ING-2005-MX06-KG-N90-MXN,FY26-Q1,30.423343,39545.8,Pre. Quarter Price,Existing\r
ING-2005-MX06-KG-N90-MXN,FY26-Q2,31.872846,55200.08,Pre. Quarter Price,Existing\r
ING-2005-MX06-KG-N90-MXN,FY26-Q3,30.06408,60850.12,Pre. Quarter Price,Existing\r
ING-2005-MX06-KG-N90-MXN,FY26-Q4,30.701572,37799.41,Pre. Quarter Price,Existing\r
ING-2005-MX06-KG-N90-MXN,FY27-Q1,30.046633,45753.88,Pre. Quarter Price,Existing\r
ING-2005-MX06-KG-N90-MXN,FY27-Q2,32.495812,53376.82,Pre. Quarter Price,Existing\r
ING-2005-MX06-KG-N90-MXN,FY27-Q3,30.696322,65159.39,Pre. Quarter Price,Existing\r
ING-2005-MX06-KG-N90-MXN,FY27-Q4,32.204754,38823.63,Pre. Quarter Price,Existing\r
ING-2005-GB03-KG-N60-GBP,FY25-Q1,1.203921,24889.67,Actualized Price,Existing\r
ING-2005-GB03-KG-N60-GBP,FY25-Q2,1.226372,34680.05,Actualized Price,Existing\r
ING-2005-GB03-KG-N60-GBP,FY25-Q3,1.260102,33375.8,Actualized Price,Existing\r
ING-2005-GB03-KG-N60-GBP,FY25-Q4,1.243938,22752.46,PQ Actualized Price,Existing\r
ING-2005-GB03-KG-N60-GBP,FY26-Q1,1.322022,24357.31,Pre. Quarter Price,Existing\r
ING-2005-GB03-KG-N60-GBP,FY26-Q2,1.306785,35191.8,Pre. Quarter Price,Existing\r
ING-2005-GB03-KG-N60-GBP,FY26-Q3,1.383178,38527.84,Pre. Quarter Price,Existing\r
ING-2005-GB03-KG-N60-GBP,FY26-Q4,1.345024,25297.85,Pre. Quarter Price,Existing\r
ING-2005-GB03-KG-N60-GBP,FY27-Q1,1.387278,27026.21,Pre. Quarter Price,Existing\r
ING-2005-GB03-KG-N60-GBP,FY27-Q2,1.401497,34260.69,Pre. Quarter Price,Existing\r
ING-2005-GB03-KG-N60-GBP,FY27-Q3,1.470402,36637.72,Pre. Quarter Price,Existing\r
ING-2005-GB03-KG-N60-GBP,FY27-Q4,1.45342,23746.0,Pre. Quarter Price,Existing\r
ING-2005-NL02-KG-N60-EUR,FY25-Q1,1.436036,22900.37,Actualized Price,Existing\r
ING-2005-NL02-KG-N60-EUR,FY25-Q2,1.437056,27813.05,Actualized Price,Existing\r
ING-2005-NL02-KG-N60-EUR,FY25-Q3,1.438076,32106.55,Actualized Price,Existing\r
ING-2005-NL02-KG-N60-EUR,FY25-Q4,1.404276,20157.41,PQ Actualized Price,Existing\r
ING-2005-NL02-KG-N60-EUR,FY26-Q1,1.469246,22381.39,Pre. Quarter Price,Existing\r
ING-2005-NL02-KG-N60-EUR,FY26-Q2,1.503087,30349.92,Pre. Quarter Price,Existing\r
ING-2005-NL02-KG-N60-EUR,FY26-Q3,1.516754,30321.53,Pre. Quarter Price,Existing\r
ING-2005-NL02-KG-N60-EUR,FY26-Q4,1.436186,19578.14,Pre. Quarter Price,Existing\r
ING-2005-NL02-KG-N60-EUR,FY27-Q1,1.460996,22222.8,Pre. Quarter Price,Existing\r
ING-2005-NL02-KG-N60-EUR,FY27-Q2,1.496859,29732.84,Pre. Quarter Price,Existing\r
ING-2005-NL02-KG-N60-EUR,FY27-Q3,1.442667,34804.19,Pre. Quarter Price,Existing\r
ING-2005-NL02-KG-N60-EUR,FY27-Q4,1.492433,21921.31,Pre. Quarter Price,Existing\r
ING-2006-GB03-KG-N90-GBP,FY25-Q1,0.13762,492767.93,Actualized Price,Existing\r
ING-2006-GB03-KG-N90-GBP,FY25-Q2,0.140136,605314.75,Actualized Price,Existing\r
ING-2006-GB03-KG-N90-GBP,FY25-Q3,0.143506,705532.47,Actualized Price,Existing\r
ING-2006-GB03-KG-N90-GBP,FY25-Q4,0.142374,466305.32,PQ Actualized Price,Existing\r
ING-2006-GB03-KG-N90-GBP,FY26-Q1,0.156446,472112.13,Index Applied on Pre. Quarter Price,Existing\r
ING-2006-GB03-KG-N90-GBP,FY26-Q2,0.152947,658995.39,Index Applied on Pre. Quarter Price,Existing\r
ING-2006-GB03-KG-N90-GBP,FY26-Q3,0.156318,749481.8,Index Applied on Pre. Quarter Price,Existing\r
ING-2006-GB03-KG-N90-GBP,FY26-Q4,0.158878,475324.48,Index Applied on Pre. Quarter Price,Existing\r
ING-2006-GB03-KG-N90-GBP,FY27-Q1,0.161742,524737.1,Index Applied on Pre. Quarter Price,Existing\r
ING-2006-GB03-KG-N90-GBP,FY27-Q2,0.157312,629424.68,Index Applied on Pre. Quarter Price,Existing\r
ING-2006-GB03-KG-N90-GBP,FY27-Q3,0.161255,744991.3,Index Applied on Pre. Quarter Price,Existing\r
ING-2006-GB03-KG-N90-GBP,FY27-Q4,0.165329,450930.26,Index Applied on Pre. Quarter Price,Existing\r
ING-2006-NL02-KG-N90-EUR,FY25-Q1,0.167619,444510.16,Actualized Price,Existing\r
ING-2006-NL02-KG-N90-EUR,FY25-Q2,0.169275,577302.46,Actualized Price,Existing\r
ING-2006-NL02-KG-N90-EUR,FY25-Q3,0.170434,636977.12,Actualized Price,Existing\r
ING-2006-NL02-KG-N90-EUR,FY25-Q4,0.172878,463576.7,PQ Actualized Price,Existing\r
ING-2006-NL02-KG-N90-EUR,FY26-Q1,0.180084,493404.55,Index Applied on Pre. Quarter Price,Existing\r
ING-2006-NL02-KG-N90-EUR,FY26-Q2,0.185183,644022.11,Index Applied on Pre. Quarter Price,Existing\r
ING-2006-NL02-KG-N90-EUR,FY26-Q3,0.176255,640468.51,Index Applied on Pre. Quarter Price,Existing\r
ING-2006-NL02-KG-N90-EUR,FY26-Q4,0.180664,423730.33,Index Applied on Pre. Quarter Price,Existing\r
ING-2006-NL02-KG-N90-EUR,FY27-Q1,0.186021,528780.88,Index Applied on Pre. Quarter Price,Existing\r
ING-2006-NL02-KG-N90-EUR,FY27-Q2,0.17802,652736.02,Index Applied on Pre. Quarter Price,Existing\r
ING-2006-NL02-KG-N90-EUR,FY27-Q3,0.182815,707760.14,Index Applied on Pre. Quarter Price,Existing\r
ING-2006-NL02-KG-N90-EUR,FY27-Q4,0.181973,429037.12,Index Applied on Pre. Quarter Price,Existing\r
ING-2006-DE01-KG-N60-EUR,FY25-Q1,0.197597,329967.15,Actualized Price,Existing\r
ING-2006-DE01-KG-N60-EUR,FY25-Q2,0.198612,479772.35,Actualized Price,Existing\r
ING-2006-DE01-KG-N60-EUR,FY25-Q3,0.199033,466924.0,Actualized Price,Existing\r
ING-2006-DE01-KG-N60-EUR,FY25-Q4,0.205922,329771.77,PQ Actualized Price,Existing\r
ING-2006-DE01-KG-N60-EUR,FY26-Q1,0.203421,342673.82,Index Applied on Pre. Quarter Price,Existing\r
ING-2006-DE01-KG-N60-EUR,FY26-Q2,0.212647,492769.9,Index Applied on Pre. Quarter Price,Existing\r
ING-2006-DE01-KG-N60-EUR,FY26-Q3,0.215103,540833.9,Index Applied on Pre. Quarter Price,Existing\r
ING-2006-DE01-KG-N60-EUR,FY26-Q4,0.200656,332439.88,Index Applied on Pre. Quarter Price,Existing\r
ING-2006-DE01-KG-N60-EUR,FY27-Q1,0.213957,392102.67,Index Applied on Pre. Quarter Price,Existing\r
ING-2006-DE01-KG-N60-EUR,FY27-Q2,0.20364,501425.37,Index Applied on Pre. Quarter Price,Existing\r
ING-2006-DE01-KG-N60-EUR,FY27-Q3,0.214526,554355.76,Index Applied on Pre. Quarter Price,Existing\r
ING-2006-DE01-KG-N60-EUR,FY27-Q4,0.211872,338530.22,Index Applied on Pre. Quarter Price,Existing\r
ING-2006-PL04-KG-N30-PLN,FY25-Q1,0.805779,621861.14,Actualized Price,Existing\r
ING-2006-PL04-KG-N30-PLN,FY25-Q2,0.804795,817467.27,Actualized Price,Existing\r
ING-2006-PL04-KG-N30-PLN,FY25-Q3,0.815233,931064.85,Actualized Price,Existing\r
ING-2006-PL04-KG-N30-PLN,FY25-Q4,0.855945,583758.38,PQ Actualized Price,Existing\r
ING-2006-PL04-KG-N30-PLN,FY26-Q1,0.881315,670512.32,Index Applied on Pre. Quarter Price,Existing\r
ING-2006-PL04-KG-N30-PLN,FY26-Q2,0.847291,835287.81,Index Applied on Pre. Quarter Price,Existing\r
ING-2006-PL04-KG-N30-PLN,FY26-Q3,0.87364,933198.19,Index Applied on Pre. Quarter Price,Existing\r
ING-2006-PL04-KG-N30-PLN,FY26-Q4,0.897582,660898.11,Index Applied on Pre. Quarter Price,Existing\r
ING-2006-PL04-KG-N30-PLN,FY27-Q1,0.912198,713197.33,Index Applied on Pre. Quarter Price,Existing\r
ING-2006-PL04-KG-N30-PLN,FY27-Q2,0.907559,931572.06,Index Applied on Pre. Quarter Price,Existing\r
ING-2006-PL04-KG-N30-PLN,FY27-Q3,0.875276,977344.59,Index Applied on Pre. Quarter Price,Existing\r
ING-2006-PL04-KG-N30-PLN,FY27-Q4,0.925724,634062.43,Index Applied on Pre. Quarter Price,Existing\r
ING-2007-GB03-KG-N90-GBP,FY25-Q1,30.950134,1009.65,Actualized Price,Existing\r
ING-2007-GB03-KG-N90-GBP,FY25-Q2,31.041115,1367.14,Actualized Price,Existing\r
ING-2007-GB03-KG-N90-GBP,FY25-Q3,31.403001,1473.37,Actualized Price,Existing\r
ING-2007-GB03-KG-N90-GBP,FY25-Q4,30.954572,1042.24,PQ Actualized Price,Existing\r
ING-2007-GB03-KG-N90-GBP,FY26-Q1,31.197687,1038.82,Pre. Quarter Price,Existing\r
ING-2007-GB03-KG-N90-GBP,FY26-Q2,31.684027,1525.29,Pre. Quarter Price,Existing\r
ING-2007-GB03-KG-N90-GBP,FY26-Q3,32.089803,1489.92,Pre. Quarter Price,Existing\r
ING-2007-GB03-KG-N90-GBP,FY26-Q4,32.848571,1018.56,Pre. Quarter Price,Existing\r
ING-2007-GB03-KG-N90-GBP,FY27-Q1,31.715215,1061.47,Pre. Quarter Price,Existing\r
ING-2007-GB03-KG-N90-GBP,FY27-Q2,31.316676,1515.51,Pre. Quarter Price,Existing\r
ING-2007-GB03-KG-N90-GBP,FY27-Q3,30.656652,1686.33,Pre. Quarter Price,Existing\r
ING-2007-GB03-KG-N90-GBP,FY27-Q4,30.256197,1046.76,Pre. Quarter Price,Existing\r
ING-2007-TR05-KG-N30-TRY,FY25-Q1,1286.35924,1558.15,Actualized Price,Existing\r
ING-2007-TR05-KG-N30-TRY,FY25-Q2,1502.413044,1976.72,Actualized Price,Existing\r
ING-2007-TR05-KG-N30-TRY,FY25-Q3,1642.286877,1997.36,Actualized Price,Existing\r
ING-2007-TR05-KG-N30-TRY,FY25-Q4,1759.699483,1280.43,PQ Actualized Price,Existing\r
ING-2007-TR05-KG-N30-TRY,FY26-Q1,1794.436119,1479.92,Pre. Quarter Price,Existing\r
ING-2007-TR05-KG-N30-TRY,FY26-Q2,1943.428839,1979.31,Pre. Quarter Price,Existing\r
ING-2007-TR05-KG-N30-TRY,FY26-Q3,2035.398771,2152.79,Pre. Quarter Price,Existing\r
ING-2007-TR05-KG-N30-TRY,FY26-Q4,2186.477683,1368.35,Pre. Quarter Price,Existing\r
ING-2007-TR05-KG-N30-TRY,FY27-Q1,2301.203857,1490.56,Pre. Quarter Price,Existing\r
ING-2007-TR05-KG-N30-TRY,FY27-Q2,2368.237155,1989.06,Pre. Quarter Price,Existing\r
ING-2007-TR05-KG-N30-TRY,FY27-Q3,2450.755558,2060.29,Pre. Quarter Price,Existing\r
ING-2007-TR05-KG-N30-TRY,FY27-Q4,2510.664578,1528.14,Pre. Quarter Price,Existing\r
ING-2007-NL02-KG-N90-EUR,FY25-Q1,42.434878,1605.23,Actualized Price,Existing\r
ING-2007-NL02-KG-N90-EUR,FY25-Q2,42.847837,1929.9,Actualized Price,Existing\r
ING-2007-NL02-KG-N90-EUR,FY25-Q3,43.264814,2103.31,Actualized Price,Existing\r
ING-2007-NL02-KG-N90-EUR,FY25-Q4,42.530136,1381.86,PQ Actualized Price,Existing\r
ING-2007-NL02-KG-N90-EUR,FY26-Q1,47.093427,1468.14,Pre. Quarter Price,Existing\r
ING-2007-NL02-KG-N90-EUR,FY26-Q2,46.240936,1927.08,Pre. Quarter Price,Existing\r
ING-2007-NL02-KG-N90-EUR,FY26-Q3,46.607112,2310.89,Pre. Quarter Price,Existing\r
ING-2007-NL02-KG-N90-EUR,FY26-Q4,47.498723,1548.77,Pre. Quarter Price,Existing\r
ING-2007-NL02-KG-N90-EUR,FY27-Q1,47.578343,1556.89,Pre. Quarter Price,Existing\r
ING-2007-NL02-KG-N90-EUR,FY27-Q2,47.308811,2109.04,Pre. Quarter Price,Existing\r
ING-2007-NL02-KG-N90-EUR,FY27-Q3,49.899077,2390.9,Pre. Quarter Price,Existing\r
ING-2007-NL02-KG-N90-EUR,FY27-Q4,47.223013,1415.75,Pre. Quarter Price,Existing\r
FF-3001-DE01-L-N60-EUR,FY25-Q1,41.697292,8412.13,Actualized Price,Existing\r
FF-3001-DE01-L-N60-EUR,FY25-Q2,42.069048,11791.3,Actualized Price,Existing\r
FF-3001-DE01-L-N60-EUR,FY25-Q3,42.444118,11956.03,Actualized Price,Existing\r
FF-3001-DE01-L-N60-EUR,FY25-Q4,42.872002,8416.32,PQ Actualized Price,Existing\r
FF-3001-DE01-L-N60-EUR,FY26-Q1,43.38212,8559.11,Pre. Quarter Price,Existing\r
FF-3001-DE01-L-N60-EUR,FY26-Q2,45.14379,11287.2,Pre. Quarter Price,Existing\r
FF-3001-DE01-L-N60-EUR,FY26-Q3,43.923947,12843.56,Pre. Quarter Price,Existing\r
FF-3001-DE01-L-N60-EUR,FY26-Q4,45.517367,8252.02,Pre. Quarter Price,Existing\r
FF-3001-DE01-L-N60-EUR,FY27-Q1,46.648156,9274.17,Pre. Quarter Price,Existing\r
FF-3001-DE01-L-N60-EUR,FY27-Q2,46.351924,12773.36,Pre. Quarter Price,Existing\r
FF-3001-DE01-L-N60-EUR,FY27-Q3,48.394949,13711.51,Pre. Quarter Price,Existing\r
FF-3001-DE01-L-N60-EUR,FY27-Q4,48.219257,8597.04,Pre. Quarter Price,Existing\r
FF-3001-PL04-L-N90-PLN,FY25-Q1,207.812744,3921.83,Actualized Price,Existing\r
FF-3001-PL04-L-N90-PLN,FY25-Q2,205.756139,4829.05,Actualized Price,Existing\r
FF-3001-PL04-L-N90-PLN,FY25-Q3,207.236052,5386.25,Actualized Price,Existing\r
FF-3001-PL04-L-N90-PLN,FY25-Q4,205.670011,3712.47,PQ Actualized Price,Existing\r
FF-3001-PL04-L-N90-PLN,FY26-Q1,216.975769,4202.3,Pre. Quarter Price,Existing\r
FF-3001-PL04-L-N90-PLN,FY26-Q2,215.685139,5530.29,Pre. Quarter Price,Existing\r
FF-3001-PL04-L-N90-PLN,FY26-Q3,219.981461,6087.75,Pre. Quarter Price,Existing\r
FF-3001-PL04-L-N90-PLN,FY26-Q4,214.667626,3922.96,Pre. Quarter Price,Existing\r
FF-3001-PL04-L-N90-PLN,FY27-Q1,218.647631,4286.19,Pre. Quarter Price,Existing\r
FF-3001-PL04-L-N90-PLN,FY27-Q2,219.38747,5800.37,Pre. Quarter Price,Existing\r
FF-3001-PL04-L-N90-PLN,FY27-Q3,221.836685,6092.07,Pre. Quarter Price,Existing\r
FF-3001-PL04-L-N90-PLN,FY27-Q4,210.517285,3919.07,Pre. Quarter Price,Existing\r
FF-3001-GB03-L-N60-GBP,FY25-Q1,37.632527,8249.34,Actualized Price,Existing\r
FF-3001-GB03-L-N60-GBP,FY25-Q2,37.944178,10975.09,Actualized Price,Existing\r
FF-3001-GB03-L-N60-GBP,FY25-Q3,38.590996,12678.03,Actualized Price,Existing\r
FF-3001-GB03-L-N60-GBP,FY25-Q4,38.158052,7909.56,PQ Actualized Price,Existing\r
FF-3001-GB03-L-N60-GBP,FY26-Q1,38.853948,8462.88,Pre. Quarter Price,Existing\r
FF-3001-GB03-L-N60-GBP,FY26-Q2,41.322328,11717.92,Pre. Quarter Price,Existing\r
FF-3001-GB03-L-N60-GBP,FY26-Q3,39.849014,12105.24,Pre. Quarter Price,Existing\r
FF-3001-GB03-L-N60-GBP,FY26-Q4,38.557567,8698.53,Pre. Quarter Price,Existing\r
FF-3001-GB03-L-N60-GBP,FY27-Q1,39.353517,8434.53,Pre. Quarter Price,Existing\r
FF-3001-GB03-L-N60-GBP,FY27-Q2,39.335261,11648.73,Pre. Quarter Price,Existing\r
FF-3001-GB03-L-N60-GBP,FY27-Q3,39.665732,12553.35,Pre. Quarter Price,Existing\r
FF-3001-GB03-L-N60-GBP,FY27-Q4,41.558987,8145.84,Pre. Quarter Price,Existing\r
FF-3001-TR05-L-N90-TRY,FY25-Q1,1564.805863,10940.07,Actualized Price,Existing\r
FF-3001-TR05-L-N90-TRY,FY25-Q2,1817.400805,14757.35,Actualized Price,Existing\r
FF-3001-TR05-L-N90-TRY,FY25-Q3,1975.484241,16544.17,Actualized Price,Existing\r
FF-3001-TR05-L-N90-TRY,FY25-Q4,2101.969357,10656.89,PQ Actualized Price,Existing\r
FF-3001-TR05-L-N90-TRY,FY26-Q1,2200.39698,11086.4,Pre. Quarter Price,Existing\r
FF-3001-TR05-L-N90-TRY,FY26-Q2,2220.703493,16176.12,Pre. Quarter Price,Existing\r
FF-3001-TR05-L-N90-TRY,FY26-Q3,2331.238951,16065.78,Pre. Quarter Price,Existing\r
FF-3001-TR05-L-N90-TRY,FY26-Q4,2422.853521,11059.17,Pre. Quarter Price,Existing\r
FF-3001-TR05-L-N90-TRY,FY27-Q1,2495.614497,12587.71,Pre. Quarter Price,Existing\r
FF-3001-TR05-L-N90-TRY,FY27-Q2,2658.828343,14716.83,Pre. Quarter Price,Existing\r
FF-3001-TR05-L-N90-TRY,FY27-Q3,2833.82933,16508.4,Pre. Quarter Price,Existing\r
FF-3001-TR05-L-N90-TRY,FY27-Q4,2854.154243,10722.2,Pre. Quarter Price,Existing\r
FF-3002-GB03-L-N60-GBP,FY25-Q1,30.619646,5826.33,Actualized Price,Existing\r
FF-3002-GB03-L-N60-GBP,FY25-Q2,30.871742,8139.78,Actualized Price,Existing\r
FF-3002-GB03-L-N60-GBP,FY25-Q3,31.396496,8874.86,Actualized Price,Existing\r
FF-3002-GB03-L-N60-GBP,FY25-Q4,31.596688,5703.87,PQ Actualized Price,Existing\r
FF-3002-GB03-L-N60-GBP,FY26-Q1,32.81039,6023.25,Pre. Quarter Price,Existing\r
FF-3002-GB03-L-N60-GBP,FY26-Q2,33.11076,8523.21,Pre. Quarter Price,Existing\r
FF-3002-GB03-L-N60-GBP,FY26-Q3,32.524692,8630.3,Pre. Quarter Price,Existing\r
FF-3002-GB03-L-N60-GBP,FY26-Q4,33.692082,5377.59,Pre. Quarter Price,Existing\r
FF-3002-GB03-L-N60-GBP,FY27-Q1,31.603135,6396.85,Pre. Quarter Price,Existing\r
FF-3002-GB03-L-N60-GBP,FY27-Q2,33.219869,7882.98,Pre. Quarter Price,Existing\r
FF-3002-GB03-L-N60-GBP,FY27-Q3,32.5385,9199.52,Pre. Quarter Price,Existing\r
FF-3002-GB03-L-N60-GBP,FY27-Q4,31.889901,6221.06,Pre. Quarter Price,Existing\r
FF-3002-MX06-L-N60-MXN,FY25-Q1,803.774149,2589.24,Actualized Price,Existing\r
FF-3002-MX06-L-N60-MXN,FY25-Q2,806.619814,3188.86,Actualized Price,Existing\r
FF-3002-MX06-L-N60-MXN,FY25-Q3,820.095406,3652.79,Actualized Price,Existing\r
FF-3002-MX06-L-N60-MXN,FY25-Q4,847.322716,2408.93,PQ Actualized Price,Existing\r
FF-3002-MX06-L-N60-MXN,FY26-Q1,836.585757,2792.29,Pre. Quarter Price,Existing\r
FF-3002-MX06-L-N60-MXN,FY26-Q2,849.653116,3437.16,Pre. Quarter Price,Existing\r
FF-3002-MX06-L-N60-MXN,FY26-Q3,855.514937,3496.65,Pre. Quarter Price,Existing\r
FF-3002-MX06-L-N60-MXN,FY26-Q4,864.722233,2489.75,Pre. Quarter Price,Existing\r
FF-3002-MX06-L-N60-MXN,FY27-Q1,867.461245,2716.88,Pre. Quarter Price,Existing\r
FF-3002-MX06-L-N60-MXN,FY27-Q2,899.057717,3622.12,Pre. Quarter Price,Existing\r
FF-3002-MX06-L-N60-MXN,FY27-Q3,908.136053,3600.38,Pre. Quarter Price,Existing\r
FF-3002-MX06-L-N60-MXN,FY27-Q4,901.238837,2618.38,Pre. Quarter Price,Existing\r
FF-3002-PL04-L-N60-PLN,FY25-Q1,148.196491,5973.44,Actualized Price,Existing\r
FF-3002-PL04-L-N60-PLN,FY25-Q2,147.202069,6944.8,Actualized Price,Existing\r
FF-3002-PL04-L-N60-PLN,FY25-Q3,148.737949,8621.74,Actualized Price,Existing\r
FF-3002-PL04-L-N60-PLN,FY25-Q4,144.936801,5550.04,PQ Actualized Price,Existing\r
FF-3002-PL04-L-N60-PLN,FY26-Q1,148.244413,5601.79,Pre. Quarter Price,Existing\r
FF-3002-PL04-L-N60-PLN,FY26-Q2,159.925864,7420.42,Pre. Quarter Price,Existing\r
FF-3002-PL04-L-N60-PLN,FY26-Q3,157.0612,8360.58,Pre. Quarter Price,Existing\r
FF-3002-PL04-L-N60-PLN,FY26-Q4,160.001887,5638.72,Pre. Quarter Price,Existing\r
FF-3002-PL04-L-N60-PLN,FY27-Q1,162.930862,6265.64,Pre. Quarter Price,Existing\r
FF-3002-PL04-L-N60-PLN,FY27-Q2,160.11755,8244.8,Pre. Quarter Price,Existing\r
FF-3002-PL04-L-N60-PLN,FY27-Q3,163.491228,8336.92,Pre. Quarter Price,Existing\r
FF-3002-PL04-L-N60-PLN,FY27-Q4,156.90466,5458.86,Pre. Quarter Price,Existing\r
FF-3002-TR05-L-N60-TRY,FY25-Q1,1375.705974,1618.24,Actualized Price,Existing\r
FF-3002-TR05-L-N60-TRY,FY25-Q2,1618.027387,2225.75,Actualized Price,Existing\r
FF-3002-TR05-L-N60-TRY,FY25-Q3,1781.060678,2549.23,Actualized Price,Existing\r
FF-3002-TR05-L-N60-TRY,FY25-Q4,1878.391102,1528.44,PQ Actualized Price,Existing\r
FF-3002-TR05-L-N60-TRY,FY26-Q1,2052.263143,1758.56,Pre. Quarter Price,Existing\r
FF-3002-TR05-L-N60-TRY,FY26-Q2,2164.48847,2292.66,Pre. Quarter Price,Existing\r
FF-3002-TR05-L-N60-TRY,FY26-Q3,2181.67362,2372.26,Pre. Quarter Price,Existing\r
FF-3002-TR05-L-N60-TRY,FY26-Q4,2301.139654,1622.1,Pre. Quarter Price,Existing\r
FF-3002-TR05-L-N60-TRY,FY27-Q1,2509.233089,1943.5,Pre. Quarter Price,Existing\r
FF-3002-TR05-L-N60-TRY,FY27-Q2,2535.019506,2499.16,Pre. Quarter Price,Existing\r
FF-3002-TR05-L-N60-TRY,FY27-Q3,2865.201062,2686.29,Pre. Quarter Price,Existing\r
FF-3002-TR05-L-N60-TRY,FY27-Q4,2819.581423,1649.72,Pre. Quarter Price,Existing\r
FF-3002-TR05-L-N90-TRY,FY25-Q1,1349.354764,2642.84,Actualized Price,Existing\r
FF-3002-TR05-L-N90-TRY,FY25-Q2,1564.639152,3702.27,Actualized Price,Existing\r
FF-3002-TR05-L-N90-TRY,FY25-Q3,1697.988882,3585.74,Actualized Price,Existing\r
FF-3002-TR05-L-N90-TRY,FY25-Q4,1808.749867,2364.83,PQ Actualized Price,Existing\r
FF-3002-TR05-L-N90-TRY,FY26-Q1,1930.467079,2779.58,Pre. Quarter Price,Existing\r
FF-3002-TR05-L-N90-TRY,FY26-Q2,1902.037961,3428.98,Pre. Quarter Price,Existing\r
FF-3002-TR05-L-N90-TRY,FY26-Q3,2019.671218,3690.02,Pre. Quarter Price,Existing\r
FF-3002-TR05-L-N90-TRY,FY26-Q4,2075.804183,2515.78,Pre. Quarter Price,Existing\r
FF-3002-TR05-L-N90-TRY,FY27-Q1,2270.347717,2791.38,Pre. Quarter Price,Existing\r
FF-3002-TR05-L-N90-TRY,FY27-Q2,2337.271294,3724.64,Pre. Quarter Price,Existing\r
FF-3002-TR05-L-N90-TRY,FY27-Q3,2349.580546,4274.23,Pre. Quarter Price,Existing\r
FF-3002-TR05-L-N90-TRY,FY27-Q4,2363.958946,2504.55,Pre. Quarter Price,Existing\r
FF-3003-MX06-KG-N60-MXN,FY25-Q1,60.286054,20968.94,Actualized Price,Existing\r
FF-3003-MX06-KG-N60-MXN,FY25-Q2,60.378754,24946.66,Actualized Price,Existing\r
FF-3003-MX06-KG-N60-MXN,FY25-Q3,61.264949,27107.82,Actualized Price,Existing\r
FF-3003-MX06-KG-N60-MXN,FY25-Q4,59.895041,19266.35,PQ Actualized Price,Existing\r
FF-3003-MX06-KG-N60-MXN,FY26-Q1,64.856438,20258.33,Pre. Quarter Price,Existing\r
FF-3003-MX06-KG-N60-MXN,FY26-Q2,63.3362,28605.4,Pre. Quarter Price,Existing\r
FF-3003-MX06-KG-N60-MXN,FY26-Q3,66.475107,30286.28,Pre. Quarter Price,Existing\r
FF-3003-MX06-KG-N60-MXN,FY26-Q4,65.027395,0.0,Pre. Quarter Price,Existing\r
FF-3003-MX06-KG-N60-MXN,FY27-Q1,65.609292,0.0,Pre. Quarter Price,Existing\r
FF-3003-MX06-KG-N60-MXN,FY27-Q2,67.11448,0.0,Pre. Quarter Price,Existing\r
FF-3003-MX06-KG-N60-MXN,FY27-Q3,68.550376,0.0,Pre. Quarter Price,Existing\r
FF-3003-MX06-KG-N60-MXN,FY27-Q4,65.238328,0.0,Pre. Quarter Price,Existing\r
FF-3003-TR05-KG-N60-TRY,FY25-Q1,103.418741,16676.59,Actualized Price,Existing\r
FF-3003-TR05-KG-N60-TRY,FY25-Q2,120.985187,22810.27,Actualized Price,Existing\r
FF-3003-TR05-KG-N60-TRY,FY25-Q3,132.463966,24478.94,Actualized Price,Existing\r
FF-3003-TR05-KG-N60-TRY,FY25-Q4,138.511243,16471.44,PQ Actualized Price,Existing\r
FF-3003-TR05-KG-N60-TRY,FY26-Q1,154.869395,17045.6,Pre. Quarter Price,Existing\r
FF-3003-TR05-KG-N60-TRY,FY26-Q2,154.73517,22592.96,Pre. Quarter Price,Existing\r
FF-3003-TR05-KG-N60-TRY,FY26-Q3,170.587012,25373.34,Pre. Quarter Price,Existing\r
FF-3003-TR05-KG-N60-TRY,FY26-Q4,166.532333,17292.26,Pre. Quarter Price,Existing\r
FF-3003-TR05-KG-N60-TRY,FY27-Q1,175.13811,19615.59,Pre. Quarter Price,Existing\r
FF-3003-TR05-KG-N60-TRY,FY27-Q2,189.194529,23391.83,Pre. Quarter Price,Existing\r
FF-3003-TR05-KG-N60-TRY,FY27-Q3,193.062185,24539.36,Pre. Quarter Price,Existing\r
FF-3003-TR05-KG-N60-TRY,FY27-Q4,210.091981,18159.15,Pre. Quarter Price,Existing\r
FF-3003-PL04-KG-N60-PLN,FY25-Q1,11.982039,25150.01,Actualized Price,Existing\r
FF-3003-PL04-KG-N60-PLN,FY25-Q2,11.791281,37008.24,Actualized Price,Existing\r
FF-3003-PL04-KG-N60-PLN,FY25-Q3,11.803836,35439.27,Actualized Price,Existing\r
FF-3003-PL04-KG-N60-PLN,FY25-Q4,12.181895,24622.45,PQ Actualized Price,Existing\r
FF-3003-PL04-KG-N60-PLN,FY26-Q1,11.685086,28048.76,Pre. Quarter Price,Existing\r
FF-3003-PL04-KG-N60-PLN,FY26-Q2,11.896277,37057.75,Pre. Quarter Price,Existing\r
FF-3003-PL04-KG-N60-PLN,FY26-Q3,12.23892,36476.57,Pre. Quarter Price,Existing\r
FF-3003-PL04-KG-N60-PLN,FY26-Q4,11.37772,26372.76,Pre. Quarter Price,Existing\r
FF-3003-PL04-KG-N60-PLN,FY27-Q1,11.396541,27634.07,Pre. Quarter Price,Existing\r
FF-3003-PL04-KG-N60-PLN,FY27-Q2,11.377473,38992.98,Pre. Quarter Price,Existing\r
FF-3003-PL04-KG-N60-PLN,FY27-Q3,11.361159,40439.11,Pre. Quarter Price,Existing\r
FF-3003-PL04-KG-N60-PLN,FY27-Q4,11.683914,28098.95,Pre. Quarter Price,Existing\r
FF-3003-NL02-KG-N30-EUR,FY25-Q1,2.725038,20575.77,Actualized Price,Existing\r
FF-3003-NL02-KG-N30-EUR,FY25-Q2,2.712822,26607.86,Actualized Price,Existing\r
FF-3003-NL02-KG-N30-EUR,FY25-Q3,2.70066,30558.71,Actualized Price,Existing\r
FF-3003-NL02-KG-N30-EUR,FY25-Q4,2.757404,20758.66,PQ Actualized Price,Existing\r
FF-3003-NL02-KG-N30-EUR,FY26-Q1,2.731891,23457.09,Pre. Quarter Price,Existing\r
FF-3003-NL02-KG-N30-EUR,FY26-Q2,2.729364,29234.92,Pre. Quarter Price,Existing\r
FF-3003-NL02-KG-N30-EUR,FY26-Q3,2.656348,32279.47,Pre. Quarter Price,Existing\r
FF-3003-NL02-KG-N30-EUR,FY26-Q4,2.61488,21660.83,Pre. Quarter Price,Existing\r
FF-3003-NL02-KG-N30-EUR,FY27-Q1,2.670879,24451.61,Pre. Quarter Price,Existing\r
FF-3003-NL02-KG-N30-EUR,FY27-Q2,2.660897,29705.43,Pre. Quarter Price,Existing\r
FF-3003-NL02-KG-N30-EUR,FY27-Q3,2.697718,34639.4,Pre. Quarter Price,Existing\r
FF-3003-NL02-KG-N30-EUR,FY27-Q4,2.729666,20000.02,Pre. Quarter Price,Existing\r
FP-4001-MX06-TH-N60-USD,FY25-Q1,471.815675,773.78,Actualized Price,Existing\r
FP-4001-MX06-TH-N60-USD,FY25-Q2,475.063805,1142.51,Actualized Price,Existing\r
FP-4001-MX06-TH-N60-USD,FY25-Q3,500.568638,1204.08,Actualized Price,Existing\r
FP-4001-MX06-TH-N60-USD,FY25-Q4,510.197117,813.89,PQ Actualized Price,Existing\r
FP-4001-MX06-TH-N60-USD,FY26-Q1,528.710272,797.27,Index Applied on Pre. Quarter Price,Existing\r
FP-4001-MX06-TH-N60-USD,FY26-Q2,513.241464,1083.22,Index Applied on Pre. Quarter Price,Existing\r
FP-4001-MX06-TH-N60-USD,FY26-Q3,564.848251,1245.3,Index Applied on Pre. Quarter Price,Existing\r
FP-4001-MX06-TH-N60-USD,FY26-Q4,525.870055,804.39,Index Applied on Pre. Quarter Price,Existing\r
FP-4001-MX06-TH-N60-USD,FY27-Q1,556.205063,828.97,Index Applied on Pre. Quarter Price,Existing\r
FP-4001-MX06-TH-N60-USD,FY27-Q2,558.847655,1069.26,Index Applied on Pre. Quarter Price,Existing\r
FP-4001-MX06-TH-N60-USD,FY27-Q3,531.957934,1268.76,Index Applied on Pre. Quarter Price,Existing\r
FP-4001-MX06-TH-N60-USD,FY27-Q4,548.096647,795.85,Index Applied on Pre. Quarter Price,Existing\r
FP-4001-TR05-TH-N60-TRY,FY25-Q1,15676.905218,485.41,Actualized Price,Existing\r
FP-4001-TR05-TH-N60-TRY,FY25-Q2,17726.170483,656.88,Actualized Price,Existing\r
FP-4001-TR05-TH-N60-TRY,FY25-Q3,19821.458872,713.93,Actualized Price,Existing\r
FP-4001-TR05-TH-N60-TRY,FY25-Q4,21790.986386,468.46,PQ Actualized Price,Existing\r
FP-4001-TR05-TH-N60-TRY,FY26-Q1,22868.573251,495.3,Index Applied on Pre. Quarter Price,Existing\r
FP-4001-TR05-TH-N60-TRY,FY26-Q2,25273.682045,666.12,Index Applied on Pre. Quarter Price,Existing\r
FP-4001-TR05-TH-N60-TRY,FY26-Q3,26220.998775,712.43,Index Applied on Pre. Quarter Price,Existing\r
FP-4001-TR05-TH-N60-TRY,FY26-Q4,28408.828973,433.13,Index Applied on Pre. Quarter Price,Existing\r
FP-4001-TR05-TH-N60-TRY,FY27-Q1,29052.877732,495.09,Index Applied on Pre. Quarter Price,Existing\r
FP-4001-TR05-TH-N60-TRY,FY27-Q2,29943.684949,637.54,Index Applied on Pre. Quarter Price,Existing\r
FP-4001-TR05-TH-N60-TRY,FY27-Q3,33125.718151,735.45,Index Applied on Pre. Quarter Price,Existing\r
FP-4001-TR05-TH-N60-TRY,FY27-Q4,34666.939011,455.02,Index Applied on Pre. Quarter Price,Existing\r
FP-4001-NL02-TH-N60-EUR,FY25-Q1,425.335941,1284.11,Actualized Price,Existing\r
FP-4001-NL02-TH-N60-EUR,FY25-Q2,409.524445,1687.14,Actualized Price,Existing\r
FP-4001-NL02-TH-N60-EUR,FY25-Q3,416.640114,1980.34,Actualized Price,Existing\r
FP-4001-NL02-TH-N60-EUR,FY25-Q4,421.453971,1185.0,PQ Actualized Price,Existing\r
FP-4001-NL02-TH-N60-EUR,FY26-Q1,455.374494,1277.2,Index Applied on Pre. Quarter Price,Existing\r
FP-4001-NL02-TH-N60-EUR,FY26-Q2,445.054907,1693.83,Index Applied on Pre. Quarter Price,Existing\r
FP-4001-NL02-TH-N60-EUR,FY26-Q3,457.555734,1777.23,Index Applied on Pre. Quarter Price,Existing\r
FP-4001-NL02-TH-N60-EUR,FY26-Q4,468.97747,1335.77,Index Applied on Pre. Quarter Price,Existing\r
FP-4001-NL02-TH-N60-EUR,FY27-Q1,447.957044,1384.21,Index Applied on Pre. Quarter Price,Existing\r
FP-4001-NL02-TH-N60-EUR,FY27-Q2,448.042186,1861.04,Index Applied on Pre. Quarter Price,Existing\r
FP-4001-NL02-TH-N60-EUR,FY27-Q3,472.80438,1927.32,Index Applied on Pre. Quarter Price,Existing\r
FP-4001-NL02-TH-N60-EUR,FY27-Q4,458.795424,1291.33,Index Applied on Pre. Quarter Price,Existing\r
FP-4002-DE01-TH-N90-EUR,FY25-Q1,285.186988,907.7,Actualized Price,Existing\r
FP-4002-DE01-TH-N90-EUR,FY25-Q2,280.185769,1258.83,Actualized Price,Existing\r
FP-4002-DE01-TH-N90-EUR,FY25-Q3,273.649118,1282.92,Actualized Price,Existing\r
FP-4002-DE01-TH-N90-EUR,FY25-Q4,275.107371,840.67,PQ Actualized Price,Existing\r
FP-4002-DE01-TH-N90-EUR,FY26-Q1,280.10094,897.79,Index Applied on Pre. Quarter Price,Existing\r
FP-4002-DE01-TH-N90-EUR,FY26-Q2,285.70482,1325.77,Index Applied on Pre. Quarter Price,Existing\r
FP-4002-DE01-TH-N90-EUR,FY26-Q3,293.007736,1308.84,Index Applied on Pre. Quarter Price,Existing\r
FP-4002-DE01-TH-N90-EUR,FY26-Q4,292.442157,875.32,Index Applied on Pre. Quarter Price,Existing\r
FP-4002-DE01-TH-N90-EUR,FY27-Q1,292.669284,943.28,Index Applied on Pre. Quarter Price,Existing\r
FP-4002-DE01-TH-N90-EUR,FY27-Q2,305.050336,1278.3,Index Applied on Pre. Quarter Price,Existing\r
FP-4002-DE01-TH-N90-EUR,FY27-Q3,308.535926,1366.46,Index Applied on Pre. Quarter Price,Existing\r
FP-4002-DE01-TH-N90-EUR,FY27-Q4,296.278345,902.25,Index Applied on Pre. Quarter Price,Existing\r
FP-4002-PL04-TH-N60-PLN,FY25-Q1,1493.275855,1093.14,Actualized Price,Existing\r
FP-4002-PL04-TH-N60-PLN,FY25-Q2,1439.315807,1413.5,Actualized Price,Existing\r
FP-4002-PL04-TH-N60-PLN,FY25-Q3,1402.928839,1516.94,Actualized Price,Existing\r
FP-4002-PL04-TH-N60-PLN,FY25-Q4,1388.5718,962.35,PQ Actualized Price,Existing\r
FP-4002-PL04-TH-N60-PLN,FY26-Q1,1409.47669,1029.91,Index Applied on Pre. Quarter Price,Existing\r
FP-4002-PL04-TH-N60-PLN,FY26-Q2,1382.614027,1508.31,Index Applied on Pre. Quarter Price,Existing\r
FP-4002-PL04-TH-N60-PLN,FY26-Q3,1489.037675,1493.06,Index Applied on Pre. Quarter Price,Existing\r
FP-4002-PL04-TH-N60-PLN,FY26-Q4,1399.884981,986.48,Index Applied on Pre. Quarter Price,Existing\r
FP-4002-PL04-TH-N60-PLN,FY27-Q1,1417.577701,1119.33,Index Applied on Pre. Quarter Price,Existing\r
FP-4002-PL04-TH-N60-PLN,FY27-Q2,1451.028886,1444.33,Index Applied on Pre. Quarter Price,Existing\r
FP-4002-PL04-TH-N60-PLN,FY27-Q3,1498.892823,1637.69,Index Applied on Pre. Quarter Price,Existing\r
FP-4002-PL04-TH-N60-PLN,FY27-Q4,1416.756,1089.86,Index Applied on Pre. Quarter Price,Existing\r
FP-4002-MX06-TH-N60-MXN,FY25-Q1,7517.510371,356.28,Actualized Price,Existing\r
FP-4002-MX06-TH-N60-MXN,FY25-Q2,7316.56482,467.09,Actualized Price,Existing\r
FP-4002-MX06-TH-N60-MXN,FY25-Q3,7171.874281,490.54,Actualized Price,Existing\r
FP-4002-MX06-TH-N60-MXN,FY25-Q4,7242.377271,339.61,PQ Actualized Price,Existing\r
FP-4002-MX06-TH-N60-MXN,FY26-Q1,7431.051559,362.45,Index Applied on Pre. Quarter Price,Existing\r
FP-4002-MX06-TH-N60-MXN,FY26-Q2,7299.90125,498.46,Index Applied on Pre. Quarter Price,Existing\r
FP-4002-MX06-TH-N60-MXN,FY26-Q3,7628.271325,530.18,Index Applied on Pre. Quarter Price,Existing\r
FP-4002-MX06-TH-N60-MXN,FY26-Q4,7363.213982,360.1,Index Applied on Pre. Quarter Price,Existing\r
FP-4002-MX06-TH-N60-MXN,FY27-Q1,7531.7806,372.74,Index Applied on Pre. Quarter Price,Existing\r
FP-4002-MX06-TH-N60-MXN,FY27-Q2,7592.312841,499.75,Index Applied on Pre. Quarter Price,Existing\r
FP-4002-MX06-TH-N60-MXN,FY27-Q3,7429.848743,528.57,Index Applied on Pre. Quarter Price,Existing\r
FP-4002-MX06-TH-N60-MXN,FY27-Q4,8003.71092,337.01,Index Applied on Pre. Quarter Price,Existing\r
FP-4002-GB03-TH-N60-GBP,FY25-Q1,278.914728,1044.57,Actualized Price,Existing\r
FP-4002-GB03-TH-N60-GBP,FY25-Q2,274.433528,1290.44,Actualized Price,Existing\r
FP-4002-GB03-TH-N60-GBP,FY25-Q3,270.76565,1362.44,Actualized Price,Existing\r
FP-4002-GB03-TH-N60-GBP,FY25-Q4,266.491887,898.75,PQ Actualized Price,Existing\r
FP-4002-GB03-TH-N60-GBP,FY26-Q1,282.026017,1010.4,Index Applied on Pre. Quarter Price,Existing\r
FP-4002-GB03-TH-N60-GBP,FY26-Q2,285.127735,1392.03,Index Applied on Pre. Quarter Price,Existing\r
FP-4002-GB03-TH-N60-GBP,FY26-Q3,289.608822,1418.75,Index Applied on Pre. Quarter Price,Existing\r
FP-4002-GB03-TH-N60-GBP,FY26-Q4,281.368563,0.0,Index Applied on Pre. Quarter Price,Existing\r
FP-4002-GB03-TH-N60-GBP,FY27-Q1,289.177862,0.0,Index Applied on Pre. Quarter Price,Existing\r
FP-4002-GB03-TH-N60-GBP,FY27-Q2,290.268866,0.0,Index Applied on Pre. Quarter Price,Existing\r
FP-4002-GB03-TH-N60-GBP,FY27-Q3,287.292407,0.0,Index Applied on Pre. Quarter Price,Existing\r
FP-4002-GB03-TH-N60-GBP,FY27-Q4,294.172881,0.0,Index Applied on Pre. Quarter Price,Existing\r
PKG-5009-NL02-TH-N30-EUR,FY25-Q1,0,0,Missing Price,\r
PKG-5009-NL02-TH-N30-EUR,FY25-Q2,0,0,Missing Price,\r
PKG-5009-NL02-TH-N30-EUR,FY25-Q3,0,0,Missing Price,\r
PKG-5009-NL02-TH-N30-EUR,FY25-Q4,0,0,Missing Price,\r
PKG-5009-NL02-TH-N30-EUR,FY26-Q1,0,0,Missing Price,\r
PKG-5009-NL02-TH-N30-EUR,FY26-Q2,0,0,Missing Price,\r
PKG-5009-NL02-TH-N30-EUR,FY26-Q3,0,0,Missing Price,\r
PKG-5009-NL02-TH-N30-EUR,FY26-Q4,0,0,Missing Price,\r
PKG-5009-NL02-TH-N30-EUR,FY27-Q1,0,0,Missing Price,\r
PKG-5009-NL02-TH-N30-EUR,FY27-Q2,0,0,Missing Price,\r
PKG-5009-NL02-TH-N30-EUR,FY27-Q3,0,0,Missing Price,\r
PKG-5009-NL02-TH-N30-EUR,FY27-Q4,0,0,Missing Price,\r
PKG-5005-TR05-TH-N30-TRY,FY25-Q1,0,0,Missing Price,\r
PKG-5005-TR05-TH-N30-TRY,FY25-Q2,0,0,Missing Price,\r
PKG-5005-TR05-TH-N30-TRY,FY25-Q3,0,0,Missing Price,\r
PKG-5005-TR05-TH-N30-TRY,FY25-Q4,0,0,Missing Price,\r
PKG-5005-TR05-TH-N30-TRY,FY26-Q1,0,0,Missing Price,\r
PKG-5005-TR05-TH-N30-TRY,FY26-Q2,0,0,Missing Price,\r
PKG-5005-TR05-TH-N30-TRY,FY26-Q3,0,0,Missing Price,\r
PKG-5005-TR05-TH-N30-TRY,FY26-Q4,0,0,Missing Price,\r
PKG-5005-TR05-TH-N30-TRY,FY27-Q1,0,0,Missing Price,\r
PKG-5005-TR05-TH-N30-TRY,FY27-Q2,0,0,Missing Price,\r
PKG-5005-TR05-TH-N30-TRY,FY27-Q3,0,0,Missing Price,\r
PKG-5005-TR05-TH-N30-TRY,FY27-Q4,0,0,Missing Price,\r
PKG-5005-PL04-TH-N90-PLN,FY25-Q1,0,0,Missing Price,\r
PKG-5005-PL04-TH-N90-PLN,FY25-Q2,0,0,Missing Price,\r
PKG-5005-PL04-TH-N90-PLN,FY25-Q3,0,0,Missing Price,\r
PKG-5005-PL04-TH-N90-PLN,FY25-Q4,0,0,Missing Price,\r
PKG-5005-PL04-TH-N90-PLN,FY26-Q1,0,0,Missing Price,\r
PKG-5005-PL04-TH-N90-PLN,FY26-Q2,0,0,Missing Price,\r
PKG-5005-PL04-TH-N90-PLN,FY26-Q3,0,0,Missing Price,\r
PKG-5005-PL04-TH-N90-PLN,FY26-Q4,0,0,Missing Price,\r
PKG-5005-PL04-TH-N90-PLN,FY27-Q1,0,0,Missing Price,\r
PKG-5005-PL04-TH-N90-PLN,FY27-Q2,0,0,Missing Price,\r
PKG-5005-PL04-TH-N90-PLN,FY27-Q3,0,0,Missing Price,\r
PKG-5005-PL04-TH-N90-PLN,FY27-Q4,0,0,Missing Price,\r
PKG-5008-TR05-TH-N90-TRY,FY25-Q1,0,0,Missing Price,\r
PKG-5008-TR05-TH-N90-TRY,FY25-Q2,0,0,Missing Price,\r
PKG-5008-TR05-TH-N90-TRY,FY25-Q3,0,0,Missing Price,\r
PKG-5008-TR05-TH-N90-TRY,FY25-Q4,0,0,Missing Price,\r
PKG-5008-TR05-TH-N90-TRY,FY26-Q1,0,0,Missing Price,\r
PKG-5008-TR05-TH-N90-TRY,FY26-Q2,0,0,Missing Price,\r
PKG-5008-TR05-TH-N90-TRY,FY26-Q3,0,0,Missing Price,\r
PKG-5008-TR05-TH-N90-TRY,FY26-Q4,0,0,Missing Price,\r
PKG-5008-TR05-TH-N90-TRY,FY27-Q1,0,0,Missing Price,\r
PKG-5008-TR05-TH-N90-TRY,FY27-Q2,0,0,Missing Price,\r
PKG-5008-TR05-TH-N90-TRY,FY27-Q3,0,0,Missing Price,\r
PKG-5008-TR05-TH-N90-TRY,FY27-Q4,0,0,Missing Price,\r
`,M=`table,country,group,coc_min,coc_max,nmci_min,nmci_max,applicable\r
03.11,Germany,Packaging,-0.12,0.12,-60000,60000,True\r
03.11,Germany,Food Ingredients,-0.12,0.12,-60000,60000,True\r
03.11,Germany,F&F,-0.12,0.12,-60000,60000,True\r
03.12,Germany,Retail,-0.1,0.1,-50000,50000,True\r
03.12,Germany,On-trade,-0.1,0.1,-50000,50000,True\r
03.11,Mexico,Packaging,-0.12,0.12,-60000,60000,True\r
03.11,Mexico,Food Ingredients,-0.12,0.12,-60000,60000,True\r
03.11,Mexico,F&F,-0.12,0.12,-60000,60000,True\r
03.12,Mexico,Retail,-0.1,0.1,-50000,50000,True\r
03.12,Mexico,On-trade,-0.1,0.1,-50000,50000,True\r
03.11,Netherlands,Packaging,-0.12,0.12,-60000,60000,True\r
03.11,Netherlands,Food Ingredients,-0.12,0.12,-60000,60000,True\r
03.11,Netherlands,F&F,-0.12,0.12,-60000,60000,True\r
03.12,Netherlands,Retail,-0.1,0.1,-50000,50000,True\r
03.12,Netherlands,On-trade,-0.1,0.1,-50000,50000,True\r
03.11,Poland,Packaging,-0.12,0.12,-60000,60000,True\r
03.11,Poland,Food Ingredients,-0.12,0.12,-60000,60000,True\r
03.11,Poland,F&F,-0.12,0.12,-60000,60000,True\r
03.12,Poland,Retail,-0.1,0.1,-50000,50000,True\r
03.12,Poland,On-trade,-0.1,0.1,-50000,50000,True\r
03.11,Türkiye,Packaging,-0.12,0.12,-60000,60000,True\r
03.11,Türkiye,Food Ingredients,-0.12,0.12,-60000,60000,True\r
03.11,Türkiye,F&F,-0.12,0.12,-60000,60000,True\r
03.12,Türkiye,Retail,-0.1,0.1,-50000,50000,True\r
03.12,Türkiye,On-trade,-0.1,0.1,-50000,50000,True\r
03.11,United Kingdom,Packaging,-0.12,0.12,-60000,60000,True\r
03.11,United Kingdom,Food Ingredients,-0.12,0.12,-60000,60000,True\r
03.11,United Kingdom,F&F,-0.12,0.12,-60000,60000,True\r
03.12,United Kingdom,Retail,-0.1,0.1,-50000,50000,True\r
03.12,United Kingdom,On-trade,-0.1,0.1,-50000,50000,True\r
`;let N=`https://cdn.jsdelivr.net/pyodide/v314.0.8/full/`,P=N,F=/* #__PURE__ */ Object.assign({"../../../backend/app/__init__.py":``,"../../../backend/app/cockpit.py":e,"../../../backend/app/currencies.py":t,"../../../backend/app/db.py":n,"../../../backend/app/excel.py":r,"../../../backend/app/excel_link.py":i,"../../../backend/app/from_master.py":a,"../../../backend/app/master.py":o,"../../../backend/app/results.py":s,"../../../backend/app/rpc.py":c,"../../../backend/app/service.py":l,"../../../backend/app/workspace.py":u,"../../../backend/engine/__init__.py":``,"../../../backend/engine/embedded.py":d,"../../../backend/engine/forecast.py":f,"../../../backend/engine/fx.py":p,"../../../backend/engine/gli.py":m,"../../../backend/engine/impacts.py":h,"../../../backend/engine/nmci_breakdown.py":g,"../../../backend/engine/pipeline.py":_,"../../../backend/engine/wap.py":v}),I=/* #__PURE__ */ Object.assign({"../../../samples/beverages/actuals.csv":y,"../../../samples/beverages/cost_model_index.csv":b,"../../../samples/beverages/cpe_prices.csv":x,"../../../samples/beverages/currencies.csv":S,"../../../samples/beverages/cycles.csv":C,"../../../samples/beverages/deviation_bands.csv":w,"../../../samples/beverages/embedded_exposure.csv":T,"../../../samples/beverages/forecast_volume.csv":E,"../../../samples/beverages/fx.csv":D,"../../../samples/beverages/gli_parameters.csv":O,"../../../samples/beverages/keys.csv":k,"../../../samples/beverages/overrides.csv":A,"../../../samples/beverages/snapshot_first_cycle.csv":j,"../../../samples/beverages/validation_limits.csv":M}),L=e=>self.postMessage(e),R=null,z=async()=>{L({type:`progress`,stage:`Downloading the Python runtime`});let e=await(await import(
/* @vite-ignore */
`${P}pyodide.mjs`)).loadPyodide({indexURL:P,stdLibURL:`${N}python_stdlib.zip`,packageBaseUrl:N});L({type:`progress`,stage:`Downloading pandas and numpy`}),await e.loadPackage([`numpy`,`pandas`]),L({type:`progress`,stage:`Setting up the planning workspace`});let t=(t,n)=>{e.FS.mkdirTree(n);for(let[r,i]of Object.entries(t))e.FS.writeFile(`${n}/${r.slice(r.lastIndexOf(`/`)+1)}`,i)};t(Object.fromEntries(Object.entries(F).filter(([e])=>e.includes(`/app/`))),`/mcb/backend/app`),t(Object.fromEntries(Object.entries(F).filter(([e])=>e.includes(`/engine/`))),`/mcb/backend/engine`),t(I,`/mcb/samples/beverages`),e.runPython(`import sys; sys.path.insert(0, '/mcb/backend')
from app import rpc
rpc.ws().dataset()
def _call(op, a):
    return rpc.call(op, a)`),R=e.globals.get(`_call`),L({type:`ready`})},B=(()=>{try{return new URL(N).host}catch{return N}})(),V=Promise.race([z(),new Promise((e,t)=>setTimeout(()=>t(/* @__PURE__ */ Error(`it was still not ready after 150 seconds. Python packages are downloaded from ${B}; a company network may block or slow that site`)),15e4))]).catch(e=>{let t=String(e?.message??e);throw L({type:`failed`,error:/fetch|load|network|request failed|exit|encodings/i.test(t)&&!t.includes(`seconds`)?`the Python packages could not be downloaded from ${B}`:t}),e});self.addEventListener(`error`,e=>L({type:`failed`,error:`the engine stopped: ${e.message||`unknown error`}`})),self.onmessage=async e=>{let{id:t,op:n,args:r}=e.data;try{await V;let e=performance.now(),i=JSON.parse(R(n,JSON.stringify(r??{})));L({type:`result`,id:t,...i,ms:Math.round(performance.now()-e)})}catch(e){L({type:`result`,id:t,ok:!1,status:500,error:String(e?.message??e)})}}})();