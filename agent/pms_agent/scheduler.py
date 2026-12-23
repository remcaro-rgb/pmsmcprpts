"""When things run: jobs once a day at a set time in PMS_TIMEZONE (the day's recommendations, the
daily email), and each scheduled task at its own time (checked every minute)."""

import asyncio
import logging
import re
from collections.abc import Awaitable, Callable
from datetime import datetime, timedelta, tzinfo
from zoneinfo import ZoneInfo

log = logging.getLogger(__name__)

TIME = re.compile(r"([01]?\d|2[0-3]):([0-5]\d)")


def next_run(now: datetime, at: str, default: str = "07:00") -> datetime:
    """The next time it's `at` (HH:MM) after `now`; `default` if `at` isn't a time."""
    match = TIME.fullmatch(at.strip()) or TIME.fullmatch(default)
    run = now.replace(hour=int(match[1]), minute=int(match[2]), second=0, microsecond=0)
    return run if run > now else run + timedelta(days=1)


def valid_zone(name: str | None) -> bool:
    """A time zone this server knows (IANA name)."""
    try:
        return bool(name) and bool(ZoneInfo(name).key)
    except (OSError, ValueError, KeyError):  # ZoneInfoNotFoundError is a KeyError
        return False


def next_occurrence(after: datetime, schedule: str, weekday: int, at: str, zone: tzinfo) -> datetime | None:
    """The first time after `after` that a task is due: daily, weekly (on `weekday`, 0 = Monday) or
    monthly (the 1st), at `at` (HH:MM) on the clocks of `zone`. None when it has no schedule."""
    if schedule not in ("daily", "weekly", "monthly"):
        return None
    match = TIME.fullmatch(at.strip()) or TIME.fullmatch("07:00")
    day = after.astimezone(zone).date()
    for _ in range(40):  # the longest gap is a month
        if schedule == "daily" or (schedule == "weekly" and day.weekday() == weekday) or (
                schedule == "monthly" and day.day == 1):
            run = datetime(day.year, day.month, day.day, int(match[1]), int(match[2]), tzinfo=zone)
            # Compared as instants: on the clock, times repeat when daylight saving ends.
            if run.timestamp() > after.timestamp():
                return run
        day += timedelta(days=1)
    return None


async def every_day(zone: tzinfo, at: str, job: Callable[[], Awaitable[object]], name: str) -> None:
    log.info("%s every day at %s (%s)", name, at, zone)
    while True:
        now = datetime.now(zone)
        await asyncio.sleep((next_run(now, at) - now).total_seconds())
        try:
            log.info("%s: %s", name, await job())
        except Exception:
            log.exception("%s failed", name)


async def every_minute(job: Callable[[], Awaitable[object]], name: str) -> None:
    """Runs `job` at the start of every minute (it decides what is due)."""
    log.info("%s every minute", name)
    while True:
        now = datetime.now().astimezone()
        await asyncio.sleep(60 - now.second - now.microsecond / 1e6)
        try:
            result = await job()
            if result:
                log.info("%s: %s", name, result)
        except Exception:
            log.exception("%s failed", name)
