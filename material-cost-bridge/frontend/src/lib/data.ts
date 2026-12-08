import { engineCall, engineStatus } from "./engine";
import { browserPlan, httpPlan, type PlanApi, type Snapshot } from "./plan";
import { aggregate, type AggReq, type AggResult } from "./agg";
import type { Line, Meta, Mode } from "./types";

export interface DataSource {
  kind: "api" | "demo";
  meta(): Promise<Meta>;
  lines(mode: Mode, current: string, base: string | null): Promise<Line[]>;
  /** Totals added up on the server: what every screen should use (a large dataset never reaches the browser whole). */
  agg(req: AggReq): Promise<AggResult>;
  upload?(file: File): Promise<Meta>;
  reset?(): Promise<Meta>;
  templateUrl?: string;
}

async function json<T>(r: Response): Promise<T> {
  if (!r.ok) {
    let msg = `${r.status} ${r.statusText}`;
    try { const b = await r.json(); if (b?.detail) msg = typeof b.detail === "string" ? b.detail : JSON.stringify(b.detail); } catch { /* not json */ }
    throw new Error(msg);
  }
  return r.json() as Promise<T>;
}

export const apiSource: DataSource = {
  kind: "api",
  meta: () => fetch("/api/meta").then((r) => json<Meta>(r)),
  lines: (mode, current, base) => {
    const q = new URLSearchParams({ mode, current });
    if (mode === "coc" && base) q.set("base", base);
    return fetch(`/api/lines?${q}`).then((r) => json<{ lines: Line[] }>(r)).then((b) => b.lines);
  },
  agg: (req) => fetch("/api/agg", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(req) })
    .then((r) => json<AggResult>(r)),
  upload: (file) => { const fd = new FormData(); fd.append("file", file); return fetch("/api/upload", { method: "POST", body: fd }).then((r) => json<Meta>(r)); },
  reset: () => fetch("/api/reset", { method: "POST" }).then((r) => json<Meta>(r)),
  templateUrl: "/api/template.zip",
};

interface DemoBundle { meta: Meta; sets: Record<string, { cols: string[]; rows: unknown[][] }> }
let bundle: Promise<DemoBundle> | null = null;
const loadBundle = () => (bundle ??= import("../demo/demo-data.json").then((m) => m.default as unknown as DemoBundle));

/** Static demo: results precomputed by the Python backend (backend/scripts/export_demo.py) are shown at once;
 *  once the in-browser engine has started, everything comes from it, so planning changes show in the bridge. */
export const demoSource: DataSource = {
  kind: "demo",
  meta: () => engineStatus().state === "ready" ? engineCall("meta") as Promise<Meta> : loadBundle().then((b) => b.meta),
  lines: async (mode, current, base) => {
    if (engineStatus().state === "ready") return engineCall("lines", { mode, current, base: mode === "coc" ? base : null }) as Promise<Line[]>;
    const b = await loadBundle();
    const set = b.sets[`${mode}|${current}|${mode === "coc" ? base : ""}`];
    if (!set) throw new Error("This comparison isn't included in the demo data. Pick an earlier base cycle.");
    return set.rows.map((r) => Object.fromEntries(set.cols.map((c, i) => [c, r[i]])) as unknown as Line);
  },
  agg: async (req) => {
    if (engineStatus().state === "ready") return engineCall("agg", { ...req, base: req.mode === "coc" ? req.base : null }) as Promise<AggResult>;
    return aggregate(await demoSource.lines(req.mode, req.current, req.base), req);
  },
};

export const source: DataSource = import.meta.env.MODE === "demo" ? demoSource : apiSource;
let snap: Promise<Snapshot> | null = null;
const loadSnap = () => (snap ??= import("../demo/plan-snapshot.json").then((m) => m.default as unknown as Snapshot));
export const plan: PlanApi = import.meta.env.MODE === "demo"
  ? browserPlan(engineCall, () => engineStatus().state === "ready", loadSnap) : httpPlan;
