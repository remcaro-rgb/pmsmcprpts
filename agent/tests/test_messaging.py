"""The messaging layer (providers, addresses) and what an invitation says."""

import json

import httpx2
import pytest

from pms_agent.config import Settings
from pms_agent.invites import render
from pms_agent.messaging import (Channel, Message, Messenger, WebhookProvider, address_for, normalize_phone,
                                 register_provider)
from pms_agent.users import User

pytestmark = pytest.mark.anyio


@pytest.fixture
def anyio_backend():
    return "asyncio"


def test_phone_numbers_and_addresses():
    assert normalize_phone("+57 300 123-4567") == "+573001234567"
    assert normalize_phone("(+34) 600 000 000") == "+34600000000"
    assert normalize_phone("0034 600 000 000") == "+34600000000"
    assert normalize_phone("600 000 000") is None  # no country code: can't be routed
    assert normalize_phone("call me") is None and normalize_phone(None) is None
    assert address_for(Channel.EMAIL, " ann@hotel.example ", "x") == "ann@hotel.example"
    assert address_for(Channel.EMAIL, "ann@hotel", None) is None
    assert address_for(Channel.SMS, "a@b.co", "+34 600 000 000") == "+34600000000"
    assert address_for(Channel.WHATSAPP, "a@b.co", None) is None


async def test_simulated_by_default_sends_nothing():
    m = Messenger(Settings())
    assert [(s["channel"], s["provider"]) for s in m.status()] == [
        ("email", "simulated"), ("sms", "simulated"), ("whatsapp", "simulated")]
    d = await m.send(Channel.SMS, "+34600000000", Message(body="hi"))
    assert d.ok and d.status == "simulated"
    assert list(m.outbox) == [(Channel.SMS, "+34600000000", Message(body="hi"))]


def test_email_uses_smtp_when_it_is_set_up():
    assert Messenger(Settings(smtp_host="smtp.example")).provider_name(Channel.EMAIL) == "smtp"
    assert Messenger(Settings(smtp_host="smtp.example", email_provider="simulated")).provider_name(Channel.EMAIL) == "simulated"
    assert Messenger(Settings(smtp_host="smtp.example")).provider_name(Channel.SMS) == "simulated"
    with pytest.raises(ValueError, match="Unknown provider"):
        Messenger(Settings(sms_provider="nope"))


async def test_webhook_provider_posts_json():
    seen = []

    def handler(request: httpx2.Request) -> httpx2.Response:
        seen.append((request.headers.get("authorization"), json.loads(request.content)))
        return httpx2.Response(500 if seen[-1][1]["to"] == "+1000000000" else 200)

    settings = Settings(whatsapp_provider="webhook", messaging_webhook_url="https://gw.example/send",
                        messaging_webhook_token="t0k")
    provider = WebhookProvider(settings, transport=httpx2.MockTransport(handler))
    m = Messenger(settings)
    m.providers[Channel.WHATSAPP] = provider
    ok = await m.send(Channel.WHATSAPP, "+34600000000", Message(body="hello"))
    assert ok.status == "sent" and ok.provider == "webhook"
    assert seen[0] == ("Bearer t0k", {"channel": "whatsapp", "to": "+34600000000", "subject": None,
                                      "body": "hello", "html": None})
    failed = await m.send(Channel.WHATSAPP, "+1000000000", Message(body="x"))
    assert failed.status == "failed" and not failed.ok and "token" not in failed.detail


async def test_custom_provider_and_failures_do_not_raise():
    class Boom:
        name = "boom"

        async def send(self, channel, to, message):
            raise RuntimeError("secret provider detail")

    register_provider("boom", lambda settings, outbox: Boom())
    d = await Messenger(Settings(sms_provider="boom")).send(Channel.SMS, "+34600000000", Message(body="x"))
    assert d.status == "failed" and d.provider == "boom" and "secret" not in d.detail


def test_invitation_text():
    user = User(id=1, uniqueid=None, name="Ann <Lee>", email="ann@hotel.example", phone=None, notes=None,
                is_admin=False, active=True, has_password=False, hotel_ids=[], created_at=None)
    link = "https://site.example/invite?token=abc"
    mail = render(Channel.EMAIL, user, link, 7, "en")
    assert mail.subject and link in mail.body and "ann@hotel.example" in mail.body
    assert f'href="{link}"' in mail.html and "Ann &lt;Lee&gt;" in mail.html and "<Lee>" not in mail.html
    sms = render(Channel.SMS, user, link, 7, "es")
    assert sms.subject is None and sms.html is None and link in sms.body and "7 días" in sms.body
    assert len(sms.body) < 320
