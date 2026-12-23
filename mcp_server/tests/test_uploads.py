"""Attached files: reading them and filling an uploaded Excel workbook from datasets."""

import base64
import http.server
import io
import json
import os
import shutil
import threading
import time
import zipfile
from pathlib import Path

import pytest
from mcp.client import Client
from openpyxl import Workbook, load_workbook
from openpyxl.styles import Font

from pms_mcp import uploads
from pms_mcp.artifacts import ArtifactStore
from pms_mcp.server import build_server
from pms_mcp.uploads import UploadStore

DSN = os.environ.get("PMS_TEST_DATABASE_URL")
needs_db = pytest.mark.skipif(not DSN, reason="PMS_TEST_DATABASE_URL not set")
needs_office = pytest.mark.skipif(not shutil.which("soffice") and not os.environ.get("PMS_REQUIRE_OFFICE"),
                                  reason="LibreOffice is not installed")
FIXTURES = Path(__file__).parent / "fixtures"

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


async def read(client, root, name: str, data: bytes, **args) -> tuple[dict, list]:
    """What the model gets for an attached file: the text's JSON and the opened pictures."""
    from PIL import Image

    for old in (root / "uploads").glob("*"):
        old.unlink()
    r = await call(client, "read_uploaded_file", file_id=put(root, name, data), **args)
    pictures = [Image.open(io.BytesIO(base64.b64decode(c.data))) for c in r.content if c.type == "image"]
    assert "text" not in r.structured_content and "sheets" not in r.structured_content
    return json.loads(r.content[0].text), pictures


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
    assert "is not a workbook" in await error(client, "fill_spreadsheet", file_id=csv, writes=[{"cell": "A1", "text": "x"}])


def test_store_trusts_the_agent_when_callers_are_not_identified(tmp_path):
    put(tmp_path, "a.csv", b"x", owner="ana@example.com")
    assert UploadStore(tmp_path).get("a" * 32, None).filename == "a.csv"


# ---------- pictures ----------

def photo(size=(3000, 1500), color="red"):
    from PIL import Image
    return Image.new("RGB", size, color)


def saved(image, format: str, **options) -> bytes:
    buf = io.BytesIO()
    image.save(buf, format, **options)
    return buf.getvalue()


@pytest.mark.anyio
@pytest.mark.parametrize("ext, format", [
    ("png", "PNG"), ("jpg", "JPEG"), ("gif", "GIF"), ("webp", "WEBP"), ("bmp", "BMP"), ("tiff", "TIFF"),
    ("heic", "HEIF"), ("avif", "AVIF"), ("jp2", "JPEG2000")])
async def test_read_images_of_any_kind(ctx, ext, format):
    from pillow_heif import register_heif_opener
    register_heif_opener()
    client, root = ctx
    seen, [image] = await read(client, root, f"photo.{ext}", saved(photo(), format))
    assert seen["kind"] == "image" and seen["size"] == "3000 x 1500"
    # Within the size the Claude API takes, as a format it takes.
    assert image.size == (2000, 1000) and image.format in ("PNG", "JPEG")
    red, green, blue = image.convert("RGB").getpixel((1000, 500))
    assert red > 240 and green < 20 and blue < 20


@pytest.mark.anyio
async def test_images_are_upright_flat_and_without_metadata(ctx):
    from PIL import Image
    client, root = ctx
    exif = Image.Exif()
    exif[0x0112], exif[0x010F] = 6, "Phone"  # turned a quarter; the camera's maker
    _, [image] = await read(client, root, "turned.jpg", saved(photo((400, 200)), "JPEG", exif=exif))
    assert image.size == (200, 400) and not image.getexif()
    _, [image] = await read(client, root, "logo.png", saved(Image.new("RGBA", (50, 50), (0, 0, 0, 0)), "PNG"))
    assert image.convert("RGB").getpixel((5, 5)) == (255, 255, 255)
    # A scan of several pages, five at a time.
    pages = saved(photo((300, 200)), "TIFF", save_all=True, append_images=[photo((300, 200), "blue")] * 6)
    seen, images = await read(client, root, "scan.tif", pages)
    assert seen["pages"] == 7 and len(images) == 5 and "start_page=6" in seen["more"]
    seen, images = await read(client, root, "scan.tif", pages, start_page=6)
    assert len(images) == 2 and "more" not in seen
    fid = put(root, "broken.png", b"\x89PNG nothing else", file_id="b" * 32)
    assert "could not be opened as a picture" in await error(client, "read_uploaded_file", file_id=fid)


