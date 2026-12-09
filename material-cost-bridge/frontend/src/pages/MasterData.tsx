import { ChevronLeft, ChevronRight, Download, FileUp, Loader2, Search } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { DownloadMenu, fmtTime, inputCls, PageTitle } from "../components/plan-ui";
import { Button, cx } from "../components/ui";
import { plan } from "../lib/data";
import { usePlan } from "../lib/planCtx";

/** Master data and transaction data at 5 Key level, on one screen. Stored in the database and read a page at a
 *  time (100k+ keys never go to the browser whole). The server decides full load or update per table, and puts
 *  transaction data in the current cycle: the person loading only picks files. */

interface MdTable { name: string; label: string; section: "master" | "transaction"; rows: number; source: string | null; loaded_at: string | null; mode: string | null; by_cycle: Record<string, number> | null }
interface Job { running: boolean; log: { time: string; msg: string }[]; error: string | null; finished: string | null }
interface Summary { keys: number; keys_with_actuals: number; keys_with_cpe: number; buyers: number; currencies: number; sites: number; cpe_cycles: string[]; actual_quarters: string[] }
interface Overview { tables: MdTable[]; job: Job; summary: Summary | Record<string, never>; cycles: string[]; current_cycle: string | null }
interface Page { name: string; total: number; offset: number; rows: Record<string, string | number | null>[] }

const PAGE = 100;
const SECTION = { master: "Master data", transaction: "Transaction data (by cycle)" } as const;
const n0 = (v: number) => v.toLocaleString("en-GB");
const MODE: Record<string, string> = { full: "full load", incremental: "update", "added from 5 Key": "added from the 5 Key file" };

async function getJson<T>(url: string): Promise<T> {
  const r = await fetch(url);
  if (!r.ok) throw new Error((await r.json().catch(() => ({}))).detail ?? `${r.status} ${r.statusText}`);
  return r.json();
}

