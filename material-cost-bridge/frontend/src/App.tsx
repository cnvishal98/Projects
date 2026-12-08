import { Cpu, Database, Loader2, Monitor, Moon, Sun, UserRound } from "lucide-react";
import { lazy, Suspense, useCallback, useEffect, useMemo, useState } from "react";
import { Button, cx } from "./components/ui";
import { Toasts, type Toast } from "./components/plan-ui";
import { plan, source } from "./lib/data";
import { engineStatus, onEngine, startEngine, type EngineStatus } from "./lib/engine";
import { type Actor, type WorkspaceInfo } from "./lib/plan";
import { Ctx, type PlanCtx } from "./lib/planCtx";
import BridgePage from "./pages/Bridge";

const CyclesPage = lazy(() => import("./pages/Cycles"));
const DataPage = lazy(() => import("./pages/Data"));
const InputPage = lazy(() => import("./pages/BuyerInput"));
const PriceChecksPage = lazy(() => import("./pages/PriceChecks"));
const AuditPage = lazy(() => import("./pages/Audit"));
const MasterDataPage = lazy(() => import("./pages/MasterData"));

const TABS = [
  { id: "master", label: "Data" },
  { id: "cycles", label: "Cycles" },
  { id: "input", label: "Buyer input" },
  { id: "prices", label: "Price validation" },
  { id: "bridge", label: "Bridge" },
  { id: "audit", label: "Audit log" },
] as const;
// reachable by link only: the inputs the calculation still uses (demo data) until it reads the Data screen's tables
const HIDDEN = [{ id: "data", label: "Calculation inputs" }] as const;
type Tab = (typeof TABS)[number]["id"] | (typeof HIDDEN)[number]["id"];
const DEMO = source.kind === "demo";

const tabFromHash = (): Tab => {
  const h = location.hash.replace("#", "").split("-")[0];
  return ([...TABS, ...HIDDEN].find((t) => t.id === h)?.id ?? (DEMO ? "cycles" : "master")) as Tab;
};
// No roles for now (everyone may do everything); the name only labels changes in the audit log.
const loadActor = (): Actor => {
  let user = "Planner";
  try { const a = JSON.parse(localStorage.getItem("mcb-actor") ?? ""); if (typeof a?.user === "string" && a.user.trim()) user = a.user; } catch { /* none */ }
  return { user, role: "admin" };
};

