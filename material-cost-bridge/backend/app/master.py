"""Master and transaction data at 5 Key level, kept in a database (not in memory, not on screen in full).

Reads the planning-model exports as they come out of Anaplan (one workbook per page) and stores clean tables:

    site        02.01 Site master                 site_code, name, country, bu
    gli         02.02 GLI / FG master             gli_code, description, network, pt, pc, market, category, ...
    five_key    02.03 5 Key master                key (GLI-Site-UOM-Incoterm-OC) and its attributes
    actuals     03.01 Actuals                     key, quarter, volume, OC / EUR price and spend (non-zero rows only)
    cpe         03.03 CPE                         cycle, key, quarter, cpe_price_oc (non-zero rows only)
    fx_key      03.05 Exchange rate at 5 Key      key -> one rate set per rate type
    fx_rates                                     rate_set, rate_type, cycle, quarter, rate

Exchange rates at 5 Key level repeat a few dozen distinct patterns across 100k+ keys, so each pattern is stored once
(fx_rates) and every key points at its patterns (fx_key); the per-key view is rebuilt on read.

Storage: SQLite at backend/.workspace/master.sqlite (nothing to install), or PostgreSQL when MCB_DATABASE_URL is set.

Not imported on purpose: a 'Mapping' sheet (links masked codes back to original codes and names) and the 'Sheet 1'
of the 5 Key workbook that still uses the original codes. Buyer e-mail addresses become 'Buyer 1', 'Buyer 2', ...
"""

from __future__ import annotations

import io
import re
import sqlite3
import threading
import time
from datetime import datetime, timezone
from pathlib import Path

SCHEMA = {
    "site": ("02.01 Site master", "master", ["site_code", "name", "country", "bu"]),
    "gli": ("02.02 GLI / FG master", "master",
            ["gli_code", "description", "network", "pt", "pc", "market", "category", "interspec_code",
             "interspec_description"]),
    "five_key": ("02.03 5 Key master", "master",
                 ["key", "gli_code", "site_code", "uom", "incoterm_code", "oc", "description", "network", "pt", "pc",
                  "incoterm", "buyer", "net_productivity_l1", "net_productivity_l2", "bu", "country", "site", "supplier",
                  "gli_classification"]),
    "actuals": ("03.01 Actuals", "transaction",
                ["key", "quarter", "volume", "oc_price", "oc_spend", "eur_price", "eur_spend"]),
    "cpe": ("03.03 CPE", "transaction", ["cycle", "key", "quarter", "cpe_price_oc"]),
    "fx_key": ("03.05 Exchange rate at 5 Key level", "transaction",
               ["key", "oc_to_eur", "oc_to_eur_no_triangulation", "lc_to_eur", "end_rate_to_lc"]),
    "fx_rates": ("Exchange rate sets", "hidden", ["rate_set", "rate_type", "cycle", "quarter", "rate"]),
}
NUMERIC = {"volume", "oc_price", "oc_spend", "eur_price", "eur_spend", "cpe_price_oc", "rate"}
FX_TYPES = {"OC to EUR": "oc_to_eur", "OC to EUR(w/o Triangulation)": "oc_to_eur_no_triangulation",
            "LC to EUR": "lc_to_eur", "End Rate to LC": "end_rate_to_lc"}
SKIPPED_SHEETS = {"mapping", "sheet 1"}


class ImportError_(Exception):
    pass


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
    """Anaplan exports carry a top-level total row ('All'); it is not a real key."""
    return _txt(v).lower() in {"all", "total"}


def _norm(h) -> str:
    return re.sub(r"[^a-z0-9]+", " ", _txt(h).lower()).strip()


def quarter(label) -> str:
    """'Q1 FY25' -> 'FY25-Q1' (the app's quarter format)."""
    m = re.fullmatch(r"Q([1-4])\s*FY(\d{2})", _txt(label).replace("\xa0", " "))
    return f"FY{m.group(2)}-Q{m.group(1)}" if m else _txt(label)


