"""Hotels imported from FNSrooms, in the Admin page: adding one (its account encrypted), checking
the account with FNS, "Import now", and the live progress of a running import."""

import json
import os
import secrets
from datetime import datetime, timedelta

import httpx2
import psycopg
import pytest

from fakes import FakeClient, text_reply
from pms_agent.app import create_app
from pms_agent.config import Settings
from pms_agent.fns_hotels import HISTORY_STEPS, FnsHotels, decrypt
from pms_agent.users import UserDirectory
from test_loop import toy_server

APP_DSN = os.environ.get("PMS_TEST_APP_DATABASE_URL")
ADMIN_URL = os.environ.get("PMS_TEST_ADMIN_URL")
needs_db = pytest.mark.skipif(not (APP_DSN and ADMIN_URL), reason="PMS_TEST_APP_DATABASE_URL / PMS_TEST_ADMIN_URL not set")
ALOJ = 876_543


@pytest.fixture
def anyio_backend():
    return "asyncio"


def owner() -> psycopg.Connection:
    dbname = psycopg.conninfo.conninfo_to_dict(APP_DSN)["dbname"]
    return psycopg.connect(psycopg.conninfo.make_conninfo(ADMIN_URL, dbname=dbname), autocommit=True)


def fake_fns(request: httpx2.Request) -> httpx2.Response:
    """Like a real account that refuses central_id "" and needs the central for reservations."""
    body = json.loads(request.content)["filter"]
    seen.append((request.url.path, body))
    hosts.append(request.url.host)
    if request.headers.get("authorization") != httpx2.BasicAuth("fns-user", "fns-secret")._auth_header \
            or body.get("central_id") == "":
        return httpx2.Response(403, json={"mensaje": "Los datos de acceso no son válidos"})
    if body["alojamiento_id"] != ALOJ:
        return httpx2.Response(403, json={"error": "PMS not allowed to this property"})
    if request.url.path.endswith("listado.php") and body.get("central_id") != 4284:
        return httpx2.Response(403, json={"mensaje": "Falta el central_id o es inválido"})
    if request.url.path.endswith("revenue.php"):
        return httpx2.Response(200, json={body["start_date"]: {"num_hab_tot": "22"}})
    if request.url.path.endswith("listado.php"):
        return httpx2.Response(200, json={"reservas": []})
    if request.url.path.endswith("alojamiento/listar"):  # the new web services
        return httpx2.Response(200, json={"status": "success", "data": {"th": {"items": [{"id": 1, "nombre": "Doble"}],
                                                                               "total": 1}}})
    return httpx2.Response(200, json={" th": {"1": "Doble", "2": "Suite"}})


seen: list[tuple[str, dict]] = []
hosts: list[str] = []


TEST_SECRET = "test-secret-key-at-least-32-chars!"


@pytest.fixture
async def site():
    tag = secrets.token_hex(4)
    admin = await UserDirectory(APP_DSN).upsert_admin(f"boss-{tag}@agent.test", "Boss", "boss-password-1")
    settings = Settings(mcp_url="unused", conversations_db=":memory:", app_database_url=APP_DSN,
                        fns_user="fns-user", fns_password="fns-secret", fns_secret_key=TEST_SECRET)
    app = create_app(settings, FakeClient(text_reply("Hi.")), toy_server())
    fns = FnsHotels(APP_DSN, TEST_SECRET, "fns-user", "fns-secret", transport=httpx2.MockTransport(fake_fns))
    async with httpx2.AsyncClient(transport=httpx2.ASGITransport(app=app), base_url="http://test") as http:
        try:
            yield http, {"x-pms-user": admin.email}, fns
        finally:
            with owner() as c:
                c.execute("DELETE FROM pms.hotels WHERE alojamiento_id IN (%s, %s)", (ALOJ, ALOJ + 1))
                c.execute("DELETE FROM pms.fns_hotels WHERE alojamiento_id IN (%s, %s)", (ALOJ, ALOJ + 1))
                c.execute("DELETE FROM app.users WHERE email LIKE %s", (f"%-{tag}@agent.test",))


NEW = {"alojamiento_id": ALOJ, "central_id": 4284, "code": "nue", "name": "Hotel Nuevo", "city": "Santa Marta",
       "country": "Colombia", "timezone": "America/Bogota", "currency": "cop", "sync_time": "04:30"}


