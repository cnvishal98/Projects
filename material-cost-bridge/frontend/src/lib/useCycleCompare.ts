import { useEffect, useState } from "react";
import { source } from "./data";
import type { Meta, Mode } from "./types";

export interface CycleCompare { meta: Meta; mode: Mode; base: string | null }

/** How a cycle is compared on Home: against the cycle before it (cycle on cycle), or quarter on quarter for the first. */
export function useCycleCompare(cycle: string, rev: number): { data: CycleCompare | null; error: string | null } {
  const [data, setData] = useState<CycleCompare | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (!cycle) return;
    let live = true;
    setError(null);
    source.meta().then((meta) => {
      const i = meta.cycles.indexOf(cycle);
      if (i < 0) throw new Error(`${cycle} has not been calculated yet: some of its data is missing.`);
      const base = i > 0 ? meta.cycles[i - 1] : null;
      if (live) setData({ meta, mode: base ? "coc" : "qoq", base });
    }).catch((e: Error) => live && setError(e.message));
    return () => { live = false; };
  }, [cycle, rev]);
  return { data, error };
}
