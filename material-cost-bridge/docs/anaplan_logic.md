# Anaplan impact logic: as replicated in `backend/engine/impacts.py`

Source: the Anaplan forecast model's Forecast Engine (04.02) and impact modules
07.02 COC, 07.01 YOY, 07.03 QOQ. Structure and formulas only; no client values or names.
**Checked against the owner's blueprint export (line items with formulas), Dec 2026.** Where the blueprint
differed from the earlier written summary, the blueprint wins; those points are marked *(blueprint)*.

**Sign convention:** a positive impact is a saving (cost went down).
**Grain:** 5-key × quarter. **Currency:** display currency EUR.

## Shared: current values (all three modules)

| | Actualised quarter | Forecast quarter |
|---|---|---|
| Price | Actual price (00.03) | Forecast Price (04.02) × Display FX |
| Volume | Actual volume (00.03) | Forecast volume (00.04) |
| Spend | Actual spend | Volume × Price |

*(blueprint)* If **Price Validation <> 0**, current price and current spend are **0** in all three modules (volume is kept).

## Comparison (base) values

| | COC (07.02) | YOY (07.01) | QOQ (07.03) |
|---|---|---|---|
| Base price | WAP (16.01) if code churn and forecast quarter; snapshot price × previous-cycle display FX for the last actualised and forecast quarters; actual price otherwise | WAP of the PY quarter if YOY churn, else current price of the PY quarter | PREVIOUS(current price) |
| Base volume | Snapshot volume (previous cycle) or actual volume | Current volume of the PY quarter | PREVIOUS(current volume) |
| Base spend | Price × volume, or actual spend | Price × volume (churn) or spend of the PY quarter | PREVIOUS(current spend) |

## Impacts

| Impact | COC | YOY | QOQ |
|---|---|---|---|
| Price | (Pb − Pc) × Vc; 0 if either spend is 0 (churn: if either price is 0) | same *(blueprint: has the zero gate)* | (Pb − Pc) × Vc; 0 if either spend is 0 |
| Volume | (Vb − Vc) × Pb; if either spend is 0: Sb − Sc; churn: −Sc − Price | same, but churn: **−(Sc − Price)** | (Vb − Vc) × Pb; **no fallback** |
| Direct FX | Sc ÷ FX × (FXb − FX) | Sc ÷ FX × (FX[PY] − FX) | Sc(OC) × (PREVIOUS(FX) − FX) ÷ avg EUR rate of LC |
| Embedded FX | Sc × COC factor × **−1** | Sc × YOY factor | Sc(OC) × QOQ factor × OC→EUR |
| NMCI | Price − Direct − Embedded | same | same |

*(blueprint)* **Currency gates:** Direct FX is 0 when OC = LC, Embedded FX is 0 when OC ≠ LC, and both are 0 when either
spend is 0 (churn: either price), in all three modules. In YOY the gate uses the PY quarter's own price/spend.

**Price Validation = 1** (COC or NMCI outlier): Price, Direct, Embedded and NMCI are 0. Volume is **not**
gated in any module, but because current spend is 0 it falls back to *Base spend − 0*: the outlier's whole base spend shows
as a Volume saving, and its forecast spend is left out of Current spend. The app shows that amount as
"Excluded by price validation" (`excluded_spend`, not an Anaplan line item).

The engine adds one column that Anaplan doesn't have: **Unexplained** = Base spend − Price − Volume − Current spend.
It is 0 for normal lines. It is non-zero only where the Anaplan rules leave part of the change unallocated (code churn,
new keys in QOQ, actual spend ≠ price × volume), so the bridge always lands exactly on Current spend and nothing is hidden.

## Issues found: decisions needed from the owner

Replicated as Anaplan does them today; each is covered by a test. Choose: keep it, or fix it in both places.

2. **YOY code churn volume sign.** COC: −Sc − Price, so Price + Volume = −Sc. YOY: −(Sc − Price), so Price + Volume = 2·Price − Sc.
   One of these is probably a sign slip.
3. **QOQ new keys are unexplained.** Price is gated to 0 and Volume = (0 − Vc) × 0 = 0, so a new key's whole spend has no bar.
4. **Price-validation outliers become a Volume saving.** Their current spend is set to 0 and Volume isn't gated, so the full
   base spend appears as a volume saving and the forecast spend disappears from the total. Intended?
5. **Code churn base spend.** With COC churn, Volume = −Sc − Price, which treats the base spend as 0. The WAP-based base spend
   (WAP × previous-cycle volume) ends up in Unexplained.
