import { AllCommunityModule, ModuleRegistry, type ColDef, type ColGroupDef, type GridApi, type ICellRendererParams, type SortChangedEvent } from "ag-grid-community";
import { AgGridReact } from "ag-grid-react";
import { ChevronRight, ChevronsDownUp, ChevronsUpDown, Download, Search, TriangleAlert, X } from "lucide-react";
import { useCallback, useMemo, useRef, useState } from "react";
import { type Node, type Sums, allGroupIds, flatten, spendEffect, sum, tree } from "../lib/aggregate";
import { type Unit, UNIT_LABEL, num, pct } from "../lib/format";
import { gridTheme } from "../lib/gridTheme";
import { DIM_LABEL, type Dim, type Line, type SignMode } from "../lib/types";
import { Button, CardHeader, Segmented, Select, cx } from "./ui";

ModuleRegistry.registerModules([AllCommunityModule]);

export const GROUPINGS: { id: string; label: string; dims: Dim[] }[] = [
  { id: "cat-mat", label: "Category › Material › Key", dims: ["category", "material"] },
  { id: "cat", label: "Category › Key", dims: ["category"] },
  { id: "cat-cty", label: "Category › Country › Key", dims: ["category", "country"] },
  { id: "cty-cat", label: "Country › Category › Key", dims: ["country", "category"] },
  { id: "cty-site", label: "Country › Site › Key", dims: ["country", "site"] },
  { id: "sup", label: "Supplier › Key", dims: ["supplier"] },
  { id: "mat-site", label: "Material › Site › Key", dims: ["material", "site"] },
  { id: "site-cat", label: "Site › Category › Key", dims: ["site", "category"] },
  { id: "sup-mat", label: "Supplier › Material › Key", dims: ["supplier", "material"] },
  { id: "pt", label: "Payment term › Key", dims: ["payment_term"] },
  { id: "cur", label: "Original currency › Key", dims: ["org_currency"] },
  { id: "key", label: "Keys only", dims: [] },
];

type Field = "base_spend" | "cur_spend" | "change" | "changePct" | "price" | "volume" | "nmci" | "direct_fx" | "embedded_fx" | "unexplained";

function value(s: Sums, f: Field, sign: SignMode): number {
  if (f === "base_spend" || f === "cur_spend") return s[f];
  if (f === "change") return s.cur_spend - s.base_spend;
  if (f === "changePct") return s.base_spend ? (s.cur_spend - s.base_spend) / s.base_spend : NaN;
  const eff = spendEffect(s, f);
  return sign === "spend" ? eff : -eff;
}

function sortTree(nodes: Node[], f: Field | null, dir: "asc" | "desc" | null, sign: SignMode): Node[] {
  if (!f || !dir) return nodes;
  const k = dir === "asc" ? 1 : -1;
  const rec = (ns: Node[]): Node[] => [...ns]
    .sort((a, b) => {
      const va = value(a.sums, f, sign), vb = value(b.sums, f, sign);
      if (Number.isNaN(va)) return 1;
      if (Number.isNaN(vb)) return -1;
      return (va - vb) * k;
    })
    .map((n) => ({ ...n, children: rec(n.children) }));
  return rec(nodes);
}

