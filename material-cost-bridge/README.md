# Material Cost Planning (material cost bridge)

A planning app for material cost forecast cycles, plus the cost bridge report. It explains the change in material cost between forecast cycles, years or quarters as **Volume, NMCI, Direct FX and
Embedded FX** (plus an explicit **Unexplained** bar). It replicates the Anaplan logic end to end: the **Forecast Engine
(04.02)**, price validation, and the **COC / YOY / QOQ impact modules (07.01–07.03)**.
See `docs/anaplan_logic.md` for the logic and the open decisions, and `docs/process_flow.html` for the end-to-end process.

## Screens

The app opens on **Home**, the only summary screen:
- **What to do now**: a to-do list (missing data sets; lines Buyer input flags: missing prices, CoC and QoQ exceptions;
  then lock / close), each with a button that opens the screen where it is fixed, already filtered.
- **Four answers** for the chosen year: total forecast spend, how much material cost changed, which materials need
  attention, and what is driving the change.
- **Where the cycle stands**: the four steps with their status, and the lock / close buttons.

Each thing is shown in one place only. A step bar at the top of every screen leads through the four steps.

| Step | Who | What |
|---|---|---|
| **1 Data** | Data maintainer | One screen for master data (Site, GLI / FG, 5 Key) and transaction data (Actuals, CPE, forecast volume, exchange rates per currency). Pick the files: the app decides full load or update, and transaction data goes to the current cycle. A 5 Key file also adds the sites and GLIs it uses that are missing. Exchange rates at 5 Key level are calculated (End rate to LC, LC to EUR, OC to EUR, OC to EUR w/o triangulation) from the currency rates and each key's OC and LC (the site's currency, else its country's). Search and download every table. Stored in the database (`backend/.workspace/master.sqlite`, or PostgreSQL), read a page at a time. The old model input tables are under 'Calculation inputs' (the cost model index is loaded there) until the calculation reads these tables |
| **2 Buyer input** | Buyers | Where flagged prices are reviewed and fixed. Every 5 Key loaded on the Data screen, with its price per quarter and where it comes from (override, CPE, previous cycle, last actual, previous quarter, missing); lines to review (new / existing, top / tail, QoQ and CoC exceptions, missing prices); filters by buyer, network, PT, PC, site, supplier; override prices typed in the grid or loaded from a file (Excel, CSV, tab-delimited; the download loads back); reason required, audit log (`backend/app/cockpit.py`). KPIs for the current filters (forecast spend, price coverage, price impact vs last actual, override impact, reviewed / pending), each opening its keys; missing prices split by forecast demand and ranked by forecast exposure; keys marked as reviewed. Grid: forecast volume, spend and price impact (EUR), largest QoQ move and CoC % per key, QoQ / CoC % (or volume, spend) under each price, cells shaded beyond the limits. Overrides work like a spreadsheet (select, type a price or +5%, copy and paste from Excel, Delete, undo / redo) and go into a draft kept in the browser; bulk change (%, amount, set, back to calculated) on selected cells or every key in the filters over a range of quarters; before saving, a review shows original against revised prices, later quarters that follow, and the change in spend, price impact and override impact; reason required; a save can be undone; full override history per key. Price trace side panel (click a price's dot): source, origin traced through carried quarters and the previous cycle, how the price order was applied. Downloads for the keys in the filters or all keys: the grid, or an override template (key × quarter). **Edit in Excel** (app on your own computer): opens the keys in the filters in Excel; each time you save there, the changed override prices come into the draft within a few seconds (clear a cell to go back to the calculated price), then Review & save as usual. Uploads are checked first (what would change, rows in error with their file row, error report to download), then go into the draft or are saved with a reason. "–" = no data, 0 = a loaded zero, N/A = nothing to compare with. Built for 100,000+ keys: results kept per filter set, per-quarter detail built only for the rows shown, the latest cycle calculated at start-up |
| **3 Reports** | FP&A, procurement leadership | Kept simple: one view at a time (cost bridge with the biggest movers; by category, country, supplier down to the 5 Key; NMCI breakdown; forecast by quarter), compare cycle on cycle, year on year or quarter on quarter, three filters, one download |
| **Audit log** | Everyone | Who changed what, from and to, when and why |

**Assistant** (the **Ask** button, bottom right, on every screen): ask about the figures in plain words ("why did
Packaging go up against Aug-26?") and get the answer with **likely real-world reasons** (commodity markets, currencies,
demand) and the web pages they come from. Every figure comes from the app (the same totals as Reports, for the
comparison, period and filters on screen and the buyer you work as); the reasons come from a web search and are
labelled as likely causes, not proven ones. It uses Claude through the Anthropic API (`backend/app/assistant.py`) and
is off until a key is set: put `ANTHROPIC_API_KEY=...` in `backend/.env` (see `backend/.env.example`) or in the host's
settings (Render: the `ANTHROPIC_API_KEY` variable), then restart. It is billed per use by Anthropic. Questions and the
totals the answers need go to Anthropic; web searches carry only commodity, country, currency and period. Not in the
static demo.

Steps are opened from the flow on Home (no tab bar); locking and closing a cycle are hidden for now.

Home and Reports run on the Data screen's tables (and saved buyer overrides) once a cycle there has forecast volume and exchange rates; until then they show the demo. Settings not on the Data screen yet (GLI %, price limits, deviation bands, embedded exposure, cost model index) still come from Calculation inputs, so NMCI and embedded currency are 0 for keys they don't cover.

Roles are switched off for now: everyone can do everything, and the name you type at the top right labels your changes
in the audit log. **Working as** (top right): pick your buyer to see and change only your keys on Buyer input, Home and Reports, or
"Super user" (FP&A, data loading, other teams) to see everything, with a Buyer filter on Reports. Roles are not enforced
(the hosted app has a sign-in, but everyone signed in may do everything), so this is a convenience, not a security setting. Starting a new cycle is not in the app for now.

What can change follows the cycle's status: data loads and planner input while Open, nothing once Locked (it can be
unlocked); master data any time. Closing a cycle freezes its numbers. Every accepted change recalculates the model; a
change that breaks the calculation is refused and not stored.

