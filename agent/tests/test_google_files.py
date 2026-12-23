import json

import httpx2
import pytest

from fakes import FakeClient, text_reply
from pms_agent.app import create_app
from pms_agent.config import Settings
from pms_agent.google_files import GoogleFile, find_links
from test_app import parse_sse, xlsx_bytes
from test_loop import toy_server

ID = "1AbC_dEf-GhIjKlMnOpQrStUvWxYz0123456789"
SHEET = f"https://docs.google.com/spreadsheets/d/{ID}"
ANA = {"x-pms-user": "ana@example.com"}


@pytest.fixture
def anyio_backend():
    return "asyncio"


def google(served: list, change=None) -> httpx2.MockTransport:
    """Google, as it answers an export: a redirect to a download server, then the file."""
    def answer(request: httpx2.Request) -> httpx2.Response:
        served.append(str(request.url))
        if change and (response := change(request)) is not None:
            return response
        if request.url.host == "docs.google.com":
            return httpx2.Response(307, headers={"location": "https://doc-08-sheets.googleusercontent.com/export/x?format=xlsx"})
        return httpx2.Response(200, content=xlsx_bytes(), headers={
            "content-disposition": "attachment; filename=\"Presupuesto2026.xlsx\"; filename*=UTF-8''Presupuesto%202026%20%E2%82%AC.xlsx"})
    return httpx2.MockTransport(answer)


def app(tmp_path, transport, *script):
    client = FakeClient(*script)
    settings = Settings(mcp_url="unused", conversations_db=":memory:", artifacts_dir=str(tmp_path))
    return create_app(settings, client, toy_server(), google_transport=transport), client


def http_for(application):
    return httpx2.AsyncClient(transport=httpx2.ASGITransport(app=application), base_url="http://test")


def test_find_links():
    doc = f"https://docs.google.com/document/u/1/d/{ID}/edit?usp=sharing&resourcekey=0-abc_D#heading=h.1"
    text = f"Compare {SHEET}/edit#gid=12, ({doc}) and {SHEET}. Not https://docs.google.com/forms/d/{ID}/edit"
    assert find_links(text) == [GoogleFile("spreadsheets", ID)]  # the same id once
    [file] = find_links(doc)
    assert file.export_url == f"https://docs.google.com/document/d/{ID}/export?format=docx&resourcekey=0-abc_D"
    [slides] = find_links(f"docs: https://docs.google.com/a/hotel.com/presentation/d/{ID}/view")
    assert slides.export_url == f"https://docs.google.com/presentation/d/{ID}/export/pptx"
    for other in ("https://docs.google.com/spreadsheets/d/e/2PACX-1vTxyz/pubhtml", "https://evil.example/spreadsheets/d/" + ID,
                  f"https://docs.google.com.evil.example/spreadsheets/d/{ID}", "hello"):
        assert find_links(other) == []


@pytest.mark.anyio
async def test_attach_a_google_file(tmp_path):
    served = []
    application, _ = app(tmp_path, google(served))
    async with http_for(application) as http:
        r = await http.post("/api/uploads/google", json={"url": f"{SHEET}/edit#gid=0"}, headers=ANA)
        assert r.status_code == 201, r.text
        file = r.json()
        assert file == {"file_id": file["file_id"], "filename": "Presupuesto 2026 €.xlsx", "ext": "xlsx",
                        "size": len(xlsx_bytes()), "link": SHEET}
        assert served == [f"{SHEET}/export?format=xlsx", "https://doc-08-sheets.googleusercontent.com/export/x?format=xlsx"]
        assert json.loads((tmp_path / "uploads" / f"{file['file_id']}.json").read_text())["owner"] == "ana@example.com"
        r = await http.post("/api/uploads/google", json={"url": "https://example.com/x", "language": "es"}, headers=ANA)
        assert r.status_code == 400 and r.json()["detail"].startswith("Ese no es un enlace")


@pytest.mark.anyio
@pytest.mark.parametrize("answer, status, says", [
    (httpx2.Response(302, headers={"location": "https://accounts.google.com/v3/signin?continue=x"}), 403, "private"),
    (httpx2.Response(401), 403, "private"),
    (httpx2.Response(404), 404, "can't find"),
    (httpx2.Response(500), 502, "didn't give"),
    (httpx2.Response(200, content=b"<html>Sorry</html>"), 502, "didn't give"),
    (httpx2.Response(200, content=b"PK" * 6 * 1024 * 1024), 413, "too big"),
    # Only Google's servers are followed.
    (httpx2.Response(302, headers={"location": "http://169.254.169.254/latest/meta-data"}), 502, "didn't give"),
    (httpx2.Response(302, headers={"location": "https://evilgoogle.com/x"}), 502, "didn't give"),
    (httpx2.Response(302, headers={"location": f"{SHEET}/export?format=xlsx"}), 502, "didn't give"),
])
async def test_google_files_that_cannot_be_read(tmp_path, answer, status, says):
    served = []
    application, _ = app(tmp_path, google(served, lambda request: httpx2.Response(
        answer.status_code, headers=dict(answer.headers), content=answer.content)))
    async with http_for(application) as http:
        r = await http.post("/api/uploads/google", json={"url": SHEET}, headers=ANA)
    assert r.status_code == status and says in r.json()["detail"], r.text
    assert all(url.startswith("https://docs.google.com/") for url in served)
    assert not list(tmp_path.glob("uploads/*"))


@pytest.mark.anyio
async def test_links_in_a_message_are_attached_to_it(tmp_path):
    served = []
    private = "https://docs.google.com/document/d/PrivatePrivatePrivate123"

    def change(request):
        if "Private" in str(request.url):
            return httpx2.Response(302, headers={"location": "https://accounts.google.com/signin"})
    application, client = app(tmp_path, google(served, change), text_reply("One."), text_reply("Two."))
    async with http_for(application) as http:
        r = await http.post("/api/chat", json={"message": f"Fill {SHEET}/edit like {private}/edit"}, headers=ANA)
        events = parse_sse(r.text)
        assert [e for e, _ in events] == ["conversation", "files", "text", "done"]
        [file] = events[1][1]["files"]
        asked = client.messages.requests[0]["messages"][0]["content"]
        assert asked.startswith(f"Fill {SHEET}/edit like {private}/edit\n\n<attached_files>\n")
        assert f'- "Presupuesto 2026 €.xlsx" (file_id {file["file_id"]}, xlsx, 1 KB, a copy of {SHEET})' in asked
        assert f"- {private} could not be opened: This Google file is private." in asked
        turn = (await http.get(f"/api/conversations/{events[0][1]['id']}", headers=ANA)).json()["turns"][0]
        assert turn["events"][0] == {"event": "files", "data": {"files": [file]}} and "attached_files" not in turn["user"]

        # A link that is attached already (added with the paperclip) isn't read twice.
        served.clear()
        await http.post("/api/chat", json={"message": f"Fill {SHEET}", "files": [file["file_id"]]}, headers=ANA)
        assert served == []
