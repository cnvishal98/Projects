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

from fastapi import Body, FastAPI, File, Header, HTTPException, Query, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.middleware.gzip import GZipMiddleware
from fastapi.responses import Response
from fastapi.staticfiles import StaticFiles

from app import service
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


MAX_UPLOAD = 50 * 1024 * 1024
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


state: dict[str, Any] = {"ws": Workspace(_store()), "report": None}


def ws() -> Workspace:
    return state["ws"]


def ds() -> service.Dataset:
    return state["report"] or ws().dataset()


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


# ---------- bridge report ----------

@app.get("/api/meta")
def meta():
    return guard(lambda: ds().meta())


@app.get("/api/lines")
def lines(mode: Literal["coc", "yoy", "qoq"], current: str, base: str | None = Query(default=None)):
    # Kept, already encoded, until the next recalculation makes a new dataset: the Bridge asks for the same
    # comparisons again and again, and building plus encoding one takes about half a second on a laptop.
    d, base = ds(), (base if mode == "coc" else None)
    cache = state.setdefault("lines_cache", {})
    if cache.get("ds") is not d:
        cache.clear()
        cache["ds"] = d
    k = (mode, current, base)
    if k not in cache:
        body = guard(lambda: {"mode": mode, "current": current, "base": base, "lines": d.lines(mode, current, base)})
        cache[k] = json.dumps(body, default=str, allow_nan=False).encode()
    return Response(cache[k], media_type="application/json")


@app.post("/api/upload")
async def upload(file: UploadFile = File(...)):
    """A .zip of every input table starts a new workspace from it; one engine-ready .csv is shown as a report only."""
    raw = await read_upload(file)
    name = (file.filename or "upload").lower()
    if name.endswith(".zip"):
        files = guard(service.files_from_zip, raw)
        store = _store()
        store.clear()
        new = guard(Workspace, store, files, file.filename)
        guard(new.dataset)
        state["ws"], state["report"] = new, None
    else:
        state["report"] = guard(service.load_upload, file.filename or "upload.csv", raw)
    return ds().meta()


@app.post("/api/reset")
def reset():
    store = _store()
    store.clear()
    state["ws"], state["report"] = Workspace(store), None
    return ds().meta()


@app.get("/api/template.zip")
def template():
    return Response(service.template_zip(), media_type="application/zip",
                    headers={"Content-Disposition": 'attachment; filename="cost-bridge-inputs-template.zip"'})


# ---------- planning workspace ----------

@app.get("/api/workspace")
def workspace_info():
    return guard(ws().info)


@app.get("/api/tables")
def tables():
    return ws().table_list()


@app.get("/api/tables/{name}")
def table(name: str, cycle: str | None = None, limit: int = 5000):
    return guard(ws().table_rows, name, cycle, limit)


@app.get("/api/tables/{name}.csv")
def table_csv(name: str, cycle: str | None = None):
    df = guard(ws()._table, name)
    if cycle and "cycle" in df.columns and name != "cycles":
        df = df[df["cycle"] == cycle]
    return Response(df.to_csv(index=False), media_type="text/csv",
                    headers={"Content-Disposition": f'attachment; filename="{name}{"-" + cycle if cycle else ""}.csv"'})


@app.post("/api/tables/{name}/preview")
async def preview(name: str, file: UploadFile = File(...), x_user: str = Header("unknown"), x_role: str = Header("viewer")):
    raw = await read_upload(file)
    return guard(ws().preview, name, file.filename or f"{name}.csv", raw, x_user, x_role)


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


@app.post("/api/cycles/{cycle}/decide")
def decide(cycle: str, body: dict = Body(...), x_user: str = Header("unknown"), x_role: str = Header("viewer")):
    return guard(ws().decide, cycle, body.get("key", ""), body.get("quarter", ""), body.get("decision", ""),
                 body.get("comment", ""), x_user, x_role)


@app.post("/api/cycles/{cycle}/action")
def act(cycle: str, body: dict = Body(...), x_user: str = Header("unknown"), x_role: str = Header("viewer")):
    return guard(ws().act, cycle, body.get("action", ""), x_user, x_role, body.get("note", ""))


@app.post("/api/cycles")
def new_cycle(body: dict = Body(...), x_user: str = Header("unknown"), x_role: str = Header("viewer")):
    return guard(ws().new_cycle, str(body.get("cycle", "")), str(body.get("cycle_month", "")),
                 int(body.get("actualised_quarters") or 0), body.get("copy_from"), x_user, x_role)


@app.get("/api/version")
def version():
    """The code version (set by run_local.py's updater), so an open page can offer a refresh after an update."""
    try:
        v = (Path(__file__).resolve().parents[1] / ".version").read_text(encoding="utf-8").strip()
    except OSError:
        v = "local"
    return {"version": v}


@app.get("/api/audit")
def audit(limit: int = 500, table: str | None = None, cycle: str | None = None):
    return ws().audit(limit, table, cycle)


WEB = Path(__file__).resolve().parent / "web"
# Windows can map .js to text/plain in its registry, and browsers refuse to run module scripts served that way.
mimetypes.add_type("text/javascript", ".js")
mimetypes.add_type("text/css", ".css")
mimetypes.add_type("font/woff2", ".woff2")
if (WEB / "index.html").exists():  # mounted last, so every /api route above wins
    app.mount("/", StaticFiles(directory=WEB, html=True), name="web")
