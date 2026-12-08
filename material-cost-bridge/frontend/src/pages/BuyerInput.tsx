import { Plus, RotateCcw, Save, Trash2 } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { Busy, CyclePicker, Gate, inputCls, PageTitle, StateChip } from "../components/plan-ui";
import { Button, cx } from "../components/ui";
import { plan, source } from "../lib/data";
import { canDo, ROLE_LABEL, type Role, type Row } from "../lib/plan";
import { useCycle, usePlan } from "../lib/planCtx";

const qIdx = (q: string) => { const m = /(\d{2,4})-?Q(\d)/i.exec(q); return m ? (Number(m[1].slice(-2)) * 4 + Number(m[2])) : 0; };
const pctIn = (v: string) => (v === "" ? "" : String(Math.round(Number(v) * 1e6) / 1e4));

export default function BuyerInputPage() {
  const { actor, rev, refresh, toast } = usePlan();
  const c = useCycle();
  const [reason, setReason] = useState("");
  const [data, setData] = useState<{ qoq: Row[]; ov: Row[]; keys: Row[]; act: string[] } | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!c) return;
    setData(null);
    Promise.all([plan.table("commodity_buyer_input", c.cycle), plan.table("overrides", c.cycle),
      plan.table("keys"), source.meta()])
      .then(([a, b, k, meta]) => setData({ qoq: a.rows, ov: b.rows, keys: k.rows, act: meta.actualised[c.cycle] ?? [] }))
      .catch((e: Error) => toast("error", e.message));
  }, [c?.cycle, rev]);  // eslint-disable-line react-hooks/exhaustive-deps

  if (!c) return null;
  const open = c.state === "open";
  const save = async (table: string, rows: Row[], del: Row[] = []) => {
    if (!reason.trim()) { toast("error", "Write a reason for these changes first (top of the page)."); return false; }
    setBusy(true);
    try {
      let n = 0;
      if (rows.length) n += (await plan.upsert(table, rows, reason, actor)).changed;
      for (const r of del) { await plan.remove(table, r, reason, actor); n += 1; }
      toast("ok", `${n} change${n === 1 ? "" : "s"} saved and recalculated. The Bridge tab shows the new numbers.`);
      refresh(); return true;
    } catch (e) { toast("error", (e as Error).message); return false; } finally { setBusy(false); }
  };
  const gate = (owners: Role[]) => ({ open, can: canDo(owners, actor.role) });

  return (
    <>
      <PageTitle title="Buyer input"
        sub="Planner adjustments on top of the calculated forecast: quarter-on-quarter % for commodities without a market price, and override prices for single keys. Every change needs a reason and is kept in the audit log."
        right={<><Busy on={busy} /><CyclePicker /></>} />

      <div className="card mb-5 flex flex-wrap items-end gap-4 p-4">
        <div className="flex items-center gap-2 text-[13.5px]"><span className="text-muted">{c.cycle} is</span><StateChip state={c.state} /></div>
        <label className="min-w-[260px] flex-1">
          <span className="mb-1 block text-[12px] font-medium text-muted">Reason for your changes (required, saved with each change)</span>
          <input id="reason" className={inputCls} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="e.g. Supplier letter of 12 Nov: +4% from Q1" disabled={!open} />
        </label>
      </div>

      {!data ? <div className="skeleton h-80" /> : (
        <div className="space-y-5">
          <QoqGrid rows={data.qoq} act={data.act} cycle={c.cycle} g={gate(["buyer"])} busy={busy} onSave={(rows) => save("commodity_buyer_input", rows)} />
          <Overrides rows={data.ov} keys={data.keys} act={data.act} cycle={c.cycle} quarters={[...new Set(data.qoq.map((r) => r.quarter))]} g={gate(["buyer"])} busy={busy}
            onSave={(up, del) => save("overrides", up, del)} />
        </div>
      )}
    </>
  );
}

