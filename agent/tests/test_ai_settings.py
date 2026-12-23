"""The Claude API key, model and effort set in the Admin page: the .env's until an administrator
changes them, tried with Anthropic before they are saved, and used from the next question on."""

import os
import secrets

import anthropic
import httpx2
import psycopg
import pytest

from fakes import FakeClient, text_reply
from pms_agent.ai_settings import MODELS, AiSettings, mask
from pms_agent.app import create_app
from pms_agent.config import Settings
from pms_agent.conversations import ConversationStore
from pms_agent.users import UserDirectory, UserError
from test_loop import toy_server

APP_DSN = os.environ.get("PMS_TEST_APP_DATABASE_URL")
needs_db = pytest.mark.skipif(not APP_DSN, reason="PMS_TEST_APP_DATABASE_URL not set")
SECRET = "test-secret-key-at-least-32-chars!"
ENV_KEY = "sk-ant-api03-from-the-env-file-AAAA"
NEW_KEY = "sk-ant-api03-from-the-admin-page-BBBB"


@pytest.fixture
def anyio_backend():
    return "asyncio"


def api_error(kind, status: int, message: str = "no"):
    response = httpx2.Response(status, request=httpx2.Request("POST", "https://api.anthropic.com/v1/messages"))
    return kind(message, response=response, body={"type": "error", "error": {"type": "x", "message": message}})


class Site:
    """AI settings on a throwaway database, with one fake client per API key."""

    def __init__(self, **settings):
        self.clients: dict[str, FakeClient] = {}
        self.env = FakeClient()
        self.store = ConversationStore(":memory:")
        self.settings = Settings(mcp_url="unused", anthropic_api_key=ENV_KEY, fns_secret_key=SECRET, **settings)
        self.ai = self.start()

    def start(self, **changes) -> AiSettings:
        settings = Settings(**{**self.settings.__dict__, **changes})
        return AiSettings(settings, self.env, self.store, self.client)

    def client(self, key: str) -> FakeClient:
        return self.clients.setdefault(key, FakeClient())


def test_defaults_are_the_servers():
    site = Site()
    now = site.ai.current()
    assert (now.client, now.model, now.effort) == (site.env, "claude-sonnet-5-5", "medium")
    shown = site.ai.public()
    # The current models, and the one the server uses.
    assert shown["models"] == [*MODELS, "claude-sonnet-5-5"]
    assert shown["key_source"] == "env" and shown["key_hint"] == "sk-ant-••••••••AAAA"
    assert ENV_KEY not in str(shown)
    assert site.ai.api_key() == ENV_KEY
    assert ENV_KEY not in repr(site.settings)


def test_mask():
    assert mask("short") == "••••••••"
    assert mask("another-providers-key-1234") == "••••••••1234"


@pytest.mark.anyio
async def test_saved_settings_apply_at_once_and_survive_a_restart():
    site = Site()
    shown = await site.ai.update({"model": "claude-opus-5-6", "effort": "high", "api_key": f"  {NEW_KEY}\n"}, "boss@x.test")
    assert (shown["model"], shown["effort"], shown["key_source"]) == ("claude-opus-5-6", "high", "saved")
    assert shown["key_hint"].endswith("BBBB") and NEW_KEY not in str(shown)
    # Tried with the new key and model before saving, not with the old ones.
    check = site.clients[NEW_KEY].messages.checks[0]
    assert check["model"] == "claude-opus-5-6" and not site.env.messages.checks
    for ai in (site.ai, site.start()):
        now = ai.current()
        assert (now.client, now.model, now.effort) == (site.clients[NEW_KEY], "claude-opus-5-6", "high")
        assert ai.api_key() == NEW_KEY
    # Only the encrypted key is in the database.
    assert site.store.settings()["ai_api_key"].startswith("fernet:")
    assert NEW_KEY not in str(site.store.settings())


@pytest.mark.anyio
async def test_going_back_to_the_defaults_follows_the_env_again():
    site = Site()
    await site.ai.update({"model": "claude-opus-5-6", "effort": "max", "api_key": NEW_KEY}, "boss@x.test")
    shown = await site.ai.update({"model": "claude-sonnet-5-5", "effort": "medium", "api_key": ""}, "boss@x.test")
    assert shown["key_source"] == "env" and site.store.settings() == {}
    restarted = site.start(model="claude-haiku-5-5", effort="low").current()
    assert (restarted.client, restarted.model, restarted.effort) == (site.env, "claude-haiku-5-5", "low")


@pytest.mark.anyio
@pytest.mark.parametrize("error, says", [
    (api_error(anthropic.AuthenticationError, 401), "refused the API key"),
    (api_error(anthropic.PermissionDeniedError, 403), "refused the API key"),
    (api_error(anthropic.NotFoundError, 404), "can't use claude-fable-5-2"),
    (api_error(anthropic.BadRequestError, 400, "Your credit balance is too low."), "Your credit balance is too low."),
])
async def test_settings_anthropic_refuses_are_not_saved(error, says):
    site = Site()
    site.client(NEW_KEY).messages.check_error = error
    with pytest.raises(UserError, match=says):
        await site.ai.update({"model": "claude-fable-5-2", "api_key": NEW_KEY}, "boss@x.test")
    assert site.store.settings() == {} and site.ai.current().client is site.env


