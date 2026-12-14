"""HTTP API for the material cost bridge and the planning workspace.

    uvicorn app.main:app --reload       (from backend/)

It also serves the built screens from backend/app/web/ (npm run build:local in frontend/), so start.bat /
start.command at the project root run the whole app on one address, http://127.0.0.1:8000.

The workspace is kept in PostgreSQL when MCB_DATABASE_URL is set (in the environment or backend/.env), otherwise in
backend/.workspace/ (files, git-ignored); MCB_STORE=memory keeps it in memory only (tests). Who is acting comes from the X-User and X-Role headers:
there is no sign-in yet, so the role is trusted as given.
"""

from __future__ import annotations

import json
import mimetypes
import os
import time
from pathlib import Path
from typing import Any, Literal

from fastapi import Body, FastAPI, File, Form, Header, HTTPException, Query, Request, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.middleware.gzip import GZipMiddleware
from fastapi.responses import JSONResponse, Response, StreamingResponse
from fastapi.staticfiles import StaticFiles

from app import assistant, auth, excel, service
from app.workspace import Denied, FileStore, MemoryStore, Workspace

app = FastAPI(title="Material Cost Bridge API", version="0.2.0")
app.add_middleware(GZipMiddleware, minimum_size=2000)   # the Bridge figures shrink from about 1.1 MB to under 200 kB
app.add_middleware(
    CORSMiddleware,
    allow_origins=["http://localhost:5173", "http://127.0.0.1:5173"],
    allow_methods=["*"],
    allow_headers=["*"],
)

@app.middleware("http")
async def time_requests(request, call_next):
    """Prints any request slower than 0.5 s (shown in the start window and backend/start-log.txt)."""
    t = time.perf_counter()
    response = await call_next(request)
    took = time.perf_counter() - t
    if took > 0.5:
        print(f"slow: {request.method} {request.url.path} took {took:.1f} s", flush=True)
    return response


@app.middleware("http")
async def require_sign_in(request, call_next):
    """With sign-in on (app/auth.py), every /api call but health, version and sign-in itself needs the session cookie;
    the signed-in email then labels the audit log in place of the name box."""
    if auth.enabled() and not auth.is_open(request.url.path) and request.method != "OPTIONS":
        email = auth.read(request.cookies.get(auth.COOKIE))
        if not email:
            return JSONResponse({"detail": "Please sign in."}, status_code=401)
        request.scope["headers"] = [(k, v) for k, v in request.scope["headers"] if k != b"x-user"] + \
            [(b"x-user", email.encode())]
    return await call_next(request)


MAX_UPLOAD = 50 * 1024 * 1024
HOSTED = os.environ.get("MCB_HOSTED") == "1"   # on a server (e.g. Render): no Edit in Excel, no files opened on this machine
NO_DEMO = os.environ.get("MCB_NO_DEMO") == "1"  # no made-up demo figures on screen (see no_data)
ROOT = Path(os.environ.get("MCB_WORKSPACE", Path(__file__).resolve().parents[1] / ".workspace"))


def _env_file() -> None:
    """Reads backend/.env (KEY=value lines, git-ignored) into the environment, without overriding what is set."""
    p = Path(__file__).resolve().parents[1] / ".env"
    if p.exists():
        for line in p.read_text(encoding="utf-8").splitlines():
            if "=" in line and not line.lstrip().startswith("#"):
                k, v = line.split("=", 1)
                os.environ.setdefault(k.strip(), v.strip().strip('"').strip("'"))


def _store():
    """PostgreSQL when MCB_DATABASE_URL is set; else files in backend/.workspace/ (or memory, for tests)."""
    _env_file()
    if os.environ.get("MCB_STORE") == "memory":
        return MemoryStore()
    if os.environ.get("MCB_DATABASE_URL"):
        from app.db import PostgresStore
        return PostgresStore(os.environ["MCB_DATABASE_URL"])
    return FileStore(ROOT)


def _md_db():
    return master()[0]   # the Data screen's database: the calculation runs on it once a cycle there is complete


state: dict[str, Any] = {"ws": Workspace(_store(), master=_md_db), "report": None}
if os.environ.get("MCB_STORE") != "memory":      # results kept between restarts (not for tests)
    from app import results as _results
    state["ws"].saved = _results.Saved(_results.default_dir(ROOT))


def ws() -> Workspace:
    return state["ws"]


def no_data() -> bool:
    """MCB_NO_DEMO=1 (the hosted app): until the Data screen has a cycle that can be calculated, the screens show
    "no data loaded" instead of the made-up demo figures. The demo workspace stays underneath: its settings and cycles
    are what Data screen loads use."""
    return NO_DEMO and state["report"] is None and not ws().on_master


def ds() -> service.Dataset:
    if no_data():
        raise HTTPException(status_code=409, detail="No data loaded yet: load master and transaction data on the Data screen.")
    return state["report"] or ws().dataset(wait=False)   # never wait for a recalculation once there is a result


def guard(fn, *a, **kw):
    try:
        return fn(*a, **kw)
    except Denied as e:
        raise HTTPException(status_code=403, detail=str(e)) from e
    except service.DataError as e:
        raise HTTPException(status_code=400, detail=str(e)) from e


