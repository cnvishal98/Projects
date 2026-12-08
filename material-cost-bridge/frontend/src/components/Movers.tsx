import type { Mover } from "../lib/aggregate";
import { eur, pct } from "../lib/format";
import type { SignMode } from "../lib/types";
import { cx } from "./ui";

export function Movers({ items, sign, onPick, active }: {
  items: Mover[]; sign: SignMode; onPick: (label: string) => void; active: string[];
}) {
  if (!items.length) return <div className="grid h-full place-items-center py-10 text-[13px] text-muted">No movement for this selection</div>;
  const max = Math.max(...items.map((m) => Math.abs(m.value))) || 1;
  return (
    <ol className="flex flex-col gap-0.5">
      {items.map((m) => {
        const share = Math.abs(m.value) / max;
        const up = m.value > 0;
        const shown = sign === "spend" ? m.value : -m.value;
        const on = active.includes(m.label);
        return (
          <li key={m.label}>
            <button onClick={() => onPick(m.label)} title={`Filter to ${m.label}`}
              className={cx("group grid w-full grid-cols-[minmax(0,11rem)_1fr_6.6rem] items-center gap-3 rounded-lg px-2 py-[6px] text-left transition-colors hover:bg-surface-2", on && "bg-surface-2")}>
              <span className="truncate text-[13px] font-medium text-ink" title={m.label}>{m.label}</span>
              <span className="relative h-[18px]">
                <span className="absolute inset-y-0 left-1/2 w-px bg-line-strong" />
                <span className={cx("absolute top-[3px] h-3 transition-all duration-300", up ? "left-1/2 rounded-r-[4px] bg-adv" : "right-1/2 rounded-l-[4px] bg-fav")}
                  style={{ width: `${Math.max(share * 50, 0.8)}%` }} />
              </span>
              <span className="tnum text-right text-[13px] font-semibold text-ink">
                {eur(shown, true)}
                {m.sums.base_spend !== 0 && <span className="ml-1.5 text-[11px] font-normal text-muted">{pct(m.value / m.sums.base_spend)}</span>}
              </span>
            </button>
          </li>
        );
      })}
    </ol>
  );
}