interface G { open: boolean; can: boolean }
function Lock({ g, owners, what }: { g: G; owners: Role[]; what: string }) {
  const { actor } = usePlan();
  const c = useCycle()!;
  return <Gate open={g.open} can={g.can}
    closedWhy={<>{what} can be changed only while the cycle is Open. {c.cycle} is {c.label}{c.state === "locked" ? "; FP&A can unlock it on the Cycles screen" : ""}.</>}
    roleWhy={<>You're acting as {ROLE_LABEL[actor.role]}. {what} is edited by {owners.map((o) => ROLE_LABEL[o]).join(" or ")}. Switch role at the top right to try it.</>} />;
}

function QoqGrid({ rows, act, cycle, g, busy, onSave }: { rows: Row[]; act: string[]; cycle: string; g: G; busy: boolean; onSave: (r: Row[]) => Promise<boolean> }) {
  const [edit, setEdit] = useState<Record<string, string>>({});
  useEffect(() => setEdit({}), [rows]);
  const quarters = useMemo(() => [...new Set(rows.map((r) => r.quarter))].sort((a, b) => qIdx(a) - qIdx(b)), [rows]);
  const feeds = useMemo(() => [...new Set(rows.map((r) => r.feedstock))].sort(), [rows]);
  const cell = useMemo(() => new Map(rows.map((r) => [`${r.feedstock}|${r.quarter}`, r.qoq])), [rows]);
  const lastAct = Math.max(0, ...act.map(qIdx));
  const shownQ = quarters.filter((q) => qIdx(q) > lastAct - 2);
  const dirty = Object.keys(edit).length;
  const editable = g.open && g.can;
  const commit = async () => {
    const out = Object.entries(edit).map(([k, v]) => { const [feedstock, quarter] = k.split("|"); return { cycle, feedstock, quarter, qoq: String(Number(v) / 100) }; });
    if (await onSave(out)) setEdit({});
  };
  return (
    <section className="card overflow-hidden">
      <div className="flex flex-wrap items-start justify-between gap-3 px-5 pt-4">
        <div>
          <h2 className="text-[15px] font-semibold">Quarter-on-quarter price change, %</h2>
          <p className="mt-0.5 text-[12.5px] text-muted">For commodities with no market price. Each cell is the buyer's expected change versus the previous quarter. Greyed quarters are already actualised.</p>
        </div>
        <div className="flex gap-2">
          {dirty > 0 && <Button icon={<RotateCcw className="size-4" />} onClick={() => setEdit({})} disabled={busy}>Undo</Button>}
          <Button variant="primary" icon={<Save className="size-4" />} onClick={commit} disabled={!dirty || busy || !editable}>Save {dirty || ""} change{dirty === 1 ? "" : "s"}</Button>
        </div>
      </div>
      <div className="px-5 pt-3"><Lock g={g} owners={["buyer"]} what="Quarter-on-quarter %" /></div>
      <div className="mt-3 overflow-x-auto">
        <table className="min-w-max text-[13px]">
          <thead><tr className="border-y border-line bg-surface-2/60 text-[12px] text-muted">
            <th className="sticky left-0 bg-surface-2 px-4 py-2 text-left font-medium">Commodity</th>
            {shownQ.map((q) => <th key={q} className={cx("px-2 py-2 text-right font-medium", act.includes(q) && "opacity-60")}>{q}</th>)}
          </tr></thead>
          <tbody>
            {feeds.map((f) => (
              <tr key={f} className="border-b border-line last:border-0">
                <td className="sticky left-0 whitespace-nowrap bg-surface px-4 py-1.5 font-medium">{f}</td>
                {shownQ.map((q) => {
                  const k = `${f}|${q}`;
                  const isAct = act.includes(q);
                  const v = edit[k] ?? pctIn(cell.get(k) ?? "");
                  return (
                    <td key={q} className="px-1.5 py-1">
                      <input aria-label={`${f} ${q} %`} inputMode="decimal" disabled={!editable || isAct || !cell.has(k)} value={v}
                        onChange={(e) => { const nv = e.target.value; setEdit((s) => { const n = { ...s }; if (nv === pctIn(cell.get(k) ?? "")) delete n[k]; else n[k] = nv; return n; }); }}
                        className={cx("tnum h-8 w-[76px] rounded-md border px-2 text-right text-[13px] outline-none focus:border-focus focus:ring-2 focus:ring-focus/25 disabled:bg-transparent disabled:text-muted",
                          k in edit ? "border-warn-text bg-warn-soft font-semibold" : "border-line bg-surface")} />
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

function Overrides({ rows, keys, act, cycle, quarters, g, busy, onSave }: {
  rows: Row[]; keys: Row[]; act: string[]; cycle: string; quarters: string[]; g: G; busy: boolean; onSave: (up: Row[], del: Row[]) => Promise<boolean>;
}) {
  const fq = quarters.filter((q) => !act.includes(q)).sort((a, b) => qIdx(a) - qIdx(b));
  const byKey = useMemo(() => new Map(keys.map((k) => [k.key, k])), [keys]);
  const [edit, setEdit] = useState<Record<string, string>>({});
  const [del, setDel] = useState<Set<string>>(new Set());
  const [add, setAdd] = useState({ key: "", quarter: fq[0] ?? "", price: "" });
  useEffect(() => { setEdit({}); setDel(new Set()); }, [rows]);
  const editable = g.open && g.can;
  const id = (r: Row) => `${r.key}|${r.quarter}`;
  const dirty = Object.keys(edit).length + del.size;
  const commit = async () => {
    const up = Object.entries(edit).map(([k, v]) => { const [key, quarter] = k.split("|"); return { cycle, key, quarter, override_price_oc: v }; });
    const dl = [...del].map((k) => { const [key, quarter] = k.split("|"); return { cycle, key, quarter }; });
    if (await onSave(up, dl)) { setEdit({}); setDel(new Set()); }
  };
  const addRow = async () => {
    if (!add.key || !add.quarter || !add.price) return;
    if (await onSave([{ cycle, key: add.key, quarter: add.quarter, override_price_oc: add.price }], [])) setAdd({ ...add, key: "", price: "" });
  };
  return (
    <section className="card overflow-hidden">
      <div className="flex flex-wrap items-start justify-between gap-3 px-5 pt-4">
        <div>
          <h2 className="text-[15px] font-semibold">Override prices</h2>
          <p className="mt-0.5 text-[12.5px] text-muted">A fixed price for one key and quarter, in the key's original currency. It replaces the calculated forecast price.</p>
        </div>
        <Button variant="primary" icon={<Save className="size-4" />} onClick={commit} disabled={!dirty || busy || !editable}>Save {dirty || ""} change{dirty === 1 ? "" : "s"}</Button>
      </div>
      <div className="px-5 pt-3"><Lock g={g} owners={["buyer"]} what="Override prices" /></div>
      <div className="mt-3 overflow-x-auto">
        <table className="w-full text-[13px]">
          <thead><tr className="border-y border-line bg-surface-2/60 text-left text-[12px] text-muted">
            <th className="px-4 py-2 font-medium">Key</th><th className="px-2 py-2 font-medium">Quarter</th><th className="px-2 py-2 text-right font-medium">Price</th><th className="w-10" /></tr></thead>
          <tbody>
            {rows.length === 0 && <tr><td colSpan={4} className="px-4 py-4 text-center text-muted">No override prices in {cycle}.</td></tr>}
            {rows.map((r) => {
              const k = byKey.get(r.key);
              const gone = del.has(id(r));
              return (
                <tr key={id(r)} className={cx("border-b border-line", gone && "opacity-40 line-through")}>
                  <td className="px-4 py-1.5"><div className="font-medium">{k?.material ?? r.key}</div><div className="text-[12px] text-muted">{k ? `${k.site} · ${k.supplier}` : ""} · {r.key}</div></td>
                  <td className="px-2 py-1.5">{r.quarter}</td>
                  <td className="px-2 py-1.5 text-right">
                    <span className="inline-flex items-center gap-1.5">
                      <input aria-label={`Price ${r.key} ${r.quarter}`} inputMode="decimal" disabled={!editable || gone} value={edit[id(r)] ?? r.override_price_oc}
                        onChange={(e) => setEdit((s) => { const n = { ...s }; if (e.target.value === r.override_price_oc) delete n[id(r)]; else n[id(r)] = e.target.value; return n; })}
                        className={cx("tnum h-8 w-28 rounded-md border px-2 text-right outline-none focus:border-focus disabled:bg-transparent", id(r) in edit ? "border-warn-text bg-warn-soft font-semibold" : "border-line bg-surface")} />
                      <span className="w-9 text-left text-[12px] text-muted">{k?.oc}</span>
                    </span>
                  </td>
                  <td className="pr-3"><Button variant="ghost" title={gone ? "Keep" : "Remove"} disabled={!editable} icon={gone ? <RotateCcw className="size-4" /> : <Trash2 className="size-4" />}
                    onClick={() => setDel((s) => { const n = new Set(s); if (n.has(id(r))) n.delete(id(r)); else n.add(id(r)); return n; })} /></td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {editable && (
        <div className="flex flex-wrap items-end gap-2 border-t border-line bg-surface-2/50 px-5 py-3">
          <label className="min-w-[220px] flex-[2]"><span className="mb-1 block text-[12px] text-muted">Key</span>
            <input id="ov-key" list="ov-keys" className={inputCls} value={add.key} onChange={(e) => setAdd({ ...add, key: e.target.value })} placeholder="Type to search keys" />
            <datalist id="ov-keys">{keys.map((k) => <option key={k.key} value={k.key}>{k.material} · {k.site}</option>)}</datalist></label>
          <label className="w-32"><span className="mb-1 block text-[12px] text-muted">Quarter</span>
            <select id="ov-q" className={inputCls} value={add.quarter} onChange={(e) => setAdd({ ...add, quarter: e.target.value })}>{fq.map((q) => <option key={q}>{q}</option>)}</select></label>
          <label className="w-32"><span className="mb-1 block text-[12px] text-muted">Price {byKey.get(add.key)?.oc ?? ""}</span>
            <input id="ov-price" inputMode="decimal" className={inputCls} value={add.price} onChange={(e) => setAdd({ ...add, price: e.target.value })} /></label>
          <Button icon={<Plus className="size-4" />} onClick={addRow} disabled={busy || !byKey.has(add.key) || !add.price}>Add override</Button>
        </div>
      )}
    </section>
  );
}
