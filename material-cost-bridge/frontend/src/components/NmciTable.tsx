import { useMemo, useState } from "react";
import { eur } from "../lib/format";
import { DIM_LABEL, NMCI_LABEL, NMCI_PARTS, nmciPart, type Dim, type Line, type Mode, type SignMode } from "../lib/types";
import { CardHeader, Select, cx } from "./ui";

const DIMS: Dim[] = ["category", "country", "supplier", "site", "material"];

/** NMCI parts by category (or another field): the report form of the NMCI breakdown. */
export function NmciTable({ lines, mode, sign }: { lines: Line[]; mode: Mode; sign: SignMode }) {
  const [dim, setDim] = useState<Dim>("category");
  const parts = NMCI_PARTS[mode];
  const rows = useMemo(() => {
    const g = new Map<string, Record<string, number>>();
    for (const l of lines) {
      const r = g.get(l[dim]) ?? { nmci: 0, base: 0 };
      r.nmci += l.nmci; r.base += l.base_spend;
      for (const p of parts) r[p] = (r[p] ?? 0) + nmciPart(l, p);
      g.set(l[dim], r);
    }
    return [...g.entries()].sort((a, b) => Math.abs(b[1].nmci) - Math.abs(a[1].nmci));
  }, [lines, dim, parts]);
  const tot = rows.reduce((t, [, r]) => { for (const k in r) t[k] = (t[k] ?? 0) + r[k]; return t; }, {} as Record<string, number>);
  const show = (v: number) => (sign === "spend" ? -v : v);
  const tone = (v: number) => (Math.abs(v) < 0.5 ? "text-muted" : -v > 0 ? "text-adv-text" : "text-fav-text");
  const cells = (r: Record<string, number>) => (
    <>
      {parts.map((p) => <td key={p} className={cx("tnum px-2 py-2 text-right", tone(r[p] ?? 0))}>{eur(show(r[p] ?? 0), true)}</td>)}
      <td className={cx("tnum px-4 py-2 text-right font-semibold", tone(r.nmci))}>{eur(show(r.nmci), true)}</td>
    </>
  );
  return (
    <section className="card overflow-hidden">
      <CardHeader title={`NMCI parts by ${DIM_LABEL[dim].toLowerCase()}`} subtitle={sign === "spend" ? "Cost increase +, saving −" : "Saving +"}
        right={<Select ariaLabel="Rows" value={dim} onChange={(v) => setDim(v as Dim)} options={DIMS.map((d) => ({ value: d, label: `By ${DIM_LABEL[d].toLowerCase()}` }))} />} />
      <div className="overflow-x-auto">
        <table className="w-full min-w-[900px] text-[13px]">
          <thead><tr className="border-y border-line bg-surface-2/60 text-right text-[12px] text-muted">
            <th className="px-4 py-2 text-left font-medium">{DIM_LABEL[dim]}</th>
            {parts.map((p) => <th key={p} className="px-2 py-2 font-medium">{NMCI_LABEL[p]}</th>)}
            <th className="px-4 py-2 font-medium">NMCI</th>
          </tr></thead>
          <tbody>
            {rows.slice(0, 40).map(([k, r]) => <tr key={k} className="border-b border-line"><td className="max-w-[16rem] truncate px-4 py-2">{k}</td>{cells(r)}</tr>)}
            <tr className="bg-surface-2/60 font-semibold"><td className="px-4 py-2">Total</td>{cells(tot)}</tr>
          </tbody>
        </table>
      </div>
    </section>
  );
}
