import { Check, ChevronDown, Search, X } from "lucide-react";
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";

export function cx(...c: (string | false | null | undefined)[]) {
  return c.filter(Boolean).join(" ");
}

export function useSize<T extends HTMLElement>() {
  const ref = useRef<T>(null);
  const [size, setSize] = useState({ w: 0, h: 0 });
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const ro = new ResizeObserver(([e]) => setSize({ w: Math.round(e.contentRect.width), h: Math.round(e.contentRect.height) }));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return [ref, size] as const;
}

function useDismiss(open: boolean, close: () => void, ref: React.RefObject<HTMLElement | null>) {
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => { if (ref.current && !ref.current.contains(e.target as Node)) close(); };
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") close(); };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => { document.removeEventListener("mousedown", onDown); document.removeEventListener("keydown", onKey); };
  }, [open, close, ref]);
}

export function Segmented<T extends string>({ value, options, onChange, size = "md", label }: {
  value: T; options: { value: T; label: ReactNode; title?: string }[]; onChange: (v: T) => void; size?: "sm" | "md"; label: string;
}) {
  return (
    <div role="radiogroup" aria-label={label} className={cx("inline-flex rounded-[10px] bg-surface-2 p-[3px] ring-1 ring-line ring-inset", size === "sm" ? "text-xs" : "text-[13px]")}>
      {options.map((o) => {
        const on = o.value === value;
        return (
          <button key={o.value} role="radio" aria-checked={on} title={o.title} onClick={() => onChange(o.value)}
            className={cx("whitespace-nowrap rounded-[8px] font-medium transition-colors", size === "sm" ? "px-2.5 py-1" : "px-3.5 py-1.5",
              on ? "bg-surface text-ink shadow-card ring-1 ring-line" : "text-muted hover:text-ink")}>
            {o.label}
          </button>
        );
      })}
    </div>
  );
}

export function Field({ label, children, className }: { label: string; children: ReactNode; className?: string }) {
  return (
    <label className={cx("flex flex-col gap-1", className)}>
      <span className="text-[11px] font-semibold uppercase tracking-[0.06em] text-muted">{label}</span>
      {children}
    </label>
  );
}

export function Select({ value, onChange, options, disabled, ariaLabel }: {
  value: string; onChange: (v: string) => void; options: { value: string; label: string; group?: string }[]; disabled?: boolean; ariaLabel?: string;
}) {
  const groups = useMemo(() => {
    const g = new Map<string, typeof options>();
    for (const o of options) { const k = o.group ?? ""; g.set(k, [...(g.get(k) ?? []), o]); }
    return [...g.entries()];
  }, [options]);
  return (
    <div className="relative">
      <select value={value} disabled={disabled} aria-label={ariaLabel} onChange={(e) => onChange(e.target.value)}
        className="h-9 w-full min-w-[8.5rem] cursor-pointer appearance-none rounded-[9px] border border-line-strong bg-surface pl-3 pr-8 text-[13px] font-medium text-ink shadow-card transition-colors hover:border-muted disabled:cursor-not-allowed disabled:opacity-50">
        {groups.map(([g, os]) => g
          ? <optgroup key={g} label={g}>{os.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}</optgroup>
          : os.map((o) => <option key={o.value} value={o.value}>{o.label}</option>))}
      </select>
      <ChevronDown className="pointer-events-none absolute right-2.5 top-1/2 size-4 -translate-y-1/2 text-muted" />
    </div>
  );
}

