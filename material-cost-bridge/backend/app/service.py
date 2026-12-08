"""Dataset handling around the pure engines: load inputs, run the model, run a comparison, cache results.

A dataset is either
  * model inputs: the tables of engine/pipeline.INPUTS (a folder, or a .zip of CSVs) -> Forecast Engine
    (04.02) + price validation run here, then the impact modules; or
  * engine-ready rows: one CSV with the impacts.py input columns (forecast price already computed elsewhere).
"""

from __future__ import annotations

import io
import re
import zipfile
from dataclasses import dataclass, field
from datetime import datetime
from pathlib import Path

import numpy as np
import pandas as pd

from engine import impacts, nmci_breakdown, pipeline
from engine.embedded import embedded_key

ATTRS = ["material", "category", "site", "country", "supplier", "payment_term", "uom", "org_currency", "local_currency"]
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
    "feedstock", "component", "model", "lag", "item", "embedded_key", "pam_key", "country_code", "supplier_code", "muc",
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


def _normalise(rows: pd.DataFrame) -> pd.DataFrame:
    df = rows.copy()
    for c in ATTRS:
        df[c] = df[c].fillna("Unassigned").astype(str) if c in df.columns else "Unassigned"
    for c in TRACE_STR:
        df[c] = df[c].fillna("").astype(str) if c in df.columns else ""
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
            "quarters": self.quarters,
            "dimensions": {a: sorted(r[a].unique().tolist()) for a in ATTRS},
            "actualised": {c: sorted(r[(r.cycle == c) & r.actualised]["quarter"].unique(), key=impacts.quarter_index)
                           for c in self.cycles},
        }

    def lines(self, mode: str, current: str, base: str | None) -> list[dict]:
        k = (id(self), self.loaded_at, mode, current, base if mode == "coc" else None)
        if k not in _cache:
            if len(_cache) > 64:
                _cache.clear()
            _cache[k] = _run(self, mode, current, base).to_dict(orient="records")
        return _cache[k]


_cache: dict[tuple, list[dict]] = {}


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
        return nmci_breakdown.coc(lines, cur, ds.rows[ds.rows.cycle == base])
    return (nmci_breakdown.yoy if mode == "yoy" else nmci_breakdown.qoq)(lines, cur)


def _run(ds: Dataset, mode: str, current: str, base: str | None) -> pd.DataFrame:
    if mode not in MODES:
        raise DataError(f"Unknown comparison '{mode}'.")
    cycles = ds.cycles
    if current not in cycles:
        raise DataError(f"Unknown cycle '{current}'.")
    cur = ds.rows[ds.rows.cycle == current]
    if mode == "coc":
        if not base or base not in cycles:
            raise DataError("Cycle on cycle needs a base cycle.")
        if base == current:
            raise DataError("Base cycle must differ from the current cycle.")
        out = impacts.coc(cur, ds.rows[ds.rows.cycle == base])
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
    pick = pd.concat([k[k["model"] != ""].groupby("category").head(2), k[k["model"] == ""].head(2)])
    keys, models = set(pick["key"]), set(pick["model"]) - {""}
    emb = set(embedded_key(pick))
    for n, df in t.items():
        if "key" in df.columns:
            t[n] = df[df["key"].isin(keys)]
        elif n in ("models", "model_feedstocks", "model_conversion", "price_index"):
            t[n] = df[df["model"].isin(models)]
        elif n == "embedded_exposure":
            t[n] = df[df["embedded_key"].isin(emb)]
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as z:
        for name, df in t.items():
            z.writestr(f"{name}.csv", df.to_csv(index=False))
        for name, cols in pipeline.OPTIONAL.items():       # optional tables: headers only
            z.writestr(f"{name}.csv", ",".join(cols) + "\n")
    return buf.getvalue()