@pytest.mark.anyio
async def test_svg_does_not_open_other_files(ctx):
    client, root = ctx
    (root / "secret.png").write_bytes(saved(photo((50, 50), "lime"), "PNG"))
    svg = (f'<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="100" height="50">'
           f'<rect width="100" height="50" fill="red"/><image xlink:href="{root}/secret.png" width="50" height="50"/></svg>')
    seen, [image] = await read(client, root, "logo.svg", svg.encode())
    assert seen["kind"] == "image" and image.size == (1600, 800)
    assert [color for _, color in image.convert("RGB").getcolors()] == [(255, 0, 0)]


@pytest.mark.anyio
async def test_scanned_pdf_and_pages_as_pictures(ctx):
    from reportlab.lib.utils import ImageReader
    from reportlab.pdfgen import canvas
    client, root = ctx

    def pdf(*pages: str) -> bytes:
        buf = io.BytesIO()
        c = canvas.Canvas(buf, pagesize=(600, 800))
        for text in pages:
            c.drawString(72, 720, text) if text else c.drawImage(ImageReader(photo((60, 80))), 0, 0, 600, 800)
            c.showPage()
        c.save()
        return buf.getvalue()

    seen, images = await read(client, root, "scan.pdf", pdf("", ""))
    assert seen["kind"] == "pages" and seen["pages"] == 2 and [i.size for i in images] == [(1200, 1600)] * 2
    seen, images = await read(client, root, "mixed.pdf", pdf("Budget", ""))
    assert "Budget" in seen["text"] and seen["pages_without_text"] == [2] and not images
    seen, images = await read(client, root, "mixed.pdf", pdf("Budget", ""), as_pages=True, start_page=2)
    assert seen["shown"].startswith("Pages 2 to 2") and len(images) == 1


# ---------- office formats ----------

@pytest.mark.anyio
async def test_formula_results_and_unicode_text(ctx):
    client, root = ctx
    # Google Sheets and Excel save each formula's last result beside it; openpyxl doesn't.
    book = template()
    out = io.BytesIO()
    with zipfile.ZipFile(io.BytesIO(book)) as src, zipfile.ZipFile(out, "w") as dst:
        for name in src.namelist():
            data = src.read(name)
            if name == "xl/worksheets/sheet1.xml":
                assert b"<f>SUM(C4:C7)</f><v></v>" in data or b"<f>SUM(C4:C7)</f><v />" in data or b"<f>SUM(C4:C7)</f><v/>" in data
                for empty in (b"<v></v>", b"<v />", b"<v/>"):
                    data = data.replace(b"<f>SUM(C4:C7)</f>" + empty, b"<f>SUM(C4:C7)</f><v>100</v>")
            dst.writestr(name, data)
    seen, _ = await read(client, root, "budget.xlsx", out.getvalue())
    rows = {row["row"]: row for row in seen["sheets"][0]["rows"]}
    assert rows[8]["cells"]["C8"] == "=SUM(C4:C7)" and rows[8]["results"] == {"C8": 100}
    assert "results" not in rows[4]
    seen, _ = await read(client, root, "unicode.txt", "Ocupación".encode("utf-16"))
    assert seen["text"] == "Ocupación"


