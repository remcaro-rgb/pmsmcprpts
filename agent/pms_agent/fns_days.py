"""The Admin page's Imported days: what each FNS web service has imported of every past day of a hotel
(pms.fns_sync_days, which the importer writes), and asking the importer for days
(pms.fns_import_requests): a range, some dates or a month, skipping or replacing what is imported."""

from datetime import date, datetime, timedelta
from typing import Any

from .fns_hotels import SERVICE_SILENT, FnsHotels
from .users import UserError

# fns_sync.days.SERVICES: the web services asked for by dates. A day is imported when all of them are.
SERVICES = ("revenue", "production_cc", "production", "sales_reservations", "reservations", "pos", "pos_tickets",
            "payments", "invoices", "accounting_production", "exchange")
DAY_STATUSES = ("ok", "partial", "failed", "missing")
DAY_SORTS = {"day": "day", "hotel": "code", "status": "array_position(ARRAY['ok', 'partial', 'failed', 'missing'], status)",
             "pending": "cardinality(pending)", "last_at": "last_at"}
MAX_LISTED = 3660  # days in the list at once
MAX_ASKED = 366  # days in one request: a year of production is a call per day
MAX_MISSING = 3660  # how far back all the missing days go
LATEST = 20

# Each hotel's days that have ended, among %(days)s, with the web services not imported yet. A hotel
# that never asks for exchange rates (its currency is the only one) doesn't miss them.
DAYS = """
WITH expected AS (
    SELECT f.id, f.hotel_id, f.code, f.name, (now() AT TIME ZONE f.timezone)::date AS today,
           CASE WHEN EXISTS (SELECT 1 FROM pms.fns_sync_days x WHERE x.hotel_id = f.hotel_id AND x.service = 'exchange')
                THEN %(services)s::text[] ELSE array_remove(%(services)s::text[], 'exchange') END AS services
    FROM pms.fns_hotels f WHERE %(hotels)s::int[] IS NULL OR f.id = ANY(%(hotels)s::int[])
), kept AS (
    SELECT hotel_id, day, array_agg(service) FILTER (WHERE ok_at IS NOT NULL) AS done,
           max(greatest(ok_at, failed_at)) AS last_at,
           jsonb_object_agg(service, jsonb_build_object('ok_at', ok_at, 'failed_at', failed_at, 'error', error)) AS calls
    FROM pms.fns_sync_days WHERE day = ANY(%(days)s::date[]) GROUP BY hotel_id, day
), pending AS (
    SELECT e.id AS hotel, e.code, e.name, d.day, k.last_at, k.calls, e.services,
           ARRAY(SELECT s FROM unnest(e.services) WITH ORDINALITY AS u(s, n)
                 WHERE NOT s = ANY(coalesce(k.done, '{}')) ORDER BY n) AS pending
    FROM expected e JOIN unnest(%(days)s::date[]) AS d(day) ON d.day < e.today
    LEFT JOIN kept k ON k.hotel_id = e.hotel_id AND k.day = d.day
), days AS (
    SELECT *, CASE WHEN cardinality(pending) = 0 THEN 'ok' WHEN calls IS NULL THEN 'missing'
                   WHEN cardinality(pending) = cardinality(services) THEN 'failed' ELSE 'partial' END AS status
    FROM pending
)
"""


def _expand(ranges: list[tuple[date, date]], most: int) -> list[date]:
    days: set[date] = set()
    for start, end in ranges:
        if end < start:
            raise UserError("The last day is before the first one.")
        if (end - start).days >= most:
            raise UserError(f"Choose at most {most} days at a time.")
        days.update(start + timedelta(days=n) for n in range((end - start).days + 1))
    if len(days) > most:
        raise UserError(f"Choose at most {most} days at a time.")
    return sorted(days)


