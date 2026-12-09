"""Planning workspace: the input tables of every cycle, the cycle workflow, file loads with checks and preview,
planner edits, and an audit log.

Storage sits behind `Store`, so the files used now (FileStore) can be swapped for PostgreSQL without touching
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
Q_RX = re.compile(r"^(?:FY)?\d{2,4}-?Q[1-4]$", re.I)
M_RX = re.compile(r"^\d{4}-\d{2}$")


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
            f.write(json.dumps(rec) + "\n")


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
        """An empty store is seeded from `seed_files` (table name -> CSV bytes), or from the made-up demo data.
        `master` (a callable returning the Data screen's MasterDB) makes the calculation run on the Data screen's tables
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
