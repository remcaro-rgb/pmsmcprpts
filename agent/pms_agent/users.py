"""User accounts and their hotels (the user directory, db/init/05_users.sh), managed by
administrators in the website. Which hotels' data a user can see is enforced by the database on
every query the model runs (row-level security); this module only stores the accounts."""

import asyncio
import base64
import hashlib
import hmac
import secrets
from contextlib import asynccontextmanager
from dataclasses import asdict, dataclass
from datetime import datetime
from typing import Any

import psycopg
from psycopg.rows import dict_row
from psycopg_pool import AsyncConnectionPool

MIN_PASSWORD = 10
# scrypt cost for newly hashed passwords (~100 ms and 32 MiB per check; existing hashes keep their stored cost).
SCRYPT_N, SCRYPT_R, SCRYPT_P = 2**15, 8, 1


def hash_password(password: str) -> str:
    salt = secrets.token_bytes(16)
    key = hashlib.scrypt(password.encode(), salt=salt, n=SCRYPT_N, r=SCRYPT_R, p=SCRYPT_P, dklen=32, maxmem=64 * 1024 * 1024)
    b64 = lambda b: base64.b64encode(b).decode()  # noqa: E731
    return f"scrypt${SCRYPT_N}${SCRYPT_R}${SCRYPT_P}${b64(salt)}${b64(key)}"


def check_password(password: str, stored: str | None) -> bool:
    """Constant-time check. With no stored hash it still does the work, so the time taken doesn't
    reveal whether an account exists."""
    try:
        _, n, r, p, salt, key = (stored or "").split("$")
        salt_b, key_b = base64.b64decode(salt), base64.b64decode(key)
        n, r, p = int(n), int(r), int(p)
    except ValueError:
        salt_b, key_b, n, r, p = b"\0" * 16, b"", SCRYPT_N, SCRYPT_R, SCRYPT_P
    maxmem = max(64 * 1024 * 1024, 256 * n * r)
    actual = hashlib.scrypt(password.encode(), salt=salt_b, n=n, r=r, p=p, dklen=32, maxmem=maxmem)
    return bool(key_b) and hmac.compare_digest(actual, key_b)


class UserError(ValueError):
    """A request the directory refuses; the message is shown to the administrator."""

    def __init__(self, message: str, status: int = 400):
        super().__init__(message)
        self.status = status


@dataclass
class User:
    id: int
    uniqueid: str | None
    name: str
    email: str
    phone: str | None
    notes: str | None
    is_admin: bool
    active: bool
    has_password: bool
    hotel_ids: list[int]
    created_at: datetime
    temporary_until: datetime | None  # the password is a temporary one, to change on sign-in, until then
    two_factor: bool
    session_version: int  # goes up with each new password

    @property
    def session(self) -> str:
        """Kept in the sessions the website opens: one with another value ended with a new password."""
        return f"{self.id}.{self.session_version}"

    def public(self) -> dict[str, Any]:
        shown = {k: v for k, v in asdict(self).items() if k != "session_version"}
        return {**shown, "created_at": self.created_at.isoformat(),
                "temporary_until": self.temporary_until.isoformat() if self.temporary_until else None}


USER_SQL = """
SELECT u.id, u.uniqueid, u.name, u.email, u.phone, u.notes, u.is_admin, u.active,
       u.password_hash IS NOT NULL AS has_password, u.created_at, {security},
       coalesce(array_agg(uh.hotel_id ORDER BY uh.hotel_id) FILTER (WHERE uh.hotel_id IS NOT NULL), '{{}}')
         AS hotel_ids
FROM app.users u LEFT JOIN app.user_hotels uh ON uh.user_id = u.id {join}
WHERE {where} GROUP BY u.id{group}
"""
SECURITY = {
    "security": "s.temporary_until, s.totp_secret IS NOT NULL AS two_factor, coalesce(s.session_version, 0) AS session_version",
    "join": "LEFT JOIN app.user_security s ON s.user_id = u.id", "group": ", s.user_id"}
# A database whose 05_users.sh is from before temporary passwords and 2FA: people still sign in.
NO_SECURITY = {"security": "NULL::timestamptz AS temporary_until, false AS two_factor, 0 AS session_version",
               "join": "", "group": ""}
