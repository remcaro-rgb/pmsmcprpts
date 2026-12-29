"""A full import against the stand-in API (fake_fns.py) into the test database: every method is
called and stored, the data obeys per-hotel access, and the agent's tools can read it."""

import os
from dataclasses import replace
from datetime import date, timedelta
from decimal import Decimal

import psycopg
import pytest

import test_ms2
from fake_fns import PASSWORD, USER, FakeFNS
from fns_sync import ms2, store
from fns_sync.client import ENDPOINTS, FNSClient
from fns_sync.config import Config
from fns_sync.sync import HISTORY_STEPS, Sync

ADMIN_URL = os.environ.get("PMS_TEST_ADMIN_URL")
DSN = os.environ.get("PMS_TEST_DATABASE_URL")
pytestmark = pytest.mark.skipif(not (ADMIN_URL and DSN), reason="PMS_TEST_ADMIN_URL / PMS_TEST_DATABASE_URL not set")

TODAY = date(2026, 10, 20)
ALOJ = 987_654
CFG = Config(user=USER, password=PASSWORD, central_id=4274, alojamiento_id=ALOJ, hotel_code="FRT",
             hotel_name="Fragata Test", hotel_city="Cartagena", hotel_country="Colombia", timezone="America/Bogota",
             refresh_days=3, forward_days=40, backfill_days=35, pause=0)


@pytest.fixture
def owner():
    dbname = psycopg.conninfo.conninfo_to_dict(DSN)["dbname"]
    with psycopg.connect(psycopg.conninfo.make_conninfo(ADMIN_URL, dbname=dbname), autocommit=True) as conn:
        try:
            yield conn
        finally:
            conn.execute("DELETE FROM pms.hotels WHERE alojamiento_id = %s", (ALOJ,))
            conn.execute("DELETE FROM pms.fns_exchange_rates WHERE rate_date BETWEEN %s AND %s",
                         (TODAY - timedelta(days=60), TODAY))


def sync(cfg=CFG, fake=None):
    fake = fake or FakeFNS(ALOJ, TODAY)
    return Sync(cfg, FNSClient(cfg, transport=fake.transport(), sleep=lambda s: None), sleep=lambda s: None), fake


def counts(conn) -> dict[str, int]:
    tables = ["fns_master_items", "fns_revenue_daily", "fns_production_cc", "fns_production", "fns_sales_reservations",
              "fns_sales_reservation_days", "fns_pos_sales", "fns_accounting_entries", "fns_accounting_lines",
              "fns_third_parties", "fns_reservations", "fns_reservation_rooms", "fns_reservation_guests",
              "fns_room_blocks", "fns_availability", "fns_pos_tickets",
              "fns_rates"]
    return {t: conn.execute(f"SELECT count(*) FROM pms.{t} t JOIN pms.hotels h ON h.id = t.hotel_id "
                            "WHERE h.alojamiento_id = %s", (ALOJ,)).fetchone()[0] for t in tables}


def readonly(query, hotels):
    with psycopg.connect(DSN) as c, c.transaction():
        c.execute("SET LOCAL pms.allowed_hotels = " + psycopg.sql.quote(hotels))
        return c.execute(query).fetchall()


