import { Fragment, useMemo } from "react";
import { fyOf, qIndex, qLabel } from "../lib/aggregate";
import { eur, pct, vol } from "../lib/format";
import type { Line } from "../lib/types";
import { CardHeader, cx } from "./ui";

interface Row { q: string; actual: boolean; vol: number; spend: number; baseSpend: number; baseVol: number; priced: number; basePriced: number }

const priceChange = (r: Pick<Row, "spend" | "vol" | "baseSpend" | "baseVol">) => {
  const p1 = r.vol ? r.spend / r.vol : 0, p0 = r.baseVol ? r.baseSpend / r.baseVol : 0;
  return p0 && p1 ? p1 / p0 - 1 : NaN;
};

/** Forecast by quarter and year: this cycle's spend and volume next to a base cycle's, actual quarters marked,
 *  year totals and growth on the year before. Works on cycle-on-cycle lines (base = the base cycle). */
export function Outlook({ lines, current, base, actualised }: { lines: Line[]; current: string; base: string; actualised: Set<string> }) {
  const rows = useMemo(() => {
    const g = new Map<string, Row>();
    for (const l of lines) {
      const r = g.get(l.quarter) ?? { q: l.quarter, actual: actualised.has(l.quarter), vol: 0, spend: 0, baseSpend: 0, baseVol: 0, priced: 0, basePriced: 0 };
      r.vol += l.cur_volume; r.spend += l.cur_spend; r.baseSpend += l.base_spend; r.baseVol += l.base_volume;
      g.set(l.quarter, r);
    }
    return [...g.values()].sort((a, b) => qIndex(a.q) - qIndex(b.q));
  }, [lines, actualised]);
  const years = useMemo(() => {
    const out: { fy: string; rows: Row[]; tot: Row }[] = [];
    for (const r of rows) {
      const fy = fyOf(r.q);
      let y = out.find((x) => x.fy === fy);
      if (!y) { y = { fy, rows: [], tot: { q: fy, actual: true, vol: 0, spend: 0, baseSpend: 0, baseVol: 0, priced: 0, basePriced: 0 } }; out.push(y); }
      y.rows.push(r);
      y.tot.vol += r.vol; y.tot.spend += r.spend; y.tot.baseSpend += r.baseSpend; y.tot.baseVol += r.baseVol;
      y.tot.actual &&= r.actual;
    }
    return out;
  }, [rows]);
  const left = useMemo(() => lines.reduce((a, l) => a + (l.excluded_spend ?? 0), 0), [lines]);
  const max = Math.max(1, ...rows.flatMap((r) => [r.spend, r.baseSpend]));

  return (
    <div className="space-y-5">
      <section className="card overflow-hidden">
        <CardHeader title={`Spend by quarter: ${current} vs ${base}`} subtitle="Shaded quarters are actuals · bars to scale" />
        <div className="flex items-end gap-1.5 overflow-x-auto px-5 pb-4 pt-4" style={{ minHeight: 210 }}>
          {rows.map((r) => (
            <div key={r.q} className="flex min-w-[46px] flex-1 flex-col items-center gap-1" title={`${qLabel(r.q)}: ${eur(r.spend)} (${base}: ${eur(r.baseSpend)})`}>
              <div className="flex h-[150px] w-full items-end justify-center gap-[3px]">
                <span className="w-[42%] rounded-t-[3px] bg-surface-3" style={{ height: `${(r.baseSpend / max) * 100}%` }} />
                <span className={cx("w-[42%] rounded-t-[3px]", r.actual ? "bg-ink-2" : "bg-ink-2/45")} style={{ height: `${(r.spend / max) * 100}%` }} />
              </div>
              <span className={cx("text-[11px]", r.actual ? "font-medium text-ink-2" : "text-muted")}>{r.q.replace("FY", "").replace("-", " ")}</span>
            </div>
          ))}
        </div>
        <div className="flex flex-wrap gap-4 border-t border-line px-5 py-2.5 text-[12px] text-muted">
          <span className="flex items-center gap-1.5"><span className="size-2.5 rounded-[3px] bg-surface-3" />{base}</span>
          <span className="flex items-center gap-1.5"><span className="size-2.5 rounded-[3px] bg-ink-2" />{current} actual</span>
          <span className="flex items-center gap-1.5"><span className="size-2.5 rounded-[3px] bg-ink-2/45" />{current} forecast</span>
        </div>
      </section>

      <section className="card overflow-x-auto">
        <table className="w-full min-w-[860px] text-[13px]">
          <thead><tr className="border-b border-line bg-surface-2/60 text-right text-[12px] text-muted">
            <th className="px-4 py-2.5 text-left font-medium">Quarter</th>
            <th className="px-2 py-2.5 font-medium">Volume</th>
            <th className="px-2 py-2.5 font-medium">Spend {current}</th>
            <th className="px-2 py-2.5 font-medium">Spend {base}</th>
            <th className="px-2 py-2.5 font-medium">Change</th>
            <th className="px-2 py-2.5 font-medium">Change %</th>
            <th className="px-2 py-2.5 font-medium" title="Average price per unit, this cycle against the previous cycle">Avg price</th>
            <th className="px-4 py-2.5 font-medium" title="This cycle's spend against the same period a year earlier">vs year before</th>
          </tr></thead>
          <tbody>
            {years.map((y, yi) => {
              const prev = years[yi - 1];
              return (
                <Fragment key={y.fy}>
                  {y.rows.map((r) => {
                    const py = rows.find((x) => qIndex(x.q) === qIndex(r.q) - 4);
                    return <Tr key={r.q} label={<>{qLabel(r.q)} <span className="text-[11.5px] text-muted">{r.actual ? "actual" : "forecast"}</span></>} r={r} yoy={py ? r.spend / py.spend - 1 : NaN} />;
                  })}
                  <Tr label={<b>{y.fy} {y.tot.actual ? "actual" : y.rows.some((r) => r.actual) ? "actual + forecast" : "forecast"}</b>} r={y.tot}
                    yoy={prev && prev.rows.length === y.rows.length ? y.tot.spend / prev.tot.spend - 1 : NaN} strong />
                </Fragment>
              );
            })}
          </tbody>
        </table>
        <p className="border-t border-line px-4 py-2 text-[12px] text-muted">All values in EUR. Change is this cycle minus the previous cycle: a cost increase is +. Volume is in each key's own unit, summed.
          {left >= 0.5 && <> Forecast spend of {eur(left)} is left out by the price limits (see Check the forecast).</>}</p>
      </section>
    </div>
  );
}

