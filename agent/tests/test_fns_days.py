"""The Admin page's Imported days: what each web service imported of each day, and asking for days."""

from datetime import datetime, timedelta
from zoneinfo import ZoneInfo

import pytest
from psycopg.types.json import Jsonb

import test_fns_hotels
from pms_agent.fns_days import SERVICES
from test_fns_hotels import ALOJ, NEW, needs_db, owner

anyio_backend, site = test_fns_hotels.anyio_backend, test_fns_hotels.site  # fixtures


@pytest.fixture
async def hotel(site):
    """A hotel of which three days ago was imported, two days ago without production, and yesterday failed."""
    http, as_admin, _ = site
    added = (await http.post("/api/admin/fns/hotels", headers=as_admin, json=NEW)).json()
    today = datetime.now(ZoneInfo(added["timezone"])).date()
    days = {n: today - timedelta(days=n) for n in range(-1, 40)}
    with owner() as c:  # what the fns-sync service writes
        hotel_id = c.execute("INSERT INTO pms.hotels (code, name, city, country, star_rating, total_rooms, currency, "
                             "timezone, opened_on, alojamiento_id, pms_id) VALUES ('NUE', 'Hotel Nuevo', '', '', 3, 0, "
                             "'COP', 'America/Bogota', current_date, %s, %s) RETURNING id",
                             (ALOJ, 900_000_000 + ALOJ)).fetchone()[0]
        c.execute("UPDATE pms.fns_hotels SET hotel_id = %s WHERE id = %s", (hotel_id, added["id"]))
        for n, failing in ((3, ()), (2, ("production", "pos_tickets")), (1, SERVICES)):
            for service in SERVICES:
                bad = service in failing
                c.execute("INSERT INTO pms.fns_sync_days (hotel_id, service, day, ok_at, failed_at, error) VALUES "
                          "(%s, %s, %s, CASE WHEN %s THEN NULL ELSE now() END, CASE WHEN %s THEN now() END, %s)",
                          (hotel_id, service, days[n], bad, bad, "HTTP 500" if bad else None))

    async def call(method, path, status=200, **kwargs):
        r = await http.request(method, f"/api/admin/fns/{path}", headers=as_admin, **kwargs)
        assert r.status_code == status, r.text
        return r.json()
    yield call, added["id"], hotel_id, days


@needs_db
@pytest.mark.anyio
async def test_the_days_say_what_was_imported(hotel):
    call, fns_id, hotel_id, days = hotel

    async def get(start=5, end=-1, **params):
        return await call("GET", "days", params={"start": str(days[start]), "end": str(days[end]), "hotel": fns_id, **params})

    everything = await get()  # up to yesterday, whatever is asked for
    assert [(d["day"], d["status"]) for d in everything["days"]] == [
        (str(days[1]), "failed"), (str(days[2]), "partial"), (str(days[3]), "ok"), (str(days[4]), "missing"),
        (str(days[5]), "missing")]
    assert everything["counts"] == {"ok": 1, "partial": 1, "failed": 1, "missing": 2} and everything["total"] == 5
    partial = everything["days"][1]
    assert (partial["code"], partial["pending"]) == ("NUE", ["production", "pos_tickets"])
    assert partial["calls"]["production"]["error"] == "HTTP 500" and partial["calls"]["reservations"]["ok_at"]
    # Filters: the counts are of what the others leave.
    some = await get(status=["partial", "missing"], sort="status", desc="false", size=2)
    assert [d["status"] for d in some["days"]] == ["partial", "missing"] and some["total"] == 3
    assert some["counts"] == everything["counts"]
    assert [d["status"] for d in (await get(service="production"))["days"]] == ["failed", "partial", "missing", "missing"]
    assert (await get(service="reservations"))["counts"]["partial"] == 0
    assert (await get(hotel=2_000_000_000))["total"] == 0
    await call("GET", "days", 422, params={"start": str(days[1]), "end": str(days[2]), "sort": "nope"})
    assert "before" in (await call("GET", "days", 400, params={"start": str(days[1]), "end": str(days[2])}))["detail"]
    # A hotel in its only currency never asks for exchange rates: they aren't missing.
    with owner() as c:
        c.execute("DELETE FROM pms.fns_sync_days WHERE hotel_id = %s AND service = 'exchange'", (hotel_id,))
    assert (await get())["counts"] == everything["counts"]


