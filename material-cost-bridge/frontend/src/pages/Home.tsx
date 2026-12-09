import { ArrowRight, BarChart3, CircleCheck, CircleDashed, Database, PencilLine, TriangleAlert, type LucideIcon } from "lucide-react";
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { Answers } from "../components/Answers";
import { CyclePicker } from "../components/plan-ui";
import { Segmented, cx } from "../components/ui";
import { plan } from "../lib/data";
import { focusInput, type InputFocus } from "../lib/intent";
import { useCycle, usePlan } from "../lib/planCtx";
import { STEPS, type StepId } from "../lib/steps";
import { DRIVERS, METRIC_HELP, METRIC_LABEL } from "../lib/types";
import type { AggRow } from "../lib/agg";
import { source } from "../lib/data";
import { useCycleCompare } from "../lib/useCycleCompare";

const ICON: Record<StepId, LucideIcon> = { master: Database, input: PencilLine, reports: BarChart3 };

interface Todo { tone: "fix" | "look" | "next" | "done"; title: ReactNode; detail: ReactNode; cta: string; onClick?: () => void }

/** Landing page and the way around the app: the flow through the steps, what to do now, and the four answers for the forecast year. */
export default function HomePage() {
  const { rev, go, actor } = usePlan();
  const c = useCycle();
  const { data, error: metaError } = useCycleCompare(c?.cycle ?? "", rev);
  const [overrides, setOverrides] = useState<number | null>(null);
  // the lines Buyer input flags for this cycle (when its 5 Key data is loaded): the same counts the buyer sees there
  const [flags, setFlags] = useState<Record<string, { lines: number; spend_4q: number }> | null>(null);
  const [yearPick, setYearPick] = useState<string | null>(null);

  useEffect(() => {
    if (!c) return;
    plan.table("overrides", c.cycle).then((t) => setOverrides(t.total)).catch(() => setOverrides(null));
    setFlags(null);
    if (plan.kind !== "api") return;
    fetch("/api/cockpit").then((r) => (r.ok ? r.json() : null))
      .then((l: { cycles: { cycle: string }[] } | null) => (l?.cycles.some((x) => x.cycle === c.cycle)
        ? fetch(`/api/cockpit/${encodeURIComponent(c.cycle)}?limit=1${actor.buyer ? `&buyer=${encodeURIComponent(actor.buyer)}` : ""}`).then((r) => (r.ok ? r.json() : null)) : null))
      .then((v: { kpis: { name: string; lines: number; spend_4q: number }[] } | null) =>
        setFlags(v ? Object.fromEntries(v.kpis.map((k) => [k.name, k])) : null)).catch(() => setFlags(null));
  }, [c?.cycle, rev, actor.buyer]);  // eslint-disable-line react-hooks/exhaustive-deps

  const years = useMemo(() => (data ? [...new Set(data.meta.quarters.map((q) => q.split("-")[0]))].sort() : []), [data]);
  // default: the first year that is not fully actualised, i.e. what this cycle is forecasting
  const forecastYear = useMemo(() => {
    if (!data) return "";
    const act = new Set(data.meta.actualised[c?.cycle ?? ""] ?? []);
    return years.find((y) => data.meta.quarters.some((q) => q.startsWith(y) && !act.has(q))) ?? years.at(-1) ?? "";
  }, [data, years, c?.cycle]);
  const year = yearPick && years.includes(yearPick) ? yearPick : forecastYear;
  // the chosen year's totals per material, added up on the server
  const [lines, setLines] = useState<AggRow[] | null>(null);
  const [aggError, setAggError] = useState<string | null>(null);
  useEffect(() => {
    if (!data || !year || !c) return;
    let live = true;
    setLines(null); setAggError(null);
    source.agg({ mode: data.mode, current: c.cycle, base: data.base, quarters: data.meta.quarters.filter((q) => q.startsWith(year)), by: ["material"],
      ...(actor.buyer ? { filters: { buyer: [actor.buyer] } } : {}) })   // working as a buyer: their keys only
      .then((r) => live && setLines(r.rows)).catch((e: Error) => live && setAggError(e.message));
    return () => { live = false; };
  }, [data, year, c?.cycle, actor.buyer]);  // eslint-disable-line react-hooks/exhaustive-deps
  const error = metaError ?? aggError;
  if (!c) return null;

  const missingSets = c.readiness.filter((r) => r.rows === 0);
  const toInput = (f: InputFocus = {}) => { focusInput(f); go("input"); };
  const keys = (n: number) => `${n} line${n === 1 ? "" : "s"}`;
  const flag = (name: string) => flags?.[name]?.lines ?? 0;

  // the to-do list, most urgent first
  const todos: Todo[] = [];
  if (missingSets.length) todos.push({ tone: "fix", title: <>Load {missingSets.length} missing data set{missingSets.length === 1 ? "" : "s"}</>,
    detail: missingSets.map((r) => r.label).join(", "), cta: "Load data", onClick: () => go("master") });
  if (flag("Missing price")) todos.push({ tone: "fix", title: <>Add a price for {keys(flag("Missing price"))} with no forecast price</>,
    detail: "Their spend counts as zero until a buyer adds an override.", cta: "Fix in Buyer input", onClick: () => toInput({ exception: "missing" }) });
  if (flag("CoC exception")) todos.push({ tone: "fix", title: <>Review {keys(flag("CoC exception"))} whose price moved more than the limit against the previous cycle</>,
    detail: "Confirm the price or override it.", cta: "Fix in Buyer input", onClick: () => toInput({ exception: "coc" }) });
  if (flag("QoQ exception")) todos.push({ tone: "look", title: <>Look at {keys(flag("QoQ exception"))} whose price jumps from one quarter to the next</>,
    detail: "Worth a look before locking.", cta: "Show them", onClick: () => toInput({ exception: "qoq" }) });
  if (!todos.length) todos.push({ tone: "done", title: <>Nothing to fix in {c.cycle}</>, detail: "All data is in and no prices are flagged.", cta: "See the reports", onClick: () => go("reports") });

  const toFix = flag("Missing price") + flag("CoC exception");
  const status: Record<StepId, { tone: "done" | "todo" | "warn"; text: ReactNode }> = {
    master: missingSets.length ? { tone: "todo", text: <>{c.readiness.length - missingSets.length} of {c.readiness.length} data sets in</> }
      : { tone: "done", text: "All data in" },
    input: toFix ? { tone: "warn", text: <>{toFix} line{toFix === 1 ? "" : "s"} to fix</> }
      : { tone: flags ? "done" : "todo", text: overrides ? <>{overrides} override{overrides === 1 ? "" : "s"}, nothing to fix</> : flags ? "Nothing to fix" : "Load 5 Keys on the Data screen" },
    reports: { tone: data ? "done" : "todo", text: data ? "Up to date" : "…" },
  };

  return (
    <div className="space-y-6">
      {/* header */}
      <header className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <p className="text-[13px] font-medium text-muted">Material cost forecast</p>
          <h1 className="mt-0.5 text-[28px] font-semibold leading-tight tracking-[-0.02em]">{c.cycle} forecast{year && <span className="text-muted"> · {year}</span>}</h1>
          <p className="mt-1 text-[13.5px] text-ink-2">
            Compared with {data?.base ? <>the previous cycle, <b>{data.base}</b></> : "the previous quarter"}. Work left to right through the steps; click any item to go straight to it.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-3">
          {years.length > 1 && <Segmented size="sm" label="Year" value={year} onChange={setYearPick} options={years.map((y) => ({ value: y, label: y }))} />}
          <CyclePicker />
        </div>
      </header>

      {/* the flow: the way into every step */}
      <nav aria-label="Steps of the forecast cycle">
        <ol className="grid gap-3 md:grid-cols-[1fr_auto_1fr_auto_1fr] md:items-stretch">
          {STEPS.map((s, i) => {
            const I = ICON[s.id];
            const st = status[s.id];
            return (
              <li key={s.id} className="contents">
                <button onClick={() => go(s.id)}
                  className="card group flex flex-col gap-2 p-4 text-left transition-all duration-200 ease-out hover:-translate-y-1 hover:border-fav/40 hover:shadow-pop active:translate-y-0 active:scale-[0.99] focus-visible:-translate-y-1 focus-visible:shadow-pop motion-reduce:transform-none">
                  <span className="flex items-center gap-2.5">
                    <span className="grid size-8 shrink-0 place-items-center rounded-full bg-ink text-[13px] font-semibold text-surface transition-colors duration-200 group-hover:bg-fav">{s.n}</span>
                    <span className="min-w-0">
                      <span className="block text-[15px] font-semibold leading-tight">{s.title}</span>
                      <span className="block text-[12px] text-muted">{s.who}</span>
                    </span>
                    <I className="ml-auto size-4 text-muted transition-all duration-200 group-hover:scale-110 group-hover:text-fav" />
                  </span>
                  <span className="text-[13px] leading-snug text-ink-2">{s.what}</span>
                  <span className="mt-auto flex items-center justify-between gap-2 pt-1">
                    <span className={cx("flex items-center gap-1 text-[12.5px]", st.tone === "done" ? "text-fav-text" : st.tone === "warn" ? "text-warn-text" : "text-ink-2")}>
                      {st.tone === "done" ? <CircleCheck className="size-3.5" /> : st.tone === "warn" ? <TriangleAlert className="size-3.5" /> : <CircleDashed className="size-3.5" />}{st.text}
                    </span>
                    <span className="inline-flex items-center gap-1 text-[13px] font-medium group-hover:text-fav-text">Open <ArrowRight className="size-3.5 transition-transform duration-200 group-hover:translate-x-1" /></span>
                  </span>
                </button>
                {i < STEPS.length - 1 && <ArrowRight aria-hidden className="hidden size-5 self-center text-line-strong md:block" />}
              </li>
            );
          })}
        </ol>
      </nav>

      {error && <p className="card px-4 py-3 text-[13px] text-warn-text">{error}</p>}

      {/* the four answers */}
      {data && lines ? (
        <Answers lines={lines} baseName={`${data.base ?? "previous quarters"} · ${year}`} curName={`${c.cycle} · ${year}`}
          onMaterial={(m) => toInput({ q: m.split(" ")[0] })} onAllMaterials={() => toInput()} onDriver={() => go("reports")} attentionLabel="Open Buyer input" />
      ) : !error && <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-4">{Array.from({ length: 4 }, (_, i) => <div key={i} className="card skeleton h-[220px]" />)}</div>}


      {/* what to do now */}
      <section className="card p-5">
        <h2 className="text-[16px] font-semibold">What to do now</h2>
        <ol className="mt-3 divide-y divide-line">
          {!data && !error && <li className="skeleton h-14" />}
          {todos.map((t, i) => (
            <li key={i} className="flex flex-wrap items-center gap-x-4 gap-y-2 py-3">
              <span className={cx("grid size-7 shrink-0 place-items-center rounded-full",
                t.tone === "fix" ? "bg-warn-soft text-warn-text" : t.tone === "done" ? "bg-fav-soft text-fav-text" : t.tone === "next" ? "bg-ink text-surface" : "bg-surface-3 text-ink-2")}>
                {t.tone === "fix" ? <TriangleAlert className="size-3.5" /> : t.tone === "done" ? <CircleCheck className="size-3.5" /> : <span className="text-[12px] font-semibold">{i + 1}</span>}
              </span>
              <div className="min-w-0 flex-1">
                <div className="text-[14px] font-semibold">{t.title}</div>
                <div className="text-[12.5px] text-muted">{t.detail}</div>
              </div>
              {t.onClick && (
                <button onClick={t.onClick} className={cx("inline-flex items-center gap-1 rounded-lg px-3 py-1.5 text-[13px] font-medium",
                  t.tone === "fix" || t.tone === "next" ? "bg-ink text-surface hover:bg-ink/90" : "border border-line hover:border-ink/40")}>
                  {t.cta} <ArrowRight className="size-3.5" />
                </button>
              )}
            </li>
          ))}
        </ol>
      </section>

      {/* how to read the numbers */}
      <details className="card group p-5">
        <summary className="cursor-pointer text-[15px] font-semibold">How the change in cost is explained</summary>
        <p className="mt-2 text-[13px] text-muted">Every report splits the change between a base (the previous cycle, the same quarter last year, or the previous quarter) and the current forecast into these parts. They always add up exactly.</p>
        <dl className="mt-4 grid gap-x-6 gap-y-3 sm:grid-cols-2 xl:grid-cols-5">
          {[...DRIVERS, "unexplained" as const].map((d) => (
            <div key={d}>
              <dt className="text-[13.5px] font-semibold">{METRIC_LABEL[d]}</dt>
              <dd className="mt-0.5 text-[12.5px] leading-relaxed text-ink-2">{METRIC_HELP[d]}</dd>
            </div>
          ))}
        </dl>
      </details>
    </div>
  );
}
