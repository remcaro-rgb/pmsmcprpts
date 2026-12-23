"""Emails through Resend, and their design: what administrators set in the Admin page."""

import base64
import email
import json
import os
import random
import re
import secrets
from email.policy import default as mail_policy

import httpx2
import psycopg
import pytest
from pydantic import ValidationError

from fakes import FakeClient, refusal, text_reply, tool_calls
from pms_agent import mailer as mailer_module
from pms_agent.api_log import ApiLog, CallQuery
from pms_agent.app import create_app
from pms_agent.config import Settings
from pms_agent.conversations import ConversationStore
from pms_agent.loop import ChatAgent
from pms_agent.mail_ai import SUBMIT, TOOL, DesignError, redesign
from pms_agent.mail_design import Block, Design, Palette, contrast, for_browser, render, render_text
from pms_agent.mail_samples import sample
from pms_agent.mailer import MailError, Mailer
from pms_agent.prompts import MESSAGES
from pms_agent.users import UserDirectory, UserError
from test_loop import toy_server

APP_DSN = os.environ.get("PMS_TEST_APP_DATABASE_URL")
needs_db = pytest.mark.skipif(not APP_DSN, reason="PMS_TEST_APP_DATABASE_URL not set")
SECRET = "test-secret-key-at-least-32-chars!"
KEY = "re_AbCd1234_EfGh5678IjKl"
BOSS = "boss@x.test"
SETTINGS = Settings(mcp_url="unused", fns_secret_key=SECRET, smtp_host="smtp.example", smtp_from="old@hotel.example")
DARK = Design(background="#000000", card="#101828", accent="#F59E0B", font="classic", corners="square", blocks=[
    Block(type="logo", align="center", background="#0468BF"), Block(type="text", text="**Hola**\n[Goliatt](https://goliatt.example/a?b=1&c=2)"),
    Block(type="content"), Block(type="button", text="Ver <todo>"), Block(type="footer", text="Equipo Goliatt")])


@pytest.fixture
def anyio_backend():
    return "asyncio"


@pytest.fixture(autouse=True)
def no_waiting(monkeypatch):
    async def sleep(seconds):
        waits.append(seconds)

    waits: list[float] = []
    monkeypatch.setattr(mailer_module.asyncio, "sleep", sleep)
    return waits


class FakeResend:
    """Resend's API: one verified domain, and an answer per email from `script` (sent when it's empty)."""

    def __init__(self, *script, domains=(("hotel.example", "verified"), ("new.example", "pending"))):
        self.script, self.domains, self.sent, self.requests = list(script), domains, [], []
        self.transport = httpx2.MockTransport(self.answer)

    def answer(self, request: httpx2.Request) -> httpx2.Response:
        self.requests.append(request)
        if request.headers["authorization"] != f"Bearer {KEY}":
            return error(401, "validation_error", "API key is invalid")
        if request.url.path == "/domains":
            if isinstance(self.domains, httpx2.Response):
                return self.domains
            return httpx2.Response(200, json={"object": "list", "data": [{"name": n, "status": s} for n, s in self.domains]})
        reply = self.script.pop(0) if self.script else httpx2.Response(200, json={"id": "e1"})
        if isinstance(reply, Exception):
            raise reply
        if reply.is_success:
            self.sent.append(json.loads(request.content))
        return reply


def error(status: int, name: str, message: str, **headers) -> httpx2.Response:
    return httpx2.Response(status, json={"statusCode": status, "name": name, "message": message}, headers=headers)


async def configured(resend: FakeResend, name="Goliatt", address="reports@hotel.example", settings=SETTINGS) -> Mailer:
    mailer = Mailer(settings, ConversationStore(":memory:"), resend.transport, smtp=lambda *a: pytest.fail("sent by SMTP"))
    await mailer.update({"api_key": KEY, "from_name": name, "from_address": address}, BOSS)
    return mailer


# ---------- sending ----------

