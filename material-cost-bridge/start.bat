@echo off
rem Material Cost Planning: starts the app on this computer and opens it in your browser.
rem First run installs what it needs (a few minutes); later runs start in seconds. Close this window to stop the app.
cd /d "%~dp0backend"
set PY=
where py >nul 2>nul && set PY=py -3
if "%PY%"=="" where python >nul 2>nul && set PY=python
if "%PY%"=="" goto nopython
%PY% -c "import sys; sys.exit(0 if sys.version_info >= (3, 12) else 1)" || goto nopython
if not exist .venv\Scripts\python.exe (
  echo Setting up for the first time: downloading about 30 MB from pypi.org. You will see progress below; it takes 1 to 5 minutes.
  %PY% -m venv .venv || goto failed
  .venv\Scripts\python.exe -m pip install --disable-pip-version-check --progress-bar on --only-binary=:all: --timeout 20 --retries 2 "pandas>=2.2" numpy fastapi uvicorn python-multipart openpyxl anthropic || goto failed
)
.venv\Scripts\python.exe run_local.py
pause
exit /b

:nopython
echo Python 3.12 or newer is needed. Install it from https://www.python.org/downloads/
echo (tick "Add python.exe to PATH" in the installer), then double-click start.bat again.
pause
exit /b 1

:failed
echo Setup did not finish. If your company network blocks pypi.org, ask IT to allow it, then try again.
if exist .venv rmdir /s /q .venv
pause
exit /b 1
