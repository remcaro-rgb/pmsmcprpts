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
from datetime import UTC, datetime
from typing import Any
from zoneinfo import ZoneInfo

from .scheduler import next_occurrence, valid_zone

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
    last_run TEXT NOT NULL DEFAULT ''       -- when it last ran (ISO, UTC; only the day before tasks had a time)
    -- and REPORT_COLUMNS below
);
CREATE INDEX IF NOT EXISTS reports_owner ON reports (owner, created);
CREATE TABLE IF NOT EXISTS report_files (
    report_id TEXT PRIMARY KEY REFERENCES reports (id) ON DELETE CASCADE,
    filename TEXT NOT NULL,
    data BLOB NOT NULL            -- the attached template its document is filled from
);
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

# Columns of `reports` added since the first version (added to existing files when they're opened).
REPORT_COLUMNS = {
    "time": "TEXT NOT NULL DEFAULT ''",          # HH:MM it runs at; '' for PMS_DIGEST_TIME
    "timezone": "TEXT NOT NULL DEFAULT ''",      # whose clock that is; '' for PMS_TIMEZONE
    "recipients": "TEXT NOT NULL DEFAULT '[]'",  # JSON [{channel: email|whatsapp, address}]; none: the owner's email
    "paused": "INTEGER NOT NULL DEFAULT 0",
    "document": "TEXT NOT NULL DEFAULT ''",      # JSON: how the document it makes again was made (tasks.py)
    "next_run": "REAL NOT NULL DEFAULT 0",       # epoch seconds; 0 when it isn't scheduled, or paused
    "attempts": "INTEGER NOT NULL DEFAULT 0",    # failed tries of the run that's due
    "period": "TEXT NOT NULL DEFAULT ''",        # the website's period when it was asked (mtd...), for no dates
    "last_status": "TEXT NOT NULL DEFAULT ''",   # ok, partial or error
    "last_detail": "TEXT NOT NULL DEFAULT ''",   # who didn't get it, or why it failed
}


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
    """Merges consecutive text and thinking deltas, and keeps the last `ui` event of each interface (it
    has all of it); replaying the result renders the same answer."""
    out: list[dict[str, Any]] = []
    drawn: dict[str, int] = {}  # where each interface is in `out`
    for ev in events:
        last = out[-1] if out else None
        if ev["event"] == "ui":
            if ev["data"]["id"] in drawn:
                out[drawn[ev["data"]["id"]]] = ev
                continue
            drawn[ev["data"]["id"]] = len(out)
        if last and ev["event"] in ("text", "thinking") and last["event"] == ev["event"]:
            out[-1] = {"event": ev["event"], "data": {"text": last["data"]["text"] + ev["data"]["text"]}}
        else:
            out.append(ev)
    return out


def _title(text: str) -> str:
    text = " ".join(text.split())
    return text if len(text) <= TITLE_CHARS else text[: TITLE_CHARS - 1].rstrip() + "…"


