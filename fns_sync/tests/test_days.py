"""Which days each web service was imported for, and importing the days chosen in the Admin page."""

from datetime import date, datetime, timedelta

import pytest

import test_hotels
from fake_fns import FakeFNS
from fns_sync import __main__ as cli
from fns_sync import days, store
from fns_sync.client import FNSClient
from fns_sync.sync import HISTORY_STEPS, Sync
from test_hotels import ALOJ, BASE, TODAY, add, db, due

owner = test_hotels.owner  # the fixture: the database's owner, with this test's hotels deleted afterwards

YESTERDAY = TODAY - timedelta(days=1)
PRODUCTION = "/v1/ventas/produccion.php"  # the tickets too, with fuente gastro


def call(method, window, error=None, **more):
    return {"method": method, "window": window, "ok": error is None, **({"error": error} if error else {}), **more}


def test_the_days_a_runs_calls_imported():
    d = lambda n: date(2026, 10, n)  # noqa: E731
    got = days.results([
        call("master", "th"),
        call("revenue", "2026-10-18..2027-10-20"),  # only the days that had ended
        call("pos", "2026-08-01..2026-10-17", "too slow", split=True),  # read again in parts:
        call("pos", "2026-08-01..2026-08-30"), call("pos", "2026-08-31..2026-08-31", "HTTP 500", split=True),
        call("production", "2026-10-19..2026-10-19", "no rate", split=True, optional=True),
        call("reservations", "Todas 2026-10-18..2026-10-18"), call("reservations", "canceladas 2026-10-18..2026-10-18"),
        call("reservations", "modificadas 2026-10-18..2026-10-18", "HTTP 500"),
        call("reservations", "Todas 2026-10-19..2026-10-19"),
        call("payments", "2026-10-18..2026-10-18"), {"method": "accounting", "ok": False, "error": "KeyError: 'x'"},
        {"method": "invoices", "window": "2026-10-18..2026-10-18"},  # the service stopped in the middle of it
    ], TODAY)
    assert {k: v for k, v in got.items() if k[0] != "pos"} == {
        ("revenue", d(18)): None, ("revenue", d(19)): None, ("production", d(19)): "no rate",
        ("reservations", d(18)): "modificadas: HTTP 500",
        ("reservations", d(19)): "the import stopped before its last search",
        ("payments", d(18)): "KeyError: 'x'"}
    assert len([k for k in got if k[0] == "pos"]) == 31 and got["pos", date(2026, 8, 31)] == "HTTP 500"


def test_days_as_ranges():
    assert days.ranges([date(2026, 3, 1), date(2026, 2, 28), date(2026, 3, 5), date(2026, 3, 1)]) == \
        [(date(2026, 2, 28), date(2026, 3, 1)), (date(2026, 3, 5), date(2026, 3, 5))]


@pytest.fixture
def hotel(owner):
    """A hotel with its first import done, as of TODAY."""
    row, fake = add(owner), FakeFNS(ALOJ, TODAY)

    def make_sync(cfg, today=TODAY):
        s = Sync(cfg, FNSClient(cfg, transport=fake.transport(), sleep=lambda s: None), sleep=lambda s: None)
        run, chosen = s.run, s.days
        s.run = lambda conn: run(conn, today=today)
        s.days = lambda conn, wanted, replace, started: chosen(conn, wanted, replace, today=today, started=started)
        return s

    cli.import_hotel(BASE, owner, row, make_sync=make_sync)
    fake.calls.clear()
    hotel_id = owner.execute("SELECT hotel_id FROM pms.fns_hotels WHERE id = %s", (row["id"],)).fetchone()[0]

    class Hotel:
        id = hotel_id
        fns = fake

        def day(self, d):
            return {s: (ok is not None, error) for s, ok, error in owner.execute(
                "SELECT service, ok_at, error FROM pms.fns_sync_days WHERE hotel_id = %s AND day = %s", (hotel_id, d))}

        def ask(self, wanted, replace):
            return owner.execute("INSERT INTO pms.fns_import_requests (fns_hotel_id, days, replace) VALUES (%s, %s, %s) "
                                 "RETURNING id", (row["id"], wanted, replace)).fetchone()[0]

        def do(self, wanted, replace, make=make_sync):
            request = self.ask(wanted, replace)
            fake.calls.clear()
            cli.import_days(BASE, owner, days.next_request(owner), make_sync=make)
            return self.request(request)

        def request(self, request):
            return owner.execute("SELECT status, error FROM pms.fns_import_requests WHERE id = %s", (request,)).fetchone()

        def periods(self):
            return owner.execute("SELECT DISTINCT prod_date, period_end FROM pms.fns_production WHERE hotel_id = %s "
                                 "ORDER BY 1", (hotel_id,)).fetchall()
    return Hotel()