@pytest.mark.anyio
async def test_emails_go_through_resend_once_it_is_set_up():
    resend, by_smtp = FakeResend(), []
    mailer = Mailer(SETTINGS, ConversationStore(":memory:"), resend.transport, smtp=lambda *a: by_smtp.append(a))
    assert mailer.via == "smtp" and mailer.public()["smtp_from"] == "old@hotel.example"
    await mailer.send("ann@x.test", "Hi", "text", "<p>html</p>")
    assert len(by_smtp) == 1 and not resend.requests

    shown = await mailer.update({"api_key": f" {KEY}\n", "from_name": "Goliatt Hotel", "from_address": "Reports@Hotel.example "}, BOSS)
    assert shown["via"] == "resend" and shown["domain"] == "verified" and shown["key_hint"] == "re_••••••••IjKl"
    # The key is only kept encrypted, and never shown.
    assert KEY not in str(shown) and KEY not in str(mailer.store.settings())
    html = render(sample("task", "en", "Ann", "ann@x.test", "https://site", "07:00"))
    await mailer.send("ann@x.test", "Two\nlines", "text", html, [("a.xlsx", "application/vnd.ms-excel", b"PK")])
    (mail,), request = resend.sent, resend.requests[-1]
    assert mail["from"] == "Goliatt Hotel <reports@hotel.example>" and mail["to"] == ["ann@x.test"]
    assert mail["subject"] == "Two lines" and mail["text"] == "text"
    logo, file = mail["attachments"]
    assert logo["content_id"] == "goliatt-both-color" and f'src="cid:{logo["content_id"]}"' in mail["html"]
    assert base64.b64decode(logo["content"]).startswith(b"\x89PNG")
    assert (file["filename"], base64.b64decode(file["content"])) == ("a.xlsx", b"PK") and "content_id" not in file
    assert request.headers["user-agent"] and request.headers["idempotency-key"]
    assert len(by_smtp) == 1

    # Without the key, the .env's server again.
    assert (await mailer.update({"api_key": ""}, BOSS))["via"] == "smtp"


@pytest.mark.anyio
async def test_a_busy_resend_is_asked_again_and_sends_once(no_waiting):
    resend = FakeResend(error(429, "rate_limit_exceeded", "Too many requests", **{"retry-after": "2"}), httpx2.ConnectError("lost"))
    mailer = await configured(resend, name="Hotel, S.A.")
    await mailer.send("ann@x.test", "S", "t", "<p>h</p>")
    tries = [r for r in resend.requests if r.url.path == "/emails"]
    assert len(tries) == 3 and len({r.headers["idempotency-key"] for r in tries}) == 1 and no_waiting == [2.0, 1.0]
    assert resend.sent[0]["from"] == '"Hotel, S.A." <reports@hotel.example>' and "attachments" not in resend.sent[0]


@pytest.mark.anyio
@pytest.mark.parametrize("answers, says", [
    ([error(403, "validation_error", "The hotel.example domain is not verified. Please, add and verify your domain")], "verify its domain"),
    ([error(403, "validation_error", "You can only send testing emails to your own email address (x@y.z).")], "only delivers to the email of your own"),
    ([error(401, "validation_error", "API key is invalid")], "refused the API key"),
    ([error(403, "invalid_api_key", "API key is invalid")], "refused the API key"),
    ([error(429, "daily_quota_exceeded", "You have reached your daily quota")], "sending limit"),
    ([error(422, "validation_error", "Invalid `to` field.")], "refused the email: Invalid `to` field."),
    ([httpx2.Response(503, text="<html>")] * 3, "didn't answer"),
    ([httpx2.ConnectTimeout("slow")] * 3, "didn't answer"),
])
async def test_what_went_wrong_is_said_in_words(answers, says):
    resend = FakeResend(*answers)
    mailer = await configured(resend)
    with pytest.raises(MailError) as e:
        await mailer.send("ann@x.test", "S", "t", "<p>h</p>")
    assert says in e.value.say("en") and e.value.say("es") != e.value.say("en")
    assert not resend.sent and not resend.script


