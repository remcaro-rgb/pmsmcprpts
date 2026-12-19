"""Files people attach in the website's chat (Excel, CSV, PDF, Word, text).

The agent service saves them under `uploads/` in the directory it shares with this server (the
artifacts directory); the tools here read them, and fill an uploaded Excel workbook with query
results so a report keeps the layout the user asked for.
"""

import csv
import io
import json
import re
import time
from copy import copy
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from pydantic import BaseModel, Field

from .datasets import Dataset
from .documents import DocError, get_dataset, neutralize_formula
from .formats import to_date

FILE_ID = re.compile(r"^[0-9a-f]{32}$")
TTL_SECONDS = 24 * 3600
SPREADSHEETS = ("xlsx", "xlsm")
MAX_TEXT_CHARS = 40_000
MAX_SHEET_ROWS = 400
MAX_CELL_CHARS = 200
MAX_WRITE_CELLS = 200_000
CELL = re.compile(r"^\$?([A-Za-z]{1,3})\$?([0-9]{1,7})$")


@dataclass
class Upload:
    file_id: str
    filename: str
    ext: str
    size: int
    owner: str  # the website user who attached it; "" when the website has no sign-in
    path: Path


class UploadStore:
    def __init__(self, artifacts_dir: str | Path):
        self.dir = Path(artifacts_dir) / "uploads"

    def get(self, file_id: str, user: str | None) -> Upload:
        """The upload, if this user attached it. Raises KeyError otherwise. `user` is None when
        the server doesn't identify its callers (no sign-in or service token): the agent, which
        checked that the file is the asker's before naming it, is then the only caller."""
        meta_path = self.dir / f"{file_id}.json"
        if not FILE_ID.match(file_id or "") or not meta_path.is_file() or not (self.dir / file_id).is_file():
            raise KeyError(file_id)
        meta = json.loads(meta_path.read_text())
        if meta.get("created", 0) < time.time() - TTL_SECONDS:
            raise KeyError(file_id)
        if user is not None and meta.get("owner") and meta["owner"] != user:
            raise KeyError(file_id)
        return Upload(file_id, meta["filename"], meta["ext"], meta["size"], meta.get("owner", ""), self.dir / file_id)


# ---------- reading ----------

def _clip(value: Any) -> Any:
    if isinstance(value, str) and len(value) > MAX_CELL_CHARS:
        return value[:MAX_CELL_CHARS] + "…"
    return value


def _load_workbook(upload: Upload):
    from openpyxl import load_workbook

    try:
        return load_workbook(io.BytesIO(upload.path.read_bytes()))  # macros in a .xlsm are dropped
    except Exception as e:
        raise DocError(f"{upload.filename} could not be opened as an Excel workbook ({type(e).__name__}). "
                       "It may be damaged, password-protected or an old .xls file; ask for a .xlsx.") from None


def _sheet(wb, name: str | None):
    if name is None:
        return wb.active or wb.worksheets[0]
    for ws in wb.worksheets:
        if ws.title == name or ws.title.strip().lower() == name.strip().lower():
            return ws
    raise DocError(f"No sheet named {name!r}. Sheets: {[ws.title for ws in wb.worksheets]}")


def read_workbook(upload: Upload, sheet: str | None, start_row: int, max_rows: int) -> dict[str, Any]:
    """The layout of a workbook: per sheet, the non-empty cells by row (formulas as written, e.g.
    "=SUM(B4:B9)"), merged ranges and number formats, so a report can be laid out the same way."""
    wb = _load_workbook(upload)
    sheets = [_sheet(wb, sheet)] if sheet else wb.worksheets
    out = []
    for ws in sheets:
        if not hasattr(ws, "iter_rows"):  # a chart sheet
            continue
        rows, formats, more = [], {}, False
        for row in ws.iter_rows(min_row=start_row):
            cells = {c.coordinate: _clip(c.value) for c in row if c.value is not None and c.coordinate}
            if not cells:
                continue
            if len(rows) >= max_rows:
                more = True
                break
            rows.append({"row": row[0].row, "cells": cells})
            for c in row:
                if c.value is not None and c.number_format and c.number_format != "General":
                    formats.setdefault(c.number_format, []).append(c.coordinate)
        info: dict[str, Any] = {"name": ws.title, "used_range": ws.dimensions, "rows": rows}
        if ws.merged_cells.ranges:
            info["merged"] = [str(r) for r in ws.merged_cells.ranges][:200]
        if formats:
            info["number_formats"] = {f: (cells[:6] + ["…"] if len(cells) > 6 else cells)
                                      for f, cells in list(formats.items())[:20]}
        if ws.freeze_panes:
            info["frozen_at"] = ws.freeze_panes
        if more:
            info["more_rows"] = f"Only {max_rows} rows from row {start_row} are shown; pass start_row to read on."
        out.append(info)
    return {"kind": "spreadsheet", "sheet_names": [ws.title for ws in wb.worksheets], "sheets": out}