def cycle(label) -> str:
    """'Oct 26 Cycle' -> 'Oct-26'."""
    m = re.match(r"([A-Za-z]{3})\s*(\d{2})", _txt(label))
    return f"{m.group(1).title()}-{m.group(2)}" if m else _txt(label)


# ---------- database ----------
class MasterDB:
    def __init__(self, path: Path | None = None, url: str | None = None):
        self.url, self.lock = url, threading.RLock()
        if url:
            import psycopg
            self.conn = psycopg.connect(url, autocommit=True)
            self.ph, self.kind = "%s", "postgres"
        else:
            path = Path(path)
            path.parent.mkdir(parents=True, exist_ok=True)
            self.conn = sqlite3.connect(str(path), check_same_thread=False, timeout=60)
            self.conn.execute("PRAGMA journal_mode=WAL")
            self.ph, self.kind = "?", "sqlite"
        self._ddl()

    def _x(self, sql: str, args=()):
        return self.conn.execute(sql.replace("?", self.ph), args)

    def _ddl(self) -> None:
        with self.lock:
            self._x("CREATE TABLE IF NOT EXISTS md_tables (name text PRIMARY KEY, rows integer, source text, loaded_at text)")
            for name, (_, _, cols) in SCHEMA.items():
                coldefs = ", ".join(f"{c} {'double precision' if c in NUMERIC else 'text'}" for c in cols)
                self._x(f"CREATE TABLE IF NOT EXISTS md_{name} ({coldefs})")
            for t, c in [("five_key", "key"), ("five_key", "site_code"), ("five_key", "gli_code"), ("site", "site_code"),
                         ("gli", "gli_code"), ("actuals", "key"), ("cpe", "key"), ("fx_key", "key"), ("fx_rates", "rate_set")]:
                self._x(f"CREATE INDEX IF NOT EXISTS md_{t}_{c} ON md_{t} ({c})")
            if self.kind == "sqlite":
                self.conn.commit()

    def replace(self, name: str, rows: list[tuple], source: str, cycle: str | None = None) -> int:
        """Replaces the table, or with `cycle` only that cycle's rows (CPE is loaded one cycle at a time)."""
        cols = SCHEMA[name][2]
        where, args = (" WHERE cycle = ?", (cycle,)) if cycle else ("", ())
        with self.lock:
            if self.kind == "sqlite":
                with self.conn:
                    self.conn.execute(f"DELETE FROM md_{name}{where}", args)
                    self.conn.executemany(f"INSERT INTO md_{name} VALUES ({', '.join('?' * len(cols))})", rows)
                    total = self.conn.execute(f"SELECT COUNT(*) FROM md_{name}").fetchone()[0]
                    self.conn.execute("INSERT OR REPLACE INTO md_tables VALUES (?, ?, ?, ?)", (name, total, source, now()))
            else:
                with self.conn.transaction(), self.conn.cursor() as cur:
                    cur.execute(f"DELETE FROM md_{name}{where.replace('?', '%s')}", args)
                    with cur.copy(f"COPY md_{name} ({', '.join(cols)}) FROM STDIN") as cp:
                        for r in rows:
                            cp.write_row(r)
                    cur.execute(f"SELECT COUNT(*) FROM md_{name}")
                    total = cur.fetchone()[0]
                    cur.execute("""INSERT INTO md_tables VALUES (%s, %s, %s, %s) ON CONFLICT (name) DO UPDATE
                                   SET rows = EXCLUDED.rows, source = EXCLUDED.source, loaded_at = EXCLUDED.loaded_at""",
                                (name, total, source, now()))
        return len(rows)

    def tables(self) -> list[dict]:
        with self.lock:
            info = {r[0]: r for r in self._x("SELECT name, rows, source, loaded_at FROM md_tables").fetchall()}
        out = []
        for name, (label, section, cols) in SCHEMA.items():
            if section == "hidden":
                continue
            r = info.get(name)
            out.append({"name": name, "label": label, "section": section, "columns": view_columns(name),
                        "rows": int(r[1]) if r else 0, "source": r[2] if r else None, "loaded_at": r[3] if r else None})
        return out

    # ----- checks before a cycle -----
    def checks(self) -> list[dict]:
        """Cross-table checks a data maintainer runs before a cycle opens. Each: what, how many fail, a few examples."""
        loaded = {t["name"]: t["rows"] for t in self.tables()}
        out = []

        def check(title: str, needs: list[str], sql_from: str, example_col: str, why: str) -> None:
            if not all(loaded.get(n) for n in needs):
                out.append({"title": title, "status": "waiting", "count": None, "examples": [], "why": why,
                            "needs": [SCHEMA[n][0] for n in needs if not loaded.get(n)]})
                return
            with self.lock:
                n = self._x(f"SELECT COUNT(*) FROM (SELECT DISTINCT {example_col} {sql_from}) t").fetchone()[0]
                ex = [r[0] for r in self._x(f"SELECT DISTINCT {example_col} {sql_from} LIMIT 5").fetchall()]
            out.append({"title": title, "status": "ok" if n == 0 else "issue", "count": int(n), "examples": ex, "why": why,
                        "needs": []})

        check("Every 5 Key's site is in the Site master", ["five_key", "site"],
              "FROM md_five_key k WHERE NOT EXISTS (SELECT 1 FROM md_site s WHERE s.site_code = k.site_code)", "k.site_code",
              "Sites missing from 02.01 get no country or BU in reports.")
        check("Every 5 Key's GLI is in the GLI / FG master", ["five_key", "gli"],
              "FROM md_five_key k WHERE NOT EXISTS (SELECT 1 FROM md_gli g WHERE g.gli_code = k.gli_code)", "k.gli_code",
              "GLIs missing from 02.02 get no network, PT or PC.")
        check("Every key with actuals is in the 5 Key master", ["actuals", "five_key"],
              "FROM md_actuals a WHERE NOT EXISTS (SELECT 1 FROM md_five_key k WHERE k.key = a.key)", "a.key",
              "Actuals on unknown keys are left out of every report.")
        check("Every key with a CPE price is in the 5 Key master", ["cpe", "five_key"],
              "FROM md_cpe c WHERE NOT EXISTS (SELECT 1 FROM md_five_key k WHERE k.key = c.key)", "c.key",
              "CPE prices on unknown keys are never used.")
        check("Every key with actuals or a CPE price has exchange rates", ["fx_key", "five_key"],
              "FROM (SELECT key FROM md_actuals UNION SELECT key FROM md_cpe) u "
              "WHERE NOT EXISTS (SELECT 1 FROM md_fx_key f WHERE f.key = u.key)", "u.key",
              "Without rates the key cannot be shown in EUR.")
        check("Every 5 Key has a buyer", ["five_key"],
              "FROM md_five_key k WHERE k.buyer IS NULL OR k.buyer = ''", "k.key",
              "Lines without a buyer do not appear in anyone's cockpit.")
        check("Every 5 Key has a GLI classification (Top / Tail)", ["five_key"],
              "FROM md_five_key k WHERE k.gli_classification IS NULL OR k.gli_classification = ''", "k.key",
              "Price precedence differs for Top and Tail lines.")
        return out

    def summary(self) -> dict:
        """Headline counts for the cycle setup screen."""
        with self.lock:
            one = lambda sql: self._x(sql).fetchone()[0]  # noqa: E731
            if not one("SELECT COUNT(*) FROM md_five_key"):
                return {}
            return {
                "keys": int(one("SELECT COUNT(*) FROM md_five_key")),
                "keys_with_actuals": int(one("SELECT COUNT(DISTINCT key) FROM md_actuals")),
                "keys_with_cpe": int(one("SELECT COUNT(DISTINCT key) FROM md_cpe")),
                "buyers": int(one("SELECT COUNT(DISTINCT buyer) FROM md_five_key")),
                "currencies": int(one("SELECT COUNT(DISTINCT oc) FROM md_five_key")),
                "sites": int(one("SELECT COUNT(DISTINCT site_code) FROM md_five_key")),
                "cpe_cycles": [r[0] for r in self._x("SELECT DISTINCT cycle FROM md_cpe").fetchall()],
                "actual_quarters": sorted(r[0] for r in self._x("SELECT DISTINCT quarter FROM md_actuals").fetchall()),
            }

    # ----- reading -----
    def _where(self, name: str, q: str) -> tuple[str, list]:
        if not q:
            return "", []
        cols = [c for c in SCHEMA["five_key" if name == "fx_key" else name][2] if c not in NUMERIC][:20]
        if name == "fx_key":
            cols = ["key"]
        like = "ILIKE" if self.kind == "postgres" else "LIKE"
        terms = [t for t in q.split() if t][:5]
        parts, args = [], []
        for t in terms:
            parts.append("(" + " OR ".join(f"{c} {like} ?" for c in cols) + ")")
            args += [f"%{t}%"] * len(cols)
        return " WHERE " + " AND ".join(parts), args

    def page(self, name: str, q: str = "", offset: int = 0, limit: int = 100) -> dict:
        if name not in SCHEMA or SCHEMA[name][1] == "hidden":
            raise KeyError(name)
        limit = max(1, min(int(limit), 500))
        where, args = self._where(name, q)
        with self.lock:
            total = self._x(f"SELECT COUNT(*) FROM md_{name}{where}", args).fetchone()[0]
            rows = self._x(f"SELECT * FROM md_{name}{where} LIMIT {limit} OFFSET {max(0, int(offset))}", args).fetchall()
        cols = SCHEMA[name][2]
        recs = [dict(zip(cols, r)) for r in rows]
        if name == "fx_key":
            recs = self._fx_view(recs)
        return {"name": name, "columns": view_columns(name), "total": int(total), "offset": offset, "rows": recs}

    def _rate_sets(self, ids: set[str]) -> dict[str, dict[tuple[str, str], float]]:
        if not ids:
            return {}
        out: dict[str, dict] = {}
        with self.lock:
            marks = ", ".join("?" * len(ids))
            for s, _, c, qtr, v in self._x(f"SELECT * FROM md_fx_rates WHERE rate_set IN ({marks})", list(ids)).fetchall():
                out.setdefault(s, {})[(c, qtr)] = v
        return out

    def _fx_view(self, recs: list[dict]) -> list[dict]:
        types = list(FX_TYPES.values())
        sets = self._rate_sets({r[t] for r in recs for t in types if r[t]})
        out = []
        for r in recs:
            for t in types:
                vals = sets.get(r[t], {})
                out.append({"key": r["key"], "rate_type": t, **{f"{c} {q}": v for (c, q), v in sorted(vals.items(), key=_cq)}})
        return out

    def iter_rows(self, name: str, batch: int = 20000):
        """Every row of a table as dicts (exchange rates expanded per key), in batches; for downloads."""
        off = 0
        while True:
            p = self.page_all(name, off, batch)
            if not p:
                return
            yield from p
            off += batch

    def page_all(self, name: str, offset: int, limit: int) -> list[dict]:
        with self.lock:
            rows = self._x(f"SELECT * FROM md_{name} LIMIT {limit} OFFSET {offset}").fetchall()
        recs = [dict(zip(SCHEMA[name][2], r)) for r in rows]
        return self._fx_view(recs) if name == "fx_key" and recs else recs

    def fx_columns(self) -> list[str]:
        with self.lock:
            cq = self._x("SELECT DISTINCT cycle, quarter FROM md_fx_rates").fetchall()
        return [f"{c} {q}" for c, q in sorted(cq, key=_cq)]


