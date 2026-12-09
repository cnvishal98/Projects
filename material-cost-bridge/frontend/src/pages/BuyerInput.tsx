import { ArrowDown, ArrowRight, ArrowUp, ArrowUpDown, Check, Filter, ChevronDown, FileSpreadsheet, ChevronLeft, ChevronRight, CornerDownRight, Download, Eye, FileUp, Layers, Redo2, RotateCcw, Route, Save, Search, Undo2, X } from "lucide-react";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { fmtTime, inputCls, Modal, PageTitle } from "../components/plan-ui";
import { Button, cx } from "../components/ui";
import { plan } from "../lib/data";
import { takeInputFocus } from "../lib/intent";
import { usePlan } from "../lib/planCtx";

/** Buyer input at 5 Key level (the Buyer's Cockpit): every key of the loaded 5 Key master, its price per quarter and
 *  where that price comes from, exceptions to look at, and override prices typed in the grid or loaded from a file.
 *  Calculated in the backend (app/cockpit.py) and read a page at a time. */

interface Kpi { name: string; lines: number; spend_4q: number; fc_spend: number }
interface Summary {
  forecast_spend: number; lines_with_demand: number; spend_4q: number;
  coverage: { priced: number; with_demand: number; pct: number | null };
  impact: number; impact_up: number; impact_down: number; override_impact: number; overridden: number;
  reviewed: number; pending: number; missing_nodemand: number; unvalued: number;
  missing_demand: { lines: number; exposure: number; not_valued: number; valued_same_gli: number; top: { key: string; description: string; exposure: number; valued: boolean; basis: string; missing_volume: number; uom: string }[] };
}
interface Row {
  key: string; gli_code: string; description: string; site_code: string; site: string; country: string; supplier: string; buyer: string;
  network: string; pt: string; pc: string; uom: string; incoterm_code: string; oc: string; gli_classification: string;
  tier: string; status: string; spend_4q: number; volume_4q: number; latest_actual: number; latest_q: string | null;
  origin: ([string, string | null, string] | null)[];
  price: (number | null)[]; src: string[]; cpe: (number | null)[]; prev: (number | null)[]; override: (number | null)[]; flags: string[];
  calc: number[]; vol: (number | null)[]; rate: number[]; fc_volume: number | null; qoq_max: number | null; coc_pct: number | null; fc_spend: number; impact: number; ovr_impact: number; exposure: number; exposure_valued: boolean;
  missing_volume: number; exposure_basis: string; reviewed_by: [string, string] | null;
}
interface View {
  cycle: string; previous_cycle: string | null; previous_used: boolean; quarters: string[]; actualised: string[]; forecast: string[];
  kpis: Kpi[]; summary: Summary; has_volume: boolean; source_mix: Record<string, number>; total: number; offset: number; rows: Row[]; options: Record<string, string[]>;
  precedence: { source: string; rule: string }[]; limits: { qoq: number; coc: number }; editable: boolean; why: string;
}
interface Detail extends Row { quarters: string[]; actualised: string[]; forecast: string[]; actuals_all: Record<string, number>; overrides: { quarter: string; price_oc: number; reason: string; by: string; at: string }[];
  history: { quarter: string; old: number | null; new: number | null; reason: string; by: string; at: string }[] }

const PAGE = 100;
export const SOURCE_COLOR: Record<string, string> = {
  Actual: "#8a8f98", Override: "#d08a00", CPE: "#257de0", "Previous cycle": "#159a8c", "Last actual": "#8b5cf6",
  "Previous quarter": "#64748b", Missing: "#ec4647",
};
const FILTERS: { id: string; label: string }[] = [
  { id: "buyer", label: "Buyer" }, { id: "network", label: "Network" }, { id: "pt", label: "PT" }, { id: "pc", label: "PC" },
  { id: "site", label: "Site" }, { id: "supplier", label: "Supplier" }, { id: "gli_classification", label: "GLI classification" },
];
const FLAG: Record<string, { label: string; cls: string }> = {
  missing: { label: "Missing price", cls: "bg-adv-soft text-adv-text" },
  missing_demand: { label: "Missing price · demand", cls: "bg-adv-soft text-adv-text" },
  missing_nodemand: { label: "Missing · no demand", cls: "bg-surface-3 text-ink-2" },
  pending: { label: "Pending review", cls: "bg-warn-soft text-warn-text" },
  reviewed: { label: "Reviewed", cls: "bg-fav-soft text-fav-text" },
  unvalued: { label: "No FX rate", cls: "bg-surface-3 text-ink-2" },
  qoq: { label: "QoQ", cls: "bg-warn-soft text-warn-text" },
  coc: { label: "CoC", cls: "bg-warn-soft text-warn-text" },
  override: { label: "Override", cls: "bg-surface-3 text-ink-2" },
};
interface Filt { q: string; exception: string; source: string; tier: string; status: string; sort: string; qoq: string; coc: string; [k: string]: string }
const EMPTY: Filt = { q: "", exception: "", source: "", tier: "", status: "", sort: "spend", qoq: "10", coc: "10" };

/** A price: "–" when there is no data, 0 when it is a real zero. */
const fp = (v: number | null | undefined) => {
  if (v == null) return "–";
  const d = v !== 0 && Math.abs(v) < 1 ? 4 : 2;
  return v.toLocaleString("en-GB", { minimumFractionDigits: d, maximumFractionDigits: d });
};
const eurS = (v: number) => `${v > 0 ? "+" : v < 0 ? "−" : ""}${eur(Math.abs(v))}`;
const eur = (v: number) => (Math.abs(v) >= 1e6 ? `€${(v / 1e6).toLocaleString("en-GB", { maximumFractionDigits: 1 })}m` : Math.abs(v) >= 1e3 ? `€${(v / 1e3).toLocaleString("en-GB", { maximumFractionDigits: 0 })}k` : `€${v.toFixed(0)}`);
const n0 = (v: number) => v.toLocaleString("en-GB");

async function getJson<T>(url: string, init?: RequestInit): Promise<T> {
  const r = await fetch(url, init);
  if (!r.ok) throw new Error((await r.json().catch(() => ({}))).detail ?? `${r.status} ${r.statusText}`);
  return r.json();
}

function query(f: Filt) {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(f)) if (v && !["qoq", "coc"].includes(k)) p.set(k, v);
  p.set("qoq_limit", String((Number(f.qoq) || 10) / 100));
  p.set("coc_limit", String((Number(f.coc) || 10) / 100));
  return p.toString();
}

export default function BuyerInputPage() {
  const { actor, toast } = usePlan();
  const [cycles, setCycles] = useState<{ cycle: string; editable: boolean; why: string }[] | null>(null);
  const [cycle, setCycle] = useState("");
  const [focus] = useState(takeInputFocus);  // handed over from Home
  const [fState, setF] = useState<Filt>(() => ({ ...EMPTY, exception: focus?.exception ?? "", q: focus?.q ?? "" }));
  const [hosted, setHosted] = useState(false);  // on a server: Edit in Excel needs the app on this computer
  useEffect(() => { fetch("/api/version").then((r) => r.ok ? r.json() : null).then((v) => setHosted(!!v?.hosted)).catch(() => {}); }, []);
  const buyer = actor.buyer ?? "";              // working as one buyer: only their keys, everywhere on this screen
  const f = useMemo<Filt>(() => (buyer ? { ...fState, buyer } : fState), [fState, buyer]);
  const [qText, setQText] = useState(focus?.q ?? "");
  const [offset, setOffset] = useState(0);
  const [v, setV] = useState<View | null>(null);
  const [loading, setLoading] = useState(false);
  const dr = useDraft(cycle && (buyer ? `${cycle}|${buyer}` : cycle), toast);   // each buyer has their own draft
  const [pv, setPv] = useState<Preview | null>(null);
  const [busy, setBusy] = useState(false);
  const [detail, setDetail] = useState<string | null>(null);
  const [upload, setUpload] = useState<false | "file" | "excel">(false);
  const [xlOut, setXlOut] = useState(false);   // hosted: the Edit in Excel workbook was downloaded in this visit
  const [bulk, setBulk] = useState(false);
  const [sel, setSel] = useState<Sel | null>(null);
  const [trace, setTrace] = useState(false);
  const [reviewOpen, setReviewOpen] = useState(false);
  const [lastSave, setLastSave] = useState<{ changes: Change[]; reason: string } | null>(null);
  const [tick, setTick] = useState(0);
  const xl = useExcelLink(cycle, f, dr, toast);
  const [mode, setMode] = useState<CellMode>(() => { try { return (localStorage.getItem("mcb-bi-cell") as CellMode) || "qoq"; } catch { return "qoq"; } });
  const pickMode = (m: CellMode) => { setMode(m); try { localStorage.setItem("mcb-bi-cell", m); } catch { /* ignore */ } };

  useEffect(() => {
    if (plan.kind !== "api") return;
    getJson<{ cycles: { cycle: string; editable: boolean; why: string }[] }>("/api/cockpit").then((r) => {
      setCycles(r.cycles);
      setCycle((c) => c || (r.cycles.filter((x) => x.editable).at(-1) ?? r.cycles.at(-1))?.cycle || "");
    }).catch((e: Error) => toast("error", e.message));
  }, [toast]);

  useEffect(() => { const t = setTimeout(() => { setF((s) => ({ ...s, q: qText })); setOffset(0); }, 300); return () => clearTimeout(t); }, [qText]);

  useEffect(() => {
    if (!cycle) return;
    setLoading(true);
    const ac = new AbortController();         // a newer request replaces one still on its way
    getJson<View>(`/api/cockpit/${encodeURIComponent(cycle)}?${query(f)}&offset=${offset}&limit=${PAGE}`, { signal: ac.signal })
      .then(setV).catch((e: Error) => { if (e.name !== "AbortError") toast("error", e.message); })
      .finally(() => { if (!ac.signal.aborted) setLoading(false); });
    return () => ac.abort();
  }, [cycle, f, offset, tick, toast]);

  // what the unsaved changes would do: asked again shortly after each change
  const rows = useMemo(() => draftRows(dr.draft), [dr.draft]);
  useEffect(() => {
    if (!cycle || !rows.length) { setPv(null); return; }
    let live = true;
    const t = setTimeout(() => {
      getJson<Preview>(`/api/cockpit/${encodeURIComponent(cycle)}/preview`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ rows }) })
        .then((p) => live && setPv(p)).catch(() => { /* shown when saving */ });
    }, 400);
    return () => { live = false; clearTimeout(t); };
  }, [cycle, rows, tick]);

  const pick = (patch: Partial<Filt>) => { setF((s) => ({ ...s, ...patch }) as Filt); setOffset(0); };
  const review = async (keys: string[], reviewed: boolean) => {
    try {
      await getJson(`/api/cockpit/${encodeURIComponent(cycle)}/review`, {
        method: "POST", headers: { "Content-Type": "application/json", "X-User": actor.user, "X-Buyer": actor.buyer ?? "" }, body: JSON.stringify({ keys, reviewed }),
      });
      setTick((t) => t + 1);
    } catch (e) { toast("error", (e as Error).message); }
  };

  const post = async (body: { rows: { key: string; quarter: string; price: string }[]; reason: string }) =>
    getJson<{ changed: number; changes: Change[] }>(`/api/cockpit/${encodeURIComponent(cycle)}/overrides`, {
      method: "POST", headers: { "Content-Type": "application/json", "X-User": actor.user, "X-Buyer": actor.buyer ?? "" }, body: JSON.stringify(body),
    });
  const save = async (reason: string) => {
    setBusy(true);
    try {
      const r = await post({ rows, reason });
      toast("ok", `${r.changed} override price${r.changed === 1 ? "" : "s"} saved with your reason. They are in the audit log and the key's history.`);
      setLastSave(r.changed ? { changes: r.changes, reason } : null);
      dr.reset(); setReviewOpen(false); setTick((t) => t + 1);
    } catch (e) { toast("error", (e as Error).message); } finally { setBusy(false); }
  };
  const undoSave = async () => {
    if (!lastSave) return;
    setBusy(true);
    try {
      const r = await post({ rows: lastSave.changes.map((c) => ({ key: c.key, quarter: c.quarter, price: c.old == null ? "" : String(c.old) })), reason: `Undo of: ${lastSave.reason}` });
      toast("ok", `Last save undone: ${r.changed} price${r.changed === 1 ? "" : "s"} back as they were (logged as an undo).`);
      setLastSave(null); setTick((t) => t + 1);
    } catch (e) { toast("error", (e as Error).message); } finally { setBusy(false); }
  };

  if (plan.kind !== "api") {
    return <><PageTitle title="Buyer input" /><p className="card p-6 text-[14px] text-ink-2">Buyer input works on the 5 Keys loaded on the Data screen, which live in the database: use the app on your computer, not the online preview.</p></>;
  }
  if (cycles && cycles.length === 0) {
    return (
      <>
        <PageTitle title="Buyer input" />
        <div className="card p-6 text-[14px] text-ink-2">
          <p>No transaction data is loaded yet. Load the 5 Key master and a cycle's actuals and CPE on the Data screen; then every 5 Key shows up here with its forecast price.</p>
          <a href="#master" className="mt-3 inline-flex items-center gap-1 font-medium text-ink underline">Go to Data <ArrowRight className="size-4" /></a>
        </div>
      </>
    );
  }
  const cyc = cycles?.find((c) => c.cycle === cycle);
  const editable = !!v?.editable;
  const dirty = rows.length;
  const dSpend = pv ? pv.totals.spend_after - pv.totals.spend_before : 0;

  return (
    <div className={cx("transition-[padding]", trace && "md:pr-[408px]")}>
      <div className="mb-5 flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <h1 className="text-[20px] font-semibold leading-tight tracking-[-0.02em]">Buyer input</h1>
          <p className="text-[13px] text-ink-2">Check each 5 Key's forecast price and correct it with an override. You see the effect before you save; every change needs a reason and goes to the audit log.</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <label className="flex items-center gap-2 text-[13px]"><span className="text-muted">Cycle</span>
            <select value={cycle} onChange={(e) => { xl.stop(); setCycle(e.target.value); setOffset(0); setLastSave(null); }} aria-label="Cycle"
              className="h-9 cursor-pointer rounded-[9px] border border-line-strong bg-surface px-2.5 text-[13px] font-medium shadow-card">
              {(cycles ?? []).map((c) => <option key={c.cycle} value={c.cycle}>{c.cycle}{c.editable ? "" : " · locked"}</option>)}
            </select></label>
        </div>
      </div>

      {xl.link && (
        <div className="mb-3 flex flex-wrap items-center gap-x-3 gap-y-1 rounded-xl bg-fav-soft px-4 py-2.5 text-[13px] text-fav-text ring-1 ring-inset ring-fav/25">
          <FileSpreadsheet className="size-4 shrink-0" />
          <span className="min-w-0 flex-1">
            <b className="font-semibold">Linked to Excel: {xl.link.file}</b> ({n0(xl.link.keys)} key{xl.link.keys === 1 ? "" : "s"}).
            {" "}Type prices in the <i>Override price</i> columns and save in Excel (Ctrl+S): they come into your draft here within a few seconds. Then Review &amp; save as usual.
            {!xl.link.opened && <span className="block text-[12px]">Open it yourself in Excel: <span className="font-mono">{xl.link.path}</span></span>}
          </span>
          <Button onClick={xl.stop}>Stop</Button>
        </div>
      )}

      {cyc && !cyc.editable && <div className="mb-3 rounded-xl bg-surface-2 px-4 py-2 text-[13px] text-ink-2 ring-1 ring-inset ring-line">{cyc.why}</div>}

      {!v ? <div className="skeleton h-96" /> : (
        <>
          <Kpis v={v} f={f} pick={pick} />
          <MissingPanel v={v} f={f} pick={pick} />
          <FocusChips v={v} f={f} pick={pick} />
          <Methodology v={v} f={f} pick={pick} />
          <div className="mb-2 flex flex-wrap items-center justify-end gap-2">
            <span className="mr-1 text-[12.5px] text-muted">Excel · Download and Edit in Excel take the {n0(v.total)} key{v.total === 1 ? "" : "s"} in the filters below</span>
            <CockpitDownload cycle={cycle} f={f} shown={v.total} />
            {plan.kind === "api" && hosted && <>
              <a href={`/api/download/cockpit/${encodeURIComponent(cycle)}?${query(f)}&format=xlsx&edit=1`} onClick={(e) => { if (!editable) { e.preventDefault(); return; } setXlOut(true); }}
                aria-disabled={!editable}
                title="Download the keys in the current filters as an Excel workbook. Type override prices there, save, then click 'Bring back from Excel'."
                className={cx("inline-flex h-9 items-center gap-1.5 rounded-[9px] border border-line-strong bg-surface px-3 text-[13px] font-medium text-ink shadow-card hover:bg-surface-2", !editable && "pointer-events-none opacity-50")}>
                <FileSpreadsheet className="size-4" />Edit in Excel</a>
              <Button variant={xlOut ? "primary" : "secondary"} icon={<FileUp className="size-4" />} onClick={() => setUpload("excel")} disabled={!editable}
                title="Pick the workbook you saved after Edit in Excel: the changed override prices go into your draft">Bring back from Excel</Button>
            </>}
            {plan.kind === "api" && !hosted && <Button icon={<FileSpreadsheet className="size-4" />} onClick={xl.start} disabled={!editable || xl.busy}
              title="Open the keys in the current filters in Excel. Each time you save there, the changed override prices come into your draft here.">
              {xl.busy ? "Opening…" : xl.link ? "Open in Excel again" : "Edit in Excel"}</Button>}
            <Button icon={<FileUp className="size-4" />} onClick={() => setUpload("file")} disabled={!editable}>Upload overrides</Button>
          </div>
          <Filters f={f} fixedBuyer={buyer} qText={qText} setQText={setQText} pick={pick} onClear={() => { setF(EMPTY); setQText(""); setOffset(0); }} />

          <section className="card overflow-hidden">
            <div className="flex flex-wrap items-center gap-x-4 gap-y-2 border-b border-line px-4 py-2">
              <div className="mr-auto text-[12.5px] text-ink-2">
                <b className="font-semibold text-ink">{n0(v.total)}</b> of {n0(v.kpis[0].lines)} keys{loading && <span className="ml-2 text-muted">updating…</span>}
                <span className="ml-3 text-muted">Prices in each key's own currency.</span>
              </div>
              <label className="flex items-center gap-2 text-[12.5px] text-muted">Under each price
                <select value={mode} onChange={(e) => pickMode(e.target.value as CellMode)} className="h-8 rounded-md border border-line-strong bg-surface px-2 text-[12.5px] text-ink">
                  <option value="qoq">QoQ %</option><option value="coc">CoC %</option><option value="vol">Forecast volume</option><option value="spend">Forecast spend €</option><option value="none">Nothing</option>
                </select></label>
              <Button icon={<Route className="size-4" />} onClick={() => setTrace((t) => !t)} aria-pressed={trace} title="Where the selected price comes from (or click a price's coloured dot)">Price trace</Button>
              <Button icon={<Layers className="size-4" />} disabled={!editable || !v.total} onClick={() => setBulk(true)} title="Change many prices at once: the selected cells, or every key in the filters">Bulk change</Button>
              <span className="flex items-center gap-1 text-[12.5px] text-muted">
                <span className="tnum">{v.total ? `${n0(offset + 1)}–${n0(Math.min(offset + PAGE, v.total))}` : "0"}</span>
                <Button variant="ghost" title="Previous page" icon={<ChevronLeft className="size-4" />} disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - PAGE))} />
                <Button variant="ghost" title="Next page" icon={<ChevronRight className="size-4" />} disabled={offset + PAGE >= v.total} onClick={() => setOffset(offset + PAGE)} />
              </span>
            </div>
            <Legend v={v} />
            <Grid v={v} f={f} pick={pick} fixedBuyer={buyer} dr={dr} pv={pv} mode={mode} editable={editable} onOpen={setDetail} onReview={review} sel={sel} setSel={setSel} onTrace={() => setTrace(true)} />
            {!v.total && <p className="px-4 py-6 text-center text-[13px] text-muted">No keys match these filters.</p>}
          </section>
        </>
      )}

      {(dirty > 0 || dr.canRedo || lastSave) && (
        <div className="sticky bottom-4 z-30 mt-4 flex flex-wrap items-center gap-x-4 gap-y-2 rounded-2xl border border-line bg-surface px-4 py-3 shadow-pop">
          {dirty > 0 ? (
            <div className="mr-auto flex flex-wrap items-baseline gap-x-4 gap-y-1 text-[13px]">
              <span><b className="font-semibold">{n0(dirty)}</b> unsaved price{dirty === 1 ? "" : "s"}{dr.kept ? <span className="ml-1.5 text-[11.5px] text-muted">· draft kept in this browser</span>
                : <span className="ml-1.5 text-[11.5px] font-medium text-warn-text">· too large to keep in this browser: save before you leave</span>}</span>
              {pv && pv.downstream > 0 && <span className="text-ink-2">{n0(pv.downstream)} later quarter{pv.downstream === 1 ? "" : "s"} follow</span>}
              {pv && <span>Forecast spend <b className={cx("tnum font-semibold", dSpend > 0 ? "text-adv-text" : dSpend < 0 ? "text-fav-text" : "")}>{eurS(dSpend)}</b></span>}
              {pv && pv.error_count > 0 && <span className="font-medium text-adv-text">{pv.error_count} to fix</span>}
            </div>
          ) : lastSave ? (
            <span className="mr-auto text-[13px] text-ink-2">Saved {n0(lastSave.changes.length)} price{lastSave.changes.length === 1 ? "" : "s"}: “{lastSave.reason}”</span>
          ) : <span className="mr-auto text-[13px] text-muted">No unsaved prices.</span>}
          <Button variant="ghost" icon={<Undo2 className="size-4" />} onClick={dr.undo} disabled={!dr.canUndo} title="Undo (Ctrl+Z)">Undo</Button>
          <Button variant="ghost" icon={<Redo2 className="size-4" />} onClick={dr.redo} disabled={!dr.canRedo} title="Redo (Ctrl+Y)">Redo</Button>
          {dirty > 0 && <Button icon={<RotateCcw className="size-4" />} onClick={() => dr.apply(() => ({}))} disabled={busy} title="Drop every unsaved price (you can still undo this)">Discard all</Button>}
          {dirty > 0 && <Button variant="primary" icon={<Eye className="size-4" />} onClick={() => setReviewOpen(true)} disabled={busy || !editable}>Review &amp; save</Button>}
          {!dirty && lastSave && <Button icon={<RotateCcw className="size-4" />} onClick={undoSave} disabled={busy || !editable}>{busy ? "Undoing…" : "Undo this save"}</Button>}
        </div>
      )}

      {detail && v && <KeyDetail cycle={cycle} k={detail} onClose={() => setDetail(null)} />}
      {upload && <UploadOverrides cycle={cycle} v={v} dr={dr} fromExcel={upload === "excel"} onClose={() => setUpload(false)} onSaved={() => { setUpload(false); setTick((t) => t + 1); }} />}
      {trace && v && <PriceTrace v={v} cycle={cycle} r={sel ? v.rows[sel.a[0]] ?? null : null} ci={sel ? sel.a[1] : 0} dr={dr} pv={pv} onClose={() => setTrace(false)} />}
      {bulk && v && <BulkChange v={v} f={f} cycle={cycle} sel={sel} dr={dr} pv={pv} onClose={() => setBulk(false)} />}
      {reviewOpen && v && <ReviewChanges v={v} pv={pv} busy={busy} onClose={() => setReviewOpen(false)} onSave={save} onDrop={(ids) => dr.apply((d) => { const n = { ...d }; ids.forEach((i) => delete n[i]); return n; })} />}
    </div>
  );
}

