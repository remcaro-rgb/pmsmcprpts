import asyncio
import json
import sqlite3
from datetime import UTC, datetime, timedelta
from typing import Any
from zoneinfo import ZoneInfo

import httpx2
import pytest

from fakes import FakeClient, text_reply, tool_calls
from pms_agent.app import create_app
from pms_agent.config import Settings
from pms_agent.conversations import Conversation, ConversationStore
from pms_agent.loop import ChatAgent, ToolContext, ToolFailure
from pms_agent.mailer import Mailer
from pms_agent.messages import Messenger, SimulatedWhatsApp, normalize_address, whatsapp_text
from pms_agent.reports import Reports
from pms_agent.scheduler import next_occurrence, valid_zone
from pms_agent.tasks import TaskTools, document_recipe
from pms_agent.uploads import UploadStore
from test_loop import toy_server

pytestmark = pytest.mark.anyio
ANN = "ann@hotel.example"


@pytest.fixture
def anyio_backend():
    return "asyncio"


def test_normalize_address():
    assert normalize_address("email", " Bob@Hotel.Example ") == "bob@hotel.example"
    assert normalize_address("whatsapp", "+57 (300) 123-4567") == "+573001234567"
    assert normalize_address("whatsapp", "0034 600 111 222") == "+34600111222"
    for channel, bad in (("email", "bob@"), ("email", "a b@c.d"), ("whatsapp", "3001234567"), ("whatsapp", "+12"),
                         ("sms", "+573001234567")):
        with pytest.raises(ValueError):
            normalize_address(channel, bad)


def tools(smtp=True, phone="+573001234567"):
    settings = Settings(mcp_url="unused", smtp_host="smtp.example" if smtp else None)
    store = ConversationStore(":memory:")
    wa = SimulatedWhatsApp()
    sent = []
    messenger = Messenger(settings, Mailer(settings, smtp=lambda *a: sent.append(a)), whatsapp=wa)

    async def contacts(email):
        return phone

    return TaskTools(store, messenger, contacts=contacts), store, wa, sent


async def test_subscribe_with_extra_recipients_and_change():
    t, store, _, _ = tools()
    result = await t.call("schedule_task", {
        "title": "Weekly revenue", "request": "Revenue report for last 7 days", "schedule": "weekly",
        "weekday": "monday", "time": "3:00",
        "recipients": [{"channel": "email"}, {"channel": "whatsapp"},
                       {"channel": "email", "address": "Boss@Hotel.example"},
                       {"channel": "whatsapp", "address": "+34 600 111 222"}, {"channel": "email"}]},
        ToolContext(ANN, "en", "fra"))
    sub = result["scheduled"]
    assert sub["weekday"] == "monday" and sub["time"] == "03:00" and sub["hotel"] == "FRA"
    assert sub["recipients"] == [{"channel": "email", "address": ANN},
                                 {"channel": "whatsapp", "address": "+573001234567"},
                                 {"channel": "email", "address": "boss@hotel.example"},
                                 {"channel": "whatsapp", "address": "+34600111222"}]
    changed = await t.call("change_scheduled_task", {
        "id": sub["id"], "time": "08:30", "add_recipients": [{"channel": "email", "address": "cfo@hotel.example"}],
        "remove_recipients": [{"channel": "email", "address": "boss@hotel.example"}]}, ToolContext(ANN))
    assert changed["updated"]["time"] == "08:30" and len(changed["updated"]["recipients"]) == 4
    assert {"channel": "email", "address": "boss@hotel.example"} not in changed["updated"]["recipients"]
    listed = await t.call("list_scheduled_tasks", {}, ToolContext(ANN))
    assert [s["id"] for s in listed["tasks"]] == [sub["id"]]
    # Another user can't touch it.
    with pytest.raises(ToolFailure):
        await t.call("cancel_scheduled_task", {"id": sub["id"]}, ToolContext("bob@hotel.example"))
    await t.call("cancel_scheduled_task", {"id": sub["id"]}, ToolContext(ANN))
    assert store.reports(ANN) == []


