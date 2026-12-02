from datetime import datetime
from zoneinfo import ZoneInfo

import pytest

from fakes import FakeClient, text_reply, tool_calls
from pms_agent.config import Settings
from pms_agent.conversations import Conversation, ConversationStore
from pms_agent.loop import ChatAgent
from pms_agent.messages import Messenger, SimulatedWhatsApp, normalize_address, whatsapp_text
from pms_agent.reports import Reports
from pms_agent.subscriptions import SubscriptionTools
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
    messenger = Messenger(settings, email_sender=lambda *a: sent.append(a), whatsapp=wa)

    async def contacts(email):
        return phone

    return SubscriptionTools(store, messenger, "07:00", contacts), store, wa, sent


async def test_subscribe_with_extra_recipients_and_change():
    t, store, _, _ = tools()
    result = await t.call("subscribe_to_report", {
        "title": "Weekly revenue", "question": "Revenue report for last 7 days", "schedule": "weekly",
        "weekday": "monday", "time": "3:00",
        "recipients": [{"channel": "email"}, {"channel": "whatsapp"},
                       {"channel": "email", "address": "Boss@Hotel.example"},
                       {"channel": "whatsapp", "address": "+34 600 111 222"}, {"channel": "email"}]},
        ANN, "en", "fra")
    sub = result["subscribed"]
    assert sub["weekday"] == "monday" and sub["time"] == "03:00" and sub["hotel"] == "FRA"
    assert sub["recipients"] == [{"channel": "email", "address": ANN},
                                 {"channel": "whatsapp", "address": "+573001234567"},
                                 {"channel": "email", "address": "boss@hotel.example"},
                                 {"channel": "whatsapp", "address": "+34600111222"}]
    changed = await t.call("change_report_subscription", {
        "id": sub["id"], "time": "08:30", "add_recipients": [{"channel": "email", "address": "cfo@hotel.example"}],
        "remove_recipients": [{"channel": "email", "address": "boss@hotel.example"}]}, ANN, "en", None)
    assert changed["updated"]["time"] == "08:30" and len(changed["updated"]["recipients"]) == 4
    assert {"channel": "email", "address": "boss@hotel.example"} not in changed["updated"]["recipients"]
    listed = await t.call("list_report_subscriptions", {}, ANN, "en", None)
    assert [s["id"] for s in listed["subscriptions"]] == [sub["id"]]
    # Another user can't touch it.
    from pms_agent.loop import ToolFailure
    with pytest.raises(ToolFailure):
        await t.call("cancel_report_subscription", {"id": sub["id"]}, "bob@hotel.example", "en", None)
    await t.call("cancel_report_subscription", {"id": sub["id"]}, ANN, "en", None)
    assert store.reports(ANN) == []


async def test_subscribe_rejects_bad_input():
    from pms_agent.loop import ToolFailure
    t, store, _, _ = tools(smtp=False, phone=None)
    base = {"title": "T", "question": "q", "schedule": "daily"}
    for recipients, schedule in (([{"channel": "email"}], "daily"),  # no SMTP
                                 ([{"channel": "whatsapp"}], "daily"),  # no number on file
                                 ([{"channel": "whatsapp", "address": "12345"}], "daily"),
                                 ([], "daily"), ([{"channel": "whatsapp", "address": "+573001234567"}], "hourly")):
        with pytest.raises(ToolFailure):
            await t.call("subscribe_to_report", {**base, "schedule": schedule, "recipients": recipients}, ANN, "en", None)
    with pytest.raises(ToolFailure):
        await t.call("subscribe_to_report", {**base, "time": "25:00",
                                             "recipients": [{"channel": "whatsapp", "address": "+573001234567"}]}, ANN, "en", None)
    with pytest.raises(ToolFailure):
        await t.call("subscribe_to_report", {**base, "recipients": [{"channel": "whatsapp", "address": "+573001234567"}]},
                     None, "en", None)
    assert store.reports(ANN) == []


