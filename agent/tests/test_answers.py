"""Answers go on without whoever asked: a cut connection, following again, and Stop."""

import asyncio
import json
from types import SimpleNamespace

import httpx2
import pytest
from anthropic.types.beta import BetaTextBlock

from fakes import FakeClient, FakeStream, text_reply
from pms_agent.app import create_app
from pms_agent.config import Settings
from test_loop import toy_server

pytestmark = pytest.mark.anyio

ANA, LUIS = {"x-pms-user": "ana@hotel.example"}, {"x-pms-user": "luis@hotel.example"}
ID = "answer-0001"


@pytest.fixture
def anyio_backend():
    return "asyncio"


class HeldStream(FakeStream):
    """Says "First, " and waits for `gate` before saying the rest."""

    def __init__(self):
        super().__init__([BetaTextBlock(type="text", text="First, second.")], "end_turn", [])
        self.started, self.gate = asyncio.Event(), asyncio.Event()

    async def _iter(self):
        yield SimpleNamespace(type="text", text="First, ")
        self.started.set()
        await self.gate.wait()
        yield SimpleNamespace(type="text", text="second.")


def events_of(body: str) -> list[tuple[int, str, dict]]:
    chunks = [dict(line.split(": ", 1) for line in c.splitlines()) for c in body.strip().split("\n\n") if c[0] != ":"]
    return [(int(c["id"]), c["event"], json.loads(c["data"])) for c in chunks]


def text_of(events) -> str:
    return "".join(d["text"] for _, kind, d in events if kind == "text")


def site(*script):
    app = create_app(Settings(mcp_url="unused", conversations_db=":memory:", app_database_url=None),
                     FakeClient(*script), toy_server())
    return httpx2.AsyncClient(transport=httpx2.ASGITransport(app=app), base_url="http://test")


async def ask_and_hang_up(http, held: HeldStream, **body) -> None:
    """Asks, and loses the connection once the answer has begun."""
    asking = asyncio.create_task(http.post("/api/chat", headers=ANA, json={"message": "Hi", "answer_id": ID, **body}))
    await asyncio.wait_for(held.started.wait(), 5)
    asking.cancel()
    await asyncio.wait([asking])
    assert asking.cancelled()


async def test_an_answer_survives_a_cut_connection():
    held = HeldStream()
    async with site(held) as http:
        await ask_and_hang_up(http, held, hotel="LIS")
        held.gate.set()
        whole = events_of((await http.get(f"/api/chat/{ID}", headers=ANA)).text)
        assert [n for n, _, _ in whole] == list(range(1, len(whole) + 1))
        assert [kind for _, kind, _ in whole] == ["conversation", "asked", "text", "text", "done"]
        assert text_of(whole) == "First, second."
        # From where the phone left off, only what it missed.
        rest = events_of((await http.get(f"/api/chat/{ID}?after=3", headers=ANA)).text)
        assert rest == whole[3:]
        # And it's saved like any other.
        saved = (await http.get(f"/api/conversations/{whole[0][2]['id']}", headers=ANA)).json()
        assert [t["user"] for t in saved["turns"]] == ["Hi"] and "answering" not in saved


async def test_answers_belong_to_who_asked():
    async with site(text_reply("Hi Ana.")) as http:
        await http.post("/api/chat", headers=ANA, json={"message": "Hi", "answer_id": ID})
        for headers in (LUIS, {}):
            assert (await http.get(f"/api/chat/{ID}", headers=headers)).status_code == 404
            assert (await http.post(f"/api/chat/{ID}/stop", headers=headers)).status_code == 404
        assert (await http.get("/api/chat/unknown-answer", headers=ANA)).status_code == 404
        assert (await http.post("/api/chat", headers=ANA, json={"message": "Hi", "answer_id": "no spaces"})).status_code == 422


async def test_asking_twice_with_the_same_id_asks_once():
    """A phone that got no reply can't know whether its question arrived, so it sends it again."""
    async with site(text_reply("Only once.")) as http:
        first = await http.post("/api/chat", headers=ANA, json={"message": "Hi", "answer_id": ID})
        again = await http.post("/api/chat", headers=ANA, json={"message": "Hi", "answer_id": ID})
        assert first.text == again.text and text_of(events_of(again.text)) == "Only once."


async def test_stop_ends_the_answer_and_forgets_the_question():
    held = HeldStream()
    async with site(held, text_reply("Next.")) as http:
        await ask_and_hang_up(http, held)
        following = asyncio.create_task(http.get(f"/api/chat/{ID}", headers=ANA))
        await asyncio.sleep(0)
        assert (await http.post(f"/api/chat/{ID}/stop", headers=ANA)).status_code == 204
        events = events_of((await asyncio.wait_for(following, 5)).text)
        assert [kind for _, kind, _ in events] == ["conversation", "text", "stopped"]
        assert (await http.post(f"/api/chat/{ID}/stop", headers=ANA)).status_code == 204  # already over
        conv_id = events[0][2]["id"]
        assert (await http.get(f"/api/conversations/{conv_id}", headers=ANA)).status_code == 404
        # The conversation takes the next question, without the one that was stopped.
        r = await http.post("/api/chat", headers=ANA, json={"message": "Another", "conversation_id": conv_id})
        assert text_of(events_of(r.text)) == "Next."
        saved = (await http.get(f"/api/conversations/{conv_id}", headers=ANA)).json()
        assert [t["user"] for t in saved["turns"]] == ["Another"]


async def test_a_conversation_says_what_it_is_answering():
    held = HeldStream()
    async with site(text_reply("One."), held) as http:
        first = await http.post("/api/chat", headers=ANA, json={"message": "First"})
        conv_id = events_of(first.text)[0][2]["id"]
        await ask_and_hang_up(http, held, conversation_id=conv_id)
        open_now = (await http.get(f"/api/conversations/{conv_id}", headers=ANA)).json()
        assert [t["user"] for t in open_now["turns"]] == ["First"]
        assert open_now["answering"] == {"answer_id": ID, "user": "Hi"}
        # One answer at a time.
        r = await http.post("/api/chat", headers=ANA, json={"message": "More", "conversation_id": conv_id})
        assert r.status_code == 409
        held.gate.set()
        await http.get(f"/api/chat/{ID}", headers=ANA)
        done = (await http.get(f"/api/conversations/{conv_id}", headers=ANA)).json()
        assert [t["user"] for t in done["turns"]] == ["First", "Hi"] and "answering" not in done


async def test_a_failure_is_told_to_whoever_comes_back():
    async with site(RuntimeError("boom")) as http:
        await http.post("/api/chat", headers=ANA, json={"message": "Hi", "answer_id": ID})
        events = events_of((await http.get(f"/api/chat/{ID}", headers=ANA)).text)
        assert events[-1][1] == "error" and "boom" not in events[-1][2]["message"]
