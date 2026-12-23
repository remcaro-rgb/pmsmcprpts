"""What happens to an account, with the email that tells its owner: created with a temporary password,
a password reset by an administrator or with a link from "I forgot my password", a new password, and
two-factor authentication (2FA) turned on or off. The accounts are in users.py, the secrets in
security.py and the words of the emails in account_mails.py."""

import asyncio
import logging
from datetime import UTC, datetime, timedelta, tzinfo
from typing import Any

from .account_mails import AccountKind, compose
from .config import Settings
from .conversations import ConversationStore
from .mail_design import render, render_text
from .mailer import MailError, Mailer
from .security import Security, temporary_password
from .users import MIN_PASSWORD, User, UserDirectory, UserError

log = logging.getLogger(__name__)

TEMPORARY_DAYS = 7
LINK_HOURS = 1
SEND_TIMEOUT = 40.0  # an administrator is waiting to know whether it went out
TEXT = {
    "en": {
        "short": f"Use at least {MIN_PASSWORD} characters.",
        "same": "Choose a password other than the one you have.",
        "wrong_password": "That isn't your current password.",
        "wrong_code": "That code isn't right, or it was already used. Wait for the next one and try again.",
        "locked": "Too many attempts. Try again in 15 minutes.",
        "no_secret": "2FA needs FNS_SECRET_KEY in the server's .env. Ask an administrator.",
        "already_on": "Two-factor authentication is already on.",
        "provider": "This site signs in with an identity provider, so accounts have no password or 2FA here.",
        "self": "Change your own password and 2FA under Account security, in your account menu.",
        "not_on": "This user doesn't have two-factor authentication on.",
        "inactive": "This account is inactive. Activate it first.",
        "timeout": "The email took too long to send.",
    },
    "es": {
        "short": f"Usa al menos {MIN_PASSWORD} caracteres.",
        "same": "Elige una contraseña distinta de la que tienes.",
        "wrong_password": "Esa no es tu contraseña actual.",
        "wrong_code": "Ese código no es correcto o ya se usó. Espera el siguiente e inténtalo de nuevo.",
        "locked": "Demasiados intentos. Inténtalo de nuevo en 15 minutos.",
        "no_secret": "La verificación en dos pasos necesita FNS_SECRET_KEY en el .env del servidor. Pídeselo a un administrador.",
        "already_on": "La verificación en dos pasos ya está activada.",
        "provider": "Este sitio usa un proveedor de identidad para entrar, así que las cuentas no tienen contraseña ni 2FA aquí.",
        "self": "Cambia tu propia contraseña y tu verificación en dos pasos en Seguridad de la cuenta, en el menú de tu cuenta.",
        "not_on": "Este usuario no tiene activada la verificación en dos pasos.",
        "inactive": "Esta cuenta está inactiva. Actívala primero.",
        "timeout": "El correo tardó demasiado en salir.",
    },
}


