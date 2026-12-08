# Material Cost Bridge

Explains the change in material cost between forecast cycles, years or quarters as **Volume, NMCI, Direct FX and
Embedded FX** (plus an explicit **Unexplained** bar). It replicates the Anaplan logic end to end: the **Forecast Engine
(04.02)**, price validation, and the **COC / YOY / QOQ impact modules (07.01–07.03)**.
See `docs/anaplan_logic.md` for the logic and the open decisions.

## Run it locally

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
`python samples/beverages/generate.py`). Use **Load data** to upload your own inputs as a **.zip of the same CSV files**
(**Template** downloads a small consistent slice of them); the whole model runs on upload.

Everything is calculated from raw data: FX rates, GLI New/Existing and Top/Tail, the commodity index per cost model,
embedded currency factors, weighted-average prices, the Forecast Engine, code churn, price validation and the
COC / YOY / QOQ impacts with the NMCI breakdown (actualisation, baseline, feedstock, conversion, forex, others).
Nothing is taken from Anaplan. See `docs/anaplan_logic.md`.

## Tests

```bash
cd backend && .venv/bin/python -m pytest          # engine + API
cd frontend && npm test                             # aggregation + formatting
```

## Static demo build

`npm run build:demo` builds `frontend/dist-demo/` with the demo results bundled (no backend needed).
Refresh the bundled results after engine changes with `backend/.venv/bin/python backend/scripts/export_demo.py`.

## Layout

```
backend/engine/forecast.py  Forecast Engine (04.02)            backend/engine/pipeline.py  inputs -> cycles -> validation
backend/engine/impacts.py   impact modules (07.01-07.03)       backend/app/   FastAPI + dataset handling
frontend/src/components/    waterfall, quarter chart, movers, drill-down grid, key drawer, upload
frontend/src/lib/           types, aggregation, formatting, data source (API or bundled demo)
samples/beverages/          made-up inputs + generator         docs/          logic, assumptions, open decisions
```
