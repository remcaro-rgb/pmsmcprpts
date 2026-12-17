"""Attached files: reading them and filling an uploaded Excel workbook from datasets."""

import io
import json
import os
import time

import pytest
from mcp.client import Client
from openpyxl import Workbook, load_workbook
from openpyxl.styles import Font

from pms_mcp.artifacts import ArtifactStore
from pms_mcp.server import build_server
from pms_mcp.uploads import UploadStore

DSN = os.environ.get("PMS_TEST_DATABASE_URL")
needs_db = pytest.mark.skipif(not DSN, reason="PMS_TEST_DATABASE_URL not set")

BY_HOTEL = """SELECT hotel_code, sum(rooms_sold) AS rooms_sold, sum(room_revenue) AS room_revenue,
                     min(stay_date) AS first_day
              FROM v_daily_kpis WHERE stay_date BETWEEN '2026-01-01' AND '2026-01-31'
              GROUP BY 1 ORDER BY 1"""


@pytest.fixture
def anyio_backend():
    return "asyncio"


def put(root, name: str, data: bytes, owner: str = "", file_id: str = "a" * 32, age: float = 0) -> str:
    """Saves a file the way the agent service does."""
    folder = root / "uploads"
    folder.mkdir(exist_ok=True)
    (folder / file_id).write_bytes(data)
    (folder / f"{file_id}.json").write_text(json.dumps({
        "file_id": file_id, "filename": name, "ext": name.rsplit(".", 1)[-1].lower(), "size": len(data),
        "owner": owner, "created": time.time() - age}))
    return file_id


def template() -> bytes:
    wb = Workbook()
    ws = wb.active
    ws.title = "Monthly"
    ws["A1"] = "Monthly report"
    ws.merge_cells("A1:D1")
    ws["A2"] = "Period:"
    ws.append(["Hotel", "Rooms sold", "Room revenue", "ADR"])
    for c in ws[3]:
        c.font = Font(bold=True)
    ws.append(["XXX", 1, 100.0, "=C4/B4"])
    ws["C4"].number_format = '#,##0.00 "EUR"'
    ws["C4"].font = Font(italic=True)
    ws["A8"] = "Total"
    ws["C8"] = "=SUM(C4:C7)"
    wb.create_sheet("Notes")["A1"] = "Keep me"
    buf = io.BytesIO()
    wb.save(buf)
    return buf.getvalue()


@pytest.fixture
async def ctx(tmp_path):
    async with Client(build_server(DSN or "postgresql://unused", artifacts_dir=str(tmp_path))) as c:
        yield c, tmp_path


async def call(client, tool, **args):
    r = await client.call_tool(tool, args)
    assert not r.is_error, r.content[0].text
    return r


async def error(client, tool, **args) -> str:
    r = await client.call_tool(tool, args)
    assert r.is_error
    return r.content[0].text


def test_store_checks_owner_and_age(tmp_path):
    store = UploadStore(tmp_path)
    put(tmp_path, "a.csv", b"x", owner="ana@example.com")
    assert store.get("a" * 32, "ana@example.com").filename == "a.csv"
    for file_id, user in (("a" * 32, "luis@example.com"), ("b" * 32, "ana@example.com"),
                          ("../" + "a" * 32, "ana@example.com")):
        with pytest.raises(KeyError):
            store.get(file_id, user)
    put(tmp_path, "old.csv", b"x", file_id="c" * 32, age=25 * 3600)
    with pytest.raises(KeyError):
        store.get("c" * 32, "anyone")


@pytest.mark.anyio
async def test_read_workbook_layout(ctx):
    client, root = ctx
    fid = put(root, "Monthly template.xlsx", template())
    r = await call(client, "read_uploaded_file", file_id=fid)
    assert r.structured_content == {"file_id": fid, "filename": "Monthly template.xlsx", "kind": "spreadsheet",
                                    "sheet_names": ["Monthly", "Notes"]}
    seen = json.loads(r.content[0].text)
    monthly = seen["sheets"][0]
    assert monthly["merged"] == ["A1:D1"]
    rows = {row["row"]: row["cells"] for row in monthly["rows"]}
    assert rows[3] == {"A3": "Hotel", "B3": "Rooms sold", "C3": "Room revenue", "D3": "ADR"}
    assert rows[4]["D4"] == "=C4/B4" and rows[8]["C8"] == "=SUM(C4:C7)"
    assert monthly["number_formats"] == {'#,##0.00 "EUR"': ["C4"]}
    one = json.loads((await call(client, "read_uploaded_file", file_id=fid, sheet="notes")).content[0].text)
    assert [s["name"] for s in one["sheets"]] == ["Notes"]
    assert "No sheet named" in await error(client, "read_uploaded_file", file_id=fid, sheet="Nope")
    assert "No attached file" in await error(client, "read_uploaded_file", file_id="f" * 32)


