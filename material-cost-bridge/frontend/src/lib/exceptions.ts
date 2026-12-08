import type { Line } from "./types";

/** What needs a person's attention in a cycle's forecast. Found by the app, not by checking every line. */
export type ExKind = "limits" | "missing" | "jump" | "unexplained";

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
