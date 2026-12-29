"""Hotels on FNS's new web services (a zona and their own URL): what comes from them, and what from
the older API. The answers follow the layout seen in the real services (made-up values)."""

import dataclasses
import json
from datetime import date, datetime, timedelta

import httpx2
import pytest

from fake_fns import FakeFNS
from fns_sync import bookings, ms2, parse
from fns_sync.client import ENDPOINTS, FNSClient, FNSError, NoSuchMethod
from fns_sync.sync import Sync
from test_hotels import ALOJ, BASE, ROW, TODAY
from test_sync import ALOJ as OWNED, owner, pytestmark as needs_db  # noqa: F401

URL = "https://ms2.fnsmanager.com"
CFG = BASE.for_hotel({**ROW, "zona": "park10", "base_url": URL})
DONE = {"valor": 1, "updated_at": "2026-10-18 15:02:00", "updated_by": 7}


def booking(n: int, estado="4", **info) -> dict:
    return {"info": {"reservation_id": n, "cod_res": f"C-{n}", "localizador": str(900_000 + n), "channel_id": 5,
                     "estado": estado, "fecha_entrada": "2026-10-18", "fecha_salida": "2026-10-20", "guests": 2,
                     "moneda_id": "2", "creation_date": "2026-10-10 09:00:00", "updated_date": None,
                     "cancellation_date": None, **info},
            "importes": {"total": 400, "pendiente": 0, "habitaciones": 380, "pagado_online": 0},
            "titular": {"nombre": "Ana", "primerapellido": "Ruiz", "cliente_id": 8}, "cliente": [], "empresa": [],
            "inhouse": {"1": DONE, "2": {**DONE, "valor": 0}},
            "details": {str(n * 10): {
                "detail": {"detail_id": n * 10, "reservation_id": n, "tipo_habitacion_id": 101, "oferta_id": 900,
                           "occupancy": 2, "fecha_entrada": "2026-10-18", "fecha_salida": "2026-10-20", "price": 380,
                           "noshow": 0, "status": "3", "habitacion": {"habitacion_id": 41, "nombre": "204"}},
                "importes": {"total": 400}, "inhouse": {"1": DONE, "3": {**DONE, "valor": 0}},
                "huespedes": {"numero": 1, "listado": {"77": {"id": 77, "nombre": "Ana", "cif": "X1"}}}}}}


class FakeMs2(FakeFNS):
    """Both servers: ms2 for the new paths, the older API for the rest."""

    def __init__(self, reservations=()):
        super().__init__(ALOJ, TODAY)
        self.reservations, self.new = list(reservations), []

    def handle(self, request):
        if request.url.host != "ms2.fnsmanager.com":
            return super().handle(request)
        f = json.loads(request.content)["filter"]
        self.new.append((request.url.path, f))
        assert (f["zona"], f["pms_id"], f["alojamiento_id"]) == ("park10", 0, self.aloj)
        if request.url.path == ms2.ENDPOINTS["master"]:
            lists = {"th": [(101, "Doble")], "canales": [(5, "Booking")], "ofertas": [(900, "Flexible")],
                     "empresas": [(i, f"E{i}") for i in range(1500)]}
            page = {}
            for kind in f["listado"].split(","):
                every = [{"id": i, "nombre": n} for i, n in lists.get(kind, [])]
                if kind == "habitaciones":
                    every = [{"id": 41, "nombre": "204", "datos": {"tipo_habitacion": 102, "codigo": None,
                                                                   "nombre_tipo_habitacion": "Suite"}}]
                page[kind] = {"items": every[f["offset"]:f["offset"] + f["limite"]], "total": len(every)}
            return self.ok(page)
        if request.url.path == ms2.ENDPOINTS["exchange"]:
            assert f["central_id"] == 4274
            return self.ok([{f["start_date"]: "4089.5"}])
        if request.url.path == ms2.ENDPOINTS["reservations"]:
            page = self.reservations[f["offset"]:f["offset"] + f["limite"]]
            cut = f["offset"] + len(page) < len(self.reservations)
            return self.ok(page, meta={"total": len(page), "truncado": cut})  # as FNS: the page's size
        first = (f["page"] - 1) * f["limit"]
        ids = range(first, min(first + f["limit"], 1200))
        book = request.url.path.split("/")[-2]
        moves = {f"{book}-{i}": {"identificador": f"{book}-{i}", "fecha": "2026-10-18", "moneda_id": 2, "currency": "USD",
                                 "cif": "X1", "debito": [{"cuenta": "43", "importe": 5}],
                                 "credito": {"70": {"cuenta": "70", "importe": 5}}} for i in ids}
        return self.ok({"movimientos": moves or [], "total": 1200, "page": f["page"], "limit": f["limit"],
                        "terceros": {"X1": {"cif": "X1", "nombre": "Ana"}}})

    @staticmethod
    def ok(data, **more):
        return httpx2.Response(200, json={"status": "success", "data": data, **more})

    def client(self, cfg=CFG):
        return FNSClient(cfg, transport=self.transport(), sleep=lambda s: None)


def search(client, start: date, end: date, estado="Todas"):
    return client.call("reservations", {"filter": {"alojamiento_id": ALOJ, "estado": estado,
                                                   "start_date": str(start), "end_date": str(end)}})


