"""The Admin page's log of calls to the Claude API: who asked what, for which hotel, the answer or why
there isn't one, how long it took, and the tokens with what they cost at Anthropic's list prices.

A line is one question. Answering it can take several requests (one per round of tools): their tokens
and cost are added up. Kept in the agent's database for PMS_API_LOG_DAYS, only with user accounts on,
since only administrators can read it."""

import asyncio
import logging
import re
import time
import unicodedata
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from datetime import UTC, datetime
from typing import Any, Literal

import anthropic
from pydantic import BaseModel, Field, field_validator

from .conversations import ConversationStore
from .prompts import MESSAGES

log = logging.getLogger(__name__)

# US dollars per million tokens: input, output, cache write (5 minutes), cache read.
# https://platform.claude.com/docs/en/about-claude/pricing#model-pricing (read 2026-12-23)
PRICES: dict[str, tuple[float, float, float, float]] = {
    "claude-fable-5-2": (8, 40, 10, 0.20),
    "claude-fable-5-1": (10, 50, 12.50, 0.25),
    "claude-fable-5": (10, 50, 12.50, 1),
    "claude-opus-5-6": (4, 20, 5, 0.20),
    "claude-opus-5-5": (4, 20, 5, 0.20),
    "claude-opus-5": (5, 25, 6.25, 0.50),
    "claude-opus-4-8": (5, 25, 6.25, 0.50),
    "claude-opus-4-7": (5, 25, 6.25, 0.50),
    "claude-opus-4-6": (5, 25, 6.25, 0.50),
    "claude-sonnet-5-6": (2, 10, 2.50, 0.10),
    "claude-sonnet-5-5": (2, 10, 2.50, 0.10),
    "claude-sonnet-5": (2, 10, 2.50, 0.20),
    "claude-sonnet-4-6": (3, 15, 3.75, 0.30),
    "claude-haiku-5-5": (0.10, 0.50, 0.125, 0.01),
    "claude-haiku-4-5": (1, 5, 1.25, 0.10),
}
# Models that cost more when the prompt (cached tokens included) is over this many tokens.
LONG_PROMPT = 100_000
LONG_PROMPT_PRICES = {"claude-haiku-5-5": (0.50, 2.50, 0.625, 0.05)}

USAGE_FIELDS = ("input_tokens", "output_tokens", "cache_creation_input_tokens", "cache_read_input_tokens")
MAX_REPLY_CHARS = 100_000
PREVIEW_CHARS = 300  # of the request and the reply, in the list; the whole texts come with one call

SCHEMA = """
CREATE TABLE IF NOT EXISTS api_calls (
    id INTEGER PRIMARY KEY,
    kind TEXT NOT NULL,           -- chat, task, recommendations, email_design, test or check
    owner TEXT NOT NULL,          -- the user's email
    hotel TEXT NOT NULL,          -- code of the hotel picked, or '' for all of them
    model TEXT NOT NULL,          -- the one that answered, else the one asked
    effort TEXT NOT NULL,
    requests INTEGER NOT NULL,
    started REAL NOT NULL,
    finished REAL NOT NULL,
    input_tokens INTEGER NOT NULL,
    output_tokens INTEGER NOT NULL,
    cache_creation_input_tokens INTEGER NOT NULL,
    cache_read_input_tokens INTEGER NOT NULL,
    cost REAL,                    -- US dollars when it was made; NULL when the model isn't in PRICES
    error TEXT NOT NULL,          -- why there is no complete answer; '' when there is
    request TEXT NOT NULL,        -- long texts last, so the rest is read without them
    request_words TEXT NOT NULL,  -- fold() of the request, and of what the Reply column shows, to search
    reply_words TEXT NOT NULL,    -- and sort them: folding every text on each search would take seconds
    reply TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS api_calls_started ON api_calls (started);
CREATE INDEX IF NOT EXISTS api_calls_owner ON api_calls (owner);
CREATE INDEX IF NOT EXISTS api_calls_hotel ON api_calls (hotel);
CREATE INDEX IF NOT EXISTS api_calls_model ON api_calls (model, effort);
"""