def _cq(item):
    c, q = item[0] if isinstance(item[0], tuple) else tuple(item)[:2]     # ((cycle, quarter), value) or (cycle, quarter)
    mon = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"]
    cm = re.match(r"([A-Za-z]{3})-(\d{2})", c or "")
    qm = re.match(r"FY(\d{2})-Q(\d)", q or "")
    return ((int(cm.group(2)), mon.index(cm.group(1).lower())) if cm else (0, 0), (int(qm.group(1)), int(qm.group(2))) if qm else (0, 0))


def view_columns(name: str) -> list[str]:
    return ["key", "rate_type", "(cycle quarter …)"] if name == "fx_key" else SCHEMA[name][2]


# ---------- reading the Anaplan exports ----------
class Job:
    """One import at a time, in the background; the screen polls `status()`."""

    def __init__(self):
        self.state: dict = {"running": False, "log": [], "error": None, "finished": None}
        self.lock = threading.Lock()

    def status(self) -> dict:
        with self.lock:
            return {**self.state, "log": list(self.state["log"][-30:])}

    def say(self, msg: str) -> None:
        with self.lock:
            self.state["log"].append({"time": now(), "msg": msg})

    def start(self, db: MasterDB, files: list[tuple[str, Path]]) -> dict:
        with self.lock:
            if self.state["running"]:
                raise ImportError_("An import is already running. Wait for it to finish.")
            self.state = {"running": True, "log": [], "error": None, "finished": None}
        threading.Thread(target=self._run, args=(db, files), daemon=True).start()
        return self.status()

    def _run(self, db: MasterDB, files: list[tuple[str, Path]]) -> None:
        try:
            for name, path in files:
                import_file(db, name, path, self.say)
            self.say("Done.")
        except Exception as e:  # noqa: BLE001
            with self.lock:
                self.state["error"] = str(e) if isinstance(e, ImportError_) else f"{type(e).__name__}: {e}"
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
        raise ImportError_(f"Could not open as an Excel workbook ({type(e).__name__}).") from e


