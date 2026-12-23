"""The Admin page's log of calls to Claude: what each question used and cost, however it ended, and
the pages, order and filters of the list. Also the test request, which is logged like the others."""

import contextlib
import json
import secrets
from types import SimpleNamespace

import anthropic
import httpx2
import psycopg
import pytest

from fakes import FakeClient, refusal, text_reply, tool_calls
from pms_agent.ai_settings import AiConfig, AiSettings
from pms_agent.api_log import ApiLog, CallQuery, cost, fold
from pms_agent.app import create_app
from pms_agent.config import Settings
from pms_agent.conversations import Conversation, ConversationStore
from pms_agent.loop import ChatAgent
from pms_agent.recommend import SUBMIT, recommend
from pms_agent.users import UserDirectory
from test_ai_settings import APP_DSN, ENV_KEY, NEW_KEY, SECRET, api_error, needs_db
from test_loop import toy_server

ANN = "ann@hotel.test"
SETTINGS = Settings(mcp_url="unused", anthropic_api_key=ENV_KEY, fns_secret_key=SECRET)


@pytest.fixture
def anyio_backend():
    return "asyncio"


def agent_with(client, **settings) -> ChatAgent:
    store = ConversationStore(":memory:")
    calls = ApiLog(store)
    config = Settings(**{**SETTINGS.__dict__, **settings})
    return ChatAgent(config, client, toy_server(), AiSettings(config, client, store, lambda key: client, calls), calls=calls)


async def ask(agent, text="How are we doing?", **more):
    return [e async for e in agent.run_turn(Conversation("c"), text, ANN, **more)]


def rows(agent, **query):
    return agent.calls.page(CallQuery(**query))["calls"]


def test_cost_uses_the_list_prices():
    def usage(i=0, o=0, write=0, read=0):
        return SimpleNamespace(input_tokens=i, output_tokens=o, cache_creation_input_tokens=write, cache_read_input_tokens=read)

    million = 1_000_000
    assert cost("claude-opus-5-6", usage(million, million, million, million)) == pytest.approx(4 + 20 + 5 + 0.20)
    assert cost("claude-sonnet-5-6", usage(1000, 500)) == pytest.approx(0.002 + 0.005)
    # Haiku 5.5 costs more when the prompt, with what's cached, is over 100,000 tokens.
    assert cost("claude-haiku-5-5", usage(100_000, 1000)) == pytest.approx(0.01 + 0.0005)
    assert cost("claude-haiku-5-5", usage(1, 1000, 0, 100_000)) == pytest.approx((0.5 + 2500 + 5000) / million)
    assert cost("claude-haiku-4-5-20251001", usage(million)) == pytest.approx(1)
    assert cost("another-model", usage(million)) is None


@pytest.mark.anyio
async def test_a_question_is_one_line_with_all_its_requests():
    client = FakeClient(tool_calls(("t1", "get_kpis", {})), text_reply("Occupancy is 82%.\n\n```suggestions\n- And ADR?\n```"))
    agent = agent_with(client)
    await ask(agent, "Occupancy?\n<note for the model>", shown="Occupancy?", hotel="lis")
    [call] = rows(agent)
    assert (call["user"], call["hotel"], call["kind"], call["request"]) == (ANN, "LIS", "chat", "Occupancy?")
    assert call["reply"] == "Occupancy is 82%." and call["failed"] is False
    assert call["requests"] == 2 and call["tokens"] == 2 * (100 + 20 + 80)
    # Sonnet 5.5, twice: 100 in, 20 out and 80 read from the cache.
    assert call["cost"] == pytest.approx(2 * (100 * 2 + 20 * 10 + 80 * 0.10) / 1_000_000)
    assert (call["model"], call["effort"]) == ("claude-sonnet-5-5", "medium")
    assert call["started"] <= call["finished"] and call["started"].endswith("Z") and call["seconds"] >= 0


@pytest.mark.anyio
@pytest.mark.parametrize("script, says", [
    ([refusal()], "declined by Claude's safety filters"),
    ([api_error(anthropic.RateLimitError, 429, "Too many tokens a minute.")], "HTTP 429: Too many tokens a minute."),
    ([tool_calls(("t1", "get_kpis", {}), stop_reason="max_tokens")], "output limit"),
])
async def test_a_failed_question_says_why(script, says):
    agent = agent_with(FakeClient(*script))
    await ask(agent)
    [call] = rows(agent, failed=True)
    assert says in call["error"] and call["requests"] == 1
    assert rows(agent, failed=False) == []


