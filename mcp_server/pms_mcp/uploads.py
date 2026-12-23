"""Files people attach in the website's chat: spreadsheets, documents and presentations (Microsoft
Office, LibreOffice, Apple iWork, and the copies the agent makes of Google files), PDF, pictures,
CSV and text.

The agent service saves them under `uploads/` in the directory it shares with this server (the
artifacts directory); the tools here read them, and fill an uploaded workbook with query results so
a report keeps the layout the user asked for. .xlsx, .docx, .pptx and PDF are read directly; the
other office formats are converted to them first (convert.py), once per file: the converted copy is
kept beside the upload and goes away with it.
"""

import csv
import io
import json
import os
import re
import secrets
import time
import zipfile
from copy import copy
from dataclasses import dataclass, replace
from pathlib import Path
from typing import Any

from pydantic import BaseModel, Field

from .convert import IWORK, convert, iwork_preview, iwork_text, numbers_to_xlsx
from .datasets import Dataset
from .documents import DocError, get_dataset, neutralize_formula
from .formats import to_date
from .images import Picture, pdf_pages, picture

FILE_ID = re.compile(r"^[0-9a-f]{32}$")
TTL_SECONDS = 24 * 3600
# Each kind's formats: the ones read directly, then the ones converted to the first of them.
SPREADSHEETS = ("xlsx", "xlsm", "xltx")
DOCUMENTS = ("docx",)
SLIDES = ("pptx", "pptm")
CONVERTED = {
    **dict.fromkeys(("xls", "xlsb", "ods", "ots", "numbers"), "xlsx"),
    **dict.fromkeys(("doc", "docm", "dotx", "odt", "ott", "rtf", "pages"), "docx"),
    **dict.fromkeys(("ppt", "pps", "ppsx", "potx", "odp", "otp", "key"), "pptx"),
}
PICTURES = ("png", "jpg", "jpeg", "jfif", "gif", "webp", "bmp", "tif", "tiff", "heic", "heif", "avif", "svg",
            "ico", "jp2", "psd")
TEXT = ("txt", "csv", "tsv")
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


def _kept(upload: Upload, ext: str, make) -> Upload:
    """The upload as `ext`: the copy beside it, made with make() the first time."""
    path = upload.path.with_name(f"{upload.file_id}.{ext}")
    if not path.is_file():
        data = make()
        partial = path.with_name(f"{path.name}.{secrets.token_hex(4)}")
        partial.write_bytes(data)
        os.replace(partial, path)
    return replace(upload, ext=ext, path=path)


def _real_ext(upload: Upload) -> str:
    """What the file is. Many systems export "Excel" or "Word" files that are really a web page,
    a CSV or a newer format under the old extension; Office opens them, so they are read here too."""
    if upload.ext not in ("xls", "doc", "ppt"):
        return upload.ext
    with upload.path.open("rb") as f:
        start = f.read(4096)
    if start.startswith(b"PK"):
        try:
            names = zipfile.ZipFile(upload.path).namelist()
        except zipfile.BadZipFile:
            return upload.ext
        folder = next((n.split("/")[0] for n in names if n.startswith(("xl/", "word/", "ppt/"))), None)
        return {"xl": "xlsx", "word": "docx", "ppt": "pptx"}.get(folder, upload.ext)
    if start.startswith(b"{\\rtf"):
        return "rtf"
    if start.startswith(b"\xd0\xcf\x11\xe0") or b"\x00" in start:
        return upload.ext
    text = start.lstrip(b"\xef\xbb\xbf \t\r\n").lower()
    if text.startswith(b"<?xml") and b"<html" not in text:
        return upload.ext  # Office 2003 XML, which LibreOffice knows by its content
    if text.startswith(b"<"):
        return "html"
    return "csv" if upload.ext == "xls" else "txt"


