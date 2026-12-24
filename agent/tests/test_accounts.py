"""How people get into their accounts: the welcome email and its temporary password, "I forgot my
password", two-factor authentication (2FA) and its recovery codes, and what administrators reset."""

import asyncio
import re
import secrets
import time
from datetime import UTC, date, datetime, timedelta
from typing import get_args

import httpx2
import psycopg
import pytest

from fakes import FakeClient
from pms_agent import admin as cli
from pms_agent.account_mails import TEXT, AccountKind
from pms_agent.app import create_app
from pms_agent.config import Settings
from pms_agent.mail_design import Block, Design, render, render_text
from pms_agent.mail_samples import sample
from pms_agent.security import STEP, Security, _totp, new_recovery_codes, temporary_password
from pms_agent.users import UserDirectory
from test_loop import toy_server
from test_mail import APP_DSN, KEY, SECRET, FakeResend, error, needs_db

SITE = "https://reports.example"
PASSWORD = re.compile(r"Temporary password: (\S+)")
LINK = re.compile(rf"{SITE}/login/reset\?token=([\w-]+)")


@pytest.fixture
def anyio_backend():
    return "asyncio"


def app_code(secret: str, ahead: int = 0) -> str:
    """What the phone shows, now or `ahead` codes later."""
    return _totp(secret).generate(time.time() + ahead * STEP).decode()


# ---------- the emails ----------

@pytest.mark.parametrize("language", ["en", "es"])
@pytest.mark.parametrize("kind", get_args(AccountKind))
def test_account_emails_say_what_to_do(kind, language):
    # An administrator changed the button's label for the daily email, or took the button out.
    own = Design(blocks=[Block(type="logo"), Block(type="content"), Block(type="button", text="See the report"), Block(type="footer")])
    bare = Design(blocks=[Block(type="logo"), Block(type="content"), Block(type="footer")])
    mail = sample(kind, language, "Ann <b>", "ann@hotel.example", SITE, "07:00", today=date(2026, 12, 23))
    html, text = render(mail, own), render_text(mail, own)
    assert mail.button in html and "See the report" not in html
    assert f'href="{mail.url}"' in render(mail, bare) and mail.url in text
    assert "<b>" not in html.split("<body")[1].replace("<b>Ann", "x") and mail.note in text
    assert not re.search(r"\{\w+\}", html + text + mail.subject)
    has_password = kind in ("welcome", "password_reset")
    assert ("Kq7m-Xw3p-Rt9z" in html and "Kq7m-Xw3p-Rt9z" in text) == has_password
    if has_password:
        assert ("Wednesday, December 30" if language == "en" else "miércoles 30 de diciembre") in text
    assert ("/login/reset?token=" in text) == (kind == "password_link")


def test_both_languages_have_the_same_emails():
    assert {k: set(v) if isinstance(v, dict) else None for k, v in TEXT["en"].items()} == {
        k: set(v) if isinstance(v, dict) else None for k, v in TEXT["es"].items()}


def test_secrets_are_long_and_easy_to_type():
    made = {temporary_password() for _ in range(200)}
    assert len(made) == 200 and all(re.fullmatch(r"([a-zA-Z2-9]{4}-){2}[a-zA-Z2-9]{4}", p) for p in made)
    assert not set("".join(made)) & set("0O1lI")
    codes = new_recovery_codes()
    assert len(set(codes)) == 10 and all(re.fullmatch(r"([a-z2-9]{4}-){3}[a-z2-9]{4}", c) for c in codes)


# ---------- the site ----------

