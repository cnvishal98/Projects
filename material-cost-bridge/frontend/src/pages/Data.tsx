import { AllCommunityModule, ModuleRegistry, type ColDef } from "ag-grid-community";
import { AgGridReact } from "ag-grid-react";
import { CircleAlert, Copy, FileUp, Loader2, Search } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { Busy, fmtTime, Gate, Modal, PageTitle, StateChip, DownloadMenu } from "../components/plan-ui";
import { Button, cx } from "../components/ui";
import { UploadDialog } from "../components/UploadDialog";
import { plan, source } from "../lib/data";
import { gridTheme } from "../lib/gridTheme";
import { canDo, KIND_LABEL, ROLE_LABEL, STATE_LABEL, type Kind, type Preview, type TableInfo, type TableRows } from "../lib/plan";
import { usePlan } from "../lib/planCtx";
import type { Meta } from "../lib/types";

ModuleRegistry.registerModules([AllCommunityModule]);
const KINDS: Kind[] = ["master", "transaction", "planner", "parameter"];

export default function DataPage() {
  const { actor, info, rev, refresh, toast } = usePlan();
  const [tables, setTables] = useState<TableInfo[] | null>(null);
  const [sel, setSel] = useState<string>(() => location.hash.split("-").slice(1).join("-") || "forecast_volume");
  const [cycle, setCycle] = useState<string>("");
  const [rows, setRows] = useState<TableRows | null>(null);
  const [q, setQ] = useState("");
  const [preview, setPreview] = useState<Preview | null>(null);
  const [loading, setLoading] = useState(false);
  const [zip, setZip] = useState(false);
  const [meta, setMeta] = useState<Meta | null>(null);
  const file = useRef<HTMLInputElement>(null);

  useEffect(() => { plan.tables().then(setTables).catch((e: Error) => toast("error", e.message)); }, [rev, toast]);
  const t = tables?.find((x) => x.name === sel);
  const cycles = (info?.cycles ?? []).map((c) => c.cycle);
  const cyc = t?.cycle_scoped ? (cycle || cycles.filter((c) => info!.cycles.find((x) => x.cycle === c)!.state !== "closed").at(-1) || cycles.at(-1) || "") : "";
  useEffect(() => {
    if (!t) return;
    setRows(null);
    plan.table(t.name, cyc || undefined).then(setRows).catch((e: Error) => toast("error", e.message));
  }, [t?.name, cyc, rev]);  // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { history.replaceState(null, "", `#data-${sel}`); }, [sel]);

  const cs = info?.cycles.find((c) => c.cycle === cyc);
  const openStates = t ? info?.open_for[t.kind] : undefined;
  const open = !t?.cycle_scoped || !openStates || (!!cs && openStates.includes(cs.state));
  const can = !!t && canDo(t.owners, actor.role);

  const pick = async (f: File | undefined) => {
    if (!f || !t) return;
    setLoading(true);
    try { setPreview(await plan.preview(t.name, f, actor)); } catch (e) { toast("error", (e as Error).message); }
    finally { setLoading(false); if (file.current) file.current.value = ""; }
  };
  const copyCsv = async () => {
    if (!t) return;
    try { await navigator.clipboard.writeText(await plan.csv(t.name, cyc || undefined)); toast("ok", "Copied as CSV. Paste it into Excel to edit, save as .csv and load it back."); }
    catch { toast("error", "The browser didn't allow copying."); }
  };

  const shown = useMemo(() => {
    if (!rows) return [];
    const s = q.trim().toLowerCase();
    return s ? rows.rows.filter((r) => Object.values(r).some((v) => String(v).toLowerCase().includes(s))) : rows.rows;
  }, [rows, q]);
  const cols: ColDef[] = useMemo(() => (rows?.columns ?? []).map((c) => ({
    field: c, headerName: c, sortable: true, resizable: true, minWidth: 90, flex: 1,
    cellClass: /price|volume|spend|qoq|value|rate|eur|usd|pct|percentage|index|weightage|min|max/.test(c) ? "tnum text-right" : undefined,
    headerClass: /price|volume|spend|qoq|value|rate|eur|usd|pct|percentage|index|weightage|min|max/.test(c) ? "ag-right-aligned-header" : undefined,
  })), [rows?.columns]);

  return (
    <>
      <PageTitle title="Calculation inputs"
        sub="The tables the forecast and bridge calculate from today (made-up demo data: forecast volume, cost models, commodity prices, FX by currency, limits). They will be replaced by the tables on the Data screen as the calculation moves onto your data."
        right={source.kind === "api" ? <div className="flex flex-wrap gap-2">
          <DownloadMenu url="/api/download/all" label="Download everything" csv={false} />
          <Button icon={<FileUp className="size-4" />} onClick={() => setZip(true)}>Replace everything</Button>
        </div> : undefined} />

      <div className="grid gap-5 lg:grid-cols-[300px_minmax(0,1fr)]">
        <nav aria-label="Tables" className="card h-max overflow-hidden">
          {!tables ? <div className="skeleton m-4 h-64" /> : KINDS.map((k) => {
            const list = tables.filter((x) => x.kind === k);
            if (!list.length) return null;
            return (
              <div key={k}>
                <div className="border-b border-line bg-surface-2/60 px-4 py-2 text-[12px] font-semibold text-muted">{KIND_LABEL[k]}</div>
                {list.map((x) => (
                  <button key={x.name} onClick={() => { setSel(x.name); setQ(""); }} aria-current={x.name === sel}
                    className={cx("flex w-full items-center justify-between gap-2 border-b border-line px-4 py-2 text-left text-[13px] last:border-0 hover:bg-surface-2", x.name === sel && "bg-surface-2 font-semibold")}>
                    <span className="min-w-0 truncate">{x.label}</span>
                    <span className="tnum shrink-0 text-[12px] text-muted">{x.rows.toLocaleString()}</span>
                  </button>
                ))}
              </div>
            );
          })}
        </nav>

        {t && (
          <section className="card flex min-w-0 flex-col overflow-hidden">
            <div className="flex flex-wrap items-start justify-between gap-3 px-5 pt-4">
              <div className="min-w-0">
                <h2 className="text-[17px] font-semibold tracking-tight">{t.label}</h2>
                <p className="mt-0.5 text-[12.5px] text-muted">
                  <span className="font-mono">{t.name}</span> · owned by {t.owners.map((o) => ROLE_LABEL[o]).join(", ")}
                  {t.last_change && <> · last changed {fmtTime(t.last_change.time)} by {t.last_change.user}</>}
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                {t.cycle_scoped && (
                  <select aria-label="Cycle" value={cyc} onChange={(e) => setCycle(e.target.value)}
                    className="h-9 cursor-pointer rounded-[9px] border border-line-strong bg-surface px-2.5 text-[13px] font-medium shadow-card">
                    {cycles.map((c) => <option key={c} value={c}>{c} · {STATE_LABEL[info!.cycles.find((x) => x.cycle === c)!.state]}</option>)}
                  </select>
                )}
                <Button icon={<Copy className="size-4" />} onClick={copyCsv} title="Copy this table as CSV">Copy CSV</Button>
                {source.kind === "api" && <DownloadMenu url={`/api/download/table/${t.name}${cyc ? `?cycle=${encodeURIComponent(cyc)}` : ""}`} />}
                <Button variant="primary" icon={loading ? <Loader2 className="size-4 animate-spin" /> : <FileUp className="size-4" />} onClick={() => file.current?.click()} disabled={!can || loading}
                  title={can ? undefined : `Only ${t.owners.map((o) => ROLE_LABEL[o]).join(" or ")} can load this table`}>Load a file</Button>
                <input ref={file} type="file" accept=".csv,.xlsx,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" className="hidden" onChange={(e) => pick(e.target.files?.[0])} />
              </div>
            </div>
            <div className="px-5 pt-3">
              <Gate open={open} can={can}
                closedWhy={<>{t.label} for {cyc} can't change now: the cycle is {cs && <StateChip state={cs.state} />}. It opens while {openStates?.map((s) => STATE_LABEL[s]).join(", ")}.</>}
                roleWhy={<>You're acting as {ROLE_LABEL[actor.role]}. {t.label} is loaded by {t.owners.map((o) => ROLE_LABEL[o]).join(" or ")}.</>}>
                {t.cycle_scoped ? <>Open for changes in {cyc}. A file replaces this table's rows for the cycles it contains.</> : <>Open for changes. A file replaces the whole table.</>}
              </Gate>
            </div>
            <div className="flex items-center justify-between gap-3 px-5 py-3">
              <label className="flex h-9 w-72 max-w-full items-center gap-2 rounded-[9px] border border-line-strong bg-surface px-3 shadow-card">
                <Search className="size-4 text-muted" />
                <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search rows" aria-label="Search rows" className="w-full bg-transparent text-[13px] outline-none" />
              </label>
              <span className="tnum text-[12.5px] text-muted">{rows ? `${shown.length.toLocaleString()} of ${rows.total.toLocaleString()} rows` : ""}</span>
            </div>
            <div className="h-[520px] border-t border-line">
              {rows ? <AgGridReact theme={gridTheme} rowData={shown} columnDefs={cols} suppressCellFocus /> : <div className="skeleton m-4 h-40" />}
            </div>
          </section>
        )}
      </div>

      {preview && <PreviewDialog p={preview} onClose={() => { plan.discard(preview.id); setPreview(null); }}
        onAccepted={() => { setPreview(null); refresh(); }} />}
      {zip && <UploadDialog source={source} meta={meta} onClose={() => setZip(false)} onLoaded={(m) => { setMeta(m); refresh(); }} />}
    </>
  );
}

function PreviewDialog({ p, onClose, onAccepted }: { p: Preview; onClose: () => void; onAccepted: () => void }) {
  const { actor, toast } = usePlan();
  const [busy, setBusy] = useState(false);
  const c = p.counts;
  const nothing = c.added + c.changed + c.removed === 0;
  const accept = async () => {
    setBusy(true);
    try { await plan.accept(p.id, actor); toast("ok", `${p.label}: ${c.added} added, ${c.changed} changed, ${c.removed} removed. Recalculated.`); onAccepted(); }
    catch (e) { toast("error", (e as Error).message); setBusy(false); }
  };
  return (
    <Modal wide title={<>Check before saving: {p.label}</>} onClose={onClose}
      footer={<><Busy on={busy} /><Button onClick={onClose} disabled={busy}>Cancel</Button>
        <Button variant="primary" onClick={accept} disabled={busy || p.error_count > 0 || nothing}>{p.error_count ? "Fix the errors first" : nothing ? "Nothing to change" : "Accept and recalculate"}</Button></>}>
      <p className="text-[13px] text-muted"><span className="font-mono">{p.filename}</span> · {c.rows.toLocaleString()} rows · {p.scope}</p>
      <div className="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-4">
        {([["Added", c.added, "text-fav-text"], ["Changed", c.changed, "text-warn-text"], ["Removed", c.removed, "text-adv-text"], ["Unchanged", c.unchanged, "text-muted"]] as const).map(([l, v, cl]) => (
          <div key={l} className="rounded-xl border border-line px-3 py-2.5">
            <div className="text-[12px] text-muted">{l}</div><div className={cx("tnum text-[22px] font-semibold", cl)}>{v.toLocaleString()}</div>
          </div>
        ))}
      </div>
      {p.error_count > 0 && (
        <div role="alert" className="mt-4 rounded-xl bg-adv-soft px-4 py-3 text-[13px] text-adv-text">
          <div className="flex items-center gap-2 font-semibold"><CircleAlert className="size-4" />{p.error_count} problem{p.error_count > 1 ? "s" : ""} found. Nothing has been saved.</div>
          <ul className="mt-1.5 list-disc space-y-0.5 pl-6">{p.errors.map((e, i) => <li key={i}>{e}</li>)}</ul>
        </div>
      )}
      {p.ignored_columns.length > 0 && <p className="mt-3 text-[12.5px] text-muted">Columns not used by the model are ignored: {p.ignored_columns.join(", ")}.</p>}
      {p.sample_changed.length > 0 && (
        <Section title={`Changed rows${c.changed > p.sample_changed.length ? ` (first ${p.sample_changed.length})` : ""}`}>
          <table className="w-full text-[12.5px]"><thead><tr className="text-left text-muted"><th className="py-1 pr-3 font-medium">Row</th><th className="py-1 pr-3 font-medium">Column</th><th className="py-1 pr-3 text-right font-medium">Now</th><th className="py-1 text-right font-medium">From the file</th></tr></thead>
            <tbody>{p.sample_changed.flatMap((x, i) => Object.entries(x.changes).map(([col, v], j) => (
              <tr key={`${i}-${col}`} className="border-t border-line"><td className="py-1 pr-3">{j === 0 ? Object.values(x.row).join(" · ") : ""}</td><td className="py-1 pr-3 font-mono">{col}</td>
                <td className="tnum py-1 pr-3 text-right text-muted line-through">{v.old || "blank"}</td><td className="tnum py-1 text-right font-medium">{v.new || "blank"}</td></tr>)))}</tbody></table>
        </Section>
      )}
      {p.sample_added.length > 0 && <Section title={`New rows${c.added > p.sample_added.length ? ` (first ${p.sample_added.length})` : ""}`}><RowList rows={p.sample_added} /></Section>}
      {p.sample_removed.length > 0 && <Section title={`Rows that will be removed${c.removed > p.sample_removed.length ? ` (first ${p.sample_removed.length})` : ""}`}><RowList rows={p.sample_removed} /></Section>}
    </Modal>
  );
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return <div className="mt-5"><h3 className="mb-1.5 text-[13px] font-semibold">{title}</h3><div className="overflow-x-auto">{children}</div></div>;
}
function RowList({ rows }: { rows: Record<string, string>[] }) {
  const cols = Object.keys(rows[0] ?? {});
  return (
    <table className="w-full text-[12.5px]"><thead><tr className="text-left text-muted">{cols.map((c) => <th key={c} className="py-1 pr-3 font-mono font-medium">{c}</th>)}</tr></thead>
      <tbody>{rows.map((r, i) => <tr key={i} className="border-t border-line">{cols.map((c) => <td key={c} className="tnum py-1 pr-3">{r[c]}</td>)}</tr>)}</tbody></table>
  );
}