export function DrillGrid({ lines, grouping, onGrouping, sign, onOpenKey, subtitle, keyLevel = true }: {
  lines: Line[]; grouping: string; onGrouping: (g: string) => void; sign: SignMode; onOpenKey: (key: string) => void; subtitle: string;
  /** false when the rows are totals without the 5 Keys (too many to list) */
  keyLevel?: boolean;
}) {
  const api = useRef<GridApi | null>(null);
  const [unit, setUnit] = useState<Unit>("eur");
  const [q, setQ] = useState("");
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [sort, setSort] = useState<{ f: Field | null; dir: "asc" | "desc" | null }>({ f: null, dir: null });
  const dims = GROUPINGS.find((g) => g.id === grouping)?.dims ?? [];

  const filtered = useMemo(() => {
    const s = q.trim().toLowerCase();
    if (!s) return lines;
    return lines.filter((l) => [l.key, l.material, l.category, l.site, l.country, l.supplier, l.payment_term].some((v) => v.toLowerCase().includes(s)));
  }, [lines, q]);
  const nodes = useMemo(() => sortTree(tree(filtered, dims, keyLevel), sort.f, sort.dir, sign), [filtered, dims, sort, sign, keyLevel]);
  const effExpanded = useMemo(() => (q.trim() ? new Set(allGroupIds(nodes)) : expanded), [q, nodes, expanded]);
  const rows = useMemo(() => flatten(nodes, effExpanded), [nodes, effExpanded]);
  const total = useMemo(() => sum(filtered), [filtered]);
  const totalRow = useMemo<Node[]>(() => [{ id: "__total", label: "Total", level: 0, dim: "key", sums: total, children: [], causes: {} }], [total]);

  const toggle = useCallback((id: string) => setExpanded((e) => { const n = new Set(e); if (n.has(id)) n.delete(id); else n.add(id); return n; }), []);
  const allIds = useMemo(() => allGroupIds(nodes), [nodes]);
  const allOpen = allIds.length > 0 && allIds.every((id) => effExpanded.has(id));

  const columnDefs = useMemo<(ColDef<Node> | ColGroupDef<Node>)[]>(() => {
    const money = (f: Field, header: string, impact: boolean, extra: Partial<ColDef<Node>> = {}): ColDef<Node> => ({
      colId: f, headerName: header, type: "rightAligned", flex: 1, minWidth: impact ? 96 : 112, sortable: true, comparator: () => 0,
      valueGetter: (p) => (p.data ? value(p.data.sums, f, sign) : 0),
      valueFormatter: (p) => (f === "changePct" ? (Number.isNaN(p.value) ? "new" : pct(p.value)) : num(p.value, unit)),
      cellClass: (p) => {
        const v = p.value as number;
        const eff = sign === "spend" || f === "change" || f === "changePct" ? v : -v;
        return cx("tnum", impact && Math.abs(v) >= 0.5 && (eff > 0 ? "text-adv-text" : "text-fav-text"), p.node.rowPinned && "font-semibold");
      },
      ...extra,
    });
    return [
      {
        colId: "name", headerName: dims.length ? dims.map((d) => DIM_LABEL[d]).join(" › ") + " › Key" : "Key",
        pinned: "left", width: 330, sortable: false,
        cellRenderer: (p: ICellRendererParams<Node>) => <NameCell node={p.data!} pinned={!!p.node.rowPinned} open={effExpanded.has(p.data!.id)} onToggle={toggle} />,
      },
      money("base_spend", "Base spend", false),
      money("volume", "Volume", true),
      {
        headerName: "Price", marryChildren: true, headerClass: "mcb-group-header",
        children: [
          money("price", "Total", true, { headerTooltip: "Price impact = NMCI + Direct FX + Embedded FX", cellClass: (p) => cx("tnum text-ink-2", p.node.rowPinned && "font-semibold") }),
          money("nmci", "NMCI", true),
          money("direct_fx", "Direct FX", true),
          money("embedded_fx", "Embedded FX", true),
        ],
      },
      money("unexplained", "Unexplained", true, { headerTooltip: "Spend change the rules leave unallocated" }),
      money("cur_spend", "Current spend", false),
      money("change", "Change", true),
      money("changePct", "Change %", false, { minWidth: 86 }),
    ];
  }, [dims, sign, unit, effExpanded, toggle]);

  const onSortChanged = (e: SortChangedEvent) => {
    const c = e.api.getColumnState().find((s) => s.sort);
    setSort(c ? { f: c.colId as Field, dir: c.sort as "asc" | "desc" } : { f: null, dir: null });
  };

  const exportCsv = () => api.current?.exportDataAsCsv({
    fileName: "cost-bridge-drilldown.csv",
    processCellCallback: (p) => {
      if (p.column.getColId() === "name") { const n = p.node?.data as Node | undefined; return n ? `${"  ".repeat(n.level)}${n.label}` : ""; }
      return p.column.getColId() === "changePct" ? (Number.isNaN(p.value) ? "" : (p.value * 100).toFixed(2)) : String(Math.round(p.value as number));
    },
  });

  return (
    <section className="card overflow-hidden">
      <CardHeader title="Drill-down" subtitle={subtitle}
        right={<>
          <div className="relative">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 size-4 -translate-y-1/2 text-muted" />
            <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search key, material, site…" aria-label="Search lines"
              className="h-9 w-60 rounded-[9px] border border-line-strong bg-surface pl-8 pr-7 text-[13px] shadow-card outline-none placeholder:text-muted focus:border-focus" />
            {q && <button aria-label="Clear search" onClick={() => setQ("")} className="absolute right-2 top-1/2 -translate-y-1/2 text-muted hover:text-ink"><X className="size-4" /></button>}
          </div>
          <Select ariaLabel="Group rows by" value={grouping} onChange={onGrouping} options={GROUPINGS.map((g) => ({ value: g.id, label: g.label }))} />
          <Segmented size="sm" label="Units" value={unit} onChange={setUnit} options={(["eur", "k", "m"] as Unit[]).map((u) => ({ value: u, label: UNIT_LABEL[u] }))} />
          <Button variant="ghost" title={allOpen ? "Collapse all" : "Expand all"} disabled={!allIds.length}
            icon={allOpen ? <ChevronsDownUp className="size-4" /> : <ChevronsUpDown className="size-4" />}
            onClick={() => setExpanded(allOpen ? new Set() : new Set(allIds))} />
          <Button variant="ghost" title="Export as CSV" icon={<Download className="size-4" />} onClick={exportCsv} />
        </>} />
      <div className="mt-3 border-t border-line transition-[height] duration-200" style={{ height: Math.min(560, Math.max(260, 82 + 38 * (rows.length + 1) + 4)) }}>
        <AgGridReact<Node>
          theme={gridTheme}
          rowData={rows}
          pinnedBottomRowData={totalRow}
          columnDefs={columnDefs}
          getRowId={(p) => p.data.id}
          defaultColDef={{ resizable: true, suppressMovable: true, sortingOrder: ["desc", "asc", null] }}
          onGridReady={(e) => { api.current = e.api; }}
          onSortChanged={onSortChanged}
          onRowClicked={(e) => {
            const n = e.data;
            if (!n || e.rowPinned) return;
            if ((e.event?.target as HTMLElement | null)?.closest("button")) return; // chevron handles itself
            if (n.children.length) toggle(n.id);
            else if (n.key) onOpenKey(n.key);
          }}
          getRowClass={(p) => cx(p.data?.children.length ? "mcb-group-row" : "mcb-leaf-row", p.data && `mcb-level-${p.data.level}`)}
          suppressCellFocus
          animateRows={false}
          tooltipShowDelay={300}
          overlayNoRowsTemplate='<span style="color:var(--muted)">No lines match this selection</span>'
        />
      </div>
    </section>
  );
}