def _decode(data: bytes) -> str:
    for encoding in ("utf-8-sig", "cp1252"):
        try:
            return data.decode(encoding)
        except UnicodeDecodeError:
            continue
    return data.decode("latin-1")


def _text_result(text: str, start: int, **extra: Any) -> dict[str, Any]:
    part = text[start:start + MAX_TEXT_CHARS]
    result = {"kind": "text", **extra, "total_chars": len(text), "text": part}
    if start + len(part) < len(text):
        result["more"] = f"Text continues; pass start_char={start + len(part)} to read on."
    return result


def read_pdf(upload: Upload) -> tuple[str, int]:
    from pypdf import PdfReader

    try:
        reader = PdfReader(str(upload.path))
        pages = [(page.extract_text() or "").strip() for page in reader.pages]
    except Exception as e:
        raise DocError(f"{upload.filename} could not be read as a PDF ({type(e).__name__}); it may be "
                       "damaged or password-protected.") from None
    text = "\n\n".join(f"--- page {i} ---\n{t}" for i, t in enumerate(pages, start=1) if t)
    if not text:
        raise DocError(f"{upload.filename} has no text that can be read (it looks like scanned pages). "
                       "Ask for the original file or a PDF with selectable text.")
    return text, len(pages)


def read_docx(upload: Upload) -> str:
    from docx import Document

    try:
        doc = Document(str(upload.path))
    except Exception as e:
        raise DocError(f"{upload.filename} could not be opened as a Word document ({type(e).__name__}).") from None
    parts = []
    for block in doc.iter_inner_content():
        if hasattr(block, "rows"):  # a table
            parts.extend(" | ".join(c.text.strip() for c in row.cells) for row in block.rows)
            parts.append("")
        elif block.text.strip():
            style = (block.style.name if block.style is not None else "") or ""
            parts.append(("# " if style.startswith(("Heading", "Title")) else "") + block.text.strip())
    return "\n".join(parts)


def read_upload(upload: Upload, sheet: str | None = None, start_row: int = 1, max_rows: int = 150,
                start_char: int = 0) -> dict[str, Any]:
    head = {"file_id": upload.file_id, "filename": upload.filename}
    if upload.ext in SPREADSHEETS:
        return {**head, **read_workbook(upload, sheet, max(1, start_row), max(1, min(max_rows, MAX_SHEET_ROWS)))}
    start_char = max(0, start_char)
    if upload.ext == "pdf":
        text, pages = read_pdf(upload)
        return {**head, **_text_result(text, start_char, pages=pages)}
    if upload.ext == "docx":
        return {**head, **_text_result(read_docx(upload), start_char)}
    text = _decode(upload.path.read_bytes())
    if upload.ext in ("csv", "tsv"):
        try:
            dialect = csv.Sniffer().sniff(text[:8000], delimiters=",;\t|")
            delimiter = dialect.delimiter
        except csv.Error:
            delimiter = "\t" if upload.ext == "tsv" else ","
        return {**head, **_text_result(text, start_char, delimiter=delimiter, lines=text.count("\n") + 1)}
    return {**head, **_text_result(text, start_char)}


# ---------- filling a workbook ----------

class CellWrite(BaseModel):
    sheet: str | None = Field(None, description="Sheet name. Default: the workbook's first (active) sheet.")
    cell: str = Field(description="Top-left cell to write at, e.g. 'B5'.")
    text: str | None = Field(
        None, description="A label to put in the cell: a title, hotel name, period or date "
                          "(e.g. 'October 2026'). Not for figures; those come from a dataset.")
    dataset_id: str | None = Field(None, description="Write values from this dataset, starting at `cell`.")
    columns: list[str] | None = Field(
        None, description="Dataset columns to write, left to right in this order. Default: all.")
    first_row: int = Field(0, ge=0, description="0-based dataset row to start from.")
    max_rows: int | None = Field(None, ge=1, description="Rows to write. Default: all from first_row.")
    header: bool = Field(False, description="Also write the column names as a first row "
                                            "(usually false: the template has its own headings).")
    transpose: bool = Field(
        False, description="Write each dataset row as a column, for layouts with periods or hotels "
                           "across the top: the first selected column runs down from `cell`.")


