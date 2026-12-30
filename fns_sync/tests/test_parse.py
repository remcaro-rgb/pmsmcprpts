"""Parsing FNS responses, including the PHP quirks, and the settings."""

import json
from datetime import date, datetime, time
from decimal import Decimal

import httpx2
import pytest

from fake_fns import FakeFNS
from fns_sync import parse, php_text
from fns_sync.client import FNSClient, FNSError
from fns_sync.config import Config
from fns_sync.sync import windows

ENV = {"FNS_USER": "u", "FNS_PASSWORD": "p", "FNS_CENTRAL_ID": "1765", "FNS_ALOJAMIENTO_ID": "7376"}


def test_values():
    assert parse.num("164.16") == Decimal("164.16") and parse.num(24) == 24 and parse.num("") is None
    assert parse.num("1,5") == Decimal("1.5") and parse.num("n/a") is None and parse.num(True) is None
    assert parse.integer("30") == 30 and parse.integer("2.5") is None
    assert parse.day("0000-00-00") is None and parse.day("15/07/2024") == date(2024, 7, 15)
    assert parse.stamp("0000-00-00 00:00:00") is None
    assert parse.stamp("2024-01-15T10:30:00") == datetime(2024, 1, 15, 10, 30)
    assert parse.clock("18:00:00") == time(18) and parse.text("  ") is None
    assert list(parse.items([])) == [] and dict(parse.items({" cc": 1})) == {"cc": 1}


def test_master_and_revenue():
    rows = parse.master({"th": {"22854": "Doble"}, " cc": [], "th_completo": {"1": {"id": 1, "nombre": "Doble"}}})
    assert rows == [{"kind": "th", "item_id": "22854", "name": "Doble", "data": None},
                    {"kind": "th_completo", "item_id": "1", "name": "Doble", "data": {"id": 1, "nombre": "Doble"}}]
    days = parse.revenue({"2025-01-01": {"num_hab_tot": "30", "ocupadas": 21, "precio_total_act": 1487.22,
                                         "adolescente": None, "fecha_mysql": "2025-01-01"},
                          "total": {"ocupadas": 84}})
    assert len(days) == 1 and days[0]["rooms_total"] == 30 and days[0]["room_revenue"] == Decimal("1487.22")
    assert days[0]["teens"] is None


def test_production():
    nested = {"22": {"5": {"3": 100, "total": 100}, "6": {"3": "50.5"}, "total": 150.5}, "total": {"total": 150.5}}
    assert parse.production(nested, date(2024, 9, 2), 22) == [
        {"prod_date": date(2024, 9, 2), "channel_id": "5", "segment_id": "3", "amount": Decimal(100)},
        {"prod_date": date(2024, 9, 2), "channel_id": "6", "segment_id": "3", "amount": Decimal("50.5")}]
    # Without the alojamiento level, or with fewer levels than asked for.
    assert parse.production({"5": {"3": 1}}, date(2024, 9, 2), 22)[0]["channel_id"] == "5"
    assert parse.production({"22": {"1": 1500.75, "total": 1}}, date(2024, 9, 2), 22)[0]["segment_id"] == "1"
    # What the live API returns: one level (channels), amounts in one-element lists.
    live = parse.production({"0": [101851], "3": [745393.11], "10": [6209215.0]}, date(2026, 10, 1), 8399)
    assert [(r["channel_id"], r["segment_id"], r["amount"]) for r in live] == [
        ("0", "", Decimal(101851)), ("10", "", Decimal("6209215.0")), ("3", "", Decimal("745393.11"))]
    assert parse.production_cc({"22": {"2024-09-15": {"1": 1250.5}}, "410": {"2024-09-15": {"10": 9}}}, 22) == [
        {"prod_date": date(2024, 9, 15), "cc_id": "1", "amount": Decimal("1250.5")}]


