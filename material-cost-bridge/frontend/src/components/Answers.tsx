import { ArrowRight, CircleCheck, TrendingDown, TrendingUp } from "lucide-react";
import { useMemo } from "react";
import { spendEffect, sum } from "../lib/aggregate";
import { findExceptions, type ExKind } from "../lib/exceptions";
import { eur, pct } from "../lib/format";
import { DRIVERS, METRIC_LABEL, type Line, type Metric } from "../lib/types";
import { cx } from "./ui";

const REASON: Record<ExKind, string> = { limits: "Left out by limits", missing: "No price", jump: "Big price move", unexplained: "Unexplained" };
const SEVERITY: Record<ExKind, number> = { limits: 3, missing: 3, jump: 2, unexplained: 1 };

export interface MaterialFlag { material: string; kinds: ExKind[]; keys: number; amount: number; move: number | null; severity: number }

/** Exceptions rolled up to material: what a buyer or analyst should look at first. */
export function materialFlags(lines: Line[]): MaterialFlag[] {
  const g = new Map<string, { kinds: Set<ExKind>; keys: Set<string>; amount: number; move: number | null }>();
  for (const e of findExceptions(lines)) {
    const x = g.get(e.line.material) ?? { kinds: new Set(), keys: new Set(), amount: 0, move: null };
    x.kinds.add(e.kind); x.keys.add(e.line.key); x.amount += Math.abs(e.amount);
    if (e.kind === "jump" && e.move !== null && (x.move === null || Math.abs(e.move) > Math.abs(x.move))) x.move = e.move;
    g.set(e.line.material, x);
  }
  return [...g.entries()].map(([material, x]) => {
    const kinds = [...x.kinds].sort((a, b) => SEVERITY[b] - SEVERITY[a]);
    return { material, kinds, keys: x.keys.size, amount: x.amount, move: x.move, severity: SEVERITY[kinds[0]] };
  }).sort((a, b) => b.severity - a.severity || b.amount - a.amount);
}

/**
 * The four questions anyone opening the app asks: how much will we spend, how much has it changed,
 * what needs my attention, and what is driving the change. Cost increase is shown as +.
 */