@needs_db
@pytest.mark.anyio
async def test_adding_a_hotel_queues_its_first_import(site):
    http, as_admin, _ = site
    assert (await http.get("/api/admin/fns/hotels")).status_code == 403  # administrators only
    r = await http.post("/api/admin/fns/hotels", headers=as_admin,
                        json={**NEW, "fns_user": "own-user", "fns_password": "own-secret"})
    assert r.status_code == 201, r.text
    hotel = r.json()
    assert (hotel["code"], hotel["currency"], hotel["sync_time"], hotel["fns_user"]) == ("NUE", "COP", "04:30", "own-user")
    assert hotel["has_password"] and "fns_password" not in hotel and "own-secret" not in r.text
    assert hotel["state"] == "queued" and hotel["current"] is None and hotel["history"]["loaded"] == 0
    with owner() as c:
        stored = c.execute("SELECT fns_password FROM pms.fns_hotels WHERE id = %s", (hotel["id"],)).fetchone()[0]
    assert stored.startswith("fernet:") and decrypt(stored, TEST_SECRET) == "own-secret"

    # The same alojamiento twice, a code a sample hotel has, a wrong time zone: refused with the reason.
    again = await http.post("/api/admin/fns/hotels", headers=as_admin, json={**NEW, "code": "OTHER"})
    assert again.status_code == 400 and "already being imported" in again.json()["detail"]
    clash = await http.post("/api/admin/fns/hotels", headers=as_admin,
                            json={**NEW, "alojamiento_id": ALOJ + 1, "code": "LIS"})
    assert clash.status_code == 400 and "LIS" in clash.json()["detail"]
    zone = await http.post("/api/admin/fns/hotels", headers=as_admin,
                           json={**NEW, "alojamiento_id": ALOJ + 1, "code": "OK", "timezone": "Mars/Base"})
    assert zone.status_code == 400 and "time zone" in zone.json()["detail"]
    no_password = await http.post("/api/admin/fns/hotels", headers=as_admin,
                                  json={**NEW, "alojamiento_id": ALOJ + 1, "code": "OK", "fns_user": "x"})
    assert no_password.status_code == 400 and "password" in no_password.json()["detail"]

    # The central ID is optional.
    no_central = await http.post("/api/admin/fns/hotels", headers=as_admin,
                                 json={k: v for k, v in {**NEW, "alojamiento_id": ALOJ + 1, "code": "NOC"}.items()
                                       if k != "central_id"})
    assert no_central.status_code == 201, no_central.text
    assert no_central.json()["central_id"] is None
    # 0 in an optional ID means none...
    zeros = await http.patch(f"/api/admin/fns/hotels/{no_central.json()['id']}", headers=as_admin,
                             json={"central_id": 0, "pms_id": "0", "moneda_id": 0})
    assert zeros.status_code == 200, zeros.text
    # ...except the PMS ID, which is kept: some accounts need pms_id 0.
    assert (zeros.json()["central_id"], zeros.json()["pms_id"], zeros.json()["moneda_id"]) == (None, 0, None)
    # Other refusals name the field, for the page to show.
    bad = await http.post("/api/admin/fns/hotels", headers=as_admin, json={**NEW, "alojamiento_id": -1})
    assert bad.status_code == 422 and bad.json()["detail"][0]["loc"][-1] == "alojamiento_id"

    # Back to the account in .env; paused; then edited.
    r = await http.patch(f"/api/admin/fns/hotels/{hotel['id']}", headers=as_admin,
                         json={"fns_user": "", "enabled": False, "name": "Hotel Nuevo Centro"})
    assert r.status_code == 200, r.text
    assert (r.json()["fns_user"], r.json()["has_password"], r.json()["name"], r.json()["next_at"]) == \
        (None, False, "Hotel Nuevo Centro", None)