def test_accounting_and_reservations():
    entries, lines, parties = parse.accounting({"movimientos": {"RC_1": {
        "identificador": "RC_1", "fecha": "2024-01-15T10:30:00", "moneda_id": 1, "currency": "EUR",
        "debito": {"0": {"cuenta": "572", "importe": -150.75}}, "credito": {"0": {"cuenta": "430", "importe": 150.75}}}},
        "terceros": {"X": {"cif": "X", "nombre": "John"}}}, "payments")
    assert entries[0]["entry_id"] == "RC_1" and [ln["side"] for ln in lines] == ["debit", "credit"]
    assert parties == [{"tax_id": "X", "name": "John", "full_name": None, "document_type": None, "address": None,
                        "city": None, "email": None, "country_iso": None, "province": None, "country": None,
                        "country_id": None}]
    assert parse.accounting({"movimientos": [], "terceros": []}, "invoices") == ([], [], [])

    bookings, rooms, guests = parse.reservations([{"info": {"localizador": "123", "estado": "Confirmada",
                                                            "cancellation_date": "0000-00-00 00:00:00",
                                                            "total_price": "164.16"},
                                                   "inhouse": {"Check In": {"valor": "Realizado",
                                                                            "updated_at": "2025-10-07 13:25:15"}},
                                                   "details": {"9": {"detail": {"tipo_habitacion_id": "22531", "noches": "7"}}}}])
    assert bookings[0]["cancelled_at"] is None and bookings[0]["total_price"] == Decimal("164.16")
    assert bookings[0]["checked_in_at"] == datetime(2025, 10, 7, 13, 25, 15)
    assert rooms[0]["room_type_id"] == "22531" and rooms[0]["nights"] == 7
    assert rooms[0]["room"] is None and rooms[0]["guests"] is None and guests == []  # no room assigned yet


def test_reservation_rooms_and_guests():
    # The shape the live API answers with verDetalles and verHuespedes (values made up).
    _, rooms, guests = parse.reservations({"6021099": {
        "info": {"localizador": "BDC-1", "estado": "Confirmada", "fecha_entrada": "2026-11-19",
                 "fecha_salida": "2026-11-21"},
        "details": {"12973126": {
            "detail": {"reservation_id": "6021099", "tipo_habitacion_id": "29911", "occupancy": "2",
                       "habitacion_id": "19206", "habitacion_nombre": "307", "habitacion_codigo": "",
                       "habitacion_th_nombre": "Junior Suite", "fecha_entrada": "2026-11-19",
                       "fecha_salida": "2026-11-21", "noches": "2", "status": "4"},
            "huespedes": {"numero": 2, "listado": {
                "18415112": {"id": "18415112", "detail_id": "12973126", "cliente_id": "77", "nombre": "Ana",
                             "primerapellido": "Gómez", "segundoapellido": "", "sexo": "F", "edad": "63",
                             "fechanacimiento": "1963-02-01", "nacionalidad": "226", "pais": "",
                             "ciudad": "Bogotá", "email": "ana@example.com", "telefono": "300",
                             "tipodocumento": "PAP", "cif": "X123", "direccion": "Calle 1"},
                "18415113": {"id": "18415113", "nombre": "Luis", "primerapellido": "Pérez", "edad": ""}}}}}}})
    assert rooms[0]["room"] == "307" and rooms[0]["room_id"] == "19206" and rooms[0]["room_code"] is None
    assert rooms[0]["guests"] == 2
    assert [(g["detail_id"], g["name"], g["surname"]) for g in guests] == [
        ("12973126", "Ana", "Gómez"), ("12973126", "Luis", "Pérez")]
    ana = guests[0]
    assert (ana["age"], ana["birth_date"], ana["sex"], ana["nationality_id"], ana["city"], ana["client_id"]) == (
        63, date(1963, 2, 1), "F", "226", "Bogotá", "77")
    assert "cif" not in ana and "address" not in ana  # no identity document numbers or addresses
    assert guests[1]["age"] is None

    avail, rates = parse.availability({"dayAvailabilityRoomType": [{"roomType": 1, "availability": 5,
                                       "date": "2025-11-09", "rates": [{"rate_id": 0, "prices": [],
                                                                        "restrictions": {"closerate": 1}}]}]})
    assert avail[0]["available"] == 5 and rates[0]["occupancy"] == 0 and rates[0]["closed"] is True
    # The real API's spelling.
    assert parse.availability({"dayAvailibityRoomType": [{"roomType": 1, "date": "2025-11-09"}]})[0]


def test_windows():
    w = list(windows(date(2026, 1, 1), date(2026, 3, 1)))
    assert w[0] == (date(2026, 1, 1), date(2026, 1, 30)) and w[-1][1] == date(2026, 3, 1)
    assert all((b - a).days < 30 for a, b in w)
    assert list(windows(date(2026, 1, 2), date(2026, 1, 1))) == []