class Site:
    def __init__(self, http, resend, tag):
        self.http, self.resend, self.tag = http, resend, tag
        self.boss = {"x-pms-user": self.email("boss")}

    def email(self, name: str) -> str:
        return f"{name}-{self.tag}@agent.test"

    async def post(self, path: str, body: dict | None = None, who: dict | None = None):
        return await self.http.post(f"/api/{path}", json=body or {}, headers=who or {})

    async def mails(self, count: int) -> list[dict]:
        """All the emails sent so far, once there are `count` (some go out in the background)."""
        for _ in range(100):
            if len(self.resend.sent) >= count:
                break
            await asyncio.sleep(0.02)
        assert len(self.resend.sent) == count, [m["subject"] for m in self.resend.sent]
        return self.resend.sent

    async def create(self, name: str, **fields) -> dict:
        r = await self.post("admin/users", {"name": name, "email": self.email(name.lower()), **fields}, self.boss)
        assert r.status_code == 201, r.text
        return r.json()

    async def member(self, name: str, password: str) -> tuple[dict, dict]:
        """Someone who already chose their password: their account and the headers of their session."""
        account = await self.create(name)
        temporary = PASSWORD.search(self.resend.sent[-1]["text"])[1]
        step = (await self.post("auth/verify", {"login": account["email"], "password": temporary})).json()
        r = await self.post("auth/password/first", {"email": account["email"], "session": step["session"], "password": password})
        assert r.status_code == 200, r.text
        return account, {"x-pms-user": account["email"], "x-pms-session": r.json()["session"]}

    async def two_factor(self, who: dict, password: str) -> tuple[str, list[str]]:
        secret = (await self.post("account/two-factor/setup", {"password": password}, who)).json()["secret"]
        r = await self.post("account/two-factor/enable", {"code": app_code(secret, -1)}, who)
        assert r.status_code == 200, r.text
        return secret, r.json()["recovery_codes"]


@pytest.fixture
async def make_site(monkeypatch):
    """Sites with accounts on, an administrator and Resend set up; their accounts removed after."""
    tags, closing = [], []

    async def make(resend: FakeResend | None = None, set_up: bool = True, **settings) -> Site:
        tag, resend = secrets.token_hex(4), resend or FakeResend()
        tags.append(tag)
        directory = UserDirectory(APP_DSN)
        await directory.upsert_admin(f"boss-{tag}@agent.test", "Boss", "boss-password-1")
        await directory.close()
        app = create_app(Settings(**{"mcp_url": "unused", "conversations_db": ":memory:", "app_database_url": APP_DSN,
                                     "fns_secret_key": SECRET, "site_url": SITE, "smtp_host": None, **settings}),
                         FakeClient(), toy_server(), resend_transport=resend.transport)
        http = httpx2.AsyncClient(transport=httpx2.ASGITransport(app=app), base_url="http://test")
        closing.append(http)
        site = Site(http, resend, tag)
        if set_up:
            r = await http.patch("/api/admin/mail", headers=site.boss, json={"api_key": KEY, "from_address": "hi@hotel.example"})
            assert r.status_code == 200, r.text
        return site

    yield make
    for http in closing:
        await http.aclose()
    with psycopg.connect(APP_DSN, autocommit=True) as c:
        for tag in tags:
            c.execute("DELETE FROM app.users WHERE email LIKE %s", (f"%-{tag}@agent.test",))


@pytest.fixture
async def site(make_site):
    return await make_site()


def row(sql: str, *params):
    with psycopg.connect(APP_DSN) as c:
        return c.execute(sql, params).fetchone()


