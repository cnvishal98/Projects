import { NMCI_PARTS, type Dim, type Filters, type Line, type Mode } from "./types";

/** A request for totals: lines added up by `by`, for some quarters and filters (backend: service.aggregate). */
export interface AggReq {
  mode: Mode; current: string; base: string | null;
  quarters?: string[]; filters?: Partial<Filters> & { key?: string[] }; by?: (Dim | "key" | "quarter")[];
  metric?: string; top?: number; cap?: number;
}
/** Rows look like lines: grouped attributes filled, the rest blank. Extra counts of what needs attention. */
export type AggRow = Line & {
  n: number; flagged: number; actual_spend: number;
  ex_limits_keys: number; ex_limits_amt: number; ex_missing_keys: number; ex_missing_amt: number;
  ex_jump_keys: number; ex_jump_amt: number; ex_jump_move: number | null; ex_unexplained_keys: number; ex_unexplained_amt: number;
};
export interface AggResult { rows: AggRow[]; total: number; keys_omitted: boolean }

const ATTRS: Dim[] = ["material", "category", "site", "country", "supplier", "payment_term", "uom", "org_currency", "local_currency"];
const SUMS = ["base_spend", "cur_spend", "price", "volume", "direct_fx", "embedded_fx", "nmci", "unexplained", "excluded_spend",
  "base_volume", "cur_volume", ...new Set(Object.values(NMCI_PARTS).flat().map((p) => `nmci_${p}`)), "nmci_others"] as const;
const KINDS = ["limits", "missing", "jump", "unexplained"] as const;

function kindOf(l: Line): { k: (typeof KINDS)[number] | null; amt: number; move: number | null } {
  const move = l.base_price ? l.cur_price / l.base_price - 1 : null;
  if (l.validation === 1) return { k: "limits", amt: l.excluded_spend ?? 0, move };
  if (!l.actualised && l.price_source === "Missing Price" && l.cur_volume > 0) return { k: "missing", amt: Math.abs(l.base_spend), move };
  if (!l.actualised && move !== null && l.cur_spend > 0 && Math.abs(move) > 0.15) return { k: "jump", amt: Math.abs(l.price), move };
  if (l.cause && Math.abs(l.unexplained) >= 0.5) return { k: "unexplained", amt: Math.abs(l.unexplained), move };
  return { k: null, amt: 0, move };
}

/** The same totals worked out in the browser, for the demo (its data is small). */
export function aggregate(lines: Line[], r: AggReq): AggResult {
  let by = (r.by ?? []).filter((b) => b === "key" || b === "quarter" || ATTRS.includes(b as Dim));
  const q = r.quarters?.length ? new Set(r.quarters) : null;
  const f = Object.entries(r.filters ?? {}).filter(([, v]) => v?.length) as [keyof Line, string[]][];
  const L = lines.filter((l) => (!q || q.has(l.quarter)) && f.every(([d, v]) => v.includes(String(l[d]))));
  if (by.includes("key") && by.includes("quarter")) {
    const rows = (r.cap ? L.slice(0, r.cap) : L) as AggRow[];
    return { rows, total: L.length, keys_omitted: rows.length < L.length };
  }
  let omitted = false;
  if (r.cap && by.includes("key") && new Set(L.map((l) => l.key)).size > r.cap) { by = by.filter((b) => b !== "key"); omitted = true; }
  const g = new Map<string, { row: Record<string, unknown>; keys: Record<string, Set<string>> }>();
  for (const l of L) {
    const id = by.map((b) => String(l[b as keyof Line])).join("\u0001");
    let x = g.get(id);
    if (!x) {
      const row: Record<string, unknown> = Object.fromEntries([...ATTRS.map((a) => [a, ""]), ["quarter", ""], ...SUMS.map((s) => [s, 0]),
        ["n", 0], ["flagged", 0], ["actual_spend", 0], ...KINDS.flatMap((k) => [[`ex_${k}_amt`, 0], [`ex_${k}_keys`, 0]]), ["ex_jump_move", null]]);
      for (const b of by) row[b] = l[b as keyof Line];
      row.key = by.includes("key") ? l.key : by.length ? by.map((b) => String(l[b as keyof Line])).join(" · ") : "Total";
      x = { row, keys: Object.fromEntries(KINDS.map((k) => [k, new Set<string>()])) };
      g.set(id, x);
    }
    const row = x.row as Record<string, number>;
    for (const s of SUMS) row[s] += Number(l[s as keyof Line] ?? 0);
    row.n += 1; if (l.cause) row.flagged += 1; if (l.actualised) row.actual_spend += l.cur_spend;
    const e = kindOf(l);
    if (e.k) {
      row[`ex_${e.k}_amt`] += e.amt; x.keys[e.k].add(l.key);
      if (e.k === "jump" && e.move !== null && (x.row.ex_jump_move === null || Math.abs(e.move) > Math.abs(x.row.ex_jump_move as number))) x.row.ex_jump_move = e.move;
    }
  }
  let rows = [...g.values()].map(({ row, keys }) => {
    for (const k of KINDS) row[`ex_${k}_keys`] = keys[k].size;
    const r0 = row as unknown as AggRow;
    r0.base_price = r0.base_volume ? r0.base_spend / r0.base_volume : 0;
    r0.cur_price = r0.cur_volume ? r0.cur_spend / r0.cur_volume : 0;
    return r0;
  });
  const total = rows.length;
  if (r.metric && r.top) {
    const eff = (x: AggRow) => Math.abs(r.metric === "change" ? x.cur_spend - x.base_spend : -(x[r.metric as keyof AggRow] as number));
    rows = rows.sort((a, b) => eff(b) - eff(a)).slice(0, r.top);
  }
  return { rows, total, keys_omitted: omitted };
}