@db
def test_a_run_keeps_the_days_it_imported(owner, hotel):
    before, yesterday = hotel.day(TODAY - timedelta(days=2)), hotel.day(YESTERDAY)
    assert set(before) == set(yesterday) == set(days.SERVICES) and set(days.SERVICES.values()) == set(HISTORY_STEPS)
    assert all(ok for ok, _ in before.values())
    # FNS has no exchange rate for yesterday yet: production wasn't imported, the rest was.
    assert {s for s, (ok, _) in yesterday.items() if not ok} == {"production", "pos_tickets"}
    assert "No existe tipo de cambio" in yesterday["production"][1]
    assert hotel.day(TODAY) == {} and hotel.day(TODAY + timedelta(days=1)) == {}

    # The same from what the run kept of its calls: how the imports of before are known.
    kept = owner.execute("SELECT service, day, ok_at IS NULL, error FROM pms.fns_sync_days WHERE hotel_id = %s "
                         "ORDER BY 1, 2", (hotel.id,)).fetchall()
    owner.execute("DELETE FROM pms.fns_sync_days WHERE hotel_id = %s", (hotel.id,))
    owner.execute("DELETE FROM pms.fns_schema_changes WHERE name = %s", (days.BACKFILLED,))
    # The run is of another day than its hotel's today here.
    owner.execute("UPDATE pms.fns_sync_runs SET started_at = %s WHERE hotel_id = %s",
                  (datetime(2026, 10, 20, 12, tzinfo=BASE.tz), hotel.id))
    days.backfill(owner)
    assert kept == owner.execute("SELECT service, day, ok_at IS NULL, error FROM pms.fns_sync_days WHERE hotel_id = %s "
                                 "ORDER BY 1, 2", (hotel.id,)).fetchall()


@db
def test_skipping_asks_only_for_what_is_missing(owner, hotel):
    done, partial = TODAY - timedelta(days=5), YESTERDAY
    hotel.fns.today = TODAY + timedelta(days=5)  # FNS has the exchange rate now
    assert hotel.do([done, partial], replace=False) == ("ok", None)
    assert {(p, b["filter"]["fuente"], b["filter"]["start_date"]) for p, b in hotel.fns.calls} == \
        {(PRODUCTION, "", str(partial)), (PRODUCTION, "gastro", str(partial))}
    assert all(ok for ok, _ in hotel.day(partial).values())
    # Nothing left to do: no calls.
    assert hotel.do([done, partial], replace=False) == ("ok", None) and hotel.fns.calls == []
    # Replacing asks for all of it again.
    assert hotel.do([done], replace=True) == ("ok", None)
    assert len({p for p, _ in hotel.fns.calls}) == 10
    assert {f["start_date"] for f in (b.get("filter", b) for _, b in hotel.fns.calls)} >= {str(done)}


@db
def test_replacing_days_inside_the_history_keeps_production_whole(owner, hotel):
    first, last = TODAY - timedelta(days=35), TODAY - timedelta(days=4)
    assert hotel.periods()[0] == (first, last)
    a, b = TODAY - timedelta(days=20), TODAY - timedelta(days=19)
    one = timedelta(days=1)
    # Without an answer for one part of it, the period stays, and the days say why.
    hotel.fns.limits[PRODUCTION] = 5
    before = hotel.periods()
    status, error = hotel.do([a, b], replace=True)
    assert status == "partial" and hotel.periods() == before
    assert hotel.day(a)["production"][0] and "not saved" in hotel.day(a)["production"][1]  # what there was, stays
    hotel.fns.limits.clear()
    assert hotel.do([a, b], replace=True) == ("ok", None)
    assert hotel.periods() == [(first, a - one), (a, a), (b, b), (b + one, last), *before[1:]]
    # Days before the history, and at both ends of what is now a period.
    assert hotel.do([first - one, first, last], replace=True) == ("ok", None)
    assert hotel.periods()[:3] == [(first - one, first - one), (first, first), (first + one, a - one)]
    ends = hotel.periods()
    assert all(y[0] > x[1] for x, y in zip(ends, ends[1:])) and (last, last) in ends