export default function App() {
  const [tab, setTab] = useState<Tab>(tabFromHash);
  const [actor, setActorState] = useState<Actor>(loadActor);
  const [info, setInfo] = useState<WorkspaceInfo | null>(null);
  const [cycle, setCycle] = useState<string>("");
  const [rev, setRev] = useState(0);
  const [toasts, setToasts] = useState<Toast[]>([]);
  const [eng, setEng] = useState<EngineStatus>(engineStatus());

  useEffect(() => {
    const f = () => setTab(tabFromHash());
    addEventListener("hashchange", f);
    return () => removeEventListener("hashchange", f);
  }, []);
  useEffect(() => {
    if (!DEMO) return;
    startEngine();
    return onEngine((s) => { setEng(s); if (s.state === "ready") setRev((r) => r + 1); });   // reload screens from the live engine
  }, []);
  const planReady = true;   // the demo's screens open from a saved snapshot while the engine starts

  useEffect(() => {
    if (!planReady) return;
    plan.workspace().then((w) => {
      setInfo(w);
      setCycle((c) => (w.cycles.some((x) => x.cycle === c) ? c : (w.cycles.filter((x) => x.state !== "closed").at(-1) ?? w.cycles.at(-1))?.cycle ?? ""));
    }).catch((e: Error) => toast("error", e.message));
  }, [rev, planReady]);  // eslint-disable-line react-hooks/exhaustive-deps

  const toast = useCallback((kind: Toast["kind"], text: string) => {
    const id = Date.now() + Math.random();
    setToasts((t) => [...t, { id, kind, text }]);
    setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), kind === "error" ? 9000 : 4500);
  }, []);
  const setActor = (a: Actor) => { setActorState(a); try { localStorage.setItem("mcb-actor", JSON.stringify(a)); } catch { /* ignore */ } };
  const go = (t: Tab) => { location.hash = t; setTab(t); };

  const ctx: PlanCtx = useMemo(() => ({
    actor, info, cycle, setCycle, rev, refresh: () => setRev((r) => r + 1), toast, go: (t: string) => go(t as Tab),
  }), [actor, info, cycle, rev, toast]);

  return (
    <Ctx.Provider value={ctx}>
      <div className="min-h-full">
        <header className="border-b border-line bg-surface">
          <div className="mx-auto flex max-w-[1440px] flex-wrap items-center justify-between gap-x-4 gap-y-2 px-4 py-2.5 sm:px-6">
            <div className="flex min-w-0 items-center gap-3">
              <Logo />
              <div className="truncate text-[14.5px] font-semibold tracking-[-0.01em]">Material Cost Planning</div>
              {DEMO && (
                <span className="hidden items-center gap-1.5 rounded-full bg-warn-soft px-2.5 py-1 text-[12px] font-medium text-warn-text ring-1 ring-inset ring-warn-text/20 md:inline-flex">
                  <Database className="size-3.5" />Demo · made-up data
                </span>
              )}
            </div>
            <div className="flex items-center gap-2">
              <ActorPicker actor={actor} onChange={setActor} />
              <ThemeToggle />
            </div>
          </div>
          <nav aria-label="Sections" className="mx-auto flex max-w-[1440px] gap-1 overflow-x-auto px-3 sm:px-5">
            {TABS.map((t) => (
              <a key={t.id} href={`#${t.id}`} onClick={(e) => { e.preventDefault(); go(t.id); }} aria-current={tab === t.id ? "page" : undefined}
                className={cx("relative shrink-0 whitespace-nowrap px-3 py-2.5 text-[13.5px] font-medium transition-colors",
                  tab === t.id ? "text-ink after:absolute after:inset-x-2 after:bottom-0 after:h-[2px] after:rounded-full after:bg-ink" : "text-muted hover:text-ink")}>
                {t.label}
              </a>
            ))}
          </nav>
        </header>

        {DEMO && eng.state !== "ready" && <EngineBanner s={eng} />}
        {!DEMO && <UpdateBanner />}

        {tab === "bridge" ? <BridgePage rev={rev} /> : (
          <main className="mx-auto max-w-[1440px] px-4 py-6 sm:px-6">
            {!planReady || !info ? <PageSkeleton text="Loading the workspace…" /> : (
              <Suspense fallback={<PageSkeleton text="Loading…" />}>
                {tab === "master" && <MasterDataPage />}
                {tab === "cycles" && <CyclesPage />}
                {tab === "data" && <DataPage />}
                {tab === "input" && <InputPage />}
                {tab === "prices" && <PriceChecksPage />}
                {tab === "audit" && <AuditPage />}
              </Suspense>
            )}
          </main>
        )}
        <Toasts items={toasts} onClose={(id) => setToasts((t) => t.filter((x) => x.id !== id))} />
      </div>
    </Ctx.Provider>
  );
}

function ActorPicker({ actor, onChange }: { actor: Actor; onChange: (a: Actor) => void }) {
  const [name, setName] = useState(actor.user);
  const save = () => { const n = name.trim() || "Planner"; setName(n); if (n !== actor.user) onChange({ user: n, role: "admin" }); };
  return (
    <label className="flex items-center gap-2 rounded-[10px] border border-line-strong bg-surface py-1 pl-2.5 pr-2 shadow-card"
      title="There is no sign-in yet. Your name is saved with each change in the audit log.">
      <UserRound className="size-4 text-muted" />
      <span className="hidden text-[12px] text-muted sm:inline">Your name</span>
      <input aria-label="Your name" value={name} onChange={(e) => setName(e.target.value)} onBlur={save}
        onKeyDown={(e) => { if (e.key === "Enter") (e.target as HTMLInputElement).blur(); }}
        className="h-7 w-28 rounded-md bg-transparent text-[13px] font-medium text-ink outline-none" />
    </label>
  );
}

