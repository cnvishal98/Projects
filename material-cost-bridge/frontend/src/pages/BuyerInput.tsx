import { ArrowRight, ChevronDown, ChevronLeft, ChevronRight, FileUp, RotateCcw, Save, Search, X } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { DownloadMenu, fmtTime, inputCls, Modal, PageTitle } from "../components/plan-ui";
import { Button, cx } from "../components/ui";
import { plan } from "../lib/data";
import { takeInputFocus } from "../lib/intent";
import { usePlan } from "../lib/planCtx";

/** Buyer input at 5 Key level (the Buyer's Cockpit): every key of the loaded 5 Key master, its price per quarter and
 *  where that price comes from, exceptions to look at, and override prices typed in the grid or loaded from a file.
 *  Calculated in the backend (app/cockpit.py) and read a page at a time. */

interface Kpi { name: string; lines: number; spend_4q: number }
interface Row {
  key: string; gli_code: string; description: string; site_code: string; site: string; country: string; supplier: string; buyer: string;
  network: string; pt: string; pc: string; uom: string; incoterm_code: string; oc: string; gli_classification: string;
  tier: string; status: string; spend_4q: number; volume_4q: number; latest_actual: number;
  price: number[]; src: string[]; cpe: number[]; prev: number[]; override: (number | null)[]; flags: string[];
}
interface View {
  cycle: string; previous_cycle: string | null; previous_used: boolean; quarters: string[]; actualised: string[]; forecast: string[];
  kpis: Kpi[]; source_mix: Record<string, number>; total: number; offset: number; rows: Row[]; options: Record<string, string[]>;
  precedence: { source: string; rule: string }[]; limits: { qoq: number; coc: number }; editable: boolean; why: string;
}
interface Detail extends Row { quarters: string[]; actualised: string[]; forecast: string[]; actuals_all: Record<string, number>; overrides: { quarter: string; price_oc: number; reason: string; by: string; at: string }[] }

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
  qoq: { label: "QoQ", cls: "bg-warn-soft text-warn-text" },
  coc: { label: "CoC", cls: "bg-warn-soft text-warn-text" },
  override: { label: "Override", cls: "bg-surface-3 text-ink-2" },
};
// a KPI row picks these grid filters
const KPI_FILTER: Record<string, Partial<Filt>> = {
  "Total lines": {}, "New lines": { status: "new" }, "Existing lines": { status: "existing" }, "Top lines": { tier: "Top" },
  "Tail lines": { tier: "Tail" }, "QoQ exception": { exception: "qoq" }, "CoC exception": { exception: "coc" },
  "Missing price": { exception: "missing" }, Overridden: { exception: "override" },
};
interface Filt { q: string; exception: string; source: string; tier: string; status: string; sort: string; qoq: string; coc: string; [k: string]: string }
const EMPTY: Filt = { q: "", exception: "", source: "", tier: "", status: "", sort: "spend", qoq: "10", coc: "10" };