@db
def test_failures_cancelling_and_the_daily_schedule(owner, hotel):
    old = TODAY - timedelta(days=60)
    assert hotel.day(old) == {}
    hotel.fns.limits["/v1/ventas/pos.php"] = 0
    status, error = hotel.do([old], replace=False)
    assert status == "partial" and "Period not valid" in error
    assert {s for s, (ok, _) in hotel.day(old).items() if not ok} == {"pos"}
    # The daily import doesn't take these runs for its own.
    times = store.run_times(owner, hotel.id)
    assert times == store.all_run_times(owner)[hotel.id] and times["status"] == "ok"
    assert owner.execute("SELECT count(*) FROM pms.fns_sync_runs WHERE hotel_id = %s AND started_at > %s",
                         (hotel.id, times["started"])).fetchone()[0] == 1
    assert due(owner) == []

    # Cancelled before it starts, and in the middle.
    waiting = hotel.ask([old], True)
    request = days.next_request(owner)
    owner.execute("UPDATE pms.fns_import_requests SET status = 'cancelled' WHERE id = %s", (waiting,))
    assert cli.import_days(BASE, owner, request) is None and hotel.request(waiting)[0] == "cancelled"
    hotel.fns.limits.clear()
    asked = hotel.ask([old], True)
    hotel.fns.calls.clear()
    handle = hotel.fns.handle

    def cancel_on_the_second(request):
        if len(hotel.fns.calls) == 1:
            owner.execute("UPDATE pms.fns_import_requests SET status = 'cancelled' WHERE id = %s", (asked,))
        return handle(request)
    hotel.fns.handle = cancel_on_the_second
    result = cli.import_days(BASE, owner, days.next_request(owner), make_sync=lambda cfg: Sync(
        cfg, FNSClient(cfg, transport=hotel.fns.transport(), sleep=lambda s: None), sleep=lambda s: None))
    assert len(hotel.fns.calls) == 2 and result["status"] == "failed" and hotel.request(asked)[0] == "cancelled"

    # Stopped in the middle: again, but not for ever.
    again = hotel.ask([old], True)
    for expected in ("queued", "queued", "failed"):
        assert days.start_request(owner, again)
        days.resume_requests(owner)
        assert hotel.request(again)[0] == expected


def test_the_daemon_takes_turns_between_days_asked_for_and_daily_imports(monkeypatch):
    done, requests, due = [], [{"id": 1}, {"id": 2}, {"id": 3}], [({"code": "A", "hotel_id": 1}, "daily")] * 2

    class Conn:
        def __enter__(self):
            return self

        def __exit__(self, *_):
            pass

    def importing(what, waiting):
        def run(*_):
            done.append(what)
            waiting.pop(0)
        return run

    def idle(*_):
        if not due and not requests:
            raise KeyboardInterrupt  # ends the test
        return due[0] if due else None

    monkeypatch.setattr(cli, "_connect", lambda base: Conn())
    for name in ("ensure_schema", "add_env_hotel", "interrupt_running", "prune_log"):
        monkeypatch.setattr(cli.store, name, lambda *_: None)
    monkeypatch.setattr(cli.store, "fns_hotels", lambda conn: [])
    monkeypatch.setattr(days, "available", lambda conn: True)
    for name in ("backfill", "resume_requests"):
        monkeypatch.setattr(days, name, lambda conn: None)
    monkeypatch.setattr(days, "next_request", lambda conn: requests[0] if requests else None)
    monkeypatch.setattr(cli, "next_due", idle)
    monkeypatch.setattr(cli, "import_days", importing("days", requests))
    monkeypatch.setattr(cli, "import_hotel", importing("daily", due))
    with pytest.raises(KeyboardInterrupt):
        cli.daemon(BASE)
    assert done == ["days", "daily", "days", "daily", "days"]
