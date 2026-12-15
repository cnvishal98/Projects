# Material Cost Bridge

A web app that explains the change in material cost between two datasets by splitting it into
**Volume, Price, NMCI (net material cost impact), Embedded currency and Direct currency** effects.
It supports three comparisons: **cycle on cycle** (forecast cycle vs previous cycle), **year on year**
and **quarter on quarter**.

The owner is an FP&A / Anaplan solution architect. Users are finance and procurement analysts, so
the app should follow FP&A habits: versions, period rollups, drill-down, and impacts that reconcile exactly.

## Current state

**Update:** the owner asked for the engine to replicate the Anaplan model's logic. `backend/engine/impacts.py`
implements the Anaplan COC / YOY / QOQ impact modules (saving = positive), documented in `docs/anaplan_logic.md`,
with open decisions listed there. That supersedes the prototype method below for the production engine,
pending the owner's answers on the listed issues. The prototype section is kept for reference.
The Forecast Engine (04.02) and every upstream module (00.05 FX, 04.03 GLI Top/Tail, 06.03 embedded factors,
16.01/05.03 WAP) and the NMCI breakdown (`engine/nmci_breakdown.py`) are built from raw data (`engine/*.py`, chained in `engine/pipeline.py`); nothing is pulled from Anaplan. The cost model index is an input.
Key = Material Code · Site Code · UOM · Payment Term · Org Currency. FY = Jan–Dec. Demo cycles: Feb-26, Aug-26, Oct-26
(current), plus a Nov-25 snapshot; all heavy. Demo data is a made-up soft drinks dataset in `samples/beverages/`.
The engine was checked against the owner's Anaplan blueprint export (line items + formulas); the export itself is client
material and is not stored in the repo. Findings and open decisions: `docs/anaplan_logic.md`.

