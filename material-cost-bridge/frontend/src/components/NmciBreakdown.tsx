import { useMemo, useState } from "react";
import { eur, pct } from "../lib/format";
import { NMCI_HELP, NMCI_LABEL, NMCI_PARTS, nmciPart, type Line, type Mode, type NmciPart, type SignMode } from "../lib/types";
import { cx } from "./ui";

const MODULE: Record<Mode, string> = { coc: "07.02", yoy: "07.01", qoq: "07.03" };

/** NMCI split into its causes for the selected lines. Values kept in the Anaplan sign; shown per `sign`. */
export function NmciBreakdown({ lines, mode, sign, baseSpend }: { lines: Line[]; mode: Mode; sign: SignMode; baseSpend: number }) {
  const parts = NMCI_PARTS[mode];
  const rows = useMemo(() => parts.map((p) => ({ p, v: lines.reduce((a, l) => a + nmciPart(l, p), 0) })), [lines, parts]);
  const total = lines.reduce((a, l) => a + l.nmci, 0);
  const [active, setActive] = useState<NmciPart | null>(null);
  const shown = (v: number) => (sign === "spend" ? -v : v);
  const max = Math.max(...rows.map((r) => Math.abs(r.v)), 1);
  const top = [...rows].filter((r) => Math.abs(r.v) >= 0.5).sort((a, b) => Math.abs(b.v) - Math.abs(a.v));
  const focus = active ?? top[0]?.p ?? null;
  const fv = rows.find((r) => r.p === focus)?.v ?? 0;

  if (!lines.length) return <div className="grid place-items-center py-10 text-[13px] text-muted">No lines in this selection</div>;
  return (
    <div className="grid gap-6 lg:grid-cols-[minmax(0,1.5fr)_minmax(260px,1fr)]">
      <ol className="flex flex-col gap-0.5" onMouseLeave={() => setActive(null)}>
        {rows.map(({ p, v }) => {
          const cost = -v > 0;                                  // effect on spend
          const share = Math.abs(v) / max;
          const zero = Math.abs(v) < 0.5;
          return (
            <li key={p}>
              <button onMouseEnter={() => setActive(p)} onFocus={() => setActive(p)} onClick={() => setActive(p)}
                className={cx("grid w-full grid-cols-[minmax(0,12rem)_1fr_6.6rem] items-center gap-3 rounded-lg px-2 py-[6px] text-left transition-colors hover:bg-surface-2",
                  focus === p && "bg-surface-2", p === "others" && "mt-1 border-t border-dashed border-line pt-2")}>
                <span className={cx("truncate text-[13px]", zero ? "text-muted" : "font-medium text-ink")}>{NMCI_LABEL[p]}</span>
                <span className="relative h-[18px]">
                  <span className="absolute inset-y-0 left-1/2 w-px bg-line-strong" />
                  {!zero && <span className={cx("absolute top-[3px] h-3 transition-all duration-300", cost ? "left-1/2 rounded-r-[4px] bg-adv" : "right-1/2 rounded-l-[4px] bg-fav")}
                    style={{ width: `${Math.max(share * 50, 0.8)}%` }} />}
                </span>
                <span className={cx("tnum text-right text-[13px]", zero ? "text-muted" : "font-semibold text-ink")}>{zero ? "–" : eur(shown(v), true)}</span>
              </button>
            </li>
          );
        })}
        <li className="mt-1 grid grid-cols-[minmax(0,12rem)_1fr_6.6rem] items-center gap-3 border-t border-line px-2 pt-2 text-[13px]">
          <span className="font-semibold">NMCI</span><span />
          <span className="tnum text-right font-semibold">{eur(shown(total), true)}</span>
        </li>
      </ol>

      <aside className="rounded-xl bg-surface-2 px-4 py-4 text-[13px] leading-relaxed">
        {focus ? (
          <>
            <div className="text-[11px] font-semibold uppercase tracking-[0.06em] text-muted">{active ? "Selected part" : "Largest part"}</div>
            <div className="mt-1 flex items-baseline justify-between gap-3">
              <span className="text-[15px] font-semibold">{NMCI_LABEL[focus]}</span>
              <span className={cx("tnum font-semibold", -fv > 0.5 ? "text-adv-text" : -fv < -0.5 ? "text-fav-text" : "text-muted")}>{eur(shown(fv), true)}</span>
            </div>
            {Math.abs(fv) >= 0.5 && baseSpend !== 0 && <div className="text-[12px] text-muted">{pct(-fv / baseSpend)} of base spend</div>}
            <p className="mt-2 text-ink-2">{NMCI_HELP[focus]}</p>
            {mode === "qoq" && focus === "feedstock_override" && (
              <p className="mt-2 rounded-lg bg-warn-soft px-3 py-2 text-[12px] text-warn-text">
                Open question for the model owner: in the Anaplan 07.03 formula the −1 covers the whole IF, so this part equals
                −2 × previous price × feedstock index × volume even with no override. Others offsets it, so NMCI is unaffected.
              </p>
            )}
          </>
        ) : <p className="text-muted">NMCI is zero in this selection.</p>}
        <p className="mt-3 border-t border-line pt-3 text-[12px] text-muted">
          Parts follow the Anaplan {MODULE[mode]} impact module and always add up to NMCI; "Others" is what the named parts don't cover. Hover a row to read what it means.
        </p>
      </aside>
    </div>
  );
}
