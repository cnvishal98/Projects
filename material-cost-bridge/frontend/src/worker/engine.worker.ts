/// <reference lib="webworker" />
/* Runs the Python engine and planning workspace in the browser (Pyodide), for the static demo.
   The Python files are the backend's own source, bundled as text; nothing is rewritten for the browser. */

// The Python runtime (Pyodide) loads from the jsDelivr CDN. To host it yourself, put its files somewhere and build with
// VITE_PYODIDE_URL (core: pyodide.mjs, pyodide.asm.*, pyodide-lock.json) and VITE_PYODIDE_ARCHIVES (stdlib zip, wheels);
// scripts/fetch-pyodide.mjs fetches the core into public-demo/pyodide, served as ./pyodide/.
const V = "314.0.8";
const ARCHIVES = (import.meta.env.VITE_PYODIDE_ARCHIVES as string | undefined) ?? `https://cdn.jsdelivr.net/pyodide/v${V}/full/`;
const CORE = (import.meta.env.VITE_PYODIDE_URL as string | undefined) ?? ARCHIVES;
const LIMIT_S = 150;

const py = import.meta.glob(["../../../backend/app/*.py", "!../../../backend/app/main.py", "../../../backend/engine/*.py"],
  { query: "?raw", import: "default", eager: true }) as Record<string, string>;
const csv = import.meta.glob("../../../samples/beverages/*.csv", { query: "?raw", import: "default", eager: true }) as Record<string, string>;

interface Py { runPython(code: string): unknown; loadPackage(p: string[]): Promise<void>; FS: { mkdirTree(p: string): void; writeFile(p: string, d: string): void }; globals: { get(n: string): (op: string, a: string) => string } }

const post = (m: unknown) => (self as unknown as DedicatedWorkerGlobalScope).postMessage(m);

let call: ((op: string, a: string) => string) | null = null;
const start = async () => {
  post({ type: "progress", stage: "Downloading the Python runtime" });
  const mod = await import(/* @vite-ignore */ `${CORE}pyodide.mjs`);
  const pyodide: Py = await mod.loadPyodide({ indexURL: CORE, stdLibURL: `${ARCHIVES}python_stdlib.zip`, packageBaseUrl: ARCHIVES });
  post({ type: "progress", stage: "Downloading pandas and numpy" });
  await pyodide.loadPackage(["numpy", "pandas"]);
  post({ type: "progress", stage: "Setting up the planning workspace" });
  const put = (files: Record<string, string>, dir: string) => {
    pyodide.FS.mkdirTree(dir);
    for (const [p, text] of Object.entries(files)) pyodide.FS.writeFile(`${dir}/${p.slice(p.lastIndexOf("/") + 1)}`, text);
  };
  put(Object.fromEntries(Object.entries(py).filter(([p]) => p.includes("/app/"))), "/mcb/backend/app");
  put(Object.fromEntries(Object.entries(py).filter(([p]) => p.includes("/engine/"))), "/mcb/backend/engine");
  put(csv, "/mcb/samples/beverages");
  pyodide.runPython("import sys; sys.path.insert(0, '/mcb/backend')\nfrom app import rpc\nrpc.ws().dataset()\ndef _call(op, a):\n    return rpc.call(op, a)");
  call = pyodide.globals.get("_call");
  post({ type: "ready" });
};
const host = (() => { try { return new URL(ARCHIVES).host; } catch { return ARCHIVES; } })();
const ready = Promise.race([
  start(),
  new Promise((_, no) => setTimeout(() => no(new Error(`it was still not ready after ${LIMIT_S} seconds. Python packages are downloaded from ${host}; a company network may block or slow that site`)), LIMIT_S * 1000)),
]).catch((e: Error) => {
  const m = String(e?.message ?? e);
  post({ type: "failed", error: /fetch|load|network|request failed|exit|encodings/i.test(m) && !m.includes("seconds") ? `the Python packages could not be downloaded from ${host}` : m });
  throw e;
});
self.addEventListener("error", (ev) => post({ type: "failed", error: `the engine stopped: ${ev.message || "unknown error"}` }));

self.onmessage = async (ev: MessageEvent<{ id: number; op: string; args: unknown }>) => {
  const { id, op, args } = ev.data;
  try {
    await ready;
    const t0 = performance.now();
    const res = JSON.parse(call!(op, JSON.stringify(args ?? {})));
    post({ type: "result", id, ...res, ms: Math.round(performance.now() - t0) });
  } catch (e) {
    post({ type: "result", id, ok: false, status: 500, error: String((e as Error)?.message ?? e) });
  }
};