export function MultiSelect({ label, options, value, onChange }: {
  label: string; options: string[]; value: string[]; onChange: (v: string[]) => void;
}) {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState("");
  const ref = useRef<HTMLDivElement>(null);
  const id = useId();
  useDismiss(open, () => setOpen(false), ref);
  const shown = options.filter((o) => o.toLowerCase().includes(q.toLowerCase()));
  const toggle = (o: string) => onChange(value.includes(o) ? value.filter((x) => x !== o) : [...value, o]);
  const active = value.length > 0;
  return (
    <div ref={ref} className="relative">
      <button aria-haspopup="listbox" aria-expanded={open} aria-controls={id} onClick={() => setOpen((v) => !v)}
        className={cx("inline-flex h-9 items-center gap-1.5 rounded-[9px] border px-3 text-[13px] font-medium shadow-card transition-colors",
          active ? "border-ink/80 bg-ink text-surface" : "border-dashed border-line-strong bg-surface text-ink-2 hover:border-muted hover:text-ink")}>
        {label}
        {active && <span className="tnum rounded-[5px] bg-surface/20 px-1.5 text-[11px]">{value.length === 1 ? truncate(value[0], 16) : value.length}</span>}
        <ChevronDown className={cx("size-3.5 transition-transform", open && "rotate-180")} />
      </button>
      {open && (
        <div id={id} role="listbox" aria-multiselectable className="anim-pop absolute left-0 top-[calc(100%+6px)] z-40 w-64 overflow-hidden rounded-xl border border-line bg-surface shadow-pop">
          {options.length > 7 && (
            <div className="flex items-center gap-2 border-b border-line px-3 py-2">
              <Search className="size-4 text-muted" />
              <input autoFocus value={q} onChange={(e) => setQ(e.target.value)} placeholder={`Search ${label.toLowerCase()}`}
                className="w-full bg-transparent text-[13px] outline-none placeholder:text-muted" />
            </div>
          )}
          <div className="max-h-72 overflow-auto p-1">
            {shown.map((o) => {
              const on = value.includes(o);
              return (
                <button key={o} role="option" aria-selected={on} onClick={() => toggle(o)}
                  className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left text-[13px] hover:bg-surface-2">
                  <span className={cx("grid size-4 place-items-center rounded-[5px] border", on ? "border-ink bg-ink text-surface" : "border-line-strong")}>
                    {on && <Check className="size-3" strokeWidth={3} />}
                  </span>
                  <span className="truncate">{o}</span>
                </button>
              );
            })}
            {!shown.length && <div className="px-3 py-4 text-center text-[13px] text-muted">No matches</div>}
          </div>
          {active && (
            <div className="border-t border-line p-1">
              <button onClick={() => onChange([])} className="w-full rounded-lg px-2.5 py-1.5 text-left text-[13px] text-muted hover:bg-surface-2 hover:text-ink">Clear selection</button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export function Chip({ children, onRemove }: { children: ReactNode; onRemove?: () => void }) {
  return (
    <span className="inline-flex items-center gap-1 rounded-full bg-surface-2 py-0.5 pl-2.5 pr-1 text-xs font-medium text-ink-2 ring-1 ring-line ring-inset">
      {children}
      {onRemove && (
        <button aria-label="Remove" onClick={onRemove} className="grid size-4 place-items-center rounded-full text-muted hover:bg-surface-3 hover:text-ink"><X className="size-3" /></button>
      )}
    </span>
  );
}

export function Button({ children, onClick, variant = "secondary", icon, disabled, title, type = "button" }: {
  children?: ReactNode; onClick?: () => void; variant?: "primary" | "secondary" | "ghost"; icon?: ReactNode; disabled?: boolean; title?: string; type?: "button" | "submit";
}) {
  return (
    <button type={type} onClick={onClick} disabled={disabled} title={title} aria-label={!children ? title : undefined}
      className={cx("inline-flex h-9 items-center justify-center gap-1.5 rounded-[9px] text-[13px] font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-50",
        children ? "px-3" : "w-9",
        variant === "primary" && "bg-ink text-surface hover:bg-ink/85",
        variant === "secondary" && "border border-line-strong bg-surface text-ink shadow-card hover:bg-surface-2",
        variant === "ghost" && "text-ink-2 hover:bg-surface-2 hover:text-ink")}>
      {icon}{children}
    </button>
  );
}

/** Floating tooltip inside a relatively positioned chart container. Flips to stay in bounds. */
export function ChartTooltip({ x, y, w, children }: { x: number; y: number; w: number; children: ReactNode }) {
  const left = Math.min(Math.max(x, 8), w - 8);
  const flip = x > w * 0.62;
  return (
    <div role="tooltip" className="anim-fade pointer-events-none absolute z-30 w-max max-w-[18rem] rounded-xl border border-line bg-surface px-3 py-2.5 text-[12.5px] shadow-pop"
      style={{ left, top: y, transform: `translate(${flip ? "calc(-100% - 12px)" : "12px"}, -50%)` }}>
      {children}
    </div>
  );
}

export function TipRow({ label, value, strong, swatch }: { label: ReactNode; value: ReactNode; strong?: boolean; swatch?: string }) {
  return (
    <div className="flex items-center justify-between gap-6 py-[1px]">
      <span className="flex items-center gap-1.5 text-muted">
        {swatch && <span className="size-2 rounded-[3px]" style={{ background: swatch }} />}{label}
      </span>
      <span className={cx("tnum", strong ? "font-semibold text-ink" : "text-ink-2")}>{value}</span>
    </div>
  );
}

export function CardHeader({ title, subtitle, right }: { title: ReactNode; subtitle?: ReactNode; right?: ReactNode }) {
  return (
    <div className="flex flex-wrap items-start justify-between gap-3 px-5 pt-4">
      <div className="min-w-0">
        <h2 className="text-[15px] font-semibold tracking-[-0.01em] text-ink">{title}</h2>
        {subtitle && <p className="mt-0.5 text-[12.5px] text-muted">{subtitle}</p>}
      </div>
      {right && <div className="flex max-w-full flex-wrap items-center gap-2 overflow-x-auto">{right}</div>}
    </div>
  );
}

export function truncate(s: string, n: number) {
  return s.length > n ? s.slice(0, n - 1) + "…" : s;
}
