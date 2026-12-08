import { useEffect, useState } from "react";
import { source } from "./data";
import type { Line, Meta, Mode } from "./types";

export interface CycleLines { meta: Meta; lines: Line[]; mode: Mode; base: string | null }

/** The cycle's forecast against the cycle before it (cycle on cycle), or quarter on quarter for the first cycle. */
export function useCycleLines(cycle: string, rev: number): { data: CycleLines | null; error: string | null } {
  const [data, setData] = useState<CycleLines | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (!cycle) return;
    let live = true;
    setError(null);
    source.meta().then(async (meta) => {
      const i = meta.cycles.indexOf(cycle);
      if (i < 0) throw new Error(`${cycle} has not been calculated yet: some of its data is missing.`);
      const base = i > 0 ? meta.cycles[i - 1] : null;
      const mode: Mode = base ? "coc" : "qoq";
      const lines = await source.lines(mode, cycle, base);
      if (live) setData({ meta, lines, mode, base });
    }).catch((e: Error) => live && setError(e.message));
    return () => { live = false; };
  }, [cycle, rev]);
  return { data: data, error };
}
