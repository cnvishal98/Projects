import { ArrowUp, Globe, Loader2, MessageSquarePlus, Sparkles, Square, X } from "lucide-react";
import { Fragment, useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { getChatView } from "../lib/chatContext";
import { cx } from "./ui";

/** The assistant (backend app/assistant.py): ask about the figures and get likely real-world reasons, with sources.
 *  A button at the bottom right opens a side panel. The answer streams in; the server keeps the conversation. */

interface Source { url: string; title: string }
interface Msg { role: "user" | "assistant"; text: string; sources?: Source[]; error?: string; status?: string; done?: boolean }

const SCREEN: Record<string, string> = { home: "Home", master: "Data", input: "Buyer input", reports: "Reports", audit: "Audit log", data: "Calculation inputs" };
const SUGGEST: Record<string, string[]> = {
  reports: [
    "Why did spend change in this view, and what happened in the world to cause it?",
    "Which materials drove the change, and why?",
    "What is behind the currency effects?",
    "Which suppliers saw the biggest price increases?",
  ],
  default: [
    "Why did material cost change against the previous cycle?",
    "Which categories moved most this year, and why?",
    "What is driving NMCI in the forecast quarters?",
    "Explain the currency effects in plain words.",
  ],
};

export function Assistant({ tab, buyer, cycle }: { tab: string; buyer: string; cycle: string }) {
  const [open, setOpen] = useState(false);
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const [msgs, setMsgs] = useState<Msg[]>([]);
  const [conv, setConv] = useState<string | null>(null);
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  const abort = useRef<AbortController | null>(null);
  const end = useRef<HTMLDivElement>(null);
  const box = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    if (!open || enabled !== null) return;
    fetch("/api/chat").then((r) => r.ok ? r.json() : { enabled: false }).then((v) => setEnabled(!!v.enabled)).catch(() => setEnabled(false));
  }, [open, enabled]);
  useEffect(() => { end.current?.scrollIntoView({ block: "end" }); }, [msgs]);
  useEffect(() => { if (open) box.current?.focus(); }, [open]);
  useEffect(() => {
    const k = (e: KeyboardEvent) => { if (e.key === "Escape" && open) setOpen(false); };
    addEventListener("keydown", k);
    return () => removeEventListener("keydown", k);
  }, [open]);

  const patchLast = (f: (m: Msg) => Msg) => setMsgs((ms) => [...ms.slice(0, -1), f(ms[ms.length - 1])]);

  const ask = async (q: string) => {
    q = q.trim();
    if (!q || busy) return;
    setInput("");
    setMsgs((ms) => [...ms, { role: "user", text: q }, { role: "assistant", text: "", status: "Thinking" }]);
    setBusy(true);
    const ctrl = new AbortController();
    abort.current = ctrl;
    const view = tab === "reports" ? getChatView() : null;
    const context = { screen: SCREEN[tab] ?? tab, ...(view ?? (cycle ? { current: cycle } : {})) };
    try {
      const r = await fetch("/api/chat", {
        method: "POST", headers: { "Content-Type": "application/json" }, signal: ctrl.signal,
        body: JSON.stringify({ message: q, conversation: conv, context, buyer }),
      });
      if (!r.ok || !r.body) {
        const j = await r.json().catch(() => ({}));
        throw new Error(j.detail ?? `The assistant did not answer (${r.status}).`);
      }
      const reader = r.body.pipeThrough(new TextDecoderStream()).getReader();
      let buf = "";
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += value;
        let i;
        while ((i = buf.indexOf("\n\n")) >= 0) {
          const line = buf.slice(0, i);
          buf = buf.slice(i + 2);
          if (!line.startsWith("data: ")) continue;
          const ev = JSON.parse(line.slice(6));
          if (ev.type === "text") patchLast((m) => ({ ...m, text: m.text + ev.text, status: undefined }));
          else if (ev.type === "status") patchLast((m) => ({ ...m, status: ev.text }));
          else if (ev.type === "sources") patchLast((m) => ({ ...m, sources: ev.items }));
          else if (ev.type === "error") patchLast((m) => ({ ...m, error: ev.text, status: undefined }));
          else if (ev.type === "done") { setConv(ev.conversation); patchLast((m) => ({ ...m, done: true, status: undefined })); }
        }
      }
    } catch (e) {
      const stopped = (e as Error).name === "AbortError";
      patchLast((m) => ({ ...m, status: undefined, error: stopped ? "Stopped." : (e as Error).message }));
      if (stopped) setConv(null);   // the server may still finish that turn: start a fresh conversation
    } finally {
      setBusy(false);
      abort.current = null;
    }
  };

  const reset = () => { abort.current?.abort(); setMsgs([]); setConv(null); setInput(""); };
  const suggestions = SUGGEST[tab] ?? SUGGEST.default;

  return (
    <>
      {!open && (
        <button onClick={() => setOpen(true)} title="Ask the assistant about the figures"
          className="fixed bottom-5 right-5 z-40 inline-flex h-11 items-center gap-2 rounded-full bg-ink px-4 text-[13.5px] font-medium text-surface shadow-pop hover:bg-ink/85">
          <Sparkles className="size-4" />Ask
        </button>
      )}
      {open && (
        <aside role="dialog" aria-label="Assistant"
          className="fixed inset-y-0 right-0 z-50 flex w-full flex-col border-l border-line-strong bg-surface shadow-pop sm:w-[460px]">
          <div className="flex items-center gap-2 border-b border-line px-4 py-3">
            <Sparkles className="size-4 text-fav" />
            <div className="min-w-0 flex-1">
              <p className="text-[14px] font-semibold">Assistant</p>
              <p className="truncate text-[11.5px] text-muted">Figures from the app · reasons from the web, with sources{buyer ? ` · ${buyer}'s keys` : ""}</p>
            </div>
            <button onClick={reset} title="New conversation" className="grid size-8 place-items-center rounded-md text-muted hover:bg-surface-2 hover:text-ink"><MessageSquarePlus className="size-4" /></button>
            <button onClick={() => setOpen(false)} title="Close (Esc)" className="grid size-8 place-items-center rounded-md text-muted hover:bg-surface-2 hover:text-ink"><X className="size-4" /></button>
          </div>

          <div className="flex-1 overflow-y-auto px-4 py-4">
            {enabled === false ? (
              <div className="rounded-xl border border-line bg-surface-2 p-4 text-[13px] text-ink-2">
                <p className="font-semibold text-ink">The assistant is off</p>
                <p className="mt-1.5">It needs an Anthropic API key. Add <code className="rounded bg-surface-3 px-1">ANTHROPIC_API_KEY=…</code> to <code className="rounded bg-surface-3 px-1">backend/.env</code> (or the host's environment settings) and restart the app.</p>
              </div>
            ) : msgs.length === 0 ? (
              <div>
                <p className="text-[13px] text-ink-2">Ask about the figures{tab === "reports" ? " in the report on screen" : ""}. Answers use the app's own numbers; reasons are likely real-world causes (commodity markets, currencies, demand), with sources.</p>
                <div className="mt-4 space-y-2">
                  {suggestions.map((s) => (
                    <button key={s} onClick={() => ask(s)} disabled={enabled === null}
                      className="block w-full rounded-xl border border-line bg-surface-2 px-3 py-2.5 text-left text-[13px] text-ink hover:border-line-strong hover:bg-surface-3 disabled:opacity-60">{s}</button>
                  ))}
                </div>
              </div>
            ) : (
              <div className="space-y-4">
                {msgs.map((m, i) => m.role === "user" ? (
                  <div key={i} className="ml-8 rounded-2xl rounded-br-md bg-ink px-3.5 py-2.5 text-[13.5px] text-surface">{m.text}</div>
                ) : (
                  <div key={i} className="text-[13.5px] leading-relaxed text-ink">
                    {m.text && <Markdown text={m.text} />}
                    {m.status && (
                      <p className="mt-1 flex items-center gap-2 text-[12.5px] text-muted"><Loader2 className="size-3.5 animate-spin" />{m.status}…</p>
                    )}
                    {m.error && <p className="mt-1 rounded-lg bg-adv-soft px-3 py-2 text-[12.5px] text-adv-text">{m.error}</p>}
                    {!!m.sources?.length && (
                      <div className="mt-3 rounded-xl border border-line bg-surface-2 px-3 py-2">
                        <p className="flex items-center gap-1.5 text-[11.5px] font-semibold uppercase tracking-wide text-muted"><Globe className="size-3.5" />Sources</p>
                        <ol className="mt-1 list-decimal space-y-0.5 pl-5 text-[12.5px]">
                          {m.sources.map((s) => (
                            <li key={s.url}><a href={s.url} target="_blank" rel="noreferrer noopener" className="text-fav-text hover:underline">{s.title}</a> <span className="text-muted">{host(s.url)}</span></li>
                          ))}
                        </ol>
                      </div>
                    )}
                    {m.done && !!m.sources?.length && (
                      <p className="mt-2 text-[11.5px] text-muted">Real-world reasons are likely causes that fit the figures, not proven ones.</p>
                    )}
                  </div>
                ))}
                <div ref={end} />
              </div>
            )}
          </div>

          <form className="border-t border-line p-3" onSubmit={(e) => { e.preventDefault(); void ask(input); }}>
            <div className="flex items-end gap-2 rounded-xl border border-line-strong bg-surface px-3 py-2 focus-within:border-focus">
              <textarea ref={box} rows={1} value={input} onChange={(e) => setInput(e.target.value)} disabled={enabled === false}
                onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); void ask(input); } }}
                placeholder={enabled === false ? "The assistant is off" : "Ask why something changed…"}
                className="max-h-40 min-h-[24px] flex-1 resize-none bg-transparent text-[13.5px] outline-none placeholder:text-muted"
                style={{ fieldSizing: "content" } as CSSProperties} />
              {busy ? (
                <button type="button" onClick={() => abort.current?.abort()} title="Stop" className="grid size-8 place-items-center rounded-lg bg-surface-3 text-ink hover:bg-line-strong"><Square className="size-3.5" /></button>
              ) : (
                <button type="submit" disabled={!input.trim() || enabled === false} title="Send" className="grid size-8 place-items-center rounded-lg bg-ink text-surface disabled:opacity-40"><ArrowUp className="size-4" /></button>
              )}
            </div>
          </form>
        </aside>
      )}
    </>
  );
}

