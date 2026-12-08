"""Precompute engine results on the masked demo data for the static frontend build.

    (from backend/)  .venv/bin/python scripts/export_demo.py
writes frontend/src/demo/demo-data.json (bridge results) and frontend/src/demo/plan-snapshot.json (the planning
workspace as it starts: cycles, every input table, flags), so the demo's screens open before the in-browser engine has
started.
"""

import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from app import service  # noqa: E402
from app.workspace import MemoryStore, Workspace  # noqa: E402

OUT = Path(__file__).resolve().parents[2] / "frontend" / "src" / "demo" / "demo-data.json"
SNAP = OUT.with_name("plan-snapshot.json")


def main():
    ds = service.load_demo()
    cyc = ds.cycles
    sets = {}
    combos = [("coc", c, b) for i, c in enumerate(cyc) for b in cyc[:i]]
    combos += [(m, c, None) for m in ("yoy", "qoq") for c in cyc]
    for mode, cur, base in combos:
        lines = ds.lines(mode, cur, base)
        cols = list(lines[0].keys())
        r4 = lambda v: round(v, 4) if isinstance(v, float) else v  # noqa: E731
        sets[f"{mode}|{cur}|{base or ''}"] = {"cols": cols, "rows": [[r4(l[c]) for c in cols] for l in lines]}
    OUT.parent.mkdir(parents=True, exist_ok=True)
    OUT.write_text(json.dumps({"meta": ds.meta(), "sets": sets}, separators=(",", ":"), default=str))
    print(f"{len(sets)} comparisons -> {OUT} ({OUT.stat().st_size / 1e3:.0f} kB)")

    w = Workspace(MemoryStore())
    info = w.info()
    tables = {n: {"columns": list(df.columns), "rows": df.values.tolist()} for n, df in w.tables.items() if n in
              {t["name"] for t in w.table_list()}}
    snap = {"workspace": info, "tables": w.table_list(), "rows": tables,
            "flags": {c["cycle"]: w.flags(c["cycle"]) for c in info["cycles"] if not c["snapshot_only"]}, "audit": []}
    SNAP.write_text(json.dumps(snap, separators=(",", ":"), default=str))
    print(f"planning snapshot -> {SNAP} ({SNAP.stat().st_size / 1e3:.0f} kB)")


if __name__ == "__main__":
    main()
