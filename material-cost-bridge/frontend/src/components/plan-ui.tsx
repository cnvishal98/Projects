import { Check, ChevronDown, CircleAlert, CircleCheck, Download, Info, Loader2, Lock, X } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { STATE_LABEL, STATE_ORDER, type State } from "../lib/plan";
import { usePlan } from "../lib/planCtx";
import { cx } from "./ui";

export interface Toast { id: number; kind: "ok" | "error" | "info"; text: string }

export function Toasts({ items, onClose }: { items: Toast[]; onClose: (id: number) => void }) {
  return (
    <div aria-live="polite" className="pointer-events-none fixed bottom-4 right-4 z-[60] flex w-[min(420px,calc(100vw-2rem))] flex-col gap-2">
      {items.map((t) => (
        <div key={t.id} role={t.kind === "error" ? "alert" : "status"}
          className={cx("anim-pop pointer-events-auto flex items-start gap-2.5 rounded-xl border px-4 py-3 text-[13px] shadow-pop",
            t.kind === "error" ? "border-adv/30 bg-adv-soft text-adv-text" : "border-line bg-surface text-ink")}>
          {t.kind === "error" ? <CircleAlert className="mt-0.5 size-4 shrink-0" /> : t.kind === "ok" ? <CircleCheck className="mt-0.5 size-4 shrink-0 text-fav-text" /> : <Info className="mt-0.5 size-4 shrink-0 text-muted" />}
          <span className="min-w-0 flex-1">{t.text}</span>
          <button aria-label="Dismiss" onClick={() => onClose(t.id)} className="text-muted hover:text-ink"><X className="size-4" /></button>
        </div>
      ))}
    </div>
  );
}

const TONE: Record<State, string> = {
  setup: "bg-surface-2 text-ink-2 ring-line", loading: "bg-surface-2 text-ink-2 ring-line",
  calculated: "bg-fav-soft text-fav-text ring-fav/25", buyer_input: "bg-warn-soft text-warn-text ring-warn-text/25",
  validation: "bg-warn-soft text-warn-text ring-warn-text/25", locked: "bg-surface-3 text-ink ring-line-strong",
  closed: "bg-surface-2 text-muted ring-line",
};
export function StateChip({ state }: { state: State }) {
  return (
    <span className={cx("inline-flex items-center gap-1 whitespace-nowrap rounded-full px-2 py-0.5 text-[12px] font-medium ring-1 ring-inset", TONE[state])}>
      {(state === "locked" || state === "closed") && <Lock className="size-3" />}{STATE_LABEL[state]}
    </span>
  );
}

export function Stepper({ state }: { state: State }) {
  const at = STATE_ORDER.indexOf(state);
  return (
    <ol className="grid grid-cols-7 gap-1" aria-label="Cycle stages">
      {STATE_ORDER.map((s, i) => (
        <li key={s} aria-current={i === at ? "step" : undefined} className="min-w-0">
          <div className={cx("h-1.5 rounded-full", i < at ? "bg-ink" : i === at ? "bg-warn-text" : "bg-surface-3")} />
          <div className={cx("mt-2 flex items-center gap-1 text-[12px] leading-tight", i === at ? "font-semibold text-ink" : i < at ? "text-ink-2" : "text-muted")}>
            {i < at && <Check className="size-3 shrink-0" strokeWidth={3} />}<span className="truncate">{STATE_LABEL[s]}</span>
          </div>
        </li>
      ))}
    </ol>
  );
}

/** Says whether the current actor can change something here, and why not. */
export function Gate({ open, can, closedWhy, roleWhy, children }: { open: boolean; can: boolean; closedWhy: ReactNode; roleWhy: ReactNode; children?: ReactNode }) {
  if (open && can) return children ? <div className="rounded-xl bg-fav-soft px-4 py-2.5 text-[13px] text-fav-text">{children}</div> : null;
  return (
    <div className="flex items-start gap-2.5 rounded-xl bg-surface-2 px-4 py-2.5 text-[13px] text-ink-2 ring-1 ring-inset ring-line">
      <Lock className="mt-0.5 size-4 shrink-0 text-muted" />
      <span>{!open ? closedWhy : roleWhy}</span>
    </div>
  );
}

export function PageTitle({ title, sub, right }: { title: ReactNode; sub?: ReactNode; right?: ReactNode }) {
  return (
    <div className="mb-5 flex flex-wrap items-end justify-between gap-3">
      <div className="min-w-0 max-w-3xl">
        <h1 className="text-[24px] font-semibold leading-tight tracking-[-0.02em] text-balance">{title}</h1>
        {sub && <p className="mt-1 text-[14px] leading-relaxed text-ink-2">{sub}</p>}
      </div>
      {right && <div className="flex flex-wrap items-center gap-2">{right}</div>}
    </div>
  );
}