async def test_scheduled_report_goes_to_every_recipient_at_its_time():
    t, store, wa, sent = tools()
    settings = Settings(mcp_url="unused", smtp_host="smtp.example", site_url="https://h.example")
    answer = "**Revenue** rose.\n\n| Day | Rev |\n|---|---|\n| Mon | 10 |"
    client = FakeClient(text_reply(answer))
    reports = Reports(settings, store, ChatAgent(settings, client, toy_server()), ZoneInfo("UTC"),
                      messenger=t.messenger)
    zone = ZoneInfo("UTC")
    monday = datetime(2026, 11, 30, 2, 59, tzinfo=zone)  # a Monday
    assert monday.weekday() == 0
    await t.call("subscribe_to_report", {
        "title": "Weekly revenue", "question": "Revenue report", "schedule": "weekly", "weekday": "monday",
        "time": "03:00", "recipients": [{"channel": "email"}, {"channel": "whatsapp", "address": "+34600111222"},
                                        {"channel": "email", "address": "boss@hotel.example"}]}, ANN, "en", None)
    assert await reports.run_due(monday) == 0  # 02:59
    assert await reports.run_due(monday.replace(hour=3, minute=0)) == 1
    assert await reports.run_due(monday.replace(hour=3, minute=1)) == 0
    assert await reports.run_due(monday.replace(day=7, hour=3)) == 0  # sent today; next Monday it is again
    assert [a[1] for a in sent] == [ANN, "boss@hotel.example"]
    assert wa.outbox[0]["to"] == "+34600111222" and wa.outbox[0]["text"].startswith("*Weekly revenue*")
    assert "*Revenue* rose." in wa.outbox[0]["text"] and "Mon · 10" in wa.outbox[0]["text"]


async def test_a_failed_recipient_does_not_stop_the_others():
    t, store, wa, _ = tools()
    settings = Settings(mcp_url="unused", smtp_host="smtp.example")

    def broken(*a):
        raise OSError("smtp down")

    t.messenger.email_sender = broken
    reports = Reports(settings, store, ChatAgent(settings, FakeClient(text_reply("ok"), text_reply("ok")), toy_server()),
                      ZoneInfo("UTC"), messenger=t.messenger)
    report = store.create_report(ANN, "R", "q", None, "en", "daily", recipients=[
        {"channel": "email", "address": ANN}, {"channel": "whatsapp", "address": "+34600111222"}])
    await reports.send(ANN, report)
    assert len(wa.outbox) == 1
    only_email = store.create_report(ANN, "R2", "q", None, "en", "daily", recipients=[{"channel": "email", "address": ANN}])
    with pytest.raises(RuntimeError):
        await reports.send(ANN, only_email)


def test_whatsapp_text_is_trimmed():
    text = whatsapp_text("T", "x" * 5000, [("a.xlsx", "x/y", b"")], "https://h.example")
    assert len(text) < 4100 and "a.xlsx" in text


async def test_the_assistant_subscribes_through_the_chat():
    t, store, _, _ = tools()
    args = {"title": "Revenue", "question": "Revenue report last 7 days", "schedule": "daily",
            "recipients": [{"channel": "email"}]}
    client = FakeClient(tool_calls(("s1", "subscribe_to_report", args)), text_reply("Done: every day."))
    agent = ChatAgent(Settings(mcp_url="unused"), client, toy_server(), local_tools=t)
    conv = Conversation("c1", ANN)
    events = [e async for e in agent.run_turn(conv, "Send me revenue daily", ANN, "en", "fra")]
    names = [e["event"] for e in events]
    assert "tool_result" in names and names[-1] == "done"
    assert "subscribe_to_report" in {x["name"] for x in client.messages.requests[0]["tools"]}
    assert [r["hotel"] for r in store.reports(ANN)] == ["FRA"]
    # A saved report running by itself, or an anonymous visitor, doesn't get the tools.
    client = FakeClient(text_reply("x"))
    agent = ChatAgent(Settings(mcp_url="unused"), client, toy_server(), local_tools=t)
    _ = [e async for e in agent.run_turn(Conversation("c2", ANN), "q", ANN, "en", scheduled=True)]
    assert "subscribe_to_report" not in {x["name"] for x in client.messages.requests[0]["tools"]}
