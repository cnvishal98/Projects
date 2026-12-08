import { Check, Undo2, X } from "lucide-react";
import { useEffect, useState } from "react";
import { Busy, CyclePicker, DownloadMenu, fmtTime, Gate, inputCls, PageTitle, StateChip } from "../components/plan-ui";
import { Button, Segmented, cx } from "../components/ui";
import { plan } from "../lib/data";
import { eur } from "../lib/format";
import { canDo, ROLE_LABEL, type Flag, type Flags } from "../lib/plan";
import { useCycle, usePlan } from "../lib/planCtx";

type Filter = "open" | "sent_back" | "approved" | "all";
const STATUS: Record<Flag["status"], [string, string]> = {
  open: ["Waiting", "bg-warn-soft text-warn-text ring-warn-text/25"],
  sent_back: ["Sent back", "bg-adv-soft text-adv-text ring-adv/25"],
  approved: ["Approved", "bg-fav-soft text-fav-text ring-fav/25"],
};
const pc = (v: number) => `${v >= 0 ? "+" : ""}${(v * 100).toFixed(1)}%`;

export default function ApprovalsPage() {
  const { actor, rev, refresh, toast, go } = usePlan();
  const c = useCycle();
  const [data, setData] = useState<Flags | null>(null);
  const [filter, setFilter] = useState<Filter>("open");
  const [comment, setComment] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState<string | null>(null);

  useEffect(() => {
    if (!c) return;
    setData(null);
    plan.flags(c.cycle).then(setData).catch((e: Error) => toast("error", e.message));
  }, [c?.cycle, rev]);  // eslint-disable-line react-hooks/exhaustive-deps
  if (!c) return null;

  const open = c.state === "validation";
  const can = canDo(["approver"], actor.role);
  const flags = data?.flags ?? [];
  const count = (s: Filter) => (s === "all" ? flags.length : flags.filter((f) => f.status === s).length);
  const shown = filter === "all" ? flags : flags.filter((f) => f.status === filter);
  const decide = async (f: Flag, d: "approve" | "send_back" | "reopen") => {
    const id = `${f.key}|${f.quarter}`;
    setBusy(id);
    try {
      await plan.decide(c.cycle, f.key, f.quarter, d, comment[id] ?? "", actor);
      toast("ok", d === "approve" ? `Approved ${f.material} ${f.quarter}. Its price now counts in the bridge.` : d === "send_back" ? `Sent back to the buyer: ${f.material} ${f.quarter}.` : "Decision withdrawn.");
      refresh();
    } catch (e) { toast("error", (e as Error).message); } finally { setBusy(null); }
  };

  return (
    <>
      <PageTitle title="Price approvals"
        sub="Forecast prices outside the limits for their country and category (cycle-on-cycle % or NMCI). Until approved, a flagged price is left out of the bridge. Approve it, or send it back to the buyer with a note."
        right={<div className="flex flex-wrap items-center gap-2">
          {plan.kind === "api" && <DownloadMenu url={`/api/download/flags/${encodeURIComponent(c.cycle)}`} />}
          <CyclePicker />
        </div>} />

      <div className="mb-4 flex flex-wrap items-center gap-3">
        <span className="flex items-center gap-2 text-[13.5px]"><span className="text-muted">{c.cycle} is</span><StateChip state={c.state} /></span>
        <Segmented label="Show" value={filter} onChange={setFilter} options={[
          { value: "open", label: `Waiting ${count("open")}` }, { value: "sent_back", label: `Sent back ${count("sent_back")}` },
          { value: "approved", label: `Approved ${count("approved")}` }, { value: "all", label: `All ${count("all")}` }]} />
        <Busy on={!!busy} />
      </div>
      <div className="mb-4">
        <Gate open={open} can={can}
          closedWhy={<>Approvals happen while the cycle is in Validation. {c.cycle} is {c.label}{c.state === "buyer_input" ? <>; FP&A moves it on from the <button className="underline" onClick={() => go("cycles")}>Cycles</button> screen when buyer input is done</> : ""}.</>}
          roleWhy={<>You're acting as {ROLE_LABEL[actor.role]}. Approvals are made by an Approver. Switch role at the top right to try it.</>} />
      </div>
      {data && !data.validation_on && <p className="mb-4 rounded-xl bg-surface-2 px-4 py-2.5 text-[13px] text-ink-2">Price validation is switched off for {c.cycle}, so no price is checked.</p>}

      <section className="card overflow-x-auto">
        <table className="w-full min-w-[980px] text-[13px]">
          <thead><tr className="border-b border-line bg-surface-2/60 text-left text-[12px] text-muted">
            <th className="px-4 py-2.5 font-medium">Key</th><th className="px-2 py-2.5 font-medium">Quarter</th>
            <th className="px-2 py-2.5 text-right font-medium">Previous cycle → forecast</th>
            <th className="px-2 py-2.5 text-right font-medium">Cycle-on-cycle %</th><th className="px-2 py-2.5 text-right font-medium" title="Anaplan sign: saving positive">NMCI (saving +)</th>
            <th className="px-2 py-2.5 font-medium">Status</th><th className="px-4 py-2.5 font-medium">Decision</th>
          </tr></thead>
          <tbody>
            {!data && <tr><td colSpan={7}><div className="skeleton m-4 h-24" /></td></tr>}
            {data && shown.length === 0 && <tr><td colSpan={7} className="px-4 py-8 text-center text-muted">{filter === "open" ? "Nothing waiting for approval." : "No lines here."}</td></tr>}
            {shown.map((f) => {
              const id = `${f.key}|${f.quarter}`;
              const [label, tone] = STATUS[f.status];
              return (
                <tr key={id} className="border-b border-line align-top last:border-0">
                  <td className="px-4 py-2.5"><div className="font-medium">{f.material}</div><div className="text-[12px] text-muted">{f.category} · {f.country} · {f.supplier}</div><div className="font-mono text-[11px] text-muted">{f.key}</div></td>
                  <td className="px-2 py-2.5">{f.quarter}</td>
                  <td className="tnum px-2 py-2.5 text-right whitespace-nowrap">{f.prev_price_oc ? f.prev_price_oc.toFixed(2) : "–"} → <b>{f.forecast_price.toFixed(2)}</b> <span className="text-muted">{f.currency}</span>
                    <div className="text-[12px] text-muted">{f.price_source}</div></td>
                  <td className={cx("tnum px-2 py-2.5 text-right whitespace-nowrap", f.coc_outlier && "font-semibold text-adv-text")}>{pc(f.coc_movement)}
                    {f.coc_limit && <div className="text-[12px] font-normal text-muted">limit {pc(f.coc_limit[0])} to {pc(f.coc_limit[1])}</div>}</td>
                  <td className={cx("tnum px-2 py-2.5 text-right whitespace-nowrap", f.nmci_outlier && "font-semibold text-adv-text")}>{eur(f.nmci)}
                    {f.nmci_limit && <div className="text-[12px] font-normal text-muted">limit ±{eur(Math.max(Math.abs(f.nmci_limit[0]), Math.abs(f.nmci_limit[1])))}</div>}</td>
                  <td className="px-2 py-2.5"><span className={cx("inline-flex whitespace-nowrap rounded-full px-2 py-0.5 text-[12px] font-medium ring-1 ring-inset", tone)}>{label}</span>
                    {f.by && <div className="mt-1 text-[12px] text-muted">{f.by} · {fmtTime(f.time)}</div>}
                    {f.comment && <div className="mt-1 max-w-[220px] text-[12px] text-ink-2">"{f.comment}"</div>}</td>
                  <td className="px-4 py-2.5">
                    {f.status === "open" ? (
                      <div className="flex min-w-[260px] flex-col gap-1.5">
                        <input aria-label={`Note for ${f.key} ${f.quarter}`} className={cx(inputCls, "h-8 text-[13px]")} placeholder="Note (needed to send back)" disabled={!open || !can}
                          value={comment[id] ?? ""} onChange={(e) => setComment((s) => ({ ...s, [id]: e.target.value }))} />
                        <div className="flex gap-1.5">
                          <Button variant="primary" icon={<Check className="size-4" />} disabled={!open || !can || !!busy} onClick={() => decide(f, "approve")}>Approve</Button>
                          <Button icon={<X className="size-4" />} disabled={!open || !can || !!busy || !(comment[id] ?? "").trim()} onClick={() => decide(f, "send_back")}>Send back</Button>
                        </div>
                      </div>
                    ) : (
                      <Button variant="ghost" icon={<Undo2 className="size-4" />} disabled={!open || !can || !!busy} onClick={() => decide(f, "reopen")}>Withdraw</Button>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </section>
    </>
  );
}
