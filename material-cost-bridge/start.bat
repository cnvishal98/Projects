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
  echo Setting up for the first time, this takes a few minutes...
  %PY% -m venv .venv || goto failed
  .venv\Scripts\python.exe -m pip install --disable-pip-version-check -q "pandas>=2.2" numpy fastapi uvicorn python-multipart || goto failed
)
echo.
echo Material Cost Planning is running at http://127.0.0.1:8000
echo Keep this window open while you use it. Close it to stop.
start "" http://127.0.0.1:8000
.venv\Scripts\python.exe -m uvicorn app.main:app --host 127.0.0.1 --port 8000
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
