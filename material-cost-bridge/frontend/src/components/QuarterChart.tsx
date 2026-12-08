import { useState } from "react";
import { type Sums, qLabel, spendEffect } from "../lib/aggregate";
import { eur } from "../lib/format";
import { DRIVERS, METRIC_LABEL, type Metric, type SignMode } from "../lib/types";
import { ChartTooltip, TipRow, useSize } from "./ui";
import { niceTicks } from "./Waterfall";

export function QuarterChart({ data, metric, sign, selected, actualised, onPick }: {
  data: { quarter: string; sums: Sums }[]; metric: Metric; sign: SignMode; selected: Set<string>;
  actualised: Set<string>; onPick: (q: string) => void;
}) {
  const [ref, { w }] = useSize<HTMLDivElement>();
  const [hover, setHover] = useState<number | null>(null);
  const H = 240, L = 58, R = 8, T = 22, B = 44;
  const cw = Math.max(0, w - L - R), ph = H - T - B;
  const vals = data.map((d) => spendEffect(d.sums, metric));
  const shown = (v: number) => (sign === "spend" || metric === "change" ? v : -v);
  const mx = Math.max(0, ...vals), mn = Math.min(0, ...vals);
  const pad = (mx - mn || 1) * 0.15;
  const ticks = niceTicks(mn - (mn < 0 ? pad : 0), mx + (mx > 0 ? pad : 0), 4);
  const lo = Math.min(ticks[0], mn < 0 ? mn - pad * 1.3 : 0), hi = Math.max(ticks[ticks.length - 1], mx > 0 ? mx + pad : 0);
  const y = (v: number) => T + ((hi - v) / (hi - lo || 1)) * ph;
  const slot = data.length ? cw / data.length : 0;
  const bw = Math.max(8, Math.min(slot * 0.46, 34));
  const hd = hover != null ? data[hover] : null;

  return (
    <div ref={ref} className="relative w-full select-none" style={{ height: H }} onMouseLeave={() => setHover(null)}>
      {w > 0 && (
        <svg width={w} height={H} role="img" aria-label={`${METRIC_LABEL[metric]} by quarter`}>
          {ticks.map((t) => (
            <g key={t}>
              <line x1={L} x2={w - R} y1={y(t)} y2={y(t)} stroke={t === 0 ? "var(--axis)" : "var(--grid)"} />
              <text x={L - 10} y={y(t) + 4} textAnchor="end" fontSize={11} fill="var(--muted)" className="tnum">{eur(sign === "spend" || metric === "change" ? t : -t)}</text>
            </g>
          ))}
          {data.map((d, i) => {
            const v = vals[i];
            const x = L + slot * i + (slot - bw) / 2;
            const top = y(Math.max(v, 0)), bot = y(Math.min(v, 0));
            const sel = selected.has(d.quarter);
            const r = Math.min(4, (bot - top) / 2);
            const pos = v >= 0;
            // rounded data-end, square at the zero baseline
            const path = Math.abs(bot - top) < 1 ? "" : pos
              ? `M${x},${bot} V${top + r} Q${x},${top} ${x + r},${top} H${x + bw - r} Q${x + bw},${top} ${x + bw},${top + r} V${bot} Z`
              : `M${x},${top} V${bot - r} Q${x},${bot} ${x + r},${bot} H${x + bw - r} Q${x + bw},${bot} ${x + bw},${bot - r} V${top} Z`;
            return (
              <g key={d.quarter} onMouseEnter={() => setHover(i)} onClick={() => onPick(d.quarter)} style={{ cursor: "pointer" }}
                tabIndex={0} role="button" aria-label={`${qLabel(d.quarter)}: ${eur(shown(v), true)}`}
                onFocus={() => setHover(i)} onBlur={() => setHover(null)}
                onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); onPick(d.quarter); } }} className="outline-none">
                <rect x={L + slot * i + 2} y={T - 14} width={slot - 4} height={ph + 14 + 40} rx={8}
                  fill={hover === i ? "var(--surface-2)" : sel ? "color-mix(in srgb, var(--surface-2) 70%, transparent)" : "transparent"} />
                {path && <path d={path} fill={v > 0 ? "var(--adv)" : "var(--fav)"} opacity={sel ? 1 : 0.38} />}
                {Math.abs(v) >= 0.5 && slot > 44 && (
                  <text x={x + bw / 2} y={pos ? top - 6 : bot + 14} textAnchor="middle" fontSize={11} fontWeight={600}
                    fill={sel ? "var(--ink)" : "var(--muted)"} className="tnum">{eur(shown(v), true)}</text>
                )}
                <text x={x + bw / 2} y={T + ph + 18} textAnchor="middle" fontSize={11.5} fontWeight={sel ? 650 : 500}
                  fill={sel ? "var(--ink)" : "var(--ink-2)"}>{slot > 60 ? qLabel(d.quarter) : d.quarter.split("-")[1]}</text>
                <text x={x + bw / 2} y={T + ph + 33} textAnchor="middle" fontSize={10} fill="var(--muted)" letterSpacing="0.04em">
                  {slot > 58 ? (actualised.has(d.quarter) ? "ACTUAL" : "FCST") : actualised.has(d.quarter) ? "A" : "F"}
                </text>
              </g>
            );
          })}
        </svg>
      )}
      {hd && hover != null && (
        <ChartTooltip x={L + slot * hover + slot / 2} y={y(Math.max(vals[hover], 0)) + 20} w={w}>
          <div className="mb-1 flex items-center justify-between gap-4">
            <span className="font-semibold text-ink">{qLabel(hd.quarter)}</span>
            <span className="text-[10.5px] font-medium uppercase tracking-wide text-muted">{actualised.has(hd.quarter) ? "Actual" : "Forecast"}</span>
          </div>
          <TipRow label="Base spend" value={eur(hd.sums.base_spend)} />
          <TipRow label="Current spend" value={eur(hd.sums.cur_spend)} />
          <div className="my-1 border-t border-line" />
          {DRIVERS.map((d) => {
            const v = spendEffect(hd.sums, d);
            return <TipRow key={d} label={METRIC_LABEL[d]} value={eur(sign === "spend" ? v : -v, true)} strong={d === metric} swatch={v > 0 ? "var(--adv)" : "var(--fav)"} />;
          })}
          {Math.abs(hd.sums.unexplained) >= 0.5 && <TipRow label="Unexplained" value={eur(sign === "spend" ? -hd.sums.unexplained : hd.sums.unexplained, true)} />}
          <div className="my-1 border-t border-line" />
          <TipRow label="Total change" value={eur(hd.sums.cur_spend - hd.sums.base_spend, true)} strong={metric === "change"} />
          <p className="mt-1 text-[11px] font-medium text-ink-2">Click to view this quarter</p>
        </ChartTooltip>
      )}
    </div>
  );
}