@needs_db
@pytest.mark.anyio
async def test_asking_for_days(hotel):
    call, fns_id, hotel_id, days = hotel
    span = lambda a, b: {"start": str(days[a]), "end": str(days[b])}  # noqa: E731
    five = {"hotels": [fns_id], "days": [span(5, 4), span(3, 3), span(2, -1)]}
    assert await call("POST", "imports/preview", json=five) == {"days": 5, "ok": 1, "partial": 1, "failed": 1, "missing": 2}
    # Skipping what is imported, and replacing it.
    assert await call("POST", "imports", 201, json=five) == {"hotels": 1, "days": 4}
    assert await call("POST", "imports", 201, json={**five, "replace": True}) == {"hotels": 1, "days": 5}
    with owner() as c:
        kept = c.execute("SELECT days, replace, requested_by LIKE 'boss-%%' FROM pms.fns_import_requests "
                         "WHERE fns_hotel_id = %s ORDER BY id", (fns_id,)).fetchall()
    assert kept == [([days[5], days[4], days[2], days[1]], False, True),
                    ([days[n] for n in (5, 4, 3, 2, 1)], True, True)]
    detail = (await call("POST", "imports", 400, json={"hotels": [fns_id], "days": [span(3, 3)]}))["detail"]
    assert "already imported" in detail
    assert "before today" in (await call("POST", "imports", 400, json={"hotels": [fns_id], "days": [span(0, 0)]}))["detail"]
    year = {"start": str(days[1] - timedelta(days=400)), "end": str(days[1])}
    assert "at most 366" in (await call("POST", "imports", 400, json={"hotels": [fns_id], "days": [year]}))["detail"]

    # The list, with the progress of the one running, which isn't the hotel's daily import.
    skipping, replacing = [r for r in (await call("GET", "imports"))["requests"] if r["code"] == "NUE"]
    assert (skipping["status"], skipping["days"], skipping["first"], skipping["last"], skipping["replace"]) == \
        ("queued", 4, str(days[5]), str(days[1]), False) and replacing["replace"]
    with owner() as c:
        run = c.execute("INSERT INTO pms.fns_sync_runs (hotel_id, progress) VALUES (%s, %s) RETURNING id",
                        (hotel_id, Jsonb({"kind": "days", "calls": 2, "planned": 9}))).fetchone()[0]
        c.execute("UPDATE pms.fns_import_requests SET status = 'running', run_id = %s WHERE id = %s", (run, skipping["id"]))
    first = next(r for r in (await call("GET", "imports"))["requests"] if r["code"] == "NUE")
    assert first["id"] == skipping["id"] and first["progress"]["planned"] == 9
    card = next(h for h in (await call("GET", "hotels"))["hotels"] if h["id"] == fns_id)
    assert card["state"] == "running" and card["current"]["progress"]["kind"] == "days" and card["last"] is None
    assert [r["chosen_days"] for r in (await call("GET", f"hotels/{fns_id}/runs"))["runs"]] == [True]

    for r in (skipping, replacing):
        await call("POST", f"imports/{r['id']}/cancel")
    await call("POST", f"imports/{skipping['id']}/cancel", 409)
    with owner() as c:
        c.execute("UPDATE pms.fns_sync_runs SET status = 'failed' WHERE id = %s", (run,))
    card = next(h for h in (await call("GET", "hotels"))["hotels"] if h["id"] == fns_id)
    assert card["state"] == "queued" and card["last"] is None  # its first import is still to come


@needs_db
@pytest.mark.anyio
async def test_asking_for_all_missing_days(hotel):
    call, fns_id, hotel_id, days = hotel
    everything = {"hotels": [fns_id], "missing": True}

    async def preview(**more):
        return await call("POST", "imports/preview", json={**everything, **more})

    def asked():
        with owner() as c:
            return c.execute("SELECT days, replace FROM pms.fns_import_requests WHERE fns_hotel_id = %s AND "
                             "status = 'queued' ORDER BY id", (fns_id,)).fetchall()

    # From the first day known of, from where the history starts, or from the day chosen.
    assert await preview() == {"days": 2, "ok": 0, "partial": 1, "failed": 1, "missing": 0}
    assert (await preview(since=str(days[5])))["days"] == 4
    with owner() as c:
        c.execute("INSERT INTO pms.fns_sync_steps (hotel_id, step, history_from) VALUES (%s, 'revenue', %s)",
                  (hotel_id, days[1] - timedelta(days=399)))
    assert await preview() == {"days": 399, "ok": 0, "partial": 1, "failed": 1, "missing": 397}
    assert (await preview(since=str(days[2])))["days"] == 2

    # In requests of at most a year, the latest first; what is waiting isn't asked for again.
    assert await call("POST", "imports", 201, json=everything) == {"hotels": 1, "days": 399}
    (latest, replace), (earliest, _) = asked()
    assert (len(latest), len(earliest), replace) == (366, 33, False)
    assert latest[-1] == days[1] and earliest[0] == days[1] - timedelta(days=399) and days[3] not in latest
    assert (await preview())["days"] == 0
    assert "No days are missing" in (await call("POST", "imports", 400, json=everything))["detail"]
    assert (await call("GET", "imports"))["going"] >= 2
    assert (await call("POST", "imports/cancel"))["cancelled"] >= 2
    assert asked() == [] and (await preview())["days"] == 399

    for wrong in ({"replace": True}, {"days": [{"start": str(days[2]), "end": str(days[2])}]}, {"missing": False}):
        await call("POST", "imports", 422, json={**everything, **wrong})
    assert "first day after" in (await call("POST", "imports", 400, json={**everything, "since": "1990-01-01"}))["detail"]
    # A hotel without history gets it from its first import.
    with owner() as c:
        c.execute("UPDATE pms.fns_hotels SET hotel_id = NULL WHERE id = %s", (fns_id,))
    assert (await preview())["days"] == 0


@needs_db
@pytest.mark.anyio
async def test_only_administrators(site):
    http, _, _ = site
    for method, path in (("GET", "days?start=2026-01-01&end=2026-01-02"), ("GET", "imports"), ("POST", "imports/1/cancel")):
        assert (await http.request(method, f"/api/admin/fns/{path}", headers={"x-pms-user": "nobody@agent.test"})).status_code \
            in (401, 403)