@needs_db
@pytest.mark.anyio
async def test_a_new_user_gets_a_temporary_password_and_changes_it(site, caplog):
    caplog.set_level("INFO")
    ann = await site.create("Ann", language="es", password="the-admins-choice")  # there's no such field any more
    assert ann["delivery"] == {"sent": True, "to": ann["email"], "problem": None, "temporary_password": None}
    [mail] = await site.mails(1)
    assert mail["to"] == [ann["email"]] and mail["subject"] == "Tu cuenta de Hotel Super Intelligence está lista"
    temporary = re.search(r"Contraseña temporal: (\S+)", mail["text"])[1]
    assert temporary in mail["html"] and f"{SITE}/login" in mail["html"]
    # It isn't kept anywhere, nor said to the administrator.
    assert temporary not in caplog.text and temporary not in str(ann)
    assert (await site.post("auth/verify", {"login": ann["email"], "password": "the-admins-choice"})).status_code == 401

    step = (await site.post("auth/verify", {"login": ann["email"], "password": temporary})).json()
    assert step["next"] == "password" and step["temporary_until"]
    first = {"email": ann["email"], "session": step["session"], "language": "es"}
    r = await site.post("auth/password/first", {**first, "password": "corta"})
    assert r.status_code == 400 and r.json()["detail"] == "Usa al menos 10 caracteres."
    r = await site.post("auth/password/first", {**first, "password": temporary})
    assert r.status_code == 400 and "distinta" in r.json()["detail"]
    done = await site.post("auth/password/first", {**first, "password": "my-own-password"})
    assert done.status_code == 200 and done.json()["next"] is None and done.json()["session"] != step["session"]
    # Once: the step they came from is over, and so is the temporary password.
    assert (await site.post("auth/password/first", {**first, "password": "another-password"})).status_code == 410
    again = {"email": ann["email"], "session": done.json()["session"], "password": "another-password"}
    assert (await site.post("auth/password/first", again)).status_code == 410
    assert (await site.post("auth/verify", {"login": ann["email"], "password": temporary})).status_code == 401
    ok = (await site.post("auth/verify", {"login": ann["email"], "password": "my-own-password"})).json()
    assert ok["next"] is None and ok["temporary_until"] is None


@needs_db
@pytest.mark.anyio
async def test_a_temporary_password_expires(site):
    ann = await site.create("Ann")
    temporary = PASSWORD.search((await site.mails(1))[0]["text"])[1]
    until = datetime.fromisoformat(ann["temporary_until"])
    assert timedelta(days=6, hours=23) < until - datetime.now(UTC) <= timedelta(days=7)
    with psycopg.connect(APP_DSN, autocommit=True) as c:
        c.execute("UPDATE app.user_security SET temporary_until = now() - interval '1 minute' WHERE user_id = %s", (ann["id"],))
    assert (await site.post("auth/verify", {"login": ann["email"], "password": temporary})).status_code == 410
    assert (await site.post("auth/verify", {"login": ann["email"], "password": "wrong"})).status_code == 401


@needs_db
@pytest.mark.anyio
async def test_without_email_the_administrator_hands_the_password_over(make_site):
    site = await make_site(set_up=False)
    delivery = (await site.create("Ann", language="es"))["delivery"]
    assert not delivery["sent"] and "aún no está configurado" in delivery["problem"]
    r = await site.post("auth/verify", {"login": site.email("ann"), "password": delivery["temporary_password"]})
    assert r.status_code == 200 and r.json()["next"] == "password"
    assert (await site.http.get("/api/auth/options")).json() == {"password_reset": False}
    assert (await site.post("auth/password/forgot", {"login": site.email("ann")})).status_code == 409
    # The same when Resend refuses that one email.
    site = await make_site(FakeResend(error(422, "validation_error", "Invalid `to` field")))
    delivery = (await site.create("Bo"))["delivery"]
    assert "Invalid `to` field" in delivery["problem"] and delivery["temporary_password"]


@needs_db
@pytest.mark.anyio
async def test_who_gets_a_welcome(make_site):
    site = await make_site()
    # An inactive account gets none; a mistaken address, a new one with another password.
    assert (await site.create("Cy", active=False))["delivery"] is None
    ann = await site.create("Ann")
    old = PASSWORD.search((await site.mails(1))[0]["text"])[1]
    r = await site.http.patch(f"/api/admin/users/{ann['id']}", headers=site.boss, json={"email": site.email("anna")})
    assert r.json()["delivery"]["sent"] and r.json()["delivery"]["to"] == site.email("anna")
    new = PASSWORD.search((await site.mails(2))[1]["text"])[1]
    assert site.resend.sent[1]["to"] == [site.email("anna")] and new != old
    assert (await site.post("auth/verify", {"login": site.email("anna"), "password": old})).status_code == 401
    # Other changes send nothing.
    r = await site.http.patch(f"/api/admin/users/{ann['id']}", headers=site.boss, json={"notes": "x"})
    assert r.json()["delivery"] is None and r.json()["temporary_until"]
    await site.mails(2)

    # With an identity provider there are no passwords here.
    site = await make_site(web_auth="oidc")
    dee = await site.create("Dee")
    [mail] = await site.mails(1)
    assert not dee["has_password"] and "Temporary" not in mail["text"] and "You don't need a new password" in mail["text"]
    assert (await site.http.get("/api/admin/users", headers=site.boss)).json()["passwords"] is False
    assert (await site.post(f"admin/users/{dee['id']}/reset-password", who=site.boss)).status_code == 409
    assert (await site.http.get("/api/auth/options")).json() == {"password_reset": False}