def cost(model: str, usage: Any) -> float | None:
    """What these tokens cost in US dollars; None for a model whose price isn't known here."""
    tokens = [getattr(usage, f, None) or 0 for f in USAGE_FIELDS]
    name = re.sub(r"-\d{8}$", "", model)
    prompt = tokens[0] + tokens[2] + tokens[3]
    prices = (LONG_PROMPT_PRICES.get(name) if prompt > LONG_PROMPT else None) or PRICES.get(name)
    return sum(n * price for n, price in zip(tokens, prices)) / 1_000_000 if prices else None


def reason(e: BaseException, language: str = "en") -> str:
    """Why a call failed, for administrators: in Anthropic's own words when it answered."""
    while isinstance(e, BaseExceptionGroup) and len(e.exceptions) == 1:
        e = e.exceptions[0]
    text = MESSAGES[language]
    if isinstance(e, asyncio.CancelledError):
        return text["stopped"]
    if isinstance(e, (anthropic.APITimeoutError, TimeoutError)):
        return text["api_timeout"]
    if isinstance(e, anthropic.APIConnectionError):
        return text["api_unreachable"]
    if isinstance(e, anthropic.APIStatusError):
        error = e.body.get("error") if isinstance(e.body, dict) else None
        why = error.get("message") if isinstance(error, dict) else None
        return f"HTTP {e.status_code}: {why or e.message}"
    if isinstance(e, TypeError) and "authentication" in str(e):
        return text["no_key"]
    return str(e)[:500] or type(e).__name__


class Call:
    """One question to Claude: counts what its requests use, and is logged once it ends."""

    def __init__(self, calls: "ApiLog", ai: Any, kind: str, user: str | None, hotel: str | None, request: str):
        self.calls, self.ai, self.kind = calls, ai, kind
        self.user, self.hotel, self.request = user or "", (hotel or "").upper(), request
        self.started = time.time()
        self.finished: float | None = None
        self.requests = 0
        self.usage = dict.fromkeys(USAGE_FIELDS, 0)
        self.cost: float | None = 0.0
        self.answered_by: str | None = None  # the model, as Anthropic's answer names it

    @asynccontextmanager
    async def stream(self, **params: Any) -> AsyncIterator[Any]:
        """A streamed request; its tokens count however it ends."""
        self.requests += 1
        async with self.ai.client.beta.messages.stream(**params) as stream:
            try:
                yield stream
            finally:
                try:
                    message = stream.current_message_snapshot
                except AssertionError:  # it ended before Anthropic answered anything
                    message = None
                self._count(message)

    async def create(self, **params: Any) -> Any:
        self.requests += 1
        message = await self.ai.client.messages.create(**params)
        self._count(message)
        return message

    def _count(self, message: Any) -> None:
        usage = getattr(message, "usage", None)
        if usage is None:
            return
        self.answered_by = getattr(message, "model", None) or self.answered_by
        # When a fallback model answered, each attempt is billed at its own model's price.
        attempts = [i for i in getattr(usage, "iterations", None) or [] if i.type in ("message", "fallback_message")]
        for attempt in attempts or [usage]:
            for f in USAGE_FIELDS:
                self.usage[f] += getattr(attempt, f, None) or 0
            spent = cost(getattr(attempt, "model", None) or self.answered_by or self.ai.model, attempt)
            self.cost = None if spent is None or self.cost is None else self.cost + spent

    def finish(self, reply: str = "", error: str = "") -> None:
        """Logs the call; `error` when there's no complete answer. Nothing if Claude wasn't asked."""
        if self.finished is None:
            self.finished = time.time()
            if self.requests:
                self.calls.save(self, reply.strip()[:MAX_REPLY_CHARS], error)

    @property
    def seconds(self) -> float:
        return (self.finished or time.time()) - self.started