function Tr({ label, r, yoy, strong }: { label: React.ReactNode; r: Row; yoy: number; strong?: boolean }) {
  const ch = r.spend - r.baseSpend;
  const pc = priceChange(r);
  const tone = (v: number) => (Number.isFinite(v) && Math.abs(v) > 0.0005 ? (v > 0 ? "text-adv-text" : "text-fav-text") : "text-muted");
  return (
    <tr className={cx("border-b border-line last:border-0", strong && "bg-surface-2/60 font-semibold")}>
      <td className="px-4 py-2">{label}</td>
      <td className="tnum px-2 py-2 text-right">{vol(r.vol)}</td>
      <td className="tnum px-2 py-2 text-right">{eur(r.spend)}</td>
      <td className="tnum px-2 py-2 text-right text-ink-2">{eur(r.baseSpend)}</td>
      <td className={cx("tnum px-2 py-2 text-right", tone(ch))}>{eur(ch, true)}</td>
      <td className={cx("tnum px-2 py-2 text-right", tone(ch))}>{r.baseSpend ? pct(ch / r.baseSpend) : "–"}</td>
      <td className={cx("tnum px-2 py-2 text-right", tone(pc))}>{pct(pc)}</td>
      <td className={cx("tnum px-4 py-2 text-right", tone(yoy))}>{pct(yoy)}</td>
    </tr>
  );
}