**Planning (Dec 2026):** the owner wants an end-to-end Anaplan replacement. The Cycles screen was removed (owner: it gave no information); cycle states stay in the code. Built: cycle workflow (Open → Locked → Closed; no
approvals, as in Anaplan), file loads with checks and preview, buyer input, audit log (`backend/app/workspace.py`, screens in
`frontend/src/pages/`). Master and transaction data at 5 Key level (Site, GLI, 5 Key; actuals, CPE, forecast volume, FX per cycle) live in their own
database tables (`app/master.py`: SQLite at `.workspace/master.sqlite`, or PostgreSQL), loaded on the Data screen (the app decides full or
incremental; transaction data goes to the current cycle; a 5 Key load adds missing sites and GLIs; exchange rates at 5 Key
are calculated from the per-currency rate file, not loaded; "w/o triangulation" = 1 / AVG EUR[OC] is an assumption to confirm).
Buyer input (Buyer's Cockpit, `app/cockpit.py`) reads those tables: price per 5 Key and quarter by precedence Override → CPE →
Previous cycle → Last actual / Previous quarter → Missing (no cost model), exceptions, override prices in `md_bi_override` (read by the calculation; every change also in `md_bi_override_log`), review marks in `md_bi_review`. Overrides are typed into a
browser draft (autosaved in localStorage, undo / redo, paste, bulk change) and previewed (`POST .../preview`: before / after,
later quarters that follow, money) before a save with a reason. Each forecast price carries its origin (source, quarter, cycle; traced through carried
quarters and the previous cycle) for the price trace panel. Uploads: `POST .../upload/check` (nothing saved) then draft or save;
override template at `/api/download/cockpit/{cycle}/template`. Edit in Excel (local app only, `app/excel_link.py`): `POST .../excel` writes the grid for the filtered keys to `.workspace/excel/` and opens it; the screen polls `GET .../excel` every 3 s and changed override cells (vs the last read; a cleared cell = remove) go into the draft after the upload checks. Previous cycle snapshot (Data screen table `snapshot`, owner): a file with the final forecast price (OC) and volume per 5 Key and quarter of an earlier cycle (A1 "Aug 26 Cycle | Snapshot", "Forecast price (OC)" / "Forecast volume" over quarter columns, row 2 "5 Key" + quarters; `master._read_snapshot`); a load replaces that cycle's snapshot. Buyer input uses it as the previous cycle when it is the latest earlier cycle (wins over recalculating that cycle); the calculation uses the latest snapshot before the first loaded cycle as the opening cycle (its name and month). The engine now returns the snapshot cycle's rows too (`snapshot_cycle` = True; a base for cycle on cycle only, no impacts of its own; `Dataset.snapshot_cycles`, in /api/meta): Reports compare the first loaded cycle with it and do not offer it as the current cycle; the made-up "Opening" is dropped in Workspace._run. The demo now shows its Nov-25 snapshot the same way. A made-up sample is made from the current cycle at `/api/download/snapshot-sample` (prices -6 % to +4 %, volumes ±10 %). Missing prices are one line above the grid (owner: the two-panel block was not understood). "New lines" is called "No recent actual volume". Missing data is
None (shown "–"), a loaded zero is 0. Performance (110k keys): rows keep only what the KPIs, filters and flags need, per-quarter
detail is built in `_detail` for shown rows; flags, figures and sorted results are cached per filter set and cleared for changed
keys (`_changed`); GC is paused while building and the result frozen; the latest cycle is calculated at start-up. Screens never wait for a recalculation (owner's machine: requests queued for minutes behind it): the workspace has separate locks for changes, building inputs and the calculation; after a change `dataset(wait=False)` returns the previous figures and recalculates in the background, `GET /api/status` says `updating` and a banner shows until the screens reload by themselves; changes still use `wait=True` so a breaking change is refused. The calculation runs in a separate worker process (`app/results.py`, spawn, a fresh one per run, stops with the app; MCB_CALC_PROCESS=0 in tests) so it does not slow the screens. Results are saved (pickle + zlib, ~20 MB per 100k keys) in %LOCALAPPDATA%\MaterialCostPlanning\results on Windows (not OneDrive), else .workspace/results: the figures and up to 6 comparisons, under a fingerprint of the inputs and the calculation code (engine, service, from_master). After a restart the saved figures are shown at once and checked in the background (recalculated only if inputs or code changed); after a background recalculation the comparisons the screens used are redone before they ask. KPIs (for the current filters): forecast spend (price × forecast
volume × OC→EUR at 5 Key), price coverage (quarters with demand that have a price), price impact vs the latest actual price, override
impact, reviewed / pending. Missing prices split by forecast demand; exposure ranked (own price, else same GLI's median EUR price). The owner wants it built in phases; the old commodity QoQ grid is off the screen (cost models
are to be removed). The owner wants no Anaplan wording
or module numbers on screen; **every screen runs on the Data screen's tables** once a cycle there has forecast volume and
exchange rates (`app/from_master.py` maps them to the calculation's inputs, with an unseen "Opening" snapshot before the
first loaded cycle; until then the demo is shown). Settings not on the Data screen yet (GLI %, price limits, deviation
bands, embedded exposure, cost model index) still come from Calculation inputs. Data screen cycles keep their own states
and frozen numbers (`cycle_state_md`, `frozen_md`). Home and Reports never get every line: `POST /api/agg` (service.aggregate,
TS twin in `lib/agg.ts` for the demo) returns the totals each view shows. Scale (made-up 50k keys, 3 cycles): calculation ~35 s,
a comparison ~12 s, totals < 1 s; repeated text is stored as categories; memory peaks ~3 GB during the calculation. Storage is behind a `Store` interface: PostgreSQL (`app/db.py`, when MCB_DATABASE_URL is set; generic
JSONB tables, one transaction per action) or files (`backend/.workspace/`). Hosting: Docker package (`Dockerfile`, repo-root `render.yaml`) for Render with Supabase PostgreSQL via MCB_DATABASE_URL (Session pooler; connections use `db.pg_connect`: no prepared statements, keep-alives); MCB_HOSTED=1 hides Edit in Excel; MCB_NO_DEMO=1 (also in the Dockerfile) shows "No data loaded yet" on Home, Buyer input and Reports instead of the demo figures until a Data screen cycle can be calculated (`main.no_data`; /api/meta etc. answer 409, /api/workspace has `no_data`); the demo workspace stays underneath for its settings and cycles. Free Render (512 MB, 0.15 CPU) ran out of memory with ~100k keys (figures alone ~2.2 GB measured); the owner cut the hosted data to ~5k keys (Dec 2026). Measured (made-up data, Dec 2026): memory grows linearly with keys, peak ~1.1 GB at 10k keys (~0.58 GB at 5k, so free Render is already over at ~5k); the calculation run is the peak (it doubles memory while running), then Buyer input. Quick wins done: comparisons kept compact (text and yes/no as categories, numbers as numbers; 124 → 31 MB per comparison at 10k keys), at most 4 in memory (`service.KEEP_FRAMES`) and 2 encoded /api/lines answers. Next: Bridge pages/totals instead of every line, Buyer input as columns, calculation in parts. Guide: docs/deploy_render_supabase.md. Sign-in (hosted app only, `app/auth.py`, Dec 2026): email + password checked by Supabase Auth (`/auth/v1/token`), then the app's own HttpOnly cookie `mcb_session` (email|expiry|HMAC-SHA256 with MCB_SESSION_SECRET, 12 h); on only when SUPABASE_URL and SUPABASE_ANON_KEY are set (render.yaml; the key is pasted in Render); every /api path but health, version and /api/auth/* needs it (middleware `require_sign_in`, which also sets x-user to the email for the audit log); users are added in the Supabase dashboard, sign-ups off; frontend: `pages/SignIn.tsx`, App gate on /api/auth/me, a 401 anywhere brings the sign-in screen back (fetch wrapper in main.tsx). No roles (owner's choice): everyone signed in may do everything; locally a name box labels audit entries. Supabase Data API is off (no exposed schemas; RLS is off on the tables). **Working as** (header, next to the name box; owner): one buyer ("Buyer N" from the 5 Key master) or Super user (FP&A, data loading, other teams). A buyer sees only their keys on Buyer input, Home and Reports (Buyer filter fixed, own draft per buyer) and can change only their keys (`X-Buyer` header, checked in `_check_buyer`; audit user "name (Buyer N)"); a super user sees everything with a Buyer filter on Reports. Results carry `buyer` (service.ATTRS, mapped per key in Workspace._run; not an engine input). A convenience until sign-in, not security. Role rules stay in the code behind `ENFORCE_ROLES` for when sign-in arrives. The demo build runs the backend's Python in the browser
(Pyodide). Not built yet: roles by category, overlays (08), FACT/FAFB (09/10), landed cost (15),
scheduled feeds, exports. Process map: `docs/process_flow.html`.