TOKENS = " + ".join(USAGE_FIELDS)
# From the lowest to the highest, not from A to Z.
EFFORT_RANK = "CASE effort WHEN 'low' THEN 1 WHEN 'medium' THEN 2 WHEN 'high' THEN 3 WHEN 'xhigh' THEN 4 WHEN 'max' THEN 5 ELSE 0 END"
# Texts are sorted by how they start, ignoring case and accents.
SORTS = {
    "user": "owner", "hotel": "hotel", "request": f"substr(request_words, 1, {PREVIEW_CHARS})", "failed": "error <> ''",
    "reply": f"substr(reply_words, 1, {PREVIEW_CHARS})", "model": f"model || ' ' || {EFFORT_RANK}",
    "started": "started", "finished": "finished",
    "seconds": "finished - started", "tokens": TOKENS, "cost": "cost",
}


class CallQuery(BaseModel):
    """A page of the log: every column can be sorted and filtered."""
    page: int = Field(default=1, ge=1, le=1_000_000)
    size: int = Field(default=25, ge=1, le=100)
    sort: Literal[tuple(SORTS)] = "started"
    desc: bool = True
    user: str | None = Field(default=None, max_length=254)
    hotel: str | None = Field(default=None, max_length=12)  # a code; "" for questions about all of them
    request: str | None = Field(default=None, max_length=200)  # text in it
    reply: str | None = Field(default=None, max_length=200)
    failed: bool | None = None
    model: str | None = Field(default=None, max_length=100)
    effort: str | None = Field(default=None, max_length=20)
    started_from: datetime | None = None
    started_to: datetime | None = None  # not included
    finished_from: datetime | None = None
    finished_to: datetime | None = None
    seconds_min: float | None = Field(default=None, ge=0)
    seconds_max: float | None = Field(default=None, ge=0)
    tokens_min: float | None = Field(default=None, ge=0)
    tokens_max: float | None = Field(default=None, ge=0)
    cost_min: float | None = Field(default=None, ge=0)
    cost_max: float | None = Field(default=None, ge=0)

    @field_validator("started_from", "started_to", "finished_from", "finished_to")
    @classmethod
    def _utc(cls, v: datetime | None) -> datetime | None:
        return v.replace(tzinfo=UTC) if v and v.tzinfo is None else v

    def where(self) -> tuple[str, list[Any]]:
        parts: list[str] = []
        args: list[Any] = []

        def add(sql: str, value: Any) -> None:
            if value is not None:
                parts.append(sql)
                args.append(value)

        add("owner = ?", self.user)
        add("hotel = ?", self.hotel)
        add("model = ?", self.model)
        add("effort = ?", self.effort)
        add("instr(request_words, ?) > 0", fold(self.request.strip()) if self.request and self.request.strip() else None)
        add("instr(reply_words, ?) > 0", fold(self.reply.strip()) if self.reply and self.reply.strip() else None)
        add("(error <> '') = ?", None if self.failed is None else int(self.failed))
        for name in ("started", "finished"):
            for end, sign in (("from", ">="), ("to", "<")):
                at = getattr(self, f"{name}_{end}")
                add(f"{name} {sign} ?", at.timestamp() if at else None)
        for name in ("seconds", "tokens", "cost"):
            add(f"{SORTS[name]} >= ?", getattr(self, f"{name}_min"))
            add(f"{SORTS[name]} <= ?", getattr(self, f"{name}_max"))
        return " AND ".join(parts) or "1", args


def fold(text: str | None) -> str:
    """Lower case without accents, so "ocupacion" finds "Ocupación"."""
    if not text or text.isascii():
        return (text or "").lower()
    return "".join(c for c in unicodedata.normalize("NFD", text.casefold()) if not unicodedata.combining(c))


def _iso(at: float) -> str:
    return datetime.fromtimestamp(at, UTC).isoformat(timespec="milliseconds").replace("+00:00", "Z")