@pytest.mark.anyio
async def test_a_wrong_key_or_sender_changes_nothing():
    resend = FakeResend()
    mailer = await configured(resend)
    before = mailer.store.settings()
    for change, says in [({"api_key": "re_another_key_that_is_wrong"}, "refused the API key"),
                         ({"api_key": "sk-ant-not-from-resend"}, "start with re_"), ({"api_key": "re_with spaces in it"}, "start with re_"),
                         ({"from_address": "not an address"}, "Enter the address"), ({"from_address": ""}, "Enter the address"),
                         ({"from_name": 'A <b@c.d>'}, "sender's name"), ({"from_name": "A\nBcc: x@y.z"}, "sender's name")]:
        with pytest.raises(UserError, match=re.escape(says)):
            await mailer.update(change, BOSS)
    assert mailer.store.settings() == before
    unsafe = Mailer(Settings(mcp_url="unused", fns_secret_key=""), ConversationStore(":memory:"), resend.transport)
    assert unsafe.public()["can_save_key"] is False and unsafe.via == "none"
    with pytest.raises(UserError, match="FNS_SECRET_KEY"):
        await unsafe.update({"api_key": KEY, "from_address": "a@hotel.example"}, BOSS)
    with pytest.raises(MailError, match="isn't set up"):
        await unsafe.send("ann@x.test", "S", "t", "h")


@pytest.mark.anyio
@pytest.mark.parametrize("domains, address, says", [
    ([("hotel.example", "verified")], "a@hotel.example", "verified"),
    ([("hotel.example", "verified")], "a@mail.hotel.example", "unverified"),
    ([("hotel.example", "pending")], "a@hotel.example", "unverified"),
    ([], "onboarding@resend.dev", "testing"),
    # A key that may only send can't list the domains: it's still a good key.
    (error(401, "restricted_api_key", "This API key is restricted to only send emails"), "a@hotel.example", "unknown"),
    (httpx2.Response(500, text="oops"), "a@hotel.example", "unknown"),
    (httpx2.Response(200, text="not json"), "a@hotel.example", "unknown"),
])
async def test_whether_resend_can_send_from_the_address(domains, address, says):
    resend = FakeResend(domains=domains)
    mailer = Mailer(SETTINGS, ConversationStore(":memory:"), resend.transport)
    assert (await mailer.update({"api_key": KEY, "from_address": address}, BOSS))["domain"] == says
    assert mailer.via == "resend" and not resend.sent


@pytest.mark.anyio
async def test_a_key_that_cannot_be_read_any_more_falls_back_to_smtp():
    mailer = await configured(FakeResend())
    changed = Mailer(Settings(**{**SETTINGS.__dict__, "fns_secret_key": "another-secret-key-of-32-chars-or-more"}), mailer.store)
    assert changed.via == "smtp" and changed.public()["key_unreadable"] is True


def test_smtp_emails_carry_the_logo_inside(monkeypatch):
    sent = []

    class FakeSMTP:
        def __init__(self, *a, **k):
            pass

        def __enter__(self):
            return self

        def __exit__(self, *exc):
            return False

        def send_message(self, msg):
            sent.append(msg.as_bytes())

    monkeypatch.setattr(mailer_module.smtplib, "SMTP", FakeSMTP)
    html = render(sample("task", "es", "Ann", "ann@x.test", "https://site", "07:00"))
    mailer_module.send_smtp(Settings(mcp_url="unused", smtp_host="x", smtp_security="none"), "a@b.c", "S", "t", html,
                            [("a.xlsx", "application/vnd.ms-excel", b"PK")])
    msg = email.message_from_bytes(sent[0], policy=mail_policy)
    assert [p.get_filename() for p in msg.iter_attachments()] == ["a.xlsx"]
    logo = next(p for p in msg.walk() if p["Content-ID"] == "<goliatt-both-color>")
    assert logo.get_content_type() == "image/png" and logo.get_content_disposition() == "inline"
    assert "cid:goliatt-both-color" in msg.get_body(("html",)).get_content()


# ---------- the design ----------

def test_every_design_keeps_the_logo_the_content_and_the_footer():
    for blocks in ([], [Block(type="logo"), Block(type="content")], [Block(type="content"), Block(type="footer")],
                   [Block(type=t) for t in ("logo", "content", "content", "footer")],
                   [Block(type=t) for t in ("logo", "text", "content", "footer")],  # an empty text
                   [Block(type=t) for t in ("logo", "content", "footer", *["divider"] * 14)]):
        with pytest.raises(ValidationError):
            Design(blocks=blocks)
    for wrong in ({"accent": "red"}, {"card": "#FFF"}, {"accent": '#000000" onclick="x'}, {"script": "x"}):
        with pytest.raises(ValidationError):
            Design(**wrong)