@needs_db
@pytest.mark.anyio
async def test_progress_of_a_running_import_and_import_now(site):
    http, as_admin, _ = site
    hotel = (await http.post("/api/admin/fns/hotels", headers=as_admin, json=NEW)).json()
    started = datetime.now().astimezone() - timedelta(minutes=5)
    with owner() as c:  # what the fns-sync service writes while it imports
        hotel_id = c.execute("INSERT INTO pms.hotels (code, name, city, country, star_rating, total_rooms, currency, "
                             "timezone, opened_on, alojamiento_id, pms_id) VALUES ('NUE', 'Hotel Nuevo', '', '', 3, 0, "
                             "'COP', 'America/Bogota', current_date, %s, %s) RETURNING id",
                             (ALOJ, 900_000_000 + ALOJ)).fetchone()[0]
        c.execute("UPDATE pms.fns_hotels SET hotel_id = %s WHERE id = %s", (hotel_id, hotel["id"]))
        c.execute("INSERT INTO pms.fns_sync_runs (hotel_id, started_at, finished_at, status, backfill, calls) "
                  "VALUES (%s, %s, %s, 'partial', true, %s)", (hotel_id, started - timedelta(hours=1), started,
                  json.dumps([{"method": "revenue", "ok": True, "rows": 400},
                              {"method": "pos", "window": "2026-01-01..2026-01-30", "ok": False, "error": "HTTP 500"}])))
        c.execute("INSERT INTO pms.fns_sync_steps (hotel_id, step, history_from) VALUES (%s, 'revenue', '2025-11-01')",
                  (hotel_id,))
        c.execute("INSERT INTO pms.fns_sync_runs (hotel_id, started_at, backfill, progress) VALUES (%s, %s, true, %s)",
                  (hotel_id, started, json.dumps({"step": "reservations", "steps_done": 4, "steps_total": 11,
                                                  "calls": 30, "planned": 80, "rows": 1200, "failed": 0})))
    listed = (await http.get("/api/admin/fns/hotels", headers=as_admin)).json()
    assert listed["default_account"] and listed["can_save_passwords"]
    now = next(h for h in listed["hotels"] if h["id"] == hotel["id"])
    assert now["state"] == "running" and now["current"]["backfill"]
    assert now["current"]["progress"] == {"step": "reservations", "steps_done": 4, "steps_total": 11, "calls": 30,
                                          "planned": 80, "rows": 1200, "failed": 0}
    assert now["history"] == {"loaded": 1, "total": len(HISTORY_STEPS), "from": "2025-11-01"}
    assert now["last"]["status"] == "partial" and now["last"]["rows"] == 400
    assert now["last"]["errors"] == ["pos 2026-01-01..2026-01-30: HTTP 500"]

    runs = (await http.get(f"/api/admin/fns/hotels/{hotel['id']}/runs", headers=as_admin)).json()["runs"]
    assert [r["status"] for r in runs] == ["running", "partial"] and runs[1]["failed_calls"] == 1

    with owner() as c:
        c.execute("UPDATE pms.fns_sync_runs SET status = 'ok', finished_at = now() WHERE hotel_id = %s AND "
                  "status = 'running'", (hotel_id,))
    r = await http.post(f"/api/admin/fns/hotels/{hotel['id']}/run", headers=as_admin)
    assert r.status_code == 200 and r.json()["state"] == "queued"
    assert (await http.post("/api/admin/fns/hotels/999999/run", headers=as_admin)).status_code == 404


