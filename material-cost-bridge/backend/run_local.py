"""Runs the app on this computer and keeps it up to date (used by start.bat / start.command).

- starts the app (uvicorn) and opens the browser once it answers
- every 90 seconds asks GitHub whether material-cost-bridge has a newer commit; if so it downloads the project,
  copies it over this folder (keeping .venv, .workspace and the log), installs new packages if the list changed, and
  restarts the app. The page then shows a "Refresh" button.
- everything printed also goes to backend/start-log.txt

Set MCB_NO_UPDATE=1 to switch the updates off.
"""

from __future__ import annotations

import io
import json
import os
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import urllib.request
import webbrowser
import zipfile
from pathlib import Path

HERE = Path(__file__).resolve().parent          # backend/
ROOT = HERE.parent                              # material-cost-bridge/
URL = "http://127.0.0.1:8000"
REPO, BRANCH, FOLDER = "cnvishal98/Projects", "main", "material-cost-bridge"
VERSION_FILE = HERE / ".version"
MANIFEST = HERE / ".files"                      # files the last update wrote, so files removed upstream are removed here
KEEP = {"backend/.venv", "backend/.workspace", "backend/.version", "backend/.files", "backend/start-log.txt"}
EVERY_S = int(os.environ.get("MCB_UPDATE_EVERY", "90"))
LOG = open(HERE / "start-log.txt", "a", encoding="utf-8")


def say(msg: str) -> None:
    line = f"{msg}\n"
    sys.stdout.write(line)
    sys.stdout.flush()
    LOG.write(line)
    LOG.flush()


def get(url: str, timeout: int = 20) -> bytes:
    req = urllib.request.Request(url, headers={"User-Agent": "material-cost-planning-updater",
                                               "Accept": "application/vnd.github+json"})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return r.read()


def latest() -> str:
    data = json.loads(get(f"https://api.github.com/repos/{REPO}/commits?path={FOLDER}&sha={BRANCH}&per_page=1"))
    return data[0]["sha"]


def current() -> str:
    try:
        return VERSION_FILE.read_text(encoding="utf-8").strip()
    except OSError:
        return ""


def apply_update(sha: str) -> bool:
    """Downloads the project at `sha` and copies it over ROOT. Returns True if the package list changed."""
    raw = get(f"https://codeload.github.com/{REPO}/zip/{sha}", timeout=120)
    old_deps = (HERE / "pyproject.toml").read_bytes() if (HERE / "pyproject.toml").exists() else b""
    with tempfile.TemporaryDirectory() as tmp, zipfile.ZipFile(io.BytesIO(raw)) as z:
        top = z.namelist()[0].split("/")[0]
        prefix = f"{top}/{FOLDER}/"
        z.extractall(tmp, [n for n in z.namelist() if n.startswith(prefix)])
        src = Path(tmp) / top / FOLDER
        # the built screens are replaced whole, so old files do not pile up
        shutil.rmtree(HERE / "app" / "web", ignore_errors=True)
        new_files = sorted(p.relative_to(src).as_posix() for p in src.rglob("*") if p.is_file())
        try:
            old_files = MANIFEST.read_text(encoding="utf-8").split("\n")
        except OSError:
            old_files = []
        for rel in set(old_files) - set(new_files):
            if rel and not any(rel == k or rel.startswith(k + "/") for k in KEEP):
                (ROOT / rel).unlink(missing_ok=True)
        for p in src.rglob("*"):
            rel = p.relative_to(src).as_posix()
            if any(rel == k or rel.startswith(k + "/") for k in KEEP):
                continue
            dest = ROOT / rel
            if p.is_dir():
                dest.mkdir(parents=True, exist_ok=True)
            else:
                dest.parent.mkdir(parents=True, exist_ok=True)
                shutil.copyfile(p, dest)
    MANIFEST.write_text("\n".join(new_files), encoding="utf-8")
    VERSION_FILE.write_text(sha, encoding="utf-8")
    return (HERE / "pyproject.toml").read_bytes() != old_deps


def install_packages() -> None:
    import tomllib
    deps = tomllib.loads((HERE / "pyproject.toml").read_text(encoding="utf-8"))["project"]["dependencies"]
    say("Installing updated packages...")
    subprocess.call([sys.executable, "-m", "pip", "install", "--disable-pip-version-check", "-q",
                     "--only-binary=:all:", "--timeout", "20", "--retries", "2", *deps])