@pytest.mark.parametrize("kind", ["daily", "task"])
def test_the_design_dresses_every_email(kind):
    mail = sample(kind, "es", "Manuel", "m@x.test", "https://site.example", "07:00")
    html, text = render(mail, DARK), render_text(mail, DARK)
    assert 'src="cid:goliatt-both-white"' in html  # white on the blue band
    assert '<b>Hola</b><br><a href="https://goliatt.example/a?b=1&amp;c=2"' in html
    assert "Ver &lt;todo&gt;" in html and "<todo>" not in html
    assert mail.note in html and "Equipo Goliatt" in html and 'href="https://site.example"' in html
    assert text.startswith("Hola\nGoliatt (https://goliatt.example/a?b=1&c=2)") and text.endswith("Equipo Goliatt")
    # The default has the logo too; previewed in the browser, it's in the page.
    assert 'src="cid:goliatt-both-color"' in render(mail)
    assert 'src="data:image/png;base64,' in for_browser(html) and "cid:" not in for_browser(html)


def test_texts_cannot_carry_code():
    evil = '<img src=x onerror=alert(1)> [a](javascript:alert(1)) [b](https://x.y/"onmouseover="z) [c](http://plain.example)'
    html = render(sample("task", "en", "Ann", "ann@x.test", "https://s", "07:00"), Design(blocks=[
        Block(type="logo"), Block(type="text", text=evil), Block(type="content"), Block(type="footer")]))
    assert "<img src=x" not in html and 'href="javascript' not in html and 'onmouseover="' not in html
    assert html.count("<a ") == 0  # no button in this design, and none of those are links


def test_text_can_be_read_on_any_background():
    rng = random.Random(7)
    for _ in range(500):
        surface, accent = (f"#{rng.randrange(1 << 24):06X}" for _ in range(2))
        c = Palette.of(surface, accent)
        assert contrast(c.text, surface) >= 4.5 and contrast(c.muted, surface) >= 4.5 and contrast(c.link, surface) >= 4.5
        assert contrast(c.on_accent, accent) >= 4.5


def test_a_saved_design_applies_and_the_default_follows_the_code():
    mailer = Mailer(SETTINGS, ConversationStore(":memory:"))
    mailer.save_design(DARK, BOSS)
    assert mailer.design() == DARK and mailer.public()["design"]["font"] == "classic"
    mailer.save_design(Design(), BOSS)
    assert mailer.store.settings() == {} and mailer.design() == Design()
    mailer.store.save_settings({"mail_design": '{"blocks": "from another version"}'}, BOSS)
    assert mailer.design() == Design()


# ---------- by asking Claude ----------

def given(design: dict, note="Listo.", id_="d1"):
    return tool_calls((id_, SUBMIT, {"design": design, "note": note}))


def agent_with(*script, calls=None):
    client = FakeClient(*script)
    return ChatAgent(Settings(mcp_url="unused", effort="max"), client, toy_server(), calls=calls), client


@pytest.mark.anyio
async def test_claude_changes_the_design():
    without_logo = {**DARK.model_dump(), "blocks": [b for b in DARK.model_dump()["blocks"] if b["type"] != "logo"]}
    agent, client = agent_with(text_reply("Here it is!"), text_reply("", stop_reason="schema_enforcement_failed"),
                               given(without_logo), given(DARK.model_dump(), "Puse el logo al centro."))
    design, note = await redesign(agent, "Pon el logo al centro", Design(), "es")
    assert design == DARK and note == "Puse el logo al centro."
    first, *_, last = client.messages.requests
    assert "Pon el logo al centro" in first["messages"][0]["content"] and '"corners":"round"' in first["messages"][0]["content"]
    # The chat's model, with an effort someone can wait for.
    assert first["model"] == "claude-sonnet-5-5" and first["output_config"] == {"effort": "medium"}
    assert first["tools"] == [TOOL] and "tool_choice" not in first
    # It's told what was wrong with the one without a logo.
    result = last["messages"][-1]["content"][0]
    assert result["is_error"] and "needs these blocks: logo" in result["content"]