async def test_subscribe_rejects_bad_input():
    t, store, _, _ = tools(smtp=False, phone=None)
    base = {"title": "T", "request": "q", "schedule": "daily"}
    for recipients, schedule in (([{"channel": "email"}], "daily"),  # no SMTP
                                 ([{"channel": "whatsapp"}], "daily"),  # no number on file
                                 ([{"channel": "whatsapp", "address": "12345"}], "daily"),
                                 ([], "daily"), ([{"channel": "whatsapp", "address": "+573001234567"}], "hourly")):
        with pytest.raises(ToolFailure):
            await t.call("schedule_task", {**base, "schedule": schedule, "recipients": recipients}, ToolContext(ANN))
    with pytest.raises(ToolFailure):
        await t.call("schedule_task", {**base, "time": "25:00",
                                             "recipients": [{"channel": "whatsapp", "address": "+573001234567"}]}, ToolContext(ANN))
    with pytest.raises(ToolFailure):
        await t.call("schedule_task", {**base, "recipients": [{"channel": "whatsapp", "address": "+573001234567"}]},
                     ToolContext(None))
    assert store.reports(ANN) == []


async def test_scheduled_report_goes_to_every_recipient_at_its_time():
    t, store, wa, sent = tools()
    settings = Settings(mcp_url="unused", smtp_host="smtp.example", site_url="https://h.example")
    answer = "**Revenue** rose.\n\n| Day | Rev |\n|---|---|\n| Mon | 10 |"
    client = FakeClient(text_reply(answer))
    reports = Reports(settings, store, ChatAgent(settings, client, toy_server()),
                      messenger=t.messenger)
    monday = datetime(2026, 11, 30, 2, 59, tzinfo=UTC)  # a Monday
    assert monday.weekday() == 0
    await t.call("schedule_task", {
        "title": "Weekly revenue", "request": "Revenue report", "schedule": "weekly", "weekday": "monday",
        "time": "03:00", "recipients": [{"channel": "email"}, {"channel": "whatsapp", "address": "+34600111222"},
                                        {"channel": "email", "address": "boss@hotel.example"}]}, ToolContext(ANN))
    task = store.reports(ANN)[0]
    store.plan_report(ANN, task["id"], monday)
    assert await reports.run_due(monday) == 0  # 02:59
    assert await reports.run_due(monday.replace(hour=3, minute=0)) == 1
    assert await reports.run_due(monday.replace(hour=3, minute=1)) == 0
    assert await reports.run_due(monday + timedelta(days=1)) == 0  # not until next Monday
    task = store.reports(ANN)[0]
    assert task["last_status"] == "ok" and task["last_run"].startswith("2026-11-30T03:00")
    assert datetime.fromtimestamp(task["next_run"], UTC) == datetime(2026, 12, 7, 3, 0, tzinfo=UTC)
    assert [a[1] for a in sent] == [ANN, "boss@hotel.example"]
    assert wa.outbox[0]["to"] == "+34600111222" and wa.outbox[0]["text"].startswith("*Weekly revenue*")
    assert "*Revenue* rose." in wa.outbox[0]["text"] and "Mon · 10" in wa.outbox[0]["text"]


async def test_a_failed_recipient_does_not_stop_the_others():
    t, store, wa, _ = tools()
    settings = Settings(mcp_url="unused", smtp_host="smtp.example")

    def broken(*a):
        raise OSError("smtp down")

    t.messenger.mailer.smtp = broken
    reports = Reports(settings, store, ChatAgent(settings, FakeClient(text_reply("ok"), text_reply("ok")), toy_server()),
                      messenger=t.messenger)
    report = store.create_report(ANN, "R", "q", None, "en", "daily", recipients=[
        {"channel": "email", "address": ANN}, {"channel": "whatsapp", "address": "+34600111222"}])
    await reports.send(ANN, report)
    assert len(wa.outbox) == 1
    assert (store.report(ANN, report["id"])["last_status"], store.report(ANN, report["id"])["last_detail"]) == ("partial", ANN)
    only_email = store.create_report(ANN, "R2", "q", None, "en", "daily", recipients=[{"channel": "email", "address": ANN}])
    with pytest.raises(RuntimeError):
        await reports.send(ANN, only_email)


def test_whatsapp_text_is_trimmed():
    text = whatsapp_text("T", "x" * 5000, [("a.xlsx", "x/y", b"")], "https://h.example")
    assert len(text) < 4100 and "a.xlsx" in text


