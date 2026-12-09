"""Edit in Excel: the Buyer input grid is saved as a workbook on this computer and opened in Excel; each time the buyer
saves it there, the changed override prices are picked up (the screen polls `changes`) and go into the on-screen draft.

Only for the app running on the buyer's own computer (start.bat): a hosted app cannot open or watch a local file, and
uses download and upload instead.

What counts as a change: an override cell whose value differs from the last time the file was read. A cell that held a
price and is cleared means "back to the calculated price"; 'remove' works as in an upload.
"""

from __future__ import annotations

import os
import subprocess
import sys
import threading
from pathlib import Path


class ExcelLink:
    def __init__(self, folder: Path, open_files: bool = True):
        self.folder = folder
        self.open_files = open_files and not os.environ.get("MCB_NO_OPEN")
        self._links: dict[str, dict] = {}       # cycle -> {"path", "mtime", "snap"}
        self._lock = threading.Lock()

    def start(self, cockpit, cycle: str, data: bytes) -> dict:
        """Writes the workbook (another name if the previous one is still open in Excel), remembers its override cells
        and opens it."""
        self.folder.mkdir(parents=True, exist_ok=True)
        safe = "".join(ch if ch.isalnum() or ch in "-_ " else "-" for ch in cycle)
        path = None
        for n in range(1, 50):
            p = self.folder / (f"Buyer input {safe}.xlsx" if n == 1 else f"Buyer input {safe} ({n}).xlsx")
            try:
                p.write_bytes(data)
                path = p
                break
            except PermissionError:          # open in Excel (Windows locks it): use the next name
                continue
        if path is None:
            raise OSError("Could not write the workbook: close it in Excel and try again.")
        snap = _snap(cockpit.parse_upload(cycle, path.name, data))
        with self._lock:
            self._links[cycle] = {"path": path, "mtime": path.stat().st_mtime, "snap": snap}
        opened = self._open(path) if self.open_files else False
        return {"path": str(path), "file": path.name, "opened": opened}

    def stop(self, cycle: str) -> None:
        with self._lock:
            self._links.pop(cycle, None)

    def active(self, cycle: str) -> dict | None:
        link = self._links.get(cycle)
        return {"path": str(link["path"]), "file": link["path"].name} if link else None

    def changes(self, cockpit, cycle: str) -> dict:
        """The override cells changed since the file was last read, checked like an upload (cockpit.preview), or
        changed=False when the file was not saved again. busy=True while Excel is writing it."""
        with self._lock:
            link = self._links.get(cycle)
            if not link:
                return {"active": False}
            path: Path = link["path"]
            try:
                mtime = path.stat().st_mtime
            except FileNotFoundError:
                self._links.pop(cycle, None)
                return {"active": False, "gone": True}
            if mtime == link["mtime"]:
                return {"active": True, "changed": False}
            try:
                data = path.read_bytes()
                rows = cockpit.parse_upload(cycle, path.name, data)
            except PermissionError:
                return {"active": True, "changed": False, "busy": True}
            except Exception as e:  # noqa: BLE001  (half-written file or headers changed: try again on the next save)
                link["mtime"] = mtime
                return {"active": True, "changed": False, "problem": str(e)}
            new = _snap(rows)
            old = link["snap"]
            diff = [{"key": k, "quarter": q, "price": v, "_row": r} for (k, q), (v, r) in new.items()
                    if (k, q) not in old or old[(k, q)][0] != v]
            diff += [{"key": k, "quarter": q, "price": "", "_row": r} for (k, q), (_v, r) in old.items() if (k, q) not in new]
            link["mtime"], link["snap"] = mtime, new
        if not diff:
            return {"active": True, "changed": False}
        return {"active": True, "changed": True, "read": len(diff), "file": path.name,
                **cockpit.preview(cycle, diff, max_errors=50_000, with_rows=True)}

    @staticmethod
    def _open(path: Path) -> bool:
        try:
            if sys.platform == "win32":
                os.startfile(str(path))  # type: ignore[attr-defined]  # noqa: S606
            elif sys.platform == "darwin":
                subprocess.Popen(["open", str(path)])  # noqa: S603, S607
            else:
                subprocess.Popen(["xdg-open", str(path)], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)  # noqa: S603, S607
            return True
        except Exception:  # noqa: BLE001  (no program for .xlsx: the screen shows where the file is)
            return False


def _snap(rows: list[dict]) -> dict[tuple[str, str], tuple[str, int]]:
    """(key, quarter) -> (value as text, row in the file). The last row wins when a key appears twice."""
    out = {}
    for r in rows:
        v = r["price"]
        t = "" if v == "" else (repr(float(v)) if isinstance(v, (int, float)) else str(v).strip())
        out[(r["key"], r["quarter"])] = (t, r.get("_row", 0))
    return out