function NameCell({ node, pinned, open, onToggle }: { node: Node; pinned: boolean; open: boolean; onToggle: (id: string) => void }) {
  if (pinned) return <span className="font-semibold">Total</span>;
  const isGroup = node.children.length > 0;
  const flags = Object.entries(node.causes);
  return (
    <div className="flex h-full items-center gap-1.5" style={{ paddingLeft: node.level * 20 }}>
      {isGroup ? (
        <button aria-label={open ? "Collapse" : "Expand"} aria-expanded={open}
          onClick={(e) => { e.stopPropagation(); onToggle(node.id); }}
          className="grid size-5 shrink-0 place-items-center rounded-md text-muted hover:bg-surface-3 hover:text-ink">
          <ChevronRight className={cx("size-4 transition-transform duration-150", open && "rotate-90")} />
        </button>
      ) : <span className="size-5 shrink-0" />}
      <span title={node.label} className={cx("truncate", isGroup ? "font-semibold text-ink" : "font-medium text-ink-2 tnum text-[12.5px]")}>{node.label}</span>
      {!isGroup && node.attrs && <span className="truncate text-[12px] text-muted">{node.attrs.supplier}{node.attrs.org_currency !== node.attrs.local_currency ? ` · bought in ${node.attrs.org_currency}, local ${node.attrs.local_currency}` : ""}</span>}
      {isGroup && <span className="tnum text-[11.5px] text-muted">{countLeaves(node)}</span>}
      {flags.length > 0 && (
        <span title={flags.map(([c, n]) => `${c}: ${n} line${n > 1 ? "s" : ""}`).join("\n")}
          className="ml-auto inline-flex shrink-0 items-center gap-1 rounded-md bg-warn-soft px-1.5 py-0.5 text-[11px] font-medium text-warn-text">
          <TriangleAlert className="size-3" />{flags.reduce((a, [, n]) => a + n, 0)}
        </span>
      )}
    </div>
  );
}

function countLeaves(n: Node): number {
  return n.children.length ? n.children.reduce((a, c) => a + countLeaves(c), 0) : 1;
}
