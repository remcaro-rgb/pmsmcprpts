"""Inviting a new user: a one-time link to set their first password, sent to their email and/or
phone (SMS, WhatsApp) through the messaging layer (messaging.py)."""

import html
from dataclasses import dataclass
from typing import Any

from .config import Settings
import logging

from .messages import CHANNELS, Messenger, normalize_address
from .users import User, UserDirectory, UserError

TEXT = {
    "en": {
        "subject": "You're invited to Hotel Super Intelligence",
        "email": "Hello {name},\n\nYou've been invited to Hotel Super Intelligence, the assistant for your hotels' "
                 "data. Set your password to start:\n\n{link}\n\nYour sign-in is {email}. The link works once and "
                 "expires in {days} days.",
        "short": "Hotel Super Intelligence: {name}, you're invited. Set your password (valid {days} days): {link}",
        "button": "Set my password",
        "no_email": "This user has no valid email address.",
        "no_phone": "This user has no phone number in international form (+country code and number).",
    },
    "es": {
        "subject": "Te invitamos a Hotel Super Intelligence",
        "email": "Hola {name},\n\nTe invitamos a Hotel Super Intelligence, el asistente con los datos de tus hoteles. "
                 "Crea tu contraseña para empezar:\n\n{link}\n\nTu usuario es {email}. El enlace sirve una sola vez "
                 "y vence en {days} días.",
        "short": "Hotel Super Intelligence: {name}, te invitamos. Crea tu contraseña (válido {days} días): {link}",
        "button": "Crear mi contraseña",
        "no_email": "Este usuario no tiene un correo válido.",
        "no_phone": "Este usuario no tiene un teléfono en formato internacional (+código del país y número).",
    },
}


log = logging.getLogger(__name__)


@dataclass
class Message:
    body: str
    subject: str | None = None
    html: str | None = None


def render(channel: str, user: User, link: str, days: int, language: str) -> Message:
    t = TEXT[language]
    fields = {"name": user.name, "email": user.email, "link": link, "days": days}
    if channel != "email":
        return Message(body=t["short"].format(**fields))
    text = t["email"].format(**fields)
    paragraphs = "".join(f"<p>{html.escape(p)}</p>" for p in text.split("\n\n") if link not in p)
    page = (f"<div style=\"font-family:sans-serif;max-width:480px\">{paragraphs}"
            f"<p><a href=\"{html.escape(link)}\" style=\"background:#0f766e;color:#fff;padding:10px 18px;"
            f"border-radius:8px;text-decoration:none\">{t['button']}</a></p>"
            f"<p style=\"color:#78716c;font-size:12px\">{html.escape(link)}</p></div>")
    return Message(subject=t["subject"], body=text, html=page)


def address_for(channel: str, user: User) -> str | None:
    """Where a message on this channel goes for this user; None if they have no usable address."""
    try:
        return normalize_address(channel, (user.email if channel == "email" else user.phone) or "")
    except ValueError:
        return None


class Invitations:
    def __init__(self, settings: Settings, directory: UserDirectory, messenger: Messenger):
        self.settings, self.directory, self.messenger = settings, directory, messenger

    async def invite(self, user: User, channels: list[str], language: str = "en") -> list[dict[str, Any]]:
        """Sends the user a fresh invitation link on each channel that has somewhere to go. One result
        per channel asked for (status "sent", "simulated", "failed" or "skipped"). Nothing is created
        when no channel is usable."""
        wanted = [c for c in CHANNELS if c in set(channels)]
        if not wanted:
            raise UserError("Choose at least one way to send the invitation.")
        t = TEXT[language]
        results: list[dict[str, Any]] = []
        targets: list[tuple[str, str]] = []
        for channel in wanted:
            to = address_for(channel, user)
            if to is None:
                reason = t["no_email"] if channel == "email" else t["no_phone"]
                results.append({"channel": channel, "to": "", "status": "skipped", "detail": reason})
            else:
                targets.append((channel, to))
        if targets:
            token = await self.directory.create_invite(user.id, self.settings.invite_days)
            link = f"{self.settings.site_url}/invite?token={token}"
            for channel, to in targets:
                message = render(channel, user, link, self.settings.invite_days, language)
                try:
                    status, detail = await self.messenger.send(
                        channel, to, message.subject or "", message.body, message.html or "", []), ""
                except Exception as e:  # noqa: BLE001 - the reason goes to the log, not to the page
                    log.warning("Sending the invitation by %s failed: %s", channel, e)
                    status, detail = "failed", "The provider didn't accept the message."
                results.append({"channel": channel, "to": to, "status": status, "detail": detail})
        return sorted(results, key=lambda r: CHANNELS.index(r["channel"]))