@needs_db
@pytest.mark.anyio
async def test_forgotten_passwords(site):
    ann, session = await site.member("Ann", "my-own-password")
    assert (await site.http.get("/api/auth/options")).json() == {"password_reset": True}
    # Nobody learns from the answer who has an account.
    known = await site.post("auth/password/forgot", {"login": ann["email"].upper()})
    unknown = await site.post("auth/password/forgot", {"login": site.email("nobody")})
    assert (known.status_code, known.json()) == (unknown.status_code, unknown.json()) == (202, {"ok": True})
    mail = (await site.mails(2))[1]
    assert mail["to"] == [ann["email"]] and mail["subject"] == "Choose a new password"
    token = LINK.search(mail["text"])[1]
    assert row("SELECT count(*) FROM app.password_resets WHERE token_hash LIKE %s", f"%{token}%") == (0,)

    assert (await site.post("auth/password/check", {"token": token})).json() == {"email": ann["email"]}
    assert (await site.post("auth/password/check", {"token": token + "x"})).json() == {"email": None}
    assert (await site.post("auth/password/reset", {"token": token, "password": "short"})).status_code == 400  # and still works
    r = await site.post("auth/password/reset", {"token": token, "password": "brand-new-password"})
    assert r.status_code == 200 and r.json() == {"email": ann["email"]}
    # Once, and the sessions opened with the old password are over.
    assert (await site.post("auth/password/reset", {"token": token, "password": "another-password"})).status_code == 410
    assert (await site.post("auth/password/check", {"token": token})).json() == {"email": None}
    r = await site.http.get("/api/me", headers=session)
    assert r.status_code == 401 and r.json()["detail"] == "Sign in again."
    assert (await site.post("auth/verify", {"login": ann["email"], "password": "brand-new-password"})).status_code == 200
    assert (await site.mails(3))[2]["subject"] == "Your password was changed"

    # Three links an hour at most, and none for an inactive account.
    for _ in range(4):
        assert (await site.post("auth/password/forgot", {"login": ann["email"]})).status_code == 202
    await site.mails(5)
    token = LINK.search(site.resend.sent[-1]["text"])[1]
    await site.http.patch(f"/api/admin/users/{ann['id']}", headers=site.boss, json={"active": False})
    assert (await site.post("auth/password/reset", {"token": token, "password": "another-password"})).status_code == 410
    bo = await site.create("Bo", active=False)
    await site.post("auth/password/forgot", {"login": bo["email"]})
    await asyncio.sleep(0.1)
    await site.mails(5)


@needs_db
@pytest.mark.anyio
async def test_links_end(site):
    ann, _ = await site.member("Ann", "my-own-password")

    async def link() -> str:
        sent = len(site.resend.sent)
        await site.post("auth/password/forgot", {"login": ann["email"]})
        return LINK.search((await site.mails(sent + 1))[-1]["text"])[1]

    late = await link()
    with psycopg.connect(APP_DSN, autocommit=True) as c:
        c.execute("UPDATE app.password_resets SET expires_at = now() - interval '1 second' WHERE user_id = %s", (ann["id"],))
    # One that went to an address that is no longer theirs.
    moved = await link()
    await site.http.patch(f"/api/admin/users/{ann['id']}", headers=site.boss, json={"email": site.email("anna")})
    for token in (late, moved):
        assert (await site.post("auth/password/reset", {"token": token, "password": "another-password"})).status_code == 410


