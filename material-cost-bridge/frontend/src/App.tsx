import { ArrowRight, ChevronLeft, Cpu, Database, History, Loader2, LogOut, Monitor, Moon, Sun, UserRound } from "lucide-react";
import { lazy, Suspense, useCallback, useEffect, useMemo, useState } from "react";
import { Assistant } from "./components/Assistant";
import { Button, cx } from "./components/ui";
import { Toasts, type Toast } from "./components/plan-ui";
import { plan, source } from "./lib/data";
import { engineStatus, onEngine, startEngine, type EngineStatus } from "./lib/engine";
import { type Actor, type WorkspaceInfo } from "./lib/plan";
import { Ctx, type PlanCtx } from "./lib/planCtx";
import { nextStep, prevStep, stepOf, STEPS } from "./lib/steps";
import BridgePage from "./pages/Bridge";
import HomePage from "./pages/Home";
import SignIn from "./pages/SignIn";

const DataPage = lazy(() => import("./pages/Data"));
const InputPage = lazy(() => import("./pages/BuyerInput"));
const AuditPage = lazy(() => import("./pages/Audit"));
const MasterDataPage = lazy(() => import("./pages/MasterData"));

// home (with the flow through the steps), the steps of the cycle, and the audit log; "data" (the inputs the calculation still reads, demo data,
// until it reads the Data screen's tables) is reachable by link only
const PAGES = ["home", ...STEPS.map((s) => s.id), "audit", "data"] as const;
type Tab = (typeof PAGES)[number];
const ALIAS: Record<string, Tab> = { bridge: "reports", prices: "input", review: "input", cycles: "home", close: "home" };  // locking is hidden for now
const DEMO = source.kind === "demo";

const tabFromHash = (): Tab => {
  const h = location.hash.replace("#", "").split("-")[0];
  if (ALIAS[h]) return ALIAS[h];
  return ((PAGES as readonly string[]).includes(h) ? h : "home") as Tab;
};
// No roles for now (everyone may do everything); the name only labels changes in the audit log.
const loadActor = (): Actor => {
  let user = "Planner", buyer = "";
  try {
    const a = JSON.parse(localStorage.getItem("mcb-actor") ?? "");
    if (typeof a?.user === "string" && a.user.trim()) user = a.user;
    if (typeof a?.buyer === "string") buyer = a.buyer;
  } catch { /* none */ }
  return { user, role: "admin", buyer };
};

type Auth = { state: "checking" | "in" | "out"; email: string | null };

/** Sign-in gate (hosted app only, backend app/auth.py): asks /api/auth/me; 401 → the sign-in screen. Sign-in off (the
 *  local app, the demo) → straight in. A 401 from any later call (session expired) brings the sign-in screen back. */
export default function App() {
  const [auth, setAuth] = useState<Auth>({ state: DEMO ? "in" : "checking", email: null });
  useEffect(() => {
    if (DEMO) return;
    fetch("/api/auth/me")
      .then(async (r) => {
        if (r.status === 401) return setAuth({ state: "out", email: null });
        const j = r.ok ? await r.json().catch(() => ({})) : {};
        if (j.enabled && !j.email) return setAuth({ state: "out", email: null });
        setAuth({ state: "in", email: j.enabled ? j.email : null });
      })
      .catch(() => setAuth({ state: "in", email: null }));   // cannot tell: the screens' own calls will say
    const out = () => setAuth({ state: "out", email: null });
    addEventListener("mcb-signed-out", out);
    return () => removeEventListener("mcb-signed-out", out);
  }, []);
  if (auth.state === "checking") return <PageSkeleton text="Starting the app… (after a quiet spell this can take a minute)" />;
  if (auth.state === "out") return <SignIn logo={<Logo />} onSignedIn={(email) => setAuth({ state: "in", email })} />;
  const signOut = () => { fetch("/api/auth/logout", { method: "POST" }).finally(() => setAuth({ state: "out", email: null })); };
  return <PlanApp email={auth.email} onSignOut={signOut} />;
}