const fp = (v: number | null | undefined) => {
  if (v == null || v === 0) return "–";
  const d = Math.abs(v) < 1 ? 4 : 2;
  return v.toLocaleString("en-GB", { minimumFractionDigits: d, maximumFractionDigits: d });
};
const eur = (v: number) => (Math.abs(v) >= 1e6 ? `€${(v / 1e6).toLocaleString("en-GB", { maximumFractionDigits: 1 })}m` : Math.abs(v) >= 1e3 ? `€${(v / 1e3).toLocaleString("en-GB", { maximumFractionDigits: 0 })}k` : `€${v.toFixed(0)}`);
const n0 = (v: number) => v.toLocaleString("en-GB");
const pct = (a: number, b: number) => (a && b ? `${a / b - 1 >= 0 ? "+" : ""}${((a / b - 1) * 100).toFixed(1)}%` : "");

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
  const [f, setF] = useState<Filt>(() => ({ ...EMPTY, exception: focus?.exception ?? "", q: focus?.q ?? "" }));
  const [qText, setQText] = useState(focus?.q ?? "");
  const [offset, setOffset] = useState(0);
  const [v, setV] = useState<View | null>(null);
  const [loading, setLoading] = useState(false);
  const [edits, setEdits] = useState<Record<string, string>>({});
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [detail, setDetail] = useState<string | null>(null);
  const [upload, setUpload] = useState(false);
  const [tick, setTick] = useState(0);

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
    getJson<View>(`/api/cockpit/${encodeURIComponent(cycle)}?${query(f)}&offset=${offset}&limit=${PAGE}`)
      .then(setV).catch((e: Error) => toast("error", e.message)).finally(() => setLoading(false));
  }, [cycle, f, offset, tick, toast]);

  const pick = (patch: Partial<Filt>) => { setF((s) => ({ ...s, ...patch }) as Filt); setOffset(0); };
  const dirty = Object.keys(edits).length;

  const save = async () => {
    if (!reason.trim()) { toast("error", "Write a reason for these changes first."); document.getElementById("bi-reason")?.focus(); return; }
    setBusy(true);
    try {
      const rows = Object.entries(edits).map(([k, price]) => { const [key, quarter] = k.split("|"); return { key, quarter, price }; });
      const r = await getJson<{ changed: number }>(`/api/cockpit/${encodeURIComponent(cycle)}/overrides`, {
        method: "POST", headers: { "Content-Type": "application/json", "X-User": actor.user }, body: JSON.stringify({ rows, reason }),
      });
      toast("ok", `${r.changed} override price${r.changed === 1 ? "" : "s"} saved. They are in the audit log.`);
      setEdits({}); setTick((t) => t + 1);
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

  return (
    <>
      <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <h1 className="text-[20px] font-semibold leading-tight tracking-[-0.02em]">Buyer input</h1>
          <p className="text-[13px] text-ink-2">Check each 5 Key's forecast price and correct it with an override. Every change needs a reason and goes to the audit log.</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <label className="flex items-center gap-2 text-[13px]"><span className="text-muted">Cycle</span>
            <select value={cycle} onChange={(e) => { setCycle(e.target.value); setEdits({}); setOffset(0); }} aria-label="Cycle"
              className="h-9 cursor-pointer rounded-[9px] border border-line-strong bg-surface px-2.5 text-[13px] font-medium shadow-card">
              {(cycles ?? []).map((c) => <option key={c.cycle} value={c.cycle}>{c.cycle}{c.editable ? "" : " · locked"}</option>)}
            </select></label>
          <DownloadMenu url={`/api/download/cockpit/${encodeURIComponent(cycle)}?${v ? query(f) : ""}`} />
          <Button icon={<FileUp className="size-4" />} onClick={() => setUpload(true)} disabled={!editable}>Upload overrides</Button>
        </div>
      </div>

      {cyc && !cyc.editable && <div className="mb-3 rounded-xl bg-surface-2 px-4 py-2 text-[13px] text-ink-2 ring-1 ring-inset ring-line">{cyc.why}</div>}

      {!v ? <div className="skeleton h-96" /> : (
        <>
          <Summary v={v} f={f} onKpi={(name) => pick({ exception: "", tier: "", status: "", ...KPI_FILTER[name] })}
            onSource={(src) => pick({ source: f.source === src ? "" : src })} />
          <Methodology v={v} f={f} pick={pick} />
          <Filters v={v} f={f} qText={qText} setQText={setQText} pick={pick} onClear={() => { setF(EMPTY); setQText(""); setOffset(0); }} />

          <section className="card overflow-hidden">
            <div className="flex flex-wrap items-center gap-3 border-b border-line px-4 py-2">
              <div className="mr-auto text-[12.5px] text-ink-2">
                <b className="font-semibold text-ink">{n0(v.total)}</b> of {n0(v.kpis[0].lines)} keys{loading && <span className="ml-2 text-muted">updating…</span>}
                <span className="ml-3 text-muted">Prices in each key's own currency. Type in a forecast cell to override it; clear it to go back to the calculated price. Hover a cell for its source.</span>
              </div>
              <label className="flex items-center gap-2 text-[12.5px] text-muted">Sort
                <select value={f.sort} onChange={(e) => pick({ sort: e.target.value })} className="h-8 rounded-md border border-line-strong bg-surface px-2 text-[12.5px] text-ink">
                  <option value="spend">Spend, largest first</option><option value="exceptions">Most exceptions first</option><option value="key">5 Key</option>
                </select></label>
              <span className="flex items-center gap-1 text-[12.5px] text-muted">
                <span className="tnum">{v.total ? `${n0(offset + 1)}–${n0(Math.min(offset + PAGE, v.total))}` : "0"}</span>
                <Button variant="ghost" title="Previous page" icon={<ChevronLeft className="size-4" />} disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - PAGE))} />
                <Button variant="ghost" title="Next page" icon={<ChevronRight className="size-4" />} disabled={offset + PAGE >= v.total} onClick={() => setOffset(offset + PAGE)} />
              </span>
            </div>
            <Grid v={v} edits={edits} setEdits={setEdits} editable={editable} onOpen={setDetail} />
            {!v.total && <p className="px-4 py-6 text-center text-[13px] text-muted">No keys match these filters.</p>}
          </section>
        </>
      )}

      {dirty > 0 && (
        <div className="sticky bottom-4 z-30 mt-4 flex flex-wrap items-center gap-3 rounded-2xl border border-line bg-surface px-4 py-3 shadow-pop">
          <span className="text-[13px] font-medium">{dirty} unsaved override{dirty === 1 ? "" : "s"}</span>
          <input id="bi-reason" className={cx(inputCls, "min-w-[240px] flex-1")} value={reason} onChange={(e) => setReason(e.target.value)}
            placeholder="Reason (required), e.g. Supplier letter of 12 Nov: +4% from Q1" />
          <Button icon={<RotateCcw className="size-4" />} onClick={() => setEdits({})} disabled={busy}>Undo all</Button>
          <Button variant="primary" icon={<Save className="size-4" />} onClick={save} disabled={busy || !editable}>{busy ? "Saving…" : "Save"}</Button>
        </div>
      )}

      {detail && v && <KeyDetail cycle={cycle} k={detail} onClose={() => setDetail(null)} />}
      {upload && <UploadOverrides cycle={cycle} v={v} onClose={() => setUpload(false)} onDone={() => { setUpload(false); setTick((t) => t + 1); }} />}
    </>
  );
}

