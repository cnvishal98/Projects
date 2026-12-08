import { useState } from "react";
import { plan } from "../lib/data";
import { canDo, ROLE_LABEL, type CycleInfo } from "../lib/plan";
import { usePlan } from "../lib/planCtx";
import { Busy, inputCls } from "./plan-ui";
import { Button } from "./ui";

/** Lock / unlock / close the cycle, with an optional note for its history. */
export function CycleActions({ c, compact }: { c: CycleInfo; compact?: boolean }) {
  const { actor, refresh, toast } = usePlan();
  const [busy, setBusy] = useState<string | null>(null);
  const [note, setNote] = useState("");
  const run = async (action: string, label: string) => {
    if (action === "close" && !confirm(`Close ${c.cycle}? Its numbers are frozen for good and it becomes the base for the next cycle.`)) return;
    setBusy(action);
    try { await plan.act(c.cycle, action, actor, note); setNote(""); toast("ok", `${c.cycle}: ${label.toLowerCase()} done.`); refresh(); }
    catch (e) { toast("error", (e as Error).message); }
    finally { setBusy(null); }
  };
  if (!c.actions.length) return <p className="text-[13px] text-muted">{c.cycle} is closed: its numbers are frozen.</p>;
  return (
    <div className="flex flex-wrap items-end gap-3">
      {!compact && (
        <label className="min-w-[220px] flex-1">
          <span className="mb-1 block text-[12px] font-medium text-muted">Note for the history (optional)</span>
          <input className={inputCls} value={note} onChange={(e) => setNote(e.target.value)} placeholder="e.g. Agreed with procurement leadership on 9 Dec" />
        </label>
      )}
      {[...c.actions].sort((a) => (a.id === "unlock" ? -1 : 1)).map((a) => {
        const ok = canDo(a.roles, actor.role);
        return (
          <Button key={a.id} variant={a.id === "unlock" ? "secondary" : "primary"} disabled={!ok || !!busy} onClick={() => run(a.id, a.label)}
            title={ok ? undefined : `Needs ${a.roles.map((r) => ROLE_LABEL[r]).join(" or ")}`}>{a.label}</Button>
        );
      })}
      <Busy on={!!busy} text="Working…" />
    </div>
  );
}