@pytest.mark.anyio
async def test_read_presentation(ctx):
    from pptx import Presentation
    from pptx.chart.data import CategoryChartData
    from pptx.enum.chart import XL_CHART_TYPE
    from pptx.util import Inches
    client, root = ctx
    deck = Presentation()
    slide = deck.slides.add_slide(deck.slide_layouts[5])
    slide.shapes.title.text = "Q3 review"
    table = slide.shapes.add_table(1, 2, 0, 0, Inches(4), Inches(1)).table
    table.cell(0, 0).text, table.cell(0, 1).text = "Lisbon", "81%"
    data = CategoryChartData()
    data.categories = ["Jul", "Aug"]
    data.add_series("ADR", (120.5, 131))
    slide.shapes.add_chart(XL_CHART_TYPE.LINE, 0, 0, Inches(4), Inches(3), data)
    slide.notes_slide.notes_text_frame.text = "Mention the festival"
    buf = io.BytesIO()
    deck.save(buf)
    seen, _ = await read(client, root, "q3.pptx", buf.getvalue())
    assert seen["slides"] == 1 and seen["text"].splitlines() == [
        "--- slide 1 ---", "Q3 review", "Lisbon | 81%", "[chart]", " | Jul | Aug", "ADR | 120.5 | 131.0",
        "Notes: Mention the festival"]


def office(data: bytes, ext: str, to: str) -> bytes:
    from pms_mcp.convert import convert
    return convert(data, ext, to, f"sample.{ext}")


@needs_office
@pytest.mark.anyio
@pytest.mark.parametrize("ext", ["xls", "ods", "xltx"])
async def test_read_and_fill_other_spreadsheets(ctx, ext):
    client, root = ctx
    seen, _ = await read(client, root, f"Monthly.{ext}", office(template(), "xlsx", ext))
    assert seen["sheet_names"] == ["Monthly", "Notes"]
    rows = {row["row"]: row["cells"] for row in seen["sheets"][0]["rows"]}
    assert rows[3]["C3"] == "Room revenue" and rows[8]["C8"] == "=SUM(C4:C7)"
    r = await call(client, "fill_spreadsheet", file_id="a" * 32, writes=[{"cell": "B2", "text": "January 2026"}])
    out = r.structured_content["file"]
    assert out["filename"] == "Monthly.xlsx"
    wb = load_workbook(io.BytesIO(ArtifactStore(root).read(out["file_id"])))
    ws = wb["Monthly"]
    assert not wb.template and ws["B2"].value == "January 2026" and ws["A3"].font.bold and "A1:D1" in ws.merged_cells
    # Converted once: the copy is kept beside the upload, which stays as it was.
    assert (root / "uploads" / ("a" * 32)).read_bytes()


@needs_office
@pytest.mark.anyio
@pytest.mark.parametrize("ext", ["doc", "odt", "rtf", "dotx", "ppt", "odp", "potx"])
async def test_read_other_documents(ctx, ext):
    from docx import Document
    from pptx import Presentation
    client, root = ctx
    buf = io.BytesIO()
    if ext in ("ppt", "odp", "potx"):
        deck = Presentation()
        deck.slides.add_slide(deck.slide_layouts[5]).shapes.title.text = "Resumen de ocupación"
        deck.save(buf)
        data = office(buf.getvalue(), "pptx", ext)
    else:
        doc = Document()
        doc.add_paragraph("Resumen de ocupación")
        doc.save(buf)
        data = office(buf.getvalue(), "docx", ext)
    seen, pictures = await read(client, root, f"resumen.{ext}", data)
    assert "Resumen de ocupación" in seen["text"] and not pictures
    seen, pictures = await read(client, root, f"resumen.{ext}", data, as_pages=True)
    assert seen["pages"] == 1 and max(pictures[0].size) == 1600