/** One compact strip: line counts and exceptions (click to filter) and where the forecast prices come from. */
function Summary({ v, f, onKpi, onSource }: { v: View; f: Filt; onKpi: (name: string) => void; onSource: (s: string) => void }) {
  const active = (name: string) => {
    const want = KPI_FILTER[name];
    return (["exception", "tier", "status"] as const).every((k) => (want[k] ?? "") === f[k]);
  };
  const total = Object.values(v.source_mix).reduce((a, b) => a + b, 0) || 1;
  const tile = (k: Kpi, review: boolean) => {
    const warn = review && k.lines > 0 && k.name !== "Overridden";
    return (
      <button key={k.name} onClick={() => onKpi(k.name)} aria-pressed={active(k.name)}
        title={`${k.name}: ${n0(k.lines)} lines · ${eur(k.spend_4q)} actual spend, last 4 quarters`}
        className={cx("flex flex-col items-start rounded-lg px-2 py-1 text-left ring-1 ring-inset transition-colors",
          active(k.name) ? "bg-ink text-surface ring-ink" : "ring-line hover:bg-surface-2")}>
        <span className={cx("whitespace-nowrap text-[10.5px] leading-tight", active(k.name) ? "text-surface/80" : "text-muted")}>{k.name}</span>
        <span className="flex items-baseline gap-1.5">
          <span className={cx("tnum text-[15px] font-semibold leading-tight", !active(k.name) && warn && (k.name === "Missing price" ? "text-adv-text" : "text-warn-text"))}>{n0(k.lines)}</span>
          <span className={cx("tnum text-[11px]", active(k.name) ? "text-surface/80" : "text-muted")}>{eur(k.spend_4q)}</span>
        </span>
      </button>
    );
  };
  return (
    <section className="card mb-3 flex flex-wrap items-stretch gap-x-3 gap-y-2 px-3 py-2">
      <div className="flex flex-wrap gap-1" aria-label="Lines">{v.kpis.slice(0, 5).map((k) => tile(k, false))}</div>
      <div className="hidden w-px bg-line lg:block" />
      <div className="flex flex-wrap gap-1" aria-label="To review">{v.kpis.slice(5).map((k) => tile(k, true))}</div>
      <div className="hidden w-px bg-line xl:block" />
      <div className="flex min-w-[230px] flex-1 flex-col justify-center gap-1">
        <div className="flex items-baseline justify-between gap-2 text-[11px] text-muted">
          <span className="truncate">Price source · {v.forecast[0]}–{v.forecast.at(-1)}</span>
          <span className="tnum">{n0(total)} prices</span>
        </div>
        <div className="flex h-2 overflow-hidden rounded-full bg-surface-3" role="img" aria-label="Price sources">
          {Object.entries(v.source_mix).filter(([, n]) => n > 0).map(([src, n]) => <div key={src} style={{ width: `${(n / total) * 100}%`, background: SOURCE_COLOR[src] }} title={`${src}: ${n0(n)}`} className="border-r border-surface last:border-0" />)}
        </div>
        <div className="flex flex-wrap gap-x-2.5 gap-y-1">
          {Object.entries(v.source_mix).map(([src, n]) => (
            <button key={src} onClick={() => onSource(src)} disabled={!n} aria-pressed={f.source === src}
              className={cx("inline-flex items-center gap-1 rounded px-1 text-[11.5px] disabled:opacity-40", f.source === src ? "bg-ink text-surface" : "hover:bg-surface-2")}>
              <span className="size-2 rounded-full" style={{ background: SOURCE_COLOR[src] }} />{src}<span className={cx("tnum", f.source === src ? "" : "text-muted")}>{((n / total) * 100).toFixed(0)}%</span>
            </button>
          ))}
        </div>
      </div>
    </section>
  );
}

