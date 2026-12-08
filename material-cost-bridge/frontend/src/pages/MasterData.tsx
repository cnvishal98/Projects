import { AlertTriangle, CheckCircle2, ChevronLeft, ChevronRight, CircleDashed, FileUp, Loader2, Search } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { DownloadMenu, fmtTime, inputCls, PageTitle } from "../components/plan-ui";
import { Button, cx } from "../components/ui";
import { plan } from "../lib/data";
import { usePlan } from "../lib/planCtx";

/** 2.0 Master data and 3.0 Transaction data at 5 Key level, as exported from Anaplan. Stored in the database and read
 *  a page at a time (100k+ keys never go to the browser whole). */

interface MdTable { name: string; label: string; section: "master" | "transaction"; columns: string[]; rows: number; source: string | null; loaded_at: string | null }
interface Job { running: boolean; log: { time: string; msg: string }[]; error: string | null; finished: string | null }
interface Check { title: string; status: "ok" | "issue" | "waiting"; count: number | null; examples: string[]; why: string; needs: string[] }
interface Summary { keys: number; keys_with_actuals: number; keys_with_cpe: number; buyers: number; currencies: number; sites: number; cpe_cycles: string[]; actual_quarters: string[] }
interface Overview { tables: MdTable[]; job: Job; checks: Check[]; summary: Summary | Record<string, never> }
interface Page { name: string; columns: string[]; total: number; offset: number; rows: Record<string, string | number | null>[] }