def test_settings():
    cfg = Config.from_env({**ENV, "FNS_PASSWORD": "s3cr3t-value"})
    assert (cfg.central_id, cfg.alojamiento_id, cfg.hotel_name, cfg.hotel_code) == (1765, 7376, "Fragata", "FRA")
    assert "s3cr3t" not in repr(cfg)  # never in logs
    with pytest.raises(ValueError, match="FNS_PASSWORD"):
        Config.from_env({**ENV, "FNS_PASSWORD": ""})
    with pytest.raises(ValueError, match="whole number"):
        Config.from_env({**ENV, "FNS_ALOJAMIENTO_ID": "abc"})
    with pytest.raises(ValueError, match="time zone"):
        Config.from_env({**ENV, "FNS_TIMEZONE": "Mars/Base"})
    assert Config.from_env({**ENV, "FNS_SYNC_TIME": "04:30", "FNS_CURRENCY": "cop"}).currency == "COP"


def test_answers_that_mean_no_data():
    import httpx2

    from fns_sync.client import AuthError, FNSClient, MissingRate, RangeTooLong
    answers = {"/v1/reservas/bloqueos.php": (403, {"@attributes": {"error_code": "1"},
                                                  "error": "No se han encontrado bloqueos"}),
               "/v1/ventas/produccion.php": (422, {"mensaje": "No existe tipo de cambio en la fecha: 2026-10-22 "
                                                              "para la moneda con id: 10"}),
               "/v1/ventas/revenue.php": (403, {"mensaje": "Los datos de acceso no son válidos"}),
               "/v1/disponibilidad/consulta.php": (403, {"error": "El rango de fechas no puede ser superior "
                                                                  "a 30 días"})}
    transport = httpx2.MockTransport(lambda r: httpx2.Response(answers[r.url.path][0], json=answers[r.url.path][1]))
    client = FNSClient(Config.from_env(ENV), transport=transport, retries=0)
    assert client.call("blocks", {}) is None
    with pytest.raises(MissingRate):
        client.call("production", {})
    with pytest.raises(AuthError):
        client.call("revenue", {})
    with pytest.raises(RangeTooLong):  # a 403 that isn't about access
        client.call("availability", {})


def test_daemon_waits_for_the_database(monkeypatch, caplog):
    import psycopg

    from fns_sync import __main__ as cli

    calls = []

    def connect(cfg):
        calls.append(1)
        if len(calls) == 1:
            raise psycopg.OperationalError("failed to resolve host 'db'")
        raise KeyboardInterrupt  # ends the test once the daemon tries again

    monkeypatch.setattr(cli, "_connect", connect)
    monkeypatch.setattr(cli, "DB_RETRY_SECONDS", 0)
    with pytest.raises(KeyboardInterrupt):
        cli.daemon(Config.from_env({"FNS_DATABASE_URL": "postgresql://db/pms"}, require_hotel=False))
    assert len(calls) == 2 and "database not reachable" in caplog.text


def test_pos_tickets():
    # The production report for fuente gastro, grouped by day, outlet, ticket, user, cost centre and
    # sub centre, as the live API answers (the tip cost centre has no sub centre: a one-element list).
    rows = parse.pos_tickets({"2026-11-27": {"19": {
        "75808": {"132": {"314": {"23": 166666.666667, "24": 1000}, "365": [16667]}},
        "75815": {"140": {"314": {"23": "75981.074075"}}}}}})
    assert [(r["ticket_id"], r["user_id"], r["cc_id"], r["subcc_id"], r["amount"]) for r in rows] == [
        ("75808", "132", "314", "23", Decimal("166666.666667")), ("75808", "132", "314", "24", Decimal(1000)),
        ("75808", "132", "365", "", Decimal(16667)), ("75815", "140", "314", "23", Decimal("75981.074075"))]
    assert rows[0]["sale_date"] == date(2026, 11, 27) and rows[0]["pos_id"] == "19"
    assert parse.pos_tickets([]) == [] and parse.pos_tickets({"2026-11-27": []}) == []