function PlanApp({ email, onSignOut }: { email: string | null; onSignOut: () => void }) {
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

  // Hosted app with nothing loaded yet: ask again when a step is opened and every 10 s, so the screens appear as soon
  // as a load on the Data screen makes a cycle calculable (without a page reload).
  const noData = !!info?.no_data;
  useEffect(() => {
    if (!noData) return;
    const check = () => plan.workspace().then((w) => { if (!w.no_data) setRev((r) => r + 1); }).catch(() => { /* next time */ });
    check();                                   // on opening a step
    const id = setInterval(check, 10000);
    return () => clearInterval(id);
  }, [noData, tab]);

  const toast = useCallback((kind: Toast["kind"], text: string) => {
    const id = Date.now() + Math.random();
    setToasts((t) => [...t, { id, kind, text }]);
    setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), kind === "error" ? 9000 : 4500);
  }, []);
  const setActor = (a: Actor) => { if ((a.buyer ?? "") !== (actor.buyer ?? "")) setRev((r) => r + 1); setActorState(a); try { localStorage.setItem("mcb-actor", JSON.stringify(a)); } catch { /* ignore */ } };
  const go = (t: Tab) => { location.hash = t; setTab(t); scrollTo({ top: 0 }); };

  const ctx: PlanCtx = useMemo(() => ({
    actor, info, cycle, setCycle, rev, refresh: () => setRev((r) => r + 1), toast, go: (t: string) => go(t as Tab),
  }), [actor, info, cycle, rev, toast]);

  return (
    <Ctx.Provider value={ctx}>
      <div className="min-h-full">
        <header className="border-b border-line-strong bg-surface-3">
          <div className="mx-auto flex max-w-[1440px] flex-wrap items-center justify-between gap-x-4 gap-y-2 px-4 py-2.5 sm:px-6">
            <div className="flex min-w-0 items-center gap-3">
              <button onClick={() => go("home")} className="flex min-w-0 items-center gap-3" title="Home">
                <Logo />
                <span className="truncate text-[14.5px] font-semibold tracking-[-0.01em]">Material Cost Planning</span>
              </button>
              {DEMO && (
                <span className="hidden items-center gap-1.5 rounded-full bg-warn-soft px-2.5 py-1 text-[12px] font-medium text-warn-text ring-1 ring-inset ring-warn-text/20 md:inline-flex">
                  <Database className="size-3.5" />Demo · made-up data
                </span>
              )}
            </div>
            <div className="flex items-center gap-2">
              <button onClick={() => go("audit")} aria-current={tab === "audit" ? "page" : undefined}
                className={cx("inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-[13px] font-medium", tab === "audit" ? "text-ink" : "text-muted hover:text-ink")}>
                <History className="size-4" /><span className="hidden sm:inline">Audit log</span>
              </button>
              <ActorPicker actor={actor} onChange={setActor} email={email} onSignOut={onSignOut} />
              <ThemeToggle />
            </div>
          </div>
          {tab !== "home" && <Crumbs tab={tab} onGo={(t) => go(t as Tab)} />}
        </header>

        {DEMO && eng.state !== "ready" && <EngineBanner s={eng} />}
        {!DEMO && <UpdateBanner />}
        {!DEMO && <RecalcBanner onDone={() => setRev((r) => r + 1)} />}

        {info?.no_data && (tab === "home" || tab === "reports" || tab === "input") ? (
          <main className="mx-auto max-w-[1440px] px-4 py-6 sm:px-6"><NoData onLoad={() => go("master")} /></main>
        ) : tab === "reports" ? <BridgePage rev={rev} buyer={actor.buyer ?? ""} /> : (
          <main className={cx("mx-auto px-4 sm:px-6", tab === "input" ? "max-w-[1920px] py-3" : "max-w-[1440px] py-6")}>
            {!planReady || !info ? <PageSkeleton text="Loading the workspace…" /> : (
              <Suspense fallback={<PageSkeleton text="Loading…" />}>
                {tab === "home" && <HomePage />}
                {tab === "master" && <MasterDataPage />}
                {tab === "data" && <DataPage />}
                {tab === "input" && <InputPage />}
                {tab === "audit" && <AuditPage />}
              </Suspense>
            )}
          </main>
        )}
        <Toasts items={toasts} onClose={(id) => setToasts((t) => t.filter((x) => x.id !== id))} />
        {!DEMO && !info?.no_data && <Assistant tab={tab} buyer={actor.buyer ?? ""} cycle={cycle} />}
      </div>
    </Ctx.Provider>
  );
}