class ConversationStore:
    def __init__(self, path: str = ":memory:", cache_size: int = 200, default_time: str = "07:00",
                 default_zone: str = "UTC"):
        """`default_time` (HH:MM) and `default_zone`: when tasks run that don't have their own."""
        self.default_time, self.default_zone = default_time, default_zone if valid_zone(default_zone) else "UTC"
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
        report_columns = {r[1] for r in self.db.execute("PRAGMA table_info(reports)")}
        for column, ddl in REPORT_COLUMNS.items():
            if column not in report_columns:
                self.db.execute(f"ALTER TABLE reports ADD COLUMN {column} {ddl}")
        self.cache_size = cache_size
        # Loaded conversations, with the lock that serializes their turns.
        self._live: OrderedDict[str, Conversation] = OrderedDict()
        # Reports scheduled before each kept its next run.
        for owner, report in self._reports("schedule <> 'none' AND paused = 0 AND next_run = 0", ()):
            self.plan_report(owner, report["id"])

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

    def language(self, owner: str) -> str | None:
        """The one the user saved with their preferences, if they did."""
        with self._lock:
            row = self.db.execute("SELECT language FROM prefs WHERE owner = ?", (owner,)).fetchone()
        return row[0] if row else None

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

    REPORT_FIELDS = ("id", "title", "question", "hotel", "language", "schedule", "weekday", "time", "timezone",
                     "recipients", "paused", "document", "next_run", "attempts", "created", "last_run", "last_status",
                     "last_detail", "period")

    def _report(self, row) -> dict[str, Any]:
        r = dict(zip(self.REPORT_FIELDS, row))
        r["hotel"] = r["hotel"] or None
        r["time"] = r["time"] or self.default_time
        r["timezone"] = r["timezone"] or self.default_zone
        r["recipients"] = json.loads(r["recipients"] or "[]")
        r["paused"] = bool(r["paused"])
        r["document"] = json.loads(r["document"])["filename"] if r["document"] else None
        for key in ("next_run", "last_run", "last_status", "last_detail", "period"):
            r[key] = r[key] or None
        return r

    def _reports(self, where: str, args: tuple) -> "list[tuple[str, dict[str, Any]]]":
        with self._lock:
            rows = self.db.execute(f"SELECT owner, {', '.join(self.REPORT_FIELDS)} FROM reports WHERE {where}"
                                   " ORDER BY created", args).fetchall()
        return [(r[0], self._report(r[1:])) for r in rows]

    def reports(self, owner: str | None) -> "list[dict[str, Any]]":
        return [r for _, r in self._reports("owner = ?", (owner or "",))]

    def report(self, owner: str | None, report_id: str) -> dict[str, Any] | None:
        found = self._reports("owner = ? AND id = ?", (owner or "", report_id))
        return found[0][1] if found else None

    def create_report(self, owner: str | None, title: str, question: str, hotel: str | None, language: str,
                      schedule: str = "none", weekday: int = 0, at: str = "",
                      recipients: "list[dict[str, str]] | None" = None, timezone: str = "",
                      document: "dict[str, Any] | None" = None,
                      template: "tuple[str, bytes] | None" = None, period: str | None = None) -> dict[str, Any]:
        """`document`: how the document it repeats was made (tasks.document_recipe); `template`: the
        attached file that document was filled from (name, content), kept with the task."""
        report_id = f"rep_{secrets.token_hex(8)}"
        with self._lock, self.db:
            self.db.execute("BEGIN")
            self.db.execute(
                "INSERT INTO reports (id, owner, title, question, hotel, language, schedule, weekday, time, timezone,"
                " recipients, document, period, created) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                (report_id, owner or "", _title(title), question, (hotel or "").upper(), language, schedule, weekday,
                 at, timezone, json.dumps(recipients or []), json.dumps(document) if document else "",
                 period or "", time.time()))
            if template:
                self.db.execute("INSERT INTO report_files (report_id, filename, data) VALUES (?, ?, ?)",
                                (report_id, *template))
        self.plan_report(owner, report_id)
        return self.report(owner, report_id)

    REPORT_CHANGES = ("title", "question", "schedule", "weekday", "time", "timezone", "recipients", "paused")
    WHEN = {"schedule", "weekday", "time", "timezone", "paused"}  # changes that move the next run

    def update_report(self, owner: str | None, report_id: str, **changes: Any) -> dict[str, Any] | None:
        allowed = {k: v for k, v in changes.items() if k in self.REPORT_CHANGES and v is not None}
        if "recipients" in allowed:
            allowed["recipients"] = json.dumps(allowed["recipients"])
        if "title" in allowed:
            allowed["title"] = _title(allowed["title"])
        if allowed:
            sets = ", ".join(f"{k} = ?" for k in allowed)
            with self._lock:
                self.db.execute(f"UPDATE reports SET {sets} WHERE owner = ? AND id = ?",
                                (*allowed.values(), owner or "", report_id))
            if self.WHEN & allowed.keys():
                self.plan_report(owner, report_id)
        return self.report(owner, report_id)

    def plan_report(self, owner: str | None, report_id: str, now: datetime | None = None,
                    retry_at: float | None = None) -> None:
        """Sets when the task runs next: at its next scheduled time after now, or at `retry_at` when
        the last try failed. Nothing for a report without a schedule, or a paused one."""
        report = self.report(owner, report_id)
        if report is None:
            return
        run = None if report["paused"] else next_occurrence(
            now or datetime.now(UTC), report["schedule"], report["weekday"], report["time"], ZoneInfo(report["timezone"]))
        at = min(retry_at, run.timestamp()) if retry_at and run else run.timestamp() if run else 0
        with self._lock:
            self.db.execute("UPDATE reports SET next_run = ?, attempts = ? WHERE id = ?",
                            (at, report["attempts"] + 1 if retry_at else 0, report_id))

    def record_run(self, report_id: str, status: str, detail: str = "", now: datetime | None = None) -> None:
        """How the last run went: ok, partial (`detail`: who didn't get it) or error (`detail`: why)."""
        with self._lock:
            self.db.execute("UPDATE reports SET last_run = ?, last_status = ?, last_detail = ? WHERE id = ?",
                            ((now or datetime.now(UTC)).astimezone(UTC).isoformat(timespec="seconds"), status, detail,
                             report_id))

    def report_document(self, report_id: str) -> "tuple[dict[str, Any] | None, tuple[str, bytes] | None]":
        """How to make the task's document again, and the attached file it's filled from."""
        with self._lock:
            row = self.db.execute("SELECT document FROM reports WHERE id = ?", (report_id,)).fetchone()
            template = self.db.execute("SELECT filename, data FROM report_files WHERE report_id = ?",
                                       (report_id,)).fetchone()
        return (json.loads(row[0]) if row and row[0] else None), template

    def delete_report(self, owner: str | None, report_id: str) -> bool:
        with self._lock:
            return self.db.execute("DELETE FROM reports WHERE owner = ? AND id = ?", (owner or "", report_id)).rowcount > 0

    def due_reports(self, now: float) -> "list[tuple[str, dict[str, Any]]]":
        """(owner, report) of the scheduled tasks whose time has come."""
        return self._reports("next_run > 0 AND next_run <= ? AND schedule <> 'none' AND paused = 0 AND owner <> ''",
                             (now,))
