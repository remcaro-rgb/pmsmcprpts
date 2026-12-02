"""The channels invitations use (SMS added to the reports' messaging layer) and what they say."""

import json

import httpx2
import pytest

from pms_agent.config import Settings
from pms_agent.invites import address_for, render
from pms_agent.messages import Messenger, Webhook, normalize_address
from pms_agent.users import User

pytestmark = pytest.mark.anyio


@pytest.fixture
def anyio_backend():
    return "asyncio"


def user(**kw):
    base = dict(id=1, uniqueid=None, name="Ann <Lee>", email="ann@hotel.example", phone="+57 300 123-4567", notes=None,
                is_admin=False, active=True, has_password=False, hotel_ids=[], created_at=None)
    return User(**{**base, **kw})


def test_addresses():
    assert normalize_address("sms", "(+34) 600 000 000") == "+34600000000"
    with pytest.raises(ValueError):
        normalize_address("sms", "600 000 000")
    assert address_for("sms", user()) == "+573001234567"
    assert address_for("whatsapp", user(phone=None)) is None
    assert address_for("email", user(email="nope")) is None


async def test_everything_is_simulated_by_default():
    m = Messenger(Settings())
    assert m.status() == [{"channel": c, "simulated": True} for c in ("email", "sms", "whatsapp")]
    assert await m.send("sms", "+34600000000", "", "hi", "", []) == "simulated"
    assert await m.send("email", "a@b.co", "Subject", "hi", "<p>hi</p>", []) == "simulated"
    assert m.sms.outbox[0]["text"] == "hi" and m.email_outbox[0]["subject"] == "Subject"
    assert Messenger(Settings(smtp_host="smtp.example")).simulated("email") is False
    with pytest.raises(ValueError, match="PMS_SMS_PROVIDER"):
        Messenger(Settings(sms_provider="nope"))


async def test_webhook_provider():
    seen = []

    def handler(request: httpx2.Request) -> httpx2.Response:
        seen.append((request.headers.get("authorization"), json.loads(request.content)))
        return httpx2.Response(500 if seen[-1][1]["to"] == "+1000000000" else 200)

    settings = Settings(sms_provider="webhook", messaging_webhook_url="https://gw.example/send",
                        messaging_webhook_token="t0k")
    m = Messenger(settings, sms=Webhook(settings, "sms", httpx2.MockTransport(handler)))
    assert m.simulated("sms") is False
    assert await m.send("sms", "+34600000000", "", "hello", "", []) == "sent"
    assert seen[0] == ("Bearer t0k", {"channel": "sms", "to": "+34600000000", "text": "hello", "files": []})
    with pytest.raises(httpx2.HTTPError):
        await m.send("sms", "+1000000000", "", "x", "", [])
    with pytest.raises(ValueError, match="PMS_MESSAGING_WEBHOOK_URL"):
        Messenger(Settings(sms_provider="webhook"))


def test_invitation_text():
    link = "https://site.example/invite?token=abc"
    mail = render("email", user(), link, 7, "en")
    assert mail.subject and link in mail.body and "ann@hotel.example" in mail.body
    assert f'href="{link}"' in mail.html and "Ann &lt;Lee&gt;" in mail.html and "<Lee>" not in mail.html
    sms = render("sms", user(), link, 7, "es")
    assert sms.subject is None and sms.html is None and link in sms.body and "7 días" in sms.body
    assert len(sms.body) < 320
