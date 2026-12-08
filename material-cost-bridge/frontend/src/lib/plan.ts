/** Planning workspace client: the same operations over HTTP (FastAPI) or, in the static demo, in the browser
 *  (the Python engine and workspace running in Pyodide, see src/worker/engine.worker.ts). */

export type Role = "admin" | "data" | "analyst" | "buyer" | "approver" | "fpa" | "viewer";
export type State = "setup" | "loading" | "calculated" | "buyer_input" | "validation" | "locked" | "closed";
export type Kind = "master" | "transaction" | "planner" | "approval" | "parameter";

export interface Actor { user: string; role: Role }

export interface CycleInfo {
  cycle: string;
  state: State;
  label: string;
  history: { time: string; user: string; to: State; note?: string }[];
  settings: Record<string, string>;
  readiness: { table: string; label: string; rows: number }[];
  actions: { id: string; label: string; roles: Role[] }[];
  frozen: boolean;
  snapshot_only: boolean;
}
export interface WorkspaceInfo {
  cycles: CycleInfo[];
  states: { id: State; label: string }[];
  roles: Record<Role, string>;
  open_for: Record<string, State[]>;
}
export interface TableInfo {
  name: string; label: string; kind: Kind; owners: Role[]; rows: number; columns: string[]; nk: string[];
  cycle_scoped: boolean; last_change: { time: string; user: string; action: string } | null;
}
export type Row = Record<string, string>;
export interface TableRows { name: string; columns: string[]; total: number; rows: Row[] }
export interface Preview {
  id: string; table: string; label: string; filename: string; scope: string; ignored_columns: string[];
  errors: string[]; error_count: number; key_columns: string[];
  counts: { added: number; changed: number; removed: number; unchanged: number; rows: number };
  sample_added: Row[]; sample_changed: { row: Row; changes: Record<string, { old: string; new: string }> }[]; sample_removed: Row[];
}
export interface Flag {
  key: string; quarter: string; material: string; category: string; country: string; supplier: string; price_source: string;
  forecast_price: number; prev_price_oc: number; coc_movement: number; nmci: number; coc_outlier: boolean; nmci_outlier: boolean;
  coc_limit: [number, number] | null; nmci_limit: [number, number] | null; currency: string;
  status: "open" | "approved" | "sent_back"; comment: string | null; by: string | null; time: string | null;
}
export interface Flags { cycle: string; state: State; validation_on: boolean; flags: Flag[] }
export interface AuditRec {
  time: string; user: string; role: Role; action: string; table?: string; cycle?: string | null; detail?: string;
  row?: Row; changes?: Record<string, { old: string | null; new: string | null }>; reason?: string | null;
}

export interface PlanApi {
  kind: "api" | "browser";
  workspace(): Promise<WorkspaceInfo>;
  tables(): Promise<TableInfo[]>;
  table(name: string, cycle?: string): Promise<TableRows>;
  csv(name: string, cycle?: string): Promise<string>;
  preview(name: string, file: File, a: Actor): Promise<Preview>;
  accept(id: string, a: Actor): Promise<unknown>;
  discard(id: string): Promise<unknown>;
  upsert(name: string, rows: Row[], reason: string, a: Actor): Promise<{ changed: number }>;
  remove(name: string, row: Row, reason: string, a: Actor): Promise<unknown>;
  flags(cycle: string): Promise<Flags>;
  decide(cycle: string, key: string, quarter: string, decision: "approve" | "send_back" | "reopen", comment: string, a: Actor): Promise<unknown>;
  act(cycle: string, action: string, a: Actor, note?: string): Promise<unknown>;
  newCycle(body: { cycle: string; cycle_month: string; actualised_quarters: number; copy_from: string }, a: Actor): Promise<{ copied: Record<string, number> }>;
  audit(): Promise<AuditRec[]>;
}

async function json<T>(r: Response): Promise<T> {
  if (!r.ok) {
    let msg = `${r.status} ${r.statusText}`;
    try { const b = await r.json(); if (b?.detail) msg = typeof b.detail === "string" ? b.detail : JSON.stringify(b.detail); } catch { /* not json */ }
    throw new Error(msg);
  }
  return r.json() as Promise<T>;
}
const h = (a: Actor) => ({ "X-User": a.user, "X-Role": a.role, "Content-Type": "application/json" });
const q = (cycle?: string) => (cycle ? `?cycle=${encodeURIComponent(cycle)}` : "");

export const httpPlan: PlanApi = {
  kind: "api",
  workspace: () => fetch("/api/workspace").then((r) => json(r)),
  tables: () => fetch("/api/tables").then((r) => json(r)),
  table: (name, cycle) => fetch(`/api/tables/${name}${q(cycle)}`).then((r) => json(r)),
  csv: (name, cycle) => fetch(`/api/download/table/${name}?format=csv${cycle ? `&cycle=${encodeURIComponent(cycle)}` : ""}`)
    .then((r) => r.text()).then((t) => t.replace(/^\uFEFF/, "")),
  preview: (name, file, a) => {
    const fd = new FormData(); fd.append("file", file);
    return fetch(`/api/tables/${name}/preview`, { method: "POST", body: fd, headers: { "X-User": a.user, "X-Role": a.role } }).then((r) => json(r));
  },
  accept: (id, a) => fetch(`/api/loads/${id}/accept`, { method: "POST", headers: h(a) }).then((r) => json(r)),
  discard: (id) => fetch(`/api/loads/${id}`, { method: "DELETE" }).then((r) => json(r)),
  upsert: (name, rows, reason, a) => fetch(`/api/tables/${name}/row`, { method: "PUT", headers: h(a), body: JSON.stringify({ rows, reason }) }).then((r) => json(r)),
  remove: (name, row, reason, a) => fetch(`/api/tables/${name}/delete`, { method: "POST", headers: h(a), body: JSON.stringify({ row, reason }) }).then((r) => json(r)),
  flags: (cycle) => fetch(`/api/cycles/${cycle}/flags`).then((r) => json(r)),
  decide: (cycle, key, quarter, decision, comment, a) =>
    fetch(`/api/cycles/${cycle}/decide`, { method: "POST", headers: h(a), body: JSON.stringify({ key, quarter, decision, comment }) }).then((r) => json(r)),
  act: (cycle, action, a, note) => fetch(`/api/cycles/${cycle}/action`, { method: "POST", headers: h(a), body: JSON.stringify({ action, note }) }).then((r) => json(r)),
  newCycle: (body, a) => fetch("/api/cycles", { method: "POST", headers: h(a), body: JSON.stringify(body) }).then((r) => json(r)),
  audit: () => fetch("/api/audit").then((r) => json(r)),
};