type Pick = (p: Partial<Filt>) => void;
const NO_FOCUS = { exception: "", tier: "", status: "", source: "" };

/** Headline figures for the keys in the current filters; each card shows the keys behind it. */
function Kpis({ v, f, pick }: { v: View; f: Filt; pick: Pick }) {
  const s = v.summary;
  const cov = s.coverage.pct;
  const noVol = !v.has_volume;
  const reviewTotal = s.reviewed + s.pending;
  return (
    <div className="mb-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-3 2xl:grid-cols-5">
      <Card label="Forecast spend" active={f.sort === "spend" && !f.exception}
        value={noVol ? "–" : eur(s.forecast_spend)}
        sub={noVol ? "Load forecast volume on the Data screen" : `${n0(s.lines_with_demand)} lines with forecast demand · ${v.forecast[0]}–${v.forecast.at(-1)}`}
        foot={`Actual spend, last 4 quarters: ${eur(s.spend_4q)}`}
        onClick={() => pick({ ...NO_FOCUS, sort: "spend" })} />
      <Card label="Price coverage" active={f.exception === "missing_demand"}
        value={cov == null ? "–" : `${(cov * 100).toFixed(1)}%`} tone={cov != null && cov < 0.98 ? "adv" : undefined}
        sub={cov == null ? "No forecast demand loaded" : `${n0(s.coverage.priced)} of ${n0(s.coverage.with_demand)} quarters with demand have a price`}
        bar={cov ?? undefined}
        onClick={() => pick({ ...NO_FOCUS, exception: "missing_demand", sort: "exposure" })} />
      <Card label="Price impact vs last actual" active={f.sort === "impact"}
        value={noVol ? "–" : eurS(s.impact)} tone={s.impact > 0 ? "adv" : s.impact < 0 ? "fav" : undefined}
        sub="Forecast price against the latest actual price, at forecast volume"
        foot={noVol ? undefined : `Increases ${eurS(s.impact_up)} · decreases ${eurS(s.impact_down)}`}
        onClick={() => pick({ ...NO_FOCUS, sort: "impact" })} />
      <Card label="Override impact" active={f.exception === "override"}
        value={noVol ? "–" : eurS(s.override_impact)} tone={s.override_impact > 0 ? "adv" : s.override_impact < 0 ? "fav" : undefined}
        sub={`${n0(s.overridden)} line${s.overridden === 1 ? "" : "s"} with an override price`}
        foot="Override against the price the key would have without it"
        onClick={() => pick({ ...NO_FOCUS, exception: "override", sort: "override_impact" })} />
      <Card label="Review" active={f.exception === "pending" || f.exception === "reviewed"}
        value={<>{n0(s.pending)} <span className="text-[13px] font-medium text-muted">pending</span></>} tone={s.pending ? "warn" : undefined}
        sub={`${n0(s.reviewed)} reviewed${reviewTotal ? ` of ${n0(reviewTotal)} to look at` : ""}`}
        bar={reviewTotal ? s.reviewed / reviewTotal : undefined} barTone="fav"
        foot={<span className="flex gap-3">
          <button className="underline" onClick={(e) => { e.stopPropagation(); pick({ ...NO_FOCUS, exception: "pending", sort: "spend" }); }}>Show pending</button>
          <button className="underline" onClick={(e) => { e.stopPropagation(); pick({ ...NO_FOCUS, exception: "reviewed" }); }}>Show reviewed</button>
        </span>}
        onClick={() => pick({ ...NO_FOCUS, exception: "pending", sort: "spend" })} />
    </div>
  );
}

function Card({ label, value, sub, foot, tone, bar, barTone, active, onClick }: {
  label: string; value: React.ReactNode; sub: React.ReactNode; foot?: React.ReactNode; tone?: "adv" | "fav" | "warn";
  bar?: number; barTone?: "fav"; active?: boolean; onClick: () => void;
}) {
  return (
    <div role="button" tabIndex={0} onClick={onClick} onKeyDown={(e) => (e.key === "Enter" || e.key === " ") && onClick()} aria-pressed={active}
      className={cx("card flex cursor-pointer flex-col gap-1 p-4 text-left transition-shadow hover:shadow-pop", active && "ring-2 ring-ink")}>
      <span className="text-[12px] font-medium text-muted">{label}</span>
      <span className={cx("tnum text-[24px] font-semibold leading-tight tracking-[-0.02em]",
        tone === "adv" && "text-adv-text", tone === "fav" && "text-fav-text", tone === "warn" && "text-warn-text")}>{value}</span>
      {bar != null && <span className="my-1 h-1.5 overflow-hidden rounded-full bg-surface-3"><span className={cx("block h-full rounded-full", barTone === "fav" ? "bg-fav" : bar < 0.98 ? "bg-adv" : "bg-fav")} style={{ width: `${Math.min(100, bar * 100)}%` }} /></span>}
      <span className="text-[12.5px] leading-snug text-ink-2">{sub}</span>
      {foot && <span className="mt-auto pt-1 text-[11.5px] text-muted">{foot}</span>}
    </div>
  );
}

/** One line: keys with forecast volume but no price (their spend is missing from the forecast), with a rough value. */
function MissingPanel({ v, f, pick }: { v: View; f: Filt; pick: Pick }) {
  const m = v.summary.missing_demand;
  if (!m.lines) return null;
  const on = f.exception === "missing_demand";
  return (
    <div className="mb-4 flex flex-wrap items-center gap-x-2 gap-y-1 rounded-xl bg-adv-soft px-4 py-2.5 text-[13px] text-adv-text ring-1 ring-inset ring-adv/25"
      title="Rough value: the missing quarters' forecast volume at the key's latest known price, else the typical price of the same GLI at other keys, in EUR.">
      <span><b className="tnum font-semibold">{n0(m.lines)}</b> key{m.lines === 1 ? "" : "s"} with forecast volume but no price
        {m.exposure > 0 && <> (≈ <b className="tnum font-semibold">{eur(m.exposure)}</b> of spend missing from the forecast)</>}</span>
      <button onClick={() => pick({ ...NO_FOCUS, ...(on ? {} : { exception: "missing_demand", sort: "exposure" }) })}
        className="font-medium underline">{on ? "Show all keys" : "Show them, largest first"}</button>
    </div>
  );
}

/** Which lines the grid shows: line type and exceptions, with counts in the current filters. */
function FocusChips({ v, f, pick }: { v: View; f: Filt; pick: Pick }) {
  const k = Object.fromEntries(v.kpis.map((x) => [x.name, x.lines]));
  const chip = (label: string, n: number | undefined, on: boolean, patch: Partial<Filt>, tone?: string) => (
    <button key={label} onClick={() => pick({ ...NO_FOCUS, ...(on ? {} : patch) })} aria-pressed={on}
      className={cx("inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-[12.5px] ring-1 ring-inset transition-colors",
        on ? "bg-ink text-surface ring-ink" : "ring-line-strong hover:bg-surface-2")}>
      {label}{n != null && <span className={cx("tnum", on ? "text-surface/80" : tone ?? "text-muted")}>{n0(n)}</span>}
    </button>
  );
  const none = !f.exception && !f.tier && !f.status && !f.source;
  return (
    <div className="mb-3 flex flex-wrap items-center gap-x-5 gap-y-2">
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="mr-1 text-[12px] text-muted">Lines</span>
        {chip("All", k["Total lines"], none, {})}
        {chip("No recent actual volume", k["No recent actual volume"], f.status === "new", { status: "new" })}
        {chip("Recent actual volume", k["Recent actual volume"], f.status === "existing", { status: "existing" })}
        {chip("Top", k["Top lines"], f.tier === "Top", { tier: "Top" })}
        {chip("Tail", k["Tail lines"], f.tier === "Tail", { tier: "Tail" })}
      </div>
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="mr-1 text-[12px] text-muted">Exceptions</span>
        {chip("QoQ", k["QoQ exception"], f.exception === "qoq", { exception: "qoq" }, "text-warn-text")}
        {chip("CoC", k["CoC exception"], f.exception === "coc", { exception: "coc" }, "text-warn-text")}
        {chip("Missing · demand", v.summary.missing_demand.lines, f.exception === "missing_demand", { exception: "missing_demand", sort: "exposure" }, "text-adv-text")}
        {chip("Missing · no demand", v.summary.missing_nodemand, f.exception === "missing_nodemand", { exception: "missing_nodemand" })}
        {v.summary.unvalued > 0 && chip("No FX rate", v.summary.unvalued, f.exception === "unvalued", { exception: "unvalued" })}
      </div>
    </div>
  );
}