6. **Actual spend ≠ actual price × volume** (rounding, mixed units) flows into Unexplained. Expected and small.
7. **Start of the timeline.** PREVIOUS(FX) in the first quarter returns 0 in Anaplan, which would give a large QOQ Direct FX
   (only on keys with spend in the previous quarter). The engine treats a missing rate as "no FX movement".
8–11. NMCI breakdown formula findings: see the NMCI breakdown section below.

**Closed by the blueprint** (the written summary had missed a gate): YOY new keys counted twice (YOY Price has the zero-spend
gate); Direct FX on new/discontinued keys (gated on zero spend); Direct FX when OC = LC in YOY/QOQ (0 in all three);
Embedded FX sign (06.03 builds COC as new − old and YOY/QOQ as old − new, so the −1 in 07.02 makes all three consistent).

## Forecast Engine (04.02): built in `backend/engine/forecast.py`, run by `backend/engine/pipeline.py`

Runs per cycle, quarter by quarter (PREVIOUS = the same key's previous quarter in this cycle). Each cycle's
forecast price, source and CC volume become the next cycle's snapshot (05.10 / 05.11 / 05.03).

1. **Price source.** Heavy cycle: actualised quarter → Actualized; any override → Overrides; base quarter → CPE, then
   Previous Cycle Price, then the Packaging Top/Tail × New/Existing rules (each only if its price — WAP or PQ Actualized —
   is non-zero), then PQ Actualized (Latest 4Q price of the previous quarter), then Missing; later quarters →
   CPE (not Packaging), then Previous Cycle Price (not Packaging / F&F / Food Ingredients), then Missing if the previous
   quarter was Missing, then Index Applied on Pre. Quarter (cost model mapped), then Pre. Quarter. Non-heavy cycle: the
   previous cycle's source (05.03) for **every** quarter, actualised ones included.
2. **Base price (RMPM)** from the chosen source; non-heavy cycle uses the previous cycle's snapshot price (05.10) everywhere.
   WAP = 05.03 Avg Price at PAM 5 Key Top for Top + New, else 16.01 Weighted Avg Price in OC.
3. **Final Net index** = 14.18 Final Index (only with a cost model), zero for CPE / Overrides / Price Rollover / Missing.
   Not zeroed for Actualized (only affects the displayed price there). Packaging: zero for Tail lines whose cost model has
   no 14.18 Price Index, otherwise only in the listed base-quarter / Index-on-Pre.-Quarter cases.
4. **Final price** = RMPM for CPE / Overrides and for F&F / Food Ingredients in the base quarter; RMPM × (1 + index) ÷ embedded
   factor for non-Packaging Previous Cycle / PQ Actualized / Pre. Quarter, and for the Packaging-Tail cases; else
   RMPM × (1 + index). Embedded factor = 1 − 06.03 COC factor where OC = LC and the factor ≠ 1, else 1.
5. **CC – Latest 4 Q Price** (00.03) = the actual OC price in the cycle's last 4 actualised quarters if non-zero, else
   PREVIOUS: the most recent non-zero actual price, carried forward.

**Price validation:** only where the key's Price Validation Applicability (02.01) is on, in forecast quarters.
Applicability = 01.01 *Apply Price Validation* on AND (Finished Products: 02.11 Country × Market flag; otherwise:
02.10 Country-PC flag AND **Top GLI** — Tail lines are never validated). NMCIa = COC NMCI
before validation and **without the code churn branch**. Outlier = CoC movement % (0 when there is no
previous-cycle price) or NMCIa outside the 03.11 (Country-PC) or 03.12 (Country × Market, Finished Products) band.

**Code churn:** Consider GLI Code Churn on, GLI not excluded, GLI Type COC (or YOY), and *not* a deviation: Deviation % =
current price ÷ WAP − 1 (0 if either is 0) inside the 03.10 Min/Max Deviation % (one global band).

### System parameters (01.01–01.07), checked against the owner's Oct 26 cycle settings

| Parameter | Oct 26 cycle | Engine |
|---|---|---|
| Previous Cycle | Aug 26 | the cycle before in `cycles.csv` |
| Base Quarter | Q4 FY26 = first forecast quarter | first non-actualised quarter ✔ |
| Previous Quarter / Latest Actualized | Q3 FY26 = last actualised quarter | ✔ |
| Last 4 Actuals | Q4 FY25 – Q3 FY26 | last 4 actualised quarters ✔ |
| Previous Year Quarter | quarter − 4 | ✔ |
| Time range | Q1 FY25 – Q4 FY27 | demo uses the same ✔ |
| Heavy Cycle? | on (Aug 26 is also heavy) | `cycles.heavy` (one value per cycle) |
| Model Logic | on | `cycles.model_logic` (off → no index) |
| Consider GLI Code Churn | on | `cycles.consider_gli_code_churn` |
| **Apply Price Validation** | **off** | `cycles.apply_price_validation` (off → no key is checked). The demo has it **on** in every cycle, so the Price validation screen has prices to show. There is no approval step: an outlier stays out of the bridge until its price or the limits change |
| Lock RMPM / Lock CM | off | write access only; no effect on calculations |

In Anaplan only the current cycle is calculated; earlier cycles exist as snapshots (05.xx). The engine recalculates each
cycle in order with that cycle's own switches, and passes its forecast price, source and volume on as the next
cycle's snapshot. The real model has more cycles (May 26 between Feb 26 and Aug 26); the demo uses Feb, Aug, Oct.

## Upstream modules: rebuilt from raw data (no Anaplan inputs)

Every number that used to be an Anaplan output is now calculated here from raw data. Per cycle, in order
(`engine/pipeline.py`):

| Anaplan | Module | Raw inputs |
|---|---|---|
| 00.05 Exchange rates | `engine/fx.py` | `fx.csv` AVG/END rates per EUR and per USD; `currencies.csv` EU / Non EU |
| 04.03–04.05, 03.01/03.02 GLI type, Top / Tail | `engine/gli.py` | actuals, forecast volume, previous snapshot, `gli_parameters.csv`, optional `gli_overrides.csv` |
| 14.04–14.21 index per cost model | `engine/index.py` | `models`, `model_feedstocks`, `model_conversion`, `commodities`, monthly `commodity_prices`, `commodity_buyer_input`, `conversion_cost`, `price_index`, optional `index_overrides` |
| 06.02 → 06.03 embedded factors | `engine/embedded.py` | `embedded_exposure.csv` (exposure % per embedded key × currency) + FX |
| 16.01 WAP, 05.03 Avg Price at PAM key | `engine/wap.py` | actuals + previous snapshot, pooled on `keys.pam_key` |
| 04.02 Forecast Engine | `engine/forecast.py` | all of the above + CPE, overrides, forecast volume |

Formulas are in each module's docstring and checked by `tests/test_upstream.py`. Short version:

- **FX.** End Rate to LC = 1 if OC = LC, else END EUR[LC] ÷ END EUR[OC]. OC to EUR = End Rate to LC ÷ AVG EUR[LC].
  Final End rate (index forex) = END EUR in the EU region, else END USD.
- **Index.** Final Index = Price Index (if switched on) → else Index Override → else Feedstock + Conversion + Feedstock
  Forex + Conversion Forex. Feedstock movement = override → buyer QoQ (Non-CRM) → lagged 3-month average of the monthly
  price (Net, else Gross). Lags: No Lag 0, One Quarter 3, Quarter+1 4, Quarter+2 5, Two Quarters 6 months. Forex
  movement lags: R0/R1, R1/R2, R2/R3, (2R1+R2)/(2R2+R3), (2R2+R3)/(2R3+R4). Division by zero = 0.
- **Embedded.** Summed over exposure currencies: COC = x ÷ ERL × (ERL − ERL previous cycle) (EUR display uses the OC to
  EUR rate); YOY = x × (ERL[q−4] − ERL) ÷ ERL; QOQ = x × (ERL[q−1] − ERL) ÷ ERL.
- **WAP (16.01).** Per PAM key: actualised quarter → Σ actual OC spend, else Σ snapshot price × volume; ÷ volume with
  spend (else priced snapshot volume). EUR = actual EUR spend ÷ volume, else OC WAP × previous-cycle OC to EUR.
- **05.03.** New keys: volume-weighted snapshot price; otherwise the price of the most recently created code in the PAM key.
- **GLI.** Start month = earliest of actual intro (previous year, else this year) / forecast intro (this year, else next) /
  previous heavy cycle month (if the previous cycle had volume), capped at the current month. New if after "new GLI after"
  (default: previous heavy cycle month). YOY-New for 4 quarters from the start quarter. Top = New in the base quarter, or
  within the category's cumulative % of segregated spend (Feb/May: last year's actuals; Aug/Oct: this year's H1 actuals
  + H2 of the segregation cycle's snapshot), or the first GLI past the line, or no spend but forecast volume.

### Assumptions to confirm (could not be read from the blueprint)

1. **Snapshot at cycle close** (05.10 / 05.11 / 05.03 source): taken as the cycle's forecast price, CC volume and price source.
2. **Applicable Cycle for GLI Identification / "new GLI after"**: taken as the previous heavy cycle's month (overridable per cycle).
3. **Group for "Rank for Creation Date"** (05.03): the PAM key; and the rank counts only codes that have a previous-cycle
   price, so a brand-new code with no price does not hide the price of the code it replaces.
4. **Segregation cycle** for Aug/Oct Top/Tail: given per cycle in `cycles.segregation_cycle` (demo: Feb-26).
5. **USD_GL** currency handling is not modelled.
6. **Logistics index** (14.16/14.17) is left out, as it is not part of Total Index.
7. *Country-PC* limits (03.11) are keyed by Country × Category (the made-up data has no profit centre).
8. Missing limits mean "no limit" here; in Anaplan a blank limit is 0 (and 03.11/03.12 fall back to PREVIOUS).
9. Months come from quarterly data (GLI intro month = first month of the quarter with volume).

Observed behaviour worth knowing (faithful to the blueprint): a **Top packaging line with a new code and no cost model**
gets *Missing Price* in the base quarter (no rule covers it). The timeline starts at FY25-Q1, so quarter-on-quarter
for FY25-Q1 and year-on-year for FY25 have no base (all of it shows as Unexplained / Volume).

## NMCI breakdown (07.01–07.03 "Feedstock Impacts", 14.26–14.28): built in `backend/engine/nmci_breakdown.py`

Every key × quarter's NMCI is split into named parts; **Others = NMCI − the named parts**, so the parts always add up
to NMCI. Every part is 0 when the base or the current spend is 0. Formulas are in the module docstring and checked in
`tests/test_nmci_breakdown.py`.

| Part | COC (07.02) | YOY (07.01) | QOQ (07.03) |
|---|---|---|---|
| Actualisation | actual quarters: price change − Direct − Embedded | – | actual quarters (no CPE flag) |
| Contract actualisation | base quarter with CPE ≠ 0 and source = Overrides | – | same, base quarter only |
| Baseline | (prev − current OC price at the "Find Base Quarter") × previous cycle's cumulative index × volume × prev-cycle OC→EUR | – | – |
| Base actualisation | – | 14.28 C1+C2+C3+C4 | – |
| Feedstock gross / net / overrides | cumulative factor (prev-cycle snapshot vs this cycle, up to 5 quarters past the base) × volume × base price | −PY price × (Π of four quarters' (1 + index) − 1) × volume | −prev. quarter price × index × volume |
| Conversion / conversion overrides | same, w/o and with overrides | same | same |
| Forex in NMCI | same, from the quarter after the base, minus Embedded | same, minus Embedded | same, minus Embedded |

The index parts come from `engine/index.py`: gross (gross-price movement), net without override, with override, conversion
without / with override, feedstock + conversion forex. Lines on a supplier Price Index get 0 factors (their NMCI is in Others).

**Blueprint findings for the owner** (replicated as written; listed as open issues 8–11):

8. **QOQ Feedstock Override** – `-1 * IF … ELSE P × fs × V − Gross − Net`: the −1 covers the whole IF, so the part equals
   −2 × P × fs × V even with no override, and Others offsets it. In 07.01 the −1 covers only the first term.
   Probably meant: `-1 * P × fs × V − Gross − Net`.
9. **QOQ Net Feedstock** uses the index *with* overrides (07.01 / 07.02 use the one without).
10. **COC conversion factors** are `ROUND(…, 2)` one quarter after the base, which usually rounds a quarterly
    conversion movement to 0 (feedstock factors are not rounded).
11. **CPE Applicability flag** needs CPE ≠ 0 *and* price source = Overrides, so Contract actualisation only appears when
    an override replaced a CPE price; a plain CPE base quarter goes to Baseline / Others.

**Assumptions** (not readable from the blueprint):
- The previous cycle's snapshot of the index parts (05.03 "Feedstock Index w/o Overrides", "Gross Feedstock Index", etc.)
  is taken as that cycle's own 14.18 values (in Anaplan these line items are filled by an action at cycle close).
- "Previous Year Q3" (01.01, entered) defaults to Q3 of the year before the cycle month; it can be set per cycle with a
  `previous_year_q3` column in `cycles.csv`.
- Anaplan ROUND is half-up; numpy rounds half-to-even (affects only exact .005 cases of the 2-decimal rounding).
- YOY Base actualisation multiplies the EUR price by the End-Rate-to-LC ratio, as the blueprint does.

## Not built yet

- Nothing from the impact modules. Reporting modules (07.04–07.07) are covered by the app's own drill-down.