def _excel_value(value: Any, type_: str) -> Any:
    if value is None or isinstance(value, (bool, int, float)):
        return value
    if isinstance(value, str):
        parsed = to_date(value) if type_ == "date" else None
        return parsed if parsed is not None else neutralize_formula(value)
    return neutralize_formula(str(value))


def _block(ds: Dataset, write: CellWrite) -> list[list[Any]]:
    names = [c["name"] for c in ds.columns]
    columns = write.columns or names
    missing = [c for c in columns if c not in names]
    if missing:
        raise DocError(f"Columns {missing} are not in dataset {ds.id}. Columns: {names}")
    idx = [names.index(c) for c in columns]
    types = [ds.columns[i].get("type", "") for i in idx]
    rows = ds.rows[write.first_row:write.first_row + write.max_rows if write.max_rows else None]
    if not rows:
        raise DocError(f"Dataset {ds.id} has {len(ds.rows)} rows; nothing to write from row {write.first_row}.")
    block = [[_excel_value(r[i], t) for i, t in zip(idx, types)] for r in rows]
    if write.header:
        block.insert(0, [neutralize_formula(c) for c in columns])
    return [list(col) for col in zip(*block)] if write.transpose else block


def _style_source(ws, row: int, col: int, first_row: int, first_col: int, transpose: bool):
    """A cell written past the template's formatted area takes the look of the block's first
    row (or column, when the data runs across)."""
    source = ws.cell(row, first_col) if transpose else ws.cell(first_row, col)
    return source if source.has_style else None


def fill_workbook(store, upload: Upload, writes: list[CellWrite]) -> tuple[bytes, dict[str, Any]]:
    """A copy of the uploaded workbook with text and dataset values written into it. Everything
    else (formatting, formulas, other sheets) is kept."""
    from openpyxl.cell.cell import MergedCell
    from openpyxl.utils import column_index_from_string

    if upload.ext not in SPREADSHEETS:
        raise DocError(f"{upload.filename} is not an Excel workbook (.xlsx). Read it with read_uploaded_file "
                       "and build the report with make_spreadsheet or make_report instead.")
    if not writes:
        raise DocError("Provide at least one write.")
    wb = _load_workbook(upload)
    total, summary = 0, []
    for w in writes:
        ws = _sheet(wb, w.sheet)
        m = CELL.match(w.cell.strip())
        if not m:
            raise DocError(f"cell must be a single cell such as 'B5', not {w.cell!r}.")
        col0, row0 = column_index_from_string(m.group(1).upper()), int(m.group(2))
        if (w.text is None) == (w.dataset_id is None):
            raise DocError(f"Write at {w.cell}: give either text or dataset_id.")
        block = [[neutralize_formula(w.text)]] if w.text is not None else _block(get_dataset(store, w.dataset_id), w)
        total += sum(len(r) for r in block)
        if total > MAX_WRITE_CELLS:
            raise DocError(f"Too many cells to write (over {MAX_WRITE_CELLS:,}); aggregate the data more.")
        for dr, values in enumerate(block):
            for dc, value in enumerate(values):
                cell = ws.cell(row0 + dr, col0 + dc)
                if isinstance(cell, MergedCell):
                    merged = next(str(r) for r in ws.merged_cells.ranges if cell.coordinate in r)
                    raise DocError(f"{ws.title}!{cell.coordinate} is inside the merged range {merged}; "
                                   "write to its top-left cell, or to cells outside it.")
                if not cell.has_style and (dr or dc):
                    source = _style_source(ws, row0 + dr, col0 + dc, row0, col0, w.transpose)
                    if source is not None:
                        cell._style = copy(source._style)
                cell.value = value
        summary.append({"sheet": ws.title, "cell": w.cell.upper(), "rows": len(block), "columns": len(block[0])})
    buf = io.BytesIO()
    wb.save(buf)
    return buf.getvalue(), {"writes": summary, "cells_written": total}