export default function MasterDataPage() {
  const { toast } = usePlan();
  const [ov, setOv] = useState<Overview | null>(null);
  const [sel, setSel] = useState("five_key");
  const [q, setQ] = useState("");
  const [query, setQuery] = useState("");
  const [offset, setOffset] = useState(0);
  const [page, setPage] = useState<Page | null>(null);
  const [viewCycle, setViewCycle] = useState("");
  const pick = useRef<HTMLInputElement>(null);

  const load = useCallback(() => getJson<Overview>("/api/master").then(setOv).catch((e: Error) => toast("error", e.message)), [toast]);
  useEffect(() => { if (plan.kind === "api") load(); }, [load]);

  // while an import runs, follow its progress, then reload everything
  useEffect(() => {
    if (!ov?.job.running) return;
    const t = setInterval(async () => {
      const j = await getJson<Job>("/api/master/job").catch(() => null);
      if (!j) return;
      setOv((o) => (o ? { ...o, job: j } : o));
      if (!j.running) { clearInterval(t); load(); setOffset(0); setPage(null); toast(j.error ? "error" : "ok", j.error ?? "Import finished."); }
    }, 1500);
    return () => clearInterval(t);
  }, [ov?.job.running, load, toast]);

  useEffect(() => {
    if (plan.kind !== "api") return;
    setPage(null);
    getJson<Page>(`/api/master/${sel}?q=${encodeURIComponent(query)}&offset=${offset}&limit=${PAGE}&cycle=${encodeURIComponent(viewCycle)}`).then(setPage).catch((e: Error) => toast("error", e.message));
  }, [sel, query, offset, viewCycle, ov?.job.finished, toast]);

  if (plan.kind !== "api") {
    return <><PageTitle title="Data" /><p className="card p-6 text-[14px] text-ink-2">Master and transaction data at 5 Key level live in the database, so this screen works in the app on your computer, not in the online preview.</p></>;
  }

  const upload = async (files: File[]) => {
    if (!files.length) return;
    const fd = new FormData();
    files.forEach((f) => fd.append("files", f));
    try {
      const r = await fetch("/api/master/import", { method: "POST", body: fd });
      if (!r.ok) throw new Error((await r.json().catch(() => ({}))).detail ?? r.statusText);
      const j: Job = await r.json();
      setOv((o) => (o ? { ...o, job: j } : o));
    } catch (e) { toast("error", (e as Error).message); }
  };

  const tables = ov?.tables ?? [];
  const cur = tables.find((t) => t.name === sel);
  const s = ov?.summary && "keys" in ov.summary ? ov.summary as Summary : null;
  const empty = tables.length > 0 && tables.every((t) => !t.rows);
  const cols = page?.rows.length ? Object.keys(page.rows[0]) : [];

  return (
    <>
      <PageTitle title="Data"
        sub={<>Master data (Site, GLI / FG, 5 Key) and transaction data (Actuals, CPE, forecast volume, exchange rates per currency; the rates at 5 Key are calculated). Load a file whenever it
          changes: the app sees whether it is a full extract or a few changes, and transaction data goes to the current
          cycle{ov?.current_cycle ? <>, <b className="font-semibold text-ink">{ov.current_cycle}</b></> : ""}.</>}
        right={<>
          <input ref={pick} type="file" multiple accept=".xlsx,.xlsm" className="hidden"
            onChange={(e) => { upload([...(e.target.files ?? [])]); e.target.value = ""; }} />
          <Button variant="primary" icon={ov?.job.running ? <Loader2 className="size-4 animate-spin" /> : <FileUp className="size-4" />}
            disabled={!!ov?.job.running} onClick={() => pick.current?.click()}>{ov?.job.running ? "Loading…" : "Load files"}</Button>
        </>} />

      {(ov?.job.running || ov?.job.log.length || ov?.job.error) ? (
        <section className={cx("card mb-5 p-4 text-[13px]", ov?.job.error && "ring-1 ring-adv/40")}>
          <div className="mb-2 font-semibold">{ov?.job.running ? "Loading your files… (large exchange-rate files take a minute or two)" : ov?.job.error ? "The import stopped" : `Last import finished ${fmtTime(ov?.job.finished)}`}</div>
          {ov?.job.error && <p className="mb-2 text-adv-text">{ov.job.error}</p>}
          <ul className="max-h-40 space-y-0.5 overflow-y-auto font-mono text-[12px] text-ink-2">{ov?.job.log.map((l, i) => <li key={i}>{l.msg}</li>)}</ul>
        </section>
      ) : null}

      {empty && !ov?.job.running && (
        <section className="card mb-5 p-6 text-[14px] leading-relaxed text-ink-2">
          <p className="mb-2 text-[15px] font-semibold text-ink">Nothing loaded yet</p>
          Click <b>Load files</b> and pick your workbooks (several at once is fine): Site master, 5 Key attributes (5 Key and GLI
          master), Actuals, CPE prices, forecast volume and the Exchange rate file (rates per currency). The app recognises each file from its headers. Exchange rates at 5 Key level are calculated from the currency rates and each key's order and local currency. A 5 Key
          file also adds any sites and GLIs it uses that are not in their masters yet. A <i>Mapping</i> sheet and the old-code{" "}
          <i>Sheet 1</i> are skipped, and buyer e-mail addresses are stored as Buyer 1, Buyer 2, …
        </section>
      )}

      {s && (
        <div className="mb-5 grid grid-cols-2 gap-3 sm:grid-cols-3 xl:grid-cols-6">
          {[["5 Keys", n0(s.keys)], ["with actuals", n0(s.keys_with_actuals)], ["with a CPE price", n0(s.keys_with_cpe)],
            ["Buyers", n0(s.buyers)], ["Sites", n0(s.sites)], ["Currencies", n0(s.currencies)]].map(([l, v]) => (
            <div key={l} className="card px-4 py-3"><div className="tnum text-[20px] font-semibold">{v}</div><div className="text-[12.5px] text-muted">{l}</div></div>
          ))}
        </div>
      )}

      <p className="mb-3 text-[12.5px] text-muted">The forecast and bridge still calculate from the demo inputs, not from these tables yet: <a className="underline" href="#data">see the calculation inputs</a>.</p>

      <div className="grid gap-5 lg:grid-cols-[260px_minmax(0,1fr)]">
        <nav className="card h-max overflow-hidden text-[13px]">
          {(["master", "transaction"] as const).map((sec) => (
            <div key={sec}>
              <div className="border-b border-line bg-surface-2/60 px-4 py-2 text-[12px] font-semibold text-muted">{SECTION[sec]}</div>
              {tables.filter((t) => t.section === sec).map((t) => (
                <button key={t.name} onClick={() => { setSel(t.name); setOffset(0); setQ(""); setQuery(""); setViewCycle(""); }}
                  className={cx("block w-full border-b border-line px-4 py-2.5 text-left last:border-0 hover:bg-surface-2", sel === t.name && "bg-surface-2")}>
                  <div className="font-medium">{t.label}</div>
                  <div className="text-[12px] text-muted">{t.rows ? `${n0(t.rows)} rows · ${fmtTime(t.loaded_at)}` : "Not loaded"}</div>
                  {t.by_cycle && Object.keys(t.by_cycle).length > 0 && <div className="text-[11.5px] text-muted">{Object.entries(t.by_cycle).map(([c, n]) => `${c}: ${n0(n)}`).join(" · ")}</div>}
                </button>
              ))}
            </div>
          ))}
        </nav>

        <section className="card min-w-0 overflow-hidden">
          <div className="flex flex-wrap items-center gap-3 border-b border-line px-4 py-3">
            <div className="mr-auto">
              <div className="text-[14px] font-semibold">{cur?.label}</div>
              <div className="text-[12px] text-muted">{cur?.source ? <>Last load: {cur.source}{cur.mode && ` (${MODE[cur.mode] ?? cur.mode})`}</> : "Not loaded yet"}</div>
            </div>
            {cur?.by_cycle && (
              <select aria-label="Cycle" className={cx(inputCls.replace("w-full", ""), "w-36")} value={viewCycle} onChange={(e) => { setViewCycle(e.target.value); setOffset(0); }}>
                <option value="">All cycles</option>
                {Object.keys(cur.by_cycle).map((c) => <option key={c} value={c}>{c}</option>)}
              </select>
            )}
            <form className="relative" onSubmit={(e) => { e.preventDefault(); setOffset(0); setQuery(q.trim()); }}>
              <Search className="pointer-events-none absolute left-2.5 top-2.5 size-4 text-muted" />
              <input aria-label="Search" className={cx(inputCls.replace("w-full", ""), "w-64 pl-8")} placeholder={sel === "fx_key" ? "Search by 5 Key" : "Search (any text, e.g. Buyer 3 Thailand)"} value={q} onChange={(e) => setQ(e.target.value)} />
            </form>
            {!!cur?.rows && <DownloadMenu url={`/api/download/master/${sel}${viewCycle ? `?cycle=${encodeURIComponent(viewCycle)}` : ""}`} />}
          </div>
          {sel === "snapshot" && (
            <div className="border-b border-line bg-surface-2/60 px-4 py-3 text-[12.5px] text-ink-2">
              <p>The final forecast of an earlier cycle: price (order currency) and volume per 5 Key and quarter. Buyer input and Reports compare the current cycle with it.</p>
              <p className="mt-1">File layout: cell A1 names the cycle, e.g. <b>“Aug 26 Cycle | Snapshot”</b>, with <b>“Forecast price (OC)”</b> over its quarter columns and <b>“Forecast volume”</b> over its own. Row 2: <b>“5 Key”</b>, then the quarters (Q1 FY27, Q2 FY27, …). One row per 5 Key below. Loading a snapshot replaces that cycle's snapshot.</p>
              <SampleDownload />
            </div>
          )}
          <div className="max-h-[62vh] overflow-auto">
            <table className="w-full text-[12.5px]">
              <thead className="sticky top-0 z-10 bg-surface-2 text-left text-[12px] text-muted">
                <tr>{cols.map((c) => <th key={c} className="whitespace-nowrap border-b border-line px-3 py-2 font-medium">{c}</th>)}</tr>
              </thead>
              <tbody>
                {!page && <tr><td colSpan={Math.max(cols.length, 1)}><div className="skeleton m-4 h-40" /></td></tr>}
                {page && page.rows.length === 0 && <tr><td colSpan={Math.max(cols.length, 1)} className="px-4 py-10 text-center text-muted">{cur?.rows ? "No rows match." : "Nothing loaded yet."}</td></tr>}
                {page?.rows.map((r, i) => (
                  <tr key={i} className="border-b border-line last:border-0 hover:bg-surface-2/50">
                    {cols.map((c) => { const v = r[c]; return <td key={c} className={cx("whitespace-nowrap px-3 py-1.5", typeof v === "number" && "tnum text-right")}>{typeof v === "number" ? v.toLocaleString("en-GB", { maximumFractionDigits: 6 }) : v}</td>; })}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {page && page.total > 0 && (
            <div className="flex items-center justify-between border-t border-line px-4 py-2 text-[12.5px] text-muted">
              <span>{n0(page.total)} {sel === "fx_key" ? "keys" : "rows"}{query && ` matching “${query}”`} · showing {n0(offset + 1)}–{n0(Math.min(offset + PAGE, page.total))}</span>
              <div className="flex gap-1.5">
                <Button icon={<ChevronLeft className="size-4" />} disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - PAGE))}>Previous</Button>
                <Button icon={<ChevronRight className="size-4" />} disabled={offset + PAGE >= page.total} onClick={() => setOffset(offset + PAGE)}>Next</Button>
              </div>
            </div>
          )}
        </section>
      </div>
    </>
  );
}