/** How a forecast price is chosen, the exception definitions and limits: folded away unless opened (remembered). */
function Methodology({ v, f, pick }: { v: View; f: Filt; pick: (p: Partial<Filt>) => void }) {
  const [open, setOpen] = useState(() => { try { return localStorage.getItem("mcb-bi-method") === "1"; } catch { return false; } });
  const toggle = () => setOpen((o) => { try { localStorage.setItem("mcb-bi-method", o ? "0" : "1"); } catch { /* ignore */ } return !o; });
  const lim = "h-7 w-14 rounded-md border border-line-strong bg-surface px-1.5 text-right text-[12.5px] tnum";
  return (
    <section className="card mb-3">
      <button onClick={toggle} aria-expanded={open} className="flex w-full items-center gap-2 px-4 py-2 text-left">
        <ChevronDown className={cx("size-4 text-muted transition-transform", !open && "-rotate-90")} />
        <span className="text-[13px] font-semibold">Forecast methodology</span>
        {!open && (
          <span className="flex min-w-0 flex-wrap items-center gap-x-1.5 text-[12px] text-muted">
            {v.precedence.map((p, i) => <span key={p.source} className="inline-flex items-center gap-1">{i > 0 && <ArrowRight className="size-3" />}<span className="size-1.5 rounded-full" style={{ background: SOURCE_COLOR[p.source] }} />{p.source}</span>)}
            <span className="ml-2">· QoQ limit {f.qoq}% · CoC limit {f.coc}%</span>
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
          <div className="mt-3 flex flex-wrap items-center gap-x-5 gap-y-2 text-[12px] text-ink-2">
            <label className="flex items-center gap-1.5"><b className="font-medium">QoQ exception</b>: price moves more than
              <input inputMode="decimal" aria-label="QoQ limit %" value={f.qoq} onChange={(e) => pick({ qoq: e.target.value })} className={lim} />% against the quarter before</label>
            <label className="flex items-center gap-1.5"><b className="font-medium">CoC exception</b>: more than
              <input inputMode="decimal" aria-label="CoC limit %" value={f.coc} onChange={(e) => pick({ coc: e.target.value })} className={lim} />% away from {v.previous_cycle ? `${v.previous_cycle}'s price` : "the previous cycle (not loaded)"}</label>
            <span><b className="font-medium">New</b>: no actual volume in the last four actualised quarters. <b className="font-medium">Spend</b>: actual spend in those quarters.</span>
          </div>
        </div>
      )}
    </section>
  );
}

