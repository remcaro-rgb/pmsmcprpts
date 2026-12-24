import json

import httpx2
import pytest

from fakes import FakeClient, text_reply, tool_calls
from pms_agent.app import create_app
from pms_agent.config import Settings
from test_loop import toy_server

pytestmark = pytest.mark.anyio


@pytest.fixture
def anyio_backend():
    return "asyncio"


def parse_sse(body: str) -> list[tuple[str, dict]]:
    events = []
    for chunk in body.strip().split("\n\n"):
        lines = dict(line.split(": ", 1) for line in chunk.splitlines())
        events.append((lines["event"], json.loads(lines["data"])))
    return events


async def test_chat_streams_sse_and_keeps_history():
    client = FakeClient(tool_calls(("t1", "lookup", {"code": "LIS"})), text_reply("Done."), text_reply("Again."))
    app = create_app(Settings(mcp_url="unused", conversations_db=":memory:"), client, toy_server())
    transport = httpx2.ASGITransport(app=app)
    async with httpx2.AsyncClient(transport=transport, base_url="http://test") as http:
        r = await http.post("/api/chat", json={"message": "Check LIS"})
        assert r.status_code == 200 and r.headers["content-type"].startswith("text/event-stream")
        events = parse_sse(r.text)
        assert [e for e, _ in events] == ["conversation", "thinking", "tool_start", "tool_call",
                                         "tool_result", "text", "done"]
        conv_id = events[0][1]["id"]

        r = await http.post("/api/chat", json={"message": "And again?", "conversation_id": conv_id})
        assert parse_sse(r.text)[0][1]["id"] == conv_id
        # user, assistant(tool_use), user(tool_result), assistant, user
        assert len(client.messages.requests[-1]["messages"]) == 5

        assert (await http.get("/api/health")).json()["model"] == "claude-sonnet-5-5"
        assert (await http.post("/api/chat", json={"message": ""})).status_code == 422


async def test_files_endpoint(tmp_path):
    (tmp_path / ("a" * 32)).write_bytes(b"PK-xlsx")
    (tmp_path / ("a" * 32 + ".json")).write_text(json.dumps({
        "file_id": "a" * 32, "filename": "Q3 report.xlsx",
        "mime": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "size": 7}))
    app = create_app(Settings(mcp_url="unused", conversations_db=":memory:", artifacts_dir=str(tmp_path)), FakeClient(), toy_server())
    async with httpx2.AsyncClient(transport=httpx2.ASGITransport(app=app), base_url="http://test") as http:
        r = await http.get("/files/" + "a" * 32)
        assert r.status_code == 200 and r.content == b"PK-xlsx"
        assert r.headers["content-type"].startswith("application/vnd.openxmlformats")
        assert r.headers["content-disposition"] == "attachment; filename*=utf-8''Q3%20report.xlsx"
        for bad in ("b" * 32, "..%2F" + "a" * 32, "a" * 32 + ".json"):
            assert (await http.get("/files/" + bad)).status_code == 404


async def test_conversations_belong_to_the_signed_in_user():
    client = FakeClient(text_reply("Hi Ann."), text_reply("Hi again."))
    app = create_app(Settings(mcp_url="unused", conversations_db=":memory:"), client, toy_server())
    transport = httpx2.ASGITransport(app=app)
    async with httpx2.AsyncClient(transport=transport, base_url="http://test") as http:
        r = await http.post("/api/chat", json={"message": "Hello"}, headers={"x-pms-user": "Ann@Hotel.example"})
        conv_id = parse_sse(r.text)[0][1]["id"]
        other = await http.post("/api/chat", json={"message": "Peek", "conversation_id": conv_id},
                                headers={"x-pms-user": "bob@hotel.example"})
        assert other.status_code == 404
        anonymous = await http.post("/api/chat", json={"message": "Peek", "conversation_id": conv_id})
        assert anonymous.status_code == 404
        again = await http.post("/api/chat", json={"message": "Again", "conversation_id": conv_id},
                                headers={"x-pms-user": "ann@hotel.example"})
        assert again.status_code == 200 and parse_sse(again.text)[0][1]["id"] == conv_id


