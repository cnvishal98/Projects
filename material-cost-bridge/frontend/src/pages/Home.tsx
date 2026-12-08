import { ArrowRight, BarChart3, CircleCheck, CircleDashed, Database, Lock, PencilLine, SearchCheck, TriangleAlert } from "lucide-react";
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { CycleActions } from "../components/CycleActions";
import { CyclePicker, StateChip } from "../components/plan-ui";
import { cx } from "../components/ui";
import { spendEffect, sum } from "../lib/aggregate";
import { plan } from "../lib/data";
import { EX_LABEL, findExceptions, summarise } from "../lib/exceptions";
import { eur, pct } from "../lib/format";
import { useCycle, usePlan } from "../lib/planCtx";
import { STEPS, type StepId } from "../lib/steps";
import { DRIVERS, METRIC_HELP, METRIC_LABEL } from "../lib/types";
import { useCycleLines } from "../lib/useCycleLines";

const ICON: Record<StepId, typeof Database> = { master: Database, input: PencilLine, review: SearchCheck, reports: BarChart3, close: Lock };

/** Landing page: what the app does, the cycle as five steps with where each one stands, and the way in. */
export default function HomePage() {
  const { rev, go } = usePlan();
  const c = useCycle();
  const { data, error } = useCycleLines(c?.cycle ?? "", rev);
  const [overrides, setOverrides] = useState<number | null>(null);

  useEffect(() => {
    if (!c) return;
    plan.table("overrides", c.cycle).then((t) => setOverrides(t.total)).catch(() => setOverrides(null));
  }, [c?.cycle, rev]);  // eslint-disable-line react-hooks/exhaustive-deps

  const fy = useMemo(() => {
    if (!data) return null;
    const act = new Set(data.meta.actualised[c?.cycle ?? ""] ?? []);
    const years = [...new Set(data.lines.map((l) => l.quarter.split("-")[0]))].sort();
    // the first year that is not fully actualised: what this cycle is forecasting
    const year = years.find((y) => data.lines.some((l) => l.quarter.startsWith(y) && !act.has(l.quarter))) ?? years.at(-1)!;
    const s = sum(data.lines.filter((l) => l.quarter.startsWith(year)));
    return { year, s };
  }, [data, c?.cycle]);
  const ex = useMemo(() => (data ? summarise(findExceptions(data.lines)) : null), [data]);
  if (!c) return null;

  const loaded = c.readiness.filter((r) => r.rows > 0).length;
  const toFix = ex ? ex.limits.count + ex.missing.count : 0;
  const status: Record<StepId, { tone: "done" | "todo" | "warn" | "info"; text: ReactNode }> = {
    master: loaded === c.readiness.length
      ? { tone: "done", text: <>All {c.readiness.length} cycle data sets are in</> }
      : { tone: "todo", text: <>{loaded} of {c.readiness.length} cycle data sets loaded</> },
    input: { tone: "info", text: overrides === null ? "…" : overrides ? <>{overrides} override price{overrides === 1 ? "" : "s"} in this cycle</> : "No overrides yet" },
    review: !ex ? { tone: "info", text: error ? "Not calculated yet" : "…" }
      : toFix ? { tone: "warn", text: <>{toFix} key-quarter{toFix === 1 ? "" : "s"} need attention</> }
        : { tone: "done", text: "Nothing left out, no missing prices" },
    reports: !fy || !data ? { tone: "info", text: error ? "Not calculated yet" : "…" }
      : { tone: "info", text: <>{fy.year}: {eur(fy.s.cur_spend)} · {pct(fy.s.base_spend ? (fy.s.cur_spend - fy.s.base_spend) / fy.s.base_spend : 0)} vs {data.base ?? "previous quarters"}</> },
    close: { tone: c.state === "open" ? "info" : "done", text: <>{c.cycle} is {c.label.toLowerCase()}</> },
  };

  return (
    <div className="space-y-8">
      {/* hero */}
      <section className="grid gap-6 lg:grid-cols-[minmax(0,1.5fr)_minmax(320px,1fr)] lg:items-end">
        <div>
          <p className="text-[13px] font-medium text-muted">Material cost planning</p>
          <h1 className="mt-1 text-[30px] font-semibold leading-[1.15] tracking-[-0.02em] text-balance sm:text-[36px]">
            Forecast material cost each cycle, and explain every euro of change.
          </h1>
          <p className="mt-3 max-w-2xl text-[15px] leading-relaxed text-ink-2">
            Each forecast cycle runs through five steps, left to right. The app calculates the forecast price of every 5 Key
            and quarter, tests it against the limits, and splits the change in spend into volume, NMCI and currency.
            Start where your part of the cycle is.
          </p>
        </div>
        <div className="card p-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <CyclePicker />
            <StateChip state={c.state} />
          </div>
          {fy && data ? (
            <div className="mt-4 grid grid-cols-2 gap-3">
              <Fig label={`${fy.year} spend, ${c.cycle}`} value={eur(fy.s.cur_spend)} />
              <Fig label={`Change vs ${data.base ?? "previous quarters"}`} value={eur(fy.s.cur_spend - fy.s.base_spend, true)}
                sub={pct(fy.s.base_spend ? (fy.s.cur_spend - fy.s.base_spend) / fy.s.base_spend : 0)}
                tone={fy.s.cur_spend > fy.s.base_spend ? "adv" : "fav"} />
            </div>
          ) : <div className="skeleton mt-4 h-16" />}
          {error && <p className="mt-3 text-[12.5px] text-warn-text">{error}</p>}
        </div>
      </section>

      {/* the flow */}
      <section aria-label="The forecast cycle">
        <ol className="grid gap-3 md:grid-cols-5">
          {STEPS.map((s, i) => {
            const I = ICON[s.id];
            const st = status[s.id];
            return (
              <li key={s.id} className="relative">
                {i < STEPS.length - 1 && <span aria-hidden className="absolute -right-3 top-9 z-10 hidden text-muted md:block"><ArrowRight className="size-4" /></span>}
                <button onClick={() => go(s.id)}
                  className="card group flex h-full w-full flex-col p-4 text-left transition-colors hover:border-ink/40">
                  <div className="flex items-center gap-2.5">
                    <span className="grid size-8 shrink-0 place-items-center rounded-full bg-ink text-[13px] font-semibold text-surface">{s.n}</span>
                    <I className="size-4 text-muted" />
                  </div>
                  <h2 className="mt-3 text-[15.5px] font-semibold leading-snug">{s.title}</h2>
                  <p className="text-[12px] text-muted">{s.who}</p>
                  <p className="mt-2 flex-1 text-[13px] leading-relaxed text-ink-2">{s.what}</p>
                  <div className={cx("mt-3 flex items-start gap-1.5 rounded-lg px-2.5 py-2 text-[12.5px]",
                    st.tone === "done" ? "bg-fav-soft text-fav-text" : st.tone === "warn" ? "bg-warn-soft text-warn-text" : st.tone === "todo" ? "bg-surface-2 text-ink-2" : "bg-surface-2 text-ink-2")}>
                    {st.tone === "done" ? <CircleCheck className="mt-px size-3.5 shrink-0" /> : st.tone === "warn" ? <TriangleAlert className="mt-px size-3.5 shrink-0" /> : <CircleDashed className="mt-px size-3.5 shrink-0" />}
                    <span>{st.text}</span>
                  </div>
                  <span className="mt-3 inline-flex items-center gap-1 text-[12.5px] font-medium text-ink-2 group-hover:text-ink">Open <ArrowRight className="size-3.5" /></span>
                </button>
              </li>
            );
          })}
        </ol>
      </section>

      {/* attention + cycle */}
      <section className="grid gap-5 lg:grid-cols-[minmax(0,1.4fr)_minmax(320px,1fr)]">
        <div className="card p-5">
          <h2 className="text-[16px] font-semibold">What needs attention in {c.cycle}</h2>
          <p className="mt-0.5 text-[13px] text-muted">Found by the app across every 5 Key and quarter, so nobody has to check prices line by line.</p>
          {!ex ? <div className="skeleton mt-4 h-28" /> : (
            <ul className="mt-4 divide-y divide-line">
              {(["limits", "missing", "jump", "unexplained"] as const).map((k) => (
                <li key={k} className="flex items-center justify-between gap-3 py-2.5 text-[13.5px]">
                  <span className="flex items-center gap-2">
                    {ex[k].count ? <TriangleAlert className={cx("size-4", k === "limits" || k === "missing" ? "text-warn-text" : "text-muted")} /> : <CircleCheck className="size-4 text-fav-text" />}
                    {EX_LABEL[k]}
                  </span>
                  <span className="tnum text-muted">{ex[k].count ? <>{ex[k].keys} key{ex[k].keys === 1 ? "" : "s"} · {k === "limits" ? `${eur(ex[k].amount)} left out` : eur(ex[k].amount, true)}</> : "none"}</span>
                </li>
              ))}
            </ul>
          )}
          <button onClick={() => go("review")} className="mt-3 inline-flex items-center gap-1 text-[13px] font-medium text-ink-2 hover:text-ink">Check the forecast <ArrowRight className="size-3.5" /></button>
        </div>

        <div className="card p-5">
          <h2 className="text-[16px] font-semibold">Cycle status</h2>
          <p className="mt-0.5 text-[13px] text-muted">
            {c.state === "open" ? "Data loads and buyer input are open; every change recalculates the forecast."
              : c.state === "locked" ? "Locked: nothing can change. Unlock it for a correction, or close it to freeze the numbers."
                : "Closed: the numbers are frozen and form the base for the next cycle."}
          </p>
          <div className="mt-4"><CycleActions c={c} compact /></div>
        </div>
      </section>

      {/* how to read the numbers */}
      <section className="card p-5">
        <h2 className="text-[16px] font-semibold">How the change in cost is explained</h2>
        <p className="mt-0.5 text-[13px] text-muted">Every report splits the change between a base (the previous cycle, the same quarter last year, or the previous quarter) and the current forecast into these parts. They always add up exactly.</p>
        <dl className="mt-4 grid gap-x-6 gap-y-3 sm:grid-cols-2 xl:grid-cols-5">
          {[...DRIVERS, "unexplained" as const].map((d) => (
            <div key={d}>
              <dt className="text-[13.5px] font-semibold">{METRIC_LABEL[d]}</dt>
              <dd className="mt-0.5 text-[12.5px] leading-relaxed text-ink-2">{METRIC_HELP[d]}</dd>
            </div>
          ))}
        </dl>
        {data && (
          <p className="mt-4 border-t border-line pt-3 text-[12.5px] text-muted">
            {c.cycle} vs {data.base ?? "previous quarters"}, all quarters:{" "}
            {DRIVERS.map((d) => `${METRIC_LABEL[d]} ${eur(spendEffect(sum(data.lines), d), true)}`).join(" · ")}
          </p>
        )}
      </section>
    </div>
  );
}

function Fig({ label, value, sub, tone }: { label: string; value: string; sub?: string; tone?: "adv" | "fav" }) {
  return (
    <div>
      <div className="text-[12px] text-muted">{label}</div>
      <div className="text-[22px] font-semibold tracking-[-0.02em]">{value}</div>
      {sub && <div className={cx("tnum text-[12px] font-medium", tone === "adv" ? "text-adv-text" : tone === "fav" ? "text-fav-text" : "text-muted")}>{sub}</div>}
    </div>
  );
}