@needs_office
@pytest.mark.anyio
async def test_read_apple_files(ctx, monkeypatch):
    from numbers_parser import Document
    client, root = ctx
    doc = Document()
    table = doc.sheets[0].tables[0]
    for i, row in enumerate([["Hotel", "Revenue"], ["LIS", 1234.5], ["=not a formula", True]]):
        for j, value in enumerate(row):
            table.write(i, j, value)
    doc.save(str(root / "new.numbers"))
    seen, _ = await read(client, root, "budget.numbers", (root / "new.numbers").read_bytes())
    assert [row["cells"] for row in seen["sheets"][0]["rows"]] == [
        {"A1": "Hotel", "B1": "Revenue"}, {"A2": "LIS", "B2": 1234.5}, {"A3": "=not a formula", "B3": True}]

    key, pages = ((FIXTURES / name).read_bytes() for name in ("keynote-2018.key", "pages-2013.pages"))
    seen, _ = await read(client, root, "deck.key", key)
    assert seen["slides"] == 2 and "I save in Apple Key App" in seen["text"]
    seen, _ = await read(client, root, "report.pages", pages)
    assert "Some plain text to parse." in seen["text"] and "Cell one | Cell two | Cell three" in seen["text"]

    # A version LibreOffice doesn't know: the text is still read, with the first page's picture.
    def fail(*_args, **_kwargs):
        raise uploads.DocError("unknown version")
    monkeypatch.setattr(uploads, "convert", fail)
    seen, pictures = await read(client, root, "report.pages", pages)
    assert "Some plain text to parse." in seen["text"] and "first page" in seen["note"] and len(pictures) == 1
    seen, _ = await read(client, root, "deck.key", key)
    assert "I save in Apple Key App" in seen["text"]


@needs_office
@pytest.mark.anyio
async def test_exports_that_are_not_what_their_name_says(ctx):
    client, root = ctx
    page = b"<html><body><table><tr><td>Hotel</td><td>Revenue</td></tr><tr><td>LIS</td><td>1200</td></tr></table></body></html>"
    seen, _ = await read(client, root, "export.xls", page)
    assert seen["sheets"][0]["rows"][1]["cells"] == {"A2": "LIS", "B2": 1200}
    seen, _ = await read(client, root, "export.doc", b"<html><body><p>Weekly report</p></body></html>")
    assert "Weekly report" in seen["text"]
    seen, _ = await read(client, root, "export.xls", b"hotel;revenue\nLIS;1200\n")
    assert seen["delimiter"] == ";" and "LIS;1200" in seen["text"]
    seen, _ = await read(client, root, "export.xls", template())
    assert seen["sheet_names"] == ["Monthly", "Notes"]


@needs_office
@pytest.mark.anyio
async def test_old_and_damaged_word_documents(ctx):
    client, root = ctx
    word6 = (FIXTURES / "word-6.doc").read_bytes()
    seen, _ = await read(client, root, "memo.doc", word6)
    assert "The quick brown fox jumps over the lazy dog" in seen["text"]
    # An error, and not the file's bytes as if they were its text.
    for i, data in enumerate((b"\xd0\xcf\x11\xe0" + b"\x00" * 600, word6[:2500])):
        fid = put(root, "broken.doc", data, file_id=str(i) * 32)
        assert "could not be opened" in await error(client, "read_uploaded_file", file_id=fid)


ODF = ('xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:xlink="http://www.w3.org/1999/xlink" '
       'xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" xmlns:draw="urn:oasis:names:tc:opendocument:xmlns:drawing:1.0" '
       'xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0" xmlns:of="urn:oasis:names:tc:opendocument:xmlns:of:1.2" '
       'xmlns:svg="urn:oasis:names:tc:opendocument:xmlns:svg-compatible:1.0"')