def import_file(db: MasterDB, filename: str, path: Path, say=print) -> list[str]:
    """Works out what the workbook is from its sheets and headers and loads it. Returns the tables written."""
    wb = _open(path)
    done: list[str] = []
    sheets = {s.lower(): s for s in wb.sheetnames}
    for low, real in sheets.items():
        if low in SKIPPED_SHEETS and "5 key - new" in sheets:
            say(f"{filename}: skipped sheet '{real}' (original codes / code mapping, not needed).")
            continue
        ws = wb[real]
        rows = ws.iter_rows(values_only=True)
        head = [next(rows, ()) for _ in range(2)]
        kind = _detect(low, head)
        if kind is None:
            say(f"{filename}: sheet '{real}' not recognised, skipped.")
            continue
        say(f"{filename}: reading '{real}' as {SCHEMA[kind if kind != 'fx' else 'fx_key'][0]}…")
        t0 = time.time()
        n = READERS[kind](db, head, rows, filename, say)
        say(f"{filename}: {n:,} rows stored ({time.time() - t0:.0f} s).")
        done.append(kind)
    wb.close()
    if not done:
        raise ImportError_(f"{filename}: no sheet looks like a Site, GLI, 5 Key, Actuals, CPE or Exchange rate export.")
    return done


def _detect(sheet: str, head: list[tuple]) -> str | None:
    h0 = [_norm(x) for x in head[0]]
    h1 = [_norm(x) for x in head[1]] if len(head) > 1 else []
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
    if any(x.endswith("cycle") for x in h0) and any(re.fullmatch(r"q[1-4] fy\d\d", x) for x in h1):
        return "fx"
    return None


