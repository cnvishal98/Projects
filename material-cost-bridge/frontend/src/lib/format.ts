export type Unit = "eur" | "k" | "m";

const nf0 = new Intl.NumberFormat("en-GB", { maximumFractionDigits: 0 });
const nf1 = new Intl.NumberFormat("en-GB", { minimumFractionDigits: 1, maximumFractionDigits: 1 });
const nf2 = new Intl.NumberFormat("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const MINUS = "−";

/** Compact euro: €34.6M, €356k, €912. `sign` adds + for positive values. */
export function eur(v: number, sign = false): string {
  if (!Number.isFinite(v)) return "–";
  const a = Math.abs(v);
  const s = v < 0 && a >= 0.5 ? MINUS : sign && v > 0 && a >= 0.5 ? "+" : "";
  let body: string;
  if (a >= 1e9) body = nf2.format(a / 1e9) + "bn";
  else if (a >= 1e6) body = nf2.format(a / 1e6) + "M";
  else if (a >= 1e4) body = nf0.format(a / 1e3) + "k";
  else if (a >= 1e3) body = nf1.format(a / 1e3) + "k";
  else body = nf0.format(a);
  return `${s}€${body}`;
}

/** Full-precision number in the chosen unit, for tables (reconciles to Anaplan). */
export function num(v: number, unit: Unit = "eur"): string {
  if (!Number.isFinite(v)) return "–";
  const d = unit === "eur" ? v : unit === "k" ? v / 1e3 : v / 1e6;
  const f = unit === "eur" ? nf0 : unit === "k" ? nf1 : nf2;
  const out = f.format(Math.abs(d));
  if (out.replace(/[0.,]/g, "") === "") return unit === "eur" ? "0" : f.format(0);
  return (d < 0 ? MINUS : "") + out;
}

export function pct(v: number, sign = true): string {
  if (!Number.isFinite(v)) return "–";
  const s = v < 0 ? MINUS : sign && v > 0 ? "+" : "";
  return `${s}${nf1.format(Math.abs(v * 100))}%`;
}

export function price(v: number): string {
  if (!Number.isFinite(v) || v === 0) return "–";
  return "€" + (Math.abs(v) >= 100 ? nf2.format(v) : new Intl.NumberFormat("en-GB", { maximumSignificantDigits: 4 }).format(v));
}

export function vol(v: number): string {
  return Number.isFinite(v) ? nf0.format(v) : "–";
}

export const UNIT_LABEL: Record<Unit, string> = { eur: "€", k: "€k", m: "€M" };
