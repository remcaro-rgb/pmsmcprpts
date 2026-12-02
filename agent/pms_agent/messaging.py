"""Sending messages to people by email, SMS or WhatsApp, whatever the provider.

Everything that sends (user invitations now; report subscriptions and alerts later) calls
`Messenger.send(channel, to, ...)`. Which provider carries each channel is configuration
(PMS_EMAIL_PROVIDER / PMS_SMS_PROVIDER / PMS_WHATSAPP_PROVIDER, see .env.example):

  simulated  writes the message to the log and keeps the last ones in `Messenger.outbox`, sends
             nothing. The default for SMS and WhatsApp, and for email without SMTP_HOST.
  smtp       email through the SMTP server the daily email already uses (SMTP_HOST...).
  webhook    POSTs the message as JSON to PMS_MESSAGING_WEBHOOK_URL: point it at the provider's
             API, a small gateway of yours, or an automation tool (Twilio, Meta, Zapier, n8n...).

To add a provider, write a class with `send(channel, message)` and register it with
`register_provider("name", factory)`; then name it in the setting of the channels it serves.
"""

import asyncio
import logging
import re
from collections import deque
from collections.abc import Callable
from dataclasses import dataclass
from enum import StrEnum
from typing import Any, Protocol

import httpx2

from .config import Settings
from .digest import send_email

log = logging.getLogger(__name__)


class Channel(StrEnum):
    EMAIL = "email"
    SMS = "sms"
    WHATSAPP = "whatsapp"


CHANNELS = tuple(Channel)

# Syntax only: something@something.tld, and a phone number in international form.
EMAIL = re.compile(r"^[^@\s]+@[^@\s]+\.[^@\s]+$")
PHONE = re.compile(r"^\+[1-9][0-9]{6,14}$")


def normalize_phone(raw: str | None) -> str | None:
    """A number written the way people do ("+57 300 123-4567", "(+34) 600 000 000") as E.164
    (+573001234567), the form SMS and WhatsApp providers take; None when it isn't one."""
    digits = re.sub(r"[\s().\-]", "", raw or "")
    if digits.startswith("00"):
        digits = "+" + digits[2:]
    return digits if PHONE.match(digits) else None


def address_for(channel: Channel, email: str | None, phone: str | None) -> str | None:
    """Where a message on this channel goes, from a person's email and phone; None if unusable."""
    if channel is Channel.EMAIL:
        return email.strip() if email and EMAIL.match(email.strip()) else None
    return normalize_phone(phone)


@dataclass
class Message:
    body: str                      # plain text: SMS and WhatsApp send only this
    subject: str | None = None     # email only
    html: str | None = None        # email only; the plain body is used when absent


@dataclass
class Delivery:
    channel: Channel
    to: str
    status: str                    # "sent", "simulated" (logged, nothing left the server) or "failed"
    provider: str
    detail: str = ""

    @property
    def ok(self) -> bool:
        return self.status in ("sent", "simulated")

    def public(self) -> dict[str, Any]:
        return {"channel": self.channel.value, "to": self.to, "status": self.status,
                "provider": self.provider, "detail": self.detail}


class Provider(Protocol):
    name: str

    async def send(self, channel: Channel, to: str, message: Message) -> str:
        """Hands the message to the provider; returns its status ("sent" or "simulated"). Raises
        when it isn't accepted."""


class SimulatedProvider:
    name = "simulated"

    def __init__(self, outbox: "deque[tuple[Channel, str, Message]]"):
        self.outbox = outbox

    async def send(self, channel: Channel, to: str, message: Message) -> str:
        self.outbox.append((channel, to, message))
        log.info("[simulated %s to %s] %s%s", channel.value, to,
                 f"{message.subject}: " if message.subject else "", message.body.replace("\n", " ⏎ "))
        return "simulated"