/** On a step: back to Home (where the flow is), which step this is, and the steps either side. */
function Crumbs({ tab, onGo }: { tab: string; onGo: (t: string) => void }) {
  const s = stepOf(tab);
  const p = prevStep(tab), n = nextStep(tab);
  return (
    <div className="mx-auto flex max-w-[1440px] flex-wrap items-center gap-x-3 gap-y-1 px-4 pb-2 sm:px-6">
      <button onClick={() => onGo("home")} className="inline-flex items-center gap-1 text-[13px] font-medium text-muted hover:text-ink">
        <ChevronLeft className="size-4" />Home
      </button>
      <span aria-hidden className="text-line-strong">/</span>
      <span className="text-[13.5px] font-semibold">{s ? <>Step {s.n} of {STEPS.length} · {s.title}</> : tab === "audit" ? "Audit log" : "Calculation inputs"}</span>
      <span className="flex-1" />
      {p && <button onClick={() => onGo(p.id)} className="inline-flex items-center gap-1 text-[12.5px] text-muted hover:text-ink"><ChevronLeft className="size-3.5" />{p.n}. {p.short}</button>}
      {n && <button onClick={() => onGo(n.id)} className="inline-flex items-center gap-1 rounded-lg border border-line px-2.5 py-1 text-[12.5px] font-medium hover:border-ink/40">Next: {n.n}. {n.short}<ArrowRight className="size-3.5" /></button>}
    </div>
  );
}

/** Your name (labels your changes in the audit log) and who you work as: one buyer (Buyer input, Home and Reports
 *  show only that buyer's keys) or super user (FP&A, data loading, other teams: everything, with a buyer filter).
 *  Signed in (hosted app): the email replaces the name box. "Working as" is a convenience, not a security setting (roles are not enforced). */