def _cols(header: tuple) -> dict[str, list[int]]:
    out: dict[str, list[int]] = {}
    for i, h in enumerate(header):
        out.setdefault(_norm(h), []).append(i)
    return out


def _read_site(db, head, rows, src, say):
    c = _cols(head[0])
    get = lambda r, k: _txt(r[c[k][0]]) if k in c and c[k][0] < len(r) else ""  # noqa: E731
    out, seen = [], set()
    for r in [head[1], *rows]:
        if not r or not get(r, "site code") or get(r, "site code") in seen or _is_total(r[0]):
            continue
        seen.add(get(r, "site code"))
        out.append((get(r, "site code"), get(r, "name"), get(r, "country"), get(r, "bu")))
    return db.replace("site", out, src)


def _read_gli(db, head, rows, src, say):
    c = _cols(head[0])
    names = {"gli_code": "code", "description": "description", "network": "network", "pt": "pt", "pc": "pc",
             "market": "market", "category": "category", "interspec_code": "interspec code",
             "interspec_description": "interspec description"}
    idx = {k: c.get(v, [None])[0] for k, v in names.items()}
    if idx["interspec_description"] is None:        # long header names may be cut short in the export
        idx["interspec_description"] = next((c[k][0] for k in c if k.startswith("interspec desc")), None)
    out = []
    for r in [head[1], *rows]:
        if not r:
            continue
        rec = tuple(_txt(r[i]) if i is not None and i < len(r) else "" for i in idx.values())
        if rec[0] and not _is_total(rec[0]):
            out.append(rec)
    return db.replace("gli", out, src)