@needs_db
@pytest.mark.anyio
async def test_zona_and_the_web_service_url(site):
    http, as_admin, fns = site
    ms2 = "https://ms2.fnsmanager.com"
    one = (await http.post("/api/admin/fns/hotels", headers=as_admin, json={**NEW, "zona": " park10 ", "base_url": ms2 + "/"})).json()
    assert (one["zona"], one["base_url"]) == ("park10", ms2)
    two = (await http.post("/api/admin/fns/hotels", headers=as_admin,
                           json={**NEW, "alojamiento_id": ALOJ + 1, "code": "TWO"})).json()
    assert (two["zona"], two["base_url"]) == (None, None)
    listed = (await http.get("/api/admin/fns/hotels", headers=as_admin)).json()
    assert listed["default_url"] == "https://ms.fnsmanager.com"

    async def many(ids, url):
        return await http.post("/api/admin/fns/url", headers=as_admin, json={"ids": ids, "base_url": url})

    async def urls():
        return [(await fns.get(h["id"]))["base_url"] for h in (one, two)]

    # The account is sent there: only FNS's servers, over https, and without the method.
    for bad in ("https://evil.test", "https://fnsmanager.com.evil.test", "https://ms2.fnsmanager.com@evil.test",
                "http://ms2.fnsmanager.com", "ms2.fnsmanager.com", "https://ms2.fnsmanager.com/'$(id)",
                "https://ms2.fnsmanager.com:x", "https://[", "https://ms2.fnsmanager.com?x=1",
                ms2 + "/reservas/v1/reservas/reservas/listar"):
        r = await many([one["id"]], bad)
        assert r.status_code == 400 and "web service URL" in r.json()["detail"], bad
    assert (await many([one["id"], two["id"], 999_999], "https://ms3.fnsmanager.com")).status_code == 404
    assert await urls() == [ms2, None]  # all or none
    assert (await many([], ms2)).status_code == 422
    assert (await http.post("/api/admin/fns/url", json={"ids": [one["id"]], "base_url": ms2})).status_code == 403
    r = await many([one["id"], two["id"], two["id"]], ms2 + "/api")
    assert r.json() == {"updated": 2} and await urls() == [ms2 + "/api"] * 2
    await many([one["id"], two["id"]], "")
    assert await urls() == [None, None] and (await fns.get(one["id"]))["zona"] == "park10"

    # The check asks the URL given, with the zona.
    seen.clear()
    hosts.clear()
    assert (await fns.verify({"alojamiento_id": ALOJ, "central_id": 4284, "zona": "park10", "base_url": ms2}))["ok"]
    # Room types and reservations in the new web services (with zona), revenue where it still is.
    assert hosts == ["ms2.fnsmanager.com", "ms.fnsmanager.com", "ms2.fnsmanager.com"]
    assert [body.get("zona") for _, body in seen] == ["park10", None, "park10"]
    # A server without the import's methods is named as such, not as a wrong password.
    gateway = FnsHotels(APP_DSN, TEST_SECRET, "fns-user", "fns-secret", transport=httpx2.MockTransport(
        lambda r: httpx2.Response(404, json={"message": "no Route matched with those values"})))
    missing = await gateway.verify({"alojamiento_id": ALOJ, "base_url": ms2}, language="es")
    assert not missing["ok"] and missing["message"].startswith(ms2 + " no tiene los métodos")
    cleared = await http.patch(f"/api/admin/fns/hotels/{one['id']}", headers=as_admin, json={"zona": ""})
    assert cleared.json()["zona"] is None


@needs_db
@pytest.mark.anyio
async def test_checking_the_account_with_fns(site):
    _, _, fns = site
    seen.clear()
    ok = await fns.verify({"alojamiento_id": ALOJ})  # the account in .env, no central ID
    assert ok["ok"] and ok["room_types"] == 2 and ok["message"].startswith("The account works, but not for everything")
    assert ok["checks"] == [
        {"name": "Room types", "ok": True, "message": "2 room types"},
        {"name": "Revenue", "ok": True, "message": "answered"},
        {"name": "Reservations", "ok": False, "message": "need the central ID: enter it to import reservations"}]
    # Without a central ID, central_id is left out (this account refuses "" as wrong credentials).
    assert all("central_id" not in body for _, body in seen)
    seen.clear()
    full = await fns.verify({"alojamiento_id": ALOJ, "central_id": 4284}, language="es")
    assert full["message"] == "La cuenta funciona para este hotel." and all(c["ok"] for c in full["checks"])
    assert [c["name"] for c in full["checks"]] == ["Tipos de habitación", "Ingresos", "Reservas"]
    # "" was refused, then tried without it, as the import does.
    assert [body.get("central_id", "-") for _, body in seen] == ["", "-", "-", 4284]
    wrong_hotel = await fns.verify({"alojamiento_id": ALOJ + 1})
    assert not wrong_hotel["ok"] and "PMS not allowed" in wrong_hotel["message"]
    wrong_password = await fns.verify({"alojamiento_id": ALOJ, "fns_user": "fns-user", "fns_password": "nope"})
    assert not wrong_password["ok"] and "HTTP 403" in wrong_password["message"] and not wrong_password["checks"]
    # A saved hotel's own account, without typing its password again.
    saved = await fns.create({**NEW, "fns_user": "fns-user", "fns_password": "fns-secret"})
    assert (await fns.verify({"alojamiento_id": ALOJ, "fns_user": "fns-user"}, saved["id"]))["ok"]


