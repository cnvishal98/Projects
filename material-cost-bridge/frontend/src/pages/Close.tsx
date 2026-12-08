import { Check, Lock, LockOpen, Snowflake } from "lucide-react";
import { CycleActions } from "../components/CycleActions";
import { fmtTime, PageTitle, StateChip } from "../components/plan-ui";
import { cx } from "../components/ui";
import { STATE_HELP, STATE_LABEL, STATE_ORDER, type State } from "../lib/plan";
import { useCycle } from "../lib/planCtx";

const ICON: Record<State, typeof Lock> = { open: LockOpen, locked: Lock, closed: Snowflake };

/** Step 5: the cycle's status, lock / unlock / close, and its history. */
export default function ClosePage() {
  const c = useCycle();
  if (!c) return null;
  const at = STATE_ORDER.indexOf(c.state);
  return (
    <>
      <PageTitle title={<>Lock and close {c.cycle}</>}
        sub="When the forecast is agreed, lock the cycle so nothing changes while the numbers are presented. Unlock it for a correction. Closing freezes the numbers for good; the closed cycle becomes the base for the next cycle on cycle." />

      <section className="card p-5">
        <div className="flex flex-wrap items-center gap-3">
          <h2 className="text-[20px] font-semibold tracking-tight">{c.cycle} is</h2><StateChip state={c.state} />
        </div>
        <p className="mt-1 max-w-2xl text-[14px] text-ink-2">{STATE_HELP[c.state]}{c.frozen ? " Its numbers are frozen as they were at close." : ""}</p>

        <ol className="mt-6 grid gap-3 sm:grid-cols-3">
          {STATE_ORDER.map((s, i) => {
            const I = ICON[s];
            return (
              <li key={s} className={cx("rounded-xl border px-4 py-3", i === at ? "border-ink bg-surface-2" : "border-line")}>
                <div className={cx("flex items-center gap-2 text-[14px] font-semibold", i > at && "text-muted")}>
                  {i < at ? <Check className="size-4" /> : <I className="size-4" />}{STATE_LABEL[s]}
                </div>
                <p className="mt-1 text-[12.5px] text-muted">{STATE_HELP[s]}</p>
              </li>
            );
          })}
        </ol>

        <div className="mt-6 border-t border-line pt-5"><CycleActions c={c} /></div>
      </section>

      <section className="card mt-5 p-5">
        <h3 className="text-[15px] font-semibold">History of {c.cycle}</h3>
        <ol className="mt-2 space-y-1.5 text-[13px]">
          {[...c.history].reverse().map((h, i) => (
            <li key={i} className="flex flex-wrap gap-x-2"><span className="tnum w-32 shrink-0 text-muted">{fmtTime(h.time)}</span>
              <span><b className="font-medium">{STATE_LABEL[h.to]}</b> · {h.user}{h.note ? ` · ${h.note}` : ""}</span></li>
          ))}
        </ol>
      </section>
    </>
  );
}
