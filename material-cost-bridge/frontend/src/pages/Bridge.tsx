import { RefreshCw, TriangleAlert } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { DrillGrid, GROUPINGS } from "../components/DrillGrid";
import { KeyDrawer } from "../components/KeyDrawer";
import { Movers } from "../components/Movers";
import { NmciBreakdown } from "../components/NmciBreakdown";
import { Outlook } from "../components/Outlook";
import { DownloadMenu } from "../components/plan-ui";
import { Button, CardHeader, Field, MultiSelect, Segmented, Select, cx } from "../components/ui";
import { Waterfall } from "../components/Waterfall";
import type { AggReq, AggResult } from "../lib/agg";
import { baseLabel, movers, periodOptions, sum } from "../lib/aggregate";
import { setChatView } from "../lib/chatContext";
import { source } from "../lib/data";
import { DIM_LABEL, METRIC_LABEL, MODE_LABEL, NO_FILTERS, type Dim, type Filters, type Meta, type Metric, type Mode } from "../lib/types";

/** Step 3: the reports. Kept simple on purpose: one view at a time, a few filters, cost increase shown as +. */
type Report = "bridge" | "impact" | "nmci" | "outlook";
const REPORTS: { id: Report; title: string }[] = [
  { id: "bridge", title: "Cost bridge" },
  { id: "impact", title: "By category, country, supplier" },
  { id: "nmci", title: "NMCI breakdown" },
  { id: "outlook", title: "Forecast by quarter" },
];
const SIGN = "spend" as const;
const FILTER_DIMS: Dim[] = ["category", "country", "supplier"];

interface UiState { mode: Mode; current: string; period: string; filters: Filters; focus: Metric; moverDim: Dim | "key"; grouping: string; report: Report }
const DEFAULT: UiState = { mode: "coc", current: "", period: "", filters: NO_FILTERS, focus: "change", moverDim: "material", grouping: GROUPINGS[0].id, report: "bridge" };
const STORE = "mcb-reports-v3";
const KEY_CAP = 5000;   // the 5 Keys are listed in "By category, country, supplier" up to this many

/** Totals from the server for one request; null while loading or when there is nothing to ask. */
function useAgg(req: (AggReq & { rev?: number }) | null, onError: (m: string) => void): AggResult | null {
  const [res, setRes] = useState<{ k: string; r: AggResult } | null>(null);
  const k = req ? JSON.stringify(req) : "";
  useEffect(() => {
    if (!req) return;
    let live = true;
    const { rev: _rev, ...body } = req;   // rev only asks again after a change
    void _rev;
    source.agg(body).then((r) => live && setRes({ k, r })).catch((e: Error) => live && onError(e.message));
    return () => { live = false; };
  }, [k]);  // eslint-disable-line react-hooks/exhaustive-deps
  return res && res.k === k ? res.r : null;
}

function load(): UiState {
  try { return { ...DEFAULT, ...JSON.parse(localStorage.getItem(STORE) ?? "{}") }; } catch { return DEFAULT; }
}