@needs_db
@pytest.mark.anyio
async def test_the_import_log_filters_and_shows_each_call(site):
    http, as_admin, _ = site
    hotel = (await http.post("/api/admin/fns/hotels", headers=as_admin, json=NEW)).json()
    now = datetime.now().astimezone()
    with owner() as c:  # what the fns-sync service writes
        hotel_id = c.execute("INSERT INTO pms.hotels (code, name, city, country, star_rating, total_rooms, currency, "
                             "timezone, opened_on, alojamiento_id, pms_id) VALUES ('NUE', 'Hotel Nuevo', '', '', 3, 0, "
                             "'COP', 'America/Bogota', current_date, %s, %s) RETURNING id",
                             (ALOJ, 900_000_000 + ALOJ)).fetchone()[0]
        c.execute("UPDATE pms.fns_hotels SET hotel_id = %s WHERE id = %s", (hotel_id, hotel["id"]))
        lines = [(now - timedelta(days=3), "info", "revenue 2026-01-01..2026-01-31: answered (HTTP 200 in 1.2 s)",
                  "curl -sS -X POST 'https://ms.fnsmanager.com/v1/ventas/revenue.php' -d '{}'", "HTTP 200 in 1.2 s\n{}"),
                 (now - timedelta(hours=2), "warning", "master usuariosGastro: Listado no disponible (HTTP 422)",
                  "curl -sS -X POST 'https://ms.fnsmanager.com/v1/maestros/alojamiento.php'", "HTTP 422 in 0.3 s"),
                 (now - timedelta(hours=1), "error", "pos 2026-01-01..2026-01-30: HTTP 500", "curl pos", "HTTP 500"),
                 (now, "info", "FNS import partial: 3 calls, 10 rows stored", None, None)]
        for at, level, message, command, output in lines:
            c.execute("INSERT INTO pms.fns_sync_log (at, hotel_id, level, message, command, output) "
                      "VALUES (%s, %s, %s, %s, %s, %s)", (at, hotel_id, level, message, command, output))

    async def get(**params):
        r = await http.get("/api/admin/fns/log", headers=as_admin, params={"hotel": hotel_id, **params})
        assert r.status_code == 200, r.text
        return r.json()

    everything = await get()
    assert [e["level"] for e in everything["entries"]] == ["info", "error", "warning", "info"]  # newest first
    assert everything["counts"] == {"error": 1, "warning": 1, "info": 2}
    assert everything["entries"][0]["code"] == "NUE" and "command" not in everything["entries"][0]
    problems = await get(level=["error", "warning"])
    assert [e["level"] for e in problems["entries"]] == ["error", "warning"]
    recent = await get(since=(now - timedelta(days=1)).isoformat())
    assert len(recent["entries"]) == 3 and recent["counts"]["info"] == 1
    older = await get(until=(now - timedelta(days=1)).isoformat())
    assert [e["message"][:7] for e in older["entries"]] == ["revenue"]
    assert [e["level"] for e in (await get(q="usuariosGastro"))["entries"]] == ["warning"]
    # The search looks in the line and its command; the Message column's filter, only in the line.
    assert (await get(q="curl pos"))["total"] == 1 and (await get(message="curl pos"))["total"] == 0
    assert [e["level"] for e in (await get(message="HTTP 500"))["entries"]] == ["error"]

    # A page at a time, with the total of the statuses chosen; past the end there is nothing.
    first, second = await get(size=2), await get(size=2, page=2)
    assert [e["level"] for e in first["entries"] + second["entries"]] == ["info", "error", "warning", "info"]
    assert first["total"] == second["total"] == 4 and (await get(size=2, page=3))["entries"] == []
    assert problems["total"] == 2 and problems["counts"]["info"] == 2

    # Any column sorts the whole log, not just the page.
    async def order(**params):
        return [e["message"][:6] for e in (await get(**params))["entries"]]

    assert await order(desc=False) == ["revenu", "master", "pos 20", "FNS im"]
    assert await order(sort="message", desc=False) == ["FNS im", "master", "pos 20", "revenu"]
    assert await order(sort="message", desc=False, size=1, page=2) == ["master"]
    assert await order(sort="level") == ["pos 20", "master", "FNS im", "revenu"]  # failed first
    with owner() as c:  # a line of the importer itself, of no hotel
        own = c.execute("INSERT INTO pms.fns_sync_log (level, message) VALUES ('info', 'daemon started: test') "
                        "RETURNING id").fetchone()[0]
    try:
        entries = (await get(hotel=0, message="daemon started: test"))["entries"]
        assert [(e["id"], e["code"]) for e in entries] == [(own, None)]
        everyone = await http.get("/api/admin/fns/log", headers=as_admin, params={"sort": "hotel", "size": 100})
        codes = [e["code"] for e in everyone.json()["entries"]]
        assert "NUE" in codes and codes[-1] is None  # those of no hotel last
    finally:
        with owner() as c:
            c.execute("DELETE FROM pms.fns_sync_log WHERE id = %s", (own,))
    for wrong in ({"sort": "output"}, {"page": 0}, {"size": 101}):
        assert (await http.get("/api/admin/fns/log", headers=as_admin, params=wrong)).status_code == 422

    # One line with its request and answer.
    entry = (await http.get(f"/api/admin/fns/log/{problems['entries'][1]['id']}", headers=as_admin)).json()
    assert entry["command"].startswith("curl -sS -X POST") and entry["output"] == "HTTP 422 in 0.3 s"
    assert (await http.get("/api/admin/fns/log/999999999", headers=as_admin)).status_code == 404
    assert (await http.get("/api/admin/fns/log")).status_code == 403  # administrators only