@pytest.mark.anyio
async def test_settings_are_saved_when_anthropic_cannot_be_reached():
    site = Site()
    site.env.messages.check_error = anthropic.APIConnectionError(
        request=httpx2.Request("POST", "https://api.anthropic.com/v1/messages"))
    assert (await site.ai.update({"model": "claude-haiku-5-5"}, "boss@x.test"))["model"] == "claude-haiku-5-5"


@pytest.mark.anyio
async def test_refused_values():
    site = Site()
    for change, says in [({"model": "gpt-9"}, "models in the list"), ({"api_key": "too short"}, "look like an API key"),
                         ({"api_key": "sk-ant-api03 with spaces inside it"}, "look like an API key")]:
        with pytest.raises(UserError, match=says):
            await site.ai.update(change, "boss@x.test")
    with pytest.raises(UserError, match="no parece una clave"):
        await site.ai.update({"api_key": "corta"}, "boss@x.test", "es")
    # Without FNS_SECRET_KEY there is nothing to encrypt the key with.
    unsafe = site.start(fns_secret_key="")
    assert unsafe.public()["can_save_key"] is False
    with pytest.raises(UserError, match="FNS_SECRET_KEY"):
        await unsafe.update({"api_key": NEW_KEY}, "boss@x.test")
    assert site.store.settings() == {} and not site.env.messages.checks and not site.clients


@pytest.mark.anyio
async def test_a_key_that_cannot_be_read_any_more_falls_back_to_the_env():
    site = Site()
    await site.ai.update({"api_key": NEW_KEY}, "boss@x.test")
    changed = site.start(fns_secret_key="another-secret-key-of-32-chars-or-more")
    assert changed.current().client is site.env
    shown = changed.public()
    assert shown["key_unreadable"] is True and shown["key_source"] == "env"


@needs_db
@pytest.mark.anyio
async def test_admin_api(caplog):
    tag = secrets.token_hex(4)
    directory = UserDirectory(APP_DSN)
    admin = await directory.upsert_admin(f"boss-{tag}@agent.test", "Boss", "boss-password-1")
    env, saved = FakeClient(text_reply("From the env.")), FakeClient(text_reply("From the new key."))
    app = create_app(Settings(mcp_url="unused", conversations_db=":memory:", app_database_url=APP_DSN,
                              anthropic_api_key=ENV_KEY, fns_secret_key=SECRET), env, toy_server(), lambda key: saved)
    caplog.set_level("INFO")
    as_admin = {"x-pms-user": admin.email}
    async with httpx2.AsyncClient(transport=httpx2.ASGITransport(app=app), base_url="http://test") as http:
        try:
            await http.post("/api/admin/users", headers=as_admin, json={
                "name": "Ann", "email": f"ann-{tag}@agent.test", "password": "ann-password-1"})
            # Administrators only, the key above all.
            for who in ({}, {"x-pms-user": f"ann-{tag}@agent.test"}):
                assert (await http.get("/api/admin/ai", headers=who)).status_code == 403
                assert (await http.patch("/api/admin/ai", headers=who, json={"effort": "low"})).status_code == 403
                assert (await http.post("/api/admin/ai/key", headers=who)).status_code == 403

            assert (await http.get("/api/admin/ai", headers=as_admin)).json()["model"] == "claude-sonnet-5-5"
            r = await http.post("/api/admin/ai/key", headers=as_admin)
            assert r.json() == {"api_key": ENV_KEY} and r.headers["cache-control"] == "no-store"

            assert (await http.patch("/api/admin/ai", headers=as_admin, json={"effort": "extreme"})).status_code == 422
            r = await http.patch("/api/admin/ai", headers=as_admin,
                                 json={"model": "claude-fable-5-2", "effort": "xhigh", "api_key": NEW_KEY})
            assert r.status_code == 200 and r.json()["key_source"] == "saved"
            assert (await http.get("/api/health")).json()["model"] == "claude-fable-5-2"
            assert (await http.post("/api/admin/ai/key", headers=as_admin)).json() == {"api_key": NEW_KEY}

            # The next question uses them.
            r = await http.post("/api/chat", headers=as_admin, json={"message": "Hi"})
            assert "From the new key." in r.text
            asked = saved.messages.requests[0]
            assert asked["model"] == "claude-fable-5-2" and asked["output_config"] == {"effort": "xhigh"}
            # Who changed and who saw the key is logged; the key isn't.
            assert f"API key shown to {admin.email}" in caplog.text and "effort=xhigh" in caplog.text
            assert NEW_KEY not in caplog.text and ENV_KEY not in caplog.text
        finally:
            await directory.close()
            with psycopg.connect(APP_DSN, autocommit=True) as c:
                c.execute("DELETE FROM app.users WHERE email LIKE %s", (f"%-{tag}@agent.test",))