@pytest.mark.anyio
async def test_claude_that_declines_or_never_gets_it_right():
    agent, _ = agent_with(refusal())
    with pytest.raises(DesignError) as e:
        await redesign(agent, "x", Design(), "en")
    assert e.value.code == "mail_design_refused"
    agent, _ = agent_with(*[given({"blocks": []}) for _ in range(4)])
    with pytest.raises(DesignError) as e:
        await redesign(agent, "x", Design(), "en")
    assert e.value.code == "mail_design_failed"


@pytest.mark.anyio
async def test_designs_are_in_the_log_of_api_calls(tmp_path):
    calls = ApiLog(ConversationStore(str(tmp_path / "calls.db")))
    agent, _ = agent_with(text_reply("Here it is!"), given(DARK.model_dump(), "Puse el logo al centro."), refusal(), calls=calls)
    await redesign(agent, "Pon el logo al centro", Design(), "es", BOSS)
    with pytest.raises(DesignError):
        await redesign(agent, "x", Design(), "en", BOSS)
    declined, done = calls.page(CallQuery())["calls"]
    assert (done["kind"], done["user"], done["request"], done["reply"], done["requests"], done["effort"], done["failed"]) == (
        "email_design", BOSS, "Pon el logo al centro", "Puse el logo al centro.", 2, "medium", False)
    assert declined["failed"] and declined["error"] == MESSAGES["en"]["mail_design_refused"]


def test_the_tool_offers_what_a_design_takes():
    asked = TOOL["input_schema"]["properties"]["design"]["properties"]
    schema = Design.model_json_schema()
    block = schema["$defs"]["Block"]["properties"]
    assert set(asked) == set(schema["properties"]) and set(asked["blocks"]["items"]["properties"]) == set(block)
    for ours, theirs in ((asked, schema["properties"]), (asked["blocks"]["items"]["properties"], block)):
        assert {k: v["enum"] for k, v in ours.items() if "enum" in v} == {k: v["enum"] for k, v in theirs.items() if "enum" in v}


# ---------- the Admin page's API ----------

