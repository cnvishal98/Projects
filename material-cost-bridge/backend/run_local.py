"""Starts the app on this computer and opens the browser once it answers (used by start.bat / start.command).

Everything it prints also goes to backend/start-log.txt, to send along if something goes wrong.
"""

import sys
import threading
import time
import urllib.request
import webbrowser
from pathlib import Path

HERE = Path(__file__).resolve().parent
URL = "http://127.0.0.1:8000"
LOG = open(HERE / "start-log.txt", "w", encoding="utf-8")


class Tee:
    def __init__(self, stream):
        self.stream = stream

    def write(self, s):
        self.stream.write(s)
        LOG.write(s)
        LOG.flush()

    def flush(self):
        self.stream.flush()


sys.stdout, sys.stderr = Tee(sys.stdout), Tee(sys.stderr)


def open_when_ready():
    for _ in range(240):
        try:
            urllib.request.urlopen(URL + "/api/workspace", timeout=2)
            print(f"\nMaterial Cost Planning is open at {URL}\nKeep this window open while you use it. Close it to stop.\n")
            webbrowser.open(URL)
            return
        except Exception:
            time.sleep(0.5)
    print(f"\nThe app did not answer after 2 minutes. Please send backend/start-log.txt.\n")


if __name__ == "__main__":
    print(f"Starting Material Cost Planning (Python {sys.version.split()[0]}, {sys.platform})... the first start can take a minute.")
    sys.path.insert(0, str(HERE))
    try:
        import uvicorn
        from app.main import app
    except Exception as e:
        print(f"\nThe app could not load: {e!r}\nPlease send backend/start-log.txt.")
        raise SystemExit(1)
    threading.Thread(target=open_when_ready, daemon=True).start()
    try:
        uvicorn.run(app, host="127.0.0.1", port=8000, log_config=None)
    except SystemExit:
        pass
    print("\nThe app stopped. If it said the address is already in use, the app may already be running in another window:"
          f" open {URL} in your browser. Otherwise please send backend/start-log.txt.")
