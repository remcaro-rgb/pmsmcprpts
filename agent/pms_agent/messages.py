"""Sending a message to a person on a channel: email (SMTP) or WhatsApp.

Scheduled reports go through `Messenger.send`. WhatsApp has no real provider yet: the default,
"simulated", only logs what it would send and keeps it in `outbox`. To send for real, write a class
with `async send(to, text, files)` (to: +E.164 number; files: (filename, mime, bytes)), add it to
PROVIDERS and set PMS_WHATSAPP_PROVIDER to its name; nothing else changes.
"""

import asyncio
import logging
import re
from typing import Any, Protocol

from .config import Settings
from .digest import send_email

log = logging.getLogger(__name__)

CHANNELS = ("email", "whatsapp")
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
    if channel == "whatsapp":
        number = SEPARATORS.sub("", address)
        if number.startswith("00"):
            number = "+" + number[2:]
        if not WHATSAPP.fullmatch(number):
            raise ValueError(f"{address!r} is not a valid WhatsApp number: use the international format, "
                             "like +57 300 123 4567.")
        return number
    raise ValueError(f"Unknown channel {channel!r}: use email or whatsapp.")


class WhatsAppProvider(Protocol):
    async def send(self, to: str, text: str, files: "list[tuple[str, str, bytes]]") -> None: ...


class SimulatedWhatsApp:
    """Logs the message instead of sending it."""

    def __init__(self) -> None:
        self.outbox: list[dict[str, Any]] = []

    async def send(self, to: str, text: str, files: "list[tuple[str, str, bytes]]") -> None:
        self.outbox.append({"to": to, "text": text, "files": [f[0] for f in files]})
        log.info("WhatsApp (simulated) to %s: %s [%d files]", to, text[:200].replace("\n", " "), len(files))


PROVIDERS = {"simulated": SimulatedWhatsApp}


class Messenger:
    """Sends through each channel: `email_sender` replaces send_email (tests)."""

    def __init__(self, settings: Settings, email_sender=None, whatsapp: WhatsAppProvider | None = None):
        self.settings = settings
        self.email_sender = email_sender
        if whatsapp is None:
            if settings.whatsapp_provider not in PROVIDERS:
                raise ValueError(f"Unknown PMS_WHATSAPP_PROVIDER {settings.whatsapp_provider!r}; "
                                 f"use one of {', '.join(PROVIDERS)}.")
            whatsapp = PROVIDERS[settings.whatsapp_provider]()
        self.whatsapp = whatsapp

    def available(self, channel: str) -> bool:
        return bool(self.settings.smtp_host) if channel == "email" else channel == "whatsapp"

    @property
    def simulated(self) -> bool:
        """WhatsApp messages are only logged: no provider is set up."""
        return isinstance(self.whatsapp, SimulatedWhatsApp)

    async def send(self, channel: str, to: str, subject: str, text: str, html: str,
                   files: "list[tuple[str, str, bytes]]") -> None:
        if channel == "email":
            await asyncio.to_thread(self.email_sender or send_email, self.settings, to, subject, text, html, files)
        elif channel == "whatsapp":
            await self.whatsapp.send(to, text, files)
        else:
            raise ValueError(f"Unknown channel {channel!r}")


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
