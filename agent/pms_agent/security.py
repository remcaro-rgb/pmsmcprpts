"""What an account signs in with besides a password of its own: temporary passwords, links to choose a
new one, and two-factor authentication (2FA), the 6-digit codes of an authenticator app (TOTP, RFC
6238) with recovery codes for when the phone is lost. Kept in app.user_security and
app.password_resets (db/init/05_users.sh): the app's secret encrypted with FNS_SECRET_KEY, links and
recovery codes only as hashes."""

import base64
import hashlib
import hmac
import logging
import re
import secrets
import time
from collections.abc import Callable
from datetime import datetime

import segno
from cryptography.hazmat.primitives.hashes import SHA1
from cryptography.hazmat.primitives.twofactor.totp import TOTP

from .fns_hotels import MIN_SECRET_KEY_LEN, decrypt, encrypt
from .users import OLD_DATABASE, User, UserDirectory, UserError

log = logging.getLogger(__name__)

ISSUER = "Goliatt"  # what authenticator apps show above the code
STEP = 30  # seconds a code lasts
RECOVERY_CODES = 10
# Without the letters and digits that look alike (0 O, 1 l I).
LOWER, UPPER, DIGITS = "abcdefghjkmnpqrstuvwxyz", "ABCDEFGHJKLMNPQRSTUVWXYZ", "23456789"


def _groups(alphabet: str, groups: int, size: int = 4) -> str:
    return "-".join("".join(secrets.choice(alphabet) for _ in range(size)) for _ in range(groups))


def temporary_password() -> str:
    """Like Kq7m-Xw3p-Rt9z: 69 bits, easy to type."""
    return _groups(LOWER + UPPER + DIGITS, 3)


def new_recovery_codes() -> list[str]:
    """Each of 79 bits, so their hashes can't be guessed even by someone who copies the database."""
    return [_groups(LOWER + DIGITS, 4) for _ in range(RECOVERY_CODES)]


def _hash(secret: str) -> str:
    return hashlib.sha256(secret.encode()).hexdigest()


def _typed(code: str) -> str:
    """A code as typed: spaces, hyphens and capitals don't matter."""
    return re.sub(r"[\s-]", "", code).lower()


def _totp(secret: str) -> TOTP:
    return TOTP(base64.b32decode(secret), 6, SHA1(), STEP)