@needs_db
@pytest.mark.anyio
async def test_changing_your_password_signs_out_the_other_devices(site):
    ann, session = await site.member("Ann", "my-own-password")
    change = {"current": "my-own-password", "password": "my-next-password"}
    assert (await site.post("account/password", change)).status_code == 401
    r = await site.post("account/password", {**change, "current": "a-guess"}, session)
    assert r.status_code == 403 and "current password" in r.json()["detail"]
    r = await site.post("account/password", change, session)
    assert r.status_code == 200 and r.json()["session"] != session["x-pms-session"]
    assert (await site.mails(2))[1]["subject"] == "Your password was changed"
    assert (await site.http.get("/api/account/security", headers=session)).status_code == 401
    r = await site.http.get("/api/account/security", headers={**session, "x-pms-session": r.json()["session"]})
    assert r.json() == {"passwords": True, "two_factor": False, "two_factor_available": True, "recovery_codes": 0}
    # Another account with the same email doesn't take over the sessions of a deleted one.
    assert (await site.http.delete(f"/api/admin/users/{ann['id']}", headers=site.boss)).status_code == 204
    await site.create("Ann")
    assert (await site.http.get("/api/me", headers=session)).status_code == 401


@needs_db
@pytest.mark.anyio
async def test_two_factor(site, caplog):
    caplog.set_level("INFO")
    ann, session = await site.member("Ann", "my-own-password")
    r = await site.post("account/two-factor/setup", {"password": "a-guess"}, session)
    assert r.status_code == 403
    made = (await site.post("account/two-factor/setup", {"password": "my-own-password"}, session)).json()
    assert made["qr"].startswith("data:image/svg+xml") and re.fullmatch(r"[A-Z2-7]{32}", made["secret"])
    # Nothing changes until a code of the app comes back.
    assert (await site.post("auth/verify", {"login": ann["email"], "password": "my-own-password"})).json()["next"] is None
    r = await site.post("account/two-factor/enable", {"code": "000000"}, session)
    assert r.status_code == 400 and "isn't right" in r.json()["detail"]
    r = await site.post("account/two-factor/enable", {"code": f" {app_code(made['secret'], -1)[:3]} {app_code(made['secret'], -1)[3:]}"}, session)
    codes = r.json()["recovery_codes"]
    assert len(codes) == 10 and (await site.mails(2))[1]["subject"] == "Two-factor authentication is on"
    kept = str(row("SELECT * FROM app.user_security WHERE user_id = %s", ann["id"]))
    assert made["secret"] not in kept + caplog.text and codes[0] not in kept + caplog.text
    r = await site.post("account/two-factor/setup", {"password": "my-own-password"}, session)
    assert r.status_code == 409  # it's on already: it has to be turned off with a code first

    async def step() -> dict:
        r = (await site.post("auth/verify", {"login": ann["email"], "password": "my-own-password"})).json()
        assert r["next"] == "code"
        return {"email": ann["email"], "session": r["session"]}

    # The password isn't enough; a code works once.
    code = app_code(made["secret"])
    assert (await site.post("auth/code", {**await step(), "code": app_code(made["secret"], -1)})).status_code == 401  # used
    r = await site.post("auth/code", {**await step(), "code": code})
    assert r.status_code == 200 and r.json()["next"] is None and r.json()["recovery"] is False
    assert (await site.post("auth/code", {**await step(), "code": code})).status_code == 401
    # A recovery code, as typed, once too.
    r = await site.post("auth/code", {**await step(), "code": f" {codes[0].upper().replace('-', ' ')}"})
    assert r.status_code == 200 and r.json()["recovery"] is True and r.json()["two_factor"] is True
    assert (await site.post("auth/code", {**await step(), "code": codes[0]})).status_code == 401
    assert (await site.http.get("/api/account/security", headers=session)).json()["recovery_codes"] == 9

    # New recovery codes replace the old ones.
    r = await site.post("account/two-factor/recovery-codes", {"code": codes[1]}, session)
    fresh = r.json()["recovery_codes"]
    assert len(fresh) == 10 and (await site.post("auth/code", {**await step(), "code": codes[2]})).status_code == 401
    # The phone is lost: a recovery code gets in and turns 2FA off, to set it up again.
    r = await site.post("auth/code", {**await step(), "code": fresh[0], "turn_off": True})
    assert r.status_code == 200 and r.json()["two_factor"] is False
    assert (await site.mails(3))[2]["subject"] == "Two-factor authentication is off"
    assert (await site.post("auth/verify", {"login": ann["email"], "password": "my-own-password"})).json()["next"] is None
    secret, _ = await site.two_factor(session, "my-own-password")
    r = await site.post("account/two-factor/disable", {"code": "123456"}, session)
    assert r.status_code == 400
    assert (await site.post("account/two-factor/disable", {"code": app_code(secret)}, session)).status_code == 204
    assert (await site.mails(5))[4]["subject"] == "Two-factor authentication is off"