def test_every_field_of_payments_and_bookings():
    # A Gastro payment: the outlet, the invoice it settles (nested) and the extra references.
    entries, lines, parties = parse.accounting({"movimientos": {"GC_75808_1": {
        "identificador": "GC_75808_1", "auxiliar_operativo": "G75808", "origen": "gastro", "fuente": "cobros",
        "fecha": "2026-11-27", "fp_codigo": "VISA", "punto_de_venta_id": None, "adicionales": {"aux1": "4364"},
        "factura": {"factura_id": "6039110", "codigo": "POSR19841", "tipo_factura": "nacional", "fecha": "2026-11-27",
                    "fecha_vencimiento": "0000-00-00", "concepto": "Tiquet Restaurante 75808"},
        "credito": [{"cuenta": "13050502", "importe": "180000.00", "subcc": "23", "cc_codigo": "0202",
                     "tipocuenta": "Interno", "cobro_rel_id": "88"}]}},
        "terceros": {"X": {"cif": "X", "nombre": "Ana", "provincia": "ANTIOQUIA", "pais_nombre": "Colombia",
                           "pais_id": "49"}}}, "payments")
    e = entries[0]
    assert (e["invoice_code"], e["invoice_id"], e["invoice_concept"], e["invoice_date"], e["invoice_due"]) == (
        "POSR19841", "6039110", "Tiquet Restaurante 75808", date(2026, 11, 27), None)
    assert (e["source"], e["extra"], e["pos_id"]) == ("cobros", {"aux1": "4364"}, None)
    assert (lines[0]["subcc_id"], lines[0]["cc_code"], lines[0]["account_type"], lines[0]["related_payment_id"]) == (
        "23", "0202", "Interno", "88")
    assert (parties[0]["province"], parties[0]["country"], parties[0]["country_id"]) == ("ANTIOQUIA", "Colombia", "49")

    # A booking for a company, with the room's names, note, children, amount and check-in.
    bookings, rooms, _ = parse.reservations({"1": {
        "info": {"localizador": "L1", "estado": "Confirmada", "grupal": "1", "pasante": "0",
                 "solicitado_por": "Juan Ayala", "created_by": "3639", "numero_noshow": "1"},
        "importes": {"habitaciones": "9095000"},
        "titular": {"cliente_id": "164845173", "nombre": "Ana", "nombrecompleto": "STUDIOSUS 2026",
                    "nacionalidad": "49", "sexo": "F", "fechanacimiento": "1980-05-02", "ciudad": "Medellín",
                    "provincia": "ANTIOQUIA", "observaciones": "VIP", "motivo_id": "18",
                    "cif": "DOC-123", "direccion": "Calle 1", "cp": "050001"},
        "empresa": {"empresa_id": "1763", "nombre": "Studiosus", "codigo": "063", "cif": "900123", "tipo": "Agencia",
                    "email": "res@studiosus.example", "ciudad": "Múnich"},
        "details": {"9": {"detail": {"th_nombre": "Luxury premium twin", "habitacion_th_id": "29911",
                                     "habitacion_th_nombre": "Junior Suite PMR", "oferta_nombre": "MAYORISTA",
                                     "regimen_nombre": {"nombre": "Alojamiento y desayuno", "regimen_id": "2"},
                                     "client_comentary": "2 Adultos", "noshow": "0", "cerrado": "1", "status": "4",
                                     "bloque_id": "0", "cuenta_id": "38", "detail_ch_id": "1",
                                     "desglosePrecioDiario": {"2026-11-20": "450000"}},
                          "ninos": {"7": {"cantidad": "1", "precio": "20000.00"}},
                          "importes": {"total": "535000.00"},
                          "inhouse": {"Check In": {"valor": "Realizado", "updated_at": "2026-11-20 15:02:00"}},
                          "limpieza": []}}}})
    b = bookings[0]
    assert (b["company"], b["company_id"], b["company_tax_id"], b["company_type"]) == ("Studiosus", "1763", "900123", "Agencia")
    assert (b["group_booking"], b["walk_in"], b["requested_by"], b["created_by"], b["no_show_count"]) == (
        True, False, "Juan Ayala", "3639", 1)
    assert (b["holder_full_name"], b["holder_nationality_id"], b["holder_birth_date"], b["holder_notes"]) == (
        "STUDIOSUS 2026", "49", date(1980, 5, 2), "VIP")
    assert b["amount_rooms"] == Decimal("9095000")
    assert not {"DOC-123", "Calle 1", "050001"} & {str(v) for v in b.values()}  # no identity document or address
    r = rooms[0]
    assert (r["room_type"], r["room_room_type"], r["offer"], r["meal_plan"], r["comment"]) == (
        "Luxury premium twin", "Junior Suite PMR", "MAYORISTA", "Alojamiento y desayuno", "2 Adultos")
    assert (r["no_show"], r["closed"], r["status_code"], r["children"], r["children_price"], r["total"]) == (
        False, True, "4", 1, Decimal("20000.00"), Decimal("535000.00"))
    assert r["checked_in_at"] == datetime(2026, 11, 20, 15, 2) and r["checked_out_at"] is None
    assert r["daily_prices"] == {"2026-11-20": "450000"} and r["cleaning"] is None
    assert parse.revenue({"2026-11-25": {"fecha_mysql": "2026-11-25", "nodisponibles": "54", "pax_sinprecio": "2"}})[0][
        "rooms_unavailable"] == 54


