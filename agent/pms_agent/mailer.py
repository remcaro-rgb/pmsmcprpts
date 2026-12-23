"""Sending the site's emails: through Resend (https://resend.com) once an administrator saves an API
key and a sender in the Admin page, and through the .env's SMTP server until then. The settings are
kept in the agent's database, the key encrypted with FNS_SECRET_KEY (as the Claude API key is), and
apply from the next email on, without a restart. So does the emails' design (mail_design.py)."""

import asyncio
import base64
import logging
import re
import smtplib
import ssl
import uuid
from email.message import EmailMessage
from typing import Any

import httpx2
from pydantic import ValidationError

from .config import Settings
from .conversations import ConversationStore
from .fns_hotels import MIN_SECRET_KEY_LEN, decrypt, encrypt
from .mail_design import Design, inline_images
from .users import UserError

log = logging.getLogger(__name__)

File = tuple[str, str, bytes]  # name, mime type, contents
EMAIL = re.compile(r"^[^@\s,;<>\"]+@[^@\s,;<>\"]+\.[^@\s,;<>\"]+$")
API = "https://api.resend.com"
USER_AGENT = "hotel-super-intelligence/1.0"  # Resend refuses requests without one
TIMEOUT = 30.0
TRIES = 3
TEXT = {
    "en": {
        "key": "That doesn't look like a Resend API key: paste it whole, without spaces. They start with re_.",
        "secret": f"To save an API key here, set FNS_SECRET_KEY ({MIN_SECRET_KEY_LEN}+ characters, e.g. from "
                  "openssl rand -hex 32) in the server's .env; it encrypts the key.",
        "address": "Enter the address the emails come from, like reports@yourhotel.com.",
        "name": "The sender's name can't have < > \" \\ or line breaks.",
        "refused_key": "Resend refused the API key. Nothing was changed.",
        "off": "Email isn't set up yet: save a Resend API key and the sender's address first.",
        "key_error": "Resend refused the API key. Save a valid one and try again.",
        "domain": "Resend can't send from {sender} yet: verify its domain at resend.com/domains, or use an address "
                  "on a domain that is verified.",
        "testing": "With a resend.dev sender, Resend only delivers to the email of your own Resend account. Verify "
                   "your domain at resend.com/domains to write to anyone.",
        "limit": "Your Resend account has reached its sending limit. Try again later, or check your plan at resend.com.",
        "unreachable": "Resend didn't answer. Try again in a few minutes.",
        "refused": "Resend refused the email: {why}",
        "smtp": "The server's SMTP settings couldn't send the email ({why}).",
    },
    "es": {
        "key": "Eso no parece una clave de API de Resend: pégala completa, sin espacios. Empiezan con re_.",
        "secret": f"Para guardar aquí una clave de API, define FNS_SECRET_KEY ({MIN_SECRET_KEY_LEN} caracteres o más, "
                  "p. ej. con openssl rand -hex 32) en el .env del servidor; con ella se cifra la clave.",
        "address": "Escribe la dirección desde la que salen los correos, como reportes@tuhotel.com.",
        "name": "El nombre del remitente no puede tener < > \" \\ ni saltos de línea.",
        "refused_key": "Resend rechazó la clave de API. No se cambió nada.",
        "off": "El correo aún no está configurado: guarda primero una clave de API de Resend y la dirección del remitente.",
        "key_error": "Resend rechazó la clave de API. Guarda una válida e inténtalo de nuevo.",
        "domain": "Resend aún no puede enviar desde {sender}: verifica su dominio en resend.com/domains o usa una "
                  "dirección de un dominio verificado.",
        "testing": "Con un remitente de resend.dev, Resend solo entrega al correo de tu propia cuenta de Resend. "
                   "Verifica tu dominio en resend.com/domains para escribirle a cualquiera.",
        "limit": "Tu cuenta de Resend llegó a su límite de envíos. Inténtalo más tarde o revisa tu plan en resend.com.",
        "unreachable": "Resend no respondió. Inténtalo de nuevo en unos minutos.",
        "refused": "Resend rechazó el correo: {why}",
        "smtp": "La configuración SMTP del servidor no pudo enviar el correo ({why}).",
    },
}


class MailError(RuntimeError):
    """An email that couldn't be sent. `code` is one of TEXT's, with its `params`."""

    def __init__(self, code: str, **params: str):
        super().__init__(TEXT["en"][code].format(**params))
        self.code, self.params = code, params

    def say(self, language: str) -> str:
        return TEXT[language][self.code].format(**self.params)


