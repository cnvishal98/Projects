"""Keeps the big calculation from slowing the app, and from being repeated after every restart.

- The calculation runs in a separate worker process (`calculate`): Python runs one thing at a time inside a process, so a
  calculation of several minutes in the app's own process made every screen wait behind it. The worker is started once and
  fresh for each calculation, so its memory (gigabytes on a large data set) is given back; it stops when the app stops. MCB_CALC_PROCESS=0 runs it in the app's process (tests).
- Results are saved to disk (`Saved`): the calculated figures and the comparisons the screens asked for, each under a
  fingerprint of the inputs and of the calculation code. At start-up the saved figures are shown at once; when the inputs or
  the code changed since, they are recalculated in the background (the screens say so) and saved again.
  On Windows the files go to %LOCALAPPDATA% (not a synced folder such as OneDrive); elsewhere to .workspace/results.
"""

from __future__ import annotations

import hashlib
import os
import pickle
import threading
import time
import zlib
from pathlib import Path

import pandas as pd

_pool = None
_pool_lock = threading.Lock()
KEEP_FRAMES = 6
CODE = [Path(__file__).resolve().parents[1] / p for p in ("engine", "app/service.py", "app/from_master.py")]


# ---------- the worker process ----------
def _watch_parent(pid: int) -> None:
    """In the worker: stop when the app stops (it is not always told, e.g. when the window is closed)."""
    def run():
        if os.name == "nt":
            import ctypes
            k = ctypes.windll.kernel32
            h = k.OpenProcess(0x00100000, False, pid)       # SYNCHRONIZE
            if h:
                k.WaitForSingleObject(h, 0xFFFFFFFF)       # until the app's process ends
            os._exit(0)
        while True:
            time.sleep(2)
            if os.getppid() != pid:
                os._exit(0)
    threading.Thread(target=run, daemon=True).start()


def _run_model(files: dict[str, bytes]) -> pd.DataFrame:
    from app import service
    return service.run_model(service.read_model_inputs(files))


def calculate(files: dict[str, bytes]) -> pd.DataFrame:
    """The calculation on these inputs (table name -> CSV bytes), in the worker process when it is switched on."""
    if os.environ.get("MCB_CALC_PROCESS", "1") == "0":
        return _run_model(files)
    global _pool
    from concurrent.futures import ProcessPoolExecutor
    from concurrent.futures.process import BrokenProcessPool
    import multiprocessing as mp
    with _pool_lock:
        if _pool is None:
            _pool = ProcessPoolExecutor(max_workers=1, mp_context=mp.get_context("spawn"), max_tasks_per_child=1,
                                        initializer=_watch_parent, initargs=(os.getpid(),))   # a new worker each time:
                                                                                              # its memory is given back
        pool = _pool
    try:
        return pool.submit(_run_model, files).result()
    except BrokenProcessPool:          # the worker died (e.g. out of memory): start a new one next time, run here now
        with _pool_lock:
            _pool = None
        print("The calculation worker stopped; calculating in the app instead.", flush=True)
        return _run_model(files)


# ---------- saved results ----------
def default_dir(workspace: Path) -> Path:
    base = os.environ.get("LOCALAPPDATA")
    return Path(base) / "MaterialCostPlanning" / "results" if os.name == "nt" and base else workspace / "results"


def _code_hash() -> str:
    h = hashlib.blake2b(digest_size=8)
    for p in CODE:
        for f in sorted(p.rglob("*.py")) if p.is_dir() else [p]:
            h.update(f.read_bytes())
    return h.hexdigest()


def fingerprint(files: dict[str, bytes], extra: str = "") -> str:
    h = hashlib.blake2b(digest_size=16)
    h.update(_code_hash().encode())
    for n in sorted(files):
        h.update(n.encode())
        h.update(files[n])
    h.update(extra.encode())
    return h.hexdigest()


class Saved:
    def __init__(self, folder: Path):
        self.dir = folder

    def _write(self, path: Path, obj) -> None:
        try:
            self.dir.mkdir(parents=True, exist_ok=True)
            tmp = path.with_suffix(".tmp")
            with open(tmp, "wb") as f:     # compressed: about a tenth of the size, under a second
                f.write(zlib.compress(pickle.dumps(obj, protocol=pickle.HIGHEST_PROTOCOL), 1))
            os.replace(tmp, path)
        except Exception as e:  # noqa: BLE001  (saving is a speed-up only)
            print(f"Could not save results: {e}", flush=True)

    def _read(self, path: Path):
        try:
            with open(path, "rb") as f:
                return pickle.loads(zlib.decompress(f.read()))
        except Exception:  # noqa: BLE001  (missing, partly written or from an older version: calculate again)
            return None

    # the figures: one file, the latest
    def save_figures(self, fp: str, rows: pd.DataFrame, source: str, is_demo: bool) -> None:
        self._write(self.dir / "figures.pkl", {"fp": fp, "rows": rows, "source": source, "is_demo": is_demo})
        for f in self.dir.glob("frame-*.pkl"):          # comparisons of older figures
            if not f.name.startswith(f"frame-{fp[:12]}-"):
                f.unlink(missing_ok=True)

    def figures(self) -> dict | None:
        d = self._read(self.dir / "figures.pkl")
        return d if isinstance(d, dict) and {"fp", "rows"} <= set(d) else None

    # the comparisons the screens asked for, per figures
    def _frame_path(self, fp: str, key: tuple) -> Path:
        k = hashlib.blake2b(repr(key).encode(), digest_size=6).hexdigest()
        return self.dir / f"frame-{fp[:12]}-{k}.pkl"

    def frame(self, fp: str, key: tuple) -> pd.DataFrame | None:
        p = self._frame_path(fp, key)
        return self._read(p) if p.exists() else None

    def save_frame(self, fp: str, key: tuple, df: pd.DataFrame) -> None:
        self._write(self._frame_path(fp, key), df)
        old = sorted(self.dir.glob("frame-*.pkl"), key=lambda f: f.stat().st_mtime)[:-KEEP_FRAMES]
        for f in old:
            f.unlink(missing_ok=True)
