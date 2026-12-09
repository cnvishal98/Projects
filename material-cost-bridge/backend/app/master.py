"""Master and transaction data at 5 Key level, kept in a database (read a page at a time, never whole).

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

Loading (`load_file`):
- each workbook is recognised from its sheets and headers;
- **full** load: master tables are replaced; transaction tables replace the chosen cycle only;
- **incremental** load: the rows in the file are added or updated (by site code, GLI code or 5 Key; transaction data by
  5 Key within the chosen cycle) and everything else is kept;
- transaction data is loaded for one cycle, chosen on the screen (a CPE file names its cycle and must match; an
  exchange-rate file may hold several cycles, and only the chosen one is read);
- a 5 Key file also adds the sites and GLIs it uses to the Site and GLI masters when they are not there yet (existing
  master rows are never overwritten by it).

Exchange rates at 5 Key level are calculated from the currency rates (`calc_fx_key`), per cycle, after every load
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
    m = re.fullmatch(r"Q([1-4])\s*FY(\d{2})", _txt(label).replace("\xa0", " "))
    return f"FY{m.group(2)}-Q{m.group(1)}" if m else _txt(label)


def cycle_name(label) -> str:
    """'Oct 26 Cycle' or 'oct-26' -> 'Oct-26'."""
    m = re.match(r"\s*([A-Za-z]{3})[\s\-_]*(\d{2})", _txt(label))
    return f"{m.group(1).title()}-{m.group(2)}" if m else _txt(label)


def _qkey(q: str):
    m = re.match(r"FY(\d{2})-Q(\d)", q or "")
    return (int(m.group(1)), int(m.group(2))) if m else (0, 0)


def _ckey(c: str):
    mon = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"]
    m = re.match(r"([A-Za-z]{3})-(\d{2})", c or "")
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
            import psycopg
            self.conn = psycopg.connect(url, autocommit=True)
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
            import psycopg
            self._reader = psycopg.connect(self.url, autocommit=True)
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
    """One load at a time, in the background; the screen polls `status()`."""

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
    is_q = lambda xs: any(re.fullmatch(r"q[1-4] fy\d\d", x) for x in xs)  # noqa: E731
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
    if len(h1) > 2 and h1[0].endswith("cycle") and h1[2] in RATE_TYPES and any(re.fullmatch(r"q[1-4] fy\d\d", x) for x in h0):
        return "fx_currency"
    if any("snapshot" in x for x in h0) and is_q(h1):
        return "snapshot"
    # forecast volume: 'Oct 26 Cycle | Final Volume' over 'Network, PT, PC, ... quarters' (like CPE), quarter columns
    # under a 'Volume' row (like Actuals, without spend), or quarters in the first row of a sheet or file named for volume
    if any("volume" in x for x in h0) and "oc spend" not in h0 and is_q(h1):
        return "volume"
    if is_q(h0) and ("volume" in sheet or "volume" in filename.lower()):
        return "volume"
    if any(x.endswith("cycle") for x in h0) and any(re.fullmatch(r"q[1-4] fy\d\d", x) for x in h1):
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
    on_h0 = any(re.fullmatch(r"q[1-4] fy\d\d", _norm(x)) for x in head[0])
    qrow = head[0] if on_h0 else head[1]
    cols = [(i, quarter(q)) for i, q in enumerate(qrow) if i and re.fullmatch(r"q[1-4] fy\d\d", _norm(q))]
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
    if not re.fullmatch(r"[A-Z][a-z]{2}-\d{2}", snap or "") or _ckey(snap) == (0, 0):
        raise LoadError(f"{src}: the first cell must name the snapshot's cycle, e.g. 'Aug 26 Cycle | Snapshot'.")
    if cycle and _ckey(snap) >= _ckey(cycle):
        raise LoadError(f"{src} is a snapshot of {snap}, but the current cycle is {cycle}: a snapshot must be of an earlier "
                        "cycle.")
    cur, cols = "", []
    for i, (m, q) in enumerate(zip(head[0], head[1])):
        if i == 0:
            continue
        cur = SNAPSHOT_MEASURES.get(_norm(m), cur) if _norm(m) else cur
        if cur and re.fullmatch(r"q[1-4] fy\d\d", _norm(q)):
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
    cols = [(i, quarter(q)) for i, q in enumerate(head[1]) if re.fullmatch(r"q[1-4] fy\d\d", _norm(q))]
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
    qcols = [(i, quarter(h)) for i, h in enumerate(head[0]) if re.fullmatch(r"q[1-4] fy\d\d", _norm(h))]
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
    w = csv.DictWriter(buf, fieldnames=db.columns(name, cycle), extrasaction="ignore", lineterminator="\n")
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