def test_first_import_calls_every_method_and_stores_it(owner):
    s, fake = sync()
    result = s.run(owner, today=TODAY)
    assert result["backfill"] and result["status"] == "ok", [c for c in result["calls"] if not c.get("ok")]
    assert {p for p, _ in fake.calls} == set(ENDPOINTS.values())
    # Neither the master list the API refused nor the latest days without an exchange rate fail the run.
    failed = [c["window"] for c in result["calls"] if not c.get("ok")]
    latest = [f"{d}..{d}" for d in (TODAY - timedelta(days=1), TODAY)]
    assert failed == ["usuariosGastro"] + latest + latest  # tickets, then production by channel
    # One call per method for the whole history, except the API's 30-day searches, exchange rates
    # (30-day parts: a year at once stalls the API) and the recent days of the production report
    # (one each, so they stay daily).
    per_path = {}
    for path, _ in fake.calls:
        per_path[path] = per_path.get(path, 0) + 1
    assert per_path == {
        "/v1/maestros/alojamiento.php": 20, "/v1/maestros/cambio.php": 2, "/v1/ventas/revenue.php": 1,
        # Production by channel (the history at once, then day by day) and per Gastro ticket (the
        # history in 30-day parts, then day by day).
        "/v1/ventas/produccion_cc.php": 1, "/v1/ventas/produccion.php": (1 + CFG.refresh_days + 1) + (2 + CFG.refresh_days + 1),
        "/v1/custom/ventas1.php": 1, "/v1/ventas/pos.php": 1, "/v1/contabilidad/cobros.php": 1,
        "/v1/contabilidad/facturacion.php": 1, "/v1/contabilidad/produccion.php": 1,
        "/v1/reservas/listado.php": 3 * 2, "/v1/reservas/bloqueos.php": 4, "/v1/disponibilidad/consulta.php": 2}

    n = counts(owner)
    history = CFG.backfill_days + 1
    assert n["fns_revenue_daily"] == history + CFG.forward_days
    assert n["fns_production_cc"] == 2 * history
    # 3 channels: the history as one period, then the recent days with an exchange rate.
    assert n["fns_production"] == 3 * (1 + CFG.refresh_days + 1 - 2)
    periods = owner.execute("SELECT DISTINCT prod_date, period_end FROM pms.fns_production p JOIN pms.hotels h "
                            "ON h.id = p.hotel_id WHERE h.alojamiento_id = %s ORDER BY 1", (ALOJ,)).fetchall()
    assert periods[0] == (TODAY - timedelta(days=CFG.backfill_days), TODAY - timedelta(days=CFG.refresh_days + 1))
    assert all(a == b for a, b in periods[1:])
    assert n["fns_reservations"] == 2 and n["fns_reservation_rooms"] == 2  # active (modified) + cancelled
    assert n["fns_reservation_guests"] == 4  # two guests in the room of each
    assert n["fns_room_blocks"] == 1 and n["fns_third_parties"] == 1
    assert n["fns_availability"] == 2 * 41 and n["fns_rates"] == 2 * 41 * 3
    assert all(v > 0 for v in n.values()), n

    hotel = owner.execute("SELECT code, name, currency, total_rooms, timezone FROM pms.hotels WHERE alojamiento_id = %s",
                          (ALOJ,)).fetchone()
    assert hotel == ("FRT", "Fragata Test", "EUR", 30, "America/Bogota")
    booking = owner.execute("SELECT status, nights, total_price, cancelled_at IS NULL, client_country "
                            "FROM pms.fns_reservations WHERE localizador = '4882407816'").fetchone()
    assert booking == ("Modificada", 3, 450, True, "ES")
    # Who stayed in which room: the room number and the guests registered in it.
    stay = owner.execute("SELECT r.room, r.guests, string_agg(g.name || ' ' || g.surname, ', ' ORDER BY g.guest_id) "
                         "FROM pms.fns_reservation_rooms r JOIN pms.fns_reservation_guests g USING "
                         "(hotel_id, localizador, detail_id) WHERE r.localizador = '4882407816' "
                         "GROUP BY r.room, r.guests").fetchone()
    assert stay == ("204", 2, "Jorge Prieto, Lucía Prieto")
    # A restaurant ticket: per-ticket sales plus its accounting (production lines, payment, invoice).
    ticket = owner.execute("SELECT outlet, user_ids, net_amount, tax, tip, total, payment_methods, paid, invoices, "
                           "customer FROM pms.v_fns_gastro_tickets WHERE ticket_id = '75808'").fetchone()
    assert ticket == ("Restaurante", "132", Decimal("183333.666667"), 13333, 16667, 196667, "VISA", 196667,
                      "POSR19841", "John Doe"), ticket
    products = owner.execute("SELECT products, products_value FROM pms.v_fns_gastro_tickets "
                             "WHERE ticket_id = '75808'").fetchone()
    assert products == ("3 x DESAYUNO BUFFET: 180000", Decimal("180000.00")), products
    assert "Alimentación: 166667" in owner.execute(
        "SELECT lines FROM pms.v_fns_gastro_tickets WHERE ticket_id = '75808'").fetchone()[0]
    # Requests follow the spec: reservation searches stay within 30 days; amounts net of tax.
    for path, body in fake.calls:
        f = body.get("filter", body)
        if "start_date" in f and path.startswith("/v1/reservas"):
            assert (date.fromisoformat(f["end_date"]) - date.fromisoformat(f["start_date"])).days < 30
        if "impuesto" in f:
            assert f["impuesto"] == 0

    # Daily refresh: only the recent days, the same rows (no duplicates).
    s2, fake2 = sync()
    again = s2.run(owner, today=TODAY)
    assert not again["backfill"] and again["status"] == "ok" and counts(owner) == n
    revenue_starts = {b["filter"]["start_date"] for p, b in fake2.calls if p.endswith("revenue.php")}
    assert min(revenue_starts) == (TODAY - timedelta(days=CFG.refresh_days)).isoformat()