def test_pos_lines_per_ticket():
    # ventas/pos.php with tipo 1, as the live API answers: "cuenta" is the ticket; valor includes the
    # tax and impuesto is the rate.
    rows = parse.pos([
        {"alojamiento_id": "9221", "punto_de_venta_id": "19", "fecha": "2025-07-01", "cuenta": "49419",
         "receta_id": "2355", "codigo": "01-OPNI-UND", "cantidad": "1", "nombre": "TICKETERA EMPLEADOS ",
         "valor": "9299.88", "impuesto": "0.00", "costo": "0.00"},
        {"alojamiento_id": "9221", "punto_de_venta_id": "19", "fecha": "2025-07-01", "cuenta": "49420",
         "receta_id": "2355", "codigo": "01-OPNI-UND", "cantidad": "1", "nombre": "TICKETERA EMPLEADOS ",
         "valor": "9299.88", "impuesto": "0.00", "costo": "0.00"},
        {"alojamiento_id": "9221", "punto_de_venta_id": "19", "fecha": "2026-11-27", "cuenta": "75808",
         "receta_id": "2518", "codigo": "01-OPNI-UND", "cantidad": "3", "nombre": "DESAYUNO BUFFET",
         "valor": "180000.00", "impuesto": "8.00", "costo": "0.00"}])
    assert [(r["ticket_id"], r["name"], r["quantity"], r["value"]) for r in rows] == [
        ("49419", "TICKETERA EMPLEADOS", 1, Decimal("9299.88")), ("49420", "TICKETERA EMPLEADOS", 1, Decimal("9299.88")),
        ("75808", "DESAYUNO BUFFET", 3, Decimal("180000.00"))]
    assert (rows[2]["tax_rate"], rows[2]["tax"]) == (Decimal("8.00"), Decimal("13333.33"))  # 180000 - 180000 / 1.08
    assert (rows[0]["tax_rate"], rows[0]["tax"]) == (Decimal("0.00"), 0)
    # Without tipo 1 (no "cuenta") the lines are per day: ticket ''.
    assert parse.pos([{"punto_de_venta_id": "1", "fecha": "2026-01-01", "receta_id": "5", "valor": "1"}])[0]["ticket_id"] == ""


def print_r(v, pad=""):
    """What PHP's print_r writes."""
    if not isinstance(v, (dict, list)):
        return "" if v is None else str(v)
    pairs = v.items() if isinstance(v, dict) else enumerate(v)
    return f"Array\n{pad}(\n" + "".join(f"{pad}    [{k}] => {print_r(x, pad + ' ' * 8)}\n" for k, x in pairs) + f"{pad})\n"


def test_revenue_sent_as_php_text():
    """Some hotels get their revenue as print_r text instead of JSON (Park10, 2026-12-29)."""
    fake = FakeFNS(1, date(2026, 10, 20))
    real = fake.v1_ventas_revenue({"start_date": "2026-09-01", "end_date": "2026-09-30"}, {})
    whole = f"<pre>{print_r(real)}</pre>"

    def rows(text):
        client = FNSClient(Config(user="u", password="p", central_id=1, alojamiento_id=1, hotel_code="X", hotel_name="X", pause=0),
                           transport=httpx2.MockTransport(lambda r: httpx2.Response(200, text=text)), sleep=lambda s: None)
        return parse.revenue(client.call("revenue", {"filter": {}}))

    expected = parse.revenue(real)
    assert len(expected) == 30 and rows(whole) == expected and rows(print_r(real)) == expected
    assert rows(whole + json.dumps(real)) == expected  # the trace, then the answer
    # Cut or mixed with something else: an error, never part of the days.
    for broken in (whole[: len(whole) // 2], whole[:-20], whole + whole, whole + "<b>Fatal error</b>"):
        with pytest.raises(FNSError, match="not JSON"):
            rows(broken)


def test_php_text_values():
    data = {"a": "x => [1]", "lista": [{"id": "7"}, {"id": "8"}], "nota": "dos\nlineas", "vacio": "", "nada": {}}
    assert php_text.read(print_r(data)) == {**data, "nada": []}
    assert php_text.read('{"a": 1}') is None and php_text.read("<pre>Warning</pre>") is None
