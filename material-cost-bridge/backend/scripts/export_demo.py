"""Precompute engine results on the masked demo data for the static frontend build.

    (from backend/)  .venv/bin/python scripts/export_demo.py
writes frontend/src/demo/demo-data.json
"""

import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from app import service  # noqa: E402

OUT = Path(__file__).resolve().parents[2] / "frontend" / "src" / "demo" / "demo-data.json"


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


if __name__ == "__main__":
    main()