function Filters({ v, f, qText, setQText, pick, onClear }: { v: View; f: Filt; qText: string; setQText: (s: string) => void; pick: (p: Partial<Filt>) => void; onClear: () => void }) {
  const any = FILTERS.some((x) => f[x.id]) || f.exception || f.source || f.tier || f.status || f.q;
  const sel = "h-8 min-w-[110px] flex-1 rounded-[8px] border border-line-strong bg-surface px-2 text-[12.5px] shadow-card";
  return (
    <section className="mb-3">
      <div className="flex flex-wrap items-center gap-1.5">
        <label className="flex h-8 min-w-[220px] flex-[2] items-center gap-2 rounded-[8px] border border-line-strong bg-surface px-2.5 shadow-card">
          <Search className="size-4 text-muted" />
          <input value={qText} onChange={(e) => setQText(e.target.value)} placeholder="Search 5 Key, GLI, description, supplier…" aria-label="Search keys" className="w-full bg-transparent text-[12.5px] outline-none" />
        </label>
        {FILTERS.map((x) => (
          <select key={x.id} aria-label={x.label} value={f[x.id] ?? ""} onChange={(e) => pick({ [x.id]: e.target.value })} className={cx(sel, f[x.id] && "font-semibold")}>
            <option value="">{x.label}: all</option>
            {(v.options[x.id] ?? []).map((o) => <option key={o} value={o}>{o}</option>)}
          </select>
        ))}
      </div>
      {any && (
        <div className="mt-1.5 flex flex-wrap items-center gap-1.5 text-[12px]">
          <span className="text-muted">Showing:</span>
          {f.exception && <Pill onX={() => pick({ exception: "" })}>{FLAG[f.exception]?.label ?? f.exception}{f.exception === "override" ? "s" : ""}</Pill>}
          {f.source && <Pill onX={() => pick({ source: "" })}>Source: {f.source}</Pill>}
          {f.tier && <Pill onX={() => pick({ tier: "" })}>{f.tier} lines</Pill>}
          {f.status && <Pill onX={() => pick({ status: "" })}>{f.status === "new" ? "New" : "Existing"} lines</Pill>}
          {FILTERS.filter((x) => f[x.id]).map((x) => <Pill key={x.id} onX={() => pick({ [x.id]: "" })}>{x.label}: {f[x.id]}</Pill>)}
          {f.q && <Pill onX={() => setQText("")}>“{f.q}”</Pill>}
          <button onClick={onClear} className="ml-1 font-medium text-ink underline">Clear all</button>
        </div>
      )}
    </section>
  );
}

function Pill({ children, onX }: { children: React.ReactNode; onX: () => void }) {
  return <span className="inline-flex items-center gap-1 rounded-full bg-surface-2 py-0.5 pl-2.5 pr-1 ring-1 ring-inset ring-line">{children}<button onClick={onX} aria-label="Remove filter" className="grid size-4 place-items-center rounded-full text-muted hover:bg-surface-3 hover:text-ink"><X className="size-3" /></button></span>;
}

const KEY_W = 300, SPEND_W = 92;   // the frozen 5 Key columns (px)