def test_hotel_access_and_kpis(owner):
    sync()[0].run(owner, today=TODAY)
    q = ("SELECT (SELECT count(*) FROM fns_revenue_daily), (SELECT count(*) FROM fns_reservations), "
         "(SELECT count(*) FROM fns_accounting_lines), (SELECT count(*) FROM v_fns_reservation_revenue), "
         "(SELECT count(*) FROM fns_reservation_guests)")
    mine = readonly(q, "FRT")[0]
    assert all(mine) and readonly(q, "LIS") == [(0,) * 5] and readonly(q, "") == [(0,) * 5]
    with pytest.raises(psycopg.errors.InsufficientPrivilege):
        readonly("SELECT count(*) FROM fns_sync_runs", "*")
    # The FNS days are in v_daily_kpis: 20 of 30 rooms sold, room revenue 1600.50.
    kpi = readonly("SELECT rooms_available, rooms_sold, occupancy, adr, room_revenue, total_revenue, is_actual "
                   "FROM v_daily_kpis WHERE hotel_code = 'FRT' AND stay_date = '2026-10-15'", "FRT")
    assert [tuple(map(lambda v: float(v) if v is not None and not isinstance(v, bool) else v, r)) for r in kpi] == \
        [(30.0, 20.0, 0.6667, 80.03, 1600.5, None, True)]
    # Guests repeat per reservation; the view counts each reservation day once.
    per_res = readonly("SELECT count(*), sum(room_revenue) FROM v_fns_reservation_revenue", "FRT")[0]
    assert per_res[0] == readonly("SELECT count(DISTINCT (reservation_id, prod_date)) FROM fns_sales_reservation_days",
                                  "FRT")[0][0]


def test_home_screen_gross_revenue_sums_every_cost_centre(owner):
    """v_daily_kpis has no total for FNS hotels; the overview's daily rows add up the cost centres."""
    from pms_mcp.overview import DAILY, build
    sync()[0].run(owner, today=TODAY)
    rows = readonly(DAILY.format(where="WHERE hotel_code = 'FRT'"), "FRT")
    production = {d: float(total) for d, total in readonly(
        "SELECT prod_date, sum(amount) FROM fns_production_cc GROUP BY 1", "FRT")}
    assert production
    checked = 0
    for _, _, day, _, _, room, gross in rows:
        assert gross >= room  # never below the rooms
        if day in production:
            assert float(gross) == max(production[day], float(room))
            checked += 1
    assert checked and any(float(g) > float(r) for *_, r, g in rows)  # some days really add other departments
    # Period figures: gross is the cost-centre total, beside the room revenue.
    fig = build([list(r) for r in rows], {"FRT": (0, 0)})["FRT"]
    assert fig["gross_revenue_period"] >= fig["revenue_period"]


@pytest.mark.anyio
async def test_the_agents_tools_see_fragata(owner):
    from mcp.client import Client
    from pms_mcp.access import HotelAccess
    from pms_mcp.server import build_server
    sync()[0].run(owner, today=TODAY)
    access = HotelAccess.parse("* = FRT")
    async with Client(build_server(DSN, access=access)) as c:
        schema = (await c.call_tool("describe_schema", {})).structured_content
        assert [h["code"] for h in schema["hotels"]] == ["FRT"] and schema["hotels"][0]["fns_data_as_of"]
        assert {"fns_revenue_daily", "fns_reservations", "v_fns_reservation_revenue"} <= \
            {r["name"] for r in schema["relations"]}
        kpis = (await c.call_tool("get_kpis", {"start": "2026-10-01", "end": "2026-10-31", "granularity": "month",
                                               "hotels": ["FRT"]})).structured_content
        assert kpis["rows"][0][0] == "FRT" and kpis["rows"][0][3] > 0


def test_wrong_credentials_stop_the_run(owner):
    s, _ = sync(replace(CFG, password="wrong"))
    result = s.run(owner, today=TODAY)
    assert result["status"] == "failed" and "Check FNS_USER" in result["calls"][-1]["error"]
    assert len(result["calls"]) == 1  # stops at the first denied call


