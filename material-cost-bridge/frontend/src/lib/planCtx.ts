import { createContext, useContext } from "react";
import type { Actor, CycleInfo, WorkspaceInfo } from "./plan";

export interface PlanCtx {
  actor: Actor;
  info: WorkspaceInfo | null;
  cycle: string;
  setCycle: (c: string) => void;
  rev: number;
  refresh: () => void;
  toast: (kind: "ok" | "error" | "info", text: string) => void;
  go: (tab: string) => void;
}
export const Ctx = createContext<PlanCtx | null>(null);
export function usePlan() {
  const c = useContext(Ctx);
  if (!c) throw new Error("usePlan outside provider");
  return c;
}
export function useCycle(): CycleInfo | undefined {
  const { info, cycle } = usePlan();
  return info?.cycles.find((c) => c.cycle === cycle);
}