NEW_PASSWORD = """
INSERT INTO app.user_security AS s (user_id, temporary_until, session_version) VALUES (%s, %s, 1)
ON CONFLICT (user_id) DO UPDATE SET temporary_until = excluded.temporary_until, session_version = s.session_version + 1
"""
OLD_DATABASE = ("The database needs an update first. On the server, run: "
                "docker compose exec -T db bash < db/init/05_users.sh")

# Unique constraints -> the field the administrator has to change.
UNIQUE_FIELDS = {"users_email_key": "email", "users_uniqueid_key": "uniqueid",
                 "hotels_alojamiento_id_key": "alojamiento_id", "hotels_pms_id_key": "pms_id"}
USER_FIELDS = ("uniqueid", "name", "email", "phone", "notes", "is_admin", "active")


def _clean(value: Any) -> Any:
    if isinstance(value, str):
        value = value.strip()
        return value or None
    return value


class UserDirectory:
    def __init__(self, dsn: str, min_size: int = 1, max_size: int = 10):
        self.dsn = dsn
        self._pool = AsyncConnectionPool(dsn, min_size=min_size, max_size=max_size, open=False,
                                         kwargs={"row_factory": dict_row})
        self._opened = False
        self._open_lock: asyncio.Lock | None = None
        self._up_to_date = False

    async def _ensure_pool(self) -> AsyncConnectionPool:
        if not self._opened:
            if self._open_lock is None:
                self._open_lock = asyncio.Lock()
            async with self._open_lock:
                if not self._opened:
                    await self._pool.open()
                    self._opened = True
        return self._pool

    async def close(self) -> None:
        if self._opened:
            await self._pool.close()
            self._opened = False

    @asynccontextmanager
    async def _connect(self):
        pool = await self._ensure_pool()
        async with pool.connection() as conn:
            yield conn

    @staticmethod
    def _user(row: dict) -> User:
        return User(**row)

    async def _has_security(self, conn) -> bool:
        if not self._up_to_date:
            row = await (await conn.execute("SELECT to_regclass('app.user_security') IS NOT NULL AS found")).fetchone()
            self._up_to_date = row["found"]
        return self._up_to_date

    async def up_to_date(self) -> bool:
        """Whether the database has what temporary passwords, password resets and 2FA need."""
        async with self._connect() as conn:
            return await self._has_security(conn)

    async def _select(self, conn, where: str, params: tuple = ()):
        parts = SECURITY if await self._has_security(conn) else NO_SECURITY
        return await conn.execute(USER_SQL.format(where=where, **parts), params)

    async def _one(self, conn, where: str, params: tuple) -> User | None:
        row = await (await self._select(conn, where, params)).fetchone()
        return self._user(row) if row else None

    async def get_by_email(self, email: str) -> User | None:
        async with self._connect() as conn:
            return await self._one(conn, "u.email = %s", (email.strip().lower(),))

    async def get(self, user_id: int) -> User | None:
        async with self._connect() as conn:
            return await self._one(conn, "u.id = %s", (user_id,))

    async def resolve_login_id(self, login: str) -> int | None:
        """The account id matching an email or unique ID (for unified brute-force lockout)."""
        login = login.strip()
        async with self._connect() as conn:
            row = await (await conn.execute(
                "SELECT id FROM app.users WHERE email = lower(%s) OR uniqueid = %s", (login, login))).fetchone()
            return int(row["id"]) if row else None

    async def has_password(self, user_id: int, password: str) -> bool:
        async with self._connect() as conn:
            row = await (await conn.execute("SELECT password_hash FROM app.users WHERE id = %s", (user_id,))).fetchone()
        return await asyncio.to_thread(check_password, password, row["password_hash"] if row else None)

    async def verify(self, login: str, password: str) -> User | None:
        """The active user with this email or unique ID and password, else None."""
        login = login.strip()
        async with self._connect() as conn:
            row = await (await conn.execute(
                "SELECT id, password_hash FROM app.users WHERE active AND (email = lower(%s) OR uniqueid = %s)",
                (login, login))).fetchone()
        ok = await asyncio.to_thread(check_password, password, row["password_hash"] if row else None)
        if not (row and ok):
            return None
        async with self._connect() as conn:
            return await self._one(conn, "u.id = %s", (row["id"],))

    async def list_users(self) -> list[User]:
        async with self._connect() as conn:
            rows = await (await self._select(conn, "true")).fetchall()
            return sorted((self._user(r) for r in rows), key=lambda u: (u.name.lower(), u.id))

    async def create(self, data: dict[str, Any], password: str | None = None,
                     temporary_until: datetime | None = None) -> User:
        """Without a password they can only sign in with the identity provider (WEB_AUTH=oidc)."""
        data = {k: _clean(v) for k, v in data.items()}
        hotel_ids = data.pop("hotel_ids", None) or []
        values = {k: data.get(k) for k in USER_FIELDS if data.get(k) is not None}
        values["email"] = (values.get("email") or "").lower()
        values["password_hash"] = await asyncio.to_thread(hash_password, password) if password else None
        async with self._connect() as conn:
            if temporary_until and not await self._has_security(conn):
                raise UserError(OLD_DATABASE, 409)
            async with self._errors(), conn.transaction():
                cols = ", ".join(values)
                row = await (await conn.execute(
                    f"INSERT INTO app.users ({cols}) VALUES ({', '.join(['%s'] * len(values))}) RETURNING id",
                    tuple(values.values()))).fetchone()
                await self._set_hotels(conn, row["id"], hotel_ids)
                if temporary_until:
                    await conn.execute("INSERT INTO app.user_security (user_id, temporary_until) VALUES (%s, %s)",
                                       (row["id"], temporary_until))
            return await self._one(conn, "u.id = %s", (row["id"],))

    async def set_password(self, user_id: int, password: str, temporary_until: datetime | None = None,
                           session: str | None = None) -> User | None:
        """A new password, theirs or a temporary one. It ends their open sessions and any link they
        asked for to choose one. None if there's no such account, or its `session` is no longer that one."""
        password_hash = await asyncio.to_thread(hash_password, password)
        async with self._connect() as conn:
            if not await self._has_security(conn):
                raise UserError(OLD_DATABASE, 409)
            async with conn.transaction():
                await conn.execute("SELECT 1 FROM app.users WHERE id = %s FOR UPDATE", (user_id,))
                current = await self._one(conn, "u.id = %s", (user_id,))
                if current is None or session not in (None, current.session):
                    return None
                await conn.execute("UPDATE app.users SET password_hash = %s, updated_at = now() WHERE id = %s",
                                   (password_hash, user_id))
                await conn.execute(NEW_PASSWORD, (user_id, temporary_until))
                await conn.execute("DELETE FROM app.password_resets WHERE user_id = %s", (user_id,))
            return await self._one(conn, "u.id = %s", (user_id,))

    async def update(self, user_id: int, data: dict[str, Any], acting_admin: str) -> User:
        """Change only the fields given. Keeps at least one active administrator."""
        data = {k: _clean(v) for k, v in data.items()}
        hotel_ids = data.pop("hotel_ids", None)
        values = {k: data[k] for k in USER_FIELDS if k in data}
        if "email" in values:
            if not values["email"]:
                raise UserError("Email can't be empty.")
            values["email"] = values["email"].lower()
        if "name" in values and not values["name"]:
            raise UserError("Name can't be empty.")
        for flag in ("is_admin", "active"):
            if flag in values and values[flag] is None:
                values.pop(flag)
        async with self._connect() as conn:
            async with self._errors(), conn.transaction():
                current = await self._one(conn, "u.id = %s", (user_id,))
                if current is None:
                    raise UserError("User not found.", 404)
                demoting = current.is_admin and current.active and (
                    values.get("is_admin") is False or values.get("active") is False)
                if demoting:
                    if current.email == acting_admin:
                        raise UserError("You can't remove your own administrator access or deactivate yourself.")
                    await self._keep_an_admin(conn, user_id)
                if values:
                    sets = ", ".join(f"{k} = %s" for k in values)
                    await conn.execute(f"UPDATE app.users SET {sets}, updated_at = now() WHERE id = %s",
                                       (*values.values(), user_id))
                if hotel_ids is not None:
                    await self._set_hotels(conn, user_id, hotel_ids)
                if values.get("email", current.email) != current.email and await self._has_security(conn):
                    # A link sent to the address they no longer have.
                    await conn.execute("DELETE FROM app.password_resets WHERE user_id = %s", (user_id,))
            return await self._one(conn, "u.id = %s", (user_id,))

    async def delete(self, user_id: int, acting_admin: str) -> None:
        async with self._connect() as conn:
            async with conn.transaction():
                current = await self._one(conn, "u.id = %s", (user_id,))
                if current is None:
                    raise UserError("User not found.", 404)
                if current.email == acting_admin:
                    raise UserError("You can't delete your own account.")
                if current.is_admin and current.active:
                    await self._keep_an_admin(conn, user_id)
                await conn.execute("DELETE FROM app.users WHERE id = %s", (user_id,))

    async def list_hotels(self) -> list[dict[str, Any]]:
        async with self._connect() as conn:
            return await (await conn.execute(
                "SELECT id, code, name, city, country, alojamiento_id, pms_id FROM pms.hotels ORDER BY id")).fetchall()

    async def update_hotel(self, hotel_id: int, values: dict[str, int]) -> dict[str, Any]:
        values = {k: v for k, v in values.items() if k in ("alojamiento_id", "pms_id") and v is not None}
        async with self._connect() as conn:
            async with self._errors(), conn.transaction():
                if values:
                    sets = ", ".join(f"{k} = %s" for k in values)
                    await conn.execute(f"UPDATE pms.hotels SET {sets} WHERE id = %s", (*values.values(), hotel_id))
                row = await (await conn.execute(
                    "SELECT id, code, name, city, country, alojamiento_id, pms_id FROM pms.hotels WHERE id = %s",
                    (hotel_id,))).fetchone()
                if row is None:
                    raise UserError("Hotel not found.", 404)
                return row

    async def upsert_admin(self, email: str, name: str, password: str) -> User:
        """For the command line: create the administrator, or reset an existing account to one."""
        email = email.strip().lower()
        pw_hash = await asyncio.to_thread(hash_password, password)
        async with self._connect() as conn:
            async with self._errors(), conn.transaction():
                row = await (await conn.execute(
                    "INSERT INTO app.users (name, email, password_hash, is_admin, active) VALUES (%s, %s, %s, true, true) "
                    "ON CONFLICT (email) DO UPDATE SET name = excluded.name, password_hash = excluded.password_hash, "
                    "is_admin = true, active = true, updated_at = now() RETURNING id",
                    (name.strip(), email, pw_hash))).fetchone()
                if await self._has_security(conn):
                    await conn.execute(NEW_PASSWORD, (row["id"], None))
            return await self._one(conn, "u.email = %s", (email,))

    @staticmethod
    async def _set_hotels(conn, user_id: int, hotel_ids: list[int]) -> None:
        ids = sorted({int(h) for h in hotel_ids})
        known = await (await conn.execute("SELECT id FROM pms.hotels WHERE id = ANY(%s)", (ids,))).fetchall()
        if len(known) != len(ids):
            raise UserError("Unknown hotel.")
        await conn.execute("DELETE FROM app.user_hotels WHERE user_id = %s", (user_id,))
        if ids:
            await conn.execute(
                "INSERT INTO app.user_hotels (user_id, hotel_id) SELECT %s, unnest(%s::integer[])",
                (user_id, ids))

    @staticmethod
    async def _keep_an_admin(conn, user_id: int) -> None:
        others = await (await conn.execute(
            "SELECT count(*) AS n FROM app.users WHERE is_admin AND active AND id <> %s", (user_id,))).fetchone()
        if not others["n"]:
            raise UserError("There must be at least one active administrator.")

    @staticmethod
    def _errors():
        return _DatabaseErrors()


class _DatabaseErrors:
    """Turns constraint violations into messages for the administrator."""

    async def __aenter__(self):
        return self

    async def __aexit__(self, exc_type, exc, tb):
        if isinstance(exc, psycopg.errors.UniqueViolation):
            field = UNIQUE_FIELDS.get(exc.diag.constraint_name or "", "value")
            raise UserError(f"That {field} is already in use.", 409) from exc
        if isinstance(exc, psycopg.errors.CheckViolation):
            raise UserError("A value is out of range (IDs must be whole numbers above 0; emails need an @).") from exc
        return False