async def test_saved_conversations_api():
    client = FakeClient(text_reply("First."), text_reply("Second."))
    app = create_app(Settings(mcp_url="unused", conversations_db=":memory:"), client, toy_server())
    transport = httpx2.ASGITransport(app=app)
    ann = {"x-pms-user": "ann@hotel.example"}
    async with httpx2.AsyncClient(transport=transport, base_url="http://test") as http:
        r = await http.post("/api/chat", json={"message": "Hello there"}, headers=ann)
        conv_id = parse_sse(r.text)[0][1]["id"]
        await http.post("/api/chat", json={"message": "More", "conversation_id": conv_id}, headers=ann)

        listed = (await http.get("/api/conversations", headers=ann)).json()["conversations"]
        assert [(c["id"], c["title"]) for c in listed] == [(conv_id, "Hello there")]
        assert (await http.get("/api/conversations")).json() == {"conversations": []}

        saved = (await http.get(f"/api/conversations/{conv_id}", headers=ann)).json()
        assert [t["user"] for t in saved["turns"]] == ["Hello there", "More"]
        kinds = [e["event"] for e in saved["turns"][1]["events"]]
        assert kinds[-1] == "done" and "conversation" not in kinds
        assert "".join(e["data"]["text"] for e in saved["turns"][1]["events"] if e["event"] == "text") == "Second."

        assert (await http.get(f"/api/conversations/{conv_id}", headers={"x-pms-user": "bob@x.example"})).status_code == 404
        assert (await http.delete(f"/api/conversations/{conv_id}", headers={"x-pms-user": "bob@x.example"})).status_code == 404
        assert (await http.delete(f"/api/conversations/{conv_id}", headers=ann)).status_code == 204
        assert (await http.get(f"/api/conversations/{conv_id}", headers=ann)).status_code == 404


async def test_spanish_conversations():
    client = FakeClient(text_reply("Hola."))
    app = create_app(Settings(mcp_url="unused", conversations_db=":memory:"), client, toy_server())
    transport = httpx2.ASGITransport(app=app)
    async with httpx2.AsyncClient(transport=transport, base_url="http://test") as http:
        r = await http.post("/api/chat", json={"message": "Hola", "language": "es"})
        assert parse_sse(r.text)[-1][0] == "done"
        system = client.messages.requests[-1]["system"]
        assert "Latin American Spanish" in system and 'language="es"' in system
        r = await http.post("/api/chat", json={"message": "Hola", "conversation_id": "conv_0000000000000000",
                                               "language": "es"})
        assert r.status_code == 404 and r.json()["detail"] == "No se encontró la conversación."
        assert (await http.post("/api/chat", json={"message": "Hi", "language": "fr"})).status_code == 422
    english = FakeClient(text_reply("Hi."))
    app = create_app(Settings(mcp_url="unused", conversations_db=":memory:"), english, toy_server())
    async with httpx2.AsyncClient(transport=httpx2.ASGITransport(app=app), base_url="http://test") as http:
        await http.post("/api/chat", json={"message": "Hi"})
    assert "Spanish" not in english.messages.requests[-1]["system"]