def test_reservations_every_page_with_names():
    many = [booking(n) for n in range(1, 451)]
    many[0] = booking(1, "5", cancellation_date="2026-10-15 10:00:00")
    many[1] = booking(2, "8")
    fake = FakeMs2(many)
    got, rooms, guests = parse.reservations(search(fake.client(), TODAY - timedelta(days=9), date.today()))
    assert len(got) == len(rooms) == len(guests) == 450
    asked = [f for p, f in fake.new if p == ms2.ENDPOINTS["reservations"]]
    assert [f["offset"] for f in asked] == [0, 200, 400] and {f["tipo_fecha"] for f in asked} == {"creado"}
    assert [b["status"] for b in got[:3]] == ["Cancelada", "Estado 8", "Confirmada"] and got[0]["cancelled_at"]
    b, r = got[2], rooms[2]
    assert (b["localizador"], b["channel"], b["total_price"], b["holder_name"]) == ("900003", "Booking", 400, "Ana")
    assert b["checked_in_at"] == datetime(2026, 10, 18, 15, 2) and b["paid_at"] is None and b["no_show_count"] == 0
    assert (r["room_type"], r["offer"], r["room"], r["room_room_type"], r["nights"], r["guests"]) == \
        ("Doble", "Flexible", "204", "Suite", 2, 1)
    assert r["checked_in_at"] and r["checked_out_at"] is None


def test_each_search_by_state_and_after_today_by_stay():
    fake, today = FakeMs2(), date.today()
    client = fake.client()
    for estado in ("Todas", "canceladas", "modificadas", "activas"):
        assert search(client, today - timedelta(days=3), today, estado) is None
    search(client, today + timedelta(days=2), today + timedelta(days=9), "activas")
    asked = [(f["tipo_fecha"], f.get("condicion_especial")) for p, f in fake.new if p == ms2.ENDPOINTS["reservations"]]
    assert asked == [("creado", None), ("cancelado", None), ("modificado", None), ("creado", "activas"),
                     ("estancia", "activas")]
    fake.reservations = [booking(1, fecha_salida="2099-01-01")]
    assert bookings.active_bookings(CFG, client, today, 5, 40)[0]["name"] == "Ana Ruiz"


def test_accounting_and_master_data_every_page():
    fake = FakeMs2()
    client = fake.client()
    entries, lines, parties = parse.accounting(client.call("payments", {"filter": {
        "start_date": "2026-10-01", "end_date": "2026-10-20"}}), "payments")
    assert (len(entries), len(lines), len(parties)) == (1200, 2400, 1)
    assert [f["page"] for _, f in fake.new] == [1, 2, 3]
    assert len(parse.master(client.call("master", {"filter": {"listado": "empresas"}}))) == 1500
    rooms = parse.master(client.call("master", {"filter": {"listado": "habitaciones"}}))
    assert (rooms[0]["item_id"], rooms[0]["name"], rooms[0]["data"]["tipo_habitacion"]) == ("41", "204", 102)
    asked = len(fake.new)  # the client list has every guest's identity document: not read
    assert client.call("master", {"filter": {"listado": "clientes"}}) is None and len(fake.new) == asked


def test_what_the_new_services_refuse():
    def answers(status, body):
        return FNSClient(CFG, transport=httpx2.MockTransport(lambda r: httpx2.Response(status, json=body)),
                         sleep=lambda s: None, retries=0)

    with pytest.raises(FNSError, match="central_id es obligatorio"):
        search(answers(422, {"detail": [{"loc": ["body"], "msg": "central_id es obligatorio", "input": {}}]}), TODAY, TODAY)
    with pytest.raises(FNSError, match="no data field"):
        search(answers(200, {"status": "success"}), TODAY, TODAY)
    with pytest.raises(NoSuchMethod, match="zona"):
        search(answers(404, {"message": "no Route matched with those values"}), TODAY, TODAY)


@needs_db
def test_an_import_from_both_servers(owner):  # noqa: F811  (which deletes the hotel afterwards)
    fake = FakeMs2([booking(1), booking(2)])
    fake.aloj = OWNED
    cfg = dataclasses.replace(CFG, hotel_code="MS2", alojamiento_id=OWNED)
    result = Sync(cfg, fake.client(cfg), sleep=lambda s: None).run(owner, today=TODAY)
    assert result["status"] == "ok", [c for c in result["calls"] if not c.get("ok")]
    assert {p for p, _ in fake.new} == set(ms2.ENDPOINTS.values())
    assert {p for p, _ in fake.calls} == {p for n, p in ENDPOINTS.items() if n not in ms2.ENDPOINTS}
    assert not any("zona" in b.get("filter", b) for _, b in fake.calls)
    one = lambda sql: owner.execute(sql + " x JOIN pms.hotels h ON h.id = x.hotel_id WHERE h.code = 'MS2'").fetchone()[0]  # noqa: E731
    assert one("SELECT count(*) FROM pms.fns_reservations") == 2
    assert one("SELECT count(*) FROM pms.fns_accounting_entries") == 3600
    assert one("SELECT count(*) FROM pms.fns_revenue_daily") > 0