export function CyclePicker() {
  const { info, cycle, setCycle } = usePlan();
  return (
    <label className="flex items-center gap-2 text-[13px]">
      <span className="text-muted">Cycle</span>
      <select value={cycle} onChange={(e) => setCycle(e.target.value)} aria-label="Cycle"
        className="h-9 cursor-pointer rounded-[9px] border border-line-strong bg-surface px-2.5 text-[13px] font-medium shadow-card">
        {(info?.cycles ?? []).filter((c) => !c.snapshot_only).map((c) => <option key={c.cycle} value={c.cycle}>{c.cycle} · {c.label}</option>)}
      </select>
    </label>
  );
}

export function Busy({ on, text = "Recalculating…" }: { on: boolean; text?: string }) {
  if (!on) return null;
  return <span className="inline-flex items-center gap-1.5 text-[12.5px] text-muted"><Loader2 className="size-3.5 animate-spin" />{text}</span>;
}

export function Modal({ title, onClose, children, footer, wide }: { title: ReactNode; onClose: () => void; children: ReactNode; footer?: ReactNode; wide?: boolean }) {
  useEffect(() => {
    const k = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    document.addEventListener("keydown", k);
    return () => document.removeEventListener("keydown", k);
  }, [onClose]);
  return (
    <div className="fixed inset-0 z-50 grid place-items-center p-4" role="dialog" aria-modal="true">
      <div className="anim-fade absolute inset-0 bg-black/30" onClick={onClose} />
      <div className={cx("anim-pop relative flex max-h-[calc(100vh-2rem)] w-full flex-col overflow-hidden rounded-2xl border border-line bg-surface shadow-pop", wide ? "max-w-[920px]" : "max-w-[560px]")}>
        <div className="flex items-start justify-between gap-4 px-6 pt-5">
          <h2 className="text-lg font-semibold tracking-tight">{title}</h2>
          <button onClick={onClose} aria-label="Close" className="grid size-8 place-items-center rounded-lg text-muted hover:bg-surface-2 hover:text-ink"><X className="size-5" /></button>
        </div>
        <div className="min-h-0 flex-1 overflow-auto px-6 py-4">{children}</div>
        {footer && <div className="flex flex-wrap items-center justify-end gap-2 border-t border-line bg-surface-2/60 px-6 py-3.5">{footer}</div>}
      </div>
    </div>
  );
}

export const inputCls = "h-9 w-full rounded-[9px] border border-line-strong bg-surface px-3 text-[14px] text-ink shadow-card outline-none focus:border-focus focus:ring-2 focus:ring-focus/25 disabled:opacity-50";

export function fmtTime(t: string | null | undefined) {
  if (!t) return "";
  const d = new Date(t);
  return isNaN(+d) ? t : d.toLocaleString(undefined, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
}

/** "Download" with a choice of Excel or CSV. `url` is an /api/download/... address without the format. */
export function DownloadMenu({ url, label = "Download", csv = true }: { url: string; label?: string; csv?: boolean }) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => { if (!box.current?.contains(e.target as Node)) setOpen(false); };
    addEventListener("mousedown", close);
    return () => removeEventListener("mousedown", close);
  }, [open]);
  const href = (f: string) => `${url}${url.includes("?") ? "&" : "?"}format=${f}`;
  const btn = "inline-flex h-9 items-center gap-1.5 rounded-[9px] border border-line-strong bg-surface px-3 text-[13px] font-medium hover:bg-surface-2";
  if (!csv) return <a href={href("xlsx")} download className={btn}><Download className="size-4" />{label}</a>;
  return (
    <div ref={box} className="relative inline-block">
      <button type="button" className={btn} onClick={() => setOpen((o) => !o)} aria-expanded={open} aria-haspopup="menu">
        <Download className="size-4" />{label}<ChevronDown className="size-3.5 text-muted" />
      </button>
      {open && (
        <div role="menu" className="absolute right-0 z-40 mt-1 w-44 overflow-hidden rounded-[10px] border border-line bg-surface py-1 shadow-lg">
          <a role="menuitem" href={href("xlsx")} download onClick={() => setOpen(false)} className="block px-3 py-2 text-[13px] hover:bg-surface-2">Excel (.xlsx)</a>
          <a role="menuitem" href={href("csv")} download onClick={() => setOpen(false)} className="block px-3 py-2 text-[13px] hover:bg-surface-2">CSV (.csv)</a>
        </div>
      )}
    </div>
  );
}