def readable(upload: Upload) -> Upload:
    """The upload in a format read here: itself, or its converted copy."""
    ext = _real_ext(upload)
    if ext != upload.ext and ext not in CONVERTED and ext != "html":
        return replace(upload, ext=ext)
    to = CONVERTED.get(upload.ext)
    if to is None:
        return upload

    def make() -> bytes:
        data = upload.path.read_bytes()
        if ext == "html":
            page = {"xlsx": "HTML (StarCalc)", "docx": "HTML (StarWriter)"}.get(to)
            return convert(data, "html", to, upload.filename, infilter=page)
        return (ext == "numbers" and numbers_to_xlsx(data)) or convert(data, ext, to, upload.filename)

    return _kept(upload, to, make)


def as_pdf(upload: Upload) -> Upload:
    """The upload as a PDF, to look at its pages. An older iWork document has its own inside."""
    if upload.ext == "pdf":
        return upload

    def make() -> bytes:
        data = upload.path.read_bytes()
        if upload.ext in IWORK and (own := iwork_preview(data, "QuickLook/Preview.pdf")):
            return own
        ext = _real_ext(upload)
        return convert(data, ext, "pdf", upload.filename, infilter="HTML (StarCalc)" if (
            ext == "html" and upload.ext == "xls") else None)

    return _kept(upload, "pdf", make)


def _load_workbook(upload: Upload, values: bool = False):
    from openpyxl import load_workbook

    try:
        wb = load_workbook(io.BytesIO(upload.path.read_bytes()), data_only=values)  # macros in a .xlsm are dropped
    except Exception as e:
        raise DocError(f"{upload.filename} could not be opened as a spreadsheet ({type(e).__name__}). "
                       "It may be damaged or password-protected; ask for a .xlsx without a password.") from None
    wb.template = False  # a copy of an .xltx is saved as an ordinary workbook
    return wb


def _sheet(wb, name: str | None):
    if name is None:
        return wb.active or wb.worksheets[0]
    for ws in wb.worksheets:
        if ws.title == name or ws.title.strip().lower() == name.strip().lower():
            return ws
    raise DocError(f"No sheet named {name!r}. Sheets: {[ws.title for ws in wb.worksheets]}")


def read_workbook(upload: Upload, sheet: str | None, start_row: int, max_rows: int) -> dict[str, Any]:
    """The layout of a workbook: per sheet, the non-empty cells by row (formulas as written, e.g.
    "=SUM(B4:B9)", with their last results apart), merged ranges and number formats, so a report
    can be laid out the same way."""
    wb = _load_workbook(upload)
    computed = None  # the same workbook with results in place of formulas, if it has formulas
    sheets = [_sheet(wb, sheet)] if sheet else wb.worksheets
    out = []
    for ws in sheets:
        if not hasattr(ws, "iter_rows"):  # a chart sheet
            continue
        rows, formats, more = [], {}, False
        for row in ws.iter_rows(min_row=start_row):
            # An array formula is an object with its text (Google Sheets writes many).
            cells = {c.coordinate: _clip(getattr(c.value, "text", c.value))
                     for c in row if c.value is not None and c.coordinate}
            if not cells:
                continue
            if len(rows) >= max_rows:
                more = True
                break
            rows.append({"row": row[0].row, "cells": cells})
            formulas = [c.coordinate for c in row if c.data_type == "f"]
            if formulas:
                computed = computed or _load_workbook(upload, values=True)
                results = {at: _clip(computed[ws.title][at].value) for at in formulas}
                if results := {at: v for at, v in results.items() if v is not None}:
                    rows[-1]["results"] = results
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
    if data.startswith((b"\xff\xfe", b"\xfe\xff")):  # "Unicode text" from Windows programs
        return data.decode("utf-16", errors="replace")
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


def pdf_text(upload: Upload) -> tuple[str, int, list[int]]:
    """A PDF's text, its number of pages, and the pages with no text (scans, pictures)."""
    from pypdf import PdfReader

    try:
        reader = PdfReader(str(upload.path))
        pages = [(page.extract_text() or "").strip() for page in reader.pages]
    except Exception as e:
        raise DocError(f"{upload.filename} could not be read as a PDF ({type(e).__name__}); it may be "
                       "damaged or password-protected.") from None
    text = "\n\n".join(f"--- page {i} ---\n{t}" for i, t in enumerate(pages, start=1) if t)
    return text, len(pages), [i for i, t in enumerate(pages, start=1) if not t]