async def test_the_assistant_subscribes_through_the_chat():
    t, store, _, _ = tools()
    args = {"title": "Revenue", "request": "Revenue report last 7 days", "schedule": "daily",
            "recipients": [{"channel": "email"}]}
    client = FakeClient(tool_calls(("s1", "schedule_task", args)), text_reply("Done: every day."))
    agent = ChatAgent(Settings(mcp_url="unused"), client, toy_server(), local_tools=t)
    conv = Conversation("c1", ANN)
    events = [e async for e in agent.run_turn(conv, "Send me revenue daily", ANN, "en", "fra")]
    names = [e["event"] for e in events]
    assert "tool_result" in names and names[-1] == "done"
    assert "schedule_task" in {x["name"] for x in client.messages.requests[0]["tools"]}
    assert [r["hotel"] for r in store.reports(ANN)] == ["FRA"]
    # A saved report running by itself, or an anonymous visitor, doesn't get the tools.
    client = FakeClient(text_reply("x"))
    agent = ChatAgent(Settings(mcp_url="unused"), client, toy_server(), local_tools=t)
    _ = [e async for e in agent.run_turn(Conversation("c2", ANN), "q", ANN, "en", scheduled=True)]
    assert "schedule_task" not in {x["name"] for x in client.messages.requests[0]["tools"]}


def test_next_occurrence_is_on_the_users_clock():
    bogota, madrid = ZoneInfo("America/Bogota"), ZoneInfo("Europe/Madrid")
    # Sunday 9 PM in Bogota is Monday 02:00 UTC.
    wednesday = datetime(2026, 12, 23, 16, 0, tzinfo=UTC)
    run = next_occurrence(wednesday, "weekly", 6, "21:00", bogota)
    assert run.isoformat() == "2026-12-27T21:00:00-05:00"
    assert next_occurrence(run, "weekly", 6, "21:00", bogota).isoformat() == "2027-01-03T21:00:00-05:00"
    # Today if the time hasn't passed yet on that clock, else tomorrow.
    assert next_occurrence(wednesday, "daily", 0, "11:30", bogota).day == 23
    assert next_occurrence(wednesday, "daily", 0, "10:30", bogota).day == 24
    assert next_occurrence(wednesday, "monthly", 0, "07:00", bogota).isoformat() == "2027-01-01T07:00:00-05:00"
    assert next_occurrence(wednesday, "none", 0, "07:00", bogota) is None
    # 07:00 stays 07:00 when daylight saving starts (29 March 2026 in Madrid).
    run = next_occurrence(datetime(2026, 3, 28, 12, 0, tzinfo=UTC), "daily", 0, "07:00", madrid)
    assert run.isoformat() == "2026-03-29T07:00:00+02:00"
    assert valid_zone("America/Bogota") and not valid_zone("Mars/Base") and not valid_zone("../etc") and not valid_zone(None)


async def test_a_failed_run_is_tried_again_and_then_waits_for_its_next_time():
    t, store, _, sent = tools()
    settings = Settings(mcp_url="unused", smtp_host="smtp.example")
    client = FakeClient(*[RuntimeError("down")] * 3, text_reply("ok"))
    reports = Reports(settings, store, ChatAgent(settings, client, toy_server()), messenger=t.messenger)
    task = store.create_report(ANN, "Daily", "q", None, "en", "daily", at="09:00", timezone="America/Bogota")
    now = datetime(2026, 12, 23, 14, 0, tzinfo=UTC)  # 09:00 in Bogota
    store.plan_report(ANN, task["id"], now - timedelta(hours=1))
    for _ in range(2):  # two more tries, ten minutes apart
        assert await reports.run_due(now) == 0
        assert store.report(ANN, task["id"])["last_status"] == "error"
        assert await reports.run_due(now + timedelta(minutes=10)) == 0  # ten since it failed, not since it was due
        now += timedelta(minutes=11)
    assert await reports.run_due(now) == 0 and client.messages.script  # the third failure
    after = store.report(ANN, task["id"])
    assert datetime.fromtimestamp(after["next_run"], UTC) == datetime(2026, 12, 24, 14, 0, tzinfo=UTC) and sent == []
    assert await reports.run_due(datetime(2026, 12, 24, 14, 0, tzinfo=UTC)) == 1
    assert store.report(ANN, task["id"])["last_status"] == "ok" and len(sent) == 1


async def test_a_task_runs_for_the_hotel_and_period_it_was_asked_about():
    t, store, _, _ = tools()
    client = FakeClient(text_reply("Fine."))
    settings = Settings(mcp_url="unused", smtp_host="smtp.example")
    reports = Reports(settings, store, ChatAgent(settings, client, toy_server()), messenger=t.messenger)
    task = store.create_report(ANN, "Occupancy", "How is occupancy?", "lis", "en", "daily", period="last_month")
    await reports.send(ANN, task)
    system = client.messages.requests[0]["system"]
    assert "The user has hotel LIS selected" in system and "key figures are showing last month" in system