**Screens (Dec 2026):** three steps (1 Data, 2 Buyer input, 3 Reports) reached from a flow on Home, not tabs (owner); each step shows "Home / Step n of 3" with the steps either side, the audit log is in the header. **Locking and closing are hidden for now** (owner): the code, `pages/Close.tsx` and the cycle states stay; Data screen cycles start open. Owner: each piece of
information in one place only, and keep Reports as simple as possible (too much information confuses the client). Home is
the only summary (to-dos, four answers: spend, change, materials needing attention, drivers). Flagged prices are reviewed
and fixed in Buyer input (the separate Check screen was removed). Reports: cost bridge with movers, by dimension, NMCI
breakdown, forecast by quarter; three filters; no reconciliation or rule panels. The Cycles tab, the price validation
screen and "start new cycle" are removed (owner: new cycle comes later). **Cost models are removed for now** (owner's choice): their result is a transaction input,
`cost_model_index` (cycle × 5 Key × quarter: QoQ index plus optional feedstock / conversion / forex parts); a key with a
row counts as having a cost model. Agreed for later (owner will say when): speed and memory: profile a 100k-key run, save results (Parquet) and reuse them, recalculate only changed keys, float32 for prices / volumes / rates (money in float64), read Data screen tables straight into frames; DuckDB / Polars after that. Still to do (owner's next scope): master / transaction data as a toggle on top
instead of the side panel, no checks shown before the cycle; buyer input at 5 Key level is in phase 1 (see above).

**Assistant (Dec 2026, phase 1 built):** chat panel (`frontend/src/components/Assistant.tsx`, "Ask" button on every
screen but the static demo) on `POST /api/chat` (`backend/app/assistant.py`, server-sent events: status, text, sources,
done, error). Claude via the Anthropic SDK (model `MCB_CHAT_MODEL`, default claude-opus-5-5, effort `MCB_CHAT_EFFORT`
medium, server-side refusal fallback on), manual tool loop with data tools that read `Dataset.agg` (get_options,
get_bridge, get_breakdown, get_key_detail; drivers reported as effect on spend, + = cost increase) plus Anthropic's web
search for real-world reasons (cited, given as likely causes; searches carry no supplier names, keys or amounts). The
screen's view goes with each question (Reports sets it in `lib/chatContext.ts`); "Working as" a buyer limits every tool
to that buyer's keys. Conversations live in memory (latest 100). Off until ANTHROPIC_API_KEY is set (`GET /api/chat`
says). Owner: the data used is modified (masked), so sending it to the AI is fine. Tests use a fake client
(`tests/test_assistant.py`). Every answer that reports a change explains why in the same answer (owner: no separate "Why?" buttons), with
real-world events from the market, the FMCG sector / peers and the company (MCB_COMPANY, optional), not restated drivers
(owner: answers only repeated the data); a reminder follows the first data tool result of a question until it searches.
Next: commodity → market map per material, saved explanations; later: suggested questions on Home, explanations in the Reports download.

`prototype/index.html` is a single-file vanilla-JS prototype with sample (made-up) data. It holds the
agreed bridge logic (`agg()` and `bridge()` functions), a waterfall chart, a drill-down table and CSV
upload. Treat it as the **reference implementation**: the production engine must give identical
results on the same input.

## Target architecture

- `backend/`: Python 3.12, FastAPI, pandas (move to DuckDB/Polars if volumes are large), pytest
- `frontend/`: React + Vite + TypeScript, Tailwind, AG Grid (drill-down), Recharts or a custom SVG waterfall
- Database: Postgres. Each forecast cycle is stored as a version, so cycle on cycle = version N vs N-1
- Uploads: Excel/CSV extracts for volume and cost, commodity indices, index linkage and FX rates

## Bridge methodology (do not change without asking)

Cost bridge in reporting currency (RC), which is **EUR** (confirmed by the owner). The calculation runs per entity × material line, aggregated
over the selected months.

Aggregation per line: V = Σ volume; P = Σ(V·price)/V (transaction currency, TC);
F = cost_RC / cost_TC; I, E, L = cost_TC-weighted averages of index, fx_index and link.

Sequential order: volume, then price (in TC at base FX), then translation.

```
Volume        = (V1 − V0) × P0 × F0
Embedded FX   = V1 × P0 × L0 × (E1/E0 − 1) × F0
NMCI          = V1 × P0 × L0 × (E1/E0) × (I1/I0 − 1) × F0
Price         = V1 × (P1 − P0) × F0 − Embedded FX − NMCI
Direct FX     = V1 × P1 × (F1 − F0)
Check         = V0·P0·F0 + Σ impacts == V1·P1·F1   (must hold for every line)
```

Symbols: V volume, P price in TC, F RC per TC, I commodity index (index currency, usually USD),
E TC per index currency, L share of price linked to the index. 0 = base, 1 = current.

- NMCI = commodity-index-driven impact (the owner's definition: "net material cost impact", from the commodity index)
- Embedded currency = from the commodity index currency (TC per USD move on the index-linked share)
- New or discontinued lines (present on one side only) go 100% to Volume
- Base selection: cycle on cycle = same months in the base cycle; year on year = same months one year earlier,
  same cycle; quarter on quarter = previous quarter, same cycle

## Input data spec

Flat schema (one row per cycle × month × entity × material):
`cycle, period (YYYY-MM), entity, material, currency, volume, price, index, link, fx_index, fx_reporting`

Real data is expected as separate extracts that the backend must join:
1. Volume and cost by cycle × month × entity × material (price per unit or total spend, in TC)
2. Commodity index per material per month per cycle, plus the material → index mapping
3. Index linkage % per material (possibly per supplier/contract)
4. FX per month per cycle: TC → RC, and TC → index currency

## Open questions (confirm with the owner before building those parts)

1. Is linkage % fixed per material or contract-specific?
2. Does NMCI include the non-indexed price change, or only the commodity-index effect?
3. Should new or discontinued lines go to Volume or to a separate "Mix / new-lost" bar?
4. Data volume per cycle (decides whether pandas is enough or DuckDB is needed)

## Working rules

- Port the engine first, with pytest tests that (a) reproduce the prototype's numbers on its sample data and
  (b) assert reconciliation (residual < 0.01) for every line in every comparison mode
- Keep the engine a pure function of (current rows, base rows) with no I/O, so it can be tested and reused
- Follow the data handling rules below
- All money is shown in reporting currency (EUR, formatted as €); cost increases are adverse (red), decreases favourable
- Don't take screenshots, and don't leave files that take up space (images, dumps, copies of data). Check UI changes
  with the type check, tests and a headless run that reports console errors; delete scratch files when done
- Always work on and push to the `main` branch (owner's choice): the local app updates itself from `main`, so work
  on any other branch never reaches the app. If a session is set up on another branch, merge it into `main` and push `main`

## Data handling (client data)

Real client data (purchase volumes, prices, supplier terms) is commercially sensitive and may be under NDA.

- Real extracts go in `data/` only. `data/` is git-ignored: never commit, move or copy client files elsewhere in the repo
- Before reading anything in `data/` for the first time in a session, confirm with the owner that the client allows its data to be processed by AI tools
- Tests, fixtures and demos use masked sample data only, in `samples/` (e.g. "Material A", "Entity 1", values scaled by a constant)
- Never put real values, names or file contents in code, comments, test fixtures, commit messages, logs or docs
- Don't print large slices of client data to the terminal; work with summaries and row counts
- If client data is ever staged or committed by mistake, stop and tell the owner straight away (it stays in git history)
- In production, data lives in Postgres with access controls, not in files; connection strings and secrets go in `.env`, which is also git-ignored
