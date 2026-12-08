"""Excel in and out: workbooks for downloads, and .xlsx files read as the same CSV text the loaders already check.

Downloads keep values exact: text that is a plain number is written as a number, everything else as text (codes such as
"0012" stay text, so nothing is lost on the way back in). Headers are bold, frozen and filterable.
"""

from __future__ import annotations

import csv
import io
import re
from datetime import date, datetime

import pandas as pd

from app import service

_NUM = re.compile(r"-?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?")
SHEET_MAX = 31


def _cell(v):
    if v is None or (isinstance(v, float) and pd.isna(v)):
        return None
    if isinstance(v, (bool,)):
        return v
    if isinstance(v, (int, float)):
        return v
    s = str(v)
    if _NUM.fullmatch(s) and not (len(s) > 1 and s[0] == "0" and s[1] != "."):   # keep leading-zero codes as text
        try:
            f = float(s)
            return int(f) if f.is_integer() and "." not in s and "e" not in s.lower() and abs(f) < 1e15 else f
        except ValueError:
            return s
    return s


def sheet_name(name: str, used: set[str]) -> str:
    base = re.sub(r"[\[\]:*?/\\]", "_", name)[:SHEET_MAX] or "Sheet"
    n, out = 1, base
    while out.lower() in used:
        n += 1
        out = f"{base[:SHEET_MAX - len(str(n)) - 1]}~{n}"
    used.add(out.lower())
    return out


def to_xlsx(sheets: dict[str, pd.DataFrame], notes: list[tuple[str, str]] | None = None) -> bytes:
    """One sheet per DataFrame, in order; `notes` (label, value) become an 'About' sheet at the front."""
    from openpyxl import Workbook
    from openpyxl.styles import Font, PatternFill
    from openpyxl.utils import get_column_letter

    wb = Workbook(write_only=False)
    wb.remove(wb.active)
    bold, fill = Font(bold=True), PatternFill("solid", fgColor="EEF1F5")
    if notes:
        ws = wb.create_sheet("About")
        for label, value in notes:
            ws.append([label, value])
            ws.cell(ws.max_row, 1).font = bold
        ws.column_dimensions["A"].width = 22
        ws.column_dimensions["B"].width = 90
    used: set[str] = {"about"} if notes else set()
    for name, df in sheets.items():
        ws = wb.create_sheet(sheet_name(name, used))
        cols = [str(c) for c in df.columns]
        ws.append(cols)
        for c in ws[1]:
            c.font, c.fill = bold, fill
        for row in df.itertuples(index=False, name=None):
            ws.append([_cell(v) for v in row])
        ws.freeze_panes = "A2"
        if len(cols):
            ws.auto_filter.ref = f"A1:{get_column_letter(len(cols))}{max(ws.max_row, 1)}"
        for i, c in enumerate(cols, 1):
            sample = [len(str(v)) for v in df.iloc[:200, i - 1]] if len(df) else []
            ws.column_dimensions[get_column_letter(i)].width = min(max([len(c), *sample]) + 2, 50)
    buf = io.BytesIO()
    wb.save(buf)
    return buf.getvalue()


def _text(v) -> str:
    if v is None:
        return ""
    if isinstance(v, bool):
        return "TRUE" if v else "FALSE"
    if isinstance(v, datetime):
        return v.date().isoformat() if v.time() == datetime.min.time() else v.isoformat(sep=" ")
    if isinstance(v, date):
        return v.isoformat()
    if isinstance(v, float):
        return str(int(v)) if v.is_integer() and abs(v) < 1e15 else repr(v)
    return str(v).strip()


def _sheet_csv(ws) -> bytes:
    rows = [[_text(v) for v in r] for r in ws.iter_rows(values_only=True)]
    while rows and not any(rows[-1]):
        rows.pop()
    if not rows:
        raise service.DataError(f"The sheet '{ws.title}' is empty.")
    width = max(i + 1 for i, h in enumerate(rows[0]) if h) if any(rows[0]) else 0
    buf = io.StringIO()
    w = csv.writer(buf, lineterminator="\n")
    for r in rows:
        if any(r):
            w.writerow((r + [""] * width)[:width])
    return buf.getvalue().encode()


def _open(raw: bytes):
    from openpyxl import load_workbook
    try:
        return load_workbook(io.BytesIO(raw), read_only=True, data_only=True)
    except Exception as e:  # noqa: BLE001
        raise service.DataError(f"This doesn't look like an Excel workbook (.xlsx) that can be read ({type(e).__name__}).") from e


def is_xlsx(filename: str) -> bool:
    return filename.lower().endswith((".xlsx", ".xlsm"))


def table_csv(raw: bytes, table: str, label: str = "") -> bytes:
    """The sheet for one table: named after the table (or its label), else the only sheet, else the first one."""
    wb = _open(raw)
    names = [s for s in wb.sheetnames if s.lower() != "about"]
    pick = next((s for s in names if s.lower() in {table.lower(), label.lower()[:SHEET_MAX]}), None) or (names[0] if names else None)
    if pick is None:
        raise service.DataError("The workbook has no sheets.")
    return _sheet_csv(wb[pick])


def workbook_tables(raw: bytes, known: set[str]) -> dict[str, bytes]:
    """Every sheet named after a known table, as CSV text (a 'Download everything' workbook loads back in)."""
    wb = _open(raw)
    out = {s: _sheet_csv(wb[s]) for s in wb.sheetnames if s in known}
    if not out:
        raise service.DataError("No sheet in this workbook is named after a table. Start from 'Download everything'.")
    return out