async def test_a_retry_waits_from_when_the_run_failed():
    t, store, _, _ = tools()

    class Slow:
        async def run_turn(self, *args, **kwargs):
            await asyncio.sleep(5)
            yield {"event": "done", "data": {}}

    reports = Reports(Settings(mcp_url="unused", smtp_host="smtp.example"), store, Slow(), messenger=t.messenger)
    reports.TIMEOUT = 0.3
    task = store.create_report(ANN, "Daily", "q", None, "en", "daily", at="09:00", timezone="America/Bogota")
    now = datetime(2026, 12, 23, 14, 0, tzinfo=UTC)
    store.plan_report(ANN, task["id"], now - timedelta(hours=1))
    assert await reports.run_due(now) == 0
    after = store.report(ANN, task["id"])
    assert after["last_detail"] == "timeout"
    assert after["next_run"] >= now.timestamp() + reports.TIMEOUT + reports.RETRY_AFTER


async def test_pausing_and_resuming():
    t, store, _, _ = tools()
    made = await t.call("schedule_task", {"title": "T", "request": "q", "schedule": "daily", "time": "9:00",
                                          "recipients": [{"channel": "email"}]}, ToolContext(ANN, timezone="America/Bogota"))
    task = made["scheduled"]
    assert task["timezone"] == "America/Bogota" and task["next_run"].endswith("09:00") and "note" not in made
    paused = await t.call("change_scheduled_task", {"id": task["id"], "paused": True}, ToolContext(ANN))
    assert paused["updated"]["next_run"] is None
    assert store.due_reports(datetime.now(UTC).timestamp() + 1e7) == []
    resumed = await t.call("change_scheduled_task", {"id": task["id"], "paused": False, "request": "q2"}, ToolContext(ANN))
    assert resumed["updated"]["next_run"] and resumed["updated"]["request"] == "q2"
    # WhatsApp has no provider yet, and the assistant is told to say so.
    changed = await t.call("change_scheduled_task", {"id": task["id"], "add_recipients": [{"channel": "whatsapp"}]},
                           ToolContext(ANN))
    assert "simulated" in changed["note"]
    with pytest.raises(ToolFailure):  # which day?
        await t.call("schedule_task", {"title": "T", "request": "q", "schedule": "weekly",
                                       "recipients": [{"channel": "email"}]}, ToolContext(ANN))


def test_reports_saved_before_tasks_keep_their_schedule(tmp_path):
    path = str(tmp_path / "old.sqlite")
    db = sqlite3.connect(path)
    db.execute("CREATE TABLE reports (id TEXT PRIMARY KEY, owner TEXT NOT NULL, title TEXT NOT NULL, question TEXT NOT NULL,"
               " hotel TEXT NOT NULL DEFAULT '', language TEXT NOT NULL DEFAULT 'en', schedule TEXT NOT NULL DEFAULT 'none',"
               " weekday INTEGER NOT NULL DEFAULT 0, created REAL NOT NULL, last_run TEXT NOT NULL DEFAULT '')")
    db.execute("INSERT INTO reports VALUES ('rep_1', ?, 'Old', 'q', 'FRA', 'es', 'daily', 0, 1.0, '2026-12-22')", (ANN,))
    db.commit()
    db.close()
    store = ConversationStore(path, default_time="06:30", default_zone="America/Bogota")
    report = store.report(ANN, "rep_1")
    assert report["time"] == "06:30" and report["timezone"] == "America/Bogota" and report["recipients"] == []
    run = datetime.fromtimestamp(report["next_run"], ZoneInfo("America/Bogota"))
    assert run.strftime("%H:%M") == "06:30" and run > datetime.now(UTC)


DS1, DS2, CHART, DECK = "ds_" + "1" * 16, "ds_" + "2" * 16, "c" * 32, "d" * 32


def deck_conversation():
    """A conversation that queried twice, charted one result and made a deck; the other query is unrelated."""
    def call(id_, name, input_):
        return {"role": "assistant", "content": [{"type": "tool_use", "id": id_, "name": name, "input": input_}]}

    def result(id_, value):
        text = value if isinstance(value, str) else json.dumps(value, separators=(",", ":"))
        return {"role": "user", "content": [{"type": "tool_result", "tool_use_id": id_, "content": text}]}

    return [
        {"role": "user", "content": "Make a sales deck"},
        call("a", "run_sql", {"query": "SELECT 1 AS other"}), result("a", {"dataset_id": DS2, "rows": []}),
        # A long result is cut off, so it isn't JSON any more.
        call("b", "run_sql", {"query": "SELECT sales"}), result("b", '{"dataset_id":"%s","rows":[[1],[2' % DS1),
        call("c", "make_chart", {"dataset_id": DS1, "title": "Sales"}),
        result("c", {"chart_id": CHART, "file": {"file_id": CHART, "filename": "Sales.png"}}),
        call("d", "make_presentation", {"title": "Sales", "slides": [{"kind": "chart", "chart_id": CHART},
                                                                    {"kind": "table", "table": {"dataset_id": DS1}}]}),
        result("d", {"file": {"file_id": DECK, "filename": "Sales.pptx"}, "slides": 3}),
        {"role": "assistant", "content": [{"type": "text", "text": "Done."}]},
    ]