const PAGE = 100;
const SECTION = { master: "2.0 Master data", transaction: "3.0 Transaction data" } as const;
const n0 = (v: number) => v.toLocaleString("en-GB");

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
  const file = useRef<HTMLInputElement>(null);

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
    getJson<Page>(`/api/master/${sel}?q=${encodeURIComponent(query)}&offset=${offset}&limit=${PAGE}`).then(setPage).catch((e: Error) => toast("error", e.message));
  }, [sel, query, offset, ov?.job.finished, toast]);

  if (plan.kind !== "api") {
    return <><PageTitle title="Master data" /><p className="card p-6 text-[14px] text-ink-2">Master data at 5 Key level lives in the database, so this screen works in the app on your computer, not in the online preview.</p></>;
  }

  const upload = async (files: FileList | null) => {
    if (!files?.length) return;
    const fd = new FormData();
    [...files].forEach((f) => fd.append("files", f));
    try {
      const r = await fetch("/api/master/import", { method: "POST", body: fd });
      if (!r.ok) throw new Error((await r.json().catch(() => ({}))).detail ?? r.statusText);
      const j: Job = await r.json();
      setOv((o) => (o ? { ...o, job: j } : o));
    } catch (e) { toast("error", (e as Error).message); } finally { if (file.current) file.current.value = ""; }
  };

  const tables = ov?.tables ?? [];
  const cur = tables.find((t) => t.name === sel);
  const s = ov?.summary && "keys" in ov.summary ? ov.summary as Summary : null;
  const empty = tables.length > 0 && tables.every((t) => !t.rows);
  const cols = page?.rows.length ? Object.keys(page.rows[0]) : page?.columns ?? [];

  return (
    <>
      <PageTitle title="Master data"
        sub="Site, GLI / FG and 5 Key masters, actuals, CPE and exchange rates, as exported from your Anaplan pages. Everything is saved, so load a file again only when it changes in Anaplan: it replaces that table (CPE replaces only its own cycle). The checks below show what is missing or does not match."
        right={<>
          <input ref={file} type="file" multiple accept=".xlsx,.xlsm" className="hidden" onChange={(e) => upload(e.target.files)} />
          <Button variant="primary" icon={ov?.job.running ? <Loader2 className="size-4 animate-spin" /> : <FileUp className="size-4" />}
            disabled={!!ov?.job.running} onClick={() => file.current?.click()}>{ov?.job.running ? "Loading…" : "Load Anaplan exports"}</Button>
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
          Click <b>Load Anaplan exports</b> and pick the workbooks exported from your pages (you can pick several at once):
          02.04 Site Master, 02.01 5Key Attributes (5 Key, GLI Master), 00.03 Actual, 00.02 CPE Price and 00.05 Exchange Rate 5Key.
          The app recognises each file from its headers. A <i>Mapping</i> sheet and the old-code <i>Sheet 1</i> are skipped, and buyer
          e-mail addresses are stored as Buyer 1, Buyer 2, …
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

      {ov && ov.checks.some((c) => c.status !== "waiting" || !empty) && !empty && (
        <section className="card mb-5 overflow-hidden">
          <div className="border-b border-line px-4 py-3 text-[13.5px] font-semibold">Checks before the cycle</div>
          <ul>
            {ov.checks.map((c) => (
              <li key={c.title} className="flex items-start gap-3 border-b border-line px-4 py-2.5 text-[13px] last:border-0">
                {c.status === "ok" ? <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-fav" /> : c.status === "issue" ? <AlertTriangle className="mt-0.5 size-4 shrink-0 text-warn-text" /> : <CircleDashed className="mt-0.5 size-4 shrink-0 text-muted" />}
                <div className="min-w-0 flex-1">
                  <div className="font-medium">{c.title}</div>
                  <div className="text-[12.5px] text-muted">
                    {c.status === "ok" ? "All good." : c.status === "waiting" ? `Waiting for: ${c.needs.join(", ")}.` : <>{n0(c.count ?? 0)} not matching. {c.why} {c.examples.filter(Boolean).length > 0 && <>e.g. <span className="font-mono">{c.examples.filter(Boolean).slice(0, 3).join(", ")}</span></>}{c.examples.some((x) => !x) && " (blank values)"}</>}
                  </div>
                </div>
              </li>
            ))}
          </ul>
        </section>
      )}

      <div className="grid gap-5 lg:grid-cols-[260px_minmax(0,1fr)]">
        <nav className="card h-max overflow-hidden text-[13px]">
          {(["master", "transaction"] as const).map((sec) => (
            <div key={sec}>
              <div className="border-b border-line bg-surface-2/60 px-4 py-2 text-[12px] font-semibold text-muted">{SECTION[sec]}</div>
              {tables.filter((t) => t.section === sec).map((t) => (
                <button key={t.name} onClick={() => { setSel(t.name); setOffset(0); setQ(""); setQuery(""); }}
                  className={cx("block w-full border-b border-line px-4 py-2.5 text-left last:border-0 hover:bg-surface-2", sel === t.name && "bg-surface-2")}>
                  <div className="font-medium">{t.label}</div>
                  <div className="text-[12px] text-muted">{t.rows ? `${n0(t.rows)} rows · ${fmtTime(t.loaded_at)}` : "Not loaded"}</div>
                </button>
              ))}
            </div>
          ))}
        </nav>

        <section className="card min-w-0 overflow-hidden">
          <div className="flex flex-wrap items-center gap-3 border-b border-line px-4 py-3">
            <div className="mr-auto">
              <div className="text-[14px] font-semibold">{cur?.label}</div>
              <div className="text-[12px] text-muted">{cur?.source ? <>From {cur.source}</> : "Not loaded yet"}</div>
            </div>
            <form className="relative" onSubmit={(e) => { e.preventDefault(); setOffset(0); setQuery(q.trim()); }}>
              <Search className="pointer-events-none absolute left-2.5 top-2.5 size-4 text-muted" />
              <input aria-label="Search" className={cx(inputCls, "w-64 pl-8")} placeholder={sel === "fx_key" ? "Search by 5 Key" : "Search (any text, e.g. Buyer 3 Thailand)"} value={q} onChange={(e) => setQ(e.target.value)} />
            </form>
            {!!cur?.rows && <DownloadMenu url={`/api/download/master/${sel}`} />}
          </div>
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