@pytest.mark.anyio
async def test_a_question_stopped_by_the_user_is_logged_with_what_it_had_said():
    agent = agent_with(FakeClient(text_reply("Half an ans")))
    turn = agent.run_turn(Conversation("c"), "Tell me all", ANN)
    async for event in turn:
        if event["event"] == "text":
            break
    with contextlib.suppress(BaseExceptionGroup):  # the MCP client's group around the exit
        await turn.aclose()
    [call] = rows(agent)
    assert call["failed"] and call["error"] == "Stopped before the answer was finished." and call["reply"] == "Half an ans"
    assert call["tokens"] == 200


@pytest.mark.anyio
async def test_nothing_is_logged_when_claude_was_not_asked():
    agent = agent_with(FakeClient())
    agent.mcp_target = "http://127.0.0.1:9/mcp"  # nothing answers there
    events = await ask(agent)
    assert events[-1]["event"] == "error" and rows(agent) == []


@pytest.mark.anyio
async def test_recommendations_and_tasks_are_logged_too():
    item = {"title": "Raise weekend rates", "detail": "94% full.", "hotel": "", "question": "?", "impact": "", "kind": "money"}
    agent = agent_with(FakeClient(tool_calls(("t1", SUBMIT, {"recommendations": [item]})), refusal(), text_reply("Report.")))
    await recommend(agent, ANN, "en", "LIS")
    with pytest.raises(Exception):  # the MCP client wraps it in groups
        await recommend(agent, ANN, "es")
    await ask(agent, "Weekly report", scheduled=True)
    task, failed, made = rows(agent)
    assert made["kind"] == "recommendations" and made["hotel"] == "LIS" and made["reply"] == "Raise weekend rates\n94% full."
    assert failed["failed"] and failed["error"] == "The model declined."
    assert task["kind"] == "task" and task["reply"] == "Report."


@pytest.mark.anyio
async def test_the_question_before_saving_settings_is_logged_without_the_key():
    agent = agent_with(FakeClient())
    await agent.ai.update({"model": "claude-opus-5-6", "api_key": NEW_KEY}, ANN)
    agent.ai.client.messages.check_error = api_error(anthropic.AuthenticationError, 401, "invalid x-api-key")
    with pytest.raises(Exception, match="refused the API key"):
        await agent.ai.update({"api_key": NEW_KEY}, ANN)
    refused, saved = rows(agent)
    assert saved["kind"] == "check" and saved["reply"] == "OK" and saved["model"] == "claude-opus-5-6"
    assert refused["error"] == "HTTP 401: invalid x-api-key"
    assert NEW_KEY not in "\n".join(agent.calls.store.db.iterdump())


def filled() -> ApiLog:
    """Five calls: Sonnet by default, one a minute from 12:00 UTC on 1 December 2026."""
    calls = ApiLog(ConversationStore(":memory:"), days=36500)
    noon = 1_796_126_400.0
    efforts = ["medium", "xhigh", "low", "medium", "max"]
    for i, (user, hotel, request, reply, error, seconds, tokens, model) in enumerate([
        ("ann@h.test", "LIS", "¿Cuál es la ocupación?", "82%", "", 4.0, 1_000, "claude-sonnet-5-6"),
        ("bob@h.test", "", "Revenue by channel", "", "HTTP 529: Overloaded", 1.5, 0, "claude-sonnet-5-6"),
        ("ann@h.test", "BCN", "arrivals tomorrow", "Ten.", "", 30.0, 50_000, "claude-sonnet-5-6"),
        ("bob@h.test", "LIS", "Écrire un rapport", "Voilà", "", 8.0, 2_000, "claude-opus-5-6"),
        ("cat@h.test", "LIS", "Zero price", "?", "", 2.0, 9_000, "unknown-model"),
    ]):
        call = calls.start(AiConfig(None, model, efforts[i]), "chat", user, hotel, request)
        call.requests, call.started, call.finished = 1, noon + 60 * i, None
        call._count(SimpleNamespace(model=model, usage=SimpleNamespace(input_tokens=tokens)))
        call.finish(reply, error)
        with calls.store._lock:
            calls.store.db.execute("UPDATE api_calls SET finished = started + ? WHERE id = ?", (seconds, i + 1))
    return calls


