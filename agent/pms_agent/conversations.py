"""Saved conversations (SQLite): the Messages API history that continues a conversation, and the
streamed events of each turn so the website can show it again exactly as it was answered."""

import asyncio
import json
import secrets
import sqlite3
import threading
import time
from collections import OrderedDict
from dataclasses import dataclass, field
from typing import Any

TITLE_CHARS = 80
SCHEMA = """
CREATE TABLE IF NOT EXISTS conversations (
    id TEXT PRIMARY KEY,
    owner TEXT NOT NULL,          -- signed-in website user, or '' when sign-in is off
    title TEXT NOT NULL,
    created REAL NOT NULL,
    updated REAL NOT NULL,
    messages TEXT NOT NULL        -- Messages API history (JSON)
);
CREATE INDEX IF NOT EXISTS conversations_owner ON conversations (owner, updated DESC);
CREATE TABLE IF NOT EXISTS turns (
    conversation_id TEXT NOT NULL REFERENCES conversations (id) ON DELETE CASCADE,
    seq INTEGER NOT NULL,
    user_text TEXT NOT NULL,
    events TEXT NOT NULL,         -- UI events of the answer (JSON), deltas merged
    PRIMARY KEY (conversation_id, seq)
);
CREATE TABLE IF NOT EXISTS feedback (
    owner TEXT NOT NULL,
    kind TEXT NOT NULL,           -- 'answer' or 'recommendation'
    ref TEXT NOT NULL,            -- conversation id and turn, or the day, hotel and position
    value TEXT NOT NULL,          -- 'up', 'down' or 'done'
    note TEXT NOT NULL DEFAULT '',
    updated REAL NOT NULL,
    PRIMARY KEY (owner, kind, ref)
);
CREATE TABLE IF NOT EXISTS recommendations (
    owner TEXT NOT NULL,
    language TEXT NOT NULL,
    hotel TEXT NOT NULL,          -- hotel code, or '' for all the user's hotels
    day TEXT NOT NULL,            -- YYYY-MM-DD in PMS_TIMEZONE
    generated_at TEXT NOT NULL,
    items TEXT NOT NULL,          -- JSON list
    PRIMARY KEY (owner, language, hotel, day)
);
CREATE TABLE IF NOT EXISTS recommendation_readers (
    owner TEXT NOT NULL,          -- who asked for them, so they're ready the next morning
    language TEXT NOT NULL,
    hotel TEXT NOT NULL,
    last_seen REAL NOT NULL,
    PRIMARY KEY (owner, language, hotel)
);
CREATE TABLE IF NOT EXISTS reports (
    id TEXT PRIMARY KEY,
    owner TEXT NOT NULL,
    title TEXT NOT NULL,
    question TEXT NOT NULL,       -- asked again each time the report runs, on fresh data
    hotel TEXT NOT NULL DEFAULT '',
    language TEXT NOT NULL DEFAULT 'en',
    schedule TEXT NOT NULL DEFAULT 'none',  -- none, daily, weekly or monthly (emailed)
    weekday INTEGER NOT NULL DEFAULT 0,     -- for weekly: 0 = Monday
    created REAL NOT NULL,
    last_run TEXT NOT NULL DEFAULT ''       -- the day it was last emailed
);
CREATE INDEX IF NOT EXISTS reports_owner ON reports (owner, created);
CREATE TABLE IF NOT EXISTS prefs (
    owner TEXT PRIMARY KEY,       -- the signed-in user's email
    digest INTEGER NOT NULL DEFAULT 0,  -- the daily email is on
    language TEXT NOT NULL DEFAULT 'en',
    hotel TEXT NOT NULL DEFAULT '',     -- hotel code; '' for the first one they see
    last_sent TEXT NOT NULL DEFAULT '', -- the day the last daily email went out
    updated REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS settings (
    name TEXT PRIMARY KEY,        -- what administrators change for everyone (ai_settings.py)
    value TEXT NOT NULL,
    updated REAL NOT NULL,
    updated_by TEXT NOT NULL      -- the administrator's email
);
"""


@dataclass
class Conversation:
    id: str
    owner: str | None = None  # signed-in website user; None when sign-in is off
    # Messages API history. Append-only: earlier turns are never edited, which keeps the
    # prompt cache warm and keeps replayed thinking blocks valid.
    messages: list[dict[str, Any]] = field(default_factory=list)
    lock: asyncio.Lock = field(default_factory=asyncio.Lock)
    turns: int = 0  # saved turns