@needs_db
@pytest.mark.anyio
async def test_admin_api(caplog):
    tag = secrets.token_hex(4)
    directory = UserDirectory(APP_DSN)
    admin = await directory.upsert_admin(f"boss-{tag}@agent.test", "Boss", "boss-password-1")
    resend = FakeResend()
    client = FakeClient(given(DARK.model_dump()), refusal())
    app = create_app(Settings(mcp_url="unused", conversations_db=":memory:", app_database_url=APP_DSN, fns_secret_key=SECRET),
                     client, toy_server(), resend_transport=resend.transport)
    caplog.set_level("INFO")
    boss, ann = {"x-pms-user": admin.email}, {"x-pms-user": f"ann-{tag}@agent.test"}
    plain = Design().model_dump()
    async with httpx2.AsyncClient(transport=httpx2.ASGITransport(app=app), base_url="http://test") as http:
        try:
            await http.post("/api/admin/users", headers=boss, json={
                "name": "Ann", "email": ann["x-pms-user"]})
            for method, path, body in (("GET", "", None), ("PATCH", "", {"from_name": "x"}), ("PATCH", "/design", {"design": plain}),
                                       ("POST", "/preview", {"design": plain}),
                                       ("POST", "/redesign", {"design": plain, "instruction": "x"}),
                                       ("POST", "/test", {"design": plain, "to": "a@b.cd"})):
                for who in ({}, ann):
                    assert (await http.request(method, f"/api/admin/mail{path}", headers=who, json=body)).status_code == 403

            # Nothing is set up: a test says so, and users can't ask for emails.
            test = {"design": plain, "to": "Ann@Hotel.example", "kind": "task", "language": "es"}
            r = await http.post("/api/admin/mail/test", headers=boss, json=test)
            assert r.status_code == 502 and "aún no está configurado" in r.json()["detail"]
            assert (await http.get("/api/prefs", headers=ann)).json()["digest_available"] is False

            r = await http.patch("/api/admin/mail", headers=boss, json={"api_key": KEY, "from_address": "reports@new.example"})
            assert r.status_code == 200 and r.json()["domain"] == "unverified" and r.json()["via"] == "resend"
            r = await http.patch("/api/admin/mail", headers=boss, json={"api_key": "corta", "language": "es"})
            assert r.status_code == 400 and "no parece una clave" in r.json()["detail"]
            # At once, without a restart.
            assert (await http.get("/api/prefs", headers=ann)).json()["digest_available"] is True
            assert (await http.get("/api/reports", headers=ann)).json()["scheduling_available"] is True

            r = await http.post("/api/admin/mail/redesign", headers=boss, json={"design": plain, "instruction": "Oscuro"})
            assert r.json() == {"design": DARK.model_dump(), "note": "Listo."}
            assert (await http.get("/api/admin/mail", headers=boss)).json()["design"] == plain  # not saved
            r = await http.post("/api/admin/mail/redesign", headers=boss, json={"design": plain, "instruction": "?", "language": "es"})
            assert r.status_code == 502 and "no aceptó" in r.json()["detail"]

            r = await http.post("/api/admin/mail/preview", headers=boss, json={"design": plain, "kind": "daily", "language": "es"})
            assert "Buenos días, Boss" in r.json()["html"] and "cid:" not in r.json()["html"] and "Hotel Demo" in r.json()["subject"]
            broken = {**plain, "blocks": plain["blocks"][1:]}
            assert (await http.patch("/api/admin/mail/design", headers=boss, json={"design": broken})).status_code == 422
            r = await http.patch("/api/admin/mail/design", headers=boss, json={"design": DARK.model_dump()})
            assert r.json()["design"] == DARK.model_dump()

            r = await http.post("/api/admin/mail/test", headers=boss, json=test)
            assert r.json() == {"to": "ann@hotel.example", "via": "resend"}
            assert resend.sent[0]["subject"].startswith("[Prueba] Ocupación") and resend.sent[0]["from"] == "reports@new.example"
            assert (await http.post("/api/admin/mail/test", headers=boss, json={**test, "to": "nobody"})).status_code == 400
            assert (await http.patch("/api/admin/mail/design", headers=boss, json={"design": plain})).json()["design"] == plain
            assert KEY not in caplog.text and "api_key=(hidden)" not in caplog.text and "resend_key=(hidden)" in caplog.text
        finally:
            await directory.close()
            with psycopg.connect(APP_DSN, autocommit=True) as c:
                c.execute("DELETE FROM app.users WHERE email LIKE %s", (f"%-{tag}@agent.test",))


@pytest.mark.anyio
async def test_the_daily_email_and_scheduled_tasks_use_resend_and_the_design():
    from datetime import UTC, datetime, timedelta

    from pms_agent.digest import Digest
    from pms_agent.messages import Messenger
    from pms_agent.recommend import SUBMIT as RECOMMEND
    from pms_agent.recommend import DailyRecommendations, Overviews
    from pms_agent.reports import Reports
    from test_digest import RECS, overview_server

    resend = FakeResend()
    settings = Settings(mcp_url="unused", fns_secret_key=SECRET)  # no SMTP
    mailer = await configured(resend, settings=settings)
    mailer.save_design(DARK, BOSS)
    store = ConversationStore(":memory:")
    store.set_prefs("ann@hotel.example", digest=True, language="es", hotel="FRA")
    agent = ChatAgent(settings, FakeClient(tool_calls(("s1", RECOMMEND, {"recommendations": RECS})), text_reply("**78%**")), overview_server())
    assert await Digest(settings, store, Overviews(agent), DailyRecommendations(agent, "UTC"), mailer=mailer).send_all() == 1
    store.create_report("ann@hotel.example", "Ocupación", "¿Cómo va?", None, "es", "daily")
    reports = Reports(settings, store, agent, Messenger(settings, mailer))
    assert reports.available and await reports.run_due(datetime.now(UTC) + timedelta(days=1)) == 1
    daily, task = resend.sent
    assert daily["to"] == task["to"] == ["ann@hotel.example"] and "<b>78%</b>" in task["html"]
    for mail in (daily, task):
        assert "Equipo Goliatt" in mail["html"] and mail["attachments"][0]["content_id"] == "goliatt-both-white"