function SourceMix({ v, f, pick }: { v: View; f: Filt; pick: Pick }) {
  const total = Object.values(v.source_mix).reduce((a, b) => a + b, 0) || 1;
  return (
    <div className="mt-3 max-w-3xl">
      <div className="mb-1 text-[12px] text-muted">Where this selection's forecast prices come from ({n0(total)} key-quarters); click a source to show its keys</div>
      <div className="flex h-2 overflow-hidden rounded-full bg-surface-3" role="img" aria-label="Price sources">
        {Object.entries(v.source_mix).filter(([, n]) => n > 0).map(([src, n]) => <div key={src} style={{ width: `${(n / total) * 100}%`, background: SOURCE_COLOR[src] }} title={`${src}: ${n0(n)}`} className="border-r border-surface last:border-0" />)}
      </div>
      <div className="mt-1.5 flex flex-wrap gap-x-3 gap-y-1">
        {Object.entries(v.source_mix).map(([src, n]) => (
          <button key={src} onClick={() => pick({ source: f.source === src ? "" : src })} disabled={!n} aria-pressed={f.source === src}
            className={cx("inline-flex items-center gap-1 rounded px-1 text-[12px] disabled:opacity-40", f.source === src ? "bg-ink text-surface" : "hover:bg-surface-2")}>
            <span className="size-2 rounded-full" style={{ background: SOURCE_COLOR[src] }} />{src}<span className={cx("tnum", f.source === src ? "" : "text-muted")}>{((n / total) * 100).toFixed(0)}%</span>
          </button>
        ))}
      </div>
    </div>
  );
}

/** How a forecast price is chosen, the exception definitions and limits: folded away unless opened (remembered). */
function Methodology({ v, f, pick }: { v: View; f: Filt; pick: Pick }) {
  const [open, setOpen] = useState(() => { try { return localStorage.getItem("mcb-bi-method") === "1"; } catch { return false; } });
  const toggle = () => setOpen((o) => { try { localStorage.setItem("mcb-bi-method", o ? "0" : "1"); } catch { /* ignore */ } return !o; });
  const lim = "h-7 w-14 rounded-md border border-line-strong bg-surface px-1.5 text-right text-[12.5px] tnum";
  return (
    <section className="card mb-4">
      <button onClick={toggle} aria-expanded={open} className="flex w-full items-center gap-2 px-4 py-2.5 text-left">
        <ChevronDown className={cx("size-4 text-muted transition-transform", !open && "-rotate-90")} />
        <span className="text-[13px] font-semibold">Forecast methodology</span>
        {!open && (
          <span className="flex min-w-0 flex-wrap items-center gap-x-1.5 text-[12px] text-muted">
            {v.precedence.map((p, i) => <span key={p.source} className="inline-flex items-center gap-1">{i > 0 && <ArrowRight className="size-3" />}<span className="size-1.5 rounded-full" style={{ background: SOURCE_COLOR[p.source] }} />{p.source}</span>)}
            <span className="ml-2">· QoQ limit {f.qoq}% · CoC limit {f.coc}% · price sources</span>
          </span>
        )}
      </button>
      {open && (
        <div className="border-t border-line px-4 pb-3 pt-2.5">
          <p className="mb-2 text-[12px] text-muted">For each key and forecast quarter, the first that applies. Actualised quarters ({v.actualised.join(", ") || "none"}) always use the actual price.</p>
          <ol className="flex flex-wrap items-stretch gap-1.5">
            {v.precedence.map((p, i) => (
              <li key={p.source} className="flex items-center gap-1.5">
                <div className="h-full max-w-[200px] rounded-lg bg-surface-2 px-2.5 py-1.5 ring-1 ring-inset ring-line">
                  <div className="flex items-center gap-1.5 text-[12.5px] font-semibold"><span className="tnum text-muted">{i + 1}</span><span className="size-2 rounded-full" style={{ background: SOURCE_COLOR[p.source] }} />{p.source}</div>
                  <div className="mt-0.5 text-[11.5px] leading-snug text-ink-2">{p.rule}</div>
                </div>
                {i < v.precedence.length - 1 && <ArrowRight className="size-3.5 shrink-0 text-muted" />}
              </li>
            ))}
          </ol>
          {!v.previous_used && <p className="mt-2 text-[11.5px] text-muted">{v.previous_cycle ? `No usable prices from ${v.previous_cycle}` : "No earlier cycle is loaded"}, so 'Previous cycle' is not used.</p>}
          <SourceMix v={v} f={f} pick={pick} />
          <div className="mt-3 flex flex-wrap items-center gap-x-5 gap-y-2 text-[12px] text-ink-2">
            <label className="flex items-center gap-1.5"><b className="font-medium">QoQ exception</b>: price moves more than
              <input inputMode="decimal" aria-label="QoQ limit %" value={f.qoq} onChange={(e) => pick({ qoq: e.target.value })} className={lim} />% against the quarter before</label>
            <label className="flex items-center gap-1.5"><b className="font-medium">CoC exception</b>: more than
              <input inputMode="decimal" aria-label="CoC limit %" value={f.coc} onChange={(e) => pick({ coc: e.target.value })} className={lim} />% away from {v.previous_cycle ? `${v.previous_cycle}'s price` : "the previous cycle (not loaded)"}</label>
            <span><b className="font-medium">No recent actual volume</b>: no actual volume in the last four actualised quarters. <b className="font-medium">–</b> means no data; <b className="font-medium">0</b> is a loaded zero. <b className="font-medium">N/A</b>: nothing to compare with. <b className="font-medium">Spend</b>: actual spend in those quarters.</span>
          </div>
        </div>
      )}
    </section>
  );
}

function Filters({ f, qText, setQText, pick, onClear, fixedBuyer }: { f: Filt; qText: string; setQText: (s: string) => void; pick: (p: Partial<Filt>) => void; onClear: () => void; fixedBuyer?: string }) {
  const own = (x: { id: string }) => f[x.id] && !(x.id === "buyer" && fixedBuyer);   // the buyer you work as is not a filter to clear
  const any = FILTERS.some(own) || f.exception || f.source || f.tier || f.status || f.q || OTHER_SORT[f.sort];
  return (
    <section className="mb-4">
      <div className="flex flex-wrap items-end gap-2">
        {fixedBuyer && (
          <div className="flex flex-col gap-0.5" title="Chosen under 'Working as' at the top right. Pick 'Super user' there to see every buyer.">
            <span className="px-0.5 text-[11.5px] font-medium text-muted">Buyer</span>
            <span className="flex h-8 items-center rounded-[8px] bg-fav-soft px-2.5 text-[12.5px] font-semibold text-fav-text ring-1 ring-inset ring-fav/25">{fixedBuyer} · your keys only</span>
          </div>
        )}
        <label className="flex h-8 min-w-[220px] flex-[2] items-center gap-2 rounded-[8px] border border-line-strong bg-surface px-2.5 shadow-card">
          <Search className="size-4 text-muted" />
          <input value={qText} onChange={(e) => setQText(e.target.value)} placeholder="Search 5 Key, GLI, description, supplier…" aria-label="Search keys" className="w-full bg-transparent text-[12.5px] outline-none" />
        </label>
        <span className="flex h-8 items-center gap-1 text-[12px] text-muted"><Filter className="size-3.5" />Filter by Buyer, Network, PT, PC, Site, Supplier or GLI with the button on the 5 Key column; sort with the arrows on each column.</span>
      </div>
      {any && (
        <div className="mt-1.5 flex flex-wrap items-center gap-1.5 text-[12px]">
          <span className="text-muted">Showing:</span>
          {f.exception && <Pill onX={() => pick({ exception: "" })}>{FLAG[f.exception]?.label ?? f.exception}{f.exception === "override" ? "s" : ""}</Pill>}
          {f.source && <Pill onX={() => pick({ source: "" })}>Source: {f.source}</Pill>}
          {f.tier && <Pill onX={() => pick({ tier: "" })}>{f.tier} lines</Pill>}
          {f.status && <Pill onX={() => pick({ status: "" })}>{f.status === "new" ? "No recent actual volume" : "Recent actual volume"}</Pill>}
          {FILTERS.filter(own).map((x) => <Pill key={x.id} onX={() => pick({ [x.id]: "" })}>{x.label}: {f[x.id]}</Pill>)}
          {f.q && <Pill onX={() => setQText("")}>“{f.q}”</Pill>}
          {OTHER_SORT[f.sort] && <Pill onX={() => pick({ sort: "spend" })}>Sorted by {OTHER_SORT[f.sort]}</Pill>}
          <button onClick={onClear} className="ml-1 font-medium text-ink underline">Clear all</button>
        </div>
      )}
    </section>
  );
}

function Pill({ children, onX }: { children: React.ReactNode; onX: () => void }) {
  return <span className="inline-flex items-center gap-1 rounded-full bg-surface-2 py-0.5 pl-2.5 pr-1 ring-1 ring-inset ring-line">{children}<button onClick={onX} aria-label="Remove filter" className="grid size-4 place-items-center rounded-full text-muted hover:bg-surface-3 hover:text-ink"><X className="size-3" /></button></span>;
}

// ---------- unsaved override prices (the draft): kept in this browser, with undo and redo ----------
type Draft = Record<string, string>;      // "key|quarter" -> price as typed (normalised), or "" = remove the override
type Toast = (kind: "ok" | "error" | "info", text: string) => void;
interface XlLink { file: string; path: string; opened: boolean; keys: number }
interface XlChanges extends Partial<Check> { active: boolean; changed?: boolean; gone?: boolean; busy?: boolean; problem?: string }

/** Edit in Excel (app on this computer): the grid opened in Excel; every save there is picked up (polled every 3 s)
 *  and the changed override prices go into the draft, to be reviewed and saved as usual. */
function useExcelLink(cycle: string, f: Filt, dr: DraftApi, toast: (kind: "ok" | "error", msg: string) => void) {
  const [link, setLink] = useState<XlLink | null>(null);
  const [busy, setBusy] = useState(false);
  const url = `/api/cockpit/${encodeURIComponent(cycle)}/excel`;
  const start = async () => {
    setBusy(true);
    try {
      const r = await getJson<XlLink>(`${url}?${query(f)}`, { method: "POST" });
      setLink(r);
      toast("ok", r.opened ? `${r.file} is opening in Excel.` : `Saved ${r.file}: open it in Excel.`);
    } catch (e) { toast("error", (e as Error).message); } finally { setBusy(false); }
  };
  const stop = () => {
    if (!link) return;
    setLink(null);
    fetch(url, { method: "DELETE" }).catch(() => { /* ignore */ });
  };
  const apply = dr.apply;
  useEffect(() => {
    if (!link || !cycle) return;
    let live = true;
    const id = setInterval(async () => {
      let r: XlChanges;
      try { r = await getJson<XlChanges>(url); } catch { return; }      // the app is restarting: try again
      if (!live) return;
      if (!r.active) { setLink(null); if (r.gone) toast("error", "The Excel file was moved or deleted, so the link is off."); return; }
      if (r.problem) { toast("error", `Your last save in Excel could not be read: ${r.problem}`); return; }
      if (!r.changed) return;
      const got = r.rows ?? [];
      if (got.length) apply((d) => { const n = { ...d }; for (const x of got) n[`${x.key}|${x.quarter}`] = x.price === "" ? "" : String(x.price); return n; });
      const errs = r.error_count ?? 0;
      if (got.length) toast("ok", `${n0(got.length)} price${got.length === 1 ? "" : "s"} from Excel added to your draft.${errs ? ` ${n0(errs)} not taken (first: ${r.errors?.[0]?.key} ${r.errors?.[0]?.quarter}: ${r.errors?.[0]?.problem}).` : ""}`);
      else if (errs) toast("error", `${n0(errs)} price${errs === 1 ? "" : "s"} from Excel not taken (first: ${r.errors?.[0]?.key} ${r.errors?.[0]?.quarter}: ${r.errors?.[0]?.problem}).`);
    }, 3000);
    return () => { live = false; clearInterval(id); };
  }, [link, cycle, url, apply, toast]);
  return { link, busy, start, stop };
}

interface DraftApi { draft: Draft; kept: boolean; apply: (fn: (d: Draft) => Draft) => void; undo: () => void; redo: () => void; canUndo: boolean; canRedo: boolean; reset: () => void }
const DRAFT_KEY = "mcb-bi-draft:";
const NO_DRAFT: Draft = {};

function useDraft(cycle: string, toast: Toast): DraftApi {
  const [st, setSt] = useState<{ cycle: string; d: Draft; past: Draft[]; future: Draft[] }>({ cycle: "", d: {}, past: [], future: [] });
  const say = useRef(toast);
  const [kept, setKept] = useState(true);
  useEffect(() => { say.current = toast; }, [toast]);
  useEffect(() => {
    if (!cycle) return;
    let d: Draft = {};
    try { d = JSON.parse(localStorage.getItem(DRAFT_KEY + cycle) || "{}") ?? {}; } catch { d = {}; }
    setSt({ cycle, d, past: [], future: [] });
    const n = Object.keys(d).length;
    if (n) say.current("info", `${n} unsaved price${n === 1 ? "" : "s"} from your last visit restored. Review and save them, or discard them.`);
  }, [cycle]);
  useEffect(() => {                         // autosave
    if (!st.cycle) return;
    let ok = true;
    try {
      if (Object.keys(st.d).length) localStorage.setItem(DRAFT_KEY + st.cycle, JSON.stringify(st.d));
      else localStorage.removeItem(DRAFT_KEY + st.cycle);
    } catch { ok = false; try { localStorage.removeItem(DRAFT_KEY + st.cycle); } catch { /* blocked */ } }  // too large: works on this page only
    setKept(ok);
  }, [st]);
  const apply = useCallback((fn: (d: Draft) => Draft) => setSt((s) => {
    const d = fn(s.d);
    if (sameDraft(d, s.d)) return s;
    return { ...s, d, past: [...s.past.slice(-99), s.d], future: [] };
  }), []);
  const undo = useCallback(() => setSt((s) => (s.past.length ? { ...s, d: s.past[s.past.length - 1], past: s.past.slice(0, -1), future: [s.d, ...s.future] } : s)), []);
  const redo = useCallback(() => setSt((s) => (s.future.length ? { ...s, d: s.future[0], past: [...s.past, s.d], future: s.future.slice(1) } : s)), []);
  const reset = useCallback(() => setSt((s) => ({ ...s, d: {}, past: [], future: [] })), []);
  const mine = st.cycle === cycle;
  return { draft: mine ? st.d : NO_DRAFT, kept, apply, undo, redo, reset, canUndo: mine && st.past.length > 0, canRedo: mine && st.future.length > 0 };
}

function sameDraft(a: Draft, b: Draft) {
  if (a === b) return true;
  const ka = Object.keys(a);
  return ka.length === Object.keys(b).length && ka.every((k) => b[k] === a[k]);
}

function draftRows(d: Draft) {
  return Object.entries(d).map(([id, price]) => { const j = id.lastIndexOf("|"); return { key: id.slice(0, j), quarter: id.slice(j + 1), price }; });
}

/** Puts a value in the draft, or takes the cell out when it is back to the saved state. value null = no override. */
function put(n: Draft, id: string, saved: number | null, value: number | null) {
  if (value == null) { if (saved == null) delete n[id]; else n[id] = ""; }
  else if (saved != null && Math.abs(saved - value) < 1e-9) delete n[id];
  else n[id] = String(value);
}

const round6 = (x: number) => Math.round(x * 1e6) / 1e6;
const clamp = (x: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, x));

/** '1.234,5' / '1,234.5' / '12,5' / '€ 12.5' -> number; '' -> null; not a number -> undefined. */
function parseNum(s: string): number | null | undefined {
  let t = s.trim().replace(/[\s €$£]/g, "");
  if (!t) return null;
  if (t.includes(",") && t.includes(".")) t = t.lastIndexOf(",") > t.lastIndexOf(".") ? t.replace(/\./g, "").replace(",", ".") : t.replace(/,/g, "");
  else if (t.includes(",")) t = t.split(",").length === 2 ? t.replace(",", ".") : t.replace(/,/g, "");
  const n = Number(t);
  return Number.isFinite(n) ? n : undefined;
}

/** A price as typed in a cell: a number, '+5%' / '-3%' on the price shown, or empty (no override). */
function parseEntry(text: string, base: number): { value: number | null } | { error: string } {
  const t = text.trim();
  if (!t) return { value: null };
  if (t.endsWith("%")) {
    const x = parseNum(t.slice(0, -1));
    if (x == null) return { error: `'${t}' is not a percentage.` };
    if (!base) return { error: "This quarter has no price to change by a percentage: type a price." };
    const value = round6(base * (1 + x / 100));
    return value > 0 ? { value } : { error: "That would make the price zero or less." };
  }
  const n = parseNum(t);
  if (n == null) return { error: `'${t}' is not a number.` };
  if (n <= 0) return { error: "A price must be above zero. Leave the cell empty to go back to the calculated price." };
  return { value: n };
}