const host = (u: string) => { try { return new URL(u).hostname.replace(/^www\./, ""); } catch { return ""; } };

// ---------- a small Markdown renderer (headings, lists, tables, bold, italics, code, links): React elements only, no HTML

function inline(s: string, key = 0): ReactNode[] {
  const out: ReactNode[] = [];
  const re = /(\*\*[^*]+\*\*|`[^`]+`|\[[^\]]+\]\((https?:\/\/[^)\s]+)\)|\*[^*\s][^*]*\*)/g;
  let last = 0, m: RegExpExecArray | null, k = key;
  while ((m = re.exec(s))) {
    if (m.index > last) out.push(s.slice(last, m.index));
    const t = m[0];
    if (t.startsWith("**")) out.push(<strong key={k++} className="font-semibold">{t.slice(2, -2)}</strong>);
    else if (t.startsWith("`")) out.push(<code key={k++} className="rounded bg-surface-3 px-1 text-[12.5px]">{t.slice(1, -1)}</code>);
    else if (t.startsWith("[")) out.push(<a key={k++} href={m[2]} target="_blank" rel="noreferrer noopener" className="text-fav-text hover:underline">{t.slice(1, t.indexOf("]"))}</a>);
    else out.push(<em key={k++}>{t.slice(1, -1)}</em>);
    last = m.index + t.length;
  }
  if (last < s.length) out.push(s.slice(last));
  return out;
}