def _read_five_key(db, head, rows, src, say):
    c = _cols(head[0])
    npl = [i for k, v in c.items() if k.startswith("net productivity") for i in v]
    pick = {"key": c.get("5 key", [0])[0], "gli_code": c.get("gli code", [None])[0], "site_code": c.get("site code", [None])[0],
            "uom": c.get("uom", [None])[0], "incoterm_code": c.get("incoterm code", [None])[0], "oc": c.get("oc", [None])[0],
            "description": c.get("description", [None])[0], "network": c.get("network", [None])[0],
            "pt": c.get("pt", [None])[0], "pc": c.get("pc", [None])[0], "incoterm": c.get("incoterm", [None])[0],
            "buyer": c.get("buyer", [None])[0], "net_productivity_l1": npl[0] if npl else None,
            "net_productivity_l2": npl[1] if len(npl) > 1 else None, "bu": c.get("bu", [None])[0],
            "country": c.get("country", [None])[0], "site": c.get("site", [None])[0],
            "supplier": c.get("supplier", [None])[0], "gli_classification": c.get("gli classification", [None])[0]}
    buyers: dict[str, str] = {}
    out = []
    bi = list(pick).index("buyer")
    for r in [head[1], *rows]:
        if not r:
            continue
        rec = [_txt(r[i]) if i is not None and i < len(r) else "" for i in pick.values()]
        if not rec[0] or _is_total(rec[0]):
            continue
        b = rec[bi]
        if b:   # people's e-mail addresses are not stored: a stable label per buyer instead
            rec[bi] = buyers.setdefault(b, f"Buyer {len(buyers) + 1}")
        out.append(tuple(rec))
    if buyers:
        say(f"{src}: {len(buyers)} buyers stored as 'Buyer 1' … 'Buyer {len(buyers)}' (no e-mail addresses kept).")
    return db.replace("five_key", out, src)


def _read_actuals(db, head, rows, src, say):
    measures = {"volume": "volume", "oc price": "oc_price", "oc spend": "oc_spend", "eur price": "eur_price",
                "eur spend": "eur_spend"}
    cur, cols = "", []
    for i, (m, q) in enumerate(zip(head[0], head[1])):
        cur = _norm(m) or cur
        if i and cur in measures:
            cols.append((i, measures[cur], quarter(q)))
    qs = sorted({q for _, _, q in cols})
    out = []
    for r in rows:
        if not r or not _txt(r[0]) or _is_total(r[0]):
            continue
        by_q: dict[str, dict] = {}
        for i, m, q in cols:
            v = _num(r[i]) if i < len(r) else 0.0
            if v:
                by_q.setdefault(q, {})[m] = v
        for q in qs:
            d = by_q.get(q)
            if d:
                out.append((_txt(r[0]), q, d.get("volume", 0.0), d.get("oc_price", 0.0), d.get("oc_spend", 0.0),
                            d.get("eur_price", 0.0), d.get("eur_spend", 0.0)))
    return db.replace("actuals", out, src)