// ---------- what the grid shows in a forecast cell, with the draft and the preview ----------
interface PKey {
  key: string; description: string; oc: string; uom: string; before: number[]; after: number[]; src_before: string[]; src_after: string[];
  edited: boolean[]; downstream: boolean[]; vol: (number | null)[]; spend_q_before: number[]; spend_q_after: number[];
  spend_before: number; spend_after: number; impact_before: number; impact_after: number; ovr_before: number; ovr_after: number; no_volume: boolean;
}
interface Preview {
  forecast: string[]; changes: number; cells: number; downstream: number; keys_changed: number; unchanged: number; error_count: number;
  totals: { spend_before: number; spend_after: number; impact_before: number; impact_after: number; ovr_before: number; ovr_after: number };
  keys: PKey[]; errors: { row: number | string; key: string; quarter: string; value: string; problem: string; error: string }[];
}
interface Change { key: string; quarter: string; old: number | null; new: number | null }
type CellMode = "qoq" | "coc" | "vol" | "spend" | "none";
type Pos = [number, number];                // row on the page, forecast quarter
interface Sel { a: Pos; b: Pos }            // a = the active cell, b = the other corner
const box4 = (s: Sel) => ({ r0: Math.min(s.a[0], s.b[0]), r1: Math.max(s.a[0], s.b[0]), c0: Math.min(s.a[1], s.b[1]), c1: Math.max(s.a[1], s.b[1]) });
interface CellV { price: number; src: string; draft?: string; carried: boolean; saved: number }

function cellView(r: Row, nh: number, ci: number, q: string, draft: Draft, pk?: PKey): CellV {
  const i = nh + ci, d = draft[`${r.key}|${q}`];
  let price = r.price[i] ?? 0, src = r.src[i], carried = false;
  if (pk) { price = pk.after[ci]; src = pk.src_after[ci]; carried = pk.downstream[ci]; }
  if (d !== undefined && d !== "") { price = Number(d); src = "Override"; carried = false; }
  else if (d === "" && !pk) { price = r.calc[i]; src = "Calculated"; }
  return { price, src, draft: d, carried, saved: r.price[i] ?? 0 };
}

const rel = (a: number | null | undefined, b: number | null | undefined) => (a && b ? a / b - 1 : null);
const fpf = (v: number | null | undefined) => (v ? fp(v) : "Missing");      // a forecast price: 0 = no price
const fpct = (x: number) => `${x > 0 ? "+" : x < 0 ? "−" : ""}${Math.abs(x * 100).toFixed(1)}%`;

function Legend({ v }: { v: View }) {
  const sw = (cls: string, label: string) => <span className="inline-flex items-center gap-1.5"><span className={cx("inline-block h-3 w-4 rounded-sm", cls)} />{label}</span>;
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-1 border-b border-line bg-surface-2/40 px-4 py-1.5 text-[11.5px] text-muted">
      <span className="text-ink-2">Click a cell and type a price, or <b className="font-semibold">+5%</b> / <b className="font-semibold">−3%</b>. Paste from Excel with Ctrl+V. Drag or Shift+click to select; Delete removes overrides; Ctrl+Z undoes.</span>
      <span className="ml-auto flex flex-wrap items-center gap-x-3 gap-y-1">
        {sw("bg-warn-soft ring-1 ring-inset ring-warn-text/30", `Beyond the QoQ ${(v.limits.qoq * 100).toFixed(0)}% or CoC ${(v.limits.coc * 100).toFixed(0)}% limit`)}
        {sw("bg-adv-soft", "Missing, with demand")}
        {sw("bg-focus/15 ring-1 ring-inset ring-focus", "Unsaved")}
        <span className="inline-flex items-center gap-1"><CornerDownRight className="size-3" />Follows an unsaved change</span>
        <span className="inline-flex items-center gap-1"><span className="size-1.5 rounded-full bg-[#d08a00]" />Dot: price source, click it for the trace</span>
      </span>
    </div>
  );
}

const CHK_W = 40, KEY_W = 280, SPEND_W = 96, IMP_W = 96;   // the frozen columns on the left (px)

interface RowHandlers {
  down: (e: React.MouseEvent, p: Pos) => void; enter: (p: Pos) => void; startEdit: (p: Pos) => void; setText: (t: string) => void;
  commit: (move?: Pos) => void; cancel: () => void; onOpen: (k: string) => void; onReview: (keys: string[], reviewed: boolean) => void;
}
const G_FROZEN = "sticky z-10 bg-surface group-hover:bg-surface-2";
const G_CELL = "border-b border-line";

/** One grid row. Redrawn only when its own data, selection or edit changes (a page has 100 rows of 16 cells). */
const GridRow = memo(function GridRow({ v, r, ri, cells, pk, c0, c1, activeCi, editCi, editText, mode, editable, h }: {
  v: View; r: Row; ri: number; cells: CellV[]; pk?: PKey; c0: number; c1: number; activeCi: number; editCi: number; editText: string;
  mode: CellMode; editable: boolean; h: React.RefObject<RowHandlers>;
}) {
  const nh = v.actualised.length, lim = v.limits;
  const frozen = G_FROZEN, cell = G_CELL;
  const L1 = CHK_W, L2 = CHK_W + KEY_W, L3 = CHK_W + KEY_W + SPEND_W;
  const spend = pk ? pk.spend_after : r.fc_spend, impact = pk ? pk.impact_after : r.impact;
  return (
    <tr className="group">
      <td style={{ left: 0, width: CHK_W, minWidth: CHK_W }} className={cx(frozen, cell, "px-2 py-2 text-center")}>
        <input type="checkbox" aria-label={`Reviewed ${r.key}`} disabled={!editable} checked={!!r.reviewed_by} onChange={() => h.current.onReview([r.key], !r.reviewed_by)}
          title={r.reviewed_by ? `Reviewed by ${r.reviewed_by[0]}, ${fmtTime(r.reviewed_by[1])}` : r.flags.includes("override") ? "Has an override (counts as reviewed); tick to mark it reviewed too" : "Mark as reviewed"}
          className="size-4 cursor-pointer accent-[var(--fav)]" />
      </td>
      <td style={{ left: L1, width: KEY_W, minWidth: KEY_W, maxWidth: KEY_W }} className={cx(frozen, cell, "px-3 py-1.5")}>
        <button onClick={() => h.current.onOpen(r.key)} className="flex w-full min-w-0 items-baseline gap-1.5 text-left" title={`${r.description}\n${r.key}\n${[r.site, r.supplier, r.buyer].filter(Boolean).join(" · ")}\nClick for the detail and override history`}>
          <span className="truncate font-mono text-[12px] font-medium hover:underline">{r.key}</span>
        </button>
        <div className="flex min-w-0 items-center gap-1 text-[11.5px] text-muted">
          <span className="truncate">{r.description || r.gli_code}</span>
          {r.tier && <span className="shrink-0 rounded bg-surface-3 px-1 text-ink-2">{r.tier}</span>}
          {r.status === "No recent actual volume" && <span className="shrink-0 rounded bg-surface-3 px-1 text-ink-2" title="No actual volume in the last four actualised quarters">No recent vol.</span>}
          {r.flags.filter((x) => ["missing_demand", "missing_nodemand", "unvalued"].includes(x)).map((x) => (
            <span key={x} className={cx("shrink-0 rounded px-1 font-medium", FLAG[x].cls)}>
              {x === "missing_demand" ? `Missing · ${r.exposure_valued ? eur(r.exposure) : "demand"}` : x === "missing_nodemand" ? "Missing · no demand" : FLAG[x].label}
            </span>))}
          {r.flags.includes("reviewed") && <Check className="size-3.5 shrink-0 text-fav-text" aria-label="Reviewed" />}
        </div>
      </td>
      <td style={{ left: L2, width: SPEND_W, minWidth: SPEND_W }} className={cx(frozen, cell, "tnum px-2 py-2 text-right", pk && "font-semibold text-focus")}
        title={pk ? `With unsaved prices. Saved: ${eur(r.fc_spend)}` : `Actual spend, last 4 quarters: ${eur(r.spend_4q)}`}>{spend ? eur(spend) : "–"}</td>
      <td style={{ left: L3, width: IMP_W, minWidth: IMP_W }} className={cx(frozen, cell, "tnum border-r border-line-strong px-2 py-2 text-right", impact > 0 ? "text-adv-text" : impact < 0 ? "text-fav-text" : "text-muted", pk && "font-semibold")}
        title={pk ? `With unsaved prices. Saved: ${eurS(r.impact)}` : r.ovr_impact ? `Of which overrides: ${eurS(r.ovr_impact)}` : undefined}>{impact ? eurS(impact) : "–"}</td>
      <td className={cx(cell, "tnum px-2 py-2 text-right text-ink-2 group-hover:bg-surface-2/50")} title={r.fc_volume == null ? "No forecast volume loaded" : `${n0(Math.round(r.fc_volume))} ${r.uom}`}>{r.fc_volume == null ? "–" : `${compact(r.fc_volume)} ${r.uom}`}</td>
      <td className={cx(cell, "tnum px-2 py-2 text-right group-hover:bg-surface-2/50", pctTone(r.qoq_max, lim.qoq))} title={r.qoq_max == null ? "N/A: no two prices to compare" : undefined}>{r.qoq_max == null ? <span className="text-[11px]">N/A</span> : fpct(r.qoq_max)}</td>
      <td className={cx(cell, "tnum border-r border-line-strong px-2 py-2 text-right group-hover:bg-surface-2/50", pctTone(r.coc_pct, lim.coc))} title={!v.previous_cycle ? "N/A: no previous cycle loaded" : r.coc_pct == null ? `N/A: no ${v.previous_cycle} price for this key` : `Against ${v.previous_cycle}`}>{r.coc_pct == null ? <span className="text-[11px]">N/A</span> : fpct(r.coc_pct)}</td>
      {v.quarters.map((q, i) => {
        if (i < nh) return <td key={q} className={cx(cell, "tnum px-2 py-2 text-right text-muted group-hover:bg-surface-2/50")}>{r.price[i] == null ? <span title="No actual in this quarter">–</span> : fp(r.price[i])}</td>;
        const ci = i - nh, c = cells[ci];
        const before = ci === 0 ? r.latest_actual : cells[ci - 1].price;
        const qoq = rel(c.price, before), coc = rel(c.price, r.prev[i]);
        const over = (qoq != null && Math.abs(qoq) > lim.qoq) || (coc != null && Math.abs(coc) > lim.coc);
        const vol = r.vol[i], rate = r.rate[i];
        const isDraft = c.draft !== undefined, changed = (isDraft || c.carried) && Math.abs(c.price - c.saved) > 1e-12;
        const inSel = c0 >= 0 && ci >= c0 && ci <= c1;
        const active = activeCi === ci;
        const editing = editCi === ci;
        const sub = changed ? <span className="text-muted" title="Saved price">{c.carried && <CornerDownRight className="mr-0.5 inline size-3" />}was <span className="line-through">{c.saved ? fp(c.saved) : "Missing"}</span></span>
          : mode === "qoq" ? (qoq == null ? null : <span className={cx(pctTone(qoq, lim.qoq), Math.abs(qoq) <= lim.qoq && "opacity-80")}>{fpct(qoq)}</span>)
          : mode === "coc" ? (coc == null ? <span className="text-muted" title={!v.previous_cycle ? "No previous cycle loaded" : `No ${v.previous_cycle} price for this quarter`}>N/A</span> : <span className={pctTone(coc, lim.coc)}>{fpct(coc)}</span>)
          : mode === "vol" ? <span className="text-muted" title={vol == null ? "No volume loaded" : undefined}>{vol == null ? "–" : compact(vol)}</span>
          : mode === "spend" ? <span className="text-muted">{vol == null || !rate || !c.price ? "–" : eur(c.price * vol * rate)}</span> : null;
        return (
          <td key={q} data-p={`${ri}:${ci}`} onMouseDown={(e) => h.current.down(e, [ri, ci])} onMouseEnter={() => h.current.enter([ri, ci])} onDoubleClick={() => h.current.startEdit([ri, ci])}
            title={`${isDraft ? "Unsaved change" : c.carried ? "Follows an unsaved change" : c.src}: ${fpf(c.price)} ${r.oc}${changed ? ` (saved ${fp(c.saved)})` : ""}${r.cpe[i] ? ` · CPE ${fp(r.cpe[i])}` : ""}${r.prev[i] ? ` · previous cycle ${fp(r.prev[i])}` : ""}${qoq != null ? ` · ${fpct(qoq)} vs quarter before` : ""}${coc != null ? ` · ${fpct(coc)} vs previous cycle` : ""}${vol == null ? " · no volume loaded" : ` · forecast volume ${n0(Math.round(vol))} ${r.uom}`}${c.src === "Override" && r.calc[i] ? ` · without override ${fp(r.calc[i])}` : ""}`}
            className={cx(cell, "relative h-[42px] min-w-[104px] cursor-cell select-none px-2 py-1 text-right", i === nh && nh > 0 && "border-l border-line",
              !c.price ? (vol ? "bg-adv-soft" : "bg-surface-2/70") : over ? "bg-warn-soft" : "group-hover:bg-surface-2/50",
              isDraft && "bg-focus/10 shadow-[inset_0_0_0_1px_var(--focus)]",
              inSel && "!bg-focus/20", active && "shadow-[inset_0_0_0_2px_var(--ink)]")}>
            <div className="flex items-center justify-end gap-1.5 leading-tight">
              <span data-trace title={`${c.src}: click to see where this price comes from`} className="-m-1 cursor-help rounded-full p-1 hover:bg-surface-3"><span className="block size-2 rounded-full" style={{ background: SOURCE_COLOR[c.src] ?? "#94a3b8" }} /></span>
              <span className={cx("tnum", isDraft && "font-semibold text-focus", !isDraft && c.src === "Override" && "font-semibold", c.carried && "italic text-focus",
                !c.price && (vol ? "font-medium text-adv-text" : "text-muted"))}>{c.price ? fp(c.price) : isDraft && c.draft === "" ? "…" : "Missing"}</span>
            </div>
            <div className="tnum min-h-[14px] text-[10.5px] leading-tight">{sub}</div>
            {editing && (
              <input autoFocus aria-label={`Price ${r.key} ${q}`} value={editText} onChange={(e) => h.current.setText(e.target.value)}
                onFocus={(e) => { const l = e.target.value.length; e.target.setSelectionRange(l, l); }}
                onBlur={() => h.current.commit()}
                onKeyDown={(e) => {
                  if (e.key === "Enter") { e.preventDefault(); h.current.commit([e.shiftKey ? -1 : 1, 0]); }
                  else if (e.key === "Tab") { e.preventDefault(); h.current.commit([0, e.shiftKey ? -1 : 1]); }
                  else if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); h.current.cancel(); }
                }}
                className="tnum absolute inset-0.5 z-[5] rounded-md border-2 border-focus bg-surface px-1.5 text-right text-[12.5px] outline-none" />
            )}
          </td>
        );
      })}
    </tr>
  );
});

/** Sorts not on a column header (set from the cards and chips above the grid); shown as a pill so they can be cleared. */
const OTHER_SORT: Record<string, string> = {
  exposure: "missing price exposure", override_impact: "override impact", exceptions: "most exceptions", spend_4q: "actual spend, last 4Q",
};

/** Small sort button on a column header: off → largest first (5 Key: A to Z) → turned round → largest first … */
function SortBtn({ id, label, f, pick }: { id: string; label: string; f: Filt; pick: Pick }) {
  const on = f.sort === id, rev = f.sort === `${id}_rev`;
  const first = id === "key" ? "A to Z" : "largest first", second = id === "key" ? "Z to A" : "smallest first";
  const Icon = on ? (id === "key" ? ArrowUp : ArrowDown) : rev ? (id === "key" ? ArrowDown : ArrowUp) : ArrowUpDown;
  return (
    <button type="button" onClick={(e) => { e.stopPropagation(); pick({ sort: on ? `${id}_rev` : id }); }}
      title={on ? `Sorted by ${label}, ${first}. Click for ${second}` : rev ? `Sorted by ${label}, ${second}. Click for ${first}` : `Sort by ${label}, ${first}`}
      aria-label={`Sort by ${label}`} aria-pressed={on || rev}
      className={cx("grid size-5 shrink-0 place-items-center rounded transition-colors", on || rev ? "bg-fav-soft text-fav-text" : "text-muted/70 hover:bg-surface-3 hover:text-ink")}>
      <Icon className="size-3.5" />
    </button>
  );
}
function HeadSort({ id, label, f, pick, children }: { id: string; label: string; f: Filt; pick: Pick; children: React.ReactNode }) {
  return <div className="flex items-center justify-end gap-1"><span>{children}</span><SortBtn id={id} label={label} f={f} pick={pick} /></div>;
}