const cells = (row: string) => row.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map((c) => c.trim());

export function Markdown({ text }: { text: string }) {
  const lines = text.split("\n");
  const blocks: ReactNode[] = [];
  let i = 0;
  while (i < lines.length) {
    const l = lines[i];
    if (!l.trim()) { i++; continue; }
    const h = /^(#{1,4})\s+(.*)/.exec(l);
    if (h) {
      blocks.push(<p key={i} className={cx("font-semibold text-ink", h[1].length <= 2 ? "mt-3 text-[14.5px]" : "mt-2 text-[13.5px]")}>{inline(h[2])}</p>);
      i++; continue;
    }
    if (l.trim().startsWith("|") && i + 1 < lines.length && /^\s*\|?\s*:?-{2,}/.test(lines[i + 1])) {
      const head = cells(l);
      const rows: string[][] = [];
      i += 2;
      while (i < lines.length && lines[i].trim().startsWith("|")) rows.push(cells(lines[i++]));
      const num = (c: string) => /^[-+−]?\s*(EUR|€)?\s*[-+−]?[\d.,]+\s*(k|m|bn|%)?$/i.test(c);
      blocks.push(
        <div key={i} className="my-2 overflow-x-auto rounded-lg border border-line">
          <table className="w-full text-[12.5px]">
            <thead className="bg-surface-2"><tr>{head.map((c, j) => <th key={j} className="px-2 py-1.5 text-left font-semibold">{inline(c)}</th>)}</tr></thead>
            <tbody>{rows.map((r, j) => <tr key={j} className="border-t border-line">{r.map((c, n) => <td key={n} className={cx("px-2 py-1.5 align-top", num(c) && "text-right tabular-nums")}>{inline(c)}</td>)}</tr>)}</tbody>
          </table>
        </div>,
      );
      continue;
    }
    if (/^\s*([-*•]|\d+\.)\s+/.test(l)) {
      const ordered = /^\s*\d+\./.test(l);
      const items: string[] = [];
      while (i < lines.length && /^\s*([-*•]|\d+\.)\s+/.test(lines[i])) items.push(lines[i++].replace(/^\s*([-*•]|\d+\.)\s+/, ""));
      const List = ordered ? "ol" : "ul";
      blocks.push(<List key={i} className={cx("my-1.5 space-y-1 pl-5", ordered ? "list-decimal" : "list-disc")}>{items.map((t, j) => <li key={j}>{inline(t)}</li>)}</List>);
      continue;
    }
    const para: string[] = [];
    while (i < lines.length && lines[i].trim() && !/^(#{1,4}\s|\s*\||\s*([-*•]|\d+\.)\s+)/.test(lines[i])) para.push(lines[i++]);
    if (!para.length) { blocks.push(<p key={i}>{inline(l)}</p>); i++; continue; }
    blocks.push(<p key={i} className="my-1.5">{para.map((p, j) => <Fragment key={j}>{j > 0 && <br />}{inline(p, j * 100)}</Fragment>)}</p>);
  }
  return <div>{blocks}</div>;
}