/** Scrolls on its own and fills the window: the header rows stay at the top and the 5 Key and spend columns on the left. */
function Grid({ v, edits, setEdits, editable, onOpen }: { v: View; edits: Record<string, string>; setEdits: React.Dispatch<React.SetStateAction<Record<string, string>>>; editable: boolean; onOpen: (k: string) => void }) {
  const nh = v.actualised.length;
  const set = (r: Row, i: number, val: string) => {
    const id = `${r.key}|${v.quarters[i]}`;
    const saved = r.override[i] == null ? "" : String(r.override[i]);
    setEdits((s) => { const n = { ...s }; if (val.trim() === saved) delete n[id]; else n[id] = val.trim(); return n; });
  };
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => { box.current?.scrollTo({ top: 0 }); }, [v.offset, v.cycle]);
  const frozen = "sticky z-10 bg-surface group-hover:bg-surface-2";
  const head = "sticky top-0 z-20 bg-surface-2";
  const cell = "border-b border-line";
  return (
    <div ref={box} className="max-h-[calc(100vh-150px)] min-h-[360px] overflow-auto overscroll-contain">
      <table className="min-w-max border-separate border-spacing-0 text-[12.5px]">
        <thead className="text-[11.5px] text-muted">
          <tr>
            <th style={{ left: 0, width: KEY_W, minWidth: KEY_W }} className={cx(head, "z-30 px-3 py-1.5 text-left font-medium", cell)}>5 Key</th>
            <th style={{ left: KEY_W, width: SPEND_W, minWidth: SPEND_W }} className={cx(head, "z-30 border-r border-line-strong px-2 py-1.5 text-right font-medium", cell)}>Spend, last 4Q</th>
            {v.quarters.map((q, i) => (
              <th key={q} className={cx(head, "px-1.5 py-1.5 text-right font-medium", cell, i === nh && nh > 0 && "border-l border-line")}>
                <div className="text-[10px] font-normal uppercase tracking-[0.05em] opacity-80">{i < nh ? "Actual" : "Forecast"}</div>
                <div className={cx(i < nh ? "opacity-70" : "text-ink-2")}>{q}</div>
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {v.rows.map((r) => (
            <tr key={r.key} className="group">
              <td style={{ left: 0, width: KEY_W, minWidth: KEY_W, maxWidth: KEY_W }} className={cx(frozen, cell, "px-3 py-1")}>
                <button onClick={() => onOpen(r.key)} className="flex w-full min-w-0 items-baseline gap-1.5 text-left" title={`${r.description}\n${r.key}\n${[r.site, r.supplier, r.buyer].filter(Boolean).join(" · ")}`}>
                  <span className="truncate font-medium hover:underline">{r.description || r.gli_code}</span>
                </button>
                <div className="flex min-w-0 items-center gap-1 text-[11px] text-muted">
                  <span className="truncate font-mono">{r.key}</span>
                  {r.tier && <span className="shrink-0 rounded bg-surface-3 px-1 text-ink-2">{r.tier}</span>}
                  {r.status === "New" && <span className="shrink-0 rounded bg-surface-3 px-1 text-ink-2">New</span>}
                  {r.flags.filter((x) => x !== "override").map((x) => <span key={x} className={cx("shrink-0 rounded px-1 font-medium", FLAG[x].cls)}>{x === "missing" ? "Missing" : FLAG[x].label}</span>)}
                </div>
              </td>
              <td style={{ left: KEY_W, width: SPEND_W, minWidth: SPEND_W }} className={cx(frozen, cell, "tnum border-r border-line-strong px-2 py-1 text-right text-ink-2")}>{r.spend_4q ? eur(r.spend_4q) : "–"}</td>
              {v.quarters.map((q, i) => {
                if (i < nh) return <td key={q} className={cx(cell, "tnum px-1.5 py-1 text-right text-muted group-hover:bg-surface-2/50")}>{fp(r.price[i])}</td>;
                const id = `${r.key}|${q}`;
                const edited = id in edits;
                const ov = r.override[i];
                const val = edited ? edits[id] : ov == null ? "" : String(ov);
                const src = edited ? (edits[id] ? "Override" : r.src[i]) : r.src[i];
                const before = i === nh ? r.latest_actual : r.price[i - 1];
                const mv = pct(r.price[i], before);
                return (
                  <td key={q} className={cx(cell, "px-1 py-1 group-hover:bg-surface-2/50", i === nh && nh > 0 && "border-l border-line")}>
                    <span className="relative block">
                      <span aria-hidden className="pointer-events-none absolute left-1.5 top-1/2 size-1.5 -translate-y-1/2 rounded-full" style={{ background: SOURCE_COLOR[src] }} />
                      <input aria-label={`Override ${r.key} ${q}`} inputMode="decimal" disabled={!editable} value={val} placeholder={fp(r.price[i])}
                        onChange={(e) => set(r, i, e.target.value)}
                        title={`${edited ? "New override (not saved yet)" : r.src[i]}: ${fp(r.price[i])} ${r.oc}${r.cpe[i] ? ` · CPE ${fp(r.cpe[i])}` : ""}${r.prev[i] ? ` · previous cycle ${fp(r.prev[i])}` : ""}${mv ? ` · ${mv} vs quarter before` : ""}`}
                        className={cx("tnum h-7 w-[96px] rounded-md border pl-4 pr-1.5 text-right text-[12.5px] outline-none placeholder:text-ink focus:border-focus focus:ring-2 focus:ring-focus/25 disabled:cursor-default",
                          edited ? "border-warn-text bg-warn-soft font-semibold" : ov != null ? "border-[#d08a00]/60 bg-surface font-semibold" : "border-transparent bg-transparent hover:border-line-strong",
                          r.src[i] === "Missing" && !edited && "placeholder:text-adv-text")} />
                    </span>
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function KeyDetail({ cycle, k, onClose }: { cycle: string; k: string; onClose: () => void }) {
  const { toast } = usePlan();
  const [d, setD] = useState<Detail | null>(null);
  useEffect(() => {
    getJson<Detail>(`/api/cockpit/${encodeURIComponent(cycle)}/key?key=${encodeURIComponent(k)}`).then(setD).catch((e: Error) => toast("error", e.message));
  }, [cycle, k, toast]);
  return (
    <Modal wide title={d ? (d.description || d.gli_code) : "Loading…"} onClose={onClose}>
      {!d ? <div className="skeleton h-64" /> : (
        <div className="space-y-4">
          <div className="font-mono text-[12px] text-muted">{d.key}</div>
          <dl className="grid grid-cols-2 gap-x-6 gap-y-1 text-[13px] sm:grid-cols-4">
            {([["Site", d.site], ["Supplier", d.supplier], ["Buyer", d.buyer], ["Currency", d.oc], ["UOM", d.uom], ["Incoterm", d.incoterm_code],
              ["PC", d.pc], ["GLI classification", d.gli_classification], ["Lines", `${d.tier || "–"} · ${d.status}`], ["Spend, last 4Q", d.spend_4q ? eur(d.spend_4q) : "–"]] as const).map(([a, b]) => (
              <div key={a}><dt className="text-[11px] text-muted">{a}</dt><dd className="truncate">{b || "–"}</dd></div>
            ))}
          </dl>
          <PriceChart d={d} />
          <div className="overflow-x-auto">
            <table className="min-w-full text-[12.5px]">
              <thead><tr className="border-b border-line text-[11.5px] text-muted"><th className="py-1 pr-3 text-left font-medium" />{d.quarters.map((q) => <th key={q} className="px-2 py-1 text-right font-medium">{q}</th>)}</tr></thead>
              <tbody>
                <tr className="border-b border-line"><td className="py-1 pr-3 font-medium">Price</td>{d.price.map((p, i) => <td key={i} className="tnum px-2 py-1 text-right font-semibold">{fp(p)}</td>)}</tr>
                <tr className="border-b border-line"><td className="py-1 pr-3 text-muted">Source</td>{d.src.map((s, i) => <td key={i} className="px-2 py-1 text-right text-[11.5px]"><span className="inline-flex items-center gap-1"><span className="size-1.5 rounded-full" style={{ background: SOURCE_COLOR[s] }} />{s}</span></td>)}</tr>
                <tr className="border-b border-line"><td className="py-1 pr-3 text-muted">CPE</td>{d.cpe.map((p, i) => <td key={i} className="tnum px-2 py-1 text-right text-ink-2">{fp(p)}</td>)}</tr>
                <tr className="border-b border-line"><td className="py-1 pr-3 text-muted">Previous cycle</td>{d.prev.map((p, i) => <td key={i} className="tnum px-2 py-1 text-right text-ink-2">{fp(p)}</td>)}</tr>
                <tr><td className="py-1 pr-3 text-muted">Override</td>{d.override.map((p, i) => <td key={i} className="tnum px-2 py-1 text-right text-ink-2">{fp(p)}</td>)}</tr>
              </tbody>
            </table>
          </div>
          {d.overrides.length > 0 && (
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
  const all = series.flatMap((s) => s.vals).filter((x) => x > 0);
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
          const pts = s.vals.map((val, i) => (val > 0 ? [x(i), y(val)] : null));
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

function UploadOverrides({ cycle, v, onClose, onDone }: { cycle: string; v: View | null; onClose: () => void; onDone: () => void }) {
  const { actor, toast } = usePlan();
  const [file, setFile] = useState<File | null>(null);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const ref = useRef<HTMLInputElement>(null);
  const go = useCallback(async () => {
    if (!file || !reason.trim()) return;
    setBusy(true);
    const fd = new FormData(); fd.append("file", file); fd.append("reason", reason);
    try {
      const r = await getJson<{ changed: number; read: number }>(`/api/cockpit/${encodeURIComponent(cycle)}/upload`, { method: "POST", body: fd, headers: { "X-User": actor.user } });
      toast("ok", `${r.read} override price${r.read === 1 ? "" : "s"} read, ${r.changed} changed.`);
      onDone();
    } catch (e) { toast("error", (e as Error).message); } finally { setBusy(false); }
  }, [file, reason, cycle, actor.user, toast, onDone]);
  const exA = v?.forecast[0] ?? "FY27-Q1", exB = v?.forecast[1] ?? "FY27-Q2";
  return (
    <Modal title={`Upload override prices · ${cycle}`} onClose={onClose}
      footer={<><Button onClick={onClose}>Cancel</Button><Button variant="primary" icon={<FileUp className="size-4" />} onClick={go} disabled={!file || !reason.trim() || busy}>{busy ? "Loading…" : "Load overrides"}</Button></>}>
      <div className="space-y-3 text-[13.5px] text-ink-2">
        <p>Excel, CSV or tab-delimited text; decimal comma or dot. Either of these layouts:</p>
        <ul className="list-disc space-y-1 pl-5 text-[13px]">
          <li>The <b>Download</b> from this screen, with the <i>Override price</i> columns filled in (an empty cell leaves the key as it is).</li>
          <li>Three columns: <span className="font-mono text-[12px]">5 Key · Quarter · Override price</span>, quarter as {exA} or Q{exA.slice(-1)} FY{exA.slice(2, 4)}.</li>
        </ul>
        <p className="text-[12.5px] text-muted">Forecast quarters of {cycle}: {v?.forecast.join(", ")}. If any row is wrong (unknown key, quarter not forecast, not a number), nothing is loaded and the rows are listed. Example: <span className="font-mono">{"<5 Key>"}\t{exB}\t12,50</span></p>
        <div className="flex items-center gap-2">
          <input ref={ref} type="file" accept=".xlsx,.csv,.txt,.tsv" className="hidden" onChange={(e) => setFile(e.target.files?.[0] ?? null)} />
          <Button icon={<FileUp className="size-4" />} onClick={() => ref.current?.click()}>Choose file</Button>
          <span className="truncate text-[13px]">{file?.name ?? "No file chosen"}</span>
        </div>
        <label className="block"><span className="mb-1 block text-[12px] font-medium text-muted">Reason (required, saved with each override)</span>
          <input className={inputCls} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="e.g. Q1 supplier price list" /></label>
      </div>
    </Modal>
  );
}
