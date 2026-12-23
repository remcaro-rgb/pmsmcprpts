"""Phones signed in to the mobile app. Each keeps a renewal token, which it trades for a new one and a
short-lived access token (made by the website, web/app/auth/device). Only hashes are stored."""

import hashlib
import hmac
import secrets
import time

from .conversations import ConversationStore
from .users import User, UserDirectory

SCHEMA = """
CREATE TABLE IF NOT EXISTS devices (
    id TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL,     -- app.users
    name TEXT NOT NULL,           -- what the phone calls itself, e.g. "iPhone 17"
    token TEXT NOT NULL,          -- hash of the renewal token's secret
    previous TEXT NOT NULL,       -- and of the one before it: the phone may not have got the new one
    password TEXT NOT NULL,       -- fingerprint of the password it signed in with
    created REAL NOT NULL,
    last_used REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS devices_user ON devices (user_id);
"""

# A phone that hasn't opened the app for this long signs in again.
UNUSED_DAYS = 60


def _hash(secret: str) -> str:
    return hashlib.sha256(secret.encode()).hexdigest()


class Devices:
    """Kept in the conversations file, so there's nothing to set up."""

    def __init__(self, store: ConversationStore, directory: UserDirectory):
        self.store, self.directory = store, directory
        with store._lock:
            store.db.executescript(SCHEMA)

    async def sign_in(self, user: User, name: str) -> str:
        """A new signed-in phone; returns its renewal token."""
        device, secret, now = secrets.token_hex(16), secrets.token_urlsafe(32), time.time()
        password = await self.directory.password_fingerprint(user.id) or ""
        with self.store._lock:
            self.store.db.execute("DELETE FROM devices WHERE last_used < ?", (now - UNUSED_DAYS * 86400,))
            self.store.db.execute(
                "INSERT INTO devices (id, user_id, name, token, previous, password, created, last_used)"
                " VALUES (?, ?, ?, ?, '', ?, ?, ?)", (device, user.id, name, _hash(secret), password, now, now))
        return f"{device}.{secret}"

    async def renew(self, token: str) -> tuple[User, str] | None:
        """The phone's user and its next renewal token. None when it has to sign in again: signed out,
        unused for too long, the account deactivated or deleted, or its password changed."""
        device, _, secret = token.partition(".")
        with self.store._lock:
            row = self.store.db.execute("SELECT user_id, token, previous, password, last_used FROM devices WHERE id = ?",
                                        (device,)).fetchone()
        if row is None:
            return None
        user_id, current, previous, password, last_used = row
        user = await self.directory.get(user_id)
        known = any(hmac.compare_digest(_hash(secret), h) for h in (current, previous))
        # An older token than those two means someone copied it: neither copy can be trusted.
        if (not known or last_used < time.time() - UNUSED_DAYS * 86400 or user is None or not user.active
                or await self.directory.password_fingerprint(user_id) != password):
            self._remove(device)
            return None
        new = secrets.token_urlsafe(32)
        with self.store._lock:
            self.store.db.execute("UPDATE devices SET token = ?, previous = ?, last_used = ? WHERE id = ?",
                                  (_hash(new), _hash(secret), time.time(), device))
        return user, f"{device}.{new}"

    def sign_out(self, token: str) -> None:
        device, _, secret = token.partition(".")
        with self.store._lock:
            row = self.store.db.execute("SELECT token, previous FROM devices WHERE id = ?", (device,)).fetchone()
        if row and any(hmac.compare_digest(_hash(secret), h) for h in row):
            self._remove(device)

    def _remove(self, device: str) -> None:
        with self.store._lock:
            self.store.db.execute("DELETE FROM devices WHERE id = ?", (device,))