def send_smtp(settings: Settings, to: str, subject: str, text: str, body: str, files: "list[File]" = ()) -> None:
    """Sends one email through the .env's SMTP server (blocking: run it in a thread)."""
    msg = EmailMessage()
    msg["Subject"] = subject
    msg["From"] = settings.smtp_from or settings.smtp_user or "hotel-super-intelligence@localhost"
    msg["To"] = to
    msg.set_content(text)
    msg.add_alternative(body, subtype="html")
    for cid, png in inline_images(body):
        msg.get_payload()[1].add_related(png, "image", "png", cid=f"<{cid}>", filename=f"{cid}.png", disposition="inline")
    for filename, mime, data in files:
        main, _, sub = mime.partition("/")
        msg.add_attachment(data, maintype=main or "application", subtype=sub or "octet-stream", filename=filename)
    context = ssl.create_default_context()
    if settings.smtp_security == "ssl":
        server: smtplib.SMTP = smtplib.SMTP_SSL(settings.smtp_host, settings.smtp_port, context=context, timeout=30)
    else:
        server = smtplib.SMTP(settings.smtp_host, settings.smtp_port, timeout=30)
    with server:
        if settings.smtp_security == "starttls":
            server.starttls(context=context)
        if settings.smtp_user:
            server.login(settings.smtp_user, settings.smtp_password or "")
        server.send_message(msg)


def _answer(response: httpx2.Response) -> tuple[str, str]:
    """The name and message of an error from Resend: {"statusCode", "name", "message"}."""
    try:
        data = response.json()
    except ValueError:
        data = None
    data = data if isinstance(data, dict) else {}
    return str(data.get("name") or ""), str(data.get("message") or f"HTTP {response.status_code}")[:300]


def _error(response: httpx2.Response, sender: str) -> MailError:
    name, message = _answer(response)
    said = message.lower()
    if "testing emails" in said:
        return MailError("testing")
    if "not verified" in said:
        return MailError("domain", sender=sender)
    if response.status_code == 401 or "api_key" in name or "api key" in said:
        return MailError("key_error")
    if response.status_code == 429:
        return MailError("limit")
    if response.status_code >= 500:
        return MailError("unreachable")
    return MailError("refused", why=message)


