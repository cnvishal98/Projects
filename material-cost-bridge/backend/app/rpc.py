"""One entry point for every workspace operation, used by the browser demo (Pyodide), where there is no HTTP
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
