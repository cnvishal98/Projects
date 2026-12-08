import { ArrowRight, CircleCheck, CircleDashed, Plus } from "lucide-react";
import { useState } from "react";
import { Busy, fmtTime, inputCls, Modal, PageTitle, StateChip, Stepper } from "../components/plan-ui";
import { Button, cx } from "../components/ui";
import { plan } from "../lib/data";
import { canDo, ROLE_LABEL, STATE_HELP, STATE_LABEL, type CycleInfo, type Role } from "../lib/plan";
import { usePlan } from "../lib/planCtx";

const SETTING_LABEL: Record<string, string> = {
  cycle_month: "Cycle month", actualised_quarters: "Actualised quarters", heavy: "Heavy cycle",
  consider_gli_code_churn: "Consider GLI code churn", snapshot_only: "Snapshot only", apply_price_validation: "Apply price validation",
  model_logic: "Model logic (index)", segregation_cycle: "Segregation cycle",
};

export default function CyclesPage() {
  const { info, cycle, setCycle, actor, refresh, toast, go } = usePlan();
  const [busy, setBusy] = useState<string | null>(null);
  const [note, setNote] = useState("");
  const [creating, setCreating] = useState(false);
  const cycles = (info?.cycles ?? []).filter((c) => !c.snapshot_only);
  const c = cycles.find((x) => x.cycle === cycle) ?? cycles.at(-1);
  if (!c) return null;

  const run = async (action: string, label: string) => {
    setBusy(action);
    try { await plan.act(c.cycle, action, actor, note); setNote(""); toast("ok", `${c.cycle}: ${label.toLowerCase()} done.`); refresh(); }
    catch (e) { toast("error", (e as Error).message); }
    finally { setBusy(null); }
  };
  const forward = c.actions.filter((a) => !/^(back|reopen|unlock)/.test(a.id));
  const back = c.actions.filter((a) => /^(back|reopen|unlock)/.test(a.id));
  const ready = c.readiness.every((r) => r.rows > 0);

  return (
    <>
      <PageTitle title="Forecast cycles"
        sub="Each cycle is Open (loads and buyer edits allowed, recalculated on every change), Locked (no edits; FP&A reviews; can be unlocked) or Closed (numbers frozen, base for the next cycle)."
        right={<Button variant="primary" icon={<Plus className="size-4" />} onClick={() => setCreating(true)}
          disabled={!canDo(["fpa"], actor.role)} title={canDo(["fpa"], actor.role) ? undefined : "Only FP&A or the model owner can start a cycle"}>Start a new cycle</Button>} />

      <div className="grid gap-5 lg:grid-cols-[280px_minmax(0,1fr)]">
        <div className="card h-max overflow-hidden">
          <div className="border-b border-line px-4 py-3 text-[13px] font-semibold">All cycles</div>
          <ul>
            {[...cycles].reverse().map((x) => (
              <li key={x.cycle}>
                <button onClick={() => setCycle(x.cycle)} aria-current={x.cycle === c.cycle}
                  className={cx("flex w-full items-center justify-between gap-3 border-b border-line px-4 py-3 text-left last:border-0 hover:bg-surface-2", x.cycle === c.cycle && "bg-surface-2")}>
                  <span>
                    <span className="block text-[14px] font-semibold">{x.cycle}</span>
                    <span className="block text-[12px] text-muted">{x.settings.cycle_month} · {x.settings.actualised_quarters} quarters actualised</span>
                  </span>
                  <StateChip state={x.state} />
                </button>
              </li>
            ))}
          </ul>
        </div>

        <div className="space-y-5">
          <section className="card p-5">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div>
                <h2 className="text-[20px] font-semibold tracking-tight">{c.cycle} is <span className="text-warn-text">{STATE_LABEL[c.state]}</span></h2>
                <p className="mt-1 max-w-2xl text-[14px] text-ink-2">{STATE_HELP[c.state]}{c.frozen ? " Its numbers are frozen as they were at close." : ""}</p>
              </div>
              <Busy on={!!busy} text={busy === "calculate" ? "Running the calculation…" : "Working…"} />
            </div>
            <div className="mt-5"><Stepper state={c.state} /></div>

            {c.actions.length > 0 ? (
              <div className="mt-6 flex flex-wrap items-end gap-3 border-t border-line pt-5">
                <label className="min-w-[220px] flex-1">
                  <span className="mb-1 block text-[12px] font-medium text-muted">Note for the history (optional)</span>
                  <input className={inputCls} value={note} onChange={(e) => setNote(e.target.value)} placeholder="e.g. FX loaded late, agreed with treasury" />
                </label>
                {back.map((a) => <ActionButton key={a.id} a={a} role={actor.role} busy={busy} onRun={run} />)}
                {forward.map((a) => <ActionButton key={a.id} a={a} role={actor.role} busy={busy} onRun={run} primary />)}
              </div>
            ) : <p className="mt-6 border-t border-line pt-5 text-[13px] text-muted">Closed cycles can't move. Start a new cycle to plan the next one.</p>}
          </section>

          <div className="grid gap-5 xl:grid-cols-2">
            <section className="card p-5">
              <h3 className="text-[15px] font-semibold">Data needed for {c.cycle}</h3>
              <p className="mt-0.5 text-[12.5px] text-muted">The calculation can run once each of these has rows for this cycle.</p>
              <ul className="mt-3 divide-y divide-line">
                {c.readiness.map((r) => (
                  <li key={r.table} className="flex items-center justify-between gap-3 py-2 text-[13.5px]">
                    <span className="flex items-center gap-2">
                      {r.rows > 0 ? <CircleCheck className="size-4 text-fav-text" /> : <CircleDashed className="size-4 text-muted" />}{r.label}
                    </span>
                    <span className="flex items-center gap-3">
                      <span className="tnum text-muted">{r.rows ? `${r.rows.toLocaleString()} rows` : "not loaded"}</span>
                      <button onClick={() => go(`data-${r.table}`)} className="inline-flex items-center gap-1 text-[12.5px] font-medium text-ink-2 hover:text-ink">Open <ArrowRight className="size-3.5" /></button>
                    </span>
                  </li>
                ))}
              </ul>
              {!ready && <p className="mt-3 rounded-lg bg-warn-soft px-3 py-2 text-[12.5px] text-warn-text">Some data is still missing for this cycle.</p>}
            </section>

            <section className="card p-5">
              <h3 className="text-[15px] font-semibold">Settings</h3>
              <dl className="mt-3 grid grid-cols-[minmax(0,1fr)_auto] gap-x-4 gap-y-1.5 text-[13.5px]">
                {Object.entries(c.settings).filter(([k]) => k in SETTING_LABEL).map(([k, v]) => (
                  <div key={k} className="contents"><dt className="text-muted">{SETTING_LABEL[k]}</dt><dd className="text-right font-medium">{v === "" ? "–" : v}</dd></div>
                ))}
              </dl>
              <h3 className="mt-5 text-[15px] font-semibold">History</h3>
              <ol className="mt-2 space-y-1.5 text-[13px]">
                {[...c.history].reverse().map((h, i) => (
                  <li key={i} className="flex flex-wrap gap-x-2"><span className="tnum w-28 shrink-0 text-muted">{fmtTime(h.time)}</span>
                    <span><b className="font-medium">{STATE_LABEL[h.to]}</b> · {h.user}{h.note ? ` · ${h.note}` : ""}</span></li>
                ))}
              </ol>
            </section>
          </div>
        </div>
      </div>
      {creating && <NewCycle cycles={cycles} onClose={() => setCreating(false)} />}
    </>
  );
}

function ActionButton({ a, role, busy, onRun, primary }: { a: CycleInfo["actions"][number]; role: Role; busy: string | null; onRun: (id: string, label: string) => void; primary?: boolean }) {
  const ok = canDo(a.roles, role);
  return (
    <Button variant={primary ? "primary" : "secondary"} disabled={!ok || !!busy} onClick={() => onRun(a.id, a.label)}
      title={ok ? undefined : `Needs ${a.roles.map((r) => ROLE_LABEL[r]).join(" or ")}`}>{a.label}</Button>
  );
}

function NewCycle({ cycles, onClose }: { cycles: CycleInfo[]; onClose: () => void }) {
  const { actor, refresh, toast, setCycle } = usePlan();
  const last = cycles.at(-1)!;
  const [f, setF] = useState({ cycle: "", cycle_month: "", actualised_quarters: Number(last.settings.actualised_quarters || 0), copy_from: last.cycle });
  const [busy, setBusy] = useState(false);
  const submit = async () => {
    setBusy(true);
    try {
      const r = await plan.newCycle(f, actor);
      toast("ok", `${f.cycle} started from ${f.copy_from}. ${Object.values(r.copied).reduce((a, b) => a + b, 0)} planning rows carried forward.`);
      setCycle(f.cycle); refresh(); onClose();
    } catch (e) { toast("error", (e as Error).message); } finally { setBusy(false); }
  };
  return (
    <Modal title="Start a new cycle" onClose={onClose}
      footer={<><Button onClick={onClose}>Cancel</Button><Button variant="primary" onClick={submit} disabled={busy || !f.cycle || !f.cycle_month}>Start cycle</Button></>}>
      <form className="grid gap-4 sm:grid-cols-2" onSubmit={(e) => { e.preventDefault(); submit(); }}>
        <label><span className="mb-1 block text-[12px] font-medium text-muted">Cycle name</span>
          <input id="nc-name" className={inputCls} value={f.cycle} onChange={(e) => setF({ ...f, cycle: e.target.value })} placeholder="Dec-26" /></label>
        <label><span className="mb-1 block text-[12px] font-medium text-muted">Cycle month</span>
          <input id="nc-month" className={inputCls} value={f.cycle_month} onChange={(e) => setF({ ...f, cycle_month: e.target.value })} placeholder="2026-12" /></label>
        <label><span className="mb-1 block text-[12px] font-medium text-muted">Actualised quarters</span>
          <input id="nc-act" type="number" min={0} className={inputCls} value={f.actualised_quarters} onChange={(e) => setF({ ...f, actualised_quarters: Number(e.target.value) })} /></label>
        <label><span className="mb-1 block text-[12px] font-medium text-muted">Copy settings and planning input from</span>
          <select id="nc-from" className={inputCls} value={f.copy_from} onChange={(e) => setF({ ...f, copy_from: e.target.value })}>
            {cycles.map((c) => <option key={c.cycle}>{c.cycle}</option>)}
          </select></label>
      </form>
      <p className="mt-4 text-[13px] text-muted">The new cycle starts in Setup. Buyer quarter-on-quarter %, conversion cost, price indices, embedded exposure and overrides are copied as a starting point; forecast volume, FX, contract and commodity prices must be loaded.</p>
    </Modal>
  );
}