def docx_text(upload: Upload) -> tuple[str, bool]:
    """A Word document's text, and whether it has a table with nothing in it."""
    from docx import Document

    try:
        doc = Document(str(upload.path))
    except Exception as e:
        raise DocError(f"{upload.filename} could not be opened as a Word document ({type(e).__name__}). It may "
                       "be damaged or password-protected.") from None
    parts, empty_table = [], False
    for block in doc.iter_inner_content():
        if hasattr(block, "rows"):  # a table
            rows = [" | ".join(c.text.strip() for c in row.cells) for row in block.rows]
            empty_table |= not any(row.strip(" |") for row in rows)
            parts.extend([*rows, ""])
        elif block.text.strip():
            style = (block.style.name if block.style is not None else "") or ""
            parts.append(("# " if style.startswith(("Heading", "Title")) else "") + block.text.strip())
    return "\n".join(parts), empty_table


def _shape_text(shape) -> tuple[list[str], bool]:
    """The lines of a slide's shape (text, a table's rows, a chart's data), and whether it is a
    table with nothing in it."""
    if hasattr(shape, "shapes"):  # a group
        found = [_shape_text(s) for s in shape.shapes]
        return [line for lines, _ in found for line in lines], any(empty for _, empty in found)
    if getattr(shape, "has_table", False):
        rows = [" | ".join(c.text.strip() for c in row.cells) for row in shape.table.rows]
        return rows, not any(row.strip(" |") for row in rows)
    if getattr(shape, "has_chart", False):
        lines = ["[chart]"]
        for plot in shape.chart.plots:
            lines.append(" | ".join(["", *(str(c) for c in plot.categories)]))
            lines += [" | ".join([str(s.name), *("" if v is None else str(v) for v in s.values)]) for s in plot.series]
        return lines, False
    if getattr(shape, "has_text_frame", False) and shape.text_frame.text.strip():
        return [shape.text_frame.text.replace("\x0b", "\n").strip()], False
    return [], False


def pptx_text(upload: Upload) -> tuple[str, int, bool]:
    """A presentation's text slide by slide (with tables, chart data and speaker notes), its number
    of slides, and whether it has a table with nothing in it."""
    from pptx import Presentation

    try:
        slides = list(Presentation(str(upload.path)).slides)
    except Exception as e:
        raise DocError(f"{upload.filename} could not be opened as a presentation ({type(e).__name__}). It may "
                       "be damaged or password-protected.") from None
    parts, empty_table, words = [], False, False
    for i, slide in enumerate(slides, start=1):
        lines = []
        for shape in slide.shapes:
            try:
                found, empty = _shape_text(shape)
            except Exception:  # noqa: BLE001 - e.g. a chart without its data; the rest is still read
                continue
            lines += found
            empty_table |= empty
        if slide.has_notes_slide and (frame := slide.notes_slide.notes_text_frame) is not None and frame.text.strip():
            lines.append(f"Notes: {frame.text.strip()}")
        words |= bool(lines)
        parts.append("\n".join([f"--- slide {i} ---", *lines]))
    return "\n\n".join(parts) if words else "", len(slides), empty_table


def _show_pages(upload: Upload, start_page: int) -> tuple[dict[str, Any], list[Picture]]:
    pictures, pages = pdf_pages(as_pdf(upload).path.read_bytes(), upload.filename, start_page)
    if not pictures:
        raise DocError(f"{upload.filename} has {pages} pages; there is no page {start_page}.")
    last = start_page + len(pictures) - 1
    result = {"kind": "pages", "pages": pages, "shown": f"Pages {start_page} to {last}, as pictures."}
    if last < pages:
        result["more"] = f"Pass start_page={last + 1} to see the next ones."
    return result, pictures


