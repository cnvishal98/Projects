import { CircleCheck, RefreshCw, TriangleAlert, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { CompareModes } from "../components/CompareModes";
import { DrillGrid, GROUPINGS } from "../components/DrillGrid";
import { NmciTable } from "../components/NmciTable";
import { Outlook } from "../components/Outlook";
import { KeyDrawer } from "../components/KeyDrawer";
import { Movers } from "../components/Movers";
import { NmciBreakdown } from "../components/NmciBreakdown";
import { QuarterChart } from "../components/QuarterChart";
import { Button, CardHeader, Chip, Field, MultiSelect, Segmented, Select, cx } from "../components/ui";
import { Waterfall } from "../components/Waterfall";
import { baseLabel, byQuarter, causes, matches, movers, periodOptions, qIndex, spendEffect, sum } from "../lib/aggregate";
import { source } from "../lib/data";
import { DownloadMenu } from "../components/plan-ui";
import { eur, pct } from "../lib/format";
import {
  DIM_LABEL, DRIVERS, METRIC_LABEL, MODE_LABEL, NO_FILTERS,
  type Dim, type Filters, type Line, type Meta, type Metric, type Mode, type SignMode,
} from "../lib/types";

type Report = "bridge" | "compare" | "impact" | "nmci" | "outlook";
const REPORTS: { id: Report; title: string; sub: string }[] = [
  { id: "bridge", title: "Cost bridge", sub: "Base to current: volume, NMCI, FX; biggest movers" },
  { id: "compare", title: "Summary", sub: "Cycle on cycle, year on year and quarter on quarter side by side" },
  { id: "impact", title: "Impact by …", sub: "Category, country, site, supplier, down to the 5 Key" },
  { id: "nmci", title: "NMCI breakdown", sub: "Actualisation, baseline, feedstock, conversion, forex" },
  { id: "outlook", title: "Forecast by quarter", sub: "Spend and price by quarter and year vs a base cycle" },
];

interface UiState {
  mode: Mode; current: string; base: string; period: string; filters: Filters;
  sign: SignMode; focus: Metric; moverDim: Dim | "key"; grouping: string; report: Report;
}
const DEFAULT: UiState = { mode: "coc", current: "", base: "", period: "", filters: NO_FILTERS, sign: "spend", focus: "nmci", moverDim: "material", grouping: GROUPINGS[0].id, report: "bridge" };
const STORE = "mcb-state-v2";
const FILTER_DIMS: Dim[] = ["category", "country", "site", "material", "supplier", "payment_term"];

function load(): UiState {
  try { return { ...DEFAULT, ...JSON.parse(localStorage.getItem(STORE) ?? "{}") }; } catch { return DEFAULT; }
}

export default function BridgePage({ rev = 0 }: { rev?: number }) {
  const [st, setSt] = useState<UiState>(load);
  const set = useCallback((p: Partial<UiState>) => setSt((s) => ({ ...s, ...p })), []);
  const [meta, setMeta] = useState<Meta | null>(null);
  const [lines, setLines] = useState<Line[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [openKey, setOpenKey] = useState<string | null>(null);
  const [causeFilter, setCauseFilter] = useState<string | null>(null);
  const [reloadTick, setReloadTick] = useState(0);

  useEffect(() => { try { localStorage.setItem(STORE, JSON.stringify(st)); } catch { /* private mode */ } }, [st]);

  // meta
  useEffect(() => {
    setError(null);
    source.meta().then(setMeta).catch((e: Error) => setError(e.message));
  }, [reloadTick, rev]);

  // keep selections valid for the loaded dataset
  const cycles = meta?.cycles ?? [];
  const current = cycles.includes(st.current) ? st.current : cycles[cycles.length - 1] ?? "";
  const baseOptions = cycles.slice(0, Math.max(0, cycles.indexOf(current)));
  const base = baseOptions.includes(st.base) ? st.base : baseOptions[baseOptions.length - 1] ?? "";
  const cocUnavailable = st.mode === "coc" && !base;

  // lines
  useEffect(() => {
    if (!meta || !current || cocUnavailable) { setLines(null); return; }
    let live = true;
    setLoading(true); setError(null);
    source.lines(st.mode, current, st.mode === "coc" ? base : null)
      .then((l) => live && setLines(l))
      .catch((e: Error) => live && setError(e.message))
      .finally(() => live && setLoading(false));
    return () => { live = false; };
  }, [meta, st.mode, current, base, cocUnavailable]);

  const periods = useMemo(() => periodOptions(meta?.quarters ?? [], st.mode), [meta, st.mode]);
  const period = useMemo(() => {
    const found = periods.find((p) => p.id === st.period);
    if (found) return found;
    const act = meta?.actualised[current] ?? [];
    const lastAct = act.length ? Math.max(...act.map(qIndex)) : -Infinity;
    const fys = periods.filter((p) => p.kind === "fy");
    return fys.find((p) => p.quarters.every((q) => qIndex(q) > lastAct)) ?? fys[fys.length - 1];
  }, [periods, st.period, meta, current]);
  const selectedQ = useMemo(() => new Set(period?.quarters ?? []), [period]);

  const dimLines = useMemo(() => (lines ?? []).filter((l) => matches(l, st.filters)), [lines, st.filters]);
  const periodLines = useMemo(() => dimLines.filter((l) => selectedQ.has(l.quarter)), [dimLines, selectedQ]);
  const sums = useMemo(() => sum(periodLines), [periodLines]);
  const chartQuarters = useMemo(() => periods.filter((p) => p.kind === "q").map((p) => p.quarters[0]), [periods]);
  const quarterData = useMemo(() => byQuarter(dimLines, chartQuarters), [dimLines, chartQuarters]);
  const moverItems = useMemo(() => movers(periodLines, st.moverDim, st.focus), [periodLines, st.moverDim, st.focus]);
  const issues = useMemo(() => causes(periodLines), [periodLines]);
  const gridLines = useMemo(() => (causeFilter ? periodLines.filter((l) => l.cause === causeFilter) : periodLines), [periodLines, causeFilter]);
  const actualisedQ = useMemo(() => new Set(meta?.actualised[current] ?? []), [meta, current]);
  const sources = useMemo(() => {
    const g = new Map<string, { n: number; spend: number }>();
    for (const l of periodLines) {
      if (l.actualised || !l.price_source || l.cur_spend === 0) continue;
      const x = g.get(l.price_source) ?? { n: 0, spend: 0 };
      x.n += 1; x.spend += l.cur_spend; g.set(l.price_source, x);
    }
    const tot = [...g.values()].reduce((a, x) => a + x.spend, 0) || 1;
    return [...g.entries()].map(([s, x]) => ({ s, ...x, share: x.spend / tot })).sort((a, b) => b.spend - a.spend);
  }, [periodLines]);

  const baseName = baseLabel(st.mode, current, base, period);
  const curName = period ? `${current} · ${period.label.replace(" full year", "")}` : current;
  const change = sums.cur_spend - sums.base_spend;
  const changePct = sums.base_spend ? change / sums.base_spend : 0;
  const ranked = DRIVERS.map((d) => ({ d, v: spendEffect(sums, d) })).sort((a, b) => Math.abs(b.v) - Math.abs(a.v));
  const activeFilters = FILTER_DIMS.flatMap((d) => st.filters[d].map((v) => ({ d, v })));
  const residual = sums.base_spend + DRIVERS.reduce((a, d) => a + spendEffect(sums, d), 0) + spendEffect(sums, "unexplained") - sums.cur_spend;

  const setFilter = (d: Dim, v: string[]) => set({ filters: { ...st.filters, [d]: v } });
  const pickMover = (label: string) => {
    if (st.moverDim === "key") { setOpenKey(label); return; }
    const d = st.moverDim;
    const cur = st.filters[d];
    setFilter(d, cur.includes(label) ? cur.filter((x) => x !== label) : [...cur, label]);
  };

  const ready = !!meta && !!lines && !!period;
  const report: Report = REPORTS.some((r) => r.id === st.report) ? st.report : "bridge";

  // Forecast by quarter always compares two cycles, whatever the comparison picked above
  const [cocLines, setCocLines] = useState<Line[] | null>(null);
  const outlookBase = st.mode === "coc" ? base : (cycles.slice(0, Math.max(0, cycles.indexOf(current))).at(-1) ?? "");
  useEffect(() => {
    if (report !== "outlook" || !current || !outlookBase) { setCocLines(null); return; }
    if (st.mode === "coc" && lines) { setCocLines(lines); return; }
    let live = true;
    source.lines("coc", current, outlookBase).then((l) => live && setCocLines(l)).catch((e: Error) => live && setError(e.message));
    return () => { live = false; };
  }, [report, current, outlookBase, st.mode, lines]);
  const outlookLines = useMemo(() => (cocLines ?? []).filter((l) => matches(l, st.filters)), [cocLines, st.filters]);

  return (
    <div className="min-h-full">

      {/* controls */}
      <div className="sticky top-0 z-30 border-b border-line bg-page">
        <div className="mx-auto flex max-w-[1440px] flex-wrap items-end gap-x-4 gap-y-3 px-4 py-3 sm:px-6">
          <Field label="Comparison">
            <Segmented label="Comparison" value={st.mode} onChange={(mode) => set({ mode })}
              options={(["coc", "yoy", "qoq"] as Mode[]).map((m) => ({ value: m, label: MODE_LABEL[m] }))} />
          </Field>
          <Field label="Current cycle">
            <Select ariaLabel="Current cycle" value={current} onChange={(v) => set({ current: v })} options={cycles.map((c) => ({ value: c, label: c }))} disabled={!cycles.length} />
          </Field>
          {st.mode === "coc" && (
            <Field label="Base cycle">
              <Select ariaLabel="Base cycle" value={base} onChange={(v) => set({ base: v })} options={baseOptions.map((c) => ({ value: c, label: c }))} disabled={!baseOptions.length} />
            </Field>
          )}
          <Field label="Period">
            <Select ariaLabel="Period" value={period?.id ?? ""} onChange={(v) => set({ period: v })} disabled={!periods.length}
              options={periods.map((p) => ({ value: p.id, label: p.kind === "fy" ? p.label : `  ${p.label}`, group: p.id.split("-")[0] }))} />
          </Field>
          <div className="mx-1 hidden h-9 w-px self-end bg-line lg:block" />
          <div className="flex flex-wrap items-end gap-2">
            {FILTER_DIMS.map((d) => (
              <MultiSelect key={d} label={DIM_LABEL[d]} options={meta?.dimensions[d] ?? []} value={st.filters[d]} onChange={(v) => setFilter(d, v)} />
            ))}
            {activeFilters.length > 0 && <Button variant="ghost" onClick={() => set({ filters: NO_FILTERS })}>Clear filters</Button>}
          </div>
          {source.kind === "api" && current && !cocUnavailable && (
            <div className="ml-auto flex flex-wrap items-end gap-2">
              <DownloadMenu label="Bridge" url={`/api/download/bridge?mode=${st.mode}&current=${encodeURIComponent(current)}${st.mode === "coc" ? `&base=${encodeURIComponent(base)}` : ""}${period ? `&quarters=${encodeURIComponent(period.quarters.join(","))}` : ""}${activeFilters.length ? `&filters=${encodeURIComponent(JSON.stringify(st.filters))}` : ""}`} />
              <DownloadMenu label="Forecast" url={`/api/download/results?cycle=${encodeURIComponent(current)}`} />
            </div>
          )}
        </div>
      </div>

      <main className="mx-auto max-w-[1440px] space-y-5 px-4 py-6 sm:px-6">
        <nav aria-label="Reports" className="grid gap-2 sm:grid-cols-3 xl:grid-cols-5">
          {REPORTS.map((r) => (
            <button key={r.id} onClick={() => set({ report: r.id })} aria-current={report === r.id ? "page" : undefined}
              className={cx("rounded-xl border px-3.5 py-2.5 text-left transition-colors", report === r.id ? "border-ink bg-surface shadow-card" : "border-line hover:border-ink/40")}>
              <div className="text-[13.5px] font-semibold">{r.title}</div>
              <div className="text-[12px] leading-snug text-muted">{r.sub}</div>
            </button>
          ))}
        </nav>
        {error && <ErrorPanel message={error} demo={source.kind === "demo"} onRetry={() => setReloadTick((t) => t + 1)} />}
        {cocUnavailable && meta && (
          <div className="card px-6 py-10 text-center text-[14px] text-muted">
            <b className="text-ink">{current}</b> is the earliest cycle loaded, so there's nothing to compare it with. Pick a later current cycle, or switch to year on year.
          </div>
        )}

        {!error && report === "outlook" && (
          outlookBase ? (cocLines ? <Outlook lines={outlookLines} current={current} base={outlookBase} actualised={actualisedQ} /> : <div className="card skeleton h-[500px]" />)
            : <div className="card px-6 py-10 text-center text-[14px] text-muted"><b className="text-ink">{current}</b> is the earliest cycle, so there is no earlier cycle to show it against.</div>
        )}

        {!error && !cocUnavailable && report === "compare" && period && (
          <CompareModes current={current} base={baseOptions.at(-1) ?? null} quarters={period.quarters} filters={st.filters} sign={st.sign} />
        )}

        {!error && !cocUnavailable && report === "nmci" && (
          <>
            <section className="card overflow-hidden">
              <CardHeader title="What drives NMCI" subtitle={ready ? `${baseName} → ${curName} · NMCI split into its causes` : " "} />
              <div className="px-3 pb-5 pt-3 sm:px-5">
                {ready ? <NmciBreakdown lines={periodLines} mode={st.mode} sign={st.sign} baseSpend={sums.base_spend} />
                  : <div className="skeleton h-[300px]" />}
              </div>
            </section>
            {ready && <NmciTable lines={periodLines} mode={st.mode} sign={st.sign} />}
          </>
        )}

        {!error && !cocUnavailable && report === "impact" && (
          ready ? (
            <>
              {causeFilter && (
                <div className="flex items-center justify-between gap-3 rounded-xl bg-warn-soft px-4 py-2.5 text-[13px] text-warn-text">
                  <span>Showing only <b>{causeFilter}</b> lines.</span>
                  <button onClick={() => setCauseFilter(null)} className="inline-flex items-center gap-1 font-medium hover:underline"><X className="size-3.5" />Show all</button>
                </div>
              )}
              <DrillGrid lines={gridLines} grouping={st.grouping} onGrouping={(grouping) => set({ grouping })} sign={st.sign}
                onOpenKey={setOpenKey} subtitle={`${baseName} → ${curName} · ${gridLines.length.toLocaleString()} key-quarters · ${st.sign === "spend" ? "cost increase +, saving −" : "saving +"} · click a key for detail`} />
            </>
          ) : <div className="card skeleton h-[600px]" />
        )}

        {!error && !cocUnavailable && report === "bridge" && (
          <>
            {/* headline */}
            <section className="flex flex-col gap-5 xl:flex-row xl:items-end xl:justify-between">
              <div className="min-w-0 max-w-3xl">
                <p className="text-[12.5px] font-medium text-muted">{MODE_LABEL[st.mode]} · {ready ? `${baseName} → ${curName}` : "Loading…"}</p>
                {ready ? (
                  <h1 className="mt-1.5 text-[26px] font-semibold leading-[1.2] tracking-[-0.02em] text-balance sm:text-[30px]">
                    Material cost {change >= 0 ? "up" : "down"} <span className={change > 0 ? "text-adv-text" : "text-fav-text"}>{eur(Math.abs(change))}</span>{" "}
                    <span className="text-muted">({pct(changePct)})</span>
                  </h1>
                ) : <div className="skeleton mt-2 h-9 w-[28rem] max-w-full" />}
                {ready && <p className="mt-2 text-[15px] leading-relaxed text-ink-2">{driverSentence(ranked, st.sign, -(issues.find((i) => i.cause === "Excluded by price validation")?.amount ?? 0), st.mode)}</p>}
                {activeFilters.length > 0 && (
                  <div className="mt-3 flex flex-wrap items-center gap-1.5">
                    <span className="text-[12px] text-muted">Filtered to</span>
                    {activeFilters.map(({ d, v }) => (
                      <Chip key={d + v} onRemove={() => setFilter(d, st.filters[d].filter((x) => x !== v))}><span className="text-muted">{DIM_LABEL[d]}:</span> {v}</Chip>
                    ))}
                  </div>
                )}
              </div>
              <div className="grid grid-cols-2 gap-3 sm:grid-cols-4 xl:w-[640px] xl:shrink-0">
                <Kpi label="Base spend" value={ready ? eur(sums.base_spend) : null} sub={baseName.split(" · ")[0]} />
                <Kpi label="Current spend" value={ready ? eur(sums.cur_spend) : null} sub={current} />
                <Kpi label="Change" value={ready ? eur(change, true) : null} sub={ready ? pct(changePct) : ""} tone={change > 0.5 ? "adv" : change < -0.5 ? "fav" : undefined} />
                <Kpi label="NMCI" value={ready ? eur(st.sign === "spend" ? spendEffect(sums, "nmci") : sums.nmci, true) : null}
                  sub={ready && sums.base_spend ? `${pct(spendEffect(sums, "nmci") / sums.base_spend)} of base` : ""} tone={spendEffect(sums, "nmci") > 0.5 ? "adv" : spendEffect(sums, "nmci") < -0.5 ? "fav" : undefined} />
              </div>
            </section>

            {/* waterfall + movers */}
            <section className="grid gap-5 lg:grid-cols-[minmax(0,1.8fr)_minmax(320px,1fr)]">
              <div className="card relative flex flex-col overflow-hidden">
                <CardHeader title="Cost bridge" subtitle={ready ? `${baseName} → ${curName}` : " "}
                  right={<>
                    <Legend />
                    <Segmented size="sm" label="Sign convention" value={st.sign} onChange={(sign) => set({ sign })}
                      options={[{ value: "spend", label: "Effect on spend", title: "Cost increase shown as +" }, { value: "anaplan", label: "Saving +", title: "Saving shown as +" }]} />
                  </>} />
                <div className="flex-1 px-3 pb-4 pt-2 sm:px-5">
                  {ready ? <Waterfall sums={sums} baseName={baseName} curName={curName} sign={st.sign} focus={st.focus} onFocus={(focus) => set({ focus })} />
                    : <div className="skeleton h-[340px]" />}
                </div>
                {loading && <Spinner />}
              </div>

              <div className="card flex flex-col overflow-hidden">
                <CardHeader title="Biggest movers" subtitle={`${METRIC_LABEL[st.focus]} · top 8`}
                  right={<Select ariaLabel="Movers by" value={st.moverDim} onChange={(v) => set({ moverDim: v as Dim | "key" })}
                    options={(["material", "category", "country", "site", "supplier", "key"] as const).map((d) => ({ value: d, label: `By ${DIM_LABEL[d].toLowerCase()}` }))} />} />
                <div className="flex-1 px-3 pb-3 pt-3">
                  {ready ? <Movers items={moverItems} sign={st.sign} onPick={pickMover} active={st.moverDim === "key" ? [] : st.filters[st.moverDim as Dim]} />
                    : <div className="space-y-2 px-2">{Array.from({ length: 8 }, (_, i) => <div key={i} className="skeleton h-7" />)}</div>}
                </div>
                <p className="border-t border-line px-5 py-2.5 text-[11.5px] text-muted">{st.moverDim === "key" ? "Click a key to see its detail" : "Click a row to filter the page to it"}</p>
              </div>
            </section>

            {/* quarters + checks */}
            <section className="grid gap-5 lg:grid-cols-[minmax(0,1.8fr)_minmax(320px,1fr)]">
              <div className="card overflow-hidden">
                <CardHeader title="By quarter" subtitle="Selected period highlighted · click a quarter to focus on it"
                  right={<Segmented size="sm" label="Metric" value={st.focus} onChange={(focus) => set({ focus })}
                    options={(["change", ...DRIVERS] as Metric[]).map((m) => ({ value: m, label: m === "change" ? "Total" : METRIC_LABEL[m] }))} />} />
                <div className="px-3 pb-4 pt-3 sm:px-5">
                  {ready ? <QuarterChart data={quarterData} metric={st.focus} sign={st.sign} selected={selectedQ} actualised={actualisedQ}
                    onPick={(q) => set({ period: q })} /> : <div className="skeleton h-[240px]" />}
                </div>
              </div>

              <div className="card flex flex-col overflow-hidden">
                <CardHeader title="Checks" subtitle="Reconciliation and rule effects" />
                <div className="flex-1 space-y-2.5 px-5 pb-5 pt-3">
                  <div className="flex items-start gap-2.5 rounded-xl bg-surface-2 px-3.5 py-3">
                    <CircleCheck className={cx("mt-0.5 size-4 shrink-0", Math.abs(residual) < 1 ? "text-fav-text" : "text-adv-text")} />
                    <div className="text-[13px]">
                      <div className="font-semibold">{Math.abs(residual) < 1 ? "Bridge reconciles" : `Off by ${eur(residual)}`}</div>
                      <div className="text-muted">Base + impacts + unexplained = current, for {sums.lines.toLocaleString()} key-quarters.</div>
                    </div>
                  </div>
                  {issues.length === 0 && ready && <p className="px-1 text-[13px] text-muted">No lines with unallocated change in this selection.</p>}
                  {sources.length > 0 && (
                    <div className="pt-2">
                      <div className="mb-1.5 flex items-baseline justify-between px-1">
                        <span className="text-[12px] font-semibold text-ink-2">Forecast price sources</span>
                        <span className="text-[11.5px] text-muted">share of forecast spend</span>
                      </div>
                      <ul className="space-y-1">
                        {sources.slice(0, 6).map((x) => (
                          <li key={x.s} className="grid grid-cols-[minmax(0,1fr)_5rem_2.8rem] items-center gap-2 px-1 text-[12.5px]" title={`${x.n} key-quarters · ${eur(x.spend)}`}>
                            <span className="truncate text-ink-2">{x.s}</span>
                            <span className="h-1.5 overflow-hidden rounded-full bg-surface-3"><span className="block h-full rounded-full bg-total" style={{ width: `${Math.max(2, x.share * 100)}%` }} /></span>
                            <span className="tnum text-right text-muted">{Math.round(x.share * 100)}%</span>
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}
                  {issues.map((i) => {
                    const on = causeFilter === i.cause;
                    return (
                      <button key={i.cause} onClick={() => { setCauseFilter(on ? null : i.cause); if (!on) set({ report: "impact" }); }}
                        className={cx("flex w-full items-start gap-2.5 rounded-xl border px-3.5 py-3 text-left transition-colors",
                          on ? "border-warn-text/40 bg-warn-soft" : "border-line hover:bg-surface-2")}>
                        <TriangleAlert className="mt-0.5 size-4 shrink-0 text-warn-text" />
                        <div className="min-w-0 flex-1 text-[13px]">
                          <div className="flex items-baseline justify-between gap-3">
                            <span className="font-semibold">{i.cause}</span>
                            <span className="tnum font-semibold">{eur(st.sign === "spend" ? i.amount : -i.amount, true)}</span>
                          </div>
                          <div className="text-muted">{i.cause === "Excluded by price validation" && <>forecast spend left out of current, shown in {st.mode === "qoq" ? "Unexplained" : "Volume"} · </>}{i.count} key-quarter{i.count > 1 ? "s" : ""} · {on ? "shown in Impact by …" : "click to list them"}</div>
                        </div>
                      </button>
                    );
                  })}
                </div>
              </div>
            </section>

            <footer className="flex flex-wrap items-center justify-between gap-3 px-1 pb-6 pt-2 text-[12px] text-muted">
              <span>{meta?.model_run ? "Forecast, price validation and impacts are calculated in this app" : "Impacts follow the COC / YOY / QOQ rules"} · all values in EUR</span>
              <span>{meta ? `${meta.source} · ${meta.key_count} keys · ${meta.row_count.toLocaleString()} rows` : ""}</span>
            </footer>
          </>
        )}
      </main>

      {openKey && lines && (
        <KeyDrawer keyId={openKey} lines={lines} selected={selectedQ} mode={st.mode} sign={st.sign} onClose={() => setOpenKey(null)} />
      )}
    </div>
  );
}

function driverSentence(ranked: { d: string; v: number }[], sign: SignMode, excluded = 0, mode: Mode = "coc"): string {
  const big = ranked.filter((r) => Math.abs(r.v) >= 0.5);
  if (!big.length) return "No driver moved in this selection.";
  const word = (v: number) => (v > 0 ? "adds" : "saves");
  const name = (d: string) => ({ volume: "volume", nmci: "NMCI", direct_fx: "direct FX", embedded_fx: "embedded FX" } as Record<string, string>)[d] ?? METRIC_LABEL[d as Metric];
  const parts = big.map((r) => `${name(r.d)} ${word(r.v)} ${eur(Math.abs(r.v))}`);
  let out = parts.length > 1 ? `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}` : parts[0];
  out = out.replace(/^./, (c) => c.toUpperCase()) + ".";
  if (excluded >= 0.5) out += ` ${eur(excluded)} of forecast spend is left out by price validation (${mode === "qoq" ? "it shows as Unexplained" : "part of the volume figure"}).`;
  return out + (sign === "anaplan" ? " (savings shown as positive.)" : "");
}




function Kpi({ label, value, sub, tone }: { label: string; value: string | null; sub?: string; tone?: "adv" | "fav" }) {
  return (
    <div className="card px-4 py-3">
      <div className="text-[12px] font-medium text-muted">{label}</div>
      {value === null ? <div className="skeleton mt-1.5 h-6 w-20" /> : <div className="mt-0.5 text-[21px] font-semibold tracking-[-0.02em]">{value}</div>}
      <div className={cx("tnum mt-0.5 truncate text-[12px]", tone === "adv" ? "font-medium text-adv-text" : tone === "fav" ? "font-medium text-fav-text" : "text-muted")}>{sub || " "}</div>
    </div>
  );
}

function Legend() {
  return (
    <div className="hidden items-center gap-3 text-[12px] text-muted md:flex">
      <span className="flex items-center gap-1.5"><span className="size-2.5 rounded-[3px] bg-adv" />Cost increase</span>
      <span className="flex items-center gap-1.5"><span className="size-2.5 rounded-[3px] bg-fav" />Saving</span>
    </div>
  );
}

function Spinner() {
  return <div className="absolute right-4 top-4"><RefreshCw className="size-4 animate-spin text-muted" /></div>;
}

function ErrorPanel({ message, demo, onRetry }: { message: string; demo: boolean; onRetry: () => void }) {
  return (
    <div className="card flex flex-col items-center gap-3 px-6 py-12 text-center">
      <TriangleAlert className="size-7 text-adv-text" />
      <div className="text-[15px] font-semibold">Couldn't load the bridge</div>
      <p className="max-w-lg text-[13px] text-muted">{message}</p>
      {!demo && <p className="max-w-lg text-[12.5px] text-muted">Is the API running? From <code className="rounded bg-surface-2 px-1">backend/</code> run <code className="rounded bg-surface-2 px-1">uvicorn app.main:app --reload</code></p>}
      <Button onClick={onRetry} icon={<RefreshCw className="size-4" />}>Try again</Button>
    </div>
  );
}
