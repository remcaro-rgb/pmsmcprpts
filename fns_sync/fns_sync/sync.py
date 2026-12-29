"""One import run: call every FNS method for the configured hotel and store the results.

Each method asks for its whole date range in one call (reservations, blocks and availability: 30
days, the API's limit); when the API rejects a long range or is too slow with it, that range is read again in 30-day
parts. Each answer is saved in its own transaction, so one failing call doesn't lose the others;
the run is recorded in pms.fns_sync_runs with every call's window, row count and error."""

import logging
import time as _time
from datetime import date, datetime, timedelta
from typing import Any, Callable, Iterator

import psycopg

from . import days as imported
from . import parse, runlog, store
from .client import AuthError, FNSClient, FNSError, MissingRate, TooSlow, Unreachable
from .config import Config

log = logging.getLogger("fns_sync")

MASTER_KINDS = ("th", "th_completo", "habitaciones", "cc", "ofertas", "canales", "subcanales", "segmentos",
                "agencias", "agentes", "empresas", "paises", "usuarios", "sucursales", "salones", "pv",
                "servicios", "usuariosGastro", "alojamientos", "clientes")
RESERVATION_STATES = ("Todas", "canceladas", "modificadas")
# FNS limits reservation, block and availability searches to 30 days; other ranges fall back to this.
CHUNK_DAYS = 30
SALES_AHEAD_DAYS = 90
BLOCKS_AHEAD_DAYS = 90
AVAILABILITY_AHEAD_DAYS = 180
# Steps of a run (for `run --only`): the most asked-about data first, the slow day-by-day report last.
STEPS = ("master", "revenue", "production_cc", "sales_reservations", "reservations", "availability", "blocks",
         "pos", "pos_tickets", "accounting", "exchange", "production")
# Steps that load FNS_BACKFILL_DAYS of history the first time (then only the recent days).
HISTORY_STEPS = ("revenue", "production_cc", "sales_reservations", "reservations", "pos", "pos_tickets", "accounting",
                 "exchange", "production")
# How a finished import shows in the import log.
LOG_LEVEL = {"ok": logging.INFO, "partial": logging.WARNING, "failed": logging.ERROR}
# Calls in a row that may fail to connect before the run gives up (the API is down or blocking us).
MAX_UNREACHABLE = 3


class StopRun(Exception):
    pass


def windows(start: date, end: date, days: int = CHUNK_DAYS) -> Iterator[tuple[date, date]]:
    """Consecutive inclusive date ranges of at most `days` days covering start..end."""
    while start <= end:
        stop = min(end, start + timedelta(days=days - 1))
        yield start, stop
        start = stop + timedelta(days=1)


def without_none(body: dict) -> dict:
    """The body without the fields set to None (e.g. central_id for a hotel without one)."""
    return {k: without_none(v) if isinstance(v, dict) else v for k, v in body.items() if v is not None}


def iso(d: date) -> str:
    return d.isoformat()