@pytest.mark.anyio
async def test_checking_an_account_says_what_fns_answered():
    """HTTP 200 alone explains nothing: an answer without data isn't a failure, one that can't be read is."""
    async def revenue(answer):
        fns = FnsHotels("", "", "u", "p", transport=httpx2.MockTransport(
            lambda r: answer if r.url.path.endswith("revenue.php") else httpx2.Response(200, json={"th": {"1": "Doble"}})))
        check = (await fns.verify({"alojamiento_id": ALOJ}))["checks"][1]
        return check["ok"], check["message"]

    empty = (True, "answered, but FNS has no data for yesterday and today")
    assert await revenue(httpx2.Response(200, text="")) == empty and await revenue(httpx2.Response(200, json=[])) == empty
    unreadable = (False, "HTTP 200: FNS's answer can't be read")
    assert await revenue(httpx2.Response(200, text="<br>Warning")) == unreadable
    assert await revenue(httpx2.Response(200, json={"@attributes": {}})) == unreadable
    # What Park10 gets: the import reads it.
    assert await revenue(httpx2.Response(200, text="<pre>Array\n(\n    [2026-09-01] => Array\n")) == (True, "answered")
    assert await revenue(httpx2.Response(200, json={"mensaje": "Sin permiso"})) == (False, "HTTP 200: Sin permiso")


@needs_db
@pytest.mark.anyio
async def test_the_hotels_show_before_the_database_update(site):
    """The website can be newer than the database: columns added later mustn't hide the hotels."""
    http, as_admin, _ = site
    added = (await http.post("/api/admin/fns/hotels", headers=as_admin, json=NEW)).json()
    with owner() as c:
        c.execute("ALTER TABLE pms.fns_hotels RENAME zona TO zona_later")
        c.execute("ALTER TABLE pms.fns_hotels RENAME base_url TO base_url_later")
    try:
        listed = await http.get("/api/admin/fns/hotels", headers=as_admin)
        saved = await http.patch(f"/api/admin/fns/hotels/{added['id']}", headers=as_admin, json={"zona": "park10"})
        url = await http.post("/api/admin/fns/url", headers=as_admin, json={"ids": [added["id"]], "base_url": ""})
        paused = await http.patch(f"/api/admin/fns/hotels/{added['id']}", headers=as_admin, json={"enabled": False})
    finally:
        with owner() as c:
            c.execute("ALTER TABLE pms.fns_hotels RENAME zona_later TO zona")
            c.execute("ALTER TABLE pms.fns_hotels RENAME base_url_later TO base_url")
    row = next(h for h in listed.json()["hotels"] if h["id"] == added["id"])
    assert (row["code"], row["zona"], row["base_url"]) == ("NUE", None, None)
    assert [saved.status_code, url.status_code] == [409, 409] and "database needs an update" in saved.json()["detail"]
    assert paused.json()["state"] == "paused"
