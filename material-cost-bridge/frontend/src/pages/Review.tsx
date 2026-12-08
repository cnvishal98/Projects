import { ArrowRight, CircleCheck, Download, TriangleAlert } from "lucide-react";
import { useMemo, useState } from "react";
import { KeyDrawer } from "../components/KeyDrawer";
import { CyclePicker, PageTitle, StateChip } from "../components/plan-ui";
import { CardHeader, Segmented, Select, cx } from "../components/ui";
import { EX_HELP, EX_LABEL, EX_ORDER, findExceptions, summarise, type Exception, type ExKind } from "../lib/exceptions";
import { eur, pct } from "../lib/format";
import { useCycle, usePlan } from "../lib/planCtx";
import { DIM_LABEL, type Dim } from "../lib/types";
import { useCycleLines } from "../lib/useCycleLines";
import { takeReviewFocus } from "../lib/intent";

const JUMPS = [0.1, 0.15, 0.25, 0.5];
const GROUP_DIMS: Dim[] = ["category", "material", "country", "supplier", "site", "org_currency"];

/** Step 3: what needs attention in the cycle's forecast, found by the app; no line-by-line validation. */
export default function ReviewPage() {
  const { rev, go } = usePlan();
  const c = useCycle();
  const { data, error } = useCycleLines(c?.cycle ?? "", rev);
  const [jump, setJump] = useState(0.15);
  const [init] = useState(takeReviewFocus);  // a focus handed over from Home or the reports
  const [kind, setKind] = useState<ExKind | "all">(init?.kind ?? "all");
  const [dim, setDim] = useState<Dim>(init?.material ? "material" : "category");
  const [group, setGroup] = useState<string | null>(init?.material ?? null);
  const [openKey, setOpenKey] = useState<string | null>(null);

  const all = useMemo(() => (data ? findExceptions(data.lines, jump) : []), [data, jump]);
  const sums = useMemo(() => summarise(all), [all]);
  const shown = useMemo(() => all.filter((e) => (kind === "all" || e.kind === kind) && (!group || e.line[dim] === group))
    .sort((a, b) => Math.abs(b.amount) - Math.abs(a.amount)), [all, kind, group, dim]);
  const groups = useMemo(() => {
    const g = new Map<string, Record<ExKind, number> & { amount: number }>();
    for (const e of all) {
      if (kind !== "all" && e.kind !== kind) continue;
      const k = e.line[dim];
      const x = g.get(k) ?? { limits: 0, missing: 0, jump: 0, unexplained: 0, amount: 0 };
      x[e.kind] += 1; x.amount += e.amount; g.set(k, x);
    }
    return [...g.entries()].sort((a, b) => Math.abs(b[1].amount) - Math.abs(a[1].amount));
  }, [all, kind, dim]);
  const sources = useMemo(() => {
    const g = new Map<string, number>();
    let tot = 0;
    for (const l of data?.lines ?? []) {
      if (l.actualised || !l.price_source || l.cur_spend === 0) continue;
      g.set(l.price_source, (g.get(l.price_source) ?? 0) + l.cur_spend); tot += l.cur_spend;
    }
    return [...g.entries()].map(([s, v]) => ({ s, v, share: tot ? v / tot : 0 })).sort((a, b) => b.v - a.v);
  }, [data]);

  const allQ = useMemo(() => new Set(data?.meta.quarters ?? []), [data]);

  if (!c) return null;
  const base = data?.base ?? "the previous quarter";

  const download = () => {
    const head = ["exception", "key", "quarter", "material", "category", "country", "supplier", "price_source", "base_price_eur", "forecast_price_eur", "move", "effect_on_spend_eur"];
    const rows = shown.map((e) => [EX_LABEL[e.kind], e.line.key, e.line.quarter, e.line.material, e.line.category, e.line.country, e.line.supplier,
      e.line.price_source, e.line.base_price, e.line.cur_price, e.move ?? "", Math.round(e.amount)]);
    const csv = [head, ...rows].map((r) => r.map((v) => (/[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v))).join(",")).join("\n");
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob(["﻿" + csv], { type: "text/csv" }));
    a.download = `exceptions-${c.cycle}.csv`; a.click();
  };

  return (
    <>
      <PageTitle title={<>Check the forecast for {c.cycle}</>}
        sub={<>The app tests every forecast price itself, against the limits for its country and category and against {base}. Only what needs a decision is listed here. To fix a price, add an override in Buyer input; the forecast recalculates straight away.</>}
        right={<><CyclePicker /><StateChip state={c.state} /></>} />

      {error && <div className="card mb-5 px-5 py-4 text-[13.5px] text-warn-text">{error}</div>}

      {/* the four kinds */}
      <section className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
        {EX_ORDER.map((k) => {
          const s = sums[k];
          const on = kind === k;
          return (
            <button key={k} onClick={() => { setKind(on ? "all" : k); setGroup(null); }} aria-pressed={on}
              className={cx("card flex flex-col p-4 text-left transition-colors", on ? "border-ink ring-1 ring-ink" : "hover:border-ink/40")}>
              <div className="flex items-center gap-2 text-[13px] font-semibold">
                {!data ? null : s.count ? <TriangleAlert className={cx("size-4", k === "limits" || k === "missing" ? "text-warn-text" : "text-muted")} /> : <CircleCheck className="size-4 text-fav-text" />}
                {EX_LABEL[k]}
              </div>
              {data ? (
                <>
                  <div className="mt-2 text-[24px] font-semibold tracking-[-0.02em]">{s.keys} <span className="text-[14px] font-normal text-muted">key{s.keys === 1 ? "" : "s"}</span></div>
                  <div className="tnum text-[12.5px] text-muted">{s.count} key-quarters · {k === "limits" ? `${eur(s.amount)} of spend left out` : `${eur(s.amount, true)} on spend`}</div>
                </>
              ) : <div className="skeleton mt-2 h-10" />}
              <p className="mt-2 text-[12px] leading-relaxed text-ink-2">{EX_HELP[k]}</p>
              {k === "jump" && (
                <div className="mt-2" onClick={(e) => e.stopPropagation()}>
                  <Segmented size="sm" label="Threshold" value={String(jump)} onChange={(v) => setJump(Number(v))}
                    options={JUMPS.map((j) => ({ value: String(j), label: `±${j * 100}%` }))} />
                </div>
              )}
            </button>
          );
        })}
      </section>

      <section className="mt-5 grid gap-5 lg:grid-cols-[minmax(0,1fr)_minmax(300px,0.45fr)]">
        {/* where */}
        <div className="card overflow-hidden">
          <CardHeader title="Where they are" subtitle={kind === "all" ? "All exceptions" : EX_LABEL[kind]}
            right={<Select ariaLabel="Group by" value={dim} onChange={(v) => { setDim(v as Dim); setGroup(null); }}
              options={GROUP_DIMS.map((d) => ({ value: d, label: `By ${DIM_LABEL[d].toLowerCase()}` }))} />} />
          <div className="overflow-x-auto">
            <table className="w-full min-w-[560px] text-[13px]">
              <thead><tr className="border-y border-line bg-surface-2/60 text-left text-[12px] text-muted">
                <th className="px-4 py-2 font-medium">{DIM_LABEL[dim]}</th>
                {EX_ORDER.map((k) => <th key={k} className="px-2 py-2 text-right font-medium" title={EX_LABEL[k]}>{EX_SHORT[k]}</th>)}
                <th className="px-4 py-2 text-right font-medium" title="Spend left out, plus the effect on spend of the other exceptions">Spend</th>
              </tr></thead>
              <tbody>
                {groups.length === 0 && <tr><td colSpan={6} className="px-4 py-6 text-center text-muted">{data ? "Nothing to show." : "Loading…"}</td></tr>}
                {groups.slice(0, 12).map(([g, x]) => (
                  <tr key={g} onClick={() => setGroup(group === g ? null : g)}
                    className={cx("cursor-pointer border-b border-line last:border-0 hover:bg-surface-2", group === g && "bg-surface-2 font-medium")}>
                    <td className="max-w-[16rem] truncate px-4 py-2">{g}</td>
                    {EX_ORDER.map((k) => <td key={k} className="tnum px-2 py-2 text-right">{x[k] || <span className="text-muted">–</span>}</td>)}
                    <td className="tnum px-4 py-2 text-right">{eur(x.amount)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="border-t border-line px-4 py-2 text-[11.5px] text-muted">Click a row to list only its exceptions below.</p>
        </div>

        {/* sources */}
        <div className="card overflow-hidden">
          <CardHeader title="Where forecast prices come from" subtitle="Share of forecast spend, forecast quarters" />
          <ul className="space-y-1.5 px-5 pb-5 pt-1">
            {!data && <li className="skeleton h-28" />}
            {sources.map((x) => (
              <li key={x.s} className="grid grid-cols-[minmax(0,1fr)_5.5rem_3rem] items-center gap-2 text-[12.5px]" title={eur(x.v)}>
                <span className="truncate text-ink-2">{x.s}</span>
                <span className="h-1.5 overflow-hidden rounded-full bg-surface-3"><span className="block h-full rounded-full bg-total" style={{ width: `${Math.max(2, x.share * 100)}%` }} /></span>
                <span className="tnum text-right text-muted">{Math.round(x.share * 100)}%</span>
              </li>
            ))}
          </ul>
        </div>
      </section>

      {/* the list */}
      <section className="card mt-5 overflow-hidden">
        <CardHeader title={`${shown.length.toLocaleString()} exception${shown.length === 1 ? "" : "s"}${group ? ` in ${group}` : ""}`}
          subtitle="Largest first · click a row for the key's prices and impacts"
          right={<button onClick={download} disabled={!shown.length} className="inline-flex items-center gap-1.5 rounded-[9px] border border-line-strong px-3 py-1.5 text-[12.5px] font-medium hover:bg-surface-2 disabled:opacity-50"><Download className="size-3.5" />Download</button>} />
        <div className="overflow-x-auto">
          <table className="w-full min-w-[900px] text-[13px]">
            <thead><tr className="border-y border-line bg-surface-2/60 text-left text-[12px] text-muted">
              <th className="px-4 py-2 font-medium">Key</th><th className="px-2 py-2 font-medium">Quarter</th><th className="px-2 py-2 font-medium">Exception</th>
              <th className="px-2 py-2 font-medium">Price source</th>
              <th className="px-2 py-2 text-right font-medium" title="In the key's purchase currency">Previous cycle → forecast price</th><th className="px-2 py-2 text-right font-medium">Move</th>
              <th className="px-4 py-2 text-right font-medium" title="Left out: forecast spend not counted. Otherwise: effect on spend, cost increase +">Spend</th>
            </tr></thead>
            <tbody>
              {shown.slice(0, 200).map((e) => <ExRow key={`${e.kind}|${e.line.key}|${e.line.quarter}`} e={e} onOpen={() => setOpenKey(e.line.key)} />)}
              {data && shown.length === 0 && <tr><td colSpan={7} className="px-4 py-8 text-center text-muted">Nothing needs attention here.</td></tr>}
            </tbody>
          </table>
        </div>
        {shown.length > 200 && <p className="border-t border-line px-4 py-2 text-[12px] text-muted">Showing the largest 200. Download for all of them.</p>}
      </section>

      <div className="mt-5 flex flex-wrap items-center justify-between gap-3 rounded-xl bg-surface-2 px-5 py-4 text-[13.5px]">
        <span>{sums.limits.count + sums.missing.count ? "Fix the prices that matter with a buyer override, or accept them as they are and move on." : "Nothing is left out and no price is missing."}</span>
        <span className="flex gap-2">
          <button onClick={() => go("input")} className="rounded-[9px] border border-line-strong bg-surface px-3 py-1.5 text-[13px] font-medium">Add an override</button>
          <button onClick={() => go("reports")} className="inline-flex items-center gap-1 rounded-[9px] bg-ink px-3 py-1.5 text-[13px] font-medium text-surface">See the reports <ArrowRight className="size-3.5" /></button>
        </span>
      </div>

      {openKey && data && <KeyDrawer keyId={openKey} lines={data.lines} selected={allQ} mode={data.mode} sign="spend" onClose={() => setOpenKey(null)} />}
    </>
  );
}

const EX_SHORT: Record<ExKind, string> = { limits: "Left out", missing: "No price", jump: "Big move", unexplained: "Unexplained" };

function ExRow({ e, onOpen }: { e: Exception; onOpen: () => void }) {
  const l = e.line;
  return (
    <tr onClick={onOpen} className="cursor-pointer border-b border-line align-top last:border-0 hover:bg-surface-2">
      <td className="px-4 py-2"><div className="font-medium">{l.material}</div><div className="text-[12px] text-muted">{l.category} · {l.country} · {l.supplier}</div><div className="font-mono text-[11px] text-muted">{l.key}</div></td>
      <td className="px-2 py-2 whitespace-nowrap">{l.quarter}</td>
      <td className="px-2 py-2"><span className={cx("rounded-full px-2 py-0.5 text-[12px]", e.kind === "limits" || e.kind === "missing" ? "bg-warn-soft text-warn-text" : "bg-surface-3 text-ink-2")}>{EX_SHORT[e.kind]}</span>
        {e.kind === "unexplained" && l.cause && <div className="mt-1 text-[11.5px] text-muted">{l.cause}</div>}</td>
      <td className="px-2 py-2 text-[12.5px] text-ink-2">{l.price_source || "–"}</td>
      <td className="tnum px-2 py-2 text-right whitespace-nowrap">{l.prev_price_oc ? l.prev_price_oc.toFixed(2) : "–"} → <b>{l.forecast_price ? l.forecast_price.toFixed(2) : "–"}</b> <span className="text-[11.5px] text-muted">{l.org_currency}</span></td>
      <td className={cx("tnum px-2 py-2 text-right", e.move !== null && Math.abs(e.move) > 0.0005 && (e.move > 0 ? "text-adv-text" : "text-fav-text"))}>{e.move === null ? "–" : pct(e.move)}</td>
      <td className="tnum px-4 py-2 text-right">{e.kind === "limits" ? <>{eur(e.amount)} <span className="text-[11.5px] text-muted">left out</span></> : eur(e.amount, true)}</td>
    </tr>
  );
}
