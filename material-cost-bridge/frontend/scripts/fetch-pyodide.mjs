// Optional, for self-hosting: puts the core of the Python runtime into public-demo/pyodide (git-ignored); then build with
// VITE_PYODIDE_URL=./pyodide/ (the demo loads it from the CDN by default). The archives
// (standard library, wheels) load from the CDN at run time, because page files cannot be archives.
// Tries the jsDelivr CDN, then falls back to the GitHub release bundle.
//   node scripts/fetch-pyodide.mjs
import { execSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const V = "314.0.8";
const OUT = path.resolve(import.meta.dirname, "../public-demo/pyodide");
const CORE = ["pyodide.mjs", "pyodide.asm.mjs", "pyodide.asm.wasm", "pyodide-lock.json"];

fs.mkdirSync(OUT, { recursive: true });
const get = async (url) => { const r = await fetch(url); if (!r.ok) throw new Error(`${r.status} ${url}`); return Buffer.from(await r.arrayBuffer()); };
try {
  const cdn = `https://cdn.jsdelivr.net/pyodide/v${V}/full/`;
  for (const f of CORE) fs.writeFileSync(path.join(OUT, f), await get(cdn + f));
} catch (e) {
  console.log(`CDN not reachable (${e.message}); using the GitHub release bundles`);
  const gh = `https://github.com/pyodide/pyodide/releases/download/${V}`;
  const tmp = fs.mkdtempSync(path.join(OUT, "..", ".pyo-"));
  execSync(`curl -sL ${gh}/pyodide-core-${V}.tar.bz2 | tar -xjf - -C "${tmp}"`, { stdio: "inherit" });
  const dir = path.join(tmp, "pyodide");
  for (const f of fs.readdirSync(dir)) if (CORE.includes(f)) fs.copyFileSync(path.join(dir, f), path.join(OUT, f));
  fs.rmSync(tmp, { recursive: true, force: true });
}
console.log(`Pyodide ${V} -> ${OUT}:`, fs.readdirSync(OUT).join(", "));