def test_document_recipe_keeps_only_the_steps_behind_the_document():
    recipe = document_recipe(deck_conversation(), DECK)
    assert recipe["filename"] == "Sales.pptx" and [s["tool"] for s in recipe["steps"]] == [
        "run_sql", "make_chart", "make_presentation"]
    assert recipe["steps"][1]["input"]["dataset_id"] == "<result of step 1>"
    slides = recipe["steps"][2]["input"]["slides"]
    assert slides[0]["chart_id"] == "<result of step 2>" and slides[1]["table"]["dataset_id"] == "<result of step 1>"
    assert document_recipe(deck_conversation(), CHART) is None  # a chart isn't a document
    assert document_recipe(deck_conversation(), "e" * 32) is None


def deck_server(directory):
    """A toy MCP server whose make_presentation saves a file where the agent finds it."""
    server = toy_server()

    @server.tool()
    async def make_chart(dataset_id: str) -> dict[str, Any]:
        """Chart."""
        return save(CHART, "Sales.png", "image/png")

    @server.tool()
    async def make_presentation(title: str, chart_id: str) -> dict[str, Any]:
        """Deck."""
        return save(DECK, "Sales.pptx", "application/pptx")

    def save(file_id, filename, mime):
        (directory / file_id).write_bytes(b"PK")
        (directory / f"{file_id}.json").write_text(json.dumps({"filename": filename, "mime": mime}))
        return {"file": {"file_id": file_id, "filename": filename}}

    return server


async def test_a_deck_from_the_chat_is_made_again_and_attached(tmp_path):
    t, store, _, sent = tools()
    made = await t.call("schedule_task", {
        "title": "Sales deck", "request": "Sales presentation", "document_file_id": DECK, "schedule": "weekly",
        "weekday": "sunday", "time": "21:00", "recipients": [{"channel": "email"}]},
        ToolContext(ANN, "es", "FRA", "America/Bogota", deck_conversation()))
    assert made["scheduled"]["document"] == "Sales.pptx" and made["scheduled"]["next_run"].startswith("Sunday")
    settings = Settings(mcp_url="unused", smtp_host="smtp.example", artifacts_dir=str(tmp_path))
    client = FakeClient(tool_calls(("1", "make_chart", {"dataset_id": "x"})),
                        tool_calls(("2", "make_presentation", {"title": "Sales", "chart_id": CHART})),
                        text_reply("Ventas al día."), text_reply("No pude."))
    reports = Reports(settings, store, ChatAgent(settings, client, deck_server(tmp_path)), messenger=t.messenger)
    task = store.reports(ANN)[0]
    await reports.send(ANN, task)
    # The run is told how the deck was made, and only the deck is attached: its chart is inside.
    asked = client.messages.requests[0]["messages"][0]["content"]
    assert asked.startswith("Sales presentation") and "<document_to_repeat>" in asked and "SELECT sales" in asked
    assert "SELECT 1 AS other" not in asked and "running by itself" in client.messages.requests[0]["system"]
    _, to, subject, text, body, files = sent[0]
    assert to == ANN and [f[0] for f in files] == ["Sales.pptx"] and text.count("Ventas al día.") == 1
    assert "todos los domingos a las 21:00" in body
    # A run without the document isn't sent.
    with pytest.raises(RuntimeError):
        await reports.send(ANN, task)
    assert len(sent) == 1 and store.reports(ANN)[0]["last_detail"] == "document"


