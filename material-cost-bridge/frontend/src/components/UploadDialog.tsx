import { CircleAlert, Download, FileUp, Loader2, RotateCcw, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { DataSource } from "../lib/data";
import type { Meta } from "../lib/types";
import { Button, cx } from "./ui";

const COLUMNS = [
  ["cycles · currencies", "Cycle order, actualised quarters and the 01.01 switches (heavy, GLI code churn, price validation, model logic); EU / Non EU currency region"],
  ["keys", "5-key (Material · Site · UOM · Payment term · Org currency) with original and local currency, supplier, cost model, PAM key, creation date, purchase commodity, MUC"],
  ["actuals", "00.03 actual volume and spend, in original currency and in EUR"],
  ["forecast_volume · cpe_prices · overrides", "00.04 forecast volume, 00.02 CPE and override prices per cycle"],
  ["fx", "00.05 AVG / END rates per EUR and per USD, per quarter × cycle"],
  ["gli_parameters", "Top-GLI spend percentage per category (Top / Tail is calculated)"],
  ["models · model_feedstocks · model_conversion · commodities", "Cost model recipe: applicability switches, feedstock weightage and lag, conversion components"],
  ["commodity_prices · commodity_buyer_input · conversion_cost · price_index", "Monthly market prices, buyer QoQ % for non-market feedstocks, conversion-cost QoQ %, supplier price indices (the index is calculated)"],
  ["embedded_exposure", "06.02 embedded currency exposure % (the factors are calculated)"],
  ["approvals · validation_limits · deviation_bands", "Price deviation approvals; 03.11 / 03.12 limits with the 02.10 / 02.11 applicability flag; 03.10 deviation band (category 'All')"],
  ["snapshot_first_cycle", "Price, volume, source and GLI type of the cycle before the first one"],
  ["index_overrides · gli_overrides (optional)", "Manual index or QoQ overrides; manual Top / Tail classification"],
];

export function UploadDialog({ source, meta, onClose, onLoaded }: {
  source: DataSource; meta: Meta | null; onClose: () => void; onLoaded: (m: Meta) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [drag, setDrag] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const canUpload = !!source.upload;
  useEffect(() => {
    const k = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    document.addEventListener("keydown", k);
    return () => document.removeEventListener("keydown", k);
  }, [onClose]);

  const send = async (f: File | undefined) => {
    if (!f || !source.upload) return;
    if (!/\.(zip|csv|xlsx)$/i.test(f.name)) { setErr("Please choose an Excel workbook from 'Download everything', a .zip of the input CSVs, or one engine-ready .csv."); return; }
    setBusy(true); setErr(null);
    try { onLoaded(await source.upload(f)); onClose(); }
    catch (e) { setErr((e as Error).message); }
    finally { setBusy(false); }
  };
  const reset = async () => {
    if (!source.reset) return;
    setBusy(true);
    try { onLoaded(await source.reset()); onClose(); } catch (e) { setErr((e as Error).message); } finally { setBusy(false); }
  };

  return (
    <div className="fixed inset-0 z-50 grid place-items-center p-4" role="dialog" aria-modal="true" aria-labelledby="upload-title">
      <div className="anim-fade absolute inset-0 bg-black/30" onClick={onClose} />
      <div className="anim-pop relative w-full max-w-[620px] overflow-hidden rounded-2xl border border-line bg-surface shadow-pop">
        <div className="flex items-start justify-between gap-4 px-6 pt-5">
          <div>
            <h2 id="upload-title" className="text-lg font-semibold tracking-tight">Load data</h2>
            <p className="mt-0.5 text-[13px] text-muted">A workbook from ‘Download everything’ (one sheet per table) or a .zip of the input CSVs. It replaces every table; the model recalculates on upload.</p>
          </div>
          <button onClick={onClose} aria-label="Close" className="grid size-8 place-items-center rounded-lg text-muted hover:bg-surface-2 hover:text-ink"><X className="size-5" /></button>
        </div>

        <div className="space-y-4 px-6 py-5">
          {canUpload ? (
            <button
              onClick={() => input.current?.click()}
              onDragOver={(e) => { e.preventDefault(); setDrag(true); }}
              onDragLeave={() => setDrag(false)}
              onDrop={(e) => { e.preventDefault(); setDrag(false); send(e.dataTransfer.files[0]); }}
              disabled={busy}
              className={cx("flex w-full flex-col items-center gap-2 rounded-xl border-2 border-dashed px-6 py-8 text-center transition-colors",
                drag ? "border-focus bg-surface-2" : "border-line-strong hover:border-muted hover:bg-surface-2")}>
              {busy ? <Loader2 className="size-7 animate-spin text-muted" /> : <FileUp className="size-7 text-muted" />}
              <span className="text-[14px] font-medium">{busy ? "Checking and loading…" : "Drop the workbook or .zip here, or click to choose"}</span>
              <span className="text-[12.5px] text-muted">Up to 50 MB. Every file is checked before anything is replaced.</span>
            </button>
          ) : (
            <div className="rounded-xl bg-surface-2 px-4 py-3 text-[13px] text-ink-2">
              This is the static preview with masked demo data. Uploading needs the backend: run the app locally (see README) to load your own extracts.
            </div>
          )}
          <input ref={input} type="file" accept=".xlsx,.zip,.csv" className="hidden" onChange={(e) => send(e.target.files?.[0])} />

          {err && (
            <div role="alert" className="flex gap-2.5 rounded-xl bg-adv-soft px-4 py-3 text-[13px] text-adv-text">
              <CircleAlert className="mt-0.5 size-4 shrink-0" /><div><div className="font-semibold">The file wasn't loaded</div>{err}</div>
            </div>
          )}

          <details className="group rounded-xl border border-line">
            <summary className="cursor-pointer list-none px-4 py-2.5 text-[13px] font-medium text-ink-2 hover:text-ink">
              <span className="mr-1 inline-block transition-transform group-open:rotate-90">›</span> Tables it must contain
            </summary>
            <dl className="divide-y divide-line border-t border-line text-[12.5px]">
              {COLUMNS.map(([c, d]) => (
                <div key={c} className="grid grid-cols-[1fr_1.2fr] gap-3 px-4 py-2">
                  <dt className="font-mono text-[11.5px] text-ink">{c}</dt><dd className="text-muted">{d}</dd>
                </div>
              ))}
            </dl>
          </details>
        </div>

        <div className="flex items-center justify-between gap-3 border-t border-line bg-surface-2/60 px-6 py-3.5">
          <span className="truncate text-[12.5px] text-muted">Loaded: {meta ? `${meta.source} · ${meta.row_count.toLocaleString()} rows` : "–"}</span>
          <div className="flex gap-2">
            {source.reset && meta && !meta.is_demo && <Button icon={<RotateCcw className="size-4" />} onClick={reset} disabled={busy}>Restore demo</Button>}
            {source.templateUrl && <a href={source.templateUrl} download className="inline-flex h-9 items-center gap-1.5 rounded-[9px] border border-line-strong bg-surface px-3 text-[13px] font-medium shadow-card hover:bg-surface-2"><Download className="size-4" />Template</a>}
          </div>
        </div>
      </div>
    </div>
  );
}
