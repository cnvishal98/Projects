import type { Dim, Driver, Filters, Line, Metric, Mode } from "./types";

/** Sums keep the Anaplan sign for impacts (positive = saving). Spend effect = −impact. */
export interface Sums {
  base_spend: number;
  cur_spend: number;
  price: number;
  volume: number;
  direct_fx: number;
  embedded_fx: number;
  nmci: number;
  unexplained: number;
  lines: number;
  flagged: number;
}

const F = ["base_spend", "cur_spend", "price", "volume", "direct_fx", "embedded_fx", "nmci", "unexplained"] as const;

export const zero = (): Sums => ({ base_spend: 0, cur_spend: 0, price: 0, volume: 0, direct_fx: 0, embedded_fx: 0, nmci: 0, unexplained: 0, lines: 0, flagged: 0 });

export function add(s: Sums, l: Line | Sums): Sums {
  for (const f of F) s[f] += l[f];
  if ("lines" in l) { s.lines += l.lines; s.flagged += l.flagged; }
  else if ("n" in l) { const a = l as Line & { n: number; flagged: number }; s.lines += a.n; s.flagged += a.flagged; }   // totals from the server
  else { s.lines += 1; if (l.cause) s.flagged += 1; }
  return s;
}

export function sum(lines: Line[]): Sums {
  const s = zero();
  for (const l of lines) add(s, l);
  return s;
}

/** Value of a metric as an effect on spend (cost increase > 0). */
export function spendEffect(s: Sums, m: Metric | "unexplained" | "price"): number {
  if (m === "change") return s.cur_spend - s.base_spend;
  return -s[m];
}

export function matches(l: Line, f: Filters): boolean {
  return (Object.keys(f) as Dim[]).every((d) => !f[d]?.length || f[d].includes(l[d]));
}

// ---------- periods ----------

const QRX = /^(?:FY)?(\d{2,4})-?Q([1-4])$/i;
export function qIndex(q: string): number {
  const m = QRX.exec(q.trim());
  return m ? Number(m[1]) * 4 + Number(m[2]) - 1 : NaN;
}
export const fyOf = (q: string) => q.split("-")[0];
export const qLabel = (q: string) => q.replace("-", " ");

export interface PeriodOption { id: string; label: string; quarters: string[]; kind: "fy" | "q" }

/** FY and quarter choices that have something to compare against in this mode. */
export function periodOptions(quarters: string[], mode: Mode): PeriodOption[] {
  const sorted = [...quarters].sort((a, b) => qIndex(a) - qIndex(b));
  const have = new Set(sorted.map(qIndex));
  const comparable = (q: string) =>
    mode === "coc" ? true : mode === "yoy" ? have.has(qIndex(q) - 4) : have.has(qIndex(q) - 1);
  const ok = sorted.filter(comparable);
  const out: PeriodOption[] = [];
  for (const fy of [...new Set(ok.map(fyOf))]) {
    const qs = ok.filter((q) => fyOf(q) === fy);
    out.push({ id: fy, label: qs.length === 4 ? `${fy} full year` : `${fy} (${qs.map((q) => q.split("-")[1]).join(", ")})`, quarters: qs, kind: "fy" });
    for (const q of qs) out.push({ id: q, label: qLabel(q), quarters: [q], kind: "q" });
  }
  return out;
}

export function baseLabel(mode: Mode, current: string, base: string | null, period: PeriodOption | undefined): string {
  if (!period) return "";
  if (mode === "coc") return `${base} · ${period.label.replace(" full year", "")}`;
  if (mode === "yoy") {
    const shift = (q: string) => { const i = qIndex(q) - 4; return `FY${Math.floor(i / 4)}-Q${(i % 4) + 1}`; };
    const qs = period.quarters.map(shift);
    return `${current} · ${period.kind === "fy" ? fyOf(qs[0]) : qLabel(qs[0])}`;
  }
  const i = qIndex(period.quarters[0]) - 1;
  const prev = `FY${Math.floor(i / 4)}-Q${(i % 4) + 1}`;
  return period.kind === "fy" ? `${current} · previous quarters` : `${current} · ${qLabel(prev)}`;
}