@pytest.mark.anyio
async def test_read_text_files(ctx, tmp_path):
    client, root = ctx
    fid = put(root, "budget.csv", "hotel;presupuesto\nLIS;1.000\nOPO;2.000\n".encode("cp1252"))
    seen = json.loads((await call(client, "read_uploaded_file", file_id=fid)).content[0].text)
    assert seen["delimiter"] == ";" and seen["lines"] == 4 and "LIS;1.000" in seen["text"]

    long = put(root, "notes.txt", ("x" * 50_000).encode(), file_id="b" * 32)
    seen = json.loads((await call(client, "read_uploaded_file", file_id=long)).content[0].text)
    assert len(seen["text"]) == 40_000 and "start_char=40000" in seen["more"]

    from docx import Document
    doc = Document()
    doc.add_heading("Weekly report", 1)
    doc.add_paragraph("Occupancy by hotel")
    table = doc.add_table(rows=1, cols=2)
    table.rows[0].cells[0].text, table.rows[0].cells[1].text = "Hotel", "Occupancy"
    buf = io.BytesIO()
    doc.save(buf)
    word = put(root, "weekly.docx", buf.getvalue(), file_id="c" * 32)
    text = json.loads((await call(client, "read_uploaded_file", file_id=word)).content[0].text)["text"]
    assert text.splitlines()[:3] == ["# Weekly report", "Occupancy by hotel", "Hotel | Occupancy"]

    from reportlab.pdfgen import canvas
    buf = io.BytesIO()
    pdf = canvas.Canvas(buf)
    pdf.drawString(72, 720, "Revenue report layout")
    pdf.save()
    fid = put(root, "layout.pdf", buf.getvalue(), file_id="d" * 32)
    seen = json.loads((await call(client, "read_uploaded_file", file_id=fid)).content[0].text)
    assert seen["pages"] == 1 and "Revenue report layout" in seen["text"]
    bad = put(root, "broken.xlsx", b"not a workbook", file_id="e" * 32)
    assert "could not be opened" in await error(client, "read_uploaded_file", file_id=bad)


@needs_db
@pytest.mark.anyio
async def test_fill_spreadsheet_keeps_the_layout(ctx):
    client, root = ctx
    fid = put(root, "Monthly template.xlsx", template())
    ds = (await call(client, "run_sql", query=BY_HOTEL)).structured_content
    r = await call(client, "fill_spreadsheet", file_id=fid, writes=[
        {"cell": "b2", "text": "January 2026"},
        {"cell": "A4", "dataset_id": ds["dataset_id"], "columns": ["hotel_code", "rooms_sold", "room_revenue"]},
        {"sheet": "Notes", "cell": "A3", "dataset_id": ds["dataset_id"], "columns": ["hotel_code", "first_day"],
         "header": True, "transpose": True, "max_rows": 2},
    ])
    out = r.structured_content
    assert out["file"]["filename"] == "Monthly template.xlsx" and out["cells_written"] == 1 + 9 + 6
    wb = load_workbook(io.BytesIO(ArtifactStore(root).read(out["file"]["file_id"])))
    ws = wb["Monthly"]
    assert ws["A1"].value == "Monthly report" and ws["B2"].value == "January 2026"
    assert [ws.cell(r, 1).value for r in (4, 5, 6)] == [row[0] for row in ds["rows"]]
    assert [ws.cell(r, 3).value for r in (4, 5, 6)] == [row[2] for row in ds["rows"]]
    assert isinstance(ws["B4"].value, int) and isinstance(ws["C4"].value, float)
    # Formulas stay, and rows past the template's one sample row take its formatting.
    assert ws["D4"].value == "=C4/B4" and ws["C8"].value == "=SUM(C4:C7)"
    assert ws["C6"].number_format == '#,##0.00 "EUR"' and ws["C6"].font.italic
    notes = wb["Notes"]
    assert notes["A1"].value == "Keep me" and [c.value for c in notes[3]] == ["hotel_code", "BCN", "LIS"]
    assert notes["B4"].value.date().isoformat() == "2026-01-01"
    # The uploaded file itself is untouched.
    assert load_workbook(io.BytesIO((root / "uploads" / fid).read_bytes()))["Monthly"]["A4"].value == "XXX"

    writes = [{"cell": "B1", "dataset_id": ds["dataset_id"]}]
    assert "merged range A1:D1" in await error(client, "fill_spreadsheet", file_id=fid, writes=writes)
    assert "not in dataset" in await error(client, "fill_spreadsheet", file_id=fid, writes=[
        {"cell": "A4", "dataset_id": ds["dataset_id"], "columns": ["nope"]}])
    assert "either text or dataset_id" in await error(client, "fill_spreadsheet", file_id=fid, writes=[{"cell": "A4"}])
    assert "single cell" in await error(client, "fill_spreadsheet", file_id=fid, writes=[{"cell": "A4:B5", "text": "x"}])
    csv = put(root, "t.csv", b"a,b\n", file_id="b" * 32)
    assert "not an Excel workbook" in await error(client, "fill_spreadsheet", file_id=csv, writes=[{"cell": "A1", "text": "x"}])


def test_store_trusts_the_agent_when_callers_are_not_identified(tmp_path):
    put(tmp_path, "a.csv", b"x", owner="ana@example.com")
    assert UploadStore(tmp_path).get("a" * 32, None).filename == "a.csv"