def open_document(kind: str, body: str) -> bytes:
    mime = f"application/vnd.oasis.opendocument.{kind}"
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as z:
        z.writestr("mimetype", mime)
        z.writestr("META-INF/manifest.xml", (
            '<manifest:manifest xmlns:manifest="urn:oasis:names:tc:opendocument:xmlns:manifest:1.0"><manifest:file-entry '
            f'manifest:full-path="/" manifest:media-type="{mime}"/><manifest:file-entry manifest:full-path="content.xml" '
            'manifest:media-type="text/xml"/></manifest:manifest>'))
        z.writestr("content.xml", f'<office:document-content {ODF} office:version="1.2"><office:body>{body}'
                                  "</office:body></office:document-content>")
    return buf.getvalue()


@needs_office
@pytest.mark.anyio
async def test_documents_cannot_reach_other_files_or_addresses(ctx):
    """A document's links to the server's files or network are not followed when it is converted."""
    client, root = ctx
    (root / "secret.txt").write_text("TOPSECRET")
    (root / "secret.csv").write_text("TOPSECRET,1")
    asked = []

    class Handler(http.server.BaseHTTPRequestHandler):
        def do_GET(self):
            asked.append(self.path)
            self.send_response(200)
            self.end_headers()
            self.wfile.write(b"TOPSECRET")
        do_HEAD = do_OPTIONS = do_PROPFIND = do_GET

        def log_message(self, *args):
            pass

    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    web, files = f"http://127.0.0.1:{server.server_port}", root.as_uri()
    try:
        text = open_document("text", f"""<office:text><text:p>Hello</text:p>
            <text:section text:name="A"><text:section-source xlink:href="{files}/secret.txt"/><text:p>a</text:p></text:section>
            <text:section text:name="B"><text:section-source xlink:href="{web}/section.txt"/><text:p>b</text:p></text:section>
            <text:p><draw:frame svg:width="3cm" svg:height="3cm"><draw:image xlink:href="{web}/i.png"/></draw:frame></text:p>
            <text:p><draw:frame svg:width="3cm" svg:height="3cm"><draw:object xlink:href="{web}/o.ods"/></draw:frame></text:p>
            </office:text>""")
        sheet = open_document("spreadsheet", f"""<office:spreadsheet><table:table table:name="T">
            <table:table-source xlink:href="{files}/secret.csv" table:filter-name="Text - txt - csv (StarCalc)"
              table:filter-options="44,34,0,1" table:mode="copy-results-only"/>
            <table:table-row><table:table-cell office:value-type="string"><text:p>Hello</text:p></table:table-cell>
            <table:table-cell table:formula="of:=WEBSERVICE(&quot;{web}/w&quot;)"/>
            <table:table-cell table:formula="of:=WEBSERVICE(&quot;{files}/secret.txt&quot;)"/>
            <table:table-cell table:formula="of:=['{files}/secret.csv'#$secret.A1]"/></table:table-row>
            </table:table></office:spreadsheet>""")
        page = f'<html><body><img src="{web}/h.png"><table><tr><td>Hello</td></tr></table></body></html>'.encode()
        rtf = (f'{{\\rtf1 Hello {{\\field{{\\*\\fldinst INCLUDETEXT "{root}/secret.txt"}}{{\\fldrslt old}}}} '
               f'{{\\field{{\\*\\fldinst INCLUDEPICTURE "{web}/r.png" \\\\d}}{{\\fldrslt }}}}}}').encode()
        for name, data in (("a.odt", text), ("b.ods", sheet), ("c.xls", page), ("d.doc", page), ("e.rtf", rtf)):
            for as_pages in (False, True):
                seen, _ = await read(client, root, name, data, as_pages=as_pages)
                assert as_pages or "Hello" in json.dumps(seen), name
                assert "TOPSECRET" not in json.dumps(seen), name
                for copy in (root / "uploads").glob("*.pdf"):
                    from pypdf import PdfReader
                    assert "TOPSECRET" not in "".join(p.extract_text() for p in PdfReader(copy).pages), name
    finally:
        server.shutdown()
    assert asked == []