def _read_document(upload: Upload, start_char: int, start_page: int) -> tuple[dict[str, Any], list[Picture]]:
    """A PDF, text document or presentation: its text, or pictures of its pages if it has none."""
    extra: dict[str, Any] = {}
    pictures: list[Picture] = []
    if upload.ext == "pdf":
        text, extra["pages"], blank = pdf_text(upload)
        if text and blank:
            extra["pages_without_text"] = blank[:50]
    else:
        iwork = upload.path.read_bytes() if upload.ext in IWORK else b""
        words, text, empty_table = iwork_text(iwork) if iwork else "", "", False
        try:
            file = readable(upload)
            if file.ext in SLIDES:
                text, extra["slides"], empty_table = pptx_text(file)
            else:
                text, empty_table = docx_text(file)
        except DocError:
            if iwork and iwork_preview(iwork, "QuickLook/Preview.pdf"):
                text, extra["pages"], _ = pdf_text(as_pdf(upload))
            elif upload.ext in ("odt", "ott"):
                # LibreOffice 26.8 can't write one with a linked object as .docx (it stops, as
                # active content is off), but it can as a PDF.
                text, extra["pages"], _ = pdf_text(as_pdf(upload))
            elif not words:
                raise
        if iwork and (empty_table or len(text) < len(words) / 2):
            # LibreOffice doesn't know everything about the iWork version that saved this.
            text = words if len(text) < len(words) / 2 else text
            extra["note"] = ("Not everything in this Apple file could be read (tables may be missing or empty). "
                             "If something is missing, ask for it exported as PDF, Word, Excel or PowerPoint.")
            if first := iwork_preview(iwork, "preview.jpg"):
                pictures, _, _ = picture(first, upload.filename)
                extra["note"] += " The picture is its first page."
    if not text:
        return _show_pages(upload, start_page)
    return _text_result(text, start_char, **extra), pictures


def read_upload(upload: Upload, sheet: str | None = None, start_row: int = 1, max_rows: int = 150,
                start_char: int = 0, as_pages: bool = False,
                start_page: int = 1) -> tuple[dict[str, Any], list[Picture]]:
    """What the file says, and the pictures to look at (an image, or pages without text)."""
    head = {"file_id": upload.file_id, "filename": upload.filename}
    start_page, start_char = max(1, start_page), max(0, start_char)
    if upload.ext in PICTURES:
        pictures, pages, size = picture(upload.path.read_bytes(), upload.filename, start_page)
        if not pictures:
            raise DocError(f"{upload.filename} has {pages} pages; there is no page {start_page}.")
        result = {**head, "kind": "image", "size": size}
        if pages > 1:
            last = start_page + len(pictures) - 1
            result |= {"pages": pages, "shown": f"Pages {start_page} to {last}."}
            if last < pages:
                result["more"] = f"Pass start_page={last + 1} to see the next ones."
        return result, pictures
    kind = CONVERTED.get(upload.ext, upload.ext)
    if as_pages and kind not in TEXT:
        result, pictures = _show_pages(upload, start_page)
        return {**head, **result}, pictures
    if kind == "pdf" or kind in DOCUMENTS or kind in SLIDES:
        if _real_ext(upload) not in TEXT:
            result, pictures = _read_document(upload, start_char, start_page)
            return {**head, **result}, pictures
    file = readable(upload)
    if file.ext in SPREADSHEETS:
        return {**head, **read_workbook(file, sheet, max(1, start_row), max(1, min(max_rows, MAX_SHEET_ROWS)))}, []
    text = _decode(file.path.read_bytes())
    if file.ext in ("csv", "tsv"):
        try:
            dialect = csv.Sniffer().sniff(text[:8000], delimiters=",;\t|")
            delimiter = dialect.delimiter
        except csv.Error:
            delimiter = "\t" if upload.ext == "tsv" else ","
        return {**head, **_text_result(text, start_char, delimiter=delimiter, lines=text.count("\n") + 1)}, []
    return {**head, **_text_result(text, start_char)}, []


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

    upload = readable(upload) if CONVERTED.get(upload.ext) == "xlsx" else upload
    if upload.ext not in SPREADSHEETS:
        raise DocError(f"{upload.filename} is not a workbook (Excel, LibreOffice, Numbers or Google Sheets). Read it "
                       "with read_uploaded_file and build the report with make_spreadsheet or make_report instead.")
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