def _read_cpe(db, head, rows, src, say):
    cyc = cycle(head[0][0])
    cols = [(i, quarter(q)) for i, q in enumerate(head[1]) if re.fullmatch(r"q[1-4] fy\d\d", _norm(q))]
    out = []
    for r in rows:
        if not r or not _txt(r[0]) or _is_total(r[0]):
            continue
        for i, q in cols:
            v = _num(r[i]) if i < len(r) else 0.0
            if v:
                out.append((cyc, _txt(r[0]), q, v))
    say(f"{src}: CPE prices for the {cyc} cycle (other cycles' CPE prices are kept).")
    db.replace("cpe", out, src, cycle=cyc)
    return len(out)


def _read_fx(db, head, rows, src, say):
    cyc, cols = "", []
    for i, (cl, q) in enumerate(zip(head[0], head[1])):
        cyc = cycle(cl) if _txt(cl) else cyc
        if i >= 2 and re.fullmatch(r"q[1-4] fy\d\d", _norm(q)):
            cols.append((i, cyc, quarter(q)))
    sets: dict[tuple, str] = {}
    rates: list[tuple] = []
    per_key: dict[str, dict[str, str]] = {}
    for n, r in enumerate(rows):
        if not r or not _txt(r[0]) or _is_total(r[0]):
            continue
        col = FX_TYPES.get(_txt(r[1]))
        if col is None:
            continue
        vec = tuple(_num(r[i]) if i < len(r) else 0.0 for i, _, _ in cols)
        sid = sets.get((col, vec))
        if sid is None:
            sid = sets[(col, vec)] = f"{col}:{len(sets) + 1}"
            rates += [(sid, col, c, q, v) for (_, c, q), v in zip(cols, vec)]
        per_key.setdefault(_txt(r[0]), {})[col] = sid
        if n and n % 100000 == 0:
            say(f"{src}: {n:,} rows read…")
    keys = [(k, d.get("oc_to_eur", ""), d.get("oc_to_eur_no_triangulation", ""), d.get("lc_to_eur", ""),
             d.get("end_rate_to_lc", "")) for k, d in per_key.items()]
    db.replace("fx_rates", rates, src)
    say(f"{src}: {len(sets)} distinct rate patterns across {len(keys):,} keys.")
    return db.replace("fx_key", keys, src)


READERS = {"site": _read_site, "gli": _read_gli, "five_key": _read_five_key, "actuals": _read_actuals,
           "cpe": _read_cpe, "fx": _read_fx}


def to_csv_bytes(db: MasterDB, name: str) -> bytes:
    import csv
    buf = io.StringIO()
    cols = (["key", "rate_type", *db.fx_columns()] if name == "fx_key" else SCHEMA[name][2])
    w = csv.DictWriter(buf, fieldnames=cols, extrasaction="ignore", lineterminator="\n")
    w.writeheader()
    for r in db.iter_rows(name):
        w.writerow(r)
    return ("﻿" + buf.getvalue()).encode("utf-8")


def to_xlsx_bytes(db: MasterDB, name: str) -> bytes:
    from openpyxl import Workbook
    wb = Workbook(write_only=True)
    ws = wb.create_sheet(name)
    cols = (["key", "rate_type", *db.fx_columns()] if name == "fx_key" else SCHEMA[name][2])
    ws.append(cols)
    for r in db.iter_rows(name):
        ws.append([r.get(c) for c in cols])
    buf = io.BytesIO()
    wb.save(buf)
    return buf.getvalue()