**Cost models are not built in the app for now.** Their result comes in as data: the **cost model index** per cycle ×
5 Key × quarter (`cost_model_index`: the quarter-on-quarter index, with its feedstock, conversion and forex parts for
the NMCI breakdown; blank parts are 0 and their share of NMCI shows as Others). A key with an index row in the cycle
counts as having a cost model in the forecast rules.

The workspace is kept in files in `backend/.workspace/` (git-ignored), or in PostgreSQL (see below), behind a `Store`
interface (`backend/app/workspace.py`).

## Run it on your computer (no coding)

1. Install Python 3.12 or newer from python.org (on Windows, tick "Add python.exe to PATH").
2. Download this folder (on GitHub: Code, then Download ZIP) and unzip it.
3. Double-click `start.bat` (Windows) or `start.command` (Mac; the first time, right-click it and choose Open).
   The first start installs pandas and the web server from pypi.org (a few minutes); later starts take seconds.
4. The app opens at http://127.0.0.1:8000. Keep the black window open while you use it; close it to stop.

While it runs, it updates itself: every 90 seconds it checks GitHub for a newer version of this folder, copies it in
(your `.venv` and `.workspace` stay), restarts in a few seconds and shows a "Refresh" button on the page
(`backend/run_local.py`; set `MCB_NO_UPDATE=1` to switch this off).

Your changes are kept in `backend/.workspace/` between starts. The screens it serves are a build kept in
`backend/app/web/`: after changing the frontend, rebuild them with `npm run build:local` in `frontend/`.

## Run it locally (development)

Backend (Python 3.12+):

```bash
cd backend
python -m venv .venv && .venv/bin/pip install -e ".[dev]" fastapi uvicorn python-multipart
.venv/bin/uvicorn app.main:app --reload            # http://127.0.0.1:8000/docs
```

