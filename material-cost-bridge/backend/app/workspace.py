"""Planning workspace: the input tables of every cycle, the cycle workflow, file loads with checks and preview,
planner edits, approvals of flagged prices, and an audit log.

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

from app import service
from engine import pipeline

# ---------- cycle workflow ----------

STATES = ["setup", "loading", "calculated", "buyer_input", "validation", "locked", "closed"]
STATE_LABEL = {"setup": "Setup", "loading": "Loading", "calculated": "Calculated", "buyer_input": "Buyer input",
               "validation": "Validation", "locked": "Locked", "closed": "Closed"}
# action: (from state, to state, roles, label)
ACTIONS = {
    "start_loading": ("setup", "loading", {"fpa"}, "Start loading data"),
    "calculate": ("loading", "calculated", {"fpa", "data"}, "Run the calculation"),
    "back_to_loading": ("calculated", "loading", {"fpa"}, "Back to loading"),
    "open_input": ("calculated", "buyer_input", {"fpa"}, "Open buyer input"),
    "start_validation": ("buyer_input", "validation", {"fpa"}, "Close input and start validation"),
    "reopen_input": ("validation", "buyer_input", {"fpa"}, "Reopen buyer input"),
    "lock": ("validation", "locked", {"fpa"}, "Lock the cycle"),
    "unlock": ("locked", "validation", {"fpa"}, "Unlock"),
    "close": ("locked", "closed", {"fpa"}, "Close and freeze"),
}
RUN_STATES = {"calculated", "buyer_input", "validation", "locked", "closed"}   # cycles the model calculates

ROLES = {"admin": "Model owner", "data": "Data integration", "analyst": "Commodity analyst", "buyer": "Buyer",
         "approver": "Approver", "fpa": "FP&A", "viewer": "Viewer"}

# ---------- tables ----------
# kind: master (all year), transaction (loaded each cycle), planner (typed in during buyer input), parameter
T = dict
TABLES: dict[str, dict] = {
    "keys": T(label="Material keys and attributes", kind="master", owners={"admin"}, nk=["key"]),
    "currencies": T(label="Currencies", kind="master", owners={"admin"}, nk=["currency"]),
    "gli_parameters": T(label="GLI Top/Tail cut-off by category", kind="master", owners={"admin"}, nk=["category"]),
    "validation_limits": T(label="Price validation limits", kind="master", owners={"admin"}, nk=["table", "country", "group"]),
    "deviation_bands": T(label="Code churn deviation bands", kind="master", owners={"admin"}, nk=["category"]),
    "models": T(label="Cost models", kind="master", owners={"analyst"}, nk=["model"]),
    "model_feedstocks": T(label="Cost model recipes (feedstocks)", kind="master", owners={"analyst"}, nk=["model", "feedstock"]),
    "model_conversion": T(label="Cost model conversion weights", kind="master", owners={"analyst"}, nk=["model", "component"]),
    "commodities": T(label="Commodities", kind="master", owners={"analyst"}, nk=["feedstock"]),
    "snapshot_first_cycle": T(label="Opening snapshot (first cycle)", kind="master", owners={"admin"}, nk=["key", "quarter"]),
    "actuals": T(label="Actual purchases", kind="transaction", owners={"data"}, nk=["key", "quarter"]),
    "forecast_volume": T(label="Forecast volume", kind="transaction", owners={"data"}, nk=["cycle", "key", "quarter"]),
    "fx": T(label="FX rates", kind="transaction", owners={"data"}, nk=["cycle", "currency", "quarter"]),
    "cpe_prices": T(label="Contract prices (CPE)", kind="transaction", owners={"buyer", "data"}, nk=["cycle", "key", "quarter"]),
    "commodity_prices": T(label="Commodity prices", kind="transaction", owners={"analyst"}, nk=["cycle", "feedstock", "month"]),
    "conversion_cost": T(label="Conversion cost movement", kind="transaction", owners={"analyst"}, nk=["cycle", "component", "country", "quarter"]),
    "price_index": T(label="Price indices", kind="transaction", owners={"analyst"}, nk=["cycle", "model", "quarter"]),
    "embedded_exposure": T(label="Embedded currency exposure", kind="transaction", owners={"analyst"}, nk=["cycle", "embedded_key", "currency", "quarter"]),
    "commodity_buyer_input": T(label="Buyer quarter-on-quarter %", kind="planner", owners={"buyer"}, nk=["cycle", "feedstock", "quarter"]),
    "overrides": T(label="Override prices", kind="planner", owners={"buyer"}, nk=["cycle", "key", "quarter"]),
    "index_overrides": T(label="Index overrides", kind="planner", owners={"analyst"}, nk=["cycle", "model", "quarter", "item"]),
    "gli_overrides": T(label="GLI class overrides", kind="planner", owners={"buyer"}, nk=["cycle", "country", "material_code"]),
    "approvals": T(label="Price approvals", kind="approval", owners={"approver"}, nk=["cycle", "key", "quarter"]),
    "cycles": T(label="Cycle settings", kind="parameter", owners={"fpa"}, nk=["cycle"]),
}
COLUMNS = {**pipeline.INPUTS, **pipeline.OPTIONAL}
# when each kind of cycle-scoped table may change, by the cycle's state
OPEN_FOR = {"transaction": {"setup", "loading", "calculated"}, "planner": {"buyer_input"}, "approval": {"validation"},
            "parameter": {"setup", "loading", "calculated", "buyer_input", "validation"}}
# per-cycle tables a cycle needs before it can be calculated
REQUIRED_FOR_RUN = ["forecast_volume", "fx", "commodity_prices", "conversion_cost", "price_index", "embedded_exposure",
                    "commodity_buyer_input"]
CARRY_FORWARD = ["commodity_buyer_input", "conversion_cost", "price_index", "embedded_exposure", "index_overrides",
                 "gli_overrides"]

NUMERIC = set(pipeline.NUMERIC)
BOOLEAN = {"heavy", "consider_gli_code_churn", "snapshot_only", "apply_price_validation", "model_logic", "approved",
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
        import shutil
        shutil.rmtree(self.root, ignore_errors=True)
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
                self._ds = None
                raise
    return run


class Workspace:
    def __init__(self, store: MemoryStore, seed_files: dict[str, bytes] | None = None, source: str | None = None,
                 seed_state: dict | None = None):
        """An empty store is seeded from `seed_files` (table name -> CSV bytes), or from the made-up demo data."""
        self.store = store
        self.pending: dict[str, dict] = {}
        self._ds: service.Dataset | None = None
        self._lock = threading.RLock()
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
        if not store.read_doc("cycle_state", {}):
            cyc = list(self.tables["cycles"]["cycle"])
            st = seed_state or {c: ("buyer_input" if c == cyc[-1] else "closed") for c in cyc}
            store.write_doc("cycle_state", {c: {"state": s, "history": [{"time": now(), "user": "system", "to": s}]}
                                            for c, s in st.items()})

    # ----- helpers -----
    @property
    def cycle_state(self) -> dict:
        return self.store.read_doc("cycle_state", {})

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
        self.store.write_doc("cycle_state", cs)

    def _audit(self, user: str, role: str, action: str, **kw) -> None:
        self.store.append("audit", {"time": now(), "user": user, "role": role, "action": action, **kw})

    def _save(self, name: str, df: pd.DataFrame) -> None:
        df = df.reset_index(drop=True)
        self.tables[name] = df
        self.store.write_table(name, df)
        self._ds = None

    def _check_role(self, role: str, owners: set[str]) -> None:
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
                raise service.DataError(f"Cycle '{c}' doesn't exist. Start it on the Cycles screen first.")
            if st not in OPEN_FOR[kind]:
                need = " or ".join(STATE_LABEL[s] for s in STATES if s in OPEN_FOR[kind])
                raise Denied(f"{TABLES[name]['label']} for {c} can't change now: the cycle is {STATE_LABEL[st]}. "
                             f"It must be {need}.")

    # ----- model run -----
    def dataset(self) -> service.Dataset:
        if self._ds is None:
            self._ds = self._run()
        return self._ds

    def _run(self, extra: str | None = None) -> service.Dataset:
        cs = self.cycle_state
        run = [c for c in self.tables["cycles"]["cycle"] if cs.get(c, {}).get("state") in RUN_STATES or c == extra]
        t = {n: df for n, df in self.tables.items() if n in COLUMNS}
        t["cycles"] = t["cycles"][t["cycles"]["cycle"].isin(run)]
        files = {n: df.to_csv(index=False).encode() for n, df in t.items()}
        rows = service.run_model(service.read_model_inputs(files))
        # closed cycles show their frozen numbers, not a recalculation
        frozen = self.store.read_doc("frozen", {})
        keep = [rows[~rows["cycle"].isin(frozen)]]
        for c, csv in frozen.items():
            if c in set(rows["cycle"]):
                f = pd.read_csv(io.StringIO(csv), dtype={k: str for k in ["cycle", "key", "quarter", *service.ATTRS]})
                keep.append(f)
        rows = pd.concat(keep, ignore_index=True)
        m = self.store.read_doc("meta", {})
        return service.Dataset(rows, source=m.get("source", "Planning workspace"), is_demo=bool(m.get("is_demo")),
                               model_run=True)

    # ----- reads -----
    def info(self) -> dict:
        cs = self.cycle_state
        cyc = self.tables["cycles"]
        out = []
        for _, r in cyc.iterrows():
            c = r["cycle"]
            s = cs.get(c, {"state": "setup", "history": []})
            out.append({
                "cycle": c, "state": s["state"], "label": STATE_LABEL[s["state"]], "history": s["history"][-12:],
                "settings": {k: r[k] for k in cyc.columns if k != "cycle"},
                "readiness": [{"table": n, "label": TABLES[n]["label"],
                               "rows": int((self.tables[n]["cycle"] == c).sum())} for n in REQUIRED_FOR_RUN],
                "actions": [{"id": a, "label": v[3], "roles": sorted(v[2] | {"admin"})}
                            for a, v in ACTIONS.items() if v[0] == s["state"]],
                "frozen": c in self.store.read_doc("frozen", {}),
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
        if "model" in df.columns and name not in ("models",):
            flag((df["model"] != "") & ~df["model"].isin(set(self.tables["models"]["model"])), "cost model not in the cost models table")
        if "feedstock" in df.columns and name not in ("commodities", "model_feedstocks"):
            flag(~df["feedstock"].isin(set(self.tables["commodities"]["feedstock"])), "commodity not in the commodities table")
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
        self._ds = None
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

    # ----- validation flags and approvals -----
    def flags(self, cycle: str) -> dict:
        ds = self.dataset()
        r = ds.rows[ds.rows["cycle"] == cycle]
        reviews = {(x["key"], x["quarter"]): x for x in self.store.read_doc("reviews", {}).get(cycle, [])}
        f = r[(r["coc_outlier"]) | (r["nmci_outlier"]) | (r["approved"] & ~r["actualised"])]
        lim = self.tables["validation_limits"]
        settings = self.tables["cycles"].set_index("cycle")
        on = cycle in settings.index and str(settings.at[cycle, "apply_price_validation"]).lower() == "true"
        out = []
        for _, x in f.sort_values(["category", "key", "quarter"]).iterrows():
            fp = x["category"] == "Finished Products"            # limits by market (03.12), else by category (03.11)
            grp, tbl = (x.get("market", ""), "03.12") if fp else (x["category"], "03.11")
            L = lim[(lim["country"] == x["country"]) & (lim["group"] == grp)
                    & (lim["table"].map(lambda v: f"{float(v):05.2f}" if str(v).replace(".", "", 1).isdigit() else str(v)) == tbl)]
            l0 = L.iloc[0] if len(L) else None
            rv = reviews.get((x["key"], x["quarter"]))
            status = "approved" if x["approved"] else (rv["status"] if rv else "open")
            out.append({
                "key": x["key"], "quarter": x["quarter"], "material": x["material"], "category": x["category"],
                "country": x["country"], "supplier": x["supplier"], "price_source": x["price_source"],
                "forecast_price": float(x["forecast_price"]), "prev_price_oc": float(x["prev_price_oc"]),
                "coc_movement": float(x["coc_movement"]), "nmci": float(x["nmci_pre_validation"]),
                "coc_outlier": bool(x["coc_outlier"]), "nmci_outlier": bool(x["nmci_outlier"]),
                "coc_limit": [float(l0["coc_min"]), float(l0["coc_max"])] if l0 is not None else None,
                "nmci_limit": [float(l0["nmci_min"]), float(l0["nmci_max"])] if l0 is not None else None,
                "currency": x["org_currency"], "status": status,
                "comment": rv.get("comment") if rv else None, "by": rv.get("user") if rv else None,
                "time": rv.get("time") if rv else None,
            })
        return {"cycle": cycle, "state": self.state_of(cycle), "validation_on": on, "flags": out}

    @_action
    def decide(self, cycle: str, key: str, quarter: str, decision: str, comment: str, user: str, role: str) -> dict:
        self._check_role(role, TABLES["approvals"]["owners"])
        self._check_open("approvals", {cycle})
        if decision not in ("approve", "send_back", "reopen"):
            raise service.DataError("Decision must be approve, send_back or reopen.")
        if decision == "send_back" and not comment.strip():
            raise service.DataError("Say what the buyer should fix.")
        ap = self.tables["approvals"]
        hit = (ap["cycle"] == cycle) & (ap["key"] == key) & (ap["quarter"] == quarter)
        new = ap[~hit]
        if decision == "approve":
            new = pd.concat([new, pd.DataFrame([{"cycle": cycle, "key": key, "quarter": quarter, "approved": "True"}])],
                            ignore_index=True)
        self._save("approvals", new)
        rv = self.store.read_doc("reviews", {})
        lst = [x for x in rv.get(cycle, []) if (x["key"], x["quarter"]) != (key, quarter)]
        if decision != "reopen":
            lst.append({"key": key, "quarter": quarter, "status": "approved" if decision == "approve" else "sent_back",
                        "comment": comment.strip() or None, "user": user, "time": now()})
        rv[cycle] = lst
        self.store.write_doc("reviews", rv)
        self._audit(user, role, decision, table="approvals", cycle=cycle, row={"key": key, "quarter": quarter},
                    reason=comment.strip() or None)
        return {"ok": True}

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
        if action == "calculate":
            empty = [TABLES[n]["label"] for n in REQUIRED_FOR_RUN if not (self.tables[n]["cycle"] == cycle).any()]
            if empty:
                raise service.DataError(f"{cycle} has no data yet for: {', '.join(empty)}. Load those first.")
            self._run(extra=cycle)                    # raises DataError if the model can't run
        if action == "start_validation":
            sent_back = [x for x in self.store.read_doc("reviews", {}).get(cycle, []) if x["status"] == "sent_back"]
            if sent_back:
                note = note or f"{len(sent_back)} line(s) were sent back earlier"
        if action == "lock":
            fl = [f for f in self.flags(cycle)["flags"] if f["status"] != "approved"]
            if fl:
                raise service.DataError(f"{len(fl)} flagged price(s) are not approved yet. Approve them, or send them "
                                        f"back and reopen buyer input.")
        if action == "close":
            ds = self.dataset()
            frozen = self.store.read_doc("frozen", {})
            frozen[cycle] = ds.rows[ds.rows["cycle"] == cycle].to_csv(index=False)
            self.store.write_doc("frozen", frozen)
        self._set_state(cycle, to, user, note)
        self._ds = None
        self._audit(user, role, "cycle", cycle=cycle, detail=f"{label}: {STATE_LABEL[frm]} → {STATE_LABEL[to]}",
                    reason=note or None)
        return {"ok": True, "state": to}

    @_action
    def new_cycle(self, cycle: str, cycle_month: str, actualised_quarters: int, copy_from: str | None,
                  user: str, role: str) -> dict:
        self._check_role(role, {"fpa"})
        cycle = cycle.strip()
        cyc = self.tables["cycles"]
        if not re.match(r"^[A-Za-z]{3}-\d{2}$", cycle):
            raise service.DataError("Name the cycle like Dec-26.")
        if cycle in set(cyc["cycle"]):
            raise service.DataError(f"{cycle} already exists.")
        if not M_RX.match(cycle_month):
            raise service.DataError("Cycle month must look like 2026-12.")
        src = copy_from or cyc["cycle"].iloc[-1]
        if src not in set(cyc["cycle"]):
            raise service.DataError(f"Unknown cycle '{src}'.")
        base = cyc[cyc["cycle"] == src].iloc[0].to_dict()
        row = {**base, "cycle": cycle, "cycle_month": cycle_month, "actualised_quarters": str(int(actualised_quarters)),
               "snapshot_only": "False"}
        self._save("cycles", pd.concat([cyc, pd.DataFrame([row])], ignore_index=True))
        copied = {}
        for n in CARRY_FORWARD:
            df = self.tables[n]
            part = df[df["cycle"] == src].assign(cycle=cycle)
            if len(part):
                self._save(n, pd.concat([df, part], ignore_index=True))
                copied[n] = int(len(part))
        self._set_state(cycle, "setup", user, f"copied settings from {src}")
        self._audit(user, role, "new_cycle", cycle=cycle, detail=f"Started from {src}; carried forward "
                    + ", ".join(f"{TABLES[n]['label'].lower()} ({k})" for n, k in copied.items()))
        return {"ok": True, "copied": copied}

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