async def read_upload(file: UploadFile) -> bytes:
    raw = await file.read(MAX_UPLOAD + 1)
    if len(raw) > MAX_UPLOAD:
        raise HTTPException(status_code=413, detail="File is larger than 50 MB.")
    return raw


@app.get("/api/health")
def health():
    return {"ok": True}


# ---------- sign-in (app/auth.py; on only when SUPABASE_URL is set) ----------

@app.get("/api/auth/me")
def auth_me(request: Request):
    if not auth.enabled():
        return {"enabled": False, "email": None}
    return {"enabled": True, "email": auth.read(request.cookies.get(auth.COOKIE))}   # None: not signed in (no 401: no console error on every visit)


@app.post("/api/auth/login")
def auth_login(request: Request, body: dict = Body(...)):
    if not auth.enabled():
        return {"enabled": False, "email": None}
    email, password = str(body.get("email", "")).strip(), str(body.get("password", ""))
    if not email or not password:
        raise HTTPException(status_code=400, detail="Enter your email and password.")
    try:
        email = auth.check_password(email, password)
    except auth.WrongPassword as e:
        raise HTTPException(status_code=401, detail=str(e)) from None
    except OSError as e:
        raise HTTPException(status_code=503, detail="The sign-in service could not be reached. Try again.") from e
    r = JSONResponse({"enabled": True, "email": email})
    r.set_cookie(auth.COOKIE, auth.sign(email), max_age=auth.HOURS * 3600, httponly=True, samesite="lax",
                 secure=request.url.scheme == "https", path="/")
    return r


@app.post("/api/auth/logout")
def auth_logout():
    r = JSONResponse({"ok": True})
    r.delete_cookie(auth.COOKIE, path="/")
    return r


# ---------- bridge report ----------

@app.get("/api/status")
def status():
    """Cheap, never waits: whether the figures shown are being recalculated after a change."""
    return {"updating": state["report"] is None and ws().updating}


@app.get("/api/meta")
def meta():
    d = ds()
    out = guard(d.meta)
    out["updating"] = state["report"] is None and ws().updating   # figures shown are being recalculated
    return out


@app.post("/api/agg")
def agg(body: dict = Body(...)):
    """Totals for a screen: lines added up by the attributes it shows (see service.aggregate)."""
    mode = body.get("mode", "coc")
    base = body.get("base") if mode == "coc" else None
    kw = {k: body.get(k) for k in ("quarters", "filters", "by", "metric", "top", "cap")}
    return guard(lambda: ds().agg(mode, body["current"], base, **kw))


@app.get("/api/lines")
def lines(mode: Literal["coc", "yoy", "qoq"], current: str, base: str | None = Query(default=None)):
    # The last 2 answers kept, already encoded, until the next recalculation makes a new dataset: the Bridge asks for
    # the same comparison again and again, and building plus encoding one takes about half a second on a laptop.
    # Only 2: each is about as big as the comparison itself (memory).
    d, base = ds(), (base if mode == "coc" else None)
    cache = state.setdefault("lines_cache", {})
    if cache.get("ds") is not d:
        cache.clear()
        cache["ds"] = d
    k = (mode, current, base)
    if k in cache:
        cache[k] = cache.pop(k)                      # most recently used last
    else:
        body = guard(lambda: {"mode": mode, "current": current, "base": base, "lines": d.lines(mode, current, base)})
        encoded = json.dumps(body, default=str, allow_nan=False).encode()
        del body
        while len(cache) > 2:                        # "ds" plus the 2 latest answers
            del cache[next(k2 for k2 in cache if k2 != "ds")]
        cache[k] = encoded
    return Response(cache[k], media_type="application/json")


@app.post("/api/upload")
async def upload(file: UploadFile = File(...)):
    """A .zip or .xlsx of every input table starts a new workspace from it; one engine-ready .csv is a report only."""
    raw = await read_upload(file)
    name = (file.filename or "upload").lower()
    if name.endswith(".zip") or excel.is_xlsx(name):
        if name.endswith(".zip"):
            files = guard(service.files_from_zip, raw)
        else:
            from app.workspace import TABLES
            files = guard(excel.workbook_tables, raw, set(TABLES))
        store = _store()
        store.clear()
        new = guard(Workspace, store, files, file.filename, master=_md_db)
        guard(new.dataset)
        state["ws"], state["report"] = new, None
    else:
        state["report"] = guard(service.load_upload, file.filename or "upload.csv", raw)
    return ds().meta()


@app.post("/api/reset")
def reset():
    store = _store()
    store.clear()
    state["ws"], state["report"] = Workspace(store, master=_md_db), None
    return ds().meta()


@app.get("/api/template.zip")
def template():
    return Response(service.template_zip(), media_type="application/zip",
                    headers={"Content-Disposition": 'attachment; filename="cost-bridge-inputs-template.zip"'})


# ---------- planning workspace ----------

@app.get("/api/workspace")
def workspace_info():
    return {**guard(ws().info), "no_data": no_data()}


@app.get("/api/tables")
def tables():
    return ws().table_list()