/** Filter button on the 5 Key header: pick Buyer, Network, PT, PC, Site, Supplier or GLI classification values. */
function FilterBtn({ v, f, pick, fixedBuyer }: { v: View; f: Filt; pick: Pick; fixedBuyer?: string }) {
  const [at, setAt] = useState<{ x: number; y: number } | null>(null);
  const dims = FILTERS.filter((x) => !(x.id === "buyer" && fixedBuyer));
  const [dim, setDim] = useState(dims[0]?.id ?? "network");
  const [q, setQ] = useState("");
  const pop = useRef<HTMLDivElement>(null);
  const btn = useRef<HTMLButtonElement>(null);
  const n = dims.filter((x) => f[x.id]).length;
  const place = () => { const b = btn.current?.getBoundingClientRect(); return b ? { x: b.left, y: b.bottom + 4 } : null; };
  useEffect(() => {
    if (!at) return;
    const close = (e: Event) => { if (!pop.current?.contains(e.target as Node) && !btn.current?.contains(e.target as Node)) setAt(null); };
    // stays under the button when the page or the grid scrolls; closes once the button is out of view
    const follow = (e: Event) => {
      if (pop.current?.contains(e.target as Node)) return;
      const b = btn.current?.getBoundingClientRect();
      if (!b || b.bottom < 0 || b.top > window.innerHeight) setAt(null); else setAt({ x: b.left, y: b.bottom + 4 });
    };
    window.addEventListener("scroll", follow, true);
    const key = (e: KeyboardEvent) => { if (e.key === "Escape") setAt(null); };
    const away = () => setAt(null);
    document.addEventListener("mousedown", close); document.addEventListener("keydown", key); window.addEventListener("resize", away);
    return () => { document.removeEventListener("mousedown", close); document.removeEventListener("keydown", key); window.removeEventListener("resize", away); window.removeEventListener("scroll", follow, true); };
  }, [at]);
  const opts = (v.options[dim] ?? []).filter((o) => !q || o.toLowerCase().includes(q.toLowerCase()));
  return (
    <>
      <button ref={btn} type="button" onClick={(e) => { e.stopPropagation(); setQ(""); setAt(at ? null : place()); }}
        title={n ? `Filtered on ${dims.filter((x) => f[x.id]).map((x) => `${x.label}: ${f[x.id]}`).join(", ")}` : "Filter the keys by Buyer, Network, PT, PC, Site, Supplier or GLI"}
        aria-label="Filter keys" aria-expanded={!!at}
        className={cx("relative grid size-5 shrink-0 place-items-center rounded transition-colors", n ? "bg-fav-soft text-fav-text" : "text-muted/70 hover:bg-surface-3 hover:text-ink")}>
        <Filter className="size-3.5" />
        {n > 0 && <span className="absolute -right-1 -top-1 grid size-3.5 place-items-center rounded-full bg-fav text-[9px] font-semibold text-white">{n}</span>}
      </button>
      {at && createPortal(
        <div ref={pop} style={{ left: Math.max(8, Math.min(at.x, window.innerWidth - 448)), top: at.y }} onMouseDown={(e) => e.stopPropagation()} onClick={(e) => e.stopPropagation()}
          onKeyDown={(e) => e.stopPropagation()} onCopy={(e) => e.stopPropagation()} onPaste={(e) => e.stopPropagation()}
          className="anim-pop fixed z-50 flex w-[440px] overflow-hidden rounded-xl border border-line bg-surface text-[12.5px] font-normal text-ink shadow-pop">
          <div className="w-[150px] shrink-0 border-r border-line bg-surface-2 py-1">
            {dims.map((x) => (
              <button key={x.id} type="button" onClick={() => { setDim(x.id); setQ(""); }}
                className={cx("flex w-full items-center justify-between gap-1 px-3 py-1.5 text-left", dim === x.id ? "bg-surface font-semibold text-ink" : "text-ink-2 hover:bg-surface-3")}>
                <span>{x.label}</span>{f[x.id] && <span className="size-1.5 rounded-full bg-fav" />}
              </button>))}
          </div>
          <div className="flex min-w-0 flex-1 flex-col">
            <label className="flex items-center gap-2 border-b border-line px-2.5 py-2">
              <Search className="size-3.5 text-muted" />
              <input autoFocus value={q} onChange={(e) => setQ(e.target.value)} placeholder={`Find a ${FILTERS.find((x) => x.id === dim)?.label ?? ""}…`} className="w-full bg-transparent outline-none" />
            </label>
            <div className="max-h-[280px] overflow-auto py-1">
              <button type="button" onClick={() => pick({ [dim]: "" })} className={cx("flex w-full items-center gap-2 px-3 py-1.5 text-left hover:bg-surface-2", !f[dim] && "font-semibold")}>
                <span className="w-3.5">{!f[dim] && <Check className="size-3.5 text-fav-text" />}</span>All</button>
              {opts.map((o) => (
                <button key={o} type="button" onClick={() => pick({ [dim]: f[dim] === o ? "" : o })} className={cx("flex w-full items-center gap-2 px-3 py-1.5 text-left hover:bg-surface-2", f[dim] === o && "font-semibold")}>
                  <span className="w-3.5 shrink-0">{f[dim] === o && <Check className="size-3.5 text-fav-text" />}</span><span className="truncate">{o}</span></button>))}
              {!opts.length && <p className="px-3 py-2 text-muted">Nothing matches.</p>}
            </div>
            {n > 0 && <button type="button" onClick={() => pick(Object.fromEntries(dims.map((x) => [x.id, ""])))} className="border-t border-line px-3 py-2 text-left font-medium underline">Clear these filters</button>}
          </div>
        </div>,
        document.body,
      )}
    </>
  );
}

/** Scrolls on its own and fills the window: header rows stay at the top, 5 Key and the money on the left.
 *  Works like a spreadsheet: a selection, typing, copy and paste, Delete, undo. */
