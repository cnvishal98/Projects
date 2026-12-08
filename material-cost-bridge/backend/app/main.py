"""HTTP API for the material cost bridge.

    uvicorn app.main:app --reload       (from backend/)
"""

from __future__ import annotations

from typing import Literal

from fastapi import FastAPI, File, HTTPException, Query, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import Response

from app import service

app = FastAPI(title="Material Cost Bridge API", version="0.1.0")
app.add_middleware(
    CORSMiddleware,
    allow_origins=["http://localhost:5173", "http://127.0.0.1:5173"],
    allow_methods=["*"],
    allow_headers=["*"],
)

MAX_UPLOAD = 50 * 1024 * 1024
state: dict[str, service.Dataset] = {"ds": service.load_demo()}


@app.get("/api/health")
def health():
    return {"ok": True}


@app.get("/api/meta")
def meta():
    return state["ds"].meta()


@app.get("/api/lines")
def lines(
    mode: Literal["coc", "yoy", "qoq"],
    current: str,
    base: str | None = Query(default=None),
):
    try:
        return {"mode": mode, "current": current, "base": base if mode == "coc" else None,
                "lines": state["ds"].lines(mode, current, base)}
    except service.DataError as e:
        raise HTTPException(status_code=400, detail=str(e)) from e


@app.post("/api/upload")
async def upload(file: UploadFile = File(...)):
    raw = await file.read(MAX_UPLOAD + 1)
    if len(raw) > MAX_UPLOAD:
        raise HTTPException(status_code=413, detail="File is larger than 50 MB.")
    try:
        state["ds"] = service.load_upload(file.filename or "upload.csv", raw)
    except service.DataError as e:
        raise HTTPException(status_code=400, detail=str(e)) from e
    return state["ds"].meta()


@app.post("/api/reset")
def reset():
    state["ds"] = service.load_demo()
    return state["ds"].meta()


@app.get("/api/template.zip")
def template():
    return Response(service.template_zip(), media_type="application/zip",
                    headers={"Content-Disposition": 'attachment; filename="cost-bridge-inputs-template.zip"'})