def test_currency(owner):
    from fns_sync import store
    sync()[0].run(owner, today=TODAY, only={"accounting"})
    hotel_id = owner.execute("SELECT id FROM pms.hotels WHERE alojamiento_id = %s", (ALOJ,)).fetchone()[0]
    # The accounting entries say EUR (id 1); FNS_MONEDA_ID wins, and the label always matches the id.
    assert store.hotel_currency(owner, hotel_id, CFG) == (1, "EUR")
    assert store.hotel_currency(owner, hotel_id, replace(CFG, moneda_id=10, currency="COP")) == (10, "COP")
    assert store.hotel_currency(owner, hotel_id, replace(CFG, moneda_id=2)) == (2, "USD")
    owner.execute("DELETE FROM pms.fns_accounting_entries WHERE hotel_id = %s", (hotel_id,))
    assert store.hotel_currency(owner, hotel_id, replace(CFG, currency="COP")) == (1, "EUR")
    assert store.hotel_currency(owner, hotel_id, replace(CFG, currency="USD")) == (2, "USD")


def test_an_interrupted_first_import_resumes(owner):
    # The API stops answering at the revenue report: the run stops after a few calls instead of
    # waiting on every remaining one, and keeps what it had loaded.
    fake = FakeFNS(ALOJ, TODAY)
    fake.down = {"/v1/ventas/revenue.php", "/v1/ventas/produccion_cc.php", "/v1/custom/ventas1.php"}
    first = sync(fake=fake)[0].run(owner, today=TODAY)
    assert first["status"] == "failed" and "could not reach the API" in first["calls"][-1]["error"]
    assert [c["method"] for c in first["calls"]][-3:] == ["revenue", "production_cc", "sales_reservations"]
    assert "revenue" in first["pending"] and "production" in first["pending"]
    assert counts(owner)["fns_master_items"] > 0 and counts(owner)["fns_revenue_daily"] == 0

    # The API answers again: steps already loaded refresh only the recent days; the rest load history.
    fake.down = set()
    second = sync(fake=fake)[0].run(owner, today=TODAY)
    assert second["status"] == "ok" and second["pending"] == []
    assert counts(owner)["fns_revenue_daily"] == CFG.backfill_days + 1 + CFG.forward_days
    third = sync(fake=fake)[0].run(owner, today=TODAY)
    assert not third["backfill"] and third["pending"] == []


def test_long_ranges_the_api_refuses_are_read_in_parts(owner):
    fake = FakeFNS(ALOJ, TODAY)
    fake.limits = {"/v1/ventas/revenue.php": 60}      # "Period not valid" above 60 days
    fake.slow = {"/v1/contabilidad/cobros.php": 31}   # times out above 31 days
    result = sync(fake=fake)[0].run(owner, today=TODAY)
    assert result["status"] == "ok", [c for c in result["calls"] if not c.get("ok")]
    assert counts(owner)["fns_revenue_daily"] == CFG.backfill_days + 1 + CFG.forward_days
    revenue = [c for c in result["calls"] if c["method"] == "revenue"]
    assert not revenue[0]["ok"] and revenue[0]["optional"] and all(c["ok"] for c in revenue[1:])
    assert len(revenue) == 1 + 3  # the refused range, then 30-day parts
    payments = [c for c in result["calls"] if c["method"] == "payments"]
    assert "no answer within" in payments[0]["error"] and all(c["ok"] for c in payments[1:])