// ---------- grouping ----------

export interface Node {
  id: string;
  label: string;
  level: number;
  dim: Dim | "key";
  sums: Sums;
  children: Node[];
  key?: string;
  attrs?: Line;
  causes: Record<string, number>;
}

export function tree(lines: Line[], groupBy: Dim[], keyLevel = true): Node[] {
  const root: Node = { id: "", label: "", level: -1, dim: "key", sums: zero(), children: [], causes: {} };
  const index = new Map<string, Node>();
  for (const l of lines) {
    let parent = root;
    let path = "";
    const levels: (Dim | "key")[] = keyLevel || !groupBy.length ? [...groupBy, "key"] : groupBy;
    levels.forEach((d, i) => {
      const val = d === "key" ? l.key : l[d];
      path += `/${d}:${val}`;
      let n = index.get(path);
      if (!n) {
        n = { id: path, label: val, level: i, dim: d, sums: zero(), children: [], causes: {} };
        if (d === "key") { n.key = l.key; n.attrs = l; }
        index.set(path, n);
        parent.children.push(n);
      }
      add(n.sums, l);
      if (l.cause) n.causes[l.cause] = (n.causes[l.cause] ?? 0) + 1;
      parent = n;
    });
  }
  const sortRec = (ns: Node[]) => { ns.sort((a, b) => b.sums.cur_spend - a.sums.cur_spend || a.label.localeCompare(b.label)); ns.forEach((n) => sortRec(n.children)); };
  sortRec(root.children);
  return root.children;
}

export function flatten(nodes: Node[], expanded: Set<string>, out: Node[] = []): Node[] {
  for (const n of nodes) {
    out.push(n);
    if (n.children.length && expanded.has(n.id)) flatten(n.children, expanded, out);
  }
  return out;
}

export function allGroupIds(nodes: Node[], out: string[] = []): string[] {
  for (const n of nodes) if (n.children.length) { out.push(n.id); allGroupIds(n.children, out); }
  return out;
}

// ---------- movers and quarters ----------

export interface Mover { label: string; value: number; sums: Sums }

export function movers(lines: Line[], dim: Dim | "key", metric: Metric | Driver, n = 8): Mover[] {
  const g = new Map<string, Sums>();
  for (const l of lines) {
    const k = dim === "key" ? l.key : l[dim];
    add(g.get(k) ?? (g.set(k, zero()), g.get(k)!), l);
  }
  return [...g.entries()]
    .map(([label, s]) => ({ label, value: spendEffect(s, metric), sums: s }))
    .filter((m) => Math.abs(m.value) >= 0.5)
    .sort((a, b) => Math.abs(b.value) - Math.abs(a.value))
    .slice(0, n);
}

export function byQuarter(lines: Line[], quarters: string[]): { quarter: string; sums: Sums }[] {
  const g = new Map<string, Sums>(quarters.map((q) => [q, zero()]));
  for (const l of lines) { const s = g.get(l.quarter); if (s) add(s, l); }
  return quarters.map((q) => ({ quarter: q, sums: g.get(q)! }));
}

export function causes(lines: Line[]): { cause: string; amount: number; count: number }[] {
  const g = new Map<string, { amount: number; count: number }>();
  for (const l of lines) {
    if (!l.cause) continue;
    const c = g.get(l.cause) ?? { amount: 0, count: 0 };
    c.amount += l.validation === 1 ? -(l.excluded_spend ?? 0) : -l.unexplained; c.count += 1;
    g.set(l.cause, c);
  }
  return [...g.entries()].map(([cause, v]) => ({ cause, ...v })).sort((a, b) => Math.abs(b.amount) - Math.abs(a.amount));
}
