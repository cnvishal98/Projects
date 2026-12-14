#!/bin/bash
# Material Cost Planning: starts the app on this computer and opens it in your browser.
# First run installs what it needs (a few minutes); later runs start in seconds. Close this window to stop the app.
cd "$(dirname "$0")/backend" || exit 1
PY=""
for c in python3.14 python3.13 python3.12 python3; do
  if command -v "$c" >/dev/null && "$c" -c 'import sys; sys.exit(0 if sys.version_info >= (3, 12) else 1)'; then PY="$c"; break; fi
done
if [ -z "$PY" ]; then
  echo "Python 3.12 or newer is needed. Install it from https://www.python.org/downloads/ and open start.command again."
  read -r -p "Press Return to close."; exit 1
fi
if [ ! -x .venv/bin/python ]; then
  echo "Setting up for the first time: downloading about 30 MB from pypi.org. You will see progress below; it takes 1 to 5 minutes."
  if ! { "$PY" -m venv .venv && .venv/bin/python -m pip install --disable-pip-version-check --progress-bar on --only-binary=:all: --timeout 20 --retries 2 "pandas>=2.2" numpy fastapi uvicorn python-multipart openpyxl anthropic; }; then
    echo "Setup did not finish. If your company network blocks pypi.org, ask IT to allow it, then try again."
    rm -rf .venv; read -r -p "Press Return to close."; exit 1
  fi
fi
.venv/bin/python run_local.py
read -r -p "Press Return to close."
