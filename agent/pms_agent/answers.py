"""Answers being written. Each runs on its own, so a phone that goes to sleep or a page that reloads
doesn't lose it: the events are numbered, and whoever asked can follow them again from where they left
off. Only Stop ends one early."""

import asyncio
import json
import logging
import time
from collections.abc import AsyncIterator, Awaitable, Callable
from typing import Any

log = logging.getLogger(__name__)

# How long a finished answer can still be followed. A completed one is in its saved conversation too;
# a failed one isn't, and this is how a phone that was away learns why.
KEEP_SECONDS = 15 * 60
# A line sent while nothing else is, so both sides notice a connection that died.
PING_SECONDS = 15.0
LAST_EVENTS = {"done", "error", "refusal", "stopped"}


class Answer:
    def __init__(self, answer_id: str, conversation_id: str, question: str):
        self.id, self.conversation_id, self.question = answer_id, conversation_id, question
        self.events: list[dict[str, Any]] = []
        self.finished_at: float | None = None
        self.task: asyncio.Task | None = None
        self._changed = asyncio.Event()

    @property
    def ended(self) -> bool:
        return self.finished_at is not None or bool(self.events and self.events[-1]["event"] in LAST_EVENTS)

    def add(self, event: str, data: Any) -> None:
        self.events.append({"event": event, "data": data})
        self._wake()

    def finish(self, stopped: bool) -> None:
        if stopped and not self.ended:
            self.add("stopped", {})
        self.finished_at = time.monotonic()
        self._wake()

    def _wake(self) -> None:
        self._changed.set()
        self._changed = asyncio.Event()

    async def follow(self, after: int = 0) -> AsyncIterator[str]:
        """The events after number `after` as server-sent events, then the new ones as they happen."""
        sent = after
        while True:
            while sent < len(self.events):
                ev = self.events[sent]
                sent += 1
                yield (f"id: {sent}\nevent: {ev['event']}\n"
                       f"data: {json.dumps(ev['data'], ensure_ascii=False, default=str)}\n\n")
            if self.finished_at is not None:
                return
            try:
                await asyncio.wait_for(self._changed.wait(), PING_SECONDS)
            except TimeoutError:
                yield ": still working\n\n"


class Answers:
    def __init__(self):
        self._all: dict[tuple[str | None, str], Answer] = {}

    def get(self, owner: str | None, answer_id: str) -> Answer | None:
        self._forget_old()
        return self._all.get((owner, answer_id))

    def running(self, owner: str | None, conversation_id: str) -> Answer | None:
        """The answer being written in this conversation, if there is one."""
        return next((a for (who, _), a in self._all.items()
                     if who == owner and a.conversation_id == conversation_id and not a.ended), None)

    def start(self, owner: str | None, answer: Answer, write: Callable[[Answer], Awaitable[None]],
              failed: str) -> Answer:
        """Runs `write`, which adds the answer's events. `failed`: what to say if it breaks."""
        self._forget_old()
        self._all[(owner, answer.id)] = answer

        async def run() -> None:
            try:
                await write(answer)
            except Exception:
                log.exception("answer failed")
                answer.add("error", {"message": failed})

        answer.task = asyncio.create_task(run())
        # Not in run(): a task stopped before its first step never gets there.
        answer.task.add_done_callback(lambda task: answer.finish(task.cancelled()))
        return answer

    async def stop(self, answer: Answer) -> None:
        """Ends it now; the conversation stays as it was before the question."""
        if answer.task and not answer.task.done():
            answer.task.cancel()
            await asyncio.wait([answer.task])

    def close(self) -> None:
        for answer in self._all.values():
            if answer.task:
                answer.task.cancel()

    def _forget_old(self) -> None:
        now = time.monotonic()
        for key in [k for k, a in self._all.items() if a.finished_at is not None and now - a.finished_at > KEEP_SECONDS]:
            del self._all[key]