/** The local app updates itself from GitHub (backend/run_local.py); this offers a refresh once the code changed. */
function UpdateBanner() {
  const [changed, setChanged] = useState(false);
  useEffect(() => {
    let first: string | null = null;
    const check = () => fetch("/api/version").then((r) => r.ok ? r.json() : null).then((v) => {
      if (!v?.version) return;
      if (first === null) first = v.version; else if (v.version !== first) setChanged(true);
    }).catch(() => { /* the app is restarting */ });
    check();
    const id = setInterval(check, 20000);
    return () => clearInterval(id);
  }, []);
  if (!changed) return null;
  return (
    <div className="flex flex-wrap items-center gap-3 border-b border-line bg-fav-soft px-6 py-2.5 text-[13px] text-fav-text">
      <span>A new version of the app is ready.</span>
      <button className="rounded-md bg-ink px-3 py-1 text-[12.5px] font-medium text-surface" onClick={() => location.reload()}>Refresh</button>
    </div>
  );
}

function EngineBanner({ s }: { s: EngineStatus }) {
  return (
    <div className={cx("border-b border-line", s.state === "failed" ? "bg-adv-soft text-adv-text" : "bg-surface-2 text-ink-2")}>
      <div className="mx-auto flex max-w-[1440px] items-center gap-2.5 px-4 py-2 text-[13px] sm:px-6">
        {s.state === "failed" ? <Cpu className="size-4 shrink-0" /> : <Loader2 className="size-4 shrink-0 animate-spin" />}
        {s.state === "failed"
          ? <span>This preview can show every screen but can't save changes: the page it runs in blocks the calculation engine. To save and recalculate, run the app on your computer: double-click <b>start.bat</b> (Windows) or <b>start.command</b> (Mac) in the project folder.</span>
          : <span><b className="font-semibold">All screens are open.</b> The calculation engine is starting in your browser ({(s.stage ?? "starting").toLowerCase()}…); a change you save waits until it is ready, usually under a minute the first time.</span>}
      </div>
    </div>
  );
}

function PageSkeleton({ text }: { text: string }) {
  return (
    <div className="space-y-4">
      <div className="skeleton h-8 w-72" />
      <div className="skeleton h-40 w-full" />
      <p className="text-[13px] text-muted">{text}</p>
    </div>
  );
}

function ThemeToggle() {
  const [t, setT] = useState<string>(() => document.documentElement.dataset.theme ?? "system");
  const next = { system: "light", light: "dark", dark: "system" } as Record<string, string>;
  const apply = () => {
    const n = next[t];
    setT(n);
    if (n === "system") delete document.documentElement.dataset.theme; else document.documentElement.dataset.theme = n;
    try { localStorage.setItem("mcb-theme", n); } catch { /* ignore */ }
  };
  const Icon = t === "light" ? Sun : t === "dark" ? Moon : Monitor;
  return <Button variant="ghost" title={`Theme: ${t} (click to change)`} icon={<Icon className="size-4" />} onClick={apply} />;
}

function Logo() {
  return (
    <svg width="28" height="28" viewBox="0 0 32 32" aria-hidden className="shrink-0">
      <rect width="32" height="32" rx="8" fill="var(--ink)" />
      <rect x="6" y="9" width="4" height="16" rx="1" fill="var(--surface)" />
      <rect x="12" y="9" width="4" height="6" rx="1" fill="var(--adv)" />
      <rect x="18" y="15" width="4" height="4" rx="1" fill="var(--fav)" />
      <rect x="24" y="11" width="4" height="14" rx="1" fill="var(--surface)" />
    </svg>
  );
}
