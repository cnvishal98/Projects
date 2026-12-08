import { useEffect, useState } from "react";
import { matches, spendEffect, sum, type Sums } from "../lib/aggregate";
import { source } from "../lib/data";
import { eur, pct } from "../lib/format";
import { DRIVERS, METRIC_HELP, METRIC_LABEL, MODE_LABEL, type Filters, type Mode, type SignMode } from "../lib/types";
import { CardHeader, cx } from "./ui";

/** One table with all three comparisons for the same quarters: the summary FP&A puts on the first slide. */
export function CompareModes({ current, base, quarters, filters, sign }: {
  current: string; base: string | null; quarters: string[]; filters: Filters; sign: SignMode;
}) {
  const [sums, setSums] = useState<Partial<Record<Mode, Sums | null>>>({});
  useEffect(() => {
    let live = true;
    setSums({});
    const qs = new Set(quarters);
    (["coc", "yoy", "qoq"] as Mode[]).forEach((m) => {
      if (m === "coc" && !base) { setSums((s) => ({ ...s, coc: null })); return; }
      source.lines(m, current, m === "coc" ? base : null)
        .then((ls) => live && setSums((s) => ({ ...s, [m]: sum(ls.filter((l) => qs.has(l.quarter) && matches(l, filters))) })))
        .catch(() => live && setSums((s) => ({ ...s, [m]: null })));
    });
    return () => { live = false; };
  }, [current, base, quarters, filters]);

  const modes: Mode[] = ["coc", "yoy", "qoq"];
  const rows: { id: string; label: string; help?: string; get: (s: Sums) => number; total?: boolean }[] = [
    { id: "base", label: "Base spend", get: (s) => s.base_spend, total: true },
    ...DRIVERS.map((d) => ({ id: d, label: METRIC_LABEL[d], help: METRIC_HELP[d], get: (s: Sums) => (sign === "spend" ? spendEffect(s, d) : -spendEffect(s, d)) })),
    { id: "unexplained", label: METRIC_LABEL.unexplained, help: METRIC_HELP.unexplained, get: (s) => (sign === "spend" ? spendEffect(s, "unexplained") : -spendEffect(s, "unexplained")) },
    { id: "cur", label: "Current spend", get: (s) => s.cur_spend, total: true },
  ];
  const baseName: Record<Mode, string> = { coc: base ?? "–", yoy: "Same quarters last year", qoq: "Previous quarter, each quarter" };
  return (
    <section className="card overflow-hidden">
      <CardHeader title="All three comparisons side by side" subtitle={`${current} · ${quarters.length} quarter${quarters.length === 1 ? "" : "s"} · ${sign === "spend" ? "cost increase +" : "saving +"}`} />
      <div className="overflow-x-auto">
        <table className="w-full min-w-[640px] text-[13.5px]">
          <thead><tr className="border-y border-line bg-surface-2/60 text-right text-[12px] text-muted">
            <th className="px-4 py-2 text-left font-medium" />
            {modes.map((m) => <th key={m} className="px-4 py-2 font-medium"><div className="text-ink">{MODE_LABEL[m]}</div><div className="font-normal">{baseName[m]}</div></th>)}
          </tr></thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.id} className={cx("border-b border-line", r.total && "bg-surface-2/40 font-semibold")}>
                <td className="px-4 py-2" title={r.help}>{r.label}</td>
                {modes.map((m) => {
                  const s = sums[m];
                  if (s === undefined) return <td key={m} className="px-4 py-2"><div className="skeleton ml-auto h-4 w-16" /></td>;
                  if (s === null || !s.lines) return <td key={m} className="tnum px-4 py-2 text-right text-muted">–</td>;
                  const v = r.get(s);
                  const eff = sign === "spend" ? v : -v;
                  return <td key={m} className={cx("tnum px-4 py-2 text-right", !r.total && Math.abs(v) >= 0.5 && (eff > 0 ? "text-adv-text" : "text-fav-text"))}>{eur(v, !r.total)}</td>;
                })}
              </tr>
            ))}
            <tr className="text-[12.5px] text-muted">
              <td className="px-4 py-2">Change</td>
              {modes.map((m) => { const s = sums[m]; return <td key={m} className="tnum px-4 py-2 text-right">{s && s.base_spend ? pct((s.cur_spend - s.base_spend) / s.base_spend) : "–"}</td>; })}
            </tr>
          </tbody>
        </table>
      </div>
      <p className="border-t border-line px-4 py-2 text-[12px] text-muted">Each column adds up exactly: base + parts = current. Year on year needs the same quarters a year earlier, so it shows "–" where they are missing.</p>
    </section>
  );
}