export function Answers({ lines, baseName, curName, onMaterial, onAllMaterials, onDriver, attentionLabel = "Check them" }: {
  lines: Line[]; baseName: string; curName: string;
  onMaterial?: (material: string) => void; onAllMaterials?: () => void; onDriver?: (d: Metric) => void; attentionLabel?: string;
}) {
  const s = useMemo(() => sum(lines), [lines]);
  const actual = useMemo(() => lines.reduce((a, l) => a + (l.actualised ? l.cur_spend : 0), 0), [lines]);
  const materials = useMemo(() => new Set(lines.filter((l) => l.cur_spend !== 0).map((l) => l.material)).size, [lines]);
  const flags = useMemo(() => materialFlags(lines), [lines]);
  const urgent = flags.filter((f) => f.severity >= 3).length;
  const top = useMemo(() => {
    const g = new Map<string, number>();
    for (const l of lines) g.set(l.material, (g.get(l.material) ?? 0) + l.cur_spend - l.base_spend);
    return [...g.entries()].filter(([, v]) => v >= 0.5).sort((a, b) => b[1] - a[1]).slice(0, 3);
  }, [lines]);

  const change = s.cur_spend - s.base_spend;
  const drivers = [...DRIVERS, "unexplained" as const].map((d) => ({ d, v: spendEffect(s, d) }))
    .filter((x) => Math.abs(x.v) >= 0.5).sort((a, b) => Math.abs(b.v) - Math.abs(a.v));
  const max = Math.max(1, ...drivers.map((x) => Math.abs(x.v)));
  const up = change > 0.5;
  const lead = drivers.find((x) => (up ? x.v > 0 : x.v < 0));

  return (
    <section aria-label="Summary" className="grid gap-4 md:grid-cols-2 xl:grid-cols-[minmax(0,0.9fr)_minmax(0,0.9fr)_minmax(0,1.3fr)_minmax(0,1.3fr)]">
      <Card q="What is my total forecast spend?">
        <div className="text-[28px] font-semibold leading-tight tracking-[-0.02em]">{eur(s.cur_spend)}</div>
        <div className="mt-0.5 text-[12.5px] text-muted">{curName}</div>
        <div className="mt-3 h-2 overflow-hidden rounded-full bg-surface-3" title="Actual vs forecast">
          <div className="h-full rounded-full bg-ink-2/70" style={{ width: `${s.cur_spend ? Math.min(100, (actual / s.cur_spend) * 100) : 0}%` }} />
        </div>
        <div className="mt-1.5 flex justify-between text-[12px] text-ink-2">
          <span>Actual <b className="tnum">{eur(actual)}</b></span>
          <span>Forecast <b className="tnum">{eur(s.cur_spend - actual)}</b></span>
        </div>
        <div className="mt-2 text-[12px] text-muted">{materials.toLocaleString()} materials · {s.lines.toLocaleString()} key-quarters</div>
      </Card>

      <Card q="How much has material cost changed?">
        <div className={cx("flex items-center gap-2 text-[28px] font-semibold leading-tight tracking-[-0.02em]", up ? "text-adv-text" : change < -0.5 ? "text-fav-text" : "")}>
          {up ? <TrendingUp className="size-6" /> : change < -0.5 ? <TrendingDown className="size-6" /> : null}{eur(change, true)}
        </div>
        <div className="mt-0.5 text-[12.5px] text-muted"><b className={cx("tnum", up ? "text-adv-text" : "text-fav-text")}>{pct(s.base_spend ? change / s.base_spend : 0)}</b> vs {baseName}</div>
        <div className="mt-3 space-y-1 text-[12.5px] text-ink-2">
          <Row label="Base spend" value={eur(s.base_spend)} />
          <Row label="Volume" value={eur(spendEffect(s, "volume"), true)} />
          <Row label="Price and currency" value={eur(change - spendEffect(s, "volume"), true)} />
        </div>
      </Card>

      <Card q="Which materials need my attention?"
        foot={onAllMaterials && flags.length > 0 && <FootLink onClick={onAllMaterials}>{attentionLabel}</FootLink>}>
        {flags.length === 0 ? (
          <p className="flex items-center gap-2 text-[13.5px] text-fav-text"><CircleCheck className="size-4" />Nothing found: no prices left out, missing or moving sharply.</p>
        ) : (
          <>
            <div className="text-[13px] text-ink-2">
              <b className="text-[20px] font-semibold text-ink">{flags.length}</b> material{flags.length === 1 ? "" : "s"}
              {urgent > 0 && <>, <b className="text-warn-text">{urgent} to fix</b> (no price or left out)</>}
            </div>
            <ul className="mt-2 divide-y divide-line">
              {flags.slice(0, 5).map((f) => (
                <li key={f.material}>
                  <button onClick={() => onMaterial?.(f.material)} disabled={!onMaterial}
                    className="grid w-full grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 py-1.5 text-left enabled:hover:bg-surface-2">
                    <span className="truncate text-[13px] font-medium" title={f.material}>{f.material}</span>
                    <span className="tnum text-right text-[12.5px] text-ink-2">{eur(f.amount)}</span>
                    <span className="col-span-2 flex flex-wrap gap-1">
                      {f.kinds.map((k) => (
                        <span key={k} className={cx("rounded-full px-1.5 py-px text-[11px]", SEVERITY[k] >= 3 ? "bg-warn-soft text-warn-text" : "bg-surface-3 text-ink-2")}>
                          {k === "jump" && f.move !== null ? `Price ${pct(f.move)}` : REASON[k]}
                        </span>
                      ))}
                      <span className="text-[11px] text-muted">{f.keys} key{f.keys === 1 ? "" : "s"}</span>
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          </>
        )}
      </Card>

      <Card q={`What is driving the cost ${change < -0.5 ? "saving" : "increase"}?`}>
        {lead ? (
          <p className="text-[13px] text-ink-2"><b className="text-ink">{METRIC_LABEL[lead.d]}</b> {up ? "adds" : "saves"} <b className="tnum">{eur(Math.abs(lead.v))}</b>
            {Math.abs(change) >= 0.5 && <>, {Math.round(Math.abs(lead.v / change) * 100)}% of the change</>}.</p>
        ) : <p className="text-[13px] text-muted">No driver moved.</p>}
        <ul className="mt-2 space-y-0.5">
          {drivers.map((x) => (
            <li key={x.d}>
              <button onClick={() => onDriver?.(x.d as Metric)} disabled={!onDriver || x.d === "unexplained"}
                className="grid w-full grid-cols-[6.5rem_minmax(0,1fr)_5.2rem] items-center gap-2 rounded-md px-1 py-1 text-left enabled:hover:bg-surface-2">
                <span className="truncate text-[12.5px]">{METRIC_LABEL[x.d]}</span>
                <span className="relative h-3">
                  <span className="absolute inset-y-0 left-1/2 w-px bg-line-strong" />
                  <span className={cx("absolute top-0.5 h-2", x.v > 0 ? "left-1/2 rounded-r bg-adv" : "right-1/2 rounded-l bg-fav")} style={{ width: `${Math.max(1, (Math.abs(x.v) / max) * 50)}%` }} />
                </span>
                <span className="tnum text-right text-[12.5px] font-semibold">{eur(x.v, true)}</span>
              </button>
            </li>
          ))}
        </ul>
        {top.length > 0 && (
          <div className="mt-2 border-t border-line pt-2 text-[12px] text-muted">
            Adding most cost: {top.map(([m, v], i) => (
              <span key={m}>{i > 0 && ", "}<button onClick={() => onMaterial?.(m)} disabled={!onMaterial} className="font-medium text-ink-2 enabled:hover:underline">{m}</button> <span className="tnum text-adv-text">{eur(v, true)}</span></span>
            ))}
          </div>
        )}
      </Card>
    </section>
  );
}

function Card({ q, children, foot }: { q: string; children: React.ReactNode; foot?: React.ReactNode }) {
  return (
    <div className="card flex flex-col p-4">
      <h2 className="mb-2 text-[12.5px] font-semibold text-muted">{q}</h2>
      <div className="flex-1">{children}</div>
      {foot && <div className="mt-2">{foot}</div>}
    </div>
  );
}
function Row({ label, value }: { label: string; value: string }) {
  return <div className="flex justify-between gap-3"><span className="text-muted">{label}</span><span className="tnum font-medium">{value}</span></div>;
}
function FootLink({ onClick, children }: { onClick: () => void; children: React.ReactNode }) {
  return <button onClick={onClick} className="inline-flex items-center gap-1 text-[12.5px] font-medium text-ink-2 hover:text-ink">{children} <ArrowRight className="size-3.5" /></button>;
}
