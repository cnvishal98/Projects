/** Client for the in-browser engine worker (demo build only). */

type Listener = (s: EngineStatus) => void;
export interface EngineStatus { state: "idle" | "starting" | "ready" | "failed"; stage?: string; error?: string }

let worker: Worker | null = null;
let seq = 0;
const waiting = new Map<number, { ok: (v: unknown) => void; fail: (e: Error) => void }>();
let status: EngineStatus = { state: "idle" };
const listeners = new Set<Listener>();
const set = (s: EngineStatus) => { status = s; listeners.forEach((l) => l(s)); };

export function engineStatus() { return status; }
export function onEngine(l: Listener) { listeners.add(l); return () => { listeners.delete(l); }; }

export function startEngine() {
  if (worker) return;
  set({ state: "starting", stage: "Starting" });
  worker = new Worker(new URL("../worker/engine.worker.ts", import.meta.url), { type: "module" });
  worker.onmessage = (ev) => {
    const m = ev.data;
    if (m.type === "progress") set({ state: "starting", stage: m.stage });
    else if (m.type === "ready") set({ state: "ready" });
    else if (m.type === "failed") set({ state: "failed", error: m.error });
    else if (m.type === "result") {
      const w = waiting.get(m.id); waiting.delete(m.id);
      if (!w) return;
      if (m.ok) w.ok(m.data); else w.fail(new Error(m.error));
    }
  };
  worker.onerror = (e) => set({ state: "failed", error: e.message || "The engine could not start." });
}

export function engineCall(op: string, args: Record<string, unknown> = {}): Promise<unknown> {
  startEngine();
  return new Promise((ok, fail) => {
    const id = ++seq;
    waiting.set(id, { ok, fail });
    worker!.postMessage({ id, op, args });
  });
}