class Security:
    def __init__(self, directory: UserDirectory, secret_key: str, clock: Callable[[], float] = time.time):
        self.directory, self.secret_key, self.clock = directory, secret_key, clock

    # ---------- links to choose a new password ----------

    async def save_link(self, user_id: int, expires_at: datetime) -> str:
        """Returns the link's token, which isn't kept."""
        token = secrets.token_urlsafe(32)
        async with self.directory._connect() as conn:
            await conn.execute("DELETE FROM app.password_resets WHERE expires_at < now()")
            await conn.execute("INSERT INTO app.password_resets (token_hash, user_id, expires_at) VALUES (%s, %s, %s)",
                               (_hash(token), user_id, expires_at))
        return token

    async def link_email(self, token: str) -> str | None:
        """Whose link it is, while it works."""
        async with self.directory._connect() as conn:
            row = await (await conn.execute(
                "SELECT u.email FROM app.password_resets r JOIN app.users u ON u.id = r.user_id"
                " WHERE r.token_hash = %s AND r.expires_at > now() AND u.active", (_hash(token),))).fetchone()
        return row["email"] if row else None

    async def use_link(self, token: str) -> int | None:
        """The account the link is for. It works once."""
        async with self.directory._connect() as conn:
            row = await (await conn.execute(
                "DELETE FROM app.password_resets r USING app.users u"
                " WHERE r.token_hash = %s AND r.expires_at > now() AND u.id = r.user_id AND u.active RETURNING u.id",
                (_hash(token),))).fetchone()
        return row["id"] if row else None

    # ---------- 2FA ----------

    @property
    def can_encrypt(self) -> bool:
        return len(self.secret_key) >= MIN_SECRET_KEY_LEN

    async def recovery_codes_left(self, user_id: int) -> int:
        async with self.directory._connect() as conn:
            row = await (await conn.execute("SELECT cardinality(recovery_codes) AS n FROM app.user_security WHERE user_id = %s",
                                            (user_id,))).fetchone()
        return row["n"] if row else 0

    async def set_up(self, user: User) -> dict[str, str]:
        """A new secret for the authenticator app, as text and as a QR code (an image's address). It
        counts once a code made with it comes back (`turn_on`)."""
        if not await self.directory.up_to_date():
            raise UserError(OLD_DATABASE, 409)
        secret = base64.b32encode(secrets.token_bytes(20)).decode()
        async with self.directory._connect() as conn:
            await conn.execute(
                "INSERT INTO app.user_security (user_id, totp_pending) VALUES (%s, %s)"
                " ON CONFLICT (user_id) DO UPDATE SET totp_pending = excluded.totp_pending",
                (user.id, encrypt(secret, self.secret_key)))
        address = _totp(secret).get_provisioning_uri(user.email, ISSUER)
        return {"secret": secret, "qr": segno.make(address, error="m", micro=False).svg_data_uri(scale=5, border=4, light="#fff")}

    async def turn_on(self, user_id: int, code: str) -> list[str] | None:
        """With a code of the app just set up. Returns the recovery codes, to show once; None when
        the code is wrong."""
        async with self.directory._connect() as conn:
            row = await (await conn.execute("SELECT totp_pending FROM app.user_security WHERE user_id = %s", (user_id,))).fetchone()
            pending = row and row["totp_pending"]
            step = self._step(pending, code) if pending else None
            if step is None:
                return None
            codes = new_recovery_codes()
            done = await conn.execute(
                "UPDATE app.user_security SET totp_secret = totp_pending, totp_pending = NULL, totp_step = %s, recovery_codes = %s"
                " WHERE user_id = %s AND totp_secret IS NULL AND totp_pending = %s",
                (step, [_hash(_typed(c)) for c in codes], user_id, pending))
            return codes if done.rowcount else None

    async def turn_off(self, user_id: int) -> bool:
        """False if it wasn't on."""
        async with self.directory._connect() as conn:
            done = await conn.execute(
                "UPDATE app.user_security SET totp_secret = NULL, totp_pending = NULL, totp_step = 0, recovery_codes = '{}'"
                " WHERE user_id = %s AND totp_secret IS NOT NULL", (user_id,))
            return bool(done.rowcount)

    async def renew_recovery_codes(self, user_id: int) -> list[str]:
        codes = new_recovery_codes()
        async with self.directory._connect() as conn:
            await conn.execute("UPDATE app.user_security SET recovery_codes = %s WHERE user_id = %s AND totp_secret IS NOT NULL",
                               ([_hash(_typed(c)) for c in codes], user_id))
        return codes

    async def check(self, user_id: int, code: str) -> str | None:
        """What the code is: "app" or "recovery"; None when it's wrong. Each works once."""
        code = _typed(code)
        async with self.directory._connect() as conn:
            if not re.fullmatch(r"[0-9]{6}", code):
                done = await conn.execute(
                    "UPDATE app.user_security SET recovery_codes = array_remove(recovery_codes, %(code)s)"
                    " WHERE user_id = %(id)s AND totp_secret IS NOT NULL AND %(code)s = ANY(recovery_codes)",
                    {"code": _hash(code), "id": user_id})
                return "recovery" if done.rowcount else None
            row = await (await conn.execute("SELECT totp_secret FROM app.user_security WHERE user_id = %s", (user_id,))).fetchone()
            step = self._step(row["totp_secret"], code) if row and row["totp_secret"] else None
            if step is None:
                return None
            done = await conn.execute("UPDATE app.user_security SET totp_step = %s WHERE user_id = %s AND totp_step < %s",
                                      (step, user_id, step))
            return "app" if done.rowcount else None

    def _step(self, stored: str, code: str) -> int | None:
        """Which 30 seconds a code belongs to: these, or the ones before or after, for a phone whose
        clock is a little off. None when it's wrong, or FNS_SECRET_KEY changed and it can't be known."""
        secret = decrypt(stored, self.secret_key)
        if secret is None:
            log.warning("a 2FA secret can't be read: FNS_SECRET_KEY changed. Only recovery codes work, or turning 2FA off.")
            return None
        totp, now, code = _totp(secret), int(self.clock()) // STEP, _typed(code)
        return next((step for step in (now, now - 1, now + 1)
                     if hmac.compare_digest(totp.generate(step * STEP), code.encode())), None)