@needs_db
@pytest.mark.anyio
async def test_guessing_codes_is_locked(site):
    ann, session = await site.member("Ann", "my-own-password")
    secret, codes = await site.two_factor(session, "my-own-password")
    step = (await site.post("auth/verify", {"login": ann["email"], "password": "my-own-password"})).json()
    body = {"email": ann["email"], "session": step["session"]}
    # Also when they come all at once.
    tries = await asyncio.gather(*(site.post("auth/code", {**body, "code": f"wrong-{i}"}) for i in range(30)))
    assert sorted(r.status_code for r in tries) == [401] * 5 + [429] * 25
    assert (await site.post("auth/code", {**body, "code": app_code(secret)})).status_code == 429
    assert (await site.post("account/two-factor/disable", {"code": codes[0], "language": "es"}, session)).status_code == 429
    # A step that isn't this account's, or no longer.
    assert (await site.post("auth/code", {**body, "session": "1.0", "code": codes[0]})).status_code == 410


@needs_db
@pytest.mark.anyio
async def test_a_new_password_does_not_skip_two_factor(site):
    ann, session = await site.member("Ann", "my-own-password")
    secret, _ = await site.two_factor(session, "my-own-password")
    await site.post("auth/password/forgot", {"login": ann["email"]})
    token = LINK.search((await site.mails(3))[2]["text"])[1]
    await site.post("auth/password/reset", {"token": token, "password": "brand-new-password"})
    r = await site.post("auth/verify", {"login": ann["email"], "password": "brand-new-password"})
    assert r.json()["next"] == "code"
    await site.mails(4)
    # Nor does a temporary one: the code comes first, then their own password.
    await site.post(f"admin/users/{ann['id']}/reset-password", who=site.boss)
    temporary = PASSWORD.search((await site.mails(5))[4]["text"])[1]
    r = (await site.post("auth/verify", {"login": ann["email"], "password": temporary})).json()
    assert r["next"] == "code"
    r = await site.post("auth/code", {"email": ann["email"], "session": r["session"], "code": app_code(secret)})
    assert r.json()["next"] == "password"


@needs_db
@pytest.mark.anyio
async def test_phones_stay_signed_in_until_they_should_not(site, monkeypatch):
    di, session = await site.member("Di", "my-own-password")
    renew = lambda token: site.post("auth/devices/renew", {"token": token})  # noqa: E731

    async def sign_in(password="my-own-password") -> str:
        r = await site.post("auth/verify", {"login": di["email"], "password": password, "device": "iPhone 17"})
        assert r.status_code == 200 and r.json()["next"] is None, r.text
        return r.json()["token"]

    assert "token" not in (await site.post("auth/verify", {"login": di["email"], "password": "my-own-password"})).json()
    first = await sign_in()
    r = (await renew(first)).json()
    assert r == {"email": di["email"], "session": session["x-pms-session"], "token": r["token"]}
    second = r["token"]
    # The reply with the second one got lost: the first still works, and what it brings replaces both.
    third = (await renew(first)).json()["token"]
    assert len({first, second, third}) == 3
    fourth = (await renew(third)).json()["token"]
    # An old copy ends the sign-in for everyone holding it.
    assert (await renew(first)).status_code == 401
    assert (await renew(fourth)).status_code == 401

    # Signing out ends that phone's only.
    phone, tablet = await sign_in(), await sign_in()
    assert (await site.post("auth/devices/sign-out", {"token": phone})).status_code == 204
    assert (await renew(phone)).status_code == 401
    tablet = (await renew(tablet)).json()["token"]

    # So do a new password, deactivating the account, and two months without use.
    r = await site.post("account/password", {"current": "my-own-password", "password": "my-next-password"}, session)
    assert r.status_code == 200 and (await renew(tablet)).status_code == 401
    phone = await sign_in("my-next-password")
    await site.http.patch(f"/api/admin/users/{di['id']}", headers=site.boss, json={"active": False})
    assert (await renew(phone)).status_code == 401
    await site.http.patch(f"/api/admin/users/{di['id']}", headers=site.boss, json={"active": True})
    phone = await sign_in("my-next-password")
    later = time.time() + 61 * 86400
    monkeypatch.setattr("pms_agent.devices.time.time", lambda: later)
    assert (await renew(phone)).status_code == 401
    for nonsense in ("x", "a.b", f"{phone.split('.')[0]}."):
        assert (await renew(nonsense)).status_code == 401