class SmtpProvider:
    name = "smtp"

    def __init__(self, settings: Settings):
        self.settings = settings

    async def send(self, channel: Channel, to: str, message: Message) -> str:
        if channel is not Channel.EMAIL:
            raise ValueError("SMTP only sends email.")
        html = message.html or f"<pre style=\"font-family:inherit\">{_escape(message.body)}</pre>"
        await asyncio.to_thread(send_email, self.settings, to, message.subject or "", message.body, html)
        return "sent"


def _escape(text: str) -> str:
    return text.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")


class WebhookProvider:
    """POSTs {"channel", "to", "subject", "body", "html"} as JSON; any 2xx counts as sent. With
    PMS_MESSAGING_WEBHOOK_TOKEN it sends `Authorization: Bearer <token>`."""
    name = "webhook"

    def __init__(self, settings: Settings, transport: httpx2.AsyncBaseTransport | None = None):
        self.url = settings.messaging_webhook_url
        self.token = settings.messaging_webhook_token
        self.transport = transport

    async def send(self, channel: Channel, to: str, message: Message) -> str:
        if not self.url:
            raise RuntimeError("PMS_MESSAGING_WEBHOOK_URL is not set.")
        headers = {"authorization": f"Bearer {self.token}"} if self.token else {}
        payload = {"channel": channel.value, "to": to, "subject": message.subject, "body": message.body,
                   "html": message.html}
        async with httpx2.AsyncClient(transport=self.transport, timeout=httpx2.Timeout(30, connect=10)) as http:
            response = await http.post(self.url, json=payload, headers=headers)
        response.raise_for_status()
        return "sent"


ProviderFactory = Callable[[Settings, "deque[tuple[Channel, str, Message]]"], Provider]
PROVIDERS: dict[str, ProviderFactory] = {
    "simulated": lambda settings, outbox: SimulatedProvider(outbox),
    "smtp": lambda settings, outbox: SmtpProvider(settings),
    "webhook": lambda settings, outbox: WebhookProvider(settings),
}


def register_provider(name: str, factory: ProviderFactory) -> None:
    """Makes a provider available by name in PMS_*_PROVIDER."""
    PROVIDERS[name.lower()] = factory


class Messenger:
    """Sends messages on each channel through the provider configured for it."""

    def __init__(self, settings: Settings, providers: dict[Channel, Provider] | None = None):
        self.outbox: deque[tuple[Channel, str, Message]] = deque(maxlen=50)  # what "simulated" kept
        self.providers: dict[Channel, Provider] = providers or {}
        if providers is None:
            for channel in CHANNELS:
                self.providers[channel] = self._build(settings, channel)

    def _build(self, settings: Settings, channel: Channel) -> Provider:
        name = {Channel.EMAIL: settings.email_provider, Channel.SMS: settings.sms_provider,
                Channel.WHATSAPP: settings.whatsapp_provider}[channel].lower()
        if not name:  # not chosen: email goes by SMTP when it is set up; the rest are simulated
            name = "smtp" if channel is Channel.EMAIL and settings.smtp_host else "simulated"
        if name not in PROVIDERS:
            raise ValueError(f"Unknown provider {name!r} for {channel.value} (known: {', '.join(sorted(PROVIDERS))}).")
        return PROVIDERS[name](settings, self.outbox)

    def provider_name(self, channel: Channel) -> str:
        return self.providers[channel].name

    def status(self) -> list[dict[str, Any]]:
        """Per channel, the provider carrying it; "simulated" means nothing is really sent."""
        return [{"channel": c.value, "provider": self.provider_name(c),
                 "simulated": self.provider_name(c) == "simulated"} for c in CHANNELS]

    async def send(self, channel: Channel, to: str, message: Message) -> Delivery:
        """Never raises: a refused or unreachable provider comes back as a failed delivery (the
        reason is in the log, not in the result, which an administrator sees)."""
        provider = self.providers[channel]
        try:
            return Delivery(channel, to, await provider.send(channel, to, message), provider.name)
        except Exception as e:  # noqa: BLE001 - whatever the provider raises
            log.warning("Sending %s through %s failed: %s", channel.value, provider.name, e)
            return Delivery(channel, to, "failed", provider.name, "The provider didn't accept the message.")
