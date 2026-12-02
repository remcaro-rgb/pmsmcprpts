"""Sending a message to a person on a channel: email (SMTP), SMS or WhatsApp.

Scheduled reports go through `Messenger.send`. WhatsApp has no real provider yet: the default,
"simulated", only logs what it would send and keeps it in `outbox`. To send for real, write a class
with `async send(to, text, files)` (to: +E.164 number; files: (filename, mime, bytes)), add it to
PROVIDERS and set PMS_WHATSAPP_PROVIDER to its name; nothing else changes.
"""

import asyncio
import logging
import re
from typing import Any, Protocol

import httpx2

from .config import Settings
from .digest import send_email

log = logging.getLogger(__name__)

CHANNELS = ("email", "sms", "whatsapp")
EMAIL = re.compile(r"^[^@\s,;<>]+@[^@\s,;<>]+\.[^@\s,;<>]+$")
SEPARATORS = re.compile(r"[\s().\-]")
WHATSAPP = re.compile(r"^\+[1-9]\d{6,14}$")


def normalize_address(channel: str, address: str) -> str:
    """The address in its canonical form (lowercase email, +E.164 number); ValueError if it's not valid."""
    address = address.strip()
    if channel == "email":
        if not EMAIL.fullmatch(address) or len(address) > 254:
            raise ValueError(f"{address!r} is not a valid email address.")
        return address.lower()
    if channel in ("sms", "whatsapp"):
        number = SEPARATORS.sub("", address)
        if number.startswith("00"):
            number = "+" + number[2:]
        if not WHATSAPP.fullmatch(number):
            raise ValueError(f"{address!r} is not a valid phone number: use the international format, "
                             "like +57 300 123 4567.")
        return number
    raise ValueError(f"Unknown channel {channel!r}: use email, sms or whatsapp.")


class PhoneProvider(Protocol):
    """Carries SMS or WhatsApp messages. `files` are (filename, mime type, bytes); SMS gets none."""
    async def send(self, to: str, text: str, files: "list[tuple[str, str, bytes]]") -> None: ...


WhatsAppProvider = PhoneProvider


class Simulated:
    """Logs the message instead of sending it."""

    def __init__(self, channel: str = "whatsapp") -> None:
        self.channel = channel
        self.outbox: list[dict[str, Any]] = []

    async def send(self, to: str, text: str, files: "list[tuple[str, str, bytes]]") -> None:
        self.outbox.append({"to": to, "text": text, "files": [f[0] for f in files]})
        log.info("%s (simulated) to %s: %s [%d files]", self.channel, to, text[:200].replace("\n", " "), len(files))


class SimulatedWhatsApp(Simulated):
    pass


class Webhook:
    """POSTs {"channel", "to", "text", "files": [names]} as JSON (with `Authorization: Bearer
    PMS_MESSAGING_WEBHOOK_TOKEN` when set); any 2xx counts as sent. Point PMS_MESSAGING_WEBHOOK_URL
    at the provider's API, a small gateway, or an automation tool."""

    def __init__(self, settings: Settings, channel: str, transport: Any = None) -> None:
        if not settings.messaging_webhook_url:
            raise ValueError("Set PMS_MESSAGING_WEBHOOK_URL to use the webhook provider.")
        self.url, self.token, self.channel, self.transport = (
            settings.messaging_webhook_url, settings.messaging_webhook_token, channel, transport)

    async def send(self, to: str, text: str, files: "list[tuple[str, str, bytes]]") -> None:
        headers = {"authorization": f"Bearer {self.token}"} if self.token else {}
        async with httpx2.AsyncClient(transport=self.transport, timeout=httpx2.Timeout(30, connect=10)) as http:
            (await http.post(self.url, headers=headers, json={
                "channel": self.channel, "to": to, "text": text, "files": [f[0] for f in files]})).raise_for_status()


# Provider name -> how to build it for a channel.
PROVIDERS = {"simulated": lambda settings, channel: Simulated(channel),
             "webhook": lambda settings, channel: Webhook(settings, channel)}


class Messenger:
    """Sends through each channel: `email_sender` replaces send_email (tests). Email without SMTP_HOST
    is simulated like the other channels (see `status`); `available` still says whether it's real."""

    def __init__(self, settings: Settings, email_sender=None, whatsapp: PhoneProvider | None = None,
                 sms: PhoneProvider | None = None):
        self.settings = settings
        self.email_sender = email_sender
        self.email_outbox: list[dict[str, Any]] = []  # email that was only simulated
        self.whatsapp = whatsapp or self._provider(settings.whatsapp_provider, "whatsapp", "PMS_WHATSAPP_PROVIDER")
        self.sms = sms or self._provider(settings.sms_provider, "sms", "PMS_SMS_PROVIDER")

    def _provider(self, name: str, channel: str, variable: str) -> PhoneProvider:
        if name not in PROVIDERS:
            raise ValueError(f"Unknown {variable} {name!r}; use one of {', '.join(PROVIDERS)}.")
        return PROVIDERS[name](self.settings, channel)

    def available(self, channel: str) -> bool:
        return bool(self.settings.smtp_host) if channel == "email" else channel in ("sms", "whatsapp")

    def simulated(self, channel: str) -> bool:
        """True when nothing really leaves the server on this channel."""
        if channel == "email":
            return not (self.settings.smtp_host or self.email_sender)
        return isinstance(self.phone(channel), Simulated)

    def phone(self, channel: str) -> PhoneProvider:
        return self.sms if channel == "sms" else self.whatsapp

    def status(self) -> list[dict[str, Any]]:
        return [{"channel": c, "simulated": self.simulated(c)} for c in CHANNELS]

    async def send(self, channel: str, to: str, subject: str, text: str, html: str,
                   files: "list[tuple[str, str, bytes]]") -> str:
        """Returns "sent", or "simulated" when the channel has no real provider; raises on failure."""
        if channel == "email":
            if self.simulated("email"):
                self.email_outbox.append({"to": to, "subject": subject, "text": text})
                log.info("Email (simulated) to %s: %s", to, subject)
                return "simulated"
            await asyncio.to_thread(self.email_sender or send_email, self.settings, to, subject, text, html, files)
        elif channel in ("sms", "whatsapp"):
            await self.phone(channel).send(to, text, files)
            return "simulated" if self.simulated(channel) else "sent"
        else:
            raise ValueError(f"Unknown channel {channel!r}")
        return "sent"


def whatsapp_text(title: str, answer: str, files: "list[tuple[str, str, bytes]]", site_url: str, limit: int = 3800) -> str:
    """The report as a WhatsApp message: its title in bold, Markdown bold as WhatsApp's, tables as lines."""
    body = re.sub(r"\*\*(.+?)\*\*", r"*\1*", answer)
    body = re.sub(r"^#+\s*(.+)$", r"*\1*", body, flags=re.M)
    lines = []
    for ln in body.splitlines():
        if re.fullmatch(r"\s*\|?\s*:?-{2,}[:\-| ]*", ln):
            continue
        lines.append(" · ".join(c.strip() for c in ln.strip().strip("|").split("|")) if ln.strip().startswith("|") else ln)
    body = "\n".join(lines).strip()
    tail = f"\n\n{site_url}"
    if files:
        tail = f"\n\n📎 {', '.join(f[0] for f in files)} (in the website or by email)" + tail
    if len(body) > limit:
        body = body[: limit - 1].rstrip() + "…"
    return f"*{title}*\n\n{body}{tail}"