class ApiLog:
    COLUMNS = ("id", "kind", "owner", "hotel", "model", "effort", "requests", "started", "finished", *USAGE_FIELDS,
               "cost", "error")

    def __init__(self, store: ConversationStore | None = None, days: int = 365):
        """Without a `store`, calls are counted but not kept."""
        self.store, self.days = store, days
        if store:
            with store._lock:
                store.db.executescript(SCHEMA)
            self.prune()

    def start(self, ai: Any, kind: str, user: str | None, hotel: str | None, request: str) -> Call:
        return Call(self, ai, kind, user, hotel, request)

    def prune(self) -> None:
        """Deletes the calls older than `days`: when the agent starts, every day, and before the log is read."""
        if self.store:
            with self.store._lock:
                self.store.db.execute("DELETE FROM api_calls WHERE started < ?", (time.time() - self.days * 86400,))

    def save(self, call: Call, reply: str, error: str) -> None:
        if not self.store:
            return
        values = {
            "kind": call.kind, "owner": call.user, "hotel": call.hotel, "model": call.answered_by or call.ai.model,
            "effort": call.ai.effort, "requests": call.requests, "started": call.started, "finished": call.finished,
            **call.usage, "cost": call.cost, "error": error,
            "request": call.request, "request_words": fold(call.request), "reply_words": fold(error or reply), "reply": reply,
        }
        try:
            with self.store._lock:
                self.store.db.execute(f"INSERT INTO api_calls ({', '.join(values)})"
                                      f" VALUES ({', '.join('?' * len(values))})", tuple(values.values()))
        except Exception:  # an answer is never lost because it couldn't be logged
            log.exception("a call to Claude couldn't be logged")

    def _call(self, row: tuple) -> dict[str, Any]:
        c = dict(zip((*self.COLUMNS, "request", "reply"), row))
        usage = {f: c.pop(f) for f in USAGE_FIELDS}
        user = c.pop("owner") or None
        return {**c, "user": user, "hotel": c["hotel"] or None, "failed": bool(c["error"]),
                "seconds": round(c["finished"] - c["started"], 3), "started": _iso(c["started"]),
                "finished": _iso(c["finished"]), "usage": usage, "tokens": sum(usage.values())}

    def page(self, q: CallQuery) -> dict[str, Any]:
        assert self.store is not None
        self.prune()
        where, args = q.where()
        order = f"{SORTS[q.sort]} {'DESC' if q.desc else 'ASC'} NULLS LAST, id {'DESC' if q.desc else 'ASC'}"
        with self.store._lock:
            db = self.store.db
            total, spent = db.execute(f"SELECT count(*), total(cost) FROM api_calls WHERE {where}", args).fetchone()
            rows = db.execute(
                f"SELECT {', '.join(self.COLUMNS)}, substr(request, 1, {PREVIEW_CHARS}), substr(reply, 1, {PREVIEW_CHARS})"
                f" FROM api_calls WHERE {where} ORDER BY {order} LIMIT ? OFFSET ?",
                (*args, q.size, (q.page - 1) * q.size)).fetchall()
            # What the log has, for the filters to choose from.
            users, hotels, models, efforts = (
                [r[0] for r in db.execute(f"SELECT DISTINCT {c} FROM api_calls WHERE {c} <> '' ORDER BY {by}")]
                for c, by in (("owner", "owner"), ("hotel", "hotel"), ("model", "model"), ("effort", EFFORT_RANK)))
        return {"calls": [self._call(r) for r in rows], "total": total, "cost": spent,
                "users": users, "hotels": hotels, "models": models, "efforts": efforts}

    def get(self, call_id: int) -> dict[str, Any] | None:
        """One call, with the whole question and answer."""
        assert self.store is not None
        self.prune()
        with self.store._lock:
            row = self.store.db.execute(f"SELECT {', '.join(self.COLUMNS)}, request, reply FROM api_calls WHERE id = ?",
                                        (call_id,)).fetchone()
        return self._call(row) if row else None