def ids(calls: ApiLog, **query) -> list[int]:
    return [c["id"] for c in calls.page(CallQuery(**query))["calls"]]


def test_every_column_is_sorted_both_ways():
    calls = filled()
    up = {
        "user": [1, 3, 2, 4, 5], "hotel": [2, 3, 1, 4, 5],
        "request": [3, 4, 2, 5, 1],  # arrivals, Écrire, Revenue, Zero, ¿Cuál
        "reply": [1, 5, 2, 3, 4],  # 82%, ?, the error (HTTP 529), Ten., Voilà
        "model": [4, 3, 1, 2, 5],  # Opus; Sonnet at low, medium and xhigh; the other
        "failed": [1, 3, 4, 5, 2], "started": [1, 2, 3, 4, 5], "finished": [1, 2, 3, 4, 5],
        "seconds": [2, 5, 1, 4, 3], "tokens": [2, 1, 4, 5, 3], "cost": [2, 1, 4, 3, 5],
    }
    for column, order in up.items():
        assert ids(calls, sort=column, desc=False) == order, column
        if column in ("started", "finished", "seconds", "tokens"):
            assert ids(calls, sort=column) == order[::-1], column
    assert ids(calls, sort="cost") == [3, 4, 1, 2, 5]  # one that isn't known is always last
    assert ids(calls) == [5, 4, 3, 2, 1]


@pytest.mark.parametrize("query, found", [
    ({"user": "ann@h.test"}, [3, 1]),
    ({"hotel": "LIS"}, [5, 4, 1]), ({"hotel": ""}, [2]),
    ({"request": " OCUPACION "}, [1]), ({"request": "ecrire"}, [4]), ({"request": "100%"}, []),
    ({"reply": "voila"}, [4]), ({"reply": "overloaded"}, [2]),
    ({"model": "claude-sonnet-5-6"}, [3, 2, 1]), ({"effort": "medium"}, [4, 1]),
    ({"model": "claude-sonnet-5-6", "effort": "medium"}, [1]),
    ({"failed": True}, [2]), ({"failed": False, "user": "bob@h.test"}, [4]),
    ({"started_from": "2026-12-01T12:02:00Z"}, [5, 4, 3]), ({"started_to": "2026-12-01T12:02:00Z"}, [2, 1]),
    ({"started_from": "2026-12-01T07:02:00-05:00", "started_to": "2026-12-01T12:03:00"}, [3]),
    ({"finished_from": "2026-12-01T12:02:30Z", "finished_to": "2026-12-01T12:03:08Z"}, [3]),
    ({"seconds_min": 4, "seconds_max": 8}, [4, 1]),
    ({"tokens_min": 2000, "tokens_max": 9000}, [5, 4]),
    ({"cost_min": 0.002, "cost_max": 0.008}, [4, 1]),
])
def test_every_column_is_filtered(query, found):
    assert ids(filled(), **query) == found


def test_pages():
    calls = filled()
    first = calls.page(CallQuery(size=2))
    assert [c["id"] for c in first["calls"]] == [5, 4] and first["total"] == 5
    assert ids(calls, size=2, page=3) == [1] and ids(calls, size=2, page=4) == []
    # What everything that matches cost, not only this page; and the choices of the filters.
    assert first["cost"] == pytest.approx(0.002 + 0.1 + 0.008)
    assert first["users"] == ["ann@h.test", "bob@h.test", "cat@h.test"] and first["hotels"] == ["BCN", "LIS"]
    assert first["models"] == ["claude-opus-5-6", "claude-sonnet-5-6", "unknown-model"]
    assert first["efforts"] == ["low", "medium", "xhigh", "max"]


def aged(calls: ApiLog, *days: int) -> None:
    for age in days:
        call = calls.start(AiConfig(None, "claude-opus-5-6", "high"), "chat", ANN, None, "why? " * 200)
        call.requests, call.started = 1, call.started - age * 86400
        call.finish("because " * 200)


