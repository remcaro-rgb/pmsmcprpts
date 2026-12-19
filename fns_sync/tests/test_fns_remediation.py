"""Regression tests for fns_sync security and performance remediations (SEC-06, SEC-09, SEC-14, PERF-08)."""

import io
import json
from datetime import date, datetime, time, timedelta
from zoneinfo import ZoneInfo

import httpx2
import pytest

from fns_sync import __main__ as cli
from fns_sync import bookings, runlog, secret
from fns_sync.client import AuthError, FNSClient
from fns_sync.config import Config

BOGOTA = ZoneInfo("America/Bogota")
SECRET_32 = "k" * 32


def test_client_omits_raw_pii_on_2xx_and_redacts_errors():
    guest_payload = {
        "reservas": [{
            "localizador": "LOC1",
            "cliente": {"nombre": "Ana", "apellidos": "Perez", "email": "ana@example.com", "telefono": "+34 600 123 456"},
        }]
    }
    err_payload = {"error": "Bad request for ana@example.com", "email": "ana@example.com", "dni": "12345678X"}

    def handler(req: httpx2.Request) -> httpx2.Response:
        if req.url.path.endswith("listado.php"):
            return httpx2.Response(200, json=guest_payload)
        return httpx2.Response(403, json=err_payload)

    cfg = Config(user="u", password="p", central_id=1, alojamiento_id=1)
    client = FNSClient(cfg, transport=httpx2.MockTransport(handler), retries=0, sleep=lambda _s: None)
    try:
        res = client.call("reservations", {"filter": {"alojamiento_id": 1}})
        assert res == guest_payload
        assert "ana@example.com" not in client.last["output"]
        assert "600 123 456" not in client.last["output"]
        assert "body omitted" in client.last["output"]

        with pytest.raises(AuthError):
            client.call("master", {"filter": {"alojamiento_id": 1}})
        assert "ana@example.com" not in client.last["output"]
        assert "12345678X" not in client.last["output"]
        assert "[REDACTED]" in client.last["output"]
    finally:
        client.close()


def test_runlog_redact_pii_scrubs_json_and_text():
    raw_json = json.dumps({"email": "guest@example.com", "telefono": "+57 300 111 2222", "ok": True})
    cleaned = runlog.redact_pii(raw_json)
    assert "guest@example.com" not in cleaned
    assert "300 111 2222" not in cleaned
    assert '"ok":true' in cleaned

    free_text = "Contact guest@example.com or +57 300 111 2222 for details"
    cleaned_text = runlog.redact_pii(free_text)
    assert "guest@example.com" not in cleaned_text
    assert "300 111 2222" not in cleaned_text


def test_bookings_csv_neutralizes_formula_injection():
    buf = io.StringIO()
    bookings.write_csv(
        [{
            "hotel": "FRA",
            "name": "=CMD|' /C calc'!A0",
            "booking_number": "+1234",
            "check_in": date(2026, 10, 20),
            "email": "@evil.example",
        }],
        buf,
    )
    lines = buf.getvalue().splitlines()
    assert lines[1].startswith("FRA,'=CMD")
    assert ",'+1234," in lines[1]
    assert ",'@evil.example" in lines[1]


def test_secret_enforces_min_key_length_on_encrypt():
    with pytest.raises(ValueError, match="at least 32"):
        secret.encrypt("pw", "short-key")
    token = secret.encrypt("pw", SECRET_32)
    assert secret.decrypt(token, SECRET_32) == "pw"


def test_config_wires_fns_pause_and_due_backs_off_repeated_failures():
    cfg = Config.from_env({"FNS_PAUSE": "2.5"}, require_hotel=False)
    assert cfg.pause == 2.5

    row = {"id": 1, "alojamiento_id": 1, "central_id": 1, "pms_id": None, "code": "FRA", "name": "Fragata",
           "city": "", "country": "", "timezone": "America/Bogota", "moneda_id": None, "currency": None,
           "sync_time": time(3, 0), "backfill_days": 35, "fns_user": None, "fns_password": None, "enabled": True,
           "run_requested_at": None, "hotel_id": 1}
    started = datetime(2026, 10, 21, 3, 0, tzinfo=BOGOTA)
    times = {
        "started": started,
        "finished": started + timedelta(minutes=1),
        "status": "failed",
        "last_ok": started - timedelta(days=1),
        "consecutive_failures": 3,
    }
    # 3 consecutive failures -> 60m * 2^(3-1) = 240m backoff (4 hours).
    assert cli.due(cfg, row, times, False, started + timedelta(minutes=90)) is None
    assert cli.due(cfg, row, times, False, started + timedelta(minutes=242)) == "daily import"
    # Manual "Import now" still bypasses backoff.
    asked = {**row, "run_requested_at": started + timedelta(minutes=10)}
    assert cli.due(cfg, asked, times, False, started + timedelta(minutes=11)) == "requested in the Admin page"