async def test_rename_pin_and_answer_feedback():
    client = FakeClient(text_reply("One."), text_reply("Two."))
    app = create_app(Settings(mcp_url="unused", conversations_db=":memory:"), client, toy_server())
    async with httpx2.AsyncClient(transport=httpx2.ASGITransport(app=app), base_url="http://t") as http:
        first = parse_sse((await http.post("/api/chat", json={"message": "First"})).text)[0][1]["id"]
        await http.post("/api/chat", json={"message": "Second"})
        assert (await http.patch(f"/api/conversations/{first}", json={"title": "Renamed", "pinned": True})).status_code == 200
        listed = (await http.get("/api/conversations")).json()["conversations"]
        assert listed[0] == {**listed[0], "id": first, "title": "Renamed", "pinned": True}
        assert (await http.patch("/api/conversations/conv_nope", json={"pinned": True})).status_code == 404
        await http.post("/api/feedback", json={"kind": "answer", "ref": f"{first}:0", "value": "down"})
        saved = (await http.get(f"/api/conversations/{first}")).json()
        assert saved["turns"][0]["feedback"] == "down"


def xlsx_bytes() -> bytes:
    import io
    import zipfile
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as z:
        z.writestr("xl/workbook.xml", "<workbook/>")
    return buf.getvalue()


async def test_attached_files(tmp_path):
    client = FakeClient(text_reply("Read it."), text_reply("Again."))
    app = create_app(Settings(mcp_url="unused", conversations_db=":memory:", artifacts_dir=str(tmp_path)),
                     client, toy_server())
    ana, luis = {"x-pms-user": "ana@example.com"}, {"x-pms-user": "luis@example.com"}
    async with httpx2.AsyncClient(transport=httpx2.ASGITransport(app=app), base_url="http://test") as http:
        r = await http.post("/api/uploads", params={"filename": "C:\\docs\\Plantilla mensual.xlsx"},
                            content=xlsx_bytes(), headers=ana)
        assert r.status_code == 201, r.text
        file = r.json()
        assert file["filename"] == "Plantilla mensual.xlsx" and file["ext"] == "xlsx"
        saved = json.loads((tmp_path / "uploads" / f"{file['file_id']}.json").read_text())
        assert saved["owner"] == "ana@example.com" and (tmp_path / "uploads" / file["file_id"]).is_file()
        # Not served as a download, and refused: other kinds, renamed files, empty and oversized ones.
        assert (await http.get(f"/files/{file['file_id']}")).status_code == 404
        for name, body, status in (("run.exe", b"MZ", 415), ("fake.xlsx", b"hello", 400), ("empty.csv", b"", 400),
                                   ("big.csv", b"a" * (10 * 1024 * 1024 + 1), 413), ("blob.csv", b"a\x00b", 400)):
            assert (await http.post("/api/uploads", params={"filename": name}, content=body,
                                    headers=ana)).status_code == status, name
        r = await http.post("/api/uploads", params={"filename": "x.exe", "language": "es"}, content=b"MZ", headers=ana)
        assert r.json()["detail"].startswith("No se puede adjuntar")

        # Someone else's file, or an unknown one, can't be attached.
        for files, headers in (([file["file_id"]], luis), (["f" * 32], ana)):
            r = await http.post("/api/chat", json={"message": "Use it", "files": files}, headers=headers)
            assert r.status_code == 410
        assert (await http.post("/api/chat", json={"message": " ", "files": []}, headers=ana)).status_code == 422
        assert (await http.post("/api/chat", json={"message": "x", "files": ["f" * 32] * 6}, headers=ana)).status_code == 422

        r = await http.post("/api/chat", json={"message": "A report like this", "files": [file["file_id"]]}, headers=ana)
        events = parse_sse(r.text)
        assert [e for e, _ in events] == ["conversation", "files", "text", "done"]
        asked = client.messages.requests[-1]["messages"][0]["content"]
        assert asked == ("A report like this\n\n<attached_files>\n"
                         f'- "Plantilla mensual.xlsx" (file_id {file["file_id"]}, xlsx, 1 KB)\n</attached_files>')
        # The saved turn shows the user's words and the attachment, not the note for the model.
        turn = (await http.get(f"/api/conversations/{events[0][1]['id']}", headers=ana)).json()["turns"][0]
        assert turn["user"] == "A report like this"
        assert turn["events"][0] == {"event": "files", "data": {"files": [file]}}

        # A file alone is a message too.
        r = await http.post("/api/chat", json={"files": [file["file_id"]], "language": "es"}, headers=ana)
        assert client.messages.requests[-1]["messages"][0]["content"].startswith("Usa el archivo adjunto.\n\n<attached")


