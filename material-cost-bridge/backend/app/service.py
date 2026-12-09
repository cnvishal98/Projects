"""Dataset handling around the pure engines: load inputs, run the model, run a comparison, cache results.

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
    for fmt, rx in (("%b-%y", r"^[A-Za-z]{3}-\d{2}"), ("%Y-%m", r"^\d{4}-\d{2}")):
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
            bad = ~df["quarter"].astype(str).str.match(r"^(?:FY)?\d{2,4}-?Q[1-4]$", case=False)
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
    bad_q = ~df["quarter"].astype(str).str.match(r"^(?:FY)?\d{2,4}-?Q[1-4]$", case=False)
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
    return _compact_frame(df)      # the other yes / no columns (blank on snapshot rows) as categories: memory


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
            _cache[k] = _cache.pop(k)                      # most recently used last
            return _cache[k]
        with _frame_locks.setdefault(k, threading.Lock()):     # several screens asking at once: calculated once
            if k not in _cache:
                fp, saved = getattr(self, "fingerprint", None), getattr(self, "saved", None)
                df = saved.frame(fp, k[2:]) if fp and saved else None
                if df is None:
                    df = _run(self, mode, current, base)
                    if fp and saved:
                        saved.save_frame(fp, k[2:], df)
                while len(_cache) >= KEEP_FRAMES:          # memory: only the latest few (older ones come back from saved results)
                    old = next(iter(_cache))
                    del _cache[old]
                    _frame_locks.pop(old, None)
                _cache[k] = df
        return _cache[k]

    def lines(self, mode: str, current: str, base: str | None) -> list[dict]:
        return _records(self.frame(mode, current, base))

    def agg(self, mode: str, current: str, base: str | None, **kw) -> dict:
        return aggregate(self.frame(mode, current, base), **kw)


_cache: dict[tuple, pd.DataFrame] = {}
KEEP_FRAMES = 4      # comparisons kept in memory (the background recalculation redoes the last 4 the screens used)


def _records(df: pd.DataFrame) -> list[dict]:
    """Rows for JSON: categories back to plain values, missing values as None."""
    return _plain(df).replace({np.nan: None}).to_dict(orient="records")


def _compact_frame(df: pd.DataFrame) -> pd.DataFrame:
    """A comparison kept in memory: repeated text and yes / no columns (with blanks) as categories, numbers stay numbers."""
    for c in df.columns:
        s = df[c]
        if isinstance(s.dtype, pd.CategoricalDtype) or pd.api.types.is_numeric_dtype(s) or pd.api.types.is_bool_dtype(s):
            continue
        vals = s.dropna()
        if pd.api.types.is_string_dtype(s) or vals.map(type).isin([str, bool]).all():
            df[c] = s.astype("category")
    return df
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
    """Lines added up by `by` (attributes, key, quarter), for the chosen quarters and filters. Rows look like lines:
    the grouped attributes are filled, the others blank; money and volumes are sums, prices EUR per unit. Each row
    also counts what needs attention (ex_<kind>_keys, ex_<kind>_amt, ex_jump_move). `top` keeps the largest rows
    by |metric| (change or a driver, as an effect on spend). With `cap`, a grouping by key that would give more rows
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
        return {"rows": _records(rows), "total": len(L), "keys_omitted": len(L) > len(rows), "by": by}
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
    return {"rows": _records(out), "total": total, "keys_omitted": omitted, "by": by}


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
    return _compact_frame(out)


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
            z.writestr(f"{name}.csv", ",".join(cols) + "\n")
    return buf.getvalue()
