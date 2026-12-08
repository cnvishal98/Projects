import type { Line } from "./types";

/** What needs a person's attention in a cycle's forecast. Found by the app, not by checking every line. */
export type ExKind = "limits" | "missing" | "jump" | "unexplained";

export const EX_LABEL: Record<ExKind, string> = {
  limits: "Left out by the price limits",
  missing: "No forecast price",
  jump: "Big price move vs the base",
  unexplained: "Change the rules can't allocate",
};
export const EX_HELP: Record<ExKind, string> = {
  limits: "The forecast price moved more than the limits allow for its country and category (cycle-on-cycle % or NMCI), so it is left out of the reports. Correct the price with a buyer override, or change the limits.",
  missing: "The key has forecast volume but no price could be found (no contract, previous cycle or actual price). Its spend counts as zero. Add an override price or a contract price.",
  jump: "The forecast price moved more than the chosen threshold against the base, but stays within the limits. Worth a look before locking.",
  unexplained: "Spend change that the impact rules leave unallocated: code churn, new or discontinued keys, actual spend that differs from price × volume.",
};
export const EX_ORDER: ExKind[] = ["limits", "missing", "jump", "unexplained"];

export interface Exception {
  kind: ExKind;
  line: Line;
  /** Effect on spend in EUR (cost increase positive) that the exception carries. */
  amount: number;
  /** Price move vs the base, where it applies. */
  move: number | null;
}

export function findExceptions(lines: Line[], jump = 0.15): Exception[] {
  const out: Exception[] = [];
  for (const l of lines) {
    const move = l.base_price ? l.cur_price / l.base_price - 1 : null;
    if (l.validation === 1) { out.push({ kind: "limits", line: l, amount: l.excluded_spend ?? 0, move: l.coc_movement ?? move }); continue; }
    if (!l.actualised && l.price_source === "Missing Price" && l.cur_volume > 0) { out.push({ kind: "missing", line: l, amount: -l.base_spend, move: null }); continue; }
    if (!l.actualised && move !== null && l.cur_spend > 0 && Math.abs(move) > jump) { out.push({ kind: "jump", line: l, amount: -l.price, move }); continue; }
    if (l.cause && Math.abs(l.unexplained) >= 0.5) out.push({ kind: "unexplained", line: l, amount: -l.unexplained, move });
  }
  return out;
}

export function summarise(ex: Exception[]): Record<ExKind, { count: number; amount: number; keys: number }> {
  const s = Object.fromEntries(EX_ORDER.map((k) => [k, { count: 0, amount: 0, keys: new Set<string>() }])) as unknown as Record<ExKind, { count: number; amount: number; keys: Set<string> }>;
  for (const e of ex) { const x = s[e.kind]; x.count += 1; x.amount += e.amount; x.keys.add(e.line.key); }
  return Object.fromEntries(EX_ORDER.map((k) => [k, { count: s[k].count, amount: s[k].amount, keys: s[k].keys.size }])) as Record<ExKind, { count: number; amount: number; keys: number }>;
}