class Mailer:
    """`transport` stands in for Resend and `smtp` for send_smtp (tests)."""

    def __init__(self, settings: Settings, store: ConversationStore | None = None, transport: Any = None, smtp=None):
        """Without a `store`, only the .env's SMTP server counts."""
        self.settings, self.store, self.transport, self.smtp = settings, store, transport, smtp

    # ---------- settings ----------

    def _saved(self) -> dict[str, str]:
        return self.store.settings("mail_") if self.store else {}

    def _key(self, saved: dict[str, str]) -> str | None:
        """None without one, or when FNS_SECRET_KEY has changed since it was saved."""
        stored = saved.get("mail_resend_key")
        return decrypt(stored, self.settings.fns_secret_key) if stored else None

    @staticmethod
    def _via_resend(key: str | None, saved: dict[str, str]) -> bool:
        return bool(key and saved.get("mail_from_address"))

    @property
    def via(self) -> str:
        """What the next email goes through: resend, smtp or none."""
        saved = self._saved()
        return "resend" if self._via_resend(self._key(saved), saved) else "smtp" if self.settings.smtp_host else "none"

    @property
    def available(self) -> bool:
        return self.via != "none"

    def design(self) -> Design:
        saved = self._saved().get("mail_design")
        try:
            return Design.model_validate_json(saved) if saved else Design()
        except ValidationError:  # saved by another version
            log.warning("the saved email design can't be read any more; using the default one")
            return Design()

    def save_design(self, design: Design, by: str) -> None:
        """The default one isn't kept, so it follows the app's updates."""
        assert self.store is not None
        own = design != Design()
        self.store.save_settings({"mail_design": design.model_dump_json() if own else None}, by)
        log.info("email design %s by %s", "changed" if own else "back to the default", by)

    def public(self) -> dict[str, Any]:
        """For the Admin page: never the key itself."""
        saved = self._saved()
        key = self._key(saved)
        return {
            "via": self.via,
            "key_hint": f"re_••••••••{key[-4:]}" if key else None,
            "key_unreadable": bool(saved.get("mail_resend_key")) and not key,
            "can_save_key": len(self.settings.fns_secret_key) >= MIN_SECRET_KEY_LEN,
            "from_name": saved.get("mail_from_name", ""),
            "from_address": saved.get("mail_from_address", ""),
            "smtp_from": (self.settings.smtp_from or self.settings.smtp_user) if self.settings.smtp_host else None,
            "design": self.design().model_dump(),
            "default_design": Design().model_dump(),
        }

    async def update(self, changes: dict[str, str], by: str, language: str = "en") -> dict[str, Any]:
        """Saves any of api_key ("" removes it), from_name and from_address. The key is tried with
        Resend first, so a wrong one never replaces what works. `domain` in the result says whether
        Resend can send from that address: verified, unverified, testing or unknown."""
        assert self.store is not None
        text, saved = TEXT[language], self._saved()
        values: dict[str, str | None] = {}
        name = changes.get("from_name", saved.get("mail_from_name", "")).strip()
        address = changes.get("from_address", saved.get("mail_from_address", "")).strip().lower()
        key = self._key(saved)
        if "from_name" in changes:
            if re.search(r"[<>\"\\\x00-\x1f\x7f]", name):
                raise UserError(text["name"])
            values["mail_from_name"] = name or None
        if "from_address" in changes:
            values["mail_from_address"] = address or None
        if "api_key" in changes:
            key = changes["api_key"].strip() or None
            if key:
                if not re.fullmatch(r"re_[!-~]{10,}", key):
                    raise UserError(text["key"])
                if len(self.settings.fns_secret_key) < MIN_SECRET_KEY_LEN:
                    raise UserError(text["secret"])
            values["mail_resend_key"] = encrypt(key, self.settings.fns_secret_key) if key else None
        if (address or key) and not EMAIL.fullmatch(address):
            raise UserError(text["address"])
        domain = await self._check(key, address, text) if key else "unknown"
        self.store.save_settings(values, by)
        log.info("email settings changed by %s: %s", by,
                 ", ".join(f"{k.removeprefix('mail_')}={'(hidden)' if k == 'mail_resend_key' and v else v or 'none'}"
                           for k, v in values.items()) or "nothing")
        return {**self.public(), "domain": domain}

    async def _check(self, key: str, address: str, text: dict[str, str]) -> str:
        """Asks Resend for the account's domains, which sends nothing. A key that may only send can't
        list them, which also shows it's a valid key; if Resend can't be reached the settings are saved."""
        domain = address.rpartition("@")[2]
        try:
            async with self._http(key) as http:
                r = await http.get("/domains", params={"limit": 100}, timeout=15.0)
        except httpx2.HTTPError as e:
            log.warning("couldn't check the Resend API key (%s); saved without checking", type(e).__name__)
            return "unknown"
        if r.status_code in (400, 401, 403):
            name, message = _answer(r)
            if name == "restricted_api_key" and "not active" not in message.lower():
                return "testing" if domain == "resend.dev" else "unknown"
            raise UserError(text["refused_key"])
        if domain == "resend.dev":
            return "testing"
        try:
            domains = {d["name"].lower(): d.get("status") for d in r.json()["data"]} if r.status_code == 200 else None
        except (ValueError, KeyError, TypeError, AttributeError):
            domains = None
        if domains is None:
            return "unknown"
        return "verified" if domains.get(domain) in ("verified", "partially_verified") else "unverified"

    # ---------- sending ----------

    def _http(self, key: str) -> httpx2.AsyncClient:
        return httpx2.AsyncClient(base_url=API, transport=self.transport, timeout=TIMEOUT,
                                  headers={"Authorization": f"Bearer {key}", "User-Agent": USER_AGENT})

    async def send(self, to: str, subject: str, text: str, body: str, files: "list[File]" = ()) -> None:
        """Sends one email, with the logos its HTML shows inside it. Raises MailError."""
        subject = " ".join(subject.split())  # a header is one line
        saved = self._saved()
        key = self._key(saved)
        if self._via_resend(key, saved):
            await self._send_resend(key, saved, to, subject, text, body, files)
        elif self.settings.smtp_host:
            try:
                await asyncio.to_thread(self.smtp or send_smtp, self.settings, to, subject, text, body, files)
            except (OSError, smtplib.SMTPException) as e:
                raise MailError("smtp", why=type(e).__name__) from e
        else:
            raise MailError("off")

    async def _send_resend(self, key: str, saved: dict[str, str], to: str, subject: str, text: str, body: str,
                           files: "list[File]") -> None:
        name, address = saved.get("mail_from_name", ""), saved["mail_from_address"]
        quoted = f'"{name}"' if re.search(r"[^\w\s-]", name) else name
        attachments = [{"filename": f"{cid}.png", "content": base64.b64encode(png).decode(), "content_type": "image/png",
                        "content_id": cid} for cid, png in inline_images(body)]
        attachments += [{"filename": filename, "content": base64.b64encode(data).decode(), "content_type": mime}
                        for filename, mime, data in files]
        email = {"from": f"{quoted} <{address}>" if name else address, "to": [to], "subject": subject, "text": text,
                 "html": body, **({"attachments": attachments} if attachments else {})}
        # The same key on every try: Resend sends the email once even if an answer got lost.
        headers = {"Idempotency-Key": str(uuid.uuid4())}
        async with self._http(key) as http:
            for left in reversed(range(TRIES)):
                wait = 1.0
                try:
                    r = await http.post("/emails", json=email, headers=headers)
                except httpx2.HTTPError as e:
                    if not left:
                        raise MailError("unreachable") from e
                else:
                    if r.is_success:
                        return
                    busy = r.status_code >= 500 or (r.status_code == 429 and _answer(r)[0] == "rate_limit_exceeded")
                    if not left or not busy:
                        log.warning("Resend refused an email: HTTP %s %s: %s", r.status_code, *_answer(r))
                        raise _error(r, address)
                    try:
                        wait = min(max(float(r.headers.get("retry-after", wait)), 0.0), 5.0)
                    except ValueError:
                        pass
                await asyncio.sleep(wait)