def test_old_calls_go_without_a_new_one():
    stored = lambda: calls.store.db.execute("SELECT count(*) FROM api_calls").fetchone()[0]
    calls = ApiLog(ConversationStore(":memory:"), days=30)
    aged(calls, 1, 20, 31)
    assert calls.get(3) is None and stored() == 2  # reading never shows one that is past its days
    aged(calls, 31)
    assert calls.page(CallQuery())["total"] == 2 and stored() == 2
    calls = ApiLog(calls.store, days=10)  # started again to keep them for less time
    assert stored() == 1


def test_long_texts_come_whole_with_one_call():
    calls = ApiLog(ConversationStore(":memory:"))
    aged(calls, 1)
    [call] = calls.page(CallQuery())["calls"]
    assert len(call["request"]) == len(call["reply"]) == 300
    whole = calls.get(call["id"])
    assert whole["request"] == "why? " * 200 and whole["reply"] == ("because " * 200).strip()
    assert calls.get(999) is None


def test_fold():
    assert fold("Ocupación ÑANDÚ") == "ocupacion nandu" and fold("ADR") == "adr" and fold(None) == ""


# --- The test request, and the real Anthropic client against a scripted server ---------------------

def anthropic_server(*answers):
    """The real client; `answers`: (status, JSON) or the events of a stream, one per request."""
    script, seen = list(answers), []

    def handle(request: httpx2.Request) -> httpx2.Response:
        seen.append(json.loads(request.content))
        answer = script.pop(0)
        if isinstance(answer, tuple):
            return httpx2.Response(answer[0], json=answer[1])
        body = "".join(f"event: {e['type']}\ndata: {json.dumps(e)}\n\n" for e in answer)
        return httpx2.Response(200, text=body, headers={"content-type": "text/event-stream"})

    client = anthropic.AsyncAnthropic(api_key=ENV_KEY, max_retries=0,
                                      http_client=httpx2.AsyncClient(transport=httpx2.MockTransport(handle)))
    return client, seen


def streamed(text, model="claude-opus-5-6", stop_reason="end_turn", iterations=None):
    message = {"id": "msg_1", "type": "message", "role": "assistant", "model": model, "content": [], "stop_reason": None,
               "stop_sequence": None, "usage": {"input_tokens": 40, "output_tokens": 1}}
    return [{"type": "message_start", "message": message},
            {"type": "content_block_start", "index": 0, "content_block": {"type": "text", "text": ""}},
            {"type": "content_block_delta", "index": 0, "delta": {"type": "text_delta", "text": text}},
            {"type": "content_block_stop", "index": 0},
            {"type": "message_delta", "delta": {"stop_reason": stop_reason, "stop_sequence": None},
             "usage": {"output_tokens": 12, **({"iterations": iterations} if iterations else {})}},
            {"type": "message_stop"}]


@pytest.mark.anyio
async def test_the_test_request_says_which_model_and_effort_were_used():
    client, seen = anthropic_server(streamed("Confirmed: claude-opus-5-6 at high effort."))
    agent = agent_with(client)
    config = agent.ai.trial({"model": "claude-opus-5-6", "effort": "high"})
    result = await agent.test(config, ANN)
    assert result["ok"] and (result["answered_by"], result["effort"]) == ("claude-opus-5-6", "high")
    assert result["reply"] == "Confirmed: claude-opus-5-6 at high effort." and result["tokens"] == 52
    assert result["cost"] == pytest.approx((40 * 4 + 12 * 20) / 1_000_000)
    # Sent as the chat's questions are, with the settings picked; they aren't saved.
    [sent] = seen
    assert sent["model"] == "claude-opus-5-6" and sent["output_config"] == {"effort": "high"} and "tools" not in sent
    assert "claude-opus-5-6" in sent["messages"][0]["content"] and "high" in sent["messages"][0]["content"]
    assert agent.ai.current().model == "claude-sonnet-5-5"
    [call] = rows(agent)
    assert call["kind"] == "test" and call["user"] == ANN and call["reply"] == result["reply"]