class FnsDays:
    def __init__(self, fns: FnsHotels):
        self.fns = fns

    async def _ready(self, conn) -> None:
        await self.fns._ready(conn)
        row = await (await conn.execute("SELECT to_regclass('pms.fns_sync_days') IS NOT NULL AND "
                                        "to_regclass('pms.fns_import_requests') IS NOT NULL AS ok")).fetchone()
        if not row["ok"]:
            raise UserError("The database needs an update for this page. On the server, in the app's folder, run: "
                            "docker compose up db-update (it shows the error if it can't be applied)", 409)

    async def page(self, start: date, end: date, hotels: list[int], statuses: list[str], services: list[str],
                   sort: str = "day", desc: bool = True, page: int = 1, size: int = 50) -> dict[str, Any]:
        """A page of days, with how many of each status match the other filters."""
        params = {"days": _expand([(start, end)], MAX_LISTED), "hotels": hotels or None, "services": list(SERVICES),
                  "statuses": statuses or list(DAY_STATUSES), "chosen": services or None,
                  "size": size, "skip": (page - 1) * size}
        way = "DESC" if desc else "ASC"
        where = "(%(chosen)s::text[] IS NULL OR pending && %(chosen)s::text[])"
        async with self.fns._connect() as conn:
            await self._ready(conn)
            counts = {r["status"]: r["n"] for r in await (await conn.execute(
                f"{DAYS} SELECT status, count(*) AS n FROM days WHERE {where} GROUP BY 1", params)).fetchall()}
            rows = await (await conn.execute(
                f"{DAYS} SELECT hotel, code, name, day, status, pending, services, last_at, coalesce(calls, '{{}}') AS calls "
                f"FROM days WHERE {where} AND status = ANY(%(statuses)s) "
                f"ORDER BY {DAY_SORTS[sort]} {way} NULLS LAST, day DESC, code LIMIT %(size)s OFFSET %(skip)s",
                params)).fetchall()
        return {"days": rows, "counts": {s: counts.get(s, 0) for s in DAY_STATUSES},
                "total": sum(counts.get(s, 0) for s in params["statuses"])}

    async def _chosen(self, conn, hotels: list[int], ranges: list[tuple[date, date]]) -> dict[int, dict[date, str]]:
        """{hotel: {day: its status}} for the days that have ended."""
        rows = await (await conn.execute(f"{DAYS} SELECT hotel, day, status FROM days ORDER BY hotel, day", {
            "days": _expand(ranges, MAX_ASKED), "hotels": hotels, "services": list(SERVICES)})).fetchall()
        found: dict[int, dict[date, str]] = {}
        for r in rows:
            found.setdefault(r["hotel"], {})[r["day"]] = r["status"]
        return found

    async def _missing(self, conn, hotels: list[int], since: date | None) -> dict[int, dict[date, str]]:
        """{hotel: {day: its status}} for every day not fully imported, from `since` or else from where each
        hotel's history starts (one without history gets it from its first import), except the days that
        are already waiting to be imported."""
        today = datetime.now().astimezone().date()
        earliest = today - timedelta(days=MAX_MISSING - 2)
        if since and since < earliest:
            raise UserError(f"Choose a first day after {earliest - timedelta(days=1)}.")
        starts = {r["id"]: max(r["start"], earliest) for r in await (await conn.execute(
            "SELECT f.id, coalesce(%s::date, least("
            "(SELECT min(history_from) FROM pms.fns_sync_steps s WHERE s.hotel_id = f.hotel_id), "
            "(SELECT min(day) FROM pms.fns_sync_days d WHERE d.hotel_id = f.hotel_id))) AS start "
            "FROM pms.fns_hotels f WHERE f.id = ANY(%s)", (since, hotels))).fetchall() if r["start"]}
        if not starts or min(starts.values()) > today:
            return {}
        rows = await (await conn.execute(
            f"{DAYS} SELECT d.hotel, d.day, d.status FROM days d "
            "JOIN unnest(%(ids)s::int[], %(starts)s::date[]) AS h(id, start) ON h.id = d.hotel AND d.day >= h.start "
            "WHERE d.status <> 'ok' AND NOT EXISTS (SELECT 1 FROM pms.fns_import_requests q WHERE q.fns_hotel_id = d.hotel "
            "AND q.status IN ('queued', 'running') AND d.day = ANY(q.days)) ORDER BY d.hotel, d.day", {
                # A day more, for the hotels whose date is ahead of the server's.
                "days": _expand([(min(starts.values()), today + timedelta(days=1))], MAX_MISSING),
                "hotels": list(starts), "services": list(SERVICES),
                "ids": list(starts), "starts": list(starts.values())})).fetchall()
        found: dict[int, dict[date, str]] = {}
        for r in rows:
            found.setdefault(r["hotel"], {})[r["day"]] = r["status"]
        return found

    async def preview(self, hotels: list[int], ranges: list[tuple[date, date]], missing: bool = False,
                      since: date | None = None) -> dict[str, int]:
        async with self.fns._connect() as conn:
            await self._ready(conn)
            chosen = await (self._missing(conn, hotels, since) if missing else self._chosen(conn, hotels, ranges))
        statuses = [s for days in chosen.values() for s in days.values()]
        return {"days": len(statuses), **{s: statuses.count(s) for s in DAY_STATUSES}}

    async def ask(self, hotels: list[int], ranges: list[tuple[date, date]], replace: bool, by: str) -> dict[str, int]:
        """One request per hotel. Without replace, only for the days with something left to import."""
        async with self.fns._connect() as conn:
            await self._ready(conn)
            chosen = await self._chosen(conn, hotels, ranges)
            if not chosen:
                raise UserError("Choose days before today: the daily import covers today.")
            wanted = {hotel: [d for d, status in days.items() if replace or status != "ok"]
                      for hotel, days in chosen.items()}
            wanted = {hotel: days for hotel, days in wanted.items() if days}
            if not wanted:
                raise UserError("Those days are already imported. To import them again, choose to replace them.")
            async with conn.transaction():
                for hotel, days in wanted.items():
                    await conn.execute("INSERT INTO pms.fns_import_requests (fns_hotel_id, days, replace, requested_by) "
                                       "VALUES (%s, %s, %s, %s)", (hotel, days, replace, by))
        return {"hotels": len(wanted), "days": sum(map(len, wanted.values()))}

    async def ask_missing(self, hotels: list[int], since: date | None, by: str) -> dict[str, int]:
        """Everything not imported yet, in requests of at most a year: the latest days first."""
        async with self.fns._connect() as conn:
            await self._ready(conn)
            async with conn.transaction():
                # One at a time: asking twice at once would import the same days twice.
                await conn.execute("SELECT pg_advisory_xact_lock(hashtext('pms.fns_import_requests'))")
                wanted = {hotel: list(days) for hotel, days in (await self._missing(conn, hotels, since)).items()}
                if not wanted:
                    raise UserError("No days are missing: they are all imported or already waiting to be.")
                for back in range(0, max(map(len, wanted.values())), MAX_ASKED):
                    for hotel, days in wanted.items():
                        if part := days[max(0, len(days) - back - MAX_ASKED):max(0, len(days) - back)]:
                            await conn.execute("INSERT INTO pms.fns_import_requests (fns_hotel_id, days, replace, "
                                               "requested_by) VALUES (%s, %s, false, %s)", (hotel, part, by))
        return {"hotels": len(wanted), "days": sum(map(len, wanted.values()))}

    async def requests(self, now: datetime | None = None) -> dict[str, Any]:
        now = now or datetime.now().astimezone()
        async with self.fns._connect() as conn:
            await self._ready(conn)
            rows = await (await conn.execute(
                "SELECT q.id, f.code, f.name, cardinality(q.days) AS days, q.days[1] AS first, "
                "q.days[cardinality(q.days)] AS last, q.replace, q.status, q.requested_by, q.requested_at, "
                "q.started_at, q.finished_at, q.error, CASE WHEN q.status = 'running' THEN r.progress END AS progress "
                "FROM pms.fns_import_requests q JOIN pms.fns_hotels f ON f.id = q.fns_hotel_id "
                "LEFT JOIN pms.fns_sync_runs r ON r.id = q.run_id "
                "ORDER BY array_position(ARRAY['running', 'queued'], q.status) NULLS LAST, "  # then the next ones in turn
                "CASE WHEN q.status = 'queued' THEN q.id END, q.id DESC LIMIT %s", (LATEST,))).fetchall()
            going = (await (await conn.execute("SELECT count(*) AS n FROM pms.fns_import_requests "
                                               "WHERE status IN ('queued', 'running')")).fetchone())["n"]
            busy = (await (await conn.execute(
                "SELECT EXISTS (SELECT 1 FROM pms.fns_sync_runs WHERE status = 'running') OR EXISTS "
                "(SELECT 1 FROM pms.fns_import_requests WHERE status = 'running') AS busy")).fetchone())["busy"]
        silent = not busy and any(r["status"] == "queued" and now - r["requested_at"] > SERVICE_SILENT for r in rows)
        return {"requests": rows, "going": going, "service_silent": silent}

    async def cancel(self, request_id: int) -> None:
        """A waiting one never starts; a running one stops before its next call, keeping what it imported."""
        async with self.fns._connect() as conn:
            await self._ready(conn)
            done = await conn.execute(
                "UPDATE pms.fns_import_requests SET status = 'cancelled', finished_at = now() "
                "WHERE id = %s AND status IN ('queued', 'running')", (request_id,))
            if done.rowcount == 0:
                raise UserError("That import has already finished.", 409)

    async def cancel_all(self) -> int:
        async with self.fns._connect() as conn:
            await self._ready(conn)
            return (await conn.execute("UPDATE pms.fns_import_requests SET status = 'cancelled', finished_at = now() "
                                       "WHERE status IN ('queued', 'running')")).rowcount