@app.get("/api/tables/{name}")
def table(name: str, cycle: str | None = None, limit: int = 5000):
    return guard(ws().table_rows, name, cycle, limit)


@app.post("/api/tables/{name}/preview")
async def preview(name: str, file: UploadFile = File(...), x_user: str = Header("unknown"), x_role: str = Header("viewer")):
    raw = await read_upload(file)
    fn = file.filename or f"{name}.csv"
    if excel.is_xlsx(fn):
        from app.workspace import TABLES
        raw = guard(excel.table_csv, raw, name, TABLES.get(name, {}).get("label", ""))
    return guard(ws().preview, name, fn, raw, x_user, x_role)


@app.post("/api/loads/{pid}/accept")
def accept(pid: str, x_user: str = Header("unknown"), x_role: str = Header("viewer")):
    out = guard(ws().accept, pid, x_user, x_role)
    state["report"] = None
    return out


@app.delete("/api/loads/{pid}")
def discard(pid: str):
    ws().discard(pid)
    return {"ok": True}


@app.put("/api/tables/{name}/row")
def upsert(name: str, body: dict = Body(...), x_user: str = Header("unknown"), x_role: str = Header("viewer")):
    rows = body.get("rows") or [body.get("row", {})]
    return guard(ws().upsert_many, name, rows, body.get("reason", ""), x_user, x_role)


@app.post("/api/tables/{name}/delete")
def delete_row(name: str, body: dict = Body(...), x_user: str = Header("unknown"), x_role: str = Header("viewer")):
    return guard(ws().delete_row, name, body.get("row", {}), body.get("reason", ""), x_user, x_role)


@app.get("/api/cycles/{cycle}/flags")
def flags(cycle: str):
    return guard(ws().flags, cycle)


@app.post("/api/cycles/{cycle}/action")
def act(cycle: str, body: dict = Body(...), x_user: str = Header("unknown"), x_role: str = Header("viewer")):
    return guard(ws().act, cycle, body.get("action", ""), x_user, x_role, body.get("note", ""))


# ---------- assistant (app/assistant.py): questions about the figures, with likely real-world reasons ----------
@app.get("/api/chat")
def chat_status():
    """Whether the assistant is on (an Anthropic API key is set) and the static demo cannot use it."""
    return {"enabled": assistant.enabled(), "model": assistant.MODEL}


