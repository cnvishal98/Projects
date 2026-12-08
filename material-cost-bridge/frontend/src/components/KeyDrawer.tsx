import { TriangleAlert, X } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { qIndex, qLabel, spendEffect, sum } from "../lib/aggregate";
import { eur, pct, price as fmtPrice, vol } from "../lib/format";
import { DRIVERS, METRIC_HELP, METRIC_LABEL, NMCI_HELP, NMCI_LABEL, NMCI_PARTS, nmciPart, type Line, type Mode, type SignMode } from "../lib/types";
import { ChartTooltip, TipRow, cx, useSize } from "./ui";

const BASE_WORD: Record<Mode, string> = { coc: "Base cycle", yoy: "Prior year", qoq: "Prior quarter" };

export function KeyDrawer({ keyId, lines, selected, mode, sign, onClose }: {
  keyId: string; lines: Line[]; selected: Set<string>; mode: Mode; sign: SignMode; onClose: () => void;
}) {
  const rows = useMemo(() => lines.filter((l) => l.key === keyId).sort((a, b) => qIndex(a.quarter) - qIndex(b.quarter)), [lines, keyId]);
  const inPeriod = rows.filter((r) => selected.has(r.quarter));
  const s = sum(inPeriod);
  const a = rows[0];
  useEffect(() => {
    const k = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    document.addEventListener("keydown", k);
    return () => document.removeEventListener("keydown", k);
  }, [onClose]);
  if (!a) return null;
  const show = (v: number) => (sign === "spend" ? v : -v);
  const change = s.cur_spend - s.base_spend;
  const causes = [...new Set(inPeriod.map((r) => r.cause).filter(Boolean))] as string[];

  return (
    <div className="fixed inset-0 z-50 flex justify-end" role="dialog" aria-modal="true" aria-label={`Key ${keyId}`}>
      <div className="anim-fade absolute inset-0 bg-black/25 backdrop-blur-[1px]" onClick={onClose} />
      <aside className="anim-slide relative flex h-full w-full max-w-[680px] flex-col overflow-hidden border-l border-line bg-surface shadow-pop">
        <header className="flex items-start justify-between gap-4 border-b border-line px-6 py-5">
          <div className="min-w-0">
            <div className="text-[11px] font-semibold uppercase tracking-[0.06em] text-muted">Key</div>
            <h2 className="mt-0.5 break-all text-lg font-semibold tracking-tight">{keyId}</h2>
            <div className="text-[14px] text-ink-2">{a.material}</div>
            <div className="mt-2 flex flex-wrap gap-1.5">
              {[a.site, a.country, a.category, a.supplier, `Terms ${a.payment_term}`, `UOM ${a.uom}`, `Original ${a.org_currency}`,
                ...(a.local_currency !== a.org_currency ? [`Local ${a.local_currency}`] : [])].map((v) => (
                <span key={v} className="rounded-md bg-surface-2 px-2 py-0.5 text-xs font-medium text-ink-2 ring-1 ring-line ring-inset">{v}</span>
              ))}
            </div>
          </div>
          <button onClick={onClose} aria-label="Close" className="grid size-9 place-items-center rounded-lg text-muted hover:bg-surface-2 hover:text-ink"><X className="size-5" /></button>
        </header>

        <div className="flex-1 space-y-6 overflow-y-auto px-6 py-5">
          <section className="grid grid-cols-3 gap-3">
            <Stat label="Base spend" value={eur(s.base_spend)} />
            <Stat label="Current spend" value={eur(s.cur_spend)} />
            <Stat label="Change" value={eur(change, true)} sub={s.base_spend ? pct(change / s.base_spend) : "new"} tone={change > 0.5 ? "adv" : change < -0.5 ? "fav" : undefined} />
          </section>

          <section>
            <h3 className="mb-2 text-[13px] font-semibold">How the change adds up</h3>
            <div className="divide-y divide-line rounded-xl border border-line">
              {[...DRIVERS, "unexplained" as const].map((d) => {
                const v = spendEffect(s, d);
                if (d === "unexplained" && Math.abs(v) < 0.5) return null;
                return (
                  <div key={d} className="flex items-center justify-between gap-4 px-3.5 py-2" title={METRIC_HELP[d]}>
                    <span className="flex items-center gap-2 text-[13px] text-ink-2">
                      <span className={cx("size-2 rounded-[3px]", d === "unexplained" ? "bg-muted" : v > 0.5 ? "bg-adv" : v < -0.5 ? "bg-fav" : "bg-line-strong")} />
                      {METRIC_LABEL[d]}
                    </span>
                    <span className={cx("tnum text-[13px] font-semibold", Math.abs(v) < 0.5 ? "text-muted" : d === "unexplained" ? "text-ink-2" : v > 0 ? "text-adv-text" : "text-fav-text")}>{eur(show(v), true)}</span>
                  </div>
                );
              })}
              <div className="flex items-center justify-between bg-surface-2 px-3.5 py-2 text-[13px] font-semibold">
                <span>Total change</span><span className="tnum">{eur(change, true)}</span>
              </div>
            </div>
          </section>

          {causes.length > 0 && (
            <section className="flex gap-3 rounded-xl bg-warn-soft px-4 py-3 text-[13px] text-warn-text">
              <TriangleAlert className="mt-0.5 size-4 shrink-0" />
              <div>
                <div className="font-semibold">{causes.join(" · ")}</div>
                <p className="mt-0.5 leading-snug opacity-90">{causes.map(causeText).join(" ")}</p>
              </div>
            </section>
          )}

          <section>
            <div className="mb-2 flex items-baseline justify-between">
              <h3 className="text-[13px] font-semibold">Price per unit, EUR</h3>
              <div className="flex items-center gap-3 text-[12px] text-muted">
                <span className="flex items-center gap-1.5"><span className="h-0.5 w-3.5 rounded bg-muted" />{BASE_WORD[mode]}</span>
                <span className="flex items-center gap-1.5"><span className="h-0.5 w-3.5 rounded bg-ink" />Current</span>
              </div>
            </div>
            <PriceChart rows={rows} selected={selected} baseWord={BASE_WORD[mode]} />
          </section>

          {rows.some((r) => r.price_source) && (
            <section>
              <div className="mb-2 flex items-baseline justify-between">
                <h3 className="text-[13px] font-semibold">Forecast engine (04.02)</h3>
                <span className="text-[11.5px] text-muted">prices in {a.org_currency} per {a.uom}</span>
              </div>
              <div className="overflow-x-auto rounded-xl border border-line">
                <table className="w-full text-[12.5px]">
                  <thead className="bg-surface-2 text-[11px] uppercase tracking-wide text-muted">
                    <tr>
                      {["Quarter", "Price source", "Base price", "Index", "Emb.", "Forecast", "CoC %", "Check"].map((h, i) => (
                        <th key={h} className={cx("whitespace-nowrap px-3 py-2 font-semibold", i > 1 ? "text-right" : "text-left")}>{h}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-line">
                    {rows.filter((r) => !r.actualised).map((r) => (
                      <tr key={r.quarter} className={cx(!selected.has(r.quarter) && "text-muted")}>
                        <td className="whitespace-nowrap px-3 py-2 font-medium">{qLabel(r.quarter)}</td>
                        <td className="px-3 py-2"><SourceTag s={r.price_source} /></td>
                        <td className="tnum whitespace-nowrap px-3 py-2 text-right">{num4(r.forecast_price_rmpm)}</td>
                        <td className="tnum whitespace-nowrap px-3 py-2 text-right">{r.final_net_index ? pct(r.final_net_index) : "–"}</td>
                        <td className="tnum whitespace-nowrap px-3 py-2 text-right">{r.embedded_factor !== 1 ? r.embedded_factor.toFixed(3) : "–"}</td>
                        <td className="tnum whitespace-nowrap px-3 py-2 text-right font-semibold text-ink">{num4(r.forecast_price)}</td>
                        <td className="tnum whitespace-nowrap px-3 py-2 text-right">{r.prev_price_oc ? pct(r.coc_movement) : "–"}</td>
                        <td className="whitespace-nowrap px-3 py-2 text-right">
                          {r.approved ? <Badge tone="ok">Approved</Badge>
                            : r.coc_outlier || r.nmci_outlier ? <Badge tone="warn">{[r.coc_outlier && "CoC", r.nmci_outlier && "NMCI"].filter(Boolean).join(" + ")} outlier</Badge>
                            : <span className="text-muted">OK</span>}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <p className="mt-2 text-[11.5px] leading-snug text-muted">Forecast = base price × (1 + index) ÷ embedded factor where the rules apply. CoC % compares with the previous cycle's price. An outlier without approval gets Price Validation = 1, so its impacts are zero.</p>
            </section>
          )}

          <NmciParts rows={inPeriod} mode={mode} show={show} />

          <section>
            <h3 className="mb-2 text-[13px] font-semibold">By quarter</h3>
            <div className="overflow-x-auto rounded-xl border border-line">
              <table className="w-full text-[12.5px]">
                <thead className="bg-surface-2 text-[11px] uppercase tracking-wide text-muted">
                  <tr>
                    {["Quarter", "Base price", "Cur. price", "Base vol.", "Cur. vol.", "Volume", "NMCI", "FX", "Unexpl."].map((h, i) => (
                      <th key={h} className={cx("whitespace-nowrap px-3 py-2 font-semibold", i ? "text-right" : "text-left")}>{h}</th>
                    ))}
                  </tr>
                </thead>
                <tbody className="divide-y divide-line">
                  {rows.map((r) => {
                    const sel = selected.has(r.quarter);
                    const fx = -(r.direct_fx + r.embedded_fx);
                    return (
                      <tr key={r.quarter} className={cx(!sel && "text-muted", sel && "bg-surface")}>
                        <td className="whitespace-nowrap px-3 py-2 font-medium">
                          {qLabel(r.quarter)} <span className="ml-1 text-[10px] uppercase tracking-wide text-muted">{r.actualised ? "A" : "F"}</span>
                          {r.cause && <TriangleAlert className="ml-1 inline size-3 text-warn-text" aria-label={r.cause} />}
                        </td>
                        <Td>{fmtPrice(r.base_price)}</Td>
                        <Td>{fmtPrice(r.cur_price)}</Td>
                        <Td>{vol(r.base_volume)}</Td>
                        <Td>{vol(r.cur_volume)}</Td>
                        <Td v={-r.volume} sign={sign} />
                        <Td v={-r.nmci} sign={sign} />
                        <Td v={fx} sign={sign} />
                        <Td v={-r.unexplained} sign={sign} muted />
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            <p className="mt-2 text-[11.5px] text-muted">Highlighted rows are in the selected period. A = actual, F = forecast. FX = Direct + Embedded.</p>
          </section>
        </div>
      </aside>
    </div>
  );
}

function NmciParts({ rows, mode, show }: { rows: Line[]; mode: Mode; show: (v: number) => number }) {
  const parts = NMCI_PARTS[mode].map((p) => ({ p, v: rows.reduce((a, r) => a + nmciPart(r, p), 0) })).filter((x) => Math.abs(x.v) >= 0.5);
  if (!parts.length) return null;
  const max = Math.max(...parts.map((x) => Math.abs(x.v)));
  return (
    <section>
      <div className="mb-2 flex items-baseline justify-between">
        <h3 className="text-[13px] font-semibold">What drives this key's NMCI</h3>
        <span className="text-[11.5px] text-muted">selected period</span>
      </div>
      <ul className="space-y-1 rounded-xl border border-line px-3 py-2.5">
        {parts.map(({ p, v }) => (
          <li key={p} className="grid grid-cols-[minmax(0,10rem)_1fr_6rem] items-center gap-3 text-[12.5px]" title={NMCI_HELP[p]}>
            <span className="truncate text-ink-2">{NMCI_LABEL[p]}</span>
            <span className="relative h-3">
              <span className="absolute inset-y-0 left-1/2 w-px bg-line-strong" />
              <span className={cx("absolute top-[2px] h-2", -v > 0 ? "left-1/2 rounded-r-[3px] bg-adv" : "right-1/2 rounded-l-[3px] bg-fav")}
                style={{ width: `${Math.max((Math.abs(v) / max) * 50, 1)}%` }} />
            </span>
            <span className="tnum text-right font-medium">{eur(show(-v), true)}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}

function num4(v: number): string {
  if (!v) return "–";
  return new Intl.NumberFormat("en-GB", { maximumFractionDigits: v >= 1000 ? 0 : v >= 10 ? 2 : 4 }).format(v);
}

function Badge({ children, tone }: { children: React.ReactNode; tone: "ok" | "warn" }) {
  return <span className={cx("rounded-md px-1.5 py-0.5 text-[11px] font-medium", tone === "ok" ? "bg-fav-soft text-fav-text" : "bg-warn-soft text-warn-text")}>{children}</span>;
}

function SourceTag({ s }: { s: string }) {
  return <span className="whitespace-nowrap rounded-md bg-surface-2 px-1.5 py-0.5 text-[11.5px] font-medium text-ink-2 ring-1 ring-line ring-inset">{s.replace("Index Applied on Pre. Quarter Price", "Index on prev. quarter").replace(" Price", "")}</span>;
}

function causeText(c: string): string {
  return ({
    "Code churn": "The Anaplan code-churn rule sets Volume to −current spend − price impact, so the weighted-average base spend is not allocated.",
    "Excluded by price validation": "This key failed the CoC or NMCI outlier check without a price deviation approval. Anaplan sets its current price and spend to 0, so Price, FX and NMCI are 0 and the base spend shows as a Volume saving (in quarter on quarter, as Unexplained).",
    "New key": "There is no comparison spend. In this mode the Anaplan rules do not allocate the full change.",
    "Discontinued key": "There is no current spend. The Anaplan rules do not allocate the full change in this mode.",
  } as Record<string, string>)[c] ?? "Actual spend differs slightly from actual price × volume.";
}

function Stat({ label, value, sub, tone }: { label: string; value: string; sub?: string; tone?: "adv" | "fav" }) {
  return (
    <div className="rounded-xl border border-line px-3.5 py-3">
      <div className="text-[11.5px] font-medium text-muted">{label}</div>
      <div className="mt-0.5 text-lg font-semibold tracking-tight">{value}</div>
      {sub && <div className={cx("tnum text-xs font-medium", tone === "adv" ? "text-adv-text" : tone === "fav" ? "text-fav-text" : "text-muted")}>{sub}</div>}
    </div>
  );
}

function Td({ children, v, sign, muted }: { children?: React.ReactNode; v?: number; sign?: SignMode; muted?: boolean }) {
  if (v === undefined) return <td className="tnum whitespace-nowrap px-3 py-2 text-right">{children}</td>;
  const shown = sign === "spend" ? v : -v;
  const tone = Math.abs(v) < 0.5 ? "" : muted ? "text-ink-2" : v > 0 ? "text-adv-text" : "text-fav-text";
  return <td className={cx("tnum whitespace-nowrap px-3 py-2 text-right", tone)}>{Math.abs(v) < 0.5 ? "–" : eur(shown, true)}</td>;
}

function PriceChart({ rows, selected, baseWord }: { rows: Line[]; selected: Set<string>; baseWord: string }) {
  const [ref, { w }] = useSize<HTMLDivElement>();
  const [hover, setHover] = useState<number | null>(null);
  const H = 150, L = 52, R = 10, T = 12, B = 26;
  const vals = rows.flatMap((r) => [r.base_price, r.cur_price]).filter((v) => v > 0);
  if (!vals.length) return <div className="text-[13px] text-muted">No prices</div>;
  const mn = Math.min(...vals), mx = Math.max(...vals), pad = (mx - mn || mx * 0.1) * 0.2;
  const lo = mn - pad, hi = mx + pad;
  const x = (i: number) => L + (rows.length > 1 ? (i / (rows.length - 1)) * (w - L - R) : (w - L - R) / 2);
  const y = (v: number) => T + ((hi - v) / (hi - lo)) * (H - T - B);
  const path = (k: "base_price" | "cur_price") => {
    let d = "", pen = false;
    rows.forEach((r, i) => { const v = r[k]; if (v > 0) { d += `${pen ? "L" : "M"}${x(i)},${y(v)}`; pen = true; } else pen = false; });
    return d;
  };
  const ticks = [lo + (hi - lo) * 0.15, (lo + hi) / 2, hi - (hi - lo) * 0.15];
  const hr = hover != null ? rows[hover] : null;
  return (
    <div ref={ref} className="relative" style={{ height: H }} onMouseLeave={() => setHover(null)}>
      {w > 0 && (
        <svg width={w} height={H} onMouseMove={(e) => {
          const r = e.currentTarget.getBoundingClientRect();
          const i = Math.round(((e.clientX - r.left - L) / (w - L - R)) * (rows.length - 1));
          setHover(Math.max(0, Math.min(rows.length - 1, i)));
        }}>
          {ticks.map((t) => (
            <g key={t}>
              <line x1={L} x2={w - R} y1={y(t)} y2={y(t)} stroke="var(--grid)" />
              <text x={L - 8} y={y(t) + 4} textAnchor="end" fontSize={10.5} fill="var(--muted)" className="tnum">{fmtPrice(t)}</text>
            </g>
          ))}
          {rows.map((r, i) => selected.has(r.quarter) && (
            <rect key={r.quarter} x={x(i) - 14} y={T} width={28} height={H - T - B} fill="var(--surface-2)" rx={6} />
          ))}
          {hover != null && <line x1={x(hover)} x2={x(hover)} y1={T} y2={H - B} stroke="var(--axis)" />}
          <path d={path("base_price")} fill="none" stroke="var(--muted)" strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" strokeDasharray="4 3" />
          <path d={path("cur_price")} fill="none" stroke="var(--ink)" strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" />
          {rows.map((r, i) => (
            <g key={r.quarter}>
              {r.cur_price > 0 && <circle cx={x(i)} cy={y(r.cur_price)} r={hover === i ? 5 : 3.5} fill="var(--ink)" stroke="var(--surface)" strokeWidth={2} />}
              <text x={x(i)} y={H - 8} textAnchor="middle" fontSize={10.5} fill="var(--muted)">{r.quarter.split("-")[1]}{i === 0 || r.quarter.endsWith("Q1") ? ` ${r.quarter.split("-")[0]}` : ""}</text>
            </g>
          ))}
        </svg>
      )}
      {hr && hover != null && (
        <ChartTooltip x={x(hover)} y={y(hr.cur_price || hr.base_price)} w={w}>
          <div className="mb-1 font-semibold">{qLabel(hr.quarter)}</div>
          <TipRow label={baseWord} value={fmtPrice(hr.base_price)} />
          <TipRow label="Current" value={fmtPrice(hr.cur_price)} strong />
          {hr.base_price > 0 && hr.cur_price > 0 && <TipRow label="Change" value={pct(hr.cur_price / hr.base_price - 1)} />}
        </ChartTooltip>
      )}
    </div>
  );
}
