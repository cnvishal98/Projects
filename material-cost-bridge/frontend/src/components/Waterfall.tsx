import { useState } from "react";
import { type Sums, spendEffect } from "../lib/aggregate";
import { eur, pct } from "../lib/format";
import { DRIVERS, METRIC_HELP, METRIC_LABEL, type Metric, type SignMode } from "../lib/types";
import { ChartTooltip, TipRow, cx, useSize } from "./ui";

interface Step { id: "base" | "current" | Metric | "unexplained"; label: string; short: string; total?: boolean; v: number; a: number; b: number }

export function niceTicks(lo: number, hi: number, n = 4): number[] {
  const span = hi - lo || 1;
  const raw = span / n;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= raw) ?? raw;
  const out: number[] = [];
  for (let v = Math.ceil(lo / step) * step; v <= hi + 1e-9; v += step) out.push(v);
  return out;
}

export function Waterfall({ sums, baseName, curName, sign, focus, onFocus }: {
  sums: Sums; baseName: string; curName: string; sign: SignMode; focus: Metric; onFocus: (m: Metric) => void;
}) {
  const [ref, { w, h: ch }] = useSize<HTMLDivElement>();
  const [hover, setHover] = useState<number | null>(null);
  const H = Math.max(320, ch);

  const steps: Step[] = [];
  let run = sums.base_spend;
  steps.push({ id: "base", label: "Base spend", short: "Base", total: true, v: run, a: run, b: run });
  for (const d of DRIVERS) {
    const v = spendEffect(sums, d);
    steps.push({ id: d, label: METRIC_LABEL[d], short: { volume: "Vol", nmci: "NMCI", direct_fx: "Dir FX", embedded_fx: "Emb FX" }[d], v, a: run, b: run + v });
    run += v;
  }
  const u = spendEffect(sums, "unexplained");
  if (Math.abs(u) >= 0.5) { steps.push({ id: "unexplained", label: "Unexplained", short: "Unexpl.", v: u, a: run, b: run + u }); run += u; }
  steps.push({ id: "current", label: "Current spend", short: "Current", total: true, v: sums.cur_spend, a: sums.cur_spend, b: sums.cur_spend });

  const sm = w < 560;
  const L = sm ? 8 : 64, R = 12, T = 34, B = 50;
  const cw = Math.max(0, w - L - R), ph = H - T - B;
  const levels = steps.flatMap((s) => (s.total ? [s.v] : [s.a, s.b]));
  const mn = Math.min(...levels), mx = Math.max(...levels);
  const span = mx - mn || Math.abs(mx) * 0.1 || 1;
  const lo = Math.max(0, mn - span * 0.55), hi = mx + span * 0.22;
  const cropped = lo > 0;
  const y = (v: number) => T + ((hi - v) / (hi - lo || 1)) * ph;
  const slot = cw / steps.length;
  const bw = Math.max(14, Math.min(slot * 0.52, 52));
  const ticks = niceTicks(lo, hi, 4);
  const display = (s: Step) => (s.total ? eur(s.v) : eur(sign === "spend" ? s.v : -s.v, true));
  const color = (s: Step) => (s.total ? "var(--total)" : s.id === "unexplained" ? "url(#hatch)" : s.v > 0 ? "var(--adv)" : "var(--fav)");
  const hs = hover != null ? steps[hover] : null;
  const change = sums.cur_spend - sums.base_spend;

  return (
    <div ref={ref} className="relative h-full min-h-[320px] w-full select-none" onMouseLeave={() => setHover(null)}>
      {w > 0 && (
        <svg width={w} height={H} role="img" aria-label={`Waterfall from base spend ${eur(sums.base_spend)} to current spend ${eur(sums.cur_spend)}`}>
          <defs>
            <pattern id="hatch" width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
              <rect width="6" height="6" fill="var(--surface-3)" />
              <line x1="0" y1="0" x2="0" y2="6" stroke="var(--muted)" strokeWidth="2" />
            </pattern>
          </defs>
          {!sm && ticks.map((t) => (
            <g key={t}>
              <line x1={L} x2={w - R} y1={y(t)} y2={y(t)} stroke="var(--grid)" />
              <text x={L - 10} y={y(t) + 4} textAnchor="end" fontSize={11} fill="var(--muted)" className="tnum">{eur(t)}</text>
            </g>
          ))}
          <line x1={L} x2={w - R} y1={T + ph} y2={T + ph} stroke="var(--axis)" />
          {steps.map((s, i) => {
            const x = L + slot * i + (slot - bw) / 2;
            const top = s.total ? s.v : Math.max(s.a, s.b);
            const bot = s.total ? lo : Math.min(s.a, s.b);
            const h = Math.max(2, y(bot) - y(top));
            const isFocus = !s.total && s.id === focus;
            const dim = hover != null && hover !== i;
            const next = steps[i + 1];
            const clickable = !s.total && s.id !== "unexplained";
            const end = s.total ? s.v : s.b;
            return (
              <g key={s.id}
                onMouseEnter={() => setHover(i)}
                onClick={() => clickable && onFocus(s.id as Metric)}
                style={{ cursor: clickable ? "pointer" : "default" }}
                tabIndex={0}
                role="button"
                aria-label={`${s.label}: ${display(s)}`}
                onFocus={() => setHover(i)}
                onBlur={() => setHover(null)}
                onKeyDown={(e) => { if ((e.key === "Enter" || e.key === " ") && clickable) { e.preventDefault(); onFocus(s.id as Metric); } }}
                className="outline-none">
                <rect x={L + slot * i + 2} y={T - 26} width={slot - 4} height={ph + 26 + 44} rx={10}
                  fill={isFocus ? "var(--surface-2)" : hover === i ? "color-mix(in srgb, var(--surface-2) 60%, transparent)" : "transparent"} />
                <rect className="bar-anim" x={x} y={y(top)} width={bw} height={h} rx={s.total ? 4 : 3}
                  fill={color(s)} opacity={dim ? 0.45 : 1} />
                {s.total && cropped && (
                  <g stroke="var(--surface)" strokeWidth={3}>
                    <line x1={x - 2} x2={x + bw + 2} y1={y(lo) - 10} y2={y(lo) - 16} />
                    <line x1={x - 2} x2={x + bw + 2} y1={y(lo) - 17} y2={y(lo) - 23} />
                  </g>
                )}
                {next && (
                  <line x1={x + bw} x2={L + slot * (i + 1) + (slot - bw) / 2} y1={y(end)} y2={y(end)}
                    stroke="var(--axis)" strokeDasharray="3 3" />
                )}
                <text x={x + bw / 2} y={y(top) - 8} textAnchor="middle" fontSize={sm ? 11 : 12.5} fontWeight={650} fill="var(--ink)" className="tnum">
                  {display(s)}
                </text>
                <text x={x + bw / 2} y={T + ph + 20} textAnchor="middle" fontSize={sm ? 11 : 12} fontWeight={isFocus ? 650 : 500}
                  fill={isFocus ? "var(--ink)" : "var(--ink-2)"}>{sm ? s.short : s.label}</text>
                {!s.total && !sm && sums.base_spend !== 0 && (
                  <text x={x + bw / 2} y={T + ph + 36} textAnchor="middle" fontSize={11} fill="var(--muted)" className="tnum">
                    {pct(s.v / sums.base_spend)}
                  </text>
                )}
                {s.total && !sm && (
                  <text x={x + bw / 2} y={T + ph + 36} textAnchor="middle" fontSize={11} fill="var(--muted)">
                    {s.id === "base" ? baseName.split(" · ")[0] : curName.split(" · ")[0]}
                  </text>
                )}
              </g>
            );
          })}
        </svg>
      )}
      {hs && hover != null && (
        <ChartTooltip x={L + slot * hover + slot / 2} y={Math.min(y(hs.total ? hs.v : Math.max(hs.a, hs.b)) + 30, H - 70)} w={w}>
          <div className="mb-1 font-semibold text-ink">{hs.label}</div>
          {hs.total ? (
            <>
              <TipRow label={hs.id === "base" ? baseName : curName} value={eur(hs.v)} strong />
              {hs.id === "current" && <TipRow label="Change vs base" value={`${eur(change, true)} (${pct(sums.base_spend ? change / sums.base_spend : 0)})`} />}
            </>
          ) : (
            <>
              <TipRow label="Effect on spend" value={eur(hs.v, true)} strong={sign === "spend"} />
              <TipRow label="Anaplan sign (saving +)" value={eur(-hs.v, true)} strong={sign === "anaplan"} />
              {change !== 0 && <TipRow label="Share of total change" value={pct(hs.v / change, false)} />}
              <p className="mt-1.5 max-w-[16rem] text-[11.5px] leading-snug text-muted">{METRIC_HELP[hs.id as Metric | "unexplained"]}</p>
              {hs.id !== "unexplained" && <p className={cx("mt-1 text-[11px] font-medium text-ink-2")}>Click to break this down</p>}
            </>
          )}
        </ChartTooltip>
      )}
      {cropped && !sm && (
        <div className="pointer-events-none absolute left-0 top-0 text-[10.5px] text-muted">Axis starts at {eur(lo)}</div>
      )}
    </div>
  );
}