def compact_events(events: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Merges consecutive text and thinking deltas; replaying the result renders the same answer."""
    out: list[dict[str, Any]] = []
    for ev in events:
        last = out[-1] if out else None
        if last and ev["event"] in ("text", "thinking") and last["event"] == ev["event"]:
            out[-1] = {"event": ev["event"], "data": {"text": last["data"]["text"] + ev["data"]["text"]}}
        else:
            out.append(ev)
    return out


def _title(text: str) -> str:
    text = " ".join(text.split())
    return text if len(text) <= TITLE_CHARS else text[: TITLE_CHARS - 1].rstrip() + "…"


class ConversationStore:
    def __init__(self, path: str = ":memory:", cache_size: int = 200):
        self._lock = threading.Lock()
        self.db = sqlite3.connect(path, check_same_thread=False, isolation_level=None)
        self.db.execute("PRAGMA journal_mode = WAL")
        self.db.execute("PRAGMA synchronous = NORMAL")
        self.db.execute("PRAGMA busy_timeout = 5000")
        self.db.execute("PRAGMA foreign_keys = ON")
        self.db.executescript(SCHEMA)
        columns = {r[1] for r in self.db.execute("PRAGMA table_info(conversations)")}
        if "pinned" not in columns:  # files saved before pinning
            self.db.execute("ALTER TABLE conversations ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0")
        self.cache_size = cache_size
        # Loaded conversations, with the lock that serializes their turns.
        self._live: OrderedDict[str, Conversation] = OrderedDict()

    def get_or_create(self, conversation_id: str | None, owner: str | None = None) -> Conversation:
        """A new conversation, or a saved one of this owner's. Raises LookupError otherwise."""
        if not conversation_id:
            conv = Conversation(f"conv_{secrets.token_hex(8)}", owner)
        elif (conv := self._live.get(conversation_id)) is not None:
            if conv.owner != owner:
                raise LookupError(conversation_id)
        else:
            with self._lock:
                row = self.db.execute(
                    "SELECT messages, (SELECT count(*) FROM turns WHERE conversation_id = id) FROM conversations"
                    " WHERE id = ? AND owner = ?", (conversation_id, owner or "")).fetchone()
            if not row:
                raise LookupError(conversation_id)
            conv = Conversation(conversation_id, owner, json.loads(row[0]), turns=row[1])
        self._live[conv.id] = conv
        self._live.move_to_end(conv.id)
        for key in list(self._live)[: max(0, len(self._live) - self.cache_size)]:
            if not self._live[key].lock.locked():
                del self._live[key]
        return conv

    def save_turn(self, conv: Conversation, user_text: str, events: list[dict[str, Any]]) -> None:
        """Saves a completed turn: the history so far and the turn's UI events."""
        now = time.time()
        payload_messages = json.dumps(conv.messages)
        payload_events = json.dumps(compact_events(events), default=str)
        with self._lock, self.db:
            self.db.execute("BEGIN")
            self.db.execute(
                "INSERT INTO conversations (id, owner, title, created, updated, messages)"
                " VALUES (?, ?, ?, ?, ?, ?)"
                " ON CONFLICT (id) DO UPDATE SET updated = excluded.updated, messages = excluded.messages",
                (conv.id, conv.owner or "", _title(user_text), now, now, payload_messages))
            self.db.execute("INSERT INTO turns (conversation_id, seq, user_text, events) VALUES (?, ?, ?, ?)",
                            (conv.id, conv.turns, user_text, payload_events))
        conv.turns += 1

    def list(self, owner: str | None, limit: int = 100) -> list[dict[str, Any]]:
        with self._lock:
            rows = self.db.execute(
                "SELECT id, title, updated, pinned FROM conversations WHERE owner = ?"
                " ORDER BY pinned DESC, updated DESC LIMIT ?", (owner or "", limit)).fetchall()
        return [{"id": r[0], "title": r[1], "updated": r[2], "pinned": bool(r[3])} for r in rows]

    def update(self, conversation_id: str, owner: str | None, title: str | None = None,
               pinned: bool | None = None) -> bool:
        """Renames or pins one of the owner's conversations."""
        sets, args = [], []
        if title is not None and title.strip():
            sets.append("title = ?")
            args.append(_title(title))
        if pinned is not None:
            sets.append("pinned = ?")
            args.append(int(pinned))
        with self._lock:
            if not sets:
                return self.db.execute("SELECT 1 FROM conversations WHERE id = ? AND owner = ?",
                                       (conversation_id, owner or "")).fetchone() is not None
            return self.db.execute(f"UPDATE conversations SET {', '.join(sets)} WHERE id = ? AND owner = ?",
                                   (*args, conversation_id, owner or "")).rowcount > 0

    def set_feedback(self, owner: str | None, kind: str, ref: str, value: str | None, note: str = "") -> None:
        """Records a thumbs up or down, or "done"; None clears it."""
        with self._lock, self.db:
            self.db.execute("BEGIN")
            if value is None:
                self.db.execute("DELETE FROM feedback WHERE owner = ? AND kind = ? AND ref = ?",
                                (owner or "", kind, ref))
            else:
                self.db.execute(
                    "INSERT INTO feedback (owner, kind, ref, value, note, updated) VALUES (?, ?, ?, ?, ?, ?)"
                    " ON CONFLICT (owner, kind, ref) DO UPDATE SET value = excluded.value,"
                    " note = excluded.note, updated = excluded.updated",
                    (owner or "", kind, ref, value, note, time.time()))

    def feedback(self, owner: str | None, kind: str, prefix: str = "") -> dict[str, str]:
        with self._lock:
            rows = self.db.execute("SELECT ref, value FROM feedback WHERE owner = ? AND kind = ?"
                                   " AND substr(ref, 1, length(?)) = ?", (owner or "", kind, prefix, prefix)).fetchall()
        return dict(rows)

    def load(self, conversation_id: str, owner: str | None) -> dict[str, Any] | None:
        with self._lock:
            row = self.db.execute("SELECT title, updated FROM conversations WHERE id = ? AND owner = ?",
                                  (conversation_id, owner or "")).fetchone()
            if not row:
                return None
            turns = self.db.execute("SELECT user_text, events FROM turns WHERE conversation_id = ? ORDER BY seq",
                                    (conversation_id,)).fetchall()
        votes = self.feedback(owner, "answer", f"{conversation_id}:")
        return {"id": conversation_id, "title": row[0], "updated": row[1],
                "turns": [{"user": t[0], "events": json.loads(t[1]),
                           "feedback": votes.get(f"{conversation_id}:{i}")} for i, t in enumerate(turns)]}

    def delete(self, conversation_id: str, owner: str | None) -> bool:
        """Raises RuntimeError while the conversation is answering."""
        conv = self._live.get(conversation_id)
        if conv is not None and conv.owner == owner and conv.lock.locked():
            raise RuntimeError(conversation_id)
        with self._lock, self.db:
            self.db.execute("BEGIN")
            deleted = self.db.execute("DELETE FROM conversations WHERE id = ? AND owner = ?",
                                      (conversation_id, owner or "")).rowcount
        if deleted:
            self._live.pop(conversation_id, None)
        return bool(deleted)

    def prefs(self, owner: str) -> dict[str, Any]:
        with self._lock:
            row = self.db.execute("SELECT digest, language, hotel, last_sent FROM prefs WHERE owner = ?", (owner,)).fetchone()
        digest, language, hotel, last_sent = row or (0, "en", "", "")
        return {"digest": bool(digest), "language": language, "hotel": hotel or None, "last_sent": last_sent or None}

    def set_prefs(self, owner: str, **changes: Any) -> dict[str, Any]:
        """Changes some of digest, language, hotel and last_sent."""
        current = self.prefs(owner)
        current.update({k: v for k, v in changes.items() if v is not None})
        with self._lock:
            self.db.execute(
                "INSERT INTO prefs (owner, digest, language, hotel, last_sent, updated) VALUES (?, ?, ?, ?, ?, ?)"
                " ON CONFLICT (owner) DO UPDATE SET digest = excluded.digest, language = excluded.language,"
                " hotel = excluded.hotel, last_sent = excluded.last_sent, updated = excluded.updated",
                (owner, int(current["digest"]), current["language"], current["hotel"] or "", current["last_sent"] or "",
                 time.time()))
        return current

    def settings(self, prefix: str = "") -> dict[str, str]:
        with self._lock:
            rows = self.db.execute("SELECT name, value FROM settings WHERE substr(name, 1, ?) = ?",
                                   (len(prefix), prefix)).fetchall()
        return dict(rows)

    def save_settings(self, values: dict[str, str | None], by: str) -> None:
        """Saves these together; None removes one (back to the server's default)."""
        with self._lock, self.db:
            self.db.execute("BEGIN")
            for name, value in values.items():
                if value is None:
                    self.db.execute("DELETE FROM settings WHERE name = ?", (name,))
                else:
                    self.db.execute(
                        "INSERT INTO settings (name, value, updated, updated_by) VALUES (?, ?, ?, ?)"
                        " ON CONFLICT (name) DO UPDATE SET value = excluded.value, updated = excluded.updated,"
                        " updated_by = excluded.updated_by", (name, value, time.time(), by))

    def subscribers(self) -> "list[tuple[str, dict[str, Any]]]":
        with self._lock:
            rows = self.db.execute(
                "SELECT owner, digest, language, hotel, last_sent FROM prefs WHERE digest = 1 ORDER BY owner").fetchall()
        return [(owner, {"digest": bool(digest), "language": language, "hotel": hotel or None,
                         "last_sent": last_sent or None})
                for owner, digest, language, hotel, last_sent in rows]

    def save_recommendations(self, owner: str, language: str, hotel: str, day: str, generated_at: str,
                             items: "list[dict[str, Any]]") -> None:
        payload = json.dumps(items)
        with self._lock, self.db:
            self.db.execute("BEGIN")
            self.db.execute(
                "INSERT INTO recommendations (owner, language, hotel, day, generated_at, items) VALUES (?, ?, ?, ?, ?, ?)"
                " ON CONFLICT (owner, language, hotel, day) DO UPDATE SET generated_at = excluded.generated_at,"
                " items = excluded.items", (owner, language, hotel, day, generated_at, payload))
            self.db.execute("DELETE FROM recommendations WHERE day < ?", (day,))  # only today's are kept

    def load_recommendations(self, owner: str, language: str, hotel: str,
                             day: str) -> "tuple[list[dict[str, Any]], str] | None":
        with self._lock:
            row = self.db.execute("SELECT items, generated_at FROM recommendations WHERE owner = ? AND language = ?"
                                  " AND hotel = ? AND day = ?", (owner, language, hotel, day)).fetchone()
        return (json.loads(row[0]), row[1]) if row else None

    def saw_recommendations(self, owner: str, language: str, hotel: str) -> None:
        with self._lock:
            self.db.execute(
                "INSERT INTO recommendation_readers (owner, language, hotel, last_seen) VALUES (?, ?, ?, ?)"
                " ON CONFLICT (owner, language, hotel) DO UPDATE SET last_seen = excluded.last_seen",
                (owner, language, hotel, time.time()))

    def recommendation_readers(self, days: int = 14) -> "list[tuple[str, str, str]]":
        """(owner, language, hotel) of everyone who looked at recommendations in the last `days`."""
        with self._lock:
            rows = self.db.execute("SELECT owner, language, hotel FROM recommendation_readers WHERE last_seen >= ?"
                                   " ORDER BY last_seen DESC", (time.time() - days * 86400,)).fetchall()
        return [tuple(r) for r in rows]

    REPORT_FIELDS = ("id", "title", "question", "hotel", "language", "schedule", "weekday", "created", "last_run")

    def _report(self, row) -> dict[str, Any]:
        r = dict(zip(self.REPORT_FIELDS, row))
        r["hotel"] = r["hotel"] or None
        r["last_run"] = r["last_run"] or None
        return r

    def reports(self, owner: str | None) -> "list[dict[str, Any]]":
        with self._lock:
            rows = self.db.execute(f"SELECT {', '.join(self.REPORT_FIELDS)} FROM reports WHERE owner = ? ORDER BY created",
                                   (owner or "",)).fetchall()
        return [self._report(r) for r in rows]

    def report(self, owner: str | None, report_id: str) -> dict[str, Any] | None:
        with self._lock:
            row = self.db.execute(f"SELECT {', '.join(self.REPORT_FIELDS)} FROM reports WHERE owner = ? AND id = ?",
                                  (owner or "", report_id)).fetchone()
        return self._report(row) if row else None

    def create_report(self, owner: str | None, title: str, question: str, hotel: str | None, language: str,
                      schedule: str = "none", weekday: int = 0) -> dict[str, Any]:
        report_id = f"rep_{secrets.token_hex(8)}"
        with self._lock:
            self.db.execute(
                "INSERT INTO reports (id, owner, title, question, hotel, language, schedule, weekday, created)"
                " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                (report_id, owner or "", _title(title), question, (hotel or "").upper(), language, schedule, weekday,
                 time.time()))
        return self.report(owner, report_id)

    def update_report(self, owner: str | None, report_id: str, **changes: Any) -> dict[str, Any] | None:
        allowed = {k: v for k, v in changes.items() if k in ("title", "schedule", "weekday", "last_run") and v is not None}
        if "title" in allowed:
            allowed["title"] = _title(allowed["title"])
        if allowed:
            sets = ", ".join(f"{k} = ?" for k in allowed)
            with self._lock:
                self.db.execute(f"UPDATE reports SET {sets} WHERE owner = ? AND id = ?",
                                (*allowed.values(), owner or "", report_id))
        return self.report(owner, report_id)

    def delete_report(self, owner: str | None, report_id: str) -> bool:
        with self._lock:
            return self.db.execute("DELETE FROM reports WHERE owner = ? AND id = ?", (owner or "", report_id)).rowcount > 0

    def due_reports(self, day: str, weekday: int, day_of_month: int) -> "list[tuple[str, dict[str, Any]]]":
        """(owner, report) of the scheduled reports to email today that haven't been yet."""
        with self._lock:
            rows = self.db.execute(
                f"SELECT owner, {', '.join(self.REPORT_FIELDS)} FROM reports WHERE schedule <> 'none' AND last_run <> ?"
                " AND owner <> '' AND (schedule = 'daily' OR (schedule = 'weekly' AND weekday = ?)"
                " OR (schedule = 'monthly' AND ? = 1)) ORDER BY created", (day, weekday, day_of_month)).fetchall()
        return [(r[0], self._report(r[1:])) for r in rows]