@pytest.mark.anyio
async def test_the_test_request_reports_failures_in_anthropics_words():
    error = {"type": "error", "error": {"type": "invalid_request_error", "message": "Your credit balance is too low."}}
    client, _ = anthropic_server((400, error), streamed("", stop_reason="refusal"))
    agent = agent_with(client)
    result = await agent.test(agent.ai.current(), ANN)
    assert not result["ok"] and result["error"] == "HTTP 400: Your credit balance is too low." and result["answered_by"] is None
    assert (await agent.test(agent.ai.current(), ANN, "es"))["error"].startswith("Los filtros de seguridad")
    assert [c["failed"] for c in rows(agent)] == [True, True]


@pytest.mark.anyio
async def test_when_another_model_answers_each_attempt_has_its_own_price():
    used = {"cache_creation_input_tokens": 0, "cache_read_input_tokens": 0}
    client, _ = anthropic_server(streamed("Hello.", model="claude-opus-4-8", iterations=[
        {"type": "message", "model": "claude-fable-5-2", "input_tokens": 1000, "output_tokens": 0, **used},
        {"type": "fallback_message", "model": "claude-opus-4-8", "input_tokens": 1000, "output_tokens": 100, **used}]))
    agent = agent_with(client, model="claude-fable-5-2")
    result = await agent.test(agent.ai.current(), ANN)
    assert (result["model"], result["answered_by"], result["tokens"]) == ("claude-fable-5-2", "claude-opus-4-8", 2100)
    assert result["cost"] == pytest.approx((1000 * 8 + 1000 * 5 + 100 * 25) / 1_000_000)


@needs_db
@pytest.mark.anyio
async def test_admin_api():
    tag = secrets.token_hex(4)
    directory = UserDirectory(APP_DSN)
    admin = await directory.upsert_admin(f"boss-{tag}@agent.test", "Boss", "boss-password-1")
    env, saved = FakeClient(text_reply("Hello from the env.")), FakeClient(text_reply("Confirmed."))
    app = create_app(Settings(mcp_url="unused", conversations_db=":memory:", app_database_url=APP_DSN,
                              anthropic_api_key=ENV_KEY, fns_secret_key=SECRET), env, toy_server(), lambda key: saved)
    as_admin = {"x-pms-user": admin.email}
    async with httpx2.AsyncClient(transport=httpx2.ASGITransport(app=app), base_url="http://test") as http:
        try:
            await http.post("/api/admin/users", headers=as_admin, json={
                "name": "Ann", "email": f"ann-{tag}@agent.test", "password": "ann-password-1"})
            as_ann = {"x-pms-user": f"ann-{tag}@agent.test"}
            r = await http.post("/api/chat", headers=as_ann, json={"message": "Hi", "hotel": "LIS"})
            assert "Hello from the env." in r.text
            for who in ({}, as_ann):  # administrators only
                assert (await http.post("/api/admin/ai/test", headers=who, json={})).status_code == 403
                assert (await http.get("/api/admin/ai/calls", headers=who)).status_code == 403
                assert (await http.get("/api/admin/ai/calls/1", headers=who)).status_code == 403

            # A key that isn't saved yet is tried, and stays unsaved.
            r = await http.post("/api/admin/ai/test", headers=as_admin, json={"effort": "max", "api_key": NEW_KEY})
            assert r.json()["ok"] and r.json()["effort"] == "max" and saved.messages.requests[0]["output_config"] == {"effort": "max"}
            assert (await http.get("/api/admin/ai", headers=as_admin)).json()["key_source"] == "env"
            assert (await http.post("/api/admin/ai/test", headers=as_admin, json={"model": "gpt-9"})).status_code == 400

            page = (await http.get("/api/admin/ai/calls?sort=user&desc=false&size=1", headers=as_admin)).json()
            assert page["total"] == 2 and [c["request"] for c in page["calls"]] == ["Hi"]
            assert (await http.get(f"/api/admin/ai/calls/{page['calls'][0]['id']}", headers=as_admin)).json()["reply"] == "Hello from the env."
            assert (await http.get("/api/admin/ai/calls/99", headers=as_admin)).status_code == 404
            for bad in ("sort=nothing", "size=1000", "page=0", "seconds_min=-1", "started_from=yesterday"):
                assert (await http.get(f"/api/admin/ai/calls?{bad}", headers=as_admin)).status_code == 422, bad
        finally:
            await directory.close()
            with psycopg.connect(APP_DSN, autocommit=True) as c:
                c.execute("DELETE FROM app.users WHERE email LIKE %s", (f"%-{tag}@agent.test",))