@needs_db
@pytest.mark.anyio
async def test_a_phone_gets_its_token_after_the_last_step(site):
    ann, session = await site.member("Ann", "my-own-password")
    secret, _ = await site.two_factor(session, "my-own-password")
    await site.post(f"admin/users/{ann['id']}/reset-password", who=site.boss)
    temporary = PASSWORD.search((await site.mails(3))[2]["text"])[1]
    phone = {"device": "Pixel 10"}
    r = (await site.post("auth/verify", {"login": ann["email"], "password": temporary, **phone})).json()
    assert r["next"] == "code" and "token" not in r
    step = {"email": ann["email"], "session": r["session"], **phone}
    r = await site.post("auth/code", {**step, "code": "000000"})
    assert r.status_code == 401 and "token" not in r.json()
    r = (await site.post("auth/code", {**step, "code": app_code(secret)})).json()
    assert r["next"] == "password" and "token" not in r
    r = (await site.post("auth/password/first", {**step, "password": "one-of-my-own"})).json()
    assert r["next"] is None
    renewed = (await site.post("auth/devices/renew", {"token": r["token"]})).json()
    assert renewed["session"] == r["session"] != step["session"]


@needs_db
@pytest.mark.anyio
async def test_administrators_reset_passwords_and_two_factor(site):
    ann, session = await site.member("Ann", "my-own-password")
    await site.two_factor(session, "my-own-password")
    await site.mails(2)
    for action in ("reset-password", "reset-two-factor"):
        for who in ({}, session):
            assert (await site.post(f"admin/users/{ann['id']}/{action}", who=who)).status_code == 403
        assert (await site.post(f"admin/users/999999/{action}", who=site.boss)).status_code == 404

    r = await site.post(f"admin/users/{ann['id']}/reset-two-factor", {"language": "es"}, site.boss)
    assert r.status_code == 200 and r.json()["two_factor"] is False and r.json()["delivery"]["sent"]
    assert (await site.mails(3))[2]["subject"] == "Un administrador desactivó tu verificación en dos pasos"
    r = await site.post(f"admin/users/{ann['id']}/reset-two-factor", {"language": "es"}, site.boss)
    assert r.status_code == 409 and "no tiene activada" in r.json()["detail"]
    assert (await site.http.get("/api/me", headers=session)).json()["user"]["email"] == ann["email"]

    r = await site.post(f"admin/users/{ann['id']}/reset-password", who=site.boss)
    assert r.json()["delivery"] == {"sent": True, "to": ann["email"], "problem": None, "temporary_password": None}
    temporary = PASSWORD.search((await site.mails(4))[3]["text"])[1]
    assert (await site.http.get("/api/me", headers=session)).status_code == 401
    assert (await site.post("auth/verify", {"login": ann["email"], "password": "my-own-password"})).status_code == 401
    assert (await site.post("auth/verify", {"login": ann["email"], "password": temporary})).json()["next"] == "password"

    # Not their own, which needs their password and codes; nor an inactive account's.
    me = (await site.http.get("/api/me", headers=site.boss)).json()["user"]
    assert (await site.post(f"admin/users/{me['id']}/reset-password", who=site.boss)).status_code == 409
    await site.http.patch(f"/api/admin/users/{ann['id']}", headers=site.boss, json={"active": False})
    assert (await site.post(f"admin/users/{ann['id']}/reset-password", who=site.boss)).status_code == 409