class Sync:
    def __init__(self, cfg: Config, client: FNSClient | None = None, sleep: Callable[[float], None] = _time.sleep):
        self.cfg = cfg
        self.client = client or FNSClient(cfg)
        self.sleep = sleep
        self.calls: list[dict] = []
        self.unreachable = 0
        # Live progress for the Admin page: report(progress) after each call, when set.
        self.report: Callable[[dict], None] | None = None
        self.step, self.steps_done, self.steps_total, self.planned = "", 0, 0, 0
        self.kind = ""  # "days": importing the days an administrator chose (in the progress)
        # Asked before each call, when set: True ends the run.
        self.cancelled: Callable[[], bool] | None = None

    def _progress(self, method: str = "", window: str = "") -> None:
        if self.report is None:
            return
        try:
            self.report({**({"kind": self.kind} if self.kind else {}), "step": self.step, "steps_done": self.steps_done, "steps_total": self.steps_total,
                         "method": method, "window": window, "calls": len(self.calls),
                         "planned": max(self.planned, len(self.calls)),
                         "rows": sum(c.get("rows", 0) for c in self.calls),
                         "failed": sum(1 for c in self.calls if c.get("ok") is False and not c.get("optional")),
                         "at": datetime.now().astimezone()})
        except psycopg.Error as e:  # progress is only shown; never stop an import for it
            log.debug("progress not saved: %s", e)

    # --- helpers ----------------------------------------------------------------------------------

    def _filter(self, **fields: Any) -> dict:
        f = dict(fields)
        if self.cfg.pms_id is not None:
            f["pms_id"] = self.cfg.pms_id  # 0 too: accounts that need it refuse some methods without it
        return f

    def _call(self, name: str, body: dict, window: str = "", optional: bool = False,
              splittable: bool = False) -> Any:
        """Calls the API; on failure records it and returns None (AuthError stops the run). Each call
        goes to the import log with its request and answer: information when it answered, a warning
        when the run goes on without it (optional, or read again in parts: splittable), else an error."""
        if self.cancelled and self.cancelled():
            raise StopRun("cancelled in the Admin page")
        started = _time.monotonic()
        entry = {"method": name, "window": window}
        self.calls.append(entry)
        self._progress(name, window)
        label = f"{name} {window}".strip()

        def logged(level: int, message: str) -> None:
            last = getattr(self.client, "last", None) or {}
            log.log(level, "%s: %s", label, message, extra={"command": last.get("command"), "output": last.get("output")})

        try:
            result = self.client.call(name, without_none(body))
            entry["ok"] = True
            self.unreachable = 0
            status = ((getattr(self.client, "last", None) or {}).get("output") or "").split("\n", 1)[0]
            logged(logging.INFO, f"answered{f' ({status})' if status else ''}" if result is not None else "no data")
            return result
        except AuthError as e:
            entry.update(ok=False, error=str(e))
            logged(logging.ERROR, str(e))
            raise
        except Unreachable as e:
            entry.update(ok=False, error=str(e))
            logged(logging.WARNING if optional else logging.ERROR, str(e))
            self.unreachable += 1
            if self.unreachable >= MAX_UNREACHABLE:
                raise StopRun(f"the FNS API didn't answer {self.unreachable} calls in a row; stopping this run "
                              f"(the import resumes where it stopped)") from e
            return None
        except MissingRate as e:
            # The days without a rate yet are read again by the next nights' refresh.
            entry.update(ok=False, error=str(e), optional=True, split=True)
            logged(logging.WARNING, f"{e} (read again on the next imports)")
            return None
        except (TooSlow, FNSError) as e:
            entry.update(ok=False, error=str(e), optional=optional, split=True)
            logged(logging.WARNING if optional or splittable else logging.ERROR, str(e))
            return None
        finally:
            entry["seconds"] = round(_time.monotonic() - started, 2)
            if self.cfg.pause:
                self.sleep(self.cfg.pause)

    def _stored(self, rows: int) -> None:
        self.calls[-1]["rows"] = self.calls[-1].get("rows", 0) + rows

    def _ranged(self, name: str, body: Callable[[date, date], dict], start: date, end: date, label: str = "",
                optional: bool = False, max_days: int | None = None) -> Iterator[tuple[date, date, Any]]:
        """(from, to, answer) for start..end, in one call or in `max_days` parts. A long call the API
        rejects or is too slow with is made again in CHUNK_DAYS parts. Answers may be None (no data)."""
        span = max_days or max((end - start).days + 1, 1)
        for a, b in windows(start, end, span):
            payload = self._call(name, body(a, b), f"{label}{a}..{b}", optional, splittable=(b - a).days >= CHUNK_DAYS)
            entry = self.calls[-1]
            if entry.get("ok"):
                yield a, b, payload
            elif entry.get("split") and (b - a).days >= CHUNK_DAYS:
                entry["optional"] = True  # replaced by the shorter calls below
                log.info("%s: reading %s..%s in %s-day parts instead", name, a, b, CHUNK_DAYS)
                for c, d in windows(a, b):
                    payload = self._call(name, body(c, d), f"{label}{c}..{d}", optional)
                    if self.calls[-1].get("ok"):
                        yield c, d, payload

    def _keep_days(self, conn, hotel_id: int, first: int, today: date) -> None:
        """Which days the calls from the `first` on imported, for the Admin page."""
        try:
            if imported.available(conn):
                imported.record(conn, hotel_id, self.calls[first:], today)
        except psycopg.Error as e:  # only shown; never stop an import for it
            log.warning("which days were imported couldn't be saved: %s", e)

    # --- the methods ------------------------------------------------------------------------------

    def master(self, conn, hotel_id: int) -> None:
        for kind in MASTER_KINDS:
            payload = self._call("master", {"filter": self._filter(
                central_id=self.cfg.central_blank, alojamiento_id=self.cfg.alojamiento_id, listado=kind)}, kind,
                optional=True)
            if payload is not None:
                rows = [r for r in parse.master(payload) if r["kind"] == kind] if isinstance(payload, dict) else []
                self._stored(store.save(conn, "fns_master_items", hotel_id, rows, ("hotel_id", "kind", "item_id")))

    def accounting(self, conn, hotel_id: int, start: date, end: date) -> None:
        for name, book in (("payments", "payments"), ("invoices", "invoices"),
                           ("accounting_production", "production")):
            body = lambda a, b: {"filter": self._filter(  # noqa: E731
                alojamiento_id=self.cfg.alojamiento_id, start_date=iso(a), end_date=iso(b))}
            for a, b, payload in self._ranged(name, body, start, end):
                if payload is None:
                    continue
                entries, lines, parties = parse.accounting(payload, book)
                n = store.save(conn, "fns_accounting_entries", hotel_id, entries, ("hotel_id", "book", "entry_id"))
                ids = [e["entry_id"] for e in entries]
                store.save(conn, "fns_accounting_lines", hotel_id, lines,
                           ("hotel_id", "book", "entry_id", "side", "line_key"),
                           delete=("book = %s AND entry_id = ANY(%s)", (book, ids)))
                store.save(conn, "fns_third_parties", hotel_id, parties, ("hotel_id", "tax_id"))
                self._stored(n)

    def exchange(self, conn, moneda_id: int, start: date, end: date) -> None:
        for target in self.cfg.exchange_to:
            if target == moneda_id:
                continue
            body = lambda a, b: self._filter(  # noqa: E731
                central_id=self.cfg.central, start_date=iso(a), end_date=iso(b),
                moneda_src_id=moneda_id, moneda_dst_id=target)
            # In 30-day parts: a whole year at once makes the API stop answering for minutes.
            for a, b, payload in self._ranged("exchange", body, start, end, f"{moneda_id}->{target} ", optional=True,
                                              max_days=CHUNK_DAYS):
                if payload is not None:
                    self._stored(store.save(conn, "fns_exchange_rates", None, parse.exchange(payload, moneda_id, target),
                                            ("rate_date", "from_moneda_id", "to_moneda_id")))

    def revenue(self, conn, hotel_id: int, moneda_id: int, start: date, end: date) -> None:
        body = lambda a, b: {"filter": self._filter(  # noqa: E731
            alojamiento_id=self.cfg.alojamiento_id, central_id=self.cfg.central_blank, start_date=iso(a), end_date=iso(b),
            moneda_id=moneda_id, impuesto=0)}
        for a, b, payload in self._ranged("revenue", body, start, end):
            if payload is not None:
                rows = [{**r, "fetched_at": datetime.now().astimezone()} for r in parse.revenue(payload)]
                self._stored(store.save(conn, "fns_revenue_daily", hotel_id, rows, ("hotel_id", "stay_date")))

    def production_cc(self, conn, hotel_id: int, moneda_id: int, start: date, end: date) -> None:
        body = lambda a, b: {"filter": self._filter(  # noqa: E731
            alojamiento_id=self.cfg.alojamiento_id, central_id=self.cfg.central, start_date=iso(a),
            end_date=iso(b), moneda_id=moneda_id, impuesto=0)}
        for a, b, payload in self._ranged("production_cc", body, start, end):
            self._stored(store.save(conn, "fns_production_cc", hotel_id,
                                    parse.production_cc(payload, self.cfg.alojamiento_id),
                                    ("hotel_id", "prod_date", "cc_id"),
                                    delete=("prod_date BETWEEN %s AND %s", (a, b))))

    def production(self, conn, hotel_id: int, moneda_id: int, start: date, end: date, today: date) -> None:
        """The report groups by channel but has no dates, so a range gives one total per channel for
        it. The history before the refresh window is one call (stored as one period); the recent
        days are one call each, so they stay daily."""
        body = self._production_body(moneda_id, today)

        def save(payload, a: date, b: date) -> None:
            rows = self._production_rows(payload, a, b)
            self._stored(store.save(conn, "fns_production", hotel_id, rows,
                                    ("hotel_id", "prod_date", "channel_id", "segment_id"),
                                    delete=("prod_date BETWEEN %s AND %s", (a, b))))

        daily_from = max(start, today - timedelta(days=self.cfg.refresh_days))
        for a, b, payload in self._ranged("production", body, start, min(end, daily_from - timedelta(days=1))):
            save(payload, a, b)
        for d, _, payload in self._ranged("production", body, daily_from, end, max_days=1):
            save(payload, d, d)

    def _production_body(self, moneda_id: int, today: date) -> Callable[[date, date], dict]:
        return lambda a, b: {"filter": self._filter(
            alojamiento_id=self.cfg.alojamiento_id, central_id=self.cfg.central, start_date=iso(a),
            end_date=iso(b), moneda_id=moneda_id, impuesto=0, fecha_simulacion=iso(today), fuente="",
            total=0), "group": ["canal_id", "segmento_id"]}

    def _production_rows(self, payload: Any, a: date, b: date) -> list[dict]:
        return [{**r, "period_end": b} for r in parse.production(payload, a, self.cfg.alojamiento_id)]

    def production_days(self, conn, hotel_id: int, moneda_id: int, start: date, end: date, today: date) -> None:
        """Production by channel of chosen days, one by one. Days inside a longer period (the history is
        one total) take its place: the period is read again as those days and what is left on each side,
        and only replaced when all of it was answered, so that no day is missing or counted twice."""
        body, key = self._production_body(moneda_id, today), ("hotel_id", "prod_date", "channel_id", "segment_id")

        def save(rows: list[dict], a: date, b: date) -> None:
            self._stored(store.save(conn, "fns_production", hotel_id, rows, key,
                                    delete=("prod_date BETWEEN %s AND %s", (a, b))))

        periods = conn.execute(
            "SELECT DISTINCT prod_date, period_end FROM pms.fns_production WHERE hotel_id = %s "
            "AND period_end > prod_date AND prod_date <= %s AND period_end >= %s ORDER BY 1",
            (hotel_id, end, start)).fetchall()
        free = start
        for first, last in [*periods, (end + timedelta(days=1), None)]:
            for d, _, payload in self._ranged("production", body, free, min(end, first - timedelta(days=1)), max_days=1):
                save(self._production_rows(payload, d, d), d, d)
            if last is None:
                break
            a, b, before = max(start, first), min(end, last), len(self.calls)
            answers = [*self._ranged("production", body, first, a - timedelta(days=1)),
                       *self._ranged("production", body, a, b, max_days=1),
                       *self._ranged("production", body, b + timedelta(days=1), last)]
            if sum((y - x).days + 1 for x, y, _ in answers) == (last - first).days + 1:
                save([row for x, y, payload in answers for row in self._production_rows(payload, x, y)], first, last)
            else:
                log.warning("production: %s..%s stays as it was: not all of %s..%s was answered", a, b, first, last)
                for call in self.calls[before:]:
                    if call.get("ok"):
                        call.update(ok=False, error=f"not saved: not all of {first}..{last} was answered")
            free = b + timedelta(days=1)

    def pos_tickets(self, conn, hotel_id: int, moneda_id: int, start: date, end: date, today: date) -> None:
        """Gastro sales per ticket (the production report for fuente gastro, by day, outlet, ticket,
        user and cost centre). Like production: the history in 30-day calls, the recent days one by
        one, so a day without an exchange rate yet is read again on the next nights."""
        body = lambda a, b: {"filter": self._filter(  # noqa: E731
            alojamiento_id=self.cfg.alojamiento_id, central_id=self.cfg.central, start_date=iso(a),
            end_date=iso(b), moneda_id=moneda_id, impuesto=0, fecha_simulacion=iso(today), fuente="gastro",
            total=0), "group": ["dia", "punto_de_venta_id", "id", "usuario_id", "cc_id", "subcc_id"]}

        def save(payload, a: date, b: date) -> None:
            self._stored(store.save(conn, "fns_pos_tickets", hotel_id, parse.pos_tickets(payload),
                                    ("hotel_id", "sale_date", "pos_id", "ticket_id", "user_id", "cc_id", "subcc_id"),
                                    delete=("sale_date BETWEEN %s AND %s", (a, b))))

        daily_from = max(start, today - timedelta(days=self.cfg.refresh_days))
        for a, b, payload in self._ranged("pos_tickets", body, start, min(end, daily_from - timedelta(days=1)),
                                          max_days=CHUNK_DAYS):
            save(payload, a, b)
        for d, _, payload in self._ranged("pos_tickets", body, daily_from, end, max_days=1):
            save(payload, d, d)

    def sales_reservations(self, conn, hotel_id: int, start: date, end: date) -> None:
        body = lambda a, b: {"filter": self._filter(  # noqa: E731
            alojamiento_id=self.cfg.alojamiento_id, start_date=iso(a), end_date=iso(b))}
        for a, b, payload in self._ranged("sales_reservations", body, start, end):
            if payload is None:
                continue
            reservations, days = parse.sales_reservations(payload)
            now = datetime.now().astimezone()
            n = store.save(conn, "fns_sales_reservations", hotel_id, [{**r, "fetched_at": now} for r in reservations],
                           ("hotel_id", "reservation_id", "guest_name"))
            store.save(conn, "fns_sales_reservation_days", hotel_id, days,
                       ("hotel_id", "reservation_id", "guest_name", "prod_date"),
                       delete=("prod_date BETWEEN %s AND %s", (a, b)))
            self._stored(n)

    def pos(self, conn, hotel_id: int, start: date, end: date) -> None:
        body = lambda a, b: {"filter": self._filter(  # noqa: E731
            central_id=self.cfg.central, alojamiento_id=self.cfg.alojamiento_id, start_date=iso(a),
            end_date=iso(b), tipo=1)}  # 1: each line with its ticket ("cuenta")
        for a, b, payload in self._ranged("pos", body, start, end):
            self._stored(store.save(conn, "fns_pos_sales", hotel_id, parse.pos(payload),
                                    ("hotel_id", "pos_id", "sale_date", "ticket_id", "recipe_id"),
                                    delete=("sale_date BETWEEN %s AND %s", (a, b))))

    def reservations(self, conn, hotel_id: int, start: date, end: date) -> None:
        for state in RESERVATION_STATES:
            # With pms_id like every other call: some accounts refuse the search without it.
            body = lambda a, b: {"filter": self._filter(  # noqa: E731
                central_id=self.cfg.central, alojamiento_id=self.cfg.alojamiento_id,
                start_date=iso(a), end_date=iso(b), estado=state,
                verTitular=1, verHuespedes=1, verDetalles=1, verInhouse=1)}
            # The cancelled and modified searches only add updates.
            for a, b, payload in self._ranged("reservations", body, start, end, f"{state} ",
                                              optional=state != "Todas", max_days=CHUNK_DAYS):
                if payload is None:
                    continue
                bookings, rooms, guests = parse.reservations(payload)
                now = datetime.now().astimezone()
                n = store.save(conn, "fns_reservations", hotel_id, [{**r, "fetched_at": now} for r in bookings],
                               ("hotel_id", "localizador"))
                these = ("localizador = ANY(%s)", ([r["localizador"] for r in bookings],))
                store.save(conn, "fns_reservation_rooms", hotel_id, rooms, ("hotel_id", "localizador", "detail_id"),
                           delete=these)
                store.save(conn, "fns_reservation_guests", hotel_id, guests,
                           ("hotel_id", "localizador", "detail_id", "guest_id"), delete=these)
                self._stored(n)

    def blocks(self, conn, hotel_id: int, start: date, end: date) -> None:
        body = lambda a, b: {"filter": self._filter(  # noqa: E731
            central_id=self.cfg.central, alojamiento_id=self.cfg.alojamiento_id,
            start_date=iso(a), end_date=iso(b))}
        # Optional: some accounts may not read blocks ("El alojamiento_id no está asociado al usuario"),
        # which shouldn't make every import partial; the refusal stays in the log as a warning.
        for a, b, payload in self._ranged("blocks", body, start, end, optional=True, max_days=CHUNK_DAYS):
            if payload is not None:
                self._stored(store.save(conn, "fns_room_blocks", hotel_id, parse.blocks(payload),
                                        ("hotel_id", "block_id")))

    def availability(self, conn, hotel_id: int, start: date, end: date) -> None:
        body = lambda a, b: {"filter": self._filter(  # noqa: E731
            start_date=iso(a), end_date=iso(b), central_id=self.cfg.central,
            alojamiento_id=self.cfg.alojamiento_id)}
        for a, b, payload in self._ranged("availability", body, start, end, max_days=CHUNK_DAYS):
            if payload is None:
                continue
            avail, rates = parse.availability(payload)
            now = datetime.now().astimezone()
            window = ("stay_date BETWEEN %s AND %s", (a, b))
            n = store.save(conn, "fns_availability", hotel_id, [{**r, "fetched_at": now} for r in avail],
                           ("hotel_id", "stay_date", "room_type_id"), delete=window)
            store.save(conn, "fns_rates", hotel_id, [{**r, "fetched_at": now} for r in rates],
                       ("hotel_id", "stay_date", "room_type_id", "rate_id", "occupancy"), delete=window)
            self._stored(n)

    def expected(self, step: str, start: date, end: date, today: date) -> int:
        """API calls a step makes for start..end if the API accepts each range (for the progress bar;
        a range it rejects is read again in parts, so a run can make more)."""
        def parts(a: date, b: date, days: int = CHUNK_DAYS) -> int:
            return len(list(windows(a, b, days))) if a <= b else 0
        targets = len([t for t in self.cfg.exchange_to if t != (self.cfg.moneda_id or 1)])
        daily_from = max(start, today - timedelta(days=self.cfg.refresh_days))
        return {"master": len(MASTER_KINDS), "accounting": 3,
                "reservations": len(RESERVATION_STATES) * parts(start, end),
                "availability": parts(start, end), "blocks": parts(start, end),
                "exchange": targets * parts(start, end),
                "production": (1 if start < daily_from else 0) + parts(daily_from, end, 1),
                "pos_tickets": parts(start, min(end, daily_from - timedelta(days=1))) + parts(daily_from, end, 1),
                }.get(step, 1)

    # --- an earlier range ---------------------------------------------------------------------------

    def plan(self, start: date, end: date, only: set[str] | None = None) -> dict[str, int]:
        """API calls `history` makes for start..end, per step, if the API accepts each range (a long
        range it rejects is read again in 30-day parts)."""
        parts = len(list(windows(start, end)))
        targets = len([t for t in self.cfg.exchange_to if t != self.cfg.moneda_id]) if self.cfg.moneda_id \
            else max(len(self.cfg.exchange_to) - 1, 1)
        calls = {"revenue": 1, "production_cc": 1, "sales_reservations": 1,
                 "reservations": len(RESERVATION_STATES) * parts, "pos": 1, "pos_tickets": parts, "accounting": 3,
                 "exchange": targets * parts, "production": 1}
        return {s: n for s, n in calls.items() if not only or s in only}

    def history(self, conn: psycopg.Connection, start: date, end: date, today: date | None = None,
                only: set[str] | None = None) -> dict:
        with runlog.context():
            return self._history(conn, start, end, today, only)

    def _history(self, conn: psycopg.Connection, start: date, end: date, today: date | None,
                 only: set[str] | None) -> dict:
        """Load the history steps for an earlier range start..end (e.g. the rest of a year before the
        first import's history), each method in as few calls as the API allows. Recorded as a run;
        returns {"run_id", "status", "calls", "rows", "loaded", "failed_steps"}."""
        cfg = self.cfg
        today = today or datetime.now(cfg.tz).date()
        if end < start:
            raise ValueError("the range ends before it starts")
        if end >= today:
            raise ValueError("an earlier range must end before today; the daily import covers the recent days")
        store.ensure_schema(conn)
        hotel_id = store.ensure_hotel(conn, cfg)
        wanted = [s for s in HISTORY_STEPS if not only or s in only]
        run_id = store.start_run(conn, hotel_id, True)
        self.calls, self.unreachable = [], 0
        self.report = lambda progress: store.set_progress(conn, run_id, progress)  # noqa: E731
        runlog.update(hotel_id=hotel_id, run_id=run_id)
        log.info("FNS import for %s (alojamiento %s): history %s..%s for %s", cfg.hotel_code, cfg.alojamiento_id,
                 start, end, ", ".join(wanted))
        ctx: dict[str, Any] = {}
        steps = self._dated_steps(conn, hotel_id, ctx, today)
        order = [s for s in STEPS if s in steps and s in wanted]
        if "accounting" in order and not cfg.moneda_id and not store.has_accounting(conn, hotel_id):
            order.remove("accounting")  # the hotel's currency comes from the accounting entries
            order.insert(0, "accounting")
        self.steps_total, self.steps_done = len(order), 0
        self.planned = sum(self.expected(n, start, end, today) for n in order)
        status, loaded = "ok", []
        try:
            for name in order:
                if name != "accounting" and "moneda_id" not in ctx:  # amounts need the currency
                    ctx["moneda_id"], _ = store.hotel_currency(conn, hotel_id, cfg)
                self.step = name
                self._progress()
                first = len(self.calls)
                try:
                    steps[name](start, end)
                except (psycopg.Error, ValueError, TypeError, KeyError) as e:
                    self.calls.append({"method": name, "ok": False, "error": f"{e.__class__.__name__}: {e}"})
                    log.exception("storing %s failed", name)
                finally:
                    self._keep_days(conn, hotel_id, first, today)
                if not any(not c.get("ok") and not c.get("optional") for c in self.calls[first:]):
                    store.extend_history(conn, hotel_id, name, start)
                    loaded.append(name)
                    log.info("%s: %s..%s loaded", name, start, end)
                self.steps_done += 1
        except (AuthError, StopRun) as e:
            log.error("%s", e)
            status = "failed"
        if status == "ok" and len(loaded) < len(order):
            status = "partial"
        self.step = ""
        self._progress()
        store.finish_run(conn, run_id, status, self.calls)
        rows = sum(c.get("rows", 0) for c in self.calls)
        log.log(LOG_LEVEL[status], "FNS history import %s: %s calls, %s rows stored", status, len(self.calls), rows)
        return {"run_id": run_id, "status": status, "calls": self.calls, "rows": rows, "loaded": loaded,
                "failed_steps": [s for s in order if s not in loaded]}

    def _dated_steps(self, conn, hotel_id: int, ctx: dict[str, Any], today: date) -> dict[str, Callable[[date, date], None]]:
        """How to import each history step for a range; ctx["moneda_id"] is set before the ones with amounts."""
        return {
            "revenue": lambda a, b: self.revenue(conn, hotel_id, ctx["moneda_id"], a, b),
            "production_cc": lambda a, b: self.production_cc(conn, hotel_id, ctx["moneda_id"], a, b),
            "sales_reservations": lambda a, b: self.sales_reservations(conn, hotel_id, a, b),
            "reservations": lambda a, b: self.reservations(conn, hotel_id, a, b),
            "pos": lambda a, b: self.pos(conn, hotel_id, a, b),
            "pos_tickets": lambda a, b: self.pos_tickets(conn, hotel_id, ctx["moneda_id"], a, b, today),
            "accounting": lambda a, b: self.accounting(conn, hotel_id, a, b),
            "exchange": lambda a, b: self.exchange(conn, ctx["moneda_id"], a, b),
            "production": lambda a, b: self.production(conn, hotel_id, ctx["moneda_id"], a, b, today),
        }

    # --- chosen days ----------------------------------------------------------------------------------

    def days(self, conn: psycopg.Connection, days: list[date], replace: bool, today: date | None = None,
             started: Callable[[int], None] = lambda run_id: None) -> dict:
        with runlog.context():
            return self._days(conn, days, replace, today, started)

    def _days(self, conn: psycopg.Connection, days: list[date], replace: bool, today: date | None,
              started: Callable[[int], None]) -> dict:
        """Import the days an administrator chose: every web service (replace), or only the ones each day
        hasn't been imported for. Recorded as a run, which the daily import doesn't count as its own;
        returns {"run_id", "status", "calls", "rows"}. started: told the run's id."""
        cfg = self.cfg
        today = today or datetime.now(cfg.tz).date()
        days = sorted({d for d in days if d < today})  # the daily import covers today
        hotel_id = store.ensure_hotel(conn, cfg)
        wanted = imported.to_import(conn, hotel_id, days, replace)
        self.kind, self.calls, self.unreachable = "days", [], 0
        run_id = store.start_run(conn, hotel_id, False, {"kind": self.kind})
        started(run_id)
        self.report = lambda progress: store.set_progress(conn, run_id, progress)  # noqa: E731
        runlog.update(hotel_id=hotel_id, run_id=run_id)
        log.info("FNS import for %s (alojamiento %s): %s chosen days, %s", cfg.hotel_code, cfg.alojamiento_id, len(days),
                 "replacing what was imported" if replace else "skipping what was imported")
        ctx: dict[str, Any] = {}
        steps = {**self._dated_steps(conn, hotel_id, ctx, today),
                 "production": lambda a, b: self.production_days(conn, hotel_id, ctx["moneda_id"], a, b, today)}
        order = [s for s in STEPS if s in wanted]
        if "accounting" in order and not cfg.moneda_id and not store.has_accounting(conn, hotel_id):
            order.remove("accounting")  # the hotel's currency comes from the accounting entries
            order.insert(0, "accounting")
        spans = {name: imported.ranges(wanted[name]) for name in order}
        self.steps_total, self.steps_done = len(order), 0
        self.planned = sum(len(wanted[n]) if n == "production" else sum(self.expected(n, a, b, today) for a, b in spans[n])
                           for n in order)
        status = "ok"
        try:
            for name in order:
                if name != "accounting" and "moneda_id" not in ctx:  # amounts need the currency
                    ctx["moneda_id"], _ = store.hotel_currency(conn, hotel_id, cfg)
                self.step = name
                self._progress()
                for a, b in spans[name]:
                    first = len(self.calls)
                    try:
                        steps[name](a, b)
                    except (psycopg.Error, ValueError, TypeError, KeyError) as e:
                        self.calls.append({"method": name, "ok": False, "error": f"{e.__class__.__name__}: {e}"})
                        log.exception("storing %s failed", name)
                    finally:
                        self._keep_days(conn, hotel_id, first, today)
                self.steps_done += 1
        except (AuthError, StopRun) as e:
            log.error("%s", e)
            status = "failed"
        # Unlike the daily import, which reads them again the next night, a day without an exchange rate counts.
        if status == "ok" and any(imported.results(self.calls, today).values()):
            status = "partial"
        self.step = ""
        self._progress()
        store.finish_run(conn, run_id, status, self.calls)
        rows = sum(c.get("rows", 0) for c in self.calls)
        log.log(LOG_LEVEL[status], "FNS import of chosen days %s: %s calls, %s rows stored", status, len(self.calls), rows)
        return {"run_id": run_id, "status": status, "calls": self.calls, "rows": rows}

    # --- the run ----------------------------------------------------------------------------------

    def run(self, conn: psycopg.Connection, backfill: bool | None = None, today: date | None = None,
            only: set[str] | None = None) -> dict:
        with runlog.context():
            return self._run(conn, backfill, today, only)

    def _run(self, conn: psycopg.Connection, backfill: bool | None, today: date | None,
             only: set[str] | None) -> dict:
        """Import everything; returns {"run_id", "status", "calls", "rows", "backfill", "pending"}.
        Each history step loads FNS_BACKFILL_DAYS until it has done so once (backfill=True: again),
        so an interrupted first import resumes where it stopped."""
        cfg = self.cfg
        today = today or datetime.now(cfg.tz).date()
        store.ensure_schema(conn)
        hotel_id = store.ensure_hotel(conn, cfg)
        loaded = set() if backfill else store.loaded_steps(conn, hotel_id)
        refresh_from = today - timedelta(days=cfg.refresh_days)
        history_from = today - timedelta(days=cfg.backfill_days)
        wanted = [s for s in HISTORY_STEPS if not only or s in only]
        backfilling = [s for s in wanted if s not in loaded]
        run_id = store.start_run(conn, hotel_id, bool(backfilling))
        self.calls, self.unreachable = [], 0
        self.report = lambda progress: store.set_progress(conn, run_id, progress)  # noqa: E731
        runlog.update(hotel_id=hotel_id, run_id=run_id)
        log.info("FNS import for %s (alojamiento %s): %s", cfg.hotel_code, cfg.alojamiento_id,
                 f"loading history from {history_from} for {', '.join(backfilling)}" if backfilling
                 else f"daily refresh from {refresh_from}")

        def since(step: str) -> date:
            return refresh_from if step in loaded else history_from

        ahead = lambda days: today + timedelta(days=days)  # noqa: E731
        ranges = {
            "revenue": (since("revenue"), ahead(cfg.forward_days)),
            "production_cc": (since("production_cc"), today),
            "sales_reservations": (since("sales_reservations"), ahead(SALES_AHEAD_DAYS)),
            "reservations": (since("reservations"), today),
            "availability": (today, ahead(min(cfg.forward_days, AVAILABILITY_AHEAD_DAYS))),
            "blocks": (refresh_from, ahead(BLOCKS_AHEAD_DAYS)),
            "pos": (since("pos"), today),
            "pos_tickets": (since("pos_tickets"), today),
            "accounting": (since("accounting"), today),
            "exchange": (since("exchange"), today),
            "production": (since("production"), today),
        }
        ctx: dict[str, Any] = {}
        steps = {
            "master": lambda: self.master(conn, hotel_id),
            "revenue": lambda: self.revenue(conn, hotel_id, ctx["moneda_id"], *ranges["revenue"]),
            "production_cc": lambda: self.production_cc(conn, hotel_id, ctx["moneda_id"], *ranges["production_cc"]),
            "sales_reservations": lambda: self.sales_reservations(conn, hotel_id, *ranges["sales_reservations"]),
            "reservations": lambda: self.reservations(conn, hotel_id, *ranges["reservations"]),
            "availability": lambda: self.availability(conn, hotel_id, *ranges["availability"]),
            "blocks": lambda: self.blocks(conn, hotel_id, *ranges["blocks"]),
            "pos": lambda: self.pos(conn, hotel_id, *ranges["pos"]),
            "pos_tickets": lambda: self.pos_tickets(conn, hotel_id, ctx["moneda_id"], *ranges["pos_tickets"], today),
            "accounting": lambda: self.accounting(conn, hotel_id, *ranges["accounting"]),
            "exchange": lambda: self.exchange(conn, ctx["moneda_id"], *ranges["exchange"]),
            "production": lambda: self.production(conn, hotel_id, ctx["moneda_id"], *ranges["production"], today),
        }
        order = list(STEPS)
        if not cfg.moneda_id and not store.has_accounting(conn, hotel_id):
            order.remove("accounting")  # the hotel's currency comes from the accounting entries
            order.insert(1, "accounting")
        self.steps_total, self.steps_done = len([n for n in order if not only or n in only]), 0
        self.planned = sum(self.expected(n, *ranges.get(n, (today, today)), today) for n in order
                           if not only or n in only)
        status = "ok"
        try:
            for name in order:
                if name not in ("master", "accounting") and "moneda_id" not in ctx:  # amounts need the currency
                    ctx["moneda_id"], currency = store.hotel_currency(conn, hotel_id, cfg)
                    store.set_currency(conn, hotel_id, currency)
                    log.info("amounts in %s (FNS currency id %s)", currency, ctx["moneda_id"])
                if only and name not in only:
                    continue
                self.step = name
                self._progress()
                first = len(self.calls)
                try:
                    steps[name]()
                except (psycopg.Error, ValueError, TypeError, KeyError) as e:
                    # Unexpected data the parsers or the database rejected: record, go on.
                    self.calls.append({"method": name, "ok": False, "error": f"{e.__class__.__name__}: {e}"})
                    log.exception("storing %s failed", name)
                finally:
                    self._keep_days(conn, hotel_id, first, today)
                failed = any(not c.get("ok") and not c.get("optional") for c in self.calls[first:])
                if name in backfilling and not failed:
                    store.mark_loaded(conn, hotel_id, name, history_from)
                    loaded.add(name)
                    log.info("%s: history loaded", name)
                self.steps_done += 1
            store.set_total_rooms(conn, hotel_id)
        except (AuthError, StopRun) as e:
            log.error("%s", e)
            status = "failed"
        if status == "ok" and any(not c.get("ok") and not c.get("optional") for c in self.calls):
            status = "partial"
        self.step = ""
        self._progress()
        store.finish_run(conn, run_id, status, self.calls)
        rows = sum(c.get("rows", 0) for c in self.calls)
        pending = [s for s in wanted if s not in loaded]
        log.log(LOG_LEVEL[status], "FNS import %s: %s calls, %s rows stored%s", status, len(self.calls), rows,
                 f"; history still to load: {', '.join(pending)}" if pending else "")
        return {"run_id": run_id, "status": status, "calls": self.calls, "rows": rows,
                "backfill": bool(backfilling), "pending": pending}