class Accounts:
    def __init__(self, settings: Settings, directory: UserDirectory, mailer: Mailer, store: ConversationStore,
                 zone: tzinfo = UTC):
        self.settings, self.directory, self.mailer, self.store, self.zone = settings, directory, mailer, store, zone
        self.security = Security(directory, settings.fns_secret_key)
        self.passwords = settings.web_auth != "oidc"  # else people sign in with the identity provider

    # ---------- emails ----------

    async def tell(self, user: User, kind: AccountKind, language: str, *, explain: str = "en", **what: Any) -> str | None:
        """Sends the email; returns why it couldn't be, in the language `explain`."""
        mail = compose(kind, language, user.name, user.email, self.settings.site_url, **what)
        design = self.mailer.design()
        try:
            async with asyncio.timeout(SEND_TIMEOUT):
                await self.mailer.send(user.email, mail.subject, render_text(mail, design), render(mail, design))
        except MailError as e:
            log.warning("the %s email to %s couldn't be sent: %s", kind, user.email, e)
            return e.say(explain)
        except TimeoutError:
            log.warning("the %s email to %s took too long", kind, user.email)
            return TEXT[explain]["timeout"]
        log.info("%s email sent to %s", kind, user.email)
        return None

    def _until(self) -> tuple[datetime, dict[str, Any]]:
        """When a temporary password made now ends, and that day for the email."""
        until = datetime.now(UTC) + timedelta(days=TEMPORARY_DAYS)
        return until, {"until": until.astimezone(self.zone).date()}

    async def _deliver(self, user: User, kind: AccountKind, language: str, password: str | None, what: dict[str, Any]) -> dict[str, Any]:
        """How the user got to know, for the administrator. A temporary password that couldn't be sent
        is in it, to hand it over; one that was sent never is."""
        their = self.store.language(user.email) or language
        problem = await self.tell(user, kind, their, explain=language, password=password, **what)
        return {"sent": problem is None, "to": user.email, "problem": problem,
                "temporary_password": password if problem else None}

    # ---------- by administrators ----------

    async def create(self, data: dict[str, Any], by: str, language: str) -> tuple[User, dict[str, Any] | None]:
        """The account and how its welcome email went; None for one created inactive, which gets a
        password when it's activated and reset."""
        password, (until, day) = temporary_password() if self.passwords else None, self._until()
        user = await self.directory.create(data, password, until if password else None)
        log.info("account %s created by %s", user.email, by)
        return user, await self._deliver(user, "welcome", language, password, day) if user.active else None

    async def update(self, user_id: int, changes: dict[str, Any], by: str, language: str) -> tuple[User, dict[str, Any] | None]:
        """A welcome that went to a mistaken address goes again to the right one, with another password."""
        before = await self.directory.get(user_id)
        user = await self.directory.update(user_id, changes, by)
        if before and before.temporary_until and before.email != user.email and user.active and self.passwords:
            return await self._new_temporary(user, "welcome", by, language)
        return user, None

    async def reset_password(self, user_id: int, by: str, language: str) -> tuple[User, dict[str, Any]]:
        user = await self._managed(user_id, by, language)
        if not user.active:
            raise UserError(TEXT[language]["inactive"], 409)
        return await self._new_temporary(user, "password_reset", by, language)

    async def _new_temporary(self, user: User, kind: AccountKind, by: str, language: str) -> tuple[User, dict[str, Any]]:
        password, (until, day) = temporary_password(), self._until()
        user = await self.directory.set_password(user.id, password, until) or user
        log.info("password of %s reset by %s", user.email, by)
        return user, await self._deliver(user, kind, language, password, day)

    async def reset_two_factor(self, user_id: int, by: str, language: str) -> tuple[User, dict[str, Any]]:
        user = await self._managed(user_id, by, language)
        if not user.two_factor or not await self.security.turn_off(user_id):
            raise UserError(TEXT[language]["not_on"], 409)
        log.info("2FA of %s turned off by %s", user.email, by)
        return await self.directory.get(user_id) or user, await self._deliver(user, "2fa_reset", language, None, {})

    async def _managed(self, user_id: int, by: str, language: str) -> User:
        """Someone else's account: for their own, administrators need their password and codes, as everyone."""
        if not self.passwords:
            raise UserError(TEXT[language]["provider"], 409)
        user = await self.directory.get(user_id)
        if user is None:
            raise UserError("User not found.", 404)
        if user.email == by:
            raise UserError(TEXT[language]["self"], 409)
        return user

    # ---------- by their owners ----------

    async def can_reset(self) -> bool:
        """Whether "I forgot my password" works: links go by email."""
        return self.passwords and self.mailer.available and await self.directory.up_to_date()

    async def send_link(self, user: User, language: str) -> None:
        token = await self.security.save_link(user.id, datetime.now(UTC) + timedelta(hours=LINK_HOURS))
        await self.tell(user, "password_link", language, token=token)

    async def choose_password(self, user: User, password: str, language: str, session: str | None = None) -> User | None:
        """A password of their own. None if `session` ended meanwhile."""
        if len(password) < MIN_PASSWORD:
            raise UserError(TEXT[language]["short"])
        if await self.directory.has_password(user.id, password):
            raise UserError(TEXT[language]["same"])
        changed = await self.directory.set_password(user.id, password, session=session)
        if changed:
            log.info("%s chose a new password", user.email)
        return changed

    async def set_up_two_factor(self, user: User, language: str) -> dict[str, str]:
        if not self.passwords:
            raise UserError(TEXT[language]["provider"], 409)
        if user.two_factor:
            raise UserError(TEXT[language]["already_on"], 409)
        if not self.security.can_encrypt:
            raise UserError(TEXT[language]["no_secret"], 409)
        return await self.security.set_up(user)
