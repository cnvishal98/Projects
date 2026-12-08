/// <reference lib="webworker" />
/* Runs the Python engine and planning workspace in the browser (Pyodide), for the static demo.
   The Python files are the backend's own source, bundled as text; nothing is rewritten for the browser. */

const PYODIDE = (import.meta.env.VITE_PYODIDE_URL as string | undefined) ?? "https://cdn.jsdelivr.net/pyodide/v314.0.8/full/";

const py = import.meta.glob(["../../../backend/app/*.py", "!../../../backend/app/main.py", "../../../backend/engine/*.py"],
  { query: "?raw", import: "default", eager: true }) as Record<string, string>;
const csv = import.meta.glob("../../../samples/beverages/*.csv", { query: "?raw", import: "default", eager: true }) as Record<string, string>;

interface Py { runPython(code: string): unknown; loadPackage(p: string[]): Promise<void>; FS: { mkdirTree(p: string): void; writeFile(p: string, d: string): void }; globals: { get(n: string): (op: string, a: string) => string } }

const post = (m: unknown) => (self as unknown as DedicatedWorkerGlobalScope).postMessage(m);

let call: ((op: string, a: string) => string) | null = null;
const ready = (async () => {
  post({ type: "progress", stage: "Downloading the Python runtime" });
  const mod = await import(/* @vite-ignore */ `${PYODIDE}pyodide.mjs`);
  const pyodide: Py = await mod.loadPyodide({ indexURL: PYODIDE });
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
})().catch((e: Error) => { post({ type: "failed", error: String(e?.message ?? e) }); throw e; });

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
