import { ArrowRight, BarChart3, CircleCheck, CircleDashed, Database, Lock, PencilLine, SearchCheck, TriangleAlert, type LucideIcon } from "lucide-react";
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { Answers } from "../components/Answers";
import { CycleActions } from "../components/CycleActions";
import { CyclePicker, StateChip } from "../components/plan-ui";
import { Segmented, cx } from "../components/ui";
import { plan } from "../lib/data";
import { findExceptions, summarise, type ExKind } from "../lib/exceptions";
import { eur } from "../lib/format";
import { focusReview } from "../lib/intent";
import { useCycle, usePlan } from "../lib/planCtx";
import { STEPS, type StepId } from "../lib/steps";
import { DRIVERS, METRIC_HELP, METRIC_LABEL } from "../lib/types";
import { useCycleLines } from "../lib/useCycleLines";

const ICON: Record<StepId, LucideIcon> = { master: Database, input: PencilLine, review: SearchCheck, reports: BarChart3, close: Lock };

interface Todo { tone: "fix" | "look" | "next" | "done"; title: ReactNode; detail: ReactNode; cta: string; onClick?: () => void }

/** Landing page: what to do now, the four answers for the forecast year, and where the cycle stands. One screen. */
export default function HomePage() {
  const { rev, go } = usePlan();
  const c = useCycle();
  const { data, error } = useCycleLines(c?.cycle ?? "", rev);
  const [overrides, setOverrides] = useState<number | null>(null);
  const [yearPick, setYearPick] = useState<string | null>(null);

  useEffect(() => {
    if (!c) return;
    plan.table("overrides", c.cycle).then((t) => setOverrides(t.total)).catch(() => setOverrides(null));
  }, [c?.cycle, rev]);  // eslint-disable-line react-hooks/exhaustive-deps

  const years = useMemo(() => (data ? [...new Set(data.lines.map((l) => l.quarter.split("-")[0]))].sort() : []), [data]);
  // default: the first year that is not fully actualised, i.e. what this cycle is forecasting
  const forecastYear = useMemo(() => {
    if (!data) return "";
    const act = new Set(data.meta.actualised[c?.cycle ?? ""] ?? []);
    return years.find((y) => data.lines.some((l) => l.quarter.startsWith(y) && !act.has(l.quarter))) ?? years.at(-1) ?? "";
  }, [data, years, c?.cycle]);
  const year = yearPick && years.includes(yearPick) ? yearPick : forecastYear;
  const lines = useMemo(() => (data ? data.lines.filter((l) => l.quarter.startsWith(year)) : []), [data, year]);
  // to-dos cover every quarter of the cycle, as the Check step does; the four answers cover the chosen year
  const ex = useMemo(() => summarise(findExceptions(data?.lines ?? [])), [data]);
  if (!c) return null;

  const missingSets = c.readiness.filter((r) => r.rows === 0);
  const toReview = (kind?: ExKind, material?: string) => { focusReview({ kind, material }); go("review"); };
  const keys = (n: number) => `${n} key${n === 1 ? "" : "s"}`;

  // the to-do list, most urgent first
  const todos: Todo[] = [];
  if (missingSets.length) todos.push({ tone: "fix", title: <>Load {missingSets.length} missing data set{missingSets.length === 1 ? "" : "s"}</>,
    detail: missingSets.map((r) => r.label).join(", "), cta: "Load data", onClick: () => go("master") });
  if (data) {
    if (ex.missing.count) todos.push({ tone: "fix", title: <>Add a price for {keys(ex.missing.keys)} with no forecast price</>,
      detail: <>They have forecast volume but no price, so their spend counts as zero. Add an override or a contract price.</>, cta: "Show them", onClick: () => toReview("missing") });
    if (ex.limits.count) todos.push({ tone: "fix", title: <>Correct {keys(ex.limits.keys)} left out by the price limits</>,
      detail: <>{ex.limits.count} key-quarters, all years: {eur(ex.limits.amount)} of forecast spend is not in the reports until the price is corrected or the limit changed.</>, cta: "Show them", onClick: () => toReview("limits") });
    if (ex.jump.count) todos.push({ tone: "look", title: <>Look at {keys(ex.jump.keys)} with a big price move</>,
      detail: <>Price moved more than 15% against {data.base ?? "the previous quarter"}; within the limits, but worth a look before locking.</>, cta: "Show them", onClick: () => toReview("jump") });
  }
  if (c.state === "open") todos.push({ tone: todos.some((t) => t.tone === "fix") ? "look" : "next", title: <>Lock {c.cycle} when the forecast is final</>,
    detail: "Locking stops loads and buyer input; it can be unlocked for a correction.", cta: "Lock & close", onClick: () => go("close") });
  if (c.state === "locked") todos.push({ tone: "next", title: <>Close {c.cycle} to freeze its numbers</>,
    detail: "Closed numbers become the base for the next cycle.", cta: "Lock & close", onClick: () => go("close") });
  if (c.state === "closed") todos.push({ tone: "done", title: <>{c.cycle} is closed</>, detail: "Its numbers are frozen. Nothing left to do in this cycle.", cta: "See the reports", onClick: () => go("reports") });

  const toFix = ex.limits.count + ex.missing.count;
  const status: Record<StepId, { tone: "done" | "todo" | "warn"; text: ReactNode }> = {
    master: missingSets.length ? { tone: "todo", text: <>{c.readiness.length - missingSets.length} of {c.readiness.length} data sets in</> }
      : { tone: "done", text: "All data in" },
    input: { tone: "todo", text: overrides === null ? "…" : overrides ? <>{overrides} override{overrides === 1 ? "" : "s"}</> : "No overrides yet" },
    review: !data ? { tone: "todo", text: error ? "Not calculated" : "…" } : toFix ? { tone: "warn", text: <>{toFix} to fix</> } : { tone: "done", text: "Nothing to fix" },
    reports: { tone: data ? "done" : "todo", text: data ? "Up to date" : "…" },
    close: { tone: c.state === "open" ? "todo" : "done", text: c.label },
  };

  return (
    <div className="space-y-6">
      {/* header */}
      <header className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <p className="text-[13px] font-medium text-muted">Material cost forecast</p>
          <h1 className="mt-0.5 text-[28px] font-semibold leading-tight tracking-[-0.02em]">{c.cycle} forecast{year && <span className="text-muted"> · {year}</span>}</h1>
          <p className="mt-1 text-[13.5px] text-ink-2">
            Compared with {data?.base ? <>the previous cycle, <b>{data.base}</b></> : "the previous quarter"}. Everything below is calculated by the app; click any item to go straight to it.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-3">
          {years.length > 1 && <Segmented size="sm" label="Year" value={year} onChange={setYearPick} options={years.map((y) => ({ value: y, label: y }))} />}
          <CyclePicker />
          <StateChip state={c.state} />
        </div>
      </header>

      {error && <p className="card px-4 py-3 text-[13px] text-warn-text">{error}</p>}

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

      {/* the four answers */}
      {data ? (
        <Answers lines={lines} baseName={`${data.base ?? "previous quarters"} · ${year}`} curName={`${c.cycle} · ${year}`}
          onMaterial={(m) => toReview(undefined, m)} onAllMaterials={() => toReview()} onDriver={() => go("reports")} attentionLabel="See them all" />
      ) : !error && <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-4">{Array.from({ length: 4 }, (_, i) => <div key={i} className="card skeleton h-[220px]" />)}</div>}

      {/* where the cycle stands */}
      <section className="card p-5">
        <div className="flex flex-wrap items-baseline justify-between gap-3">
          <h2 className="text-[16px] font-semibold">Where {c.cycle} stands</h2>
          <span className="text-[12.5px] text-muted">The cycle runs left to right; click a step to open it</span>
        </div>
        <ol className="mt-3 grid gap-2 sm:grid-cols-5">
          {STEPS.map((s) => {
            const I = ICON[s.id];
            const st = status[s.id];
            return (
              <li key={s.id}>
                <button onClick={() => go(s.id)} title={s.what}
                  className="flex h-full w-full flex-col rounded-xl border border-line px-3 py-2.5 text-left transition-colors hover:border-ink/40">
                  <span className="flex items-center gap-2 text-[13.5px] font-semibold">
                    <span className="grid size-5 shrink-0 place-items-center rounded-full bg-ink text-[11px] text-surface">{s.n}</span>
                    {s.title}<I className="ml-auto size-3.5 text-muted" />
                  </span>
                  <span className="mt-0.5 text-[11.5px] text-muted">{s.who}</span>
                  <span className={cx("mt-1.5 flex items-center gap-1 text-[12.5px]", st.tone === "done" ? "text-fav-text" : st.tone === "warn" ? "text-warn-text" : "text-ink-2")}>
                    {st.tone === "done" ? <CircleCheck className="size-3.5" /> : st.tone === "warn" ? <TriangleAlert className="size-3.5" /> : <CircleDashed className="size-3.5" />}{st.text}
                  </span>
                </button>
              </li>
            );
          })}
        </ol>
        <div className="mt-4 border-t border-line pt-4"><CycleActions c={c} compact /></div>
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