/** The made-up snapshot sample: built from every key of the current cycle, so it can take a minute on a large data set;
 * the link shows that it is working and cannot be clicked again meanwhile. */
function SampleDownload() {
  const { toast } = usePlan();
  const [busy, setBusy] = useState(false);
  const get = async () => {
    setBusy(true);
    try {
      const r = await fetch("/api/download/snapshot-sample");
      if (!r.ok) throw new Error((await r.json().catch(() => null))?.detail ?? `Download failed (${r.status}).`);
      const name = /filename="([^"]+)"/.exec(r.headers.get("Content-Disposition") ?? "")?.[1] ?? "Previous cycle snapshot (sample).xlsx";
      const url = URL.createObjectURL(await r.blob());
      const a = document.createElement("a");
      a.href = url; a.download = name; a.click();
      setTimeout(() => URL.revokeObjectURL(url), 10000);
    } catch (e) {
      toast("error", (e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <button onClick={get} disabled={busy} className="mt-2 inline-flex items-center gap-1.5 font-medium text-ink underline-offset-2 enabled:hover:underline disabled:text-muted">
      {busy ? <Loader2 className="size-4 animate-spin" /> : <Download className="size-4" />}
      {busy ? "Preparing the sample (this can take a minute)…" : "Download a sample made from the current cycle (made-up prices and volumes)"}
    </button>
  );
}