class App:
    """The app itself, in a child process, so it can be restarted after an update."""

    def __init__(self):
        self.proc: subprocess.Popen | None = None

    def start(self) -> None:
        env = {**os.environ, "PYTHONUNBUFFERED": "1"}
        self.proc = subprocess.Popen(
            [sys.executable, "-m", "uvicorn", "app.main:app", "--host", "127.0.0.1", "--port", "8000"],
            cwd=HERE, env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, encoding="utf-8",
            errors="replace")
        threading.Thread(target=self._pipe, args=(self.proc,), daemon=True).start()

    def _pipe(self, proc: subprocess.Popen) -> None:
        for line in proc.stdout:
            line = line.rstrip()
            if line and " 200 OK" not in line and " 304 Not Modified" not in line:   # keep the window readable
                say(line)

    def stop(self) -> None:
        if self.proc and self.proc.poll() is None:
            self.proc.terminate()
            try:
                self.proc.wait(timeout=15)
            except subprocess.TimeoutExpired:
                self.proc.kill()


def data_note() -> str:
    """Where loaded data is kept and how much is there, so a start-up log shows when data went missing."""
    import sqlite3
    if os.environ.get("MCB_DATABASE_URL") or (HERE / ".env").exists() and "MCB_DATABASE_URL" in (HERE / ".env").read_text(encoding="utf-8", errors="ignore"):
        return "Loaded data is kept in the PostgreSQL database set in backend/.env."
    db = Path(os.environ.get("MCB_WORKSPACE", HERE / ".workspace")) / "master.sqlite"
    if not db.exists():
        return f"No data loaded yet. Loaded data will be kept in {db}"
    try:
        con = sqlite3.connect(f"file:{db}?mode=ro", uri=True)
        n, last = con.execute("SELECT COUNT(*), MAX(loaded_at) FROM md_tables WHERE rows > 0").fetchone()
        con.close()
    except Exception as e:  # noqa: BLE001
        return f"Loaded data is kept in {db} (could not read it: {type(e).__name__})."
    return f"Loaded data is kept in {db}: {n} tables with rows, last load {last or 'none'}."


def wait_until_up(seconds: int = 120) -> bool:
    for _ in range(seconds * 2):
        try:
            urllib.request.urlopen(URL + "/api/version", timeout=2)
            return True
        except Exception:
            time.sleep(0.5)
    return False


def main() -> None:
    say(f"\n=== {time.strftime('%Y-%m-%d %H:%M:%S')} Starting Material Cost Planning "
        f"(Python {sys.version.split()[0]}, {sys.platform})... the first start can take a minute.")
    updates = os.environ.get("MCB_NO_UPDATE") != "1"
    if updates:  # bring the code up to date before the first start
        try:
            sha = latest()
            if sha != current():
                say("Getting the latest version...")
                if apply_update(sha):
                    install_packages()
                say(f"Up to date ({sha[:7]}).")
        except Exception as e:
            say(f"Could not check for updates ({type(e).__name__}); starting the version on this computer.")

    say(data_note())
    if "\\temp\\" in str(ROOT).lower() or "/tmp/" in str(ROOT).lower():
        say("WARNING: the app is running from a temporary folder (opened inside the zip?). Windows deletes this copy, and "
            "the loaded data with it. Extract the zip to a normal folder (for example Documents) and start it from there.")
    app = App()
    app.start()
    if wait_until_up():
        say(f"\nMaterial Cost Planning is open at {URL}\nKeep this window open while you use it. Close it to stop.\n")
        if os.environ.get("MCB_RELAUNCHED") != "1":
            webbrowser.open(URL)
    else:
        say("\nThe app did not answer after 2 minutes. Please send backend/start-log.txt.")

    wait = EVERY_S
    try:
        while True:
            time.sleep(wait)
            if app.proc and app.proc.poll() is not None:
                say("The app stopped unexpectedly; starting it again.")
                app.start()
                continue
            if not updates:
                continue
            try:
                sha = latest()
                wait = EVERY_S
            except Exception as e:
                # GitHub allows 60 checks an hour without a login; back off on refusals or network trouble
                wait = 600 if "403" in str(e) or "429" in str(e) else EVERY_S * 2
                continue
            if sha == current():
                continue
            say(f"\n{time.strftime('%H:%M:%S')} A new version is available; updating...")
            me = Path(__file__).read_bytes()
            try:
                app.stop()
                if apply_update(sha):
                    install_packages()
                say(f"Updated to {sha[:7]}. Refresh the page in your browser.")
            except Exception as e:
                say(f"The update did not finish ({type(e).__name__}: {e}); carrying on with the current version.")
            if Path(__file__).read_bytes() != me:   # this launcher itself changed: hand over to the new one
                say("Restarting the launcher...")
                LOG.close()
                sys.exit(subprocess.call([sys.executable, str(Path(__file__))], env={**os.environ, "MCB_RELAUNCHED": "1"}))
            app.start()
            wait_until_up()
    except KeyboardInterrupt:
        pass
    finally:
        app.stop()


if __name__ == "__main__":
    main()
