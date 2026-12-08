import { Search } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { DownloadMenu, fmtTime, PageTitle } from "../components/plan-ui";
import { plan } from "../lib/data";
import { ROLE_LABEL, type AuditRec } from "../lib/plan";
import { usePlan } from "../lib/planCtx";

const ACTION: Record<string, string> = {
  load: "Loaded a file", edit: "Changed", add_row: "Added", delete_row: "Removed", approve: "Approved",
  send_back: "Sent back", reopen: "Withdrew a decision", cycle: "Moved the cycle", new_cycle: "Started a cycle",
};

export default function AuditPage() {
  const { rev, toast } = usePlan();
  const [recs, setRecs] = useState<AuditRec[] | null>(null);
  const [q, setQ] = useState("");
  useEffect(() => { plan.audit().then(setRecs).catch((e: Error) => toast("error", e.message)); }, [rev, toast]);
  const shown = useMemo(() => {
    const s = q.trim().toLowerCase();
    return (recs ?? []).filter((r) => !s || JSON.stringify(r).toLowerCase().includes(s));
  }, [recs, q]);

  return (
    <>
      <PageTitle title="Audit log" sub="Every load, edit, approval and stage change: who, when, what changed from and to, and why. Newest first."
        right={plan.kind === "api" ? <DownloadMenu url="/api/download/audit" /> : undefined} />
      <label className="mb-4 flex h-9 w-80 max-w-full items-center gap-2 rounded-[9px] border border-line-strong bg-surface px-3 shadow-card">
        <Search className="size-4 text-muted" />
        <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search by person, table, key, cycle" aria-label="Search the log" className="w-full bg-transparent text-[13px] outline-none" />
      </label>
      <section className="card overflow-x-auto">
        {!recs ? <div className="skeleton m-4 h-40" /> : shown.length === 0 ? (
          <p className="px-5 py-10 text-center text-[13.5px] text-muted">{recs.length ? "No entries match." : "Nothing has changed yet. Edits, loads, approvals and stage changes will appear here."}</p>
        ) : (
          <table className="w-full min-w-[760px] text-[13px]">
            <thead><tr className="border-b border-line bg-surface-2/60 text-left text-[12px] text-muted">
              <th className="px-4 py-2.5 font-medium">When</th><th className="px-2 py-2.5 font-medium">Who</th><th className="px-2 py-2.5 font-medium">What</th><th className="px-4 py-2.5 font-medium">Reason</th></tr></thead>
            <tbody>
              {shown.map((r, i) => (
                <tr key={i} className="border-b border-line align-top last:border-0">
                  <td className="tnum whitespace-nowrap px-4 py-2.5 text-muted">{fmtTime(r.time)}</td>
                  <td className="whitespace-nowrap px-2 py-2.5"><div className="font-medium">{r.user}</div><div className="text-[12px] text-muted">{ROLE_LABEL[r.role] ?? r.role}</div></td>
                  <td className="px-2 py-2.5">
                    <div><b className="font-medium">{ACTION[r.action] ?? r.action}</b>{r.table && <> · <span className="font-mono text-[12px]">{r.table}</span></>}{r.cycle && <> · {r.cycle}</>}</div>
                    {r.row && <div className="text-[12px] text-muted">{Object.values(r.row).join(" · ")}</div>}
                    {r.detail && <div className="text-[12.5px] text-ink-2">{r.detail}</div>}
                    {r.changes && Object.entries(r.changes).map(([c, v]) => (
                      <div key={c} className="tnum text-[12.5px]"><span className="font-mono text-muted">{c}</span>: <span className="text-muted line-through">{v.old ?? "blank"}</span> → <b className="font-medium">{v.new ?? "removed"}</b></div>
                    ))}
                  </td>
                  <td className="px-4 py-2.5 text-ink-2">{r.reason ?? ""}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
    </>
  );
}