Frontend (Node 20+), in a second terminal:

```bash
cd frontend
npm install
npm run dev                                         # http://localhost:5173, proxies /api to :8000
```

The app starts with a made-up soft drinks dataset (`samples/beverages/`, regenerate with
`python samples/beverages/generate.py`). On the Data screen, **Replace everything from a .zip** starts a new workspace
from your own inputs (a .zip of the same CSV files; **Template** downloads a small consistent slice of them). Delete
`backend/.workspace/` to start again from the demo data.

Everything except the cost model index is calculated from raw data: FX rates, GLI New/Existing and Top/Tail,
embedded currency factors, weighted-average prices, the Forecast Engine, code churn, price validation and the
COC / YOY / QOQ impacts with the NMCI breakdown (actualisation, baseline, feedstock, conversion, forex, others).
Nothing is taken from Anaplan. See `docs/anaplan_logic.md`.

## Database (PostgreSQL)

Set `MCB_DATABASE_URL` (in the environment or `backend/.env`, see `backend/.env.example`) and the app keeps the
whole planning workspace in PostgreSQL instead of files; install the driver with `pip install "psycopg[binary]"`.
Tables are created on first start (`backend/app/db.py`): `mcb_table` / `mcb_row` (input tables, one JSONB object per
row), `mcb_doc` (cycle stages, reviews, frozen results) and `mcb_log` (the audit log, append-only). Each action is
saved in one transaction, and actions run one at a time. An empty database is seeded with the demo data.
`backend/tests/test_db.py` runs against a throw-away database given in `MCB_TEST_DATABASE_URL`.

## Put it online (Render + Supabase)

See [docs/deploy_render_supabase.md](docs/deploy_render_supabase.md): the app runs on Render from the `Dockerfile`,
the data is kept in a Supabase PostgreSQL database. Sign-in: one email and password per user, held by Supabase Auth
(`backend/app/auth.py`, on when `SUPABASE_URL` and `SUPABASE_ANON_KEY` are set; the local app never asks).

## Tests

```bash
cd backend && .venv/bin/python -m pytest          # engine + API
cd frontend && npm test                             # aggregation + formatting
```

## Static demo build

`npm run build:demo` builds `frontend/dist-demo/`, which needs no server (but saving does not work inside the Claude
page viewer, which blocks the downloads the in-browser engine needs; use the local app for that): the backend's own Python (engine, workspace,
`app/rpc.py`) runs in the browser with Pyodide (loaded from the jsDelivr CDN, about 10–30 s on first open). Until it has
started, every screen opens from bundled results (`src/demo/demo-data.json`, `src/demo/plan-snapshot.json`) and a change
you save waits for it; if it cannot start within 150 s (for example a network that blocks the CDN), a banner says so.
Refresh the bundled results after engine changes with `backend/.venv/bin/python backend/scripts/export_demo.py`.
Changes made in the demo are lost on reload. To host Pyodide yourself, build with `VITE_PYODIDE_URL` (core files;
`node frontend/scripts/fetch-pyodide.mjs` puts them in `public-demo/pyodide`, served as `./pyodide/`) and
`VITE_PYODIDE_ARCHIVES` (standard library and wheels).

## Layout

```
backend/engine/forecast.py  Forecast Engine (04.02)            backend/engine/pipeline.py  inputs -> cycles -> validation
backend/engine/impacts.py   impact modules (07.01-07.03)       backend/app/   FastAPI, dataset handling, workspace, rpc
frontend/src/pages/         Home, MasterData, BuyerInput, Bridge (Reports), Close, Audit, Data (calculation inputs)
frontend/src/components/    waterfall, quarter chart, movers, drill-down grid, key drawer, upload, planning UI
frontend/src/lib/           types, aggregation, formatting, data source and planning client (HTTP or in-browser)
frontend/src/worker/        in-browser engine (Pyodide) for the demo build
samples/beverages/          made-up inputs + generator         docs/          logic, assumptions, open decisions
```