function Grid({ v, f, pick, fixedBuyer, dr, pv, mode, editable, sel, setSel, onOpen, onReview, onTrace }: {
  v: View; f: Filt; pick: Pick; fixedBuyer?: string; dr: DraftApi; pv: Preview | null; mode: CellMode; editable: boolean; sel: Sel | null; setSel: React.Dispatch<React.SetStateAction<Sel | null>>;
  onOpen: (k: string) => void; onReview: (keys: string[], reviewed: boolean) => void; onTrace: () => void;
}) {
  const { toast } = usePlan();
  const nh = v.actualised.length, nf = v.forecast.length, nr = v.rows.length;
  const pmap = useMemo(() => new Map((pv?.keys ?? []).map((k) => [k.key, k])), [pv]);
  // cells per row; a row keeps the same array (and is not redrawn) unless its data, draft or preview changed
  const cellCache = useRef(new Map<string, { r: Row; pk?: PKey; sig: string; cells: CellV[] }>());
  const m = useMemo(() => {
    const cache = cellCache.current, next = new Map<string, { r: Row; pk?: PKey; sig: string; cells: CellV[] }>();
    const out = v.rows.map((r) => {
      const pk = pmap.get(r.key);
      const sig = v.forecast.map((q) => dr.draft[`${r.key}|${q}`] ?? "\u0001").join("|");
      const old = cache.get(r.key);
      const e = old && old.r === r && old.pk === pk && old.sig === sig ? old
        : { r, pk, sig, cells: v.forecast.map((q, ci) => cellView(r, nh, ci, q, dr.draft, pk)) };
      next.set(r.key, e);
      return e.cells;
    });
    cellCache.current = next;
    return out;
  }, [v, dr.draft, pmap, nh]);
  const [edit, setEdit] = useState<{ p: Pos; text: string; init: string } | null>(null);
  const editRef = useRef(edit);
  useEffect(() => { editRef.current = edit; }, [edit]);
  const box = useRef<HTMLDivElement>(null);
  const drag = useRef(false);
  useEffect(() => { box.current?.scrollTo({ top: 0 }); setSel(null); setEdit(null); }, [v.offset, v.cycle, v.total, setSel]);
  useEffect(() => { const up = () => { drag.current = false; }; window.addEventListener("mouseup", up); return () => window.removeEventListener("mouseup", up); }, []);

  const write = (cells: { ri: number; ci: number; value: number | null }[]) => {
    if (!cells.length) return;
    dr.apply((d) => {
      const n = { ...d };
      for (const c of cells) { const r = v.rows[c.ri]; put(n, `${r.key}|${v.forecast[c.ci]}`, r.override[nh + c.ci], c.value); }
      return n;
    });
  };
  const focusBox = () => box.current?.focus({ preventScroll: true });
  const scrollTo = (p: Pos) => box.current?.querySelector(`[data-p="${p[0]}:${p[1]}"]`)?.scrollIntoView({ block: "nearest", inline: "nearest" });
  const goTo = (p: Pos, extend = false) => {
    const q: Pos = [clamp(p[0], 0, nr - 1), clamp(p[1], 0, nf - 1)];
    setSel((s) => (extend && s ? { a: s.a, b: q } : { a: q, b: q }));
    scrollTo(q);
  };
  const startEdit = (p: Pos, typed?: string) => {
    if (!editable) return;
    const c = m[p[0]][p[1]];
    const init = c.draft ? c.draft : c.price ? String(c.price) : "";
    setEdit({ p, text: typed ?? init, init: typed === undefined ? init : "\u0000" });
  };
  const commit = (move?: Pos) => {
    const e = editRef.current;
    if (!e) return;
    editRef.current = null;
    setEdit(null);
    if (e.text !== e.init) {
      const res = parseEntry(e.text, m[e.p[0]][e.p[1]].price);
      if ("error" in res) toast("error", res.error);
      else write([{ ri: e.p[0], ci: e.p[1], value: res.value }]);
    }
    if (move) goTo([e.p[0] + move[0], e.p[1] + move[1]]);
    focusBox();
  };
  const cellsIn = (s: Sel) => { const R = box4(s); const out: Pos[] = []; for (let r = R.r0; r <= R.r1; r++) for (let c = R.c0; c <= R.c1; c++) out.push([r, c]); return out; };

  const onKey = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (editRef.current || e.target !== box.current || !nr || !nf) return;
    const mod = e.ctrlKey || e.metaKey, k = e.key;
    if (mod && k.toLowerCase() === "z") { e.preventDefault(); if (e.shiftKey) dr.redo(); else dr.undo(); return; }
    if (mod && k.toLowerCase() === "y") { e.preventDefault(); dr.redo(); return; }
    if (mod && k.toLowerCase() === "a") { e.preventDefault(); setSel({ a: [0, 0], b: [nr - 1, nf - 1] }); return; }
    if (mod || e.altKey) return;                // copy and paste arrive as copy / paste events
    const s = sel ?? { a: [0, 0] as Pos, b: [0, 0] as Pos };
    const mv: Record<string, Pos> = { ArrowUp: [-1, 0], ArrowDown: [1, 0], ArrowLeft: [0, -1], ArrowRight: [0, 1] };
    if (k in mv) { e.preventDefault(); const from = e.shiftKey ? s.b : s.a; goTo([from[0] + mv[k][0], from[1] + mv[k][1]], e.shiftKey); return; }
    if (k === "Tab") { e.preventDefault(); goTo([s.a[0], s.a[1] + (e.shiftKey ? -1 : 1)]); return; }
    if (k === "Enter") { e.preventDefault(); if (sel) goTo([s.a[0] + (e.shiftKey ? -1 : 1), s.a[1]]); else goTo([0, 0]); return; }
    if (!sel) return;
    if (k === "F2") { e.preventDefault(); startEdit(sel.a); return; }
    if (k === "Escape") { setSel(null); return; }
    if ((k === "Delete" || k === "Backspace") && editable) {
      e.preventDefault();
      write(cellsIn(sel).map(([ri, ci]) => ({ ri, ci, value: null })));
      return;
    }
    if (k.length === 1 && /[0-9.,+\-]/.test(k)) { e.preventDefault(); startEdit(sel.a, k); }
  };

  const onCopy = (e: React.ClipboardEvent) => {
    if (editRef.current || !sel) return;
    const R = box4(sel);
    const lines: string[] = [];
    for (let r = R.r0; r <= R.r1; r++) { const row: string[] = []; for (let c = R.c0; c <= R.c1; c++) row.push(m[r][c].price ? String(m[r][c].price) : ""); lines.push(row.join("\t")); }
    e.clipboardData.setData("text/plain", lines.join("\n"));
    e.preventDefault();
    toast("info", `Copied ${R.r1 - R.r0 + 1} × ${R.c1 - R.c0 + 1} prices.`);
  };
  const onPaste = (e: React.ClipboardEvent) => {
    if (editRef.current || !sel) return;
    e.preventDefault();
    if (!editable) { toast("error", "This cycle cannot be changed."); return; }
    const text = e.clipboardData.getData("text/plain").replace(/\r/g, "");
    const lines = text.split("\n"); if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
    const g = lines.map((l) => l.split("\t"));
    const R = box4(sel);
    const targets: { ri: number; ci: number; t: string }[] = [];
    if (g.length === 1 && g[0].length === 1) cellsIn(sel).forEach(([ri, ci]) => targets.push({ ri, ci, t: g[0][0] }));   // one value fills the selection
    else g.forEach((row, dr_) => row.forEach((t, dc) => { const ri = R.r0 + dr_, ci = R.c0 + dc; if (ri < nr && ci < nf) targets.push({ ri, ci, t }); }));
    const out: { ri: number; ci: number; value: number | null }[] = [];
    let bad = 0;
    for (const x of targets) { const res = parseEntry(x.t, m[x.ri][x.ci].price); if ("error" in res) bad++; else out.push({ ri: x.ri, ci: x.ci, value: res.value }); }
    const outside = g.reduce((a, row) => a + row.length, 0) - (g.length === 1 && g[0].length === 1 ? 1 : targets.length);
    write(out);
    if (!(g.length === 1 && g[0].length === 1)) setSel({ a: [R.r0, R.c0], b: [Math.min(nr - 1, R.r0 + g.length - 1), Math.min(nf - 1, R.c0 + Math.max(...g.map((x) => x.length)) - 1)] });
    toast(bad ? "error" : "ok", `Pasted ${out.length} price${out.length === 1 ? "" : "s"} into the draft${bad ? `; ${bad} not a price (skipped)` : ""}${outside > 0 ? `; ${outside} outside the forecast quarters on this page` : ""}.`);
  };

  const down = (e: React.MouseEvent, p: Pos) => {
    if (e.button !== 0) return;
    const ed = editRef.current;
    if (ed && ed.p[0] === p[0] && ed.p[1] === p[1]) return;
    e.preventDefault();
    if (ed) commit();
    focusBox();
    if ((e.target as HTMLElement).closest("[data-trace]")) onTrace();
    setSel((s) => (e.shiftKey && s ? { a: s.a, b: p } : { a: p, b: p }));
    drag.current = true;
  };
  const enter = (p: Pos) => { if (drag.current) setSel((s) => (s ? { a: s.a, b: p } : s)); };
  const pickCol = (e: React.MouseEvent, ci: number) => {
    if (!nr) return;
    focusBox();
    setSel((s) => (e.shiftKey && s ? { a: [0, s.a[1]], b: [nr - 1, ci] } : { a: [0, ci], b: [nr - 1, ci] }));
  };

  const h = useRef<RowHandlers>(null!);
  h.current = {
    down, enter, startEdit: (p) => startEdit(p), commit, onOpen, onReview,
    setText: (t) => setEdit((e) => (e ? { ...e, text: t } : e)),
    cancel: () => { editRef.current = null; setEdit(null); focusBox(); },
  };
  const R = sel ? box4(sel) : null;
  const head = "sticky top-0 z-20 bg-surface-2";
  const cell = "border-b border-line";
  const marked = (r: Row) => !!r.reviewed_by;
  const allMarked = v.rows.length > 0 && v.rows.every(marked);
  const L1 = CHK_W, L2 = CHK_W + KEY_W, L3 = CHK_W + KEY_W + SPEND_W;
  return (
    <div ref={box} tabIndex={0} onKeyDown={onKey} onCopy={onCopy} onPaste={onPaste} aria-label="Forecast prices: arrow keys to move, type to change, Ctrl+C / Ctrl+V to copy and paste"
      className="max-h-[calc(100vh-150px)] min-h-[360px] overflow-auto overscroll-contain outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-focus/40">
      <table className="min-w-max border-separate border-spacing-0 text-[12.5px]">
        <thead className="text-[11.5px] text-muted">
          <tr>
            <th style={{ left: 0, width: CHK_W, minWidth: CHK_W }} className={cx(head, "z-30 px-2 py-2 text-center", cell)}>
              <input type="checkbox" aria-label="Mark every key on this page as reviewed" title="Mark every key on this page as reviewed" disabled={!editable || !v.rows.length}
                checked={allMarked} onChange={() => onReview(v.rows.map((r) => r.key), !allMarked)} className="size-4 cursor-pointer accent-[var(--fav)]" />
            </th>
            <th style={{ left: L1, width: KEY_W, minWidth: KEY_W }} className={cx(head, "z-30 px-3 py-2 text-left font-medium", cell)}>
              <div className="flex items-center gap-1">5 Key<SortBtn id="key" label="5 Key" f={f} pick={pick} /><FilterBtn v={v} f={f} pick={pick} fixedBuyer={fixedBuyer} /></div>
            </th>
            <th style={{ left: L2, width: SPEND_W, minWidth: SPEND_W }} className={cx(head, "z-30 px-2 py-2 text-right font-medium", cell)} title="Forecast price × forecast volume, EUR">
              <HeadSort id="spend" label="Forecast spend" f={f} pick={pick}>Forecast spend €</HeadSort></th>
            <th style={{ left: L3, width: IMP_W, minWidth: IMP_W }} className={cx(head, "z-30 border-r border-line-strong px-2 py-2 text-right font-medium", cell)} title="Forecast price against the latest actual price, at forecast volume, EUR">
              <HeadSort id="impact" label="Price impact" f={f} pick={pick}>Price impact €</HeadSort></th>
            <th className={cx(head, "px-2 py-2 text-right font-medium", cell)} title="Forecast volume over the forecast quarters, in the key's unit">
              <HeadSort id="volume" label="Forecast volume" f={f} pick={pick}>Forecast vol.</HeadSort></th>
            <th className={cx(head, "px-2 py-2 text-right font-medium", cell)} title="The largest move of the forecast price against the quarter before (first forecast quarter: the latest actual price)">
              <HeadSort id="qoq" label="QoQ max" f={f} pick={pick}>QoQ max</HeadSort></th>
            <th className={cx(head, "border-r border-line-strong px-2 py-2 text-right font-medium", cell)} title="Forecast price against the previous cycle's price for the same quarters, weighted by forecast volume">
              <HeadSort id="coc" label="CoC" f={f} pick={pick}>CoC</HeadSort></th>
            {v.quarters.map((q, i) => (
              <th key={q} onClick={i >= nh ? (e) => pickCol(e, i - nh) : undefined} title={i >= nh ? "Click to select this quarter on the page" : undefined}
                className={cx(head, "px-2 py-2 text-right font-medium", cell, i === nh && nh > 0 && "border-l border-line", i >= nh && "cursor-pointer hover:text-ink",
                  R && i >= nh && i - nh >= R.c0 && i - nh <= R.c1 && "text-ink")}>
                <div className="text-[10px] font-normal uppercase tracking-[0.05em] opacity-80">{i < nh ? "Actual" : "Forecast"}</div>
                <div className={cx(i < nh ? "opacity-70" : "text-ink-2")}>{q}</div>
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {v.rows.map((r, ri) => {
            const inRow = !!R && ri >= R.r0 && ri <= R.r1;
            return (
              <GridRow key={r.key} v={v} r={r} ri={ri} cells={m[ri]} pk={pmap.get(r.key)} c0={inRow ? R!.c0 : -1} c1={inRow ? R!.c1 : -1}
                activeCi={sel && sel.a[0] === ri ? sel.a[1] : -1} editCi={edit && edit.p[0] === ri ? edit.p[1] : -1} editText={edit && edit.p[0] === ri ? edit.text : ""}
                mode={mode} editable={editable} h={h} />
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

const compact = (x: number) => (Math.abs(x) >= 1e6 ? `${(x / 1e6).toLocaleString("en-GB", { maximumFractionDigits: 1 })}m` : Math.abs(x) >= 1e4 ? `${(x / 1e3).toLocaleString("en-GB", { maximumFractionDigits: 0 })}k` : n0(Math.round(x)));
const pctTone = (x: number | null, limit: number) => (x == null ? "text-muted" : Math.abs(x) > limit ? cx("font-semibold", x > 0 ? "text-adv-text" : "text-fav-text") : x > 0 ? "text-adv-text" : x < 0 ? "text-fav-text" : "text-muted");

/** One change on many prices: the selected cells, or every key in the filters, over a range of quarters. */
function BulkChange({ v, f, cycle, sel, dr, pv, onClose }: { v: View; f: Filt; cycle: string; sel: Sel | null; dr: DraftApi; pv: Preview | null; onClose: () => void }) {
  const { toast } = usePlan();
  const nh = v.actualised.length;
  const R = sel ? box4(sel) : null;
  const selRows = R ? v.rows.slice(R.r0, R.r1 + 1) : [];
  const [scope, setScope] = useState<"sel" | "all">(R ? "sel" : "all");
  const [from, setFrom] = useState(v.forecast[R ? R.c0 : 0]);
  const [to, setTo] = useState(v.forecast[R ? R.c1 : v.forecast.length - 1]);
  const [how, setHow] = useState<"pct" | "add" | "set" | "reset">("pct");
  const [val, setVal] = useState("");
  const [busy, setBusy] = useState(false);
  const i0 = v.forecast.indexOf(from), i1 = v.forecast.indexOf(to);
  const qs = v.forecast.slice(Math.min(i0, i1), Math.max(i0, i1) + 1);
  const nKeys = scope === "sel" ? selRows.length : v.total;
  const x = parseNum(val);
  const ok = how === "reset" || (x != null && x !== undefined && (how !== "set" || x > 0));
  const go = async () => {
    const pmap = new Map((pv?.keys ?? []).map((k) => [k.key, k]));
    const cells: { id: string; base: number; saved: number | null }[] = [];
    if (scope === "sel") {
      for (const r of selRows) for (const q of qs) {
        const ci = v.forecast.indexOf(q);
        cells.push({ id: `${r.key}|${q}`, base: cellView(r, nh, ci, q, dr.draft, pmap.get(r.key)).price, saved: r.override[nh + ci] });
      }
    } else {
      setBusy(true);
      try {
        const res = await getJson<{ quarters: string[]; keys: { key: string; price: number[]; src: string[] }[] }>(
          `/api/cockpit/${encodeURIComponent(cycle)}/cells?${query(f)}&quarters=${encodeURIComponent(qs.join(","))}`);
        for (const k of res.keys) res.quarters.forEach((q, j) => {
          const id = `${k.key}|${q}`, d = dr.draft[id];
          cells.push({ id, base: d ? Number(d) : k.price[j], saved: k.src[j] === "Override" ? k.price[j] : null });
        });
      } catch (e) { toast("error", (e as Error).message); setBusy(false); return; }
      setBusy(false);
    }
    const out: [string, number | null, number | null][] = [];
    let skipped = 0;
    for (const c of cells) {
      let value: number | null;
      if (how === "reset") { if (c.saved == null && !(c.id in dr.draft)) continue; value = null; }
      else if (how === "set") value = x as number;
      else { if (!c.base) { skipped++; continue; } value = round6(how === "pct" ? c.base * (1 + (x as number) / 100) : c.base + (x as number)); }
      if (value != null && value <= 0) { skipped++; continue; }
      out.push([c.id, c.saved, value]);
    }
    dr.apply((d) => { const n = { ...d }; for (const [id, s, value] of out) put(n, id, s, value); return n; });
    toast(out.length ? "ok" : "info", `${n0(out.length)} price${out.length === 1 ? "" : "s"} changed in your draft${skipped ? `; ${n0(skipped)} skipped (no price to change, or it would go to zero or below)` : ""}. Check the effect at the bottom, then Review & save.`);
    onClose();
  };
  const radio = "flex items-start gap-2 text-[13px]";
  return (
    <Modal title="Bulk change" onClose={onClose}
      footer={<><Button onClick={onClose}>Cancel</Button><Button variant="primary" icon={<Layers className="size-4" />} onClick={go} disabled={!ok || busy || !nKeys}>{busy ? "Reading prices…" : "Apply to draft"}</Button></>}>
      <div className="space-y-4 text-ink-2">
        <fieldset className="space-y-1.5">
          <legend className="mb-1 text-[12px] font-medium text-muted">Keys</legend>
          <label className={cx(radio, !R && "opacity-50")}><input type="radio" className="mt-0.5" disabled={!R} checked={scope === "sel"} onChange={() => setScope("sel")} />
            <span>Selected on this page: <b className="font-semibold text-ink">{n0(selRows.length)}</b> key{selRows.length === 1 ? "" : "s"}{!R && " (select cells in the grid first)"}</span></label>
          <label className={radio}><input type="radio" className="mt-0.5" checked={scope === "all"} onChange={() => setScope("all")} />
            <span>Every key in the current filters: <b className="font-semibold text-ink">{n0(v.total)}</b></span></label>
        </fieldset>
        <div>
          <div className="mb-1 text-[12px] font-medium text-muted">Quarters</div>
          <div className="flex items-center gap-2 text-[13px]">
            <select value={from} onChange={(e) => setFrom(e.target.value)} className={cx(inputCls, "w-auto")} aria-label="From quarter">{v.forecast.map((q) => <option key={q}>{q}</option>)}</select>
            to
            <select value={to} onChange={(e) => setTo(e.target.value)} className={cx(inputCls, "w-auto")} aria-label="To quarter">{v.forecast.map((q) => <option key={q}>{q}</option>)}</select>
            <span className="text-muted">{qs.length} quarter{qs.length === 1 ? "" : "s"} · {n0(nKeys * qs.length)} prices</span>
          </div>
        </div>
        <fieldset className="space-y-1.5">
          <legend className="mb-1 text-[12px] font-medium text-muted">Change</legend>
          {([["pct", "Change by %", "e.g. 4 or −2,5"], ["add", "Change by an amount (each key's own currency)", "e.g. 0,15 or −0,1"], ["set", "Set the price to", "e.g. 12,50"], ["reset", "Back to the calculated price (removes overrides)", ""]] as const).map(([id, label, ph]) => (
            <label key={id} className={cx(radio, "items-center")}><input type="radio" checked={how === id} onChange={() => setHow(id)} />
              <span className="min-w-[200px]">{label}</span>
              {id !== "reset" && how === id && <input autoFocus inputMode="decimal" value={val} onChange={(e) => setVal(e.target.value)} placeholder={ph} className={cx(inputCls, "w-32 text-right")} />}
            </label>
          ))}
        </fieldset>
        <p className="text-[12px] text-muted">The change goes into your draft, not the database: you see its effect on spend and on later quarters before you save, and you can undo it. A percentage or amount applies to the price shown now (with unsaved changes); quarters without a price are skipped.{how === "set" && " Prices are in each key's own currency."}</p>
      </div>
    </Modal>
  );
}

/** The unsaved prices before they are saved: original against revised price, the later quarters that follow, and
 *  what they do to forecast spend, price impact and override impact. Saving needs a reason. */
function ReviewChanges({ v, pv, busy, onClose, onSave, onDrop }: { v: View; pv: Preview | null; busy: boolean; onClose: () => void; onSave: (reason: string) => void; onDrop: (ids: string[]) => void }) {
  const [reason, setReason] = useState("");
  const t = pv?.totals;
  const tile = (label: string, value: React.ReactNode, sub?: React.ReactNode, tone?: number) => (
    <div className="rounded-xl bg-surface-2 px-3 py-2 ring-1 ring-inset ring-line">
      <div className="text-[11.5px] text-muted">{label}</div>
      <div className={cx("tnum text-[17px] font-semibold", tone != null && tone > 0 && "text-adv-text", tone != null && tone < 0 && "text-fav-text")}>{value}</div>
      {sub && <div className="tnum text-[11.5px] text-muted">{sub}</div>}
    </div>
  );
  return (
    <Modal wide="xl" title="Review unsaved prices" onClose={onClose}
      footer={<div className="flex w-full flex-wrap items-center gap-2">
        <input autoFocus className={cx(inputCls, "min-w-[260px] flex-1")} value={reason} onChange={(e) => setReason(e.target.value)} aria-label="Reason"
          placeholder="Reason (required), e.g. Supplier letter of 12 Nov: +4% from Q1" onKeyDown={(e) => e.key === "Enter" && reason.trim() && pv && !pv.error_count && onSave(reason.trim())} />
        <Button onClick={onClose}>Keep editing</Button>
        <Button variant="primary" icon={<Save className="size-4" />} onClick={() => onSave(reason.trim())} disabled={busy || !reason.trim() || !pv || pv.error_count > 0 || !pv.changes}>
          {busy ? "Saving…" : `Save ${pv ? n0(pv.changes) : ""} price${pv?.changes === 1 ? "" : "s"}`}</Button>
      </div>}>
      {!pv || !t ? <div className="skeleton h-64" /> : (
        <div className="space-y-4">
          <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-5">
            {tile("Prices changed", n0(pv.cells), `${n0(pv.keys_changed)} key${pv.keys_changed === 1 ? "" : "s"}`)}
            {tile("Later quarters that follow", n0(pv.downstream), "carry the changed price forward")}
            {tile("Forecast spend", eurS(t.spend_after - t.spend_before), `${eur(t.spend_before)} → ${eur(t.spend_after)}`, t.spend_after - t.spend_before)}
            {tile("Price impact vs last actual", eurS(t.impact_after - t.impact_before), `${eurS(t.impact_before)} → ${eurS(t.impact_after)}`, t.impact_after - t.impact_before)}
            {tile("Override impact", eurS(t.ovr_after), `was ${eurS(t.ovr_before)}`, t.ovr_after)}
          </div>
          {!v.has_volume && <p className="text-[12.5px] text-muted">No forecast volume is loaded for this cycle, so the money shows as zero.</p>}
          {pv.unchanged > 0 && <p className="text-[12.5px] text-muted">{n0(pv.unchanged)} entr{pv.unchanged === 1 ? "y is" : "ies are"} the same as the saved price and will be ignored.</p>}
          {pv.error_count > 0 && (
            <div className="rounded-xl bg-adv-soft px-3 py-2 text-[12.5px] text-adv-text">
              <div className="flex flex-wrap items-center justify-between gap-2"><b className="font-semibold">{n0(pv.error_count)} to fix before saving</b>
                <button className="underline" onClick={() => onDrop(pv.errors.map((e) => `${e.key}|${e.quarter}`))}>Remove them from the draft</button></div>
              <ul className="mt-1 list-disc pl-5">{pv.errors.slice(0, 8).map((e, i) => <li key={i}>{e.error}</li>)}</ul>
            </div>
          )}
          <ChangeTable pv={pv} />
          {pv.keys_changed > pv.keys.length && <p className="text-[12px] text-muted">The {n0(pv.keys.length)} keys with the largest spend change are listed; the totals above cover all {n0(pv.keys_changed)}.</p>}
          <p className="text-[12px] text-muted">Each saved price keeps the reason, your name and the time; the key's detail shows its full history, and the audit log lists every change. After saving you can undo the whole save in one step.</p>
        </div>
      )}
    </Modal>
  );
}

function KeyDetail({ cycle, k, onClose }: { cycle: string; k: string; onClose: () => void }) {
  const { toast } = usePlan();
  const [d, setD] = useState<Detail | null>(null);
  useEffect(() => {
    getJson<Detail>(`/api/cockpit/${encodeURIComponent(cycle)}/key?key=${encodeURIComponent(k)}`).then(setD).catch((e: Error) => toast("error", e.message));
  }, [cycle, k, toast]);
  return (
    <Modal wide title={d ? d.key : "Loading…"} onClose={onClose}>
      {!d ? <div className="skeleton h-64" /> : (
        <div className="space-y-4">
          <div className="text-[13px] text-ink-2">{d.description || d.gli_code}</div>
          <dl className="grid grid-cols-2 gap-x-6 gap-y-1 text-[13px] sm:grid-cols-4">
            {([["Site", d.site], ["Supplier", d.supplier], ["Buyer", d.buyer], ["Currency", d.oc], ["UOM", d.uom], ["Incoterm", d.incoterm_code],
              ["PC", d.pc], ["GLI classification", d.gli_classification], ["Lines", `${d.tier || "–"} · ${d.status}`], ["Spend, last 4Q", d.spend_4q ? eur(d.spend_4q) : "–"],
              ["Forecast spend", d.fc_spend ? eur(d.fc_spend) : "–"], ["Price impact", d.impact ? eurS(d.impact) : "–"],
              ["Reviewed", d.reviewed_by ? `${d.reviewed_by[0]}, ${fmtTime(d.reviewed_by[1])}` : d.flags.includes("override") ? "Has an override" : "Not yet"],
              ["Missing exposure", d.exposure ? eur(d.exposure) : "–"]] as const).map(([a, b]) => (
              <div key={a}><dt className="text-[11px] text-muted">{a}</dt><dd className="truncate">{b || "–"}</dd></div>
            ))}
          </dl>
          <PriceChart d={d} />
          <div className="overflow-x-auto">
            <table className="min-w-full text-[12.5px]">
              <thead><tr className="border-b border-line text-[11.5px] text-muted"><th className="py-1 pr-3 text-left font-medium" />{d.quarters.map((q) => <th key={q} className="px-2 py-1 text-right font-medium">{q}</th>)}</tr></thead>
              <tbody>
                <tr className="border-b border-line"><td className="py-1 pr-3 font-medium">Price</td>{d.price.map((p, i) => <td key={i} className="tnum px-2 py-1 text-right font-semibold">{i < d.actualised.length ? fp(p) : fpf(p)}</td>)}</tr>
                <tr className="border-b border-line"><td className="py-1 pr-3 text-muted">Source</td>{d.src.map((s, i) => <td key={i} className="px-2 py-1 text-right text-[11.5px]"><span className="inline-flex items-center gap-1"><span className="size-1.5 rounded-full" style={{ background: SOURCE_COLOR[s] }} />{s}</span></td>)}</tr>
                <tr className="border-b border-line"><td className="py-1 pr-3 text-muted">CPE</td>{d.cpe.map((p, i) => <td key={i} className="tnum px-2 py-1 text-right text-ink-2">{fp(p)}</td>)}</tr>
                <tr className="border-b border-line"><td className="py-1 pr-3 text-muted">Previous cycle</td>{d.prev.map((p, i) => <td key={i} className="tnum px-2 py-1 text-right text-ink-2">{fp(p)}</td>)}</tr>
                <tr className="border-b border-line"><td className="py-1 pr-3 text-muted">Forecast volume ({d.uom})</td>{d.vol.map((p, i) => <td key={i} className="tnum px-2 py-1 text-right text-ink-2">{i < d.actualised.length ? "" : p == null ? "–" : n0(Math.round(p))}</td>)}</tr>
                <tr><td className="py-1 pr-3 text-muted">Override</td>{d.override.map((p, i) => <td key={i} className="tnum px-2 py-1 text-right text-ink-2">{fp(p)}</td>)}</tr>
              </tbody>
            </table>
          </div>
          {d.history.length > 0 ? (
            <div>
              <h3 className="mb-1 text-[13px] font-semibold">Override history</h3>
              <div className="max-h-56 overflow-auto rounded-lg ring-1 ring-inset ring-line">
                <table className="min-w-full text-[12.5px]">
                  <thead className="sticky top-0 bg-surface-2 text-[11.5px] text-muted"><tr>{["When", "Who", "Quarter", "Was", "Now", "Reason"].map((h) => <th key={h} className="px-2 py-1 text-left font-medium">{h}</th>)}</tr></thead>
                  <tbody>{d.history.map((h, i) => (
                    <tr key={i} className="border-t border-line">
                      <td className="whitespace-nowrap px-2 py-1 text-muted">{fmtTime(h.at)}</td><td className="px-2 py-1">{h.by}</td><td className="tnum px-2 py-1">{h.quarter}</td>
                      <td className="tnum px-2 py-1 text-muted">{h.old == null ? "calculated" : fp(h.old)}</td>
                      <td className="tnum px-2 py-1 font-medium">{h.new == null ? "calculated" : fp(h.new)}</td><td className="px-2 py-1">{h.reason}</td>
                    </tr>))}</tbody>
                </table>
              </div>
            </div>
          ) : d.overrides.length > 0 && (
            <div>
              <h3 className="mb-1 text-[13px] font-semibold">Override prices</h3>
              <ul className="space-y-1 text-[12.5px]">
                {d.overrides.map((o) => <li key={o.quarter}><b className="tnum font-medium">{o.quarter}: {fp(o.price_oc)} {d.oc}</b> <span className="text-muted">· {o.by}, {fmtTime(o.at)}</span> · {o.reason}</li>)}
              </ul>
            </div>
          )}
        </div>
      )}
    </Modal>
  );
}

function PriceChart({ d }: { d: Detail }) {
  const W = 840, H = 200, L = 56, R = 28, T = 12, B = 26;
  const qs = d.quarters;
  const series = [
    { name: "Forecast / actual price", color: "var(--ink)", vals: d.price, width: 2.2 },
    { name: "CPE", color: SOURCE_COLOR.CPE, vals: d.cpe, width: 1.6 },
    { name: "Previous cycle", color: SOURCE_COLOR["Previous cycle"], vals: d.prev, width: 1.6, dash: "4 3" },
  ];
  const all = series.flatMap((s) => s.vals).filter((x): x is number => x != null && x > 0);
  if (!all.length) return <p className="text-[13px] text-muted">No prices to chart.</p>;
  let lo = Math.min(...all), hi = Math.max(...all);
  const pad = (hi - lo || hi || 1) * 0.12; lo = Math.max(0, lo - pad); hi += pad;
  const x = (i: number) => L + (i * (W - L - R)) / Math.max(1, qs.length - 1);
  const y = (val: number) => T + (1 - (val - lo) / (hi - lo)) * (H - T - B);
  const ticks = [0, 0.5, 1].map((t) => lo + t * (hi - lo));
  const nh = d.actualised.length;
  return (
    <figure>
      <svg viewBox={`0 0 ${W} ${H}`} className="w-full" role="img" aria-label="Price by quarter">
        {nh > 0 && nh < qs.length && <rect x={L} y={T} width={x(nh - 1) + (x(nh) - x(nh - 1)) / 2 - L} height={H - T - B} fill="var(--surface-2)" />}
        {ticks.map((t) => <g key={t}><line x1={L} x2={W - R} y1={y(t)} y2={y(t)} stroke="var(--grid)" /><text x={L - 6} y={y(t) + 4} textAnchor="end" fontSize="11" fill="var(--muted)">{fp(t)}</text></g>)}
        {qs.map((q, i) => <text key={q} x={x(i)} y={H - 8} textAnchor="middle" fontSize="11" fill="var(--muted)">{q}</text>)}
        {series.map((s) => {
          const pts = s.vals.map((val, i) => (val != null && val > 0 ? [x(i), y(val)] : null));
          const segs: string[] = []; let cur = "";
          pts.forEach((p) => { if (p) cur += `${cur ? "L" : "M"}${p[0]},${p[1]}`; else if (cur) { segs.push(cur); cur = ""; } });
          if (cur) segs.push(cur);
          return <g key={s.name}>{segs.map((sg, i) => <path key={i} d={sg} fill="none" stroke={s.color} strokeWidth={s.width} strokeDasharray={s.dash} />)}
            {pts.map((p, i) => p && <circle key={i} cx={p[0]} cy={p[1]} r={s.width + 0.8} fill={s.name.startsWith("Forecast") ? SOURCE_COLOR[d.src[i]] : s.color} />)}</g>;
        })}
      </svg>
      <figcaption className="mt-1 flex flex-wrap gap-4 text-[12px] text-muted">
        {series.map((s) => <span key={s.name} className="inline-flex items-center gap-1.5"><svg width="18" height="6"><line x1="0" x2="18" y1="3" y2="3" stroke={s.color} strokeWidth="2" strokeDasharray={s.dash} /></svg>{s.name}</span>)}
        {nh > 0 && <span className="inline-flex items-center gap-1.5"><span className="h-2.5 w-4 rounded-sm bg-surface-2 ring-1 ring-line" />Actualised quarters</span>}
        <span>Dots on the price line are coloured by source.</span>
      </figcaption>
    </figure>
  );
}

interface Check extends Preview { filename: string; read: number; rows: { key: string; quarter: string; price: number | "" }[] }

/** Override prices from a file. Every row is checked first, nothing saved: what would change, the rows in error (with
 *  a report to download). Then the valid prices go into the draft (to review and save as usual), or are saved now. */
function UploadOverrides({ cycle, v, dr, fromExcel, onClose, onSaved }: { cycle: string; v: View | null; dr: DraftApi; fromExcel?: boolean; onClose: () => void; onSaved: () => void }) {
  const { actor, toast } = usePlan();
  const [file, setFile] = useState<File | null>(null);
  const [res, setRes] = useState<Check | null>(null);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const ref = useRef<HTMLInputElement>(null);
  const check = async (picked?: File) => {
    const fl = picked ?? file;
    if (!fl) return;
    setBusy(true); setRes(null);
    const fd = new FormData(); fd.append("file", fl);
    try { setRes(await getJson<Check>(`/api/cockpit/${encodeURIComponent(cycle)}/upload/check`, { method: "POST", body: fd })); }
    catch (e) { toast("error", (e as Error).message); } finally { setBusy(false); }
  };
  const toDraft = () => {
    if (!res) return;
    dr.apply((d) => { const n = { ...d }; for (const r of res.rows) n[`${r.key}|${r.quarter}`] = r.price === "" ? "" : String(r.price); return n; });
    toast("ok", `${n0(res.rows.length)} price${res.rows.length === 1 ? "" : "s"} from ${res.filename} added to your draft. Review & save when ready.`);
    onClose();
  };
  const saveNow = async () => {
    if (!res || !reason.trim()) return;
    setBusy(true);
    try {
      const r = await getJson<{ changed: number }>(`/api/cockpit/${encodeURIComponent(cycle)}/overrides`, {
        method: "POST", headers: { "Content-Type": "application/json", "X-User": actor.user, "X-Buyer": actor.buyer ?? "" },
        body: JSON.stringify({ rows: res.rows.map((x) => ({ ...x, price: String(x.price) })), reason: `${reason.trim()} (file ${res.filename})` }),
      });
      toast("ok", `${r.changed} override price${r.changed === 1 ? "" : "s"} saved from ${res.filename}.`);
      onSaved();
    } catch (e) { toast("error", (e as Error).message); } finally { setBusy(false); }
  };
  const report = () => {
    if (!res) return;
    const esc = (x: unknown) => { const t = String(x ?? ""); return /[",\n;]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t; };
    const lines = ["Row in file,5 Key,Quarter,Value,Problem", ...res.errors.map((e) => [e.row, e.key, e.quarter, e.value, e.problem].map(esc).join(","))];
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob(["﻿" + lines.join("\r\n")], { type: "text/csv" }));
    a.download = `override-errors-${cycle}-${(res.filename || "file").replace(/\.[^.]+$/, "")}.csv`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  };
  const exA = v?.forecast[0] ?? "FY27-Q1";
  const t = res?.totals;
  return (
    <Modal wide={res ? "xl" : undefined} title={`${fromExcel ? "Bring back from Excel" : "Upload override prices"} · ${cycle}`} onClose={onClose}
      footer={!res ? <><Button onClick={onClose}>Cancel</Button><Button variant="primary" icon={<FileUp className="size-4" />} onClick={() => check()} disabled={!file || busy}>{busy ? "Checking…" : "Check file"}</Button></>
        : <div className="flex w-full flex-wrap items-center gap-2">
          <Button onClick={() => { setRes(null); setFile(null); }}>Choose another file</Button>
          <span className="flex-1" />
          <Button variant={res.error_count ? "primary" : undefined} icon={<Layers className="size-4" />} onClick={toDraft} disabled={!res.rows.length}>Add {n0(res.rows.length)} valid price{res.rows.length === 1 ? "" : "s"} to my draft</Button>
          {!res.error_count && <>
            <input className={cx(inputCls, "w-[260px]")} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Reason (required) to save now" aria-label="Reason" />
            <Button variant="primary" icon={<Save className="size-4" />} onClick={saveNow} disabled={busy || !reason.trim() || !res.rows.length}>{busy ? "Saving…" : "Save now"}</Button>
          </>}
        </div>}>
      {!res ? (
        <div className="space-y-3 text-[13.5px] text-ink-2">
          {fromExcel ? <>
            <p>Pick the workbook from <b>Edit in Excel</b> after you saved it (usually in your Downloads folder). The changed <i>Override price</i> cells are checked and you see what they would change before they go into your draft.</p>
            <ul className="list-disc space-y-1 pl-5 text-[13px]">
              <li>An empty cell changes nothing. Write <b>remove</b> to take an override off (back to the calculated price).</li>
              <li>Prices are saved here (Review &amp; save, with a reason), not in the file.</li>
            </ul>
          </> : <>
          <p>Excel, CSV or tab-delimited text; decimal comma or dot. The easiest is the <b>override template</b> (Download menu): one row per key and quarter with today's price; fill in <i>Override price</i>.</p>
          <ul className="list-disc space-y-1 pl-5 text-[13px]">
            <li>Also read: the grid download with its <i>Override price</i> columns filled in, or any file with the columns <span className="font-mono text-[12px]">5 Key · Quarter · Override price</span> (quarter as {exA} or Q{exA.slice(-1)} FY{exA.slice(2, 4)}).</li>
            <li>An empty cell changes nothing. Write <b>remove</b> to take an override off (back to the calculated price).</li>
          </ul>
          <p className="text-[12.5px] text-muted">The file is checked first and nothing is saved: you see what would change and any rows in error, with a report to download.</p>
          </>}
          <div className="flex items-center gap-2">
            <input ref={ref} type="file" accept=".xlsx,.xlsm,.csv,.txt,.tsv" className="hidden" onChange={(e) => { const fl = e.target.files?.[0] ?? null; setFile(fl); if (fl && fromExcel) void check(fl); }} />
            <Button icon={<FileUp className="size-4" />} onClick={() => ref.current?.click()}>Choose file</Button>
            <span className="truncate text-[13px]">{file?.name ?? "No file chosen"}</span>
          </div>
        </div>
      ) : (
        <div className="space-y-4 text-[13px] text-ink-2">
          <div className="grid gap-2 sm:grid-cols-3 lg:grid-cols-6">
            {([
              ["Rows with a price", n0(res.read), res.filename],
              ["Would change", n0(res.changes), `${n0(res.keys_changed)} key${res.keys_changed === 1 ? "" : "s"}`],
              ["Same as saved", n0(res.unchanged), "ignored"],
              ["In error", n0(res.error_count), res.error_count ? "not loaded" : "none"],
              ["Forecast spend", t ? eurS(t.spend_after - t.spend_before) : "–", t ? `${eur(t.spend_before)} → ${eur(t.spend_after)}` : ""],
              ["Later quarters that follow", n0(res.downstream), "carry the new price"],
            ] as const).map(([a, b, c], i) => (
              <div key={a} className={cx("rounded-xl px-3 py-2 ring-1 ring-inset", i === 3 && res.error_count ? "bg-adv-soft ring-adv/30" : "bg-surface-2 ring-line")}>
                <div className="text-[11.5px] text-muted">{a}</div><div className={cx("tnum text-[17px] font-semibold", i === 3 && res.error_count ? "text-adv-text" : "text-ink")}>{b}</div><div className="truncate text-[11.5px] text-muted">{c}</div>
              </div>
            ))}
          </div>
          {res.error_count > 0 && (
            <div className="rounded-xl ring-1 ring-inset ring-adv/30">
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-adv/20 bg-adv-soft px-3 py-2 text-adv-text">
                <b className="font-semibold">{n0(res.error_count)} row{res.error_count === 1 ? "" : "s"} in error</b>
                <Button icon={<Download className="size-4" />} onClick={report}>Download error report</Button>
              </div>
              <div className="max-h-48 overflow-auto">
                <table className="min-w-full text-[12.5px]">
                  <thead className="sticky top-0 bg-surface text-[11.5px] text-muted"><tr>{["Row", "5 Key", "Quarter", "Value", "Problem"].map((h) => <th key={h} className="px-3 py-1.5 text-left font-medium">{h}</th>)}</tr></thead>
                  <tbody>{res.errors.slice(0, 100).map((e, i) => (
                    <tr key={i} className="border-t border-line"><td className="tnum px-3 py-1">{e.row}</td><td className="px-3 py-1 font-mono text-[11.5px]">{e.key}</td><td className="tnum px-3 py-1">{e.quarter}</td><td className="px-3 py-1">{e.value}</td><td className="px-3 py-1">{e.problem}</td></tr>
                  ))}</tbody>
                </table>
              </div>
              {res.error_count > 100 && <p className="px-3 py-1.5 text-[12px] text-muted">The first 100 are shown; the report has all {n0(res.error_count)}.</p>}
            </div>
          )}
          {res.changes > 0 ? <ChangeTable pv={res} /> : <p className="text-muted">Nothing in this file changes a price.</p>}
          <p className="text-[12px] text-muted">{res.error_count ? "Fix the rows in error and check the file again, or add the valid prices to your draft and fix the rest in the grid." : "Add the prices to your draft to look at them in the grid first, or save them now with a reason."} Either way every saved price keeps its reason and goes to the audit log.</p>
        </div>
      )}
    </Modal>
  );
}

/** Downloads: the grid (one row per key) or the override template (one row per key and quarter), for the keys in the
 *  current filters or for every key. */
function CockpitDownload({ cycle, f, shown }: { cycle: string; f: Filt; shown: number }) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => { if (!box.current?.contains(e.target as Node)) setOpen(false); };
    addEventListener("mousedown", close);
    return () => removeEventListener("mousedown", close);
  }, [open]);
  const base = `/api/download/cockpit/${encodeURIComponent(cycle)}`;
  const everything = query({ ...EMPTY, qoq: f.qoq, coc: f.coc, sort: f.sort });
  const filtered = Object.entries(f).some(([k, x]) => x && !["sort", "qoq", "coc"].includes(k));
  const item = (href: string, label: string, sub?: string) => (
    <a role="menuitem" href={href} download onClick={() => setOpen(false)} className="block px-3 py-1.5 text-[13px] hover:bg-surface-2">{label}{sub && <span className="ml-1 text-muted">{sub}</span>}</a>
  );
  const group = (title: string, path: string, csv: boolean) => (
    <div className="py-1">
      <div className="px-3 pb-0.5 pt-1 text-[11px] font-semibold uppercase tracking-[0.04em] text-muted">{title}</div>
      {filtered && item(`${base}${path}?${query(f)}&format=xlsx`, "Keys in the current filters", `(${n0(shown)}) · Excel`)}
      {filtered && csv && item(`${base}${path}?${query(f)}&format=csv`, "Keys in the current filters", `(${n0(shown)}) · CSV`)}
      {item(`${base}${path}?${everything}&format=xlsx`, "All keys", `${filtered ? "" : `(${n0(shown)}) `}· Excel`)}
      {csv && item(`${base}${path}?${everything}&format=csv`, "All keys", `${filtered ? "" : `(${n0(shown)}) `}· CSV`)}
    </div>
  );
  return (
    <div ref={box} className="relative inline-block">
      <button type="button" onClick={() => setOpen((o) => !o)} aria-expanded={open} aria-haspopup="menu"
        className="inline-flex h-9 items-center gap-1.5 rounded-[9px] border border-line-strong bg-surface px-3 text-[13px] font-medium hover:bg-surface-2">
        <Download className="size-4" />Download<ChevronDown className="size-3.5 text-muted" />
      </button>
      {open && (
        <div role="menu" className="absolute right-0 z-40 mt-1 w-[300px] divide-y divide-line overflow-hidden rounded-[10px] border border-line bg-surface shadow-lg">
          {group("Grid: one row per key", "", true)}
          {group("Override template: key × quarter, to fill in", "/template", true)}
        </div>
      )}
    </div>
  );
}

/** Side panel for the selected forecast cell: where its price comes from, traced to the original source, and how the
 *  price order was applied. Follows the selection while open. */
function PriceTrace({ v, cycle, r, ci, dr, pv, onClose }: { v: View; cycle: string; r: Row | null; ci: number; dr: DraftApi; pv: Preview | null; onClose: () => void }) {
  const [det, setDet] = useState<Detail | null>(null);
  const nh = v.actualised.length;
  useEffect(() => {
    setDet(null);
    if (!r || !r.override.some((x) => x != null)) return;
    let live = true;
    getJson<Detail>(`/api/cockpit/${encodeURIComponent(cycle)}/key?key=${encodeURIComponent(r.key)}`).then((d) => live && setDet(d)).catch(() => {});
    return () => { live = false; };
  }, [cycle, r]);
  const pk = r ? pv?.keys.find((k) => k.key === r.key) : undefined;
  const cells = r ? v.forecast.map((q, j) => cellView(r, nh, j, q, dr.draft, pk)) : [];
  const q = v.forecast[ci];
  const i = nh + ci;
  const c = cells[ci];
  // walk back over carried quarters to the quarter the price came from
  let j = ci;
  const chain: number[] = [];
  while (c && j > 0 && cells[j].src === "Previous quarter") { chain.push(j); j--; }
  const root = cells[j];
  const rootQ = v.forecast[j];
  const o = r?.origin[nh + j];
  const isDraft = (x: number) => r ? dr.draft[`${r.key}|${v.forecast[x]}`] !== undefined && dr.draft[`${r.key}|${v.forecast[x]}`] !== "" : false;
  const saved = det?.overrides.find((x) => x.quarter === rootQ);
  const describe = (): React.ReactNode => {
    if (!root || !r) return null;
    switch (root.src) {
      case "Override": return isDraft(j) ? <>Your <b>unsaved override</b> for {rootQ}.</> :
        <>Override for {rootQ}{saved ? <> by <b>{saved.by}</b>, {fmtTime(saved.at)}: “{saved.reason}”</> : " (loading who and why…)"}.</>;
      case "CPE": return <>The <b>CPE price</b> loaded for {cycle}, quarter {rootQ}.</>;
      case "Previous cycle": return <>The <b>{v.previous_cycle}</b> forecast price for {rootQ}{o?.[0] === "Snapshot" ? <>, from the loaded <b>previous cycle snapshot</b></> : ""}.{o && o[2] !== cycle && o[0] !== "Previous cycle" && o[0] !== "Snapshot" && <> In {o[2]} that price came from {o[0] === "Actual" ? <>the actual price of <b>{o[1]}</b></> : <>its <b>{o[0]}</b> for <b>{o[1]}</b></>}.</>}</>;
      case "Last actual": return <>The <b>latest actual price</b>{r.latest_q ? <>, quarter <b>{r.latest_q}</b></> : ""}, carried into the first forecast quarter.</>;
      case "Missing": return <>No override, CPE, previous-cycle or actual price for this key{ci > 0 ? " up to this quarter" : ""}.</>;
      default: return <>{root.src}</>;
    }
  };
  const before = ci === 0 ? r?.latest_actual ?? 0 : cells[ci - 1]?.price ?? 0;
  const ovr = r ? (dr.draft[`${r.key}|${q}`] !== undefined ? (dr.draft[`${r.key}|${q}`] === "" ? null : Number(dr.draft[`${r.key}|${q}`])) : r.override[i]) : null;
  const steps: { name: string; val: number | null; none: string }[] = r ? [
    { name: "Override", val: ovr ?? null, none: "none" },
    { name: "CPE", val: r.cpe[i] || null, none: "none loaded for this quarter" },
    { name: "Previous cycle", val: r.prev[i] || null, none: v.previous_cycle ? `no price in ${v.previous_cycle}` : "no earlier cycle loaded" },
    ci === 0 ? { name: "Last actual", val: r.latest_actual || null, none: "no actual price" } : { name: "Previous quarter", val: before || null, none: `${v.forecast[ci - 1]} has no price` },
  ] : [];
  const used = steps.findIndex((s) => s.val != null);
  const vol = r?.vol[i] ?? null, rate = r?.rate[i] ?? 0;
  const qoq = c ? rel(c.price, before) : null, coc = c && r ? rel(c.price, r.prev[i] ?? 0) : null;
  return (
    <aside className="anim-fade fixed inset-y-0 right-0 z-40 flex w-[400px] max-w-[92vw] flex-col border-l border-line bg-surface shadow-pop" aria-label="Price trace">
      <div className="flex items-start justify-between gap-3 border-b border-line px-5 py-4">
        <div className="min-w-0">
          <div className="text-[12px] font-medium text-muted">Price trace</div>
          {r && c ? <><div className="truncate font-mono text-[14px] font-semibold">{r.key}</div><div className="truncate text-[12px] text-muted">{r.description}</div></> : <div className="text-[14px] text-ink-2">Select a forecast cell in the grid.</div>}
        </div>
        <button onClick={onClose} aria-label="Close price trace" className="grid size-8 shrink-0 place-items-center rounded-lg text-muted hover:bg-surface-2 hover:text-ink"><X className="size-5" /></button>
      </div>
      {r && c && (
        <div className="flex-1 space-y-5 overflow-y-auto px-5 py-4 text-[13px] text-ink-2">
          <div className="flex items-baseline justify-between">
            <span className="text-muted">{q}</span>
            <span className="tnum text-[22px] font-semibold text-ink">{c.price ? fp(c.price) : "Missing"} <span className="text-[12px] font-normal text-muted">{r.oc} / {r.uom}</span></span>
          </div>
          <section>
            <h3 className="mb-1.5 text-[12px] font-semibold uppercase tracking-[0.04em] text-muted">Where it comes from</h3>
            <div className="flex items-center gap-2 font-medium text-ink"><span className="size-2.5 rounded-full" style={{ background: SOURCE_COLOR[c.src] ?? "#94a3b8" }} />{c.src}{isDraft(ci) && <span className="rounded bg-focus/15 px-1.5 text-[11px] text-focus">unsaved</span>}</div>
            {chain.length > 0 && (
              <ol className="mt-2 space-y-1 border-l-2 border-line pl-3">
                {chain.map((x) => <li key={x} className="text-[12.5px]"><span className="tnum">{v.forecast[x]}</span>: carried from <span className="tnum">{v.forecast[x - 1]}</span></li>)}
                <li className="text-[12.5px]"><span className="tnum font-medium">{rootQ}</span>: <span className="inline-flex items-center gap-1"><span className="size-1.5 rounded-full" style={{ background: SOURCE_COLOR[root.src] ?? "#94a3b8" }} />{root.src}</span></li>
              </ol>
            )}
            <p className="mt-2 leading-snug">{describe()}</p>
          </section>
          <section>
            <h3 className="mb-1.5 text-[12px] font-semibold uppercase tracking-[0.04em] text-muted">How the price was chosen</h3>
            <p className="mb-2 text-[12px] text-muted">The first of these that has a price is used.</p>
            <ol className="space-y-1">
              {steps.map((s, k) => (
                <li key={s.name} className={cx("flex items-center gap-2 rounded-lg px-2.5 py-1.5", k === used ? "bg-surface-2 font-medium text-ink ring-1 ring-inset ring-line" : k > used && used >= 0 ? "opacity-50" : "")}>
                  <span className="tnum w-4 text-muted">{k + 1}</span>
                  <span className="size-1.5 rounded-full" style={{ background: SOURCE_COLOR[s.name] }} />
                  <span className="flex-1">{s.name}</span>
                  <span className="tnum text-right text-[12.5px]">{s.val != null ? fp(s.val) : <span className="text-muted">{s.none}</span>}</span>
                  {k === used && <Check className="size-4 text-fav-text" aria-label="Used" />}
                </li>
              ))}
              {used < 0 && <li className="flex items-center gap-2 rounded-lg bg-adv-soft px-2.5 py-1.5 font-medium text-adv-text"><span className="w-4" />Missing: none of the above</li>}
            </ol>
          </section>
          <section>
            <h3 className="mb-1.5 text-[12px] font-semibold uppercase tracking-[0.04em] text-muted">This quarter</h3>
            <dl className="grid grid-cols-2 gap-x-4 gap-y-1.5">
              {([
                ["Against the quarter before", qoq == null ? "N/A" : `${fpct(qoq)} (${ci === 0 ? `last actual${r.latest_q ? ` ${r.latest_q}` : ""}` : v.forecast[ci - 1]}: ${before ? fp(before) : "–"})`],
                ["Against the previous cycle", !v.previous_cycle ? "N/A: no earlier cycle loaded" : coc == null ? `N/A: no ${v.previous_cycle} price` : `${fpct(coc)} (${v.previous_cycle}: ${fp(r.prev[i])})`],
                ["Forecast volume", vol == null ? "No volume loaded" : `${n0(Math.round(vol))} ${r.uom}`],
                ["OC → EUR rate", rate ? rate.toLocaleString("en-GB", { maximumFractionDigits: 4 }) : "No rate"],
                ["Forecast spend", vol && rate && c.price ? eur(c.price * vol * rate) : "–"],
                ["Without override", r.calc[i] ? fp(r.calc[i]) : "–"],
              ] as const).map(([a, b]) => <div key={a} className="contents"><dt className="text-muted">{a}</dt><dd className="tnum text-right text-ink">{b}</dd></div>)}
            </dl>
          </section>
          <p className="text-[11.5px] text-muted">Use the arrow keys to move through the grid; this panel follows the selected cell.</p>
        </div>
      )}
    </aside>
  );
}

/** Per key and forecast quarter: the saved price struck through and the new one; later quarters that follow marked. */
function ChangeTable({ pv }: { pv: Preview }) {
  return (
    <div className="max-h-[46vh] overflow-auto rounded-xl ring-1 ring-inset ring-line">
      <table className="min-w-full border-separate border-spacing-0 text-[12.5px]">
        <thead className="sticky top-0 z-10 bg-surface-2 text-[11.5px] text-muted">
          <tr>
            <th className="border-b border-line px-3 py-2 text-left font-medium">5 Key</th>
            {pv.forecast.map((q) => <th key={q} className="border-b border-line px-2 py-2 text-right font-medium">{q}</th>)}
            <th className="border-b border-l border-line px-2 py-2 text-right font-medium">Spend Δ €</th>
          </tr>
        </thead>
        <tbody>
          {pv.keys.map((k) => {
            const ds = k.spend_after - k.spend_before;
            return (
              <tr key={k.key}>
                <td className="max-w-[260px] border-b border-line px-3 py-1.5"><div className="truncate font-mono text-[12px] font-medium">{k.key}</div><div className="truncate text-[11.5px] text-muted">{k.description} · {k.oc}</div></td>
                {pv.forecast.map((q, i) => {
                  const moved = k.edited[i] || k.downstream[i];
                  return (
                    <td key={q} className={cx("border-b border-line px-2 py-1.5 text-right", k.edited[i] && "bg-focus/10")}
                      title={k.edited[i] ? "Changed by you" : k.downstream[i] ? "Follows the changed quarter before it" : "No change"}>
                      {moved ? <>
                        <div className="tnum text-[11px] text-muted line-through">{fpf(k.before[i])}</div>
                        <div className={cx("tnum font-semibold", k.downstream[i] && "italic text-focus")}>{k.downstream[i] && <CornerDownRight className="mr-0.5 inline size-3" />}{fpf(k.after[i])}</div>
                        {(k.vol[i] ?? 0) > 0 && <div className="tnum text-[10.5px] text-muted">{eurS(k.spend_q_after[i] - k.spend_q_before[i])}</div>}
                      </> : <span className="tnum text-muted">{fpf(k.after[i])}</span>}
                    </td>
                  );
                })}
                <td className={cx("tnum border-b border-l border-line px-2 py-1.5 text-right font-semibold", ds > 0 ? "text-adv-text" : ds < 0 ? "text-fav-text" : "text-muted")}>{k.no_volume ? <span className="font-normal text-muted">no demand</span> : eurS(ds)}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