@needs_db
@pytest.mark.anyio
async def test_a_phone_with_its_clock_off_and_a_changed_key(site):
    ann, session = await site.member("Ann", "my-own-password")
    secret, codes = await site.two_factor(session, "my-own-password")
    directory = UserDirectory(APP_DSN)
    try:
        now = [time.time() + 3600]
        security = Security(directory, SECRET, lambda: now[0])
        at = lambda steps: _totp(secret).generate(now[0] + steps * STEP).decode()  # noqa: E731
        assert await security.check(ann["id"], at(-2)) is None and await security.check(ann["id"], at(2)) is None
        assert await security.check(ann["id"], at(-1)) == "app" and await security.check(ann["id"], at(1)) == "app"
        assert await security.check(ann["id"], at(0)) is None  # older than the last one used
        # FNS_SECRET_KEY changed: the app's codes can't be checked, the recovery codes can.
        now[0] += 3600
        other = Security(directory, "another-secret-key-of-32-characters!", lambda: now[0])
        assert await other.check(ann["id"], at(0)) is None and await other.check(ann["id"], codes[3]) == "recovery"
    finally:
        await directory.close()


@needs_db
@pytest.mark.anyio
async def test_two_factor_needs_a_key_to_encrypt_with(make_site):
    site = await make_site(set_up=False, fns_secret_key="")
    assert (await site.http.get("/api/account/security", headers=site.boss)).json()["two_factor_available"] is False
    r = await site.post("account/two-factor/setup", {"password": "boss-password-1", "language": "es"}, site.boss)
    assert r.status_code == 409 and "FNS_SECRET_KEY" in r.json()["detail"]


@needs_db
@pytest.mark.anyio
async def test_a_database_from_before_still_lets_people_in(make_site, monkeypatch):
    async def old(self, conn) -> bool:
        return False

    site = await make_site()
    monkeypatch.setattr(UserDirectory, "_has_security", old)
    r = await site.post("auth/verify", {"login": site.email("boss"), "password": "boss-password-1"})
    assert r.status_code == 200 and r.json()["next"] is None
    assert site.email("boss") in {u["email"] for u in (await site.http.get("/api/admin/users", headers=site.boss)).json()["users"]}
    r = await site.post("admin/users", {"name": "Ann", "email": site.email("ann")}, site.boss)
    assert r.status_code == 409 and "05_users.sh" in r.json()["detail"]
    assert (await site.http.get("/api/auth/options")).json() == {"password_reset": False}
    r = await site.post("account/password", {"current": "boss-password-1", "password": "boss-password-2"}, site.boss)
    assert r.status_code == 409


@needs_db
@pytest.mark.anyio
async def test_the_command_line_gets_an_administrator_back_in(site, monkeypatch, capsys):
    _, session = await site.member("Ann", "my-own-password")
    await site.two_factor(session, "my-own-password")

    async def run(*args):
        monkeypatch.setattr("sys.argv", ["admin", "--dsn", APP_DSN, *args])
        await asyncio.to_thread(cli.main)
        return capsys.readouterr().out

    assert "2FA" in next(line for line in (await run("list")).splitlines() if site.email("ann") in line)
    assert "2FA is off for ann-" in await run("disable-2fa", "--email", site.email("ann"))
    assert "no account" in await run("disable-2fa", "--email", site.email("ann"))
    monkeypatch.setattr("sys.stdin", __import__("io").StringIO("a-better-password\n"))
    await run("create-admin", "--email", site.email("ann"), "--name", "Ann", "--password-stdin")
    r = await site.post("auth/verify", {"login": site.email("ann"), "password": "a-better-password"})
    assert r.json()["next"] is None and r.json()["is_admin"]
    assert (await site.http.get("/api/me", headers=session)).status_code == 401