def test_an_earlier_range_is_loaded_in_as_few_calls_as_the_api_allows(owner):
    sync()[0].run(owner, today=TODAY)  # the first import: history from TODAY - 35
    before = counts(owner)
    start, end = TODAY - timedelta(days=100), TODAY - timedelta(days=CFG.backfill_days + 1)  # 65 days
    pauses: list[float] = []
    cfg = replace(CFG, pause=30)
    fake = FakeFNS(ALOJ, TODAY)
    s = Sync(cfg, FNSClient(cfg, transport=fake.transport(), sleep=lambda s: None), sleep=pauses.append)
    try:
        plan = s.plan(start, end)
        result = s.history(owner, start, end, today=TODAY)
        assert result["status"] == "ok" and result["failed_steps"] == [], result["calls"]
        # One call per method for the whole range, except the 30-day reservation searches and exchange
        # rates; exactly what the plan said, each followed by the pause.
        per_path = {}
        for path, _ in fake.calls:
            per_path[path] = per_path.get(path, 0) + 1
        assert per_path == {
            "/v1/ventas/revenue.php": 1, "/v1/ventas/produccion_cc.php": 1, "/v1/ventas/produccion.php": 1 + 3,
            "/v1/custom/ventas1.php": 1, "/v1/ventas/pos.php": 1, "/v1/contabilidad/cobros.php": 1,
            "/v1/contabilidad/facturacion.php": 1, "/v1/contabilidad/produccion.php": 1,
            "/v1/reservas/listado.php": 3 * 3, "/v1/maestros/cambio.php": 3}
        assert len(fake.calls) == sum(plan.values()) == len(result["calls"])
        assert pauses == [30] * len(fake.calls)
        # Every day of the range is stored, next to the history that was there.
        n = counts(owner)
        assert n["fns_revenue_daily"] == before["fns_revenue_daily"] + 65
        assert n["fns_production_cc"] == before["fns_production_cc"] + 2 * 65
        assert n["fns_production"] == before["fns_production"] + 3  # one period, 3 channels
        period = owner.execute("SELECT DISTINCT prod_date, period_end FROM pms.fns_production p JOIN pms.hotels h "
                               "ON h.id = p.hotel_id WHERE h.alojamiento_id = %s AND prod_date = %s",
                               (ALOJ, start)).fetchall()
        assert period == [(start, end)]
        rates = owner.execute("SELECT count(*) FROM pms.fns_exchange_rates WHERE rate_date BETWEEN %s AND %s",
                              (start, end)).fetchone()[0]
        assert rates == 65
        steps = owner.execute("SELECT step, history_from FROM pms.fns_sync_steps s JOIN pms.hotels h "
                              "ON h.id = s.hotel_id WHERE h.alojamiento_id = %s", (ALOJ,)).fetchall()
        assert {d for _, d in steps} == {start} and len(steps) == len(HISTORY_STEPS)
        # Loading it again changes nothing; ranges that reach today are the daily import's.
        s.history(owner, start, end, today=TODAY)
        assert counts(owner) == n
        with pytest.raises(ValueError):
            s.history(owner, TODAY - timedelta(days=5), TODAY, today=TODAY)
    finally:
        owner.execute("DELETE FROM pms.fns_exchange_rates WHERE rate_date BETWEEN %s AND %s", (start, end))


def test_new_fields_reload_the_history_once(owner):
    # Steps whose rows gained fields load their history again with the next import, once.
    sync()[0].run(owner, today=TODAY)
    hotel_id = owner.execute("SELECT id FROM pms.hotels WHERE alojamiento_id = %s", (ALOJ,)).fetchone()[0]
    reloaded = {"reservations", "accounting", "sales_reservations", "revenue"}
    assert reloaded <= store.loaded_steps(owner, hotel_id)
    owner.execute("DELETE FROM pms.fns_schema_changes WHERE name = 'all-fields-2026-12'")  # as before this version
    owner.commit()
    store.ensure_schema(owner)
    assert not reloaded & store.loaded_steps(owner, hotel_id)
    assert {"pos", "production"} <= store.loaded_steps(owner, hotel_id)
    again = sync()[0].run(owner, today=TODAY)
    assert again["backfill"] and reloaded <= store.loaded_steps(owner, hotel_id)
    store.ensure_schema(owner)  # applied once: the next start forgets nothing
    assert reloaded <= store.loaded_steps(owner, hotel_id)


def test_an_import_from_both_servers(owner):
    fake = test_ms2.FakeMs2([test_ms2.booking(1), test_ms2.booking(2)])
    fake.aloj = ALOJ
    cfg = replace(test_ms2.CFG, hotel_code="MS2", alojamiento_id=ALOJ)
    result = Sync(cfg, fake.client(cfg), sleep=lambda s: None).run(owner, today=TODAY)
    assert result["status"] == "ok", [c for c in result["calls"] if not c.get("ok")]
    assert {p for p, _ in fake.new} == set(ms2.ENDPOINTS.values())
    assert {p for p, _ in fake.calls} == {p for n, p in ENDPOINTS.items() if n not in ms2.ENDPOINTS}
    assert not any("zona" in b.get("filter", b) for _, b in fake.calls)
    one = lambda sql: owner.execute(sql + " x JOIN pms.hotels h ON h.id = x.hotel_id WHERE h.code = 'MS2'").fetchone()[0]  # noqa: E731
    assert one("SELECT count(*) FROM pms.fns_reservations") == 2
    assert one("SELECT count(*) FROM pms.fns_accounting_entries") == 3600
    assert one("SELECT count(*) FROM pms.fns_revenue_daily") > 0