def test_uploads_are_what_their_name_says():
    import io
    import zipfile

    from pms_agent.uploads import EXTENSIONS, IMAGES, ZIPPED, _looks_right

    def zipped(*names: str) -> bytes:
        buf = io.BytesIO()
        with zipfile.ZipFile(buf, "w") as z:
            for name in names:
                z.writestr(name, "x")
        return buf.getvalue()

    ole = b"\xd0\xcf\x11\xe0" + b"\x00" * 100
    good = [("doc", ole), ("xls", ole), ("ppt", ole), ("rtf", b"{\\rtf1 Hi}"), ("txt", b"Hi"), ("txt", "Hi".encode("utf-16")),
            ("docm", zipped("word/document.xml")), ("ppsx", zipped("ppt/presentation.xml")), ("ods", zipped("content.xml")),
            ("pages", zipped("Index/Document.iwa")), ("numbers", zipped("Index.zip")), ("key", zipped("index.apxl")),
            ("key", zipped("Deck.key/Index.zip")), ("pages", zipped("index.xml.gz")),
            # Exports from other systems: a web page, a CSV or a newer format named .xls or .doc.
            ("xls", b"<html><table></table></html>"), ("xls", b"a;b\n1;2"), ("xls", zipped("xl/workbook.xml")),
            ("png", b"\x89PNG\r\n"), ("jpg", b"\xff\xd8\xff\xe1"), ("webp", b"RIFF\x00\x00\x00\x00WEBP"),
            ("heic", b"\x00\x00\x00\x18ftypheic"), ("jpg", b"\x00\x00\x00\x18ftypheic"), ("svg", b"<?xml version='1.0'?><svg/>")]
    bad = [("docx", zipped("xl/workbook.xml")), ("pages", zipped("word/document.xml")), ("odt", b"text"), ("ppt", b"text"),
           ("png", b"MZ\x90\x00"), ("svg", b"<html>"), ("rtf", b"text"), ("doc", b"MZ\x90\x00"), ("txt", b"a\x00b"),
           ("xls", zipped("payload.exe")), ("pdf", b"text")]
    assert [e for e, d in good if not _looks_right(e, d)] == [] and [e for e, d in bad if _looks_right(e, d)] == []
    assert {"heic", "webp"} <= set(IMAGES) and set(ZIPPED) < set(EXTENSIONS)


def test_every_side_accepts_the_same_files():
    import re
    from pathlib import Path

    from pms_agent.uploads import EXTENSIONS

    root = Path(__file__).resolve().parents[2]
    web = (root / "web/lib/uploads.ts").read_text()
    listed = re.search(r"UPLOAD_EXTENSIONS.*?= \[(.*?)\n\];", web, re.DOTALL).group(1)
    assert set(re.findall(r'"([a-z0-9]+)"', listed)) == set(EXTENSIONS)
    from pms_mcp import uploads as mcp
    readable = {*mcp.SPREADSHEETS, *mcp.DOCUMENTS, *mcp.SLIDES, *mcp.CONVERTED, *mcp.PICTURES, *mcp.TEXT, "pdf"}
    assert readable == set(EXTENSIONS)


def test_removing_an_upload_removes_its_converted_copies(tmp_path):
    from pms_agent.uploads import UploadStore

    store = UploadStore(tmp_path)
    file_id = store.save("ana@example.com", "a.csv", b"a,b")["file_id"]
    (tmp_path / "uploads" / f"{file_id}.pdf").write_bytes(b"copy")
    store._remove(file_id)
    assert list((tmp_path / "uploads").iterdir()) == []