// ---------- in-browser (demo) ----------

type Call = (op: string, args?: Record<string, unknown>) => Promise<unknown>;

/** The workspace as it starts (exported by backend/scripts/export_demo.py), so screens open before the engine has. */
export interface Snapshot {
  workspace: WorkspaceInfo; tables: TableInfo[]; rows: Record<string, { columns: string[]; rows: string[][] }>;
  flags: Record<string, Flags>; audit: AuditRec[];
}

export function browserPlan(call: Call, ready: () => boolean, snapshot: () => Promise<Snapshot>): PlanApi {
  const who = (a: Actor) => ({ user: a.user, role: a.role });
  const rowsOf = async (name: string, cycle?: string): Promise<TableRows> => {
    const t = (await snapshot()).rows[name];
    if (!t) throw new Error(`Unknown table '${name}'.`);
    const ci = t.columns.indexOf("cycle");
    const list = t.rows.filter((r) => !cycle || ci < 0 || name === "cycles" || r[ci] === cycle);
    return { name, columns: t.columns, total: list.length, rows: list.map((r) => Object.fromEntries(t.columns.map((c, i) => [c, r[i]]))) };
  };
  const csvCell = (v: string) => (/[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);
  const read = <T,>(live: () => Promise<T>, saved: () => Promise<T>) => (ready() ? live() : saved());
  return {
    kind: "browser",
    workspace: () => read(() => call("workspace") as Promise<WorkspaceInfo>, async () => (await snapshot()).workspace),
    tables: () => read(() => call("tables") as Promise<TableInfo[]>, async () => (await snapshot()).tables),
    table: (name, cycle) => read(() => call("table", { name, cycle }) as Promise<TableRows>, () => rowsOf(name, cycle)),
    csv: (name, cycle) => read(() => call("csv", { name, cycle }) as Promise<string>, async () => {
      const t = await rowsOf(name, cycle);
      return [t.columns.join(","), ...t.rows.map((r) => t.columns.map((c) => csvCell(String(r[c] ?? ""))).join(","))].join("\n") + "\n";
    }),
    preview: async (name, file, a) => call("preview", { name, filename: file.name, text: await file.text(), ...who(a) }) as Promise<Preview>,
    accept: (id, a) => call("accept", { id, ...who(a) }),
    discard: (id) => (ready() ? call("discard", { id }) : Promise.resolve({ ok: true })),
    upsert: (name, rows, reason, a) => call("upsert", { name, rows, reason, ...who(a) }) as Promise<{ changed: number }>,
    remove: (name, row, reason, a) => call("delete", { name, row, reason, ...who(a) }),
    flags: (cycle) => read(() => call("flags", { cycle }) as Promise<Flags>, async () => {
      const f = (await snapshot()).flags[cycle];
      if (!f) throw new Error(`Unknown cycle '${cycle}'.`);
      return f;
    }),
    decide: (cycle, key, quarter, decision, comment, a) => call("decide", { cycle, key, quarter, decision, comment, ...who(a) }),
    act: (cycle, action, a, note) => call("act", { cycle, action, note, ...who(a) }),
    newCycle: (body, a) => call("new_cycle", { ...body, ...who(a) }) as Promise<{ copied: Record<string, number> }>,
    audit: () => read(() => call("audit") as Promise<AuditRec[]>, async () => (await snapshot()).audit),
  };
}

export const ROLE_LABEL: Record<Role, string> = {
  admin: "Model owner", data: "Data integration", analyst: "Commodity analyst", buyer: "Buyer", approver: "Approver",
  fpa: "FP&A", viewer: "Viewer",
};
export const KIND_LABEL: Record<Kind, string> = {
  master: "Master data", transaction: "Transaction and market data", planner: "Planner input", approval: "Approvals",
  parameter: "Cycle settings",
};
export const STATE_ORDER: State[] = ["setup", "loading", "calculated", "buyer_input", "validation", "locked", "closed"];
export const STATE_LABEL: Record<State, string> = {
  setup: "Setup", loading: "Loading", calculated: "Calculated", buyer_input: "Buyer input", validation: "Validation",
  locked: "Locked", closed: "Closed",
};
export const STATE_HELP: Record<State, string> = {
  setup: "Cycle settings can change. No data loaded yet.",
  loading: "Data teams load forecast volume, FX, contract and commodity prices.",
  calculated: "First forecast is ready to review. Loads still allowed.",
  buyer_input: "Buyers and analysts edit quarter-on-quarter %, override prices and index overrides.",
  validation: "Approvers clear prices outside the limits, or send them back.",
  locked: "No more edits. FP&A reviews the bridge.",
  closed: "Numbers frozen. This cycle is the base for the next cycle on cycle.",
};
export const canDo = (owners: Role[], role: Role) => role === "admin" || owners.includes(role);