async def test_the_attached_template_is_kept_with_the_task(tmp_path):
    t, store, _, sent = tools()
    t.uploads = UploadStore(tmp_path)
    upload = t.uploads.save(ANN, "layout.csv", b"a,b\n1,2\n")["file_id"]
    messages = [
        {"role": "assistant", "content": [{"type": "tool_use", "id": "f", "name": "fill_spreadsheet",
                                           "input": {"file_id": upload, "writes": []}}]},
        {"role": "user", "content": [{"type": "tool_result", "tool_use_id": "f",
                                      "content": json.dumps({"file": {"file_id": DECK, "filename": "Budget.xlsx"}})}]}]
    args = {"title": "Budget", "request": "Fill my template", "document_file_id": DECK, "schedule": "daily",
            "recipients": [{"channel": "email"}]}
    with pytest.raises(ToolFailure):  # someone else's attached file
        await t.call("schedule_task", args, ToolContext("bob@hotel.example", messages=messages))
    await t.call("schedule_task", args, ToolContext(ANN, messages=messages))
    t.uploads._remove(upload)  # it expires after a day
    settings = Settings(mcp_url="unused", smtp_host="smtp.example", artifacts_dir=str(tmp_path))
    client = FakeClient(text_reply("x"))
    reports = Reports(settings, store, ChatAgent(settings, client, toy_server()), messenger=t.messenger)
    with pytest.raises(RuntimeError):
        await reports.send(ANN, store.reports(ANN)[0])
    asked = client.messages.requests[0]["messages"][0]["content"]
    fresh = asked.split("file_id ")[-1][:32]
    assert "<the attached template>" in asked and upload not in asked
    assert t.uploads.read(fresh, ANN) == ("layout.csv", b"a,b\n1,2\n")


async def test_tasks_api(tmp_path):
    settings = Settings(mcp_url="unused", conversations_db=str(tmp_path / "c.sqlite"), smtp_host="smtp.example",
                        artifacts_dir=str(tmp_path), timezone="Europe/Madrid")
    saved = ConversationStore(settings.conversations_db)
    conv = saved.get_or_create(None, ANN)
    conv.messages = deck_conversation()
    saved.save_turn(conv, "Make a sales deck", [])
    app = create_app(settings, FakeClient(), toy_server())
    ann, bob = {"x-pms-user": ANN}, {"x-pms-user": "bob@hotel.example"}
    body = {"title": "Deck", "question": "Make a sales deck", "language": "es", "schedule": "weekly", "weekday": 6,
            "time": "21:00", "timezone": "America/Bogota", "recipients": [{"channel": "email"},
                                                                         {"channel": "email", "address": "Boss@Hotel.example"}],
            "conversation_id": conv.id, "document": DECK}
    async with httpx2.AsyncClient(transport=httpx2.ASGITransport(app=app), base_url="http://t") as http:
        r = await http.post("/api/reports", headers=ann, json=body)
        assert r.status_code == 201
        task = r.json()
        assert task["document"] == "Sales.pptx" and [x["address"] for x in task["recipients"]] == [ANN, "boss@hotel.example"]
        run = datetime.fromtimestamp(task["next_run"], ZoneInfo("America/Bogota"))
        assert run.weekday() == 6 and run.strftime("%H:%M") == "21:00"
        assert "steps" not in r.text  # how it's made stays on the server
        # Someone else's conversation, a document it doesn't have, a wrong address, a wrong time.
        assert (await http.post("/api/reports", headers=bob, json=body)).status_code == 404
        r = await http.post("/api/reports", headers=ann, json={**body, "document": "e" * 32})
        assert r.status_code == 400 and "programar" in r.json()["detail"]
        r = await http.post("/api/reports", headers=ann, json={**body, "recipients": [{"channel": "email", "address": "x@"}]})
        assert r.status_code == 400 and "x@" in r.json()["detail"]
        assert (await http.post("/api/reports", headers=ann, json={**body, "time": "25:00"})).status_code == 422
        url = f"/api/reports/{task['id']}"
        r = await http.patch(url, headers=ann, json={"paused": True})
        assert r.json()["paused"] is True and r.json()["next_run"] is None
        r = await http.patch(url, headers=ann, json={"paused": False, "schedule": "daily", "time": "08:15",
                                                     "timezone": "Mars/Base", "recipients": [{"channel": "email"}]})
        assert r.json()["time"] == "08:15" and r.json()["timezone"] == "America/Bogota" and len(r.json()["recipients"]) == 1
        listed = (await http.get("/api/reports", headers=ann)).json()
        assert listed["whatsapp_simulated"] is True and len(listed["reports"]) == 1
        # A task without a time zone runs on the hotels' clock.
        r = await http.post("/api/reports", headers=ann, json={"title": "T", "question": "q", "schedule": "daily"})
        assert r.json()["timezone"] == "Europe/Madrid" and r.json()["time"] == "07:00"
