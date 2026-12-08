import { useEffect, useState } from "react";
import { CyclePicker, DownloadMenu, PageTitle, StateChip } from "../components/plan-ui";
import { cx } from "../components/ui";
import { plan } from "../lib/data";
import { eur } from "../lib/format";
import type { Flags } from "../lib/plan";
import { useCycle, usePlan } from "../lib/planCtx";

const pc = (v: number) => `${v >= 0 ? "+" : ""}${(v * 100).toFixed(1)}%`;

/** Read-only list of forecast prices outside the validation limits, as in Anaplan: with the cycle's "Apply price
 *  validation" switch on they are left out of the bridge; nobody approves them. To bring one back, fix the price
 *  (Buyer input) or the limits (Data). */
export default function PriceChecksPage() {
  const { rev, toast, go } = usePlan();
  const c = useCycle();
  const [data, setData] = useState<Flags | null>(null);

  useEffect(() => {
    if (!c) return;
    setData(null);
    plan.flags(c.cycle).then(setData).catch((e: Error) => toast("error", e.message));
  }, [c?.cycle, rev]);  // eslint-disable-line react-hooks/exhaustive-deps
  if (!c) return null;
  const flags = data?.flags ?? [];

  return (
    <>
      <PageTitle title="Price validation"
        sub="Forecast prices outside the limits for their country and category (cycle-on-cycle % or NMCI). When the cycle's ‘Apply price validation’ switch is on, these prices are left out of the bridge. To bring one back, correct the price on Buyer input or the limits on Data."
        right={<div className="flex flex-wrap items-center gap-2">
          {plan.kind === "api" && <DownloadMenu url={`/api/download/flags/${encodeURIComponent(c.cycle)}`} />}
          <CyclePicker />
        </div>} />

      <div className="mb-4 flex flex-wrap items-center gap-3 text-[13.5px]">
        <span className="flex items-center gap-2"><span className="text-muted">{c.cycle} is</span><StateChip state={c.state} /></span>
        {data && <span className="text-muted">{flags.length} price{flags.length === 1 ? "" : "s"} outside the limits</span>}
      </div>
      {data && !data.validation_on && <p className="mb-4 rounded-xl bg-surface-2 px-4 py-2.5 text-[13px] text-ink-2">
        Price validation is switched off for {c.cycle}, so these prices still count in the bridge. The switch is on
        the <button className="underline" onClick={() => go("cycles")}>Cycles</button> screen.</p>}

      <section className="card overflow-x-auto">
        <table className="w-full min-w-[860px] text-[13px]">
          <thead><tr className="border-b border-line bg-surface-2/60 text-left text-[12px] text-muted">
            <th className="px-4 py-2.5 font-medium">Key</th><th className="px-2 py-2.5 font-medium">Quarter</th>
            <th className="px-2 py-2.5 text-right font-medium">Previous cycle → forecast</th>
            <th className="px-2 py-2.5 text-right font-medium">Cycle-on-cycle %</th>
            <th className="px-4 py-2.5 text-right font-medium" title="Anaplan sign: saving positive">NMCI (saving +)</th>
          </tr></thead>
          <tbody>
            {!data && <tr><td colSpan={5}><div className="skeleton m-4 h-24" /></td></tr>}
            {data && flags.length === 0 && <tr><td colSpan={5} className="px-4 py-8 text-center text-muted">Every forecast price is within its limits.</td></tr>}
            {flags.map((f) => (
              <tr key={`${f.key}|${f.quarter}`} className="border-b border-line align-top last:border-0">
                <td className="px-4 py-2.5"><div className="font-medium">{f.material}</div><div className="text-[12px] text-muted">{f.category} · {f.country} · {f.supplier}</div><div className="font-mono text-[11px] text-muted">{f.key}</div></td>
                <td className="px-2 py-2.5">{f.quarter}</td>
                <td className="tnum px-2 py-2.5 text-right whitespace-nowrap">{f.prev_price_oc ? f.prev_price_oc.toFixed(2) : "–"} → <b>{f.forecast_price.toFixed(2)}</b> <span className="text-muted">{f.currency}</span>
                  <div className="text-[12px] text-muted">{f.price_source}</div></td>
                <td className={cx("tnum px-2 py-2.5 text-right whitespace-nowrap", f.coc_outlier && "font-semibold text-adv-text")}>{pc(f.coc_movement)}
                  {f.coc_limit && <div className="text-[12px] font-normal text-muted">limit {pc(f.coc_limit[0])} to {pc(f.coc_limit[1])}</div>}</td>
                <td className={cx("tnum px-4 py-2.5 text-right whitespace-nowrap", f.nmci_outlier && "font-semibold text-adv-text")}>{eur(f.nmci)}
                  {f.nmci_limit && <div className="text-[12px] font-normal text-muted">limit ±{eur(Math.max(Math.abs(f.nmci_limit[0]), Math.abs(f.nmci_limit[1])))}</div>}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>
    </>
  );
}
