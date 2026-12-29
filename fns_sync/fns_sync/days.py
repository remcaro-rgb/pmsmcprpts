"""Which past days each web service has been imported for (pms.fns_sync_days), and the days
administrators ask to import (pms.fns_import_requests): both in the website's Admin page.

A run's calls say it all: each has its web service, its dates and whether it was answered and saved.
Only days that had ended are kept: today's data still changes, and future days are forecasts."""

import logging
from datetime import date, datetime, timedelta
from typing import Any, Iterable
from zoneinfo import ZoneInfo

import psycopg
from psycopg.rows import dict_row

log = logging.getLogger("fns_sync")

# The import step of each web service that is asked for by dates (the others are lists, or only look ahead).
SERVICES = {"revenue": "revenue", "production_cc": "production_cc", "production": "production",
            "sales_reservations": "sales_reservations", "reservations": "reservations", "pos": "pos",
            "pos_tickets": "pos_tickets", "payments": "accounting", "invoices": "accounting",
            "accounting_production": "accounting", "exchange": "exchange"}
RESERVATION_SEARCHES = 3  # sync.RESERVATION_STATES: a day has its reservations after all of them
MAX_ATTEMPTS = 3  # of a request the service was stopped in the middle of
BACKFILLED = "sync-days-2026-12"


def _window(call: dict) -> tuple[str, date, date] | None:
    """(label, first day, last day) of a call like "Todas 2026-01-01..2026-01-30"."""
    label, _, span = (call.get("window") or "").rpartition(" ")
    try:
        a, b = span.split("..")
        return label, date.fromisoformat(a), date.fromisoformat(b)
    except ValueError:
        return None


def results(calls: list[dict], today: date, chunk_days: int = 30) -> dict[tuple[str, date], str | None]:
    """{(service, day): None when it was imported, else why not} for the days before today that a run's
    calls asked for."""
    outcome: dict[tuple[str, date], dict[str, str | None]] = {}
    for i, call in enumerate(calls):
        window = _window(call)
        if call.get("method") not in SERVICES or window is None or "ok" not in call:
            continue
        label, a, b = window
        error = None if call["ok"] else call.get("error") or "failed"
        if error and call.get("split") and (b - a).days >= chunk_days:
            continue  # asked for again in shorter parts: the next calls
        after = calls[i + 1] if i + 1 < len(calls) else None
        if not error and after and "window" not in after and not after.get("ok"):
            error = after.get("error") or "not saved"  # answered, but it couldn't be saved
        for n in range((min(b, today - timedelta(days=1)) - a).days + 1):
            outcome.setdefault((call["method"], a + timedelta(days=n)), {})[label] = \
                f"{label}: {error}" if error and label else error
    found = {}
    for (service, day), parts in outcome.items():
        error = next((e for e in parts.values() if e), None)
        if error is None and service == "reservations" and len(parts) < RESERVATION_SEARCHES:
            error = "the import stopped before its last search"
        found[service, day] = error
    return found


def available(conn: psycopg.Connection) -> bool:
    """False in a database from before these tables: imports go on without them."""
    return conn.execute("SELECT to_regclass('pms.fns_sync_days') IS NOT NULL "
                        "AND to_regclass('pms.fns_import_requests') IS NOT NULL").fetchone()[0]


def record(conn: psycopg.Connection, hotel_id: int, calls: list[dict], today: date, at: datetime | None = None) -> None:
    at = at or datetime.now().astimezone()
    rows = [(hotel_id, service, day, None if error else at, at if error else None, error and error[:500])
            for (service, day), error in results(calls, today).items()]
    if not rows:
        return
    with conn.transaction(), conn.cursor() as cur:
        cur.executemany(
            "INSERT INTO pms.fns_sync_days AS d (hotel_id, service, day, ok_at, failed_at, error) "
            "VALUES (%s, %s, %s, %s, %s, %s) ON CONFLICT (hotel_id, day, service) DO UPDATE SET "
            "ok_at = coalesce(excluded.ok_at, d.ok_at), "
            "failed_at = CASE WHEN excluded.ok_at IS NULL THEN excluded.failed_at END, "
            "error = CASE WHEN excluded.ok_at IS NULL THEN excluded.error END", rows)