/** buyer: working as one buyer, every figure is limited to their keys; a super user (no buyer) gets a buyer filter. */
export default function BridgePage({ rev = 0, buyer = "" }: { rev?: number; buyer?: string }) {
  const [st, setSt] = useState<UiState>(load);
  const set = useCallback((p: Partial<UiState>) => setSt((s) => ({ ...s, ...p })), []);
  const [meta, setMeta] = useState<Meta | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [openKey, setOpenKey] = useState<string | null>(null);
  const [reloadTick, setReloadTick] = useState(0);

  useEffect(() => { try { localStorage.setItem(STORE, JSON.stringify(st)); } catch { /* private mode */ } }, [st]);
  useEffect(() => { setError(null); source.meta().then(setMeta).catch((e: Error) => setError(e.message)); }, [reloadTick, rev]);

  // keep selections valid for the loaded dataset
  const cycles = meta?.cycles ?? [];
  const snaps = meta?.snapshot_cycles ?? [];
  const pickable = cycles.filter((c) => !snaps.includes(c));   // a snapshot is only ever the base
  const current = pickable.includes(st.current) ? st.current : pickable.at(-1) ?? "";
  // cycle on cycle is always against the previous cycle (owner): no choice of base
  const base = cycles.slice(0, Math.max(0, cycles.indexOf(current))).at(-1) ?? "";
  const cocUnavailable = st.mode === "coc" && !base;
  const report: Report = REPORTS.some((r) => r.id === st.report) ? st.report : "bridge";

  const periods = useMemo(() => periodOptions(meta?.quarters ?? [], st.mode), [meta, st.mode]);
  const period = useMemo(() => {
    const found = periods.find((p) => p.id === st.period);
    if (found) return found;
    // default: the year the cycle is forecasting (the first year not fully actualised)
    const act = new Set(meta?.actualised[current] ?? []);
    const fys = periods.filter((p) => p.kind === "fy");
    return fys.find((p) => p.quarters.some((q) => !act.has(q))) ?? fys.at(-1);
  }, [periods, st.period, meta, current]);
  const selectedQ = useMemo(() => new Set(period?.quarters ?? []), [period]);
  const actualisedQ = useMemo(() => new Set(meta?.actualised[current] ?? []), [meta, current]);

  // everything is added up on the server: only the totals each view shows come to the browser
  const ok = !!meta && !!current && !cocUnavailable && !!period;
  const filters = useMemo<Filters>(() => ({ ...NO_FILTERS, ...st.filters, ...(buyer ? { buyer: [buyer] } : {}) }), [st.filters, buyer]);
  const filterDims: Dim[] = buyer || !(meta?.dimensions.buyer ?? []).some((b) => b !== "Unassigned") ? FILTER_DIMS : [...FILTER_DIMS, "buyer"];
  const cmp = { mode: st.mode, current, base: st.mode === "coc" ? base : null, filters, rev };
  const dims = GROUPINGS.find((g) => g.id === st.grouping)?.dims ?? [];
  const onErr = setError;
  const total = useAgg(ok && report !== "outlook" ? { ...cmp, quarters: period!.quarters } : null, onErr);
  const moversRes = useAgg(ok && report === "bridge" ? { ...cmp, quarters: period!.quarters, by: [st.moverDim], metric: st.focus, top: 8 } : null, onErr);
  const impact = useAgg(ok && report === "impact" ? { ...cmp, quarters: period!.quarters, by: [...dims, "key"], cap: KEY_CAP } : null, onErr);
  const keyRows = useAgg(ok && openKey ? { ...cmp, by: ["key", "quarter"], filters: { key: [openKey] } } : null, onErr);
  // Forecast by quarter always compares two cycles
  const outlookBase = st.mode === "coc" ? base : (cycles.slice(0, Math.max(0, cycles.indexOf(current))).at(-1) ?? "");
  const outlook = useAgg(meta && current && outlookBase && report === "outlook"
    ? { mode: "coc", current, base: outlookBase, filters, by: ["quarter"], rev } : null, onErr);

  // the assistant answers about this view (the comparison, period and filters on screen)
  useEffect(() => {
    if (!current || !period) return setChatView(null);
    const f = Object.fromEntries(Object.entries(filters).filter(([, v]) => v.length));
    setChatView({ mode: st.mode, current, base: st.mode === "coc" ? base || null : null, period: period.label, quarters: period.quarters, filters: f });
  }, [st.mode, current, base, period, filters]);
  useEffect(() => () => setChatView(null), []);

  const sums = useMemo(() => sum(total?.rows ?? []), [total]);
  const moverItems = useMemo(() => (moversRes ? movers(moversRes.rows, st.moverDim, st.focus).slice(0, 8) : []), [moversRes, st.moverDim, st.focus]);
  const loading = ok && !total && report !== "outlook";

  const baseName = baseLabel(st.mode, current, base, period);
  const curName = period ? `${current} · ${period.label.replace(" full year", "")}` : current;
  const ready = ok && !!total;
  const setFilter = (d: Dim, v: string[]) => set({ filters: { ...NO_FILTERS, ...st.filters, [d]: v } });
  const anyFilter = filterDims.some((d) => filters[d].length);

  return (
    <div className="min-h-full">
      {/* what to show */}
      <div className="sticky top-0 z-30 border-b border-line bg-page">
        <div className="mx-auto flex max-w-[1440px] flex-wrap items-end gap-x-4 gap-y-3 px-4 py-3 sm:px-6">
          <Field label="Compare">
            <Segmented label="Comparison" value={st.mode} onChange={(mode) => set({ mode })}
              options={(["coc", "yoy", "qoq"] as Mode[]).map((m) => ({ value: m, label: MODE_LABEL[m] }))} />
          </Field>
          <Field label="Cycle">
            <Select ariaLabel="Cycle" value={current} onChange={(v) => set({ current: v })} options={pickable.map((c) => ({ value: c, label: c }))} disabled={!pickable.length} />
          </Field>
          {st.mode === "coc" && (
            <Field label="Against">
              <span className="flex h-9 items-center text-[13px] text-ink-2">{base ? <>Previous cycle, <b className="ml-1 font-medium text-ink">{base}</b>{snaps.includes(base) && <span className="ml-1 text-muted">(loaded snapshot)</span>}</> : "No previous cycle"}</span>
            </Field>
          )}
          {report !== "outlook" && (
            <Field label="Period">
              <Select ariaLabel="Period" value={period?.id ?? ""} onChange={(v) => set({ period: v })} disabled={!periods.length}
                options={periods.map((p) => ({ value: p.id, label: p.kind === "fy" ? p.label : `  ${p.label}`, group: p.id.split("-")[0] }))} />
            </Field>
          )}
          <div className="flex flex-wrap items-end gap-2">
            {buyer && (
              <Field label="Buyer">
                <span className="flex h-9 items-center rounded-[9px] bg-fav-soft px-3 text-[13px] font-semibold text-fav-text ring-1 ring-inset ring-fav/25"
                  title="Chosen under 'Working as' at the top right. Pick 'Super user' there for the full report.">{buyer} · your keys only</span>
              </Field>
            )}
            {filterDims.map((d) => (
              <MultiSelect key={d} label={DIM_LABEL[d]} options={meta?.dimensions[d] ?? []} value={filters[d]} onChange={(v) => setFilter(d, v)} />
            ))}
            {anyFilter && <Button variant="ghost" onClick={() => set({ filters: NO_FILTERS })}>Clear</Button>}
          </div>
          {source.kind === "api" && current && !cocUnavailable && (
            <div className="ml-auto">
              <DownloadMenu label="Download" url={`/api/download/bridge?mode=${st.mode}&current=${encodeURIComponent(current)}${st.mode === "coc" ? `&base=${encodeURIComponent(base)}` : ""}${period ? `&quarters=${encodeURIComponent(period.quarters.join(","))}` : ""}${anyFilter || buyer ? `&filters=${encodeURIComponent(JSON.stringify(filters))}` : ""}`} />
            </div>
          )}
        </div>
      </div>

      <main className="mx-auto max-w-[1440px] space-y-5 px-4 py-6 sm:px-6">
        <nav aria-label="Reports" className="flex flex-wrap gap-1 border-b border-line">
          {REPORTS.map((r) => (
            <button key={r.id} onClick={() => set({ report: r.id })} aria-current={report === r.id ? "page" : undefined}
              className={cx("-mb-px border-b-2 px-3 py-2 text-[14px] font-medium transition-colors",
                report === r.id ? "border-ink text-ink" : "border-transparent text-muted hover:text-ink")}>
              {r.title}
            </button>
          ))}
        </nav>

        {error && <ErrorPanel message={error} demo={source.kind === "demo"} onRetry={() => setReloadTick((t) => t + 1)} />}
        {cocUnavailable && meta && (
          <div className="card px-6 py-10 text-center text-[14px] text-muted">
            <b className="text-ink">{current}</b> is the first cycle, so there is nothing to compare it with. Pick a later cycle, or compare year on year.
          </div>
        )}

        {!error && !cocUnavailable && report === "bridge" && (
          <section className="grid gap-5 lg:grid-cols-[minmax(0,1.8fr)_minmax(320px,1fr)]">
            <div className="card relative flex flex-col overflow-hidden">
              <CardHeader title="Cost bridge" subtitle={ready ? `${baseName} → ${curName}` : " "} right={<Legend />} />
              <div className="flex-1 px-3 pb-4 pt-2 sm:px-5">
                {ready ? <Waterfall sums={sums} baseName={baseName} curName={curName} sign={SIGN} focus={st.focus} onFocus={(focus) => set({ focus })} />
                  : <div className="skeleton h-[340px]" />}
              </div>
              {loading && <div className="absolute right-4 top-4"><RefreshCw className="size-4 animate-spin text-muted" /></div>}
            </div>
            <div className="card flex flex-col overflow-hidden">
              <CardHeader title="Biggest movers" subtitle={st.focus === "change" ? "Total change · click a bar in the bridge to see one driver" : METRIC_LABEL[st.focus]}
                right={<Select ariaLabel="Movers by" value={st.moverDim} onChange={(v) => set({ moverDim: v as Dim | "key" })}
                  options={(["material", "category", "country", "supplier", "key"] as const).map((d) => ({ value: d, label: `By ${DIM_LABEL[d].toLowerCase()}` }))} />} />
              <div className="flex-1 px-3 pb-3 pt-3">
                {ready && moversRes ? <Movers items={moverItems} sign={SIGN} active={[]}
                  onPick={(label) => (st.moverDim === "key" ? setOpenKey(label) : set({ report: "impact" }))} />
                  : <div className="space-y-2 px-2">{Array.from({ length: 8 }, (_, i) => <div key={i} className="skeleton h-7" />)}</div>}
              </div>
            </div>
          </section>
        )}

        {!error && !cocUnavailable && report === "impact" && (
          ready && impact ? <DrillGrid lines={impact.rows} grouping={st.grouping} onGrouping={(grouping) => set({ grouping })} sign={SIGN}
            onOpenKey={setOpenKey} keyLevel={!impact.keys_omitted}
            subtitle={`${baseName} → ${curName} · ${impact.keys_omitted ? "too many 5 Keys to list: filter by category, country or supplier to see them" : "click a key to open it"}`} />
            : <div className="card skeleton h-[600px]" />
        )}

        {!error && !cocUnavailable && report === "nmci" && (
          <section className="card overflow-hidden">
            <CardHeader title="What drives NMCI" subtitle={ready ? `${baseName} → ${curName}` : " "} />
            <div className="px-3 pb-5 pt-3 sm:px-5">
              {ready ? <NmciBreakdown lines={total!.rows} mode={st.mode} sign={SIGN} baseSpend={sums.base_spend} /> : <div className="skeleton h-[300px]" />}
            </div>
          </section>
        )}

        {!error && report === "outlook" && (
          outlookBase ? (outlook ? <Outlook lines={outlook.rows} current={current} base={outlookBase} actualised={actualisedQ} /> : <div className="card skeleton h-[500px]" />)
            : <div className="card px-6 py-10 text-center text-[14px] text-muted"><b className="text-ink">{current}</b> is the first cycle, so there is no earlier cycle to show it against.</div>
        )}
      </main>

      {openKey && keyRows && <KeyDrawer keyId={openKey} lines={keyRows.rows} selected={selectedQ} mode={st.mode} sign={SIGN} onClose={() => setOpenKey(null)} />}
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

function ErrorPanel({ message, demo, onRetry }: { message: string; demo: boolean; onRetry: () => void }) {
  return (
    <div className="card flex flex-col items-center gap-3 px-6 py-12 text-center">
      <TriangleAlert className="size-7 text-adv-text" />
      <div className="text-[15px] font-semibold">Couldn't load the reports</div>
      <p className="max-w-lg text-[13px] text-muted">{message}</p>
      {!demo && <p className="max-w-lg text-[12.5px] text-muted">Close the app window and start it again.</p>}
      <Button onClick={onRetry} icon={<RefreshCw className="size-4" />}>Try again</Button>
    </div>
  );
}