function ActorPicker({ actor, onChange, email, onSignOut }: { actor: Actor; onChange: (a: Actor) => void; email: string | null; onSignOut: () => void }) {
  const [name, setName] = useState(actor.user);
  const [buyers, setBuyers] = useState<string[]>([]);
  useEffect(() => {
    if (DEMO) return;
    fetch("/api/buyers").then((r) => r.ok ? r.json() : null).then((v) => v && setBuyers(v.buyers)).catch(() => { /* none */ });
  }, []);
  const save = () => { const n = name.trim() || "Planner"; setName(n); if (n !== actor.user) onChange({ ...actor, user: n, role: "admin" }); };
  const list = actor.buyer && !buyers.includes(actor.buyer) ? [actor.buyer, ...buyers] : buyers;
  return (
    <div className="flex items-center gap-2">
      {!DEMO && (
        <label className="flex items-center gap-2 rounded-[10px] border border-line-strong bg-surface py-1 pl-2.5 pr-1 shadow-card"
          title="Working as one buyer: Buyer input, Home and Reports show only that buyer's keys, and only those can change. Super user (FP&A, data loading, other teams): everything, with a buyer filter.">
          <span className="hidden text-[12px] text-muted sm:inline">Working as</span>
          <select aria-label="Working as" value={actor.buyer ?? ""} onChange={(e) => onChange({ ...actor, buyer: e.target.value })}
            className={cx("h-7 cursor-pointer rounded-md bg-transparent pr-1 text-[13px] font-medium text-ink outline-none", actor.buyer && "text-fav-text")}>
            <option value="">Super user (all buyers)</option>
            {list.map((b) => <option key={b} value={b}>{b}</option>)}
          </select>
        </label>
      )}
      {email ? (
        <span className="flex items-center gap-2 rounded-[10px] border border-line-strong bg-surface py-1 pl-2.5 pr-1 shadow-card" title="Signed in. Your email is saved with each change in the audit log.">
          <UserRound className="size-4 text-muted" />
          <span className="max-w-[180px] truncate text-[13px] font-medium text-ink">{email}</span>
          <button onClick={onSignOut} className="inline-flex h-7 items-center gap-1 rounded-md px-2 text-[12.5px] font-medium text-muted hover:bg-surface-2 hover:text-ink" title="Sign out">
            <LogOut className="size-3.5" /><span className="hidden sm:inline">Sign out</span>
          </button>
        </span>
      ) : (
      <label className="flex items-center gap-2 rounded-[10px] border border-line-strong bg-surface py-1 pl-2.5 pr-2 shadow-card"
        title="There is no sign-in here. Your name is saved with each change in the audit log.">
        <UserRound className="size-4 text-muted" />
        <span className="hidden text-[12px] text-muted sm:inline">Your name</span>
        <input aria-label="Your name" value={name} onChange={(e) => setName(e.target.value)} onBlur={save}
          onKeyDown={(e) => { if (e.key === "Enter") (e.target as HTMLInputElement).blur(); }}
          className="h-7 w-28 rounded-md bg-transparent text-[13px] font-medium text-ink outline-none" />
      </label>
      )}
    </div>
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

/** After a data load or a saved change the figures are recalculated in the background (minutes on a large data set);
 *  the screens keep showing the previous figures meanwhile and reload by themselves when the new ones are ready. */
function RecalcBanner({ onDone }: { onDone: () => void }) {
  const [updating, setUpdating] = useState(false);
  useEffect(() => {
    let was = false;
    const check = () => fetch("/api/status").then((r) => r.ok ? r.json() : null).then((v) => {
      if (!v) return;
      const now = !!v.updating;
      if (was && !now) onDone();
      was = now;
      setUpdating(now);
    }).catch(() => { /* the app is restarting */ });
    check();
    const id = setInterval(check, 5000);
    return () => clearInterval(id);
  }, []);  // eslint-disable-line react-hooks/exhaustive-deps
  if (!updating) return null;
  return (
    <div className="border-b border-line bg-surface-2 text-ink-2">
      <div className="mx-auto flex max-w-[1440px] items-center gap-2.5 px-4 py-2 text-[13px] sm:px-6">
        <Loader2 className="size-4 shrink-0 animate-spin" />
        <span><b className="font-semibold">Updating the figures with the latest data.</b> Until then, Home and Reports show the figures from before the last change; they refresh by themselves.</span>
      </div>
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

/** The hosted app before anything is loaded: no made-up figures, just the way to step 1. */
function NoData({ onLoad }: { onLoad: () => void }) {
  return (
    <div className="mx-auto max-w-xl rounded-2xl border border-line bg-surface p-8 text-center">
      <Database className="mx-auto size-8 text-muted" />
      <h1 className="mt-3 text-[20px] font-semibold tracking-[-0.01em]">No data loaded yet</h1>
      <p className="mt-2 text-[14px] text-muted">
        Load the master data and this cycle's transaction data (at least forecast volume and exchange rates) on the Data
        screen. Home, Buyer input and Reports fill in as soon as a cycle can be calculated.
      </p>
      <div className="mt-5 flex justify-center">
        <Button variant="primary" onClick={onLoad}>Go to step 1: Load the data <ArrowRight className="size-4" /></Button>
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