@app.post("/api/chat")
def chat(body: dict = Body(...), x_buyer: str | None = Header(default=None)):
    """One question; the answer streams back as server-sent events (see assistant.chat). context: what the screen
    shows (screen, mode, current, base, period, quarters, filters); buyer: 'Working as' (only that buyer's keys)."""
    if not assistant.enabled():
        raise HTTPException(status_code=503, detail="The assistant is off: set ANTHROPIC_API_KEY in backend/.env (or the host's settings) and restart.")
    text = str(body.get("message") or "").strip()
    if not text:
        raise HTTPException(status_code=400, detail="Ask a question.")
    if len(text) > 4000:
        raise HTTPException(status_code=400, detail="Please keep the question under 4,000 characters.")
    ctx = body.get("context") if isinstance(body.get("context"), dict) else {}
    buyer = str(body.get("buyer") or x_buyer or "").strip()
    return StreamingResponse(assistant.chat(text, body.get("conversation"), ctx, buyer, ds),
                             media_type="text/event-stream", headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"})


@app.get("/api/version")
def version():
    """The code version (set by run_local.py's updater), so an open page can offer a refresh after an update."""
    try:
        v = (Path(__file__).resolve().parents[1] / ".version").read_text(encoding="utf-8").strip()
    except OSError:
        v = os.environ.get("RENDER_GIT_COMMIT", "")[:7] or "local"
    return {"version": v, "hosted": HOSTED}


# ----- downloads: every table and report, as Excel (.xlsx) or CSV -----
Fmt = Literal["xlsx", "csv"]
RESULT_COLS = ["cycle", "key", "material", "category", "site", "country", "supplier", "payment_term", "uom",
               "org_currency", "quarter", "actualised", "price_source", "price_oc", "forecast_price", "forecast_volume",
               "actual_price", "actual_volume", "actual_spend", "coc_movement", "qoq_movement", "final_net_index",
               "embedded_factor", "coc_outlier", "nmci_outlier"]


def _safe(s: str) -> str:
    return "".join(ch if ch.isalnum() or ch in "-_." else "-" for ch in s)


def _send(sheets: dict[str, "pd.DataFrame"], filename: str, fmt: str, notes=None) -> Response:
    if fmt == "csv":
        df = next(iter(sheets.values()))
        return Response(df.to_csv(index=False).encode("utf-8-sig"), media_type="text/csv",
                        headers={"Content-Disposition": f'attachment; filename="{_safe(filename)}.csv"'})
    data = excel.to_xlsx(sheets, notes)
    return Response(data, media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
                    headers={"Content-Disposition": f'attachment; filename="{_safe(filename)}.xlsx"'})


def _stamp(what: str) -> list[tuple[str, str]]:
    from app.workspace import now
    m = ws().store.read_doc("meta", {})
    return [("Contents", what), ("Source", m.get("source", "")), ("Downloaded", now()),
            ("Reloading", "Edit a table's sheet and load it on the Data screen (Load a file), or load this whole "
                          "workbook with 'Replace everything'. Keep the sheet names and column headers.")]


@app.get("/api/download/table/{name}")
def download_table(name: str, format: Fmt = "xlsx", cycle: str | None = None):
    df = guard(ws()._table, name)
    if cycle and "cycle" in df.columns and name != "cycles":
        df = df[df["cycle"] == cycle]
    return _send({name: df}, f"{name}{'-' + cycle if cycle else ''}", format)


@app.get("/api/download/all")
def download_all():
    from app.workspace import TABLES
    w = ws()
    sheets = {n: w.tables[n] for n in TABLES if n in w.tables}
    return _send(sheets, "material-cost-planning-inputs", "xlsx", _stamp("Every input table, one sheet each"))


@app.get("/api/download/results")
def download_results(format: Fmt = "xlsx", cycle: str | None = None):
    rows = ds().rows
    if cycle:
        rows = rows[rows["cycle"] == cycle]
    cols = [c for c in RESULT_COLS if c in rows.columns]
    sheets = {"Forecast": rows[cols]}
    if format == "xlsx":
        sheets["All columns"] = rows
    return _send(sheets, f"forecast-results{'-' + cycle if cycle else ''}", format,
                 _stamp(f"Calculated forecast per key and quarter{' for ' + cycle if cycle else ', every cycle'}"))


@app.get("/api/download/bridge")
def download_bridge(mode: Literal["coc", "yoy", "qoq"], current: str, base: str | None = None, format: Fmt = "xlsx",
                    quarters: str | None = None, filters: str | None = None):
    """quarters: comma list (the period on screen); filters: JSON {"category": [...], ...} as on screen."""
    import pandas as pd
    base = base if mode == "coc" else None
    lines = pd.DataFrame(guard(ds().lines, mode, current, base))
    shown = []
    if quarters:
        q = [x for x in quarters.split(",") if x]
        lines = lines[lines["quarter"].isin(q)]
        shown.append("quarters " + ", ".join(q))
    if filters:
        for dim, vals in json.loads(filters).items():
            if vals and dim in lines.columns:
                lines = lines[lines[dim].isin(vals)]
                shown.append(f"{dim}: " + ", ".join(vals))
    parts = [("Base spend", "base_spend"), ("Volume", "volume"), ("Price (total)", "price"),
             ("   of which NMCI", "nmci"), ("   of which Embedded FX", "embedded_fx"), ("   of which Direct FX", "direct_fx"),
             ("Unexplained", "unexplained"), ("Current spend", "cur_spend")]
    summary = pd.DataFrame({"Item": [a for a, _ in parts],
                            "EUR (impacts: saving = positive)": [float(lines[c].sum()) if c in lines else 0.0 for _, c in parts]})
    name = f"bridge-{mode}-{current}{'-vs-' + base if base else ''}"
    sheets = {"Lines": lines} if format == "csv" else {"Summary": summary, "Lines": lines}
    what = f"Cost bridge, {mode.upper()} {current}{' vs ' + base if base else ''} (EUR)" + (f"; {'; '.join(shown)}" if shown else "")
    return _send(sheets, name, format, _stamp(what))


@app.get("/api/download/flags/{cycle}")
def download_flags(cycle: str, format: Fmt = "xlsx"):
    import pandas as pd
    f = guard(ws().flags, cycle)["flags"]
    df = pd.DataFrame(f)
    for c in ("coc_limit", "nmci_limit"):
        if c in df:
            df[c] = df[c].map(lambda v: "" if v is None else f"{v[0]} to {v[1]}")
    return _send({"Price validation": df}, f"price-validation-{cycle}", format,
                 _stamp(f"Prices outside the validation limits for {cycle} (left out of the bridge)"))


# ---------- master and transaction data at 5 Key level (database; paged, never sent whole) ----------
MAX_MASTER_UPLOAD = 400 * 1024 * 1024
_md: dict[str, Any] = {}
_md_lock = __import__("threading").Lock()


def master():
    from app import master as m
    with _md_lock:
        return _master_open(m)


def _master_open(m):
    if "db" not in _md:
        _env_file()
        if os.environ.get("MCB_STORE") == "memory":
            import tempfile
            _md["db"] = m.MasterDB(path=Path(tempfile.mkdtemp(prefix="mcb-md-")) / "master.sqlite")
        elif os.environ.get("MCB_DATABASE_URL"):
            _md["db"] = m.MasterDB(url=os.environ["MCB_DATABASE_URL"])
        else:
            _md["db"] = m.MasterDB(path=ROOT / "master.sqlite")
        _md["job"] = m.Job()
    return _md["db"], _md["job"]


@app.get("/api/master")
def master_tables():
    db, job = master()
    planning = [c["cycle"] for c in ws().info()["cycles"]]
    return {"tables": db.tables(), "job": job.status(), "summary": db.summary(), "current_cycle": current_cycle(),
            "cycles": sorted(set(planning) | set(db.cycles()), key=__import__("app.master", fromlist=["_ckey"])._ckey)}


def current_cycle() -> str | None:
    """The cycle transaction data is loaded into: the latest one that is not closed."""
    cs = [c for c in ws().info()["cycles"] if not c.get("snapshot_only")]
    live = [c for c in cs if c["state"] != "closed"]
    return live[-1]["cycle"] if live else None


@app.get("/api/buyers")
def buyer_list():
    """The buyers on the 5 Key master ("Buyer N"), for "Working as"."""
    import re
    try:
        bs = [b for (b,) in master()[0]._q("SELECT DISTINCT buyer FROM md_five_key") if b]
    except Exception:  # noqa: BLE001  (nothing loaded yet)
        bs = []
    return {"buyers": sorted(bs, key=lambda b: [int(t) if t.isdigit() else t.lower() for t in re.split(r"(\d+)", b)])}


@app.get("/api/master/job")
def master_job():
    return master()[1].status()


@app.post("/api/master/import")
async def master_import(files: list[UploadFile] = File(...), mode: str = Form("auto"), cycle: str = Form("")):
    """Workbooks (.xlsx). The app works out full or incremental per table (`mode` can force one), and transaction data
    goes to the current cycle unless `cycle` names another. Saved to temporary files, then read in the background;
    poll /api/master/job."""
    import tempfile
    from app import master as m
    db, job = master()
    saved: list[tuple[str, Path]] = []
    try:
        for f in files:
            name = f.filename or "upload.xlsx"
            if not excel.is_xlsx(name):
                raise HTTPException(400, f"{name}: load the Excel export (.xlsx).")
            fd, tmp = tempfile.mkstemp(suffix=".xlsx", prefix="mcb-import-")
            size = 0
            with os.fdopen(fd, "wb") as out:
                while chunk := await f.read(1024 * 1024):
                    size += len(chunk)
                    if size > MAX_MASTER_UPLOAD:
                        raise HTTPException(413, f"{name} is larger than 400 MB.")
                    out.write(chunk)
            saved.append((name, Path(tmp)))
        return job.start(db, saved, mode, cycle.strip() or current_cycle())
    except (HTTPException, m.ImportError_) as e:
        for _, p in saved:
            p.unlink(missing_ok=True)
        if isinstance(e, HTTPException):
            raise
        raise HTTPException(409, str(e)) from e


@app.get("/api/master/{name}")
def master_page(name: str, q: str = "", offset: int = 0, limit: int = 100, cycle: str = ""):
    try:
        return master()[0].page(name, q, offset, limit, cycle or None)
    except KeyError:
        raise HTTPException(404, f"No table '{name}'.") from None


@app.get("/api/download/snapshot-sample")
def snapshot_sample_download(cycle: str = ""):
    """A made-up previous cycle snapshot built from the current cycle's prices and volumes, to try the feature."""
    from app.cockpit import snapshot_sample
    c = cockpit()
    cyc = cycle or current_cycle() or (c.cycles() or [None])[-1]
    if not cyc or cyc not in c.cycles():
        raise HTTPException(409, "Load the current cycle's data first: the sample is made from its prices and volumes.")
    snap, data = snapshot_sample(c, cyc)
    return Response(data, media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
                    headers={"Content-Disposition": f'attachment; filename="Previous cycle snapshot {snap} (sample).xlsx"'})


@app.get("/api/download/master/{name}")
def master_download(name: str, format: Literal["xlsx", "csv"] = "csv", cycle: str = ""):
    from app import master as m
    if name not in m.SCHEMA or m.SCHEMA[name][1] == "hidden":
        raise HTTPException(404, f"No table '{name}'.")
    db = master()[0]
    if format == "csv":
        return Response(m.to_csv_bytes(db, name, cycle or None), media_type="text/csv",
                        headers={"Content-Disposition": f'attachment; filename="{name}{"-" + cycle if cycle else ""}.csv"'})
    return Response(m.to_xlsx_bytes(db, name, cycle or None), media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
                    headers={"Content-Disposition": f'attachment; filename="{name}{"-" + cycle if cycle else ""}.xlsx"'})


# ---------- buyer input (Buyer's Cockpit) at 5 Key level, on the database tables above ----------
def cockpit():
    from app.cockpit import Cockpit
    db = master()[0]
    with _md_lock:
        if _md.get("cockpit_db") is not db:
            _md["cockpit"], _md["cockpit_db"] = Cockpit(db), db
        return _md["cockpit"]


def _cockpit_args(f: dict) -> dict:
    from app.cockpit import FILTERS
    return {"filters": {k: f.get(k, "") for k in FILTERS}, "q": f.get("q", ""), "exception": f.get("exception", ""),
            "source": f.get("source", ""), "tier": f.get("tier", ""), "status": f.get("status", ""),
            "sort": f.get("sort", "spend"), "qoq_limit": float(f.get("qoq_limit") or 0.10),
            "coc_limit": float(f.get("coc_limit") or 0.10)}


def _cycle_editable(cycle: str) -> tuple[bool, str]:
    st = ws().cycle_state.get(cycle, {}).get("state")
    if st and st != "open":
        return False, f"{cycle} is {st}: override prices can change only while a cycle is open."
    return True, ""


@app.on_event("startup")
def _warm_cockpit():
    """Calculates the latest cycle's buyer input in the background when the app starts, so the screen opens quickly
    with large key counts."""
    import threading

    def run():
        try:
            c = cockpit()
            cyc = c.cycles()
            if cyc:
                c.compute(cyc[-1])
        except Exception as e:  # noqa: BLE001 - only a head start; the screen calculates on demand anyway
            print(f"buyer input warm-up skipped: {e}", flush=True)
        try:   # then Home and Reports: the calculation and the latest cycle against the one before (one after the other: memory)
            d = ds()
            cyc = d.cycles
            if len(cyc) > 1:
                d.frame("coc", cyc[-1], cyc[-2])
        except Exception as e:  # noqa: BLE001
            print(f"reports warm-up skipped: {e}", flush=True)
    threading.Thread(target=run, daemon=True, name="cockpit-warm-up").start()


@app.get("/api/cockpit")
def cockpit_cycles():
    c = cockpit()
    cyc = c.cycles()
    return {"cycles": [{"cycle": x, "editable": _cycle_editable(x)[0], "why": _cycle_editable(x)[1]} for x in cyc],
            "keys": master()[0].summary().get("keys", 0)}


@app.get("/api/cockpit/{cycle}")
def cockpit_view(cycle: str, request: Request, offset: int = 0, limit: int = 50):
    from app.cockpit import InputError
    try:
        out = cockpit().view(cycle, **_cockpit_args(dict(request.query_params)), offset=offset, limit=limit)
    except InputError as e:
        raise HTTPException(404, str(e)) from e
    out["editable"], out["why"] = _cycle_editable(cycle)
    return out


@app.get("/api/cockpit/{cycle}/key")
def cockpit_key(cycle: str, key: str):
    from app.cockpit import InputError
    try:
        return cockpit().key_detail(cycle, key)
    except InputError as e:
        raise HTTPException(404, str(e)) from e


def _who(user: str, buyer: str) -> str:
    return f"{user} ({buyer})" if buyer and buyer not in user else user


def _check_buyer(cycle: str, keys, buyer: str) -> None:
    """Working as a buyer: only that buyer's keys can change (a convenience until there is a sign-in)."""
    if not buyer:
        return
    rows = cockpit().compute(cycle)["rows"]
    other = sorted({k for k in keys if k in rows and rows[k].get("buyer") != buyer})
    if other:
        raise HTTPException(403, f"{len(other):,} key{'s' if len(other) != 1 else ''} belong{'s' if len(other) == 1 else ''} to "
                                 f"another buyer (first: {other[0]}). You are working as {buyer}: only your keys can change.")


def _save_overrides(cycle: str, rows: list[dict], reason: str, user: str, buyer: str = "") -> dict:
    from app.cockpit import InputError
    ok, why = _cycle_editable(cycle)
    if not ok:
        raise HTTPException(403, why)
    _check_buyer(cycle, [str(r.get("key", "")).strip() for r in rows], buyer)
    user = _who(user, buyer)
    try:
        changes = cockpit().save_overrides(cycle, rows, reason, user)
    except InputError as e:
        raise HTTPException(400, str(e)) from e
    for ch in changes:
        ws()._audit(user, "admin", "edit" if ch["old"] is not None and ch["new"] is not None else
                    "add_row" if ch["new"] is not None else "delete_row",
                    table="override_price", cycle=cycle, row={"key": ch["key"], "quarter": ch["quarter"]},
                    changes={"override_price_oc": {"old": ch["old"], "new": ch["new"]}}, reason=reason.strip())
    return {"ok": True, "changed": len(changes), "changes": changes[:20000]}


@app.post("/api/cockpit/{cycle}/overrides")
def cockpit_save(cycle: str, body: dict = Body(...), x_user: str = Header("unknown"), x_buyer: str = Header("")):
    return _save_overrides(cycle, body.get("rows") or [], body.get("reason", ""), x_user, x_buyer)


@app.post("/api/cockpit/{cycle}/preview")
def cockpit_preview(cycle: str, body: dict = Body(...)):
    """{rows: [{key, quarter, price}]}: what these unsaved override prices would change (nothing is saved)."""
    from app.cockpit import InputError
    try:
        return cockpit().preview(cycle, body.get("rows") or [])
    except InputError as e:
        raise HTTPException(400, str(e)) from e


@app.get("/api/cockpit/{cycle}/cells")
def cockpit_cells(cycle: str, request: Request, quarters: str = ""):
    """Current forecast prices of every key in the filters, for the given quarters (comma-separated)."""
    from app.cockpit import InputError
    args = {k: v for k, v in dict(request.query_params).items() if k != "quarters"}
    a = _cockpit_args(args)
    a.pop("sort", None)
    try:
        return cockpit().cells(cycle, [q for q in quarters.split(",") if q], **a)
    except InputError as e:
        raise HTTPException(400, str(e)) from e


@app.post("/api/cockpit/{cycle}/review")
def cockpit_review(cycle: str, body: dict = Body(...), x_user: str = Header("unknown"), x_buyer: str = Header("")):
    """{keys: [...], reviewed: true|false}: marks keys as reviewed for the cycle (or takes the mark off)."""
    from app.cockpit import InputError
    ok, why = _cycle_editable(cycle)
    if not ok:
        raise HTTPException(403, why.replace("override prices", "reviews"))
    reviewed = bool(body.get("reviewed", True))
    _check_buyer(cycle, [str(k) for k in body.get("keys") or []], x_buyer)
    x_user = _who(x_user, x_buyer)
    try:
        changed = cockpit().set_review(cycle, [str(k) for k in body.get("keys") or []], reviewed, x_user)
    except InputError as e:
        raise HTTPException(400, str(e)) from e
    if changed:
        ws()._audit(x_user, "admin", "review", table="buyer_review", cycle=cycle,
                    detail=f"{'Marked' if reviewed else 'Unmarked'} {len(changed)} key{'s' if len(changed) != 1 else ''} as reviewed: "
                           + ", ".join(changed[:10]) + (" …" if len(changed) > 10 else ""))
    return {"ok": True, "changed": len(changed)}


@app.post("/api/cockpit/{cycle}/upload")
async def cockpit_upload(cycle: str, file: UploadFile = File(...), reason: str = Form(""), x_user: str = Header("unknown"),
                         x_buyer: str = Header("")):
    from app.cockpit import InputError
    raw = await file.read()
    if len(raw) > 50 * 1024 * 1024:
        raise HTTPException(413, "The file is larger than 50 MB.")
    try:
        rows = cockpit().parse_upload(cycle, file.filename or "upload.csv", raw)
    except InputError as e:
        raise HTTPException(400, str(e)) from e
    if not rows:
        raise HTTPException(400, "The file has no override prices.")
    out = _save_overrides(cycle, rows, reason, x_user, x_buyer)
    return {**out, "read": len(rows)}


@app.post("/api/cockpit/{cycle}/upload/check")
async def cockpit_upload_check(cycle: str, file: UploadFile = File(...)):
    """Reads an override file and checks every row without saving: what it would change (prices before and after,
    later quarters that follow, money) and every row in error with its row number in the file."""
    from app.cockpit import InputError
    raw = await file.read()
    if len(raw) > 50 * 1024 * 1024:
        raise HTTPException(413, "The file is larger than 50 MB.")
    try:
        c = cockpit()
        rows = c.parse_upload(cycle, file.filename or "upload.csv", raw)
        if not rows:
            raise InputError("The file has no override prices (every override cell is empty).")
        return {"filename": file.filename, "read": len(rows), **c.preview(cycle, rows, max_errors=50_000, with_rows=True)}
    except InputError as e:
        raise HTTPException(400, str(e)) from e


@app.get("/api/download/cockpit/{cycle}/template")
def cockpit_template(cycle: str, request: Request, format: Fmt = "xlsx"):
    import pandas as pd
    from app.cockpit import InputError
    args = {k: v for k, v in dict(request.query_params).items() if k != "format"}
    try:
        head, rows = cockpit().template_rows(cycle, **_cockpit_args(args))
    except InputError as e:
        raise HTTPException(404, str(e)) from e
    from app.workspace import now
    notes = [("Contents", f"Override template, cycle {cycle}: one row per 5 Key and forecast quarter, for the keys in "
                          f"the filters on the Buyer input screen ({len({r[0] for r in rows}):,} keys)"),
             ("Downloaded", now()),
             ("Filling it in", "Type the new price in 'Override price', in the key's own currency (decimal comma or dot). "
                               "Leave it empty to change nothing; write 'remove' to go back to the calculated price. "
                               "Other columns are for information and are not read."),
             ("Loading it", "Buyer input > Upload overrides. Every row is checked first: you see what changes and "
                            "can download a report of any rows in error before anything is saved.")]
    return _send({"Override template": pd.DataFrame(rows, columns=head)}, f"override-template-{cycle}", format, notes)


@app.get("/api/download/cockpit/{cycle}")
def cockpit_download(cycle: str, request: Request, format: Fmt = "xlsx"):
    import pandas as pd
    from app.cockpit import InputError
    edit = request.query_params.get("edit") == "1"     # Edit in Excel on the hosted app: download, edit, bring back
    args = {k: v for k, v in dict(request.query_params).items() if k not in ("format", "edit")}
    try:
        head, rows = cockpit().export_rows(cycle, **_cockpit_args(args))
    except InputError as e:
        raise HTTPException(404, str(e)) from e
    from app.workspace import now
    notes = [("Contents", f"Buyer input, cycle {cycle}: forecast price, source and override price by 5 Key and quarter"
                          + (f" ({len(rows):,} keys)" if edit else "")),
             ("Downloaded", now())]
    if edit:
        notes += [("Editing", "Type prices in the 'Override price' columns and save the file. Then click 'Bring back from "
                              "Excel' on the Buyer input screen and pick this file: the changed prices go into your "
                              "draft there. Write 'remove' in a cell to go back to the calculated price (an empty cell "
                              "changes nothing). Other columns are not read. Keep the 5 Key column and the headers."),
                  ("Saving", "Prices are saved on the Buyer input screen (Review & save, with a reason), not in this file.")]
    else:
        notes += [("Loading overrides", "Fill the 'Override price' columns (empty = no change; 'remove' = back to the "
                                        "calculated price) and load this file with 'Upload overrides' on the Buyer input "
                                        "screen. Keep the 5 Key column and headers.")]
    name = f"buyer-input-{cycle}-edit-in-excel" if edit else f"buyer-input-{cycle}"
    return _send({"Buyer input": pd.DataFrame(rows, columns=head)}, name, format, notes)


# ---------- Edit in Excel (app on the buyer's own computer): open the grid in Excel, pick up each save ----------
_excel: dict[str, Any] = {}


def excel_link():
    from app.excel_link import ExcelLink
    if "link" not in _excel:
        _excel["link"] = ExcelLink(ROOT / "excel")
    return _excel["link"]


@app.post("/api/cockpit/{cycle}/excel")
def cockpit_excel_start(cycle: str, request: Request):
    """Saves the grid for the keys in the filters as a workbook on this computer and opens it in Excel."""
    import pandas as pd
    from app.cockpit import InputError
    from app.workspace import now
    if HOSTED:
        raise HTTPException(400, "Edit in Excel works only with the app on your own computer. Use Download and Upload overrides instead.")
    c = cockpit()
    try:
        head, rows = c.export_rows(cycle, **_cockpit_args(dict(request.query_params)))
    except InputError as e:
        raise HTTPException(404, str(e)) from e
    notes = [("Contents", f"Buyer input, cycle {cycle}: forecast price, source and override price by 5 Key and quarter "
                          f"({len(rows):,} keys)"),
             ("Opened", now()),
             ("Linked to the app", "Type prices in the 'Override price' columns and save (Ctrl+S): while the Buyer input "
                                   "screen is open, the changed prices appear in your draft there within a few seconds. "
                                   "Clear a cell (or write 'remove') to go back to the calculated price. Other columns are "
                                   "not read. Keep the 5 Key column and the headers."),
             ("Saving", "Prices are saved on the Buyer input screen (Review & save, with a reason), not in this file.")]
    data = excel.to_xlsx({"Buyer input": pd.DataFrame(rows, columns=head)}, notes)
    try:
        out = excel_link().start(c, cycle, data)
    except (OSError, InputError) as e:
        raise HTTPException(409, str(e)) from e
    return {**out, "keys": len(rows)}


@app.get("/api/cockpit/{cycle}/excel")
def cockpit_excel_changes(cycle: str):
    """Polled by the screen: override prices changed in the linked workbook since it was last read."""
    from app.cockpit import InputError
    try:
        return {**(excel_link().active(cycle) or {}), **excel_link().changes(cockpit(), cycle)}
    except InputError as e:
        return {"active": True, "changed": False, "problem": str(e)}


@app.delete("/api/cockpit/{cycle}/excel")
def cockpit_excel_stop(cycle: str):
    excel_link().stop(cycle)
    return {"ok": True}


@app.get("/api/download/audit")
def download_audit(format: Fmt = "xlsx", table: str | None = None, cycle: str | None = None):
    import pandas as pd
    recs = ws().audit(100000, table, cycle)

    def changes(r):
        ch = r.get("changes") or {}
        return "; ".join(f"{k}: {v.get('old')} -> {v.get('new')}" for k, v in ch.items())
    df = pd.DataFrame([{"time": r.get("time"), "user": r.get("user"), "role": r.get("role"), "action": r.get("action"),
                        "table": r.get("table"), "cycle": r.get("cycle"),
                        "row": ", ".join(f"{k}={v}" for k, v in (r.get("row") or {}).items()),
                        "changes": changes(r), "reason": r.get("reason"), "detail": r.get("detail") or r.get("note")}
                       for r in recs],
                      columns=["time", "user", "role", "action", "table", "cycle", "row", "changes", "reason", "detail"])
    return _send({"Audit log": df}, "audit-log", format, _stamp("Audit log, newest first"))


@app.get("/api/audit")
def audit(limit: int = 500, table: str | None = None, cycle: str | None = None):
    return ws().audit(limit, table, cycle)


WEB = Path(__file__).resolve().parent / "web"
# Windows can map .js to text/plain in its registry, and browsers refuse to run module scripts served that way.
mimetypes.add_type("text/javascript", ".js")
mimetypes.add_type("text/css", ".css")
mimetypes.add_type("font/woff2", ".woff2")
class _Web(StaticFiles):
    """The page itself is always re-checked, so the browser shows a new version as soon as the app is updated
    (the scripts it loads have a new name on every build, so they can be cached)."""

    async def get_response(self, path, scope):
        r = await super().get_response(path, scope)
        if r.headers.get("content-type", "").startswith("text/html"):
            r.headers["Cache-Control"] = "no-cache"
        return r


if (WEB / "index.html").exists():  # mounted last, so every /api route above wins
    app.mount("/", _Web(directory=WEB, html=True), name="web")