def backfill(conn: psycopg.Connection) -> None:
    """Once: the days of the imports from before pms.fns_sync_days, from what each run kept of its calls."""
    if conn.execute("SELECT 1 FROM pms.fns_schema_changes WHERE name = %s", (BACKFILLED,)).fetchone():
        return
    runs = conn.execute("SELECT r.id, r.hotel_id, h.timezone FROM pms.fns_sync_runs r JOIN pms.hotels h ON h.id = r.hotel_id "
                        "WHERE r.status <> 'running' ORDER BY r.id").fetchall()
    with conn.transaction():
        for run_id, hotel_id, zone in runs:
            started, calls = conn.execute("SELECT started_at, calls FROM pms.fns_sync_runs WHERE id = %s",
                                          (run_id,)).fetchone()
            record(conn, hotel_id, calls, started.astimezone(ZoneInfo(zone)).date(), started)
        conn.execute("INSERT INTO pms.fns_schema_changes (name) VALUES (%s) ON CONFLICT DO NOTHING", (BACKFILLED,))
    if runs:
        log.info("days imported so far worked out from %s earlier imports", len(runs))


def ranges(days: Iterable[date]) -> list[tuple[date, date]]:
    """The days as runs of consecutive ones: [(first, last), ...]."""
    out: list[tuple[date, date]] = []
    for d in sorted(set(days)):
        if out and out[-1][1] == d - timedelta(days=1):
            out[-1] = (out[-1][0], d)
        else:
            out.append((d, d))
    return out


def to_import(conn: psycopg.Connection, hotel_id: int, days: list[date], replace: bool) -> dict[str, list[date]]:
    """The days each step has to import: all of them to replace what there is, else the ones that a web
    service of the step hasn't been imported for."""
    steps: dict[str, list[date]] = {}
    done = set() if replace else {(service, day) for service, day in conn.execute(
        "SELECT service, day FROM pms.fns_sync_days WHERE hotel_id = %s AND ok_at IS NOT NULL AND day = ANY(%s)",
        (hotel_id, days)).fetchall()}
    for service, step in SERVICES.items():
        missing = [d for d in days if (service, d) not in done]
        if missing:
            steps[step] = sorted({*steps.get(step, []), *missing})
    return steps


# --- what administrators ask for ----------------------------------------------------------------------

def next_request(conn: psycopg.Connection) -> dict[str, Any] | None:
    with conn.cursor(row_factory=dict_row) as cur:
        return cur.execute("SELECT id, fns_hotel_id, days, replace FROM pms.fns_import_requests "
                           "WHERE status = 'queued' ORDER BY id LIMIT 1").fetchone()


def start_request(conn: psycopg.Connection, request_id: int) -> bool:
    """False when it was cancelled in the meantime."""
    return conn.execute("UPDATE pms.fns_import_requests SET status = 'running', started_at = now(), "
                        "attempts = attempts + 1 WHERE id = %s AND status = 'queued'", (request_id,)).rowcount == 1


def request_run(conn: psycopg.Connection, request_id: int, run_id: int) -> None:
    conn.execute("UPDATE pms.fns_import_requests SET run_id = %s WHERE id = %s", (run_id, request_id))


def cancelled(conn: psycopg.Connection, request_id: int) -> bool:
    row = conn.execute("SELECT status FROM pms.fns_import_requests WHERE id = %s", (request_id,)).fetchone()
    return row is None or row[0] == "cancelled"


def finish_request(conn: psycopg.Connection, request_id: int, status: str, error: str | None = None) -> None:
    """Its result; one that was cancelled stays so."""
    conn.execute("UPDATE pms.fns_import_requests SET finished_at = now(), error = %s, "
                 "status = CASE WHEN status = 'cancelled' THEN status ELSE %s END WHERE id = %s",
                 (error and error[:500], status, request_id))


def resume_requests(conn: psycopg.Connection) -> None:
    """The ones a stopped service left half done wait again, unless that keeps happening."""
    conn.execute("UPDATE pms.fns_import_requests SET status = CASE WHEN attempts < %s THEN 'queued' ELSE 'failed' END, "
                 "finished_at = CASE WHEN attempts < %s THEN NULL ELSE now() END, "
                 "error = CASE WHEN attempts < %s THEN NULL ELSE 'the import service stopped each time' END "
                 "WHERE status = 'running'", (MAX_ATTEMPTS,) * 3)
