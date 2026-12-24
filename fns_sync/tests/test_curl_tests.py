"""scripts/fns_curl_tests.sh against the stand-in API: it sends exactly what a daily import sends,
and its results file has neither the password nor guest data."""

import json
import os
import subprocess
import threading
from datetime import date
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest import mock

import httpx2
import pytest

from fake_fns import FakeFNS
from fns_sync import sync as sync_module
from fns_sync.client import ENDPOINTS, FNSClient
from fns_sync.config import Config
from fns_sync.sync import HISTORY_STEPS, Sync

SCRIPT = Path(__file__).parents[2] / "scripts" / "fns_curl_tests.sh"
TODAY = date(2026, 10, 20)
ALOJ = 987_656
# Characters .env files and curl settings give a meaning to.
USER, PASSWORD = "fns-user", 'se"cr\\et $x'


class Fake(FakeFNS):
    blank_central_refused = False

    def handle(self, request):
        body = json.loads(request.content)
        if self.blank_central_refused and body.get("filter", body).get("central_id") == "":
            return httpx2.Response(403, json={"mensaje": "Los datos de acceso no son válidos"})
        return super().handle(request)


@pytest.fixture
def fake(monkeypatch):
    monkeypatch.setattr("fake_fns.USER", USER)
    monkeypatch.setattr("fake_fns.PASSWORD", PASSWORD)
    api = Fake(ALOJ, TODAY)

    class Handler(BaseHTTPRequestHandler):
        def do_POST(self):
            content = self.rfile.read(int(self.headers["Content-Length"]))
            answer = api.handle(httpx2.Request("POST", f"http://fns{self.path}", content=content,
                                               headers={"authorization": self.headers.get("Authorization", "")}))
            self.send_response(answer.status_code)
            self.send_header("Content-Length", str(len(answer.content)))
            self.end_headers()
            self.wfile.write(answer.content)

        def log_message(self, *args):
            pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    api.url = f"http://127.0.0.1:{server.server_port}"
    yield api
    server.shutdown()
    server.server_close()


def run(fake, folder, *args, password=f"'{PASSWORD}'", **settings):
    env = {k: v for k, v in os.environ.items() if not k.startswith("FNS_") and k.lower() not in ("http_proxy", "all_proxy")}
    values = {"FNS_USER": USER, "FNS_ALOJAMIENTO_ID": ALOJ, "FNS_BASE_URL": fake.url, "FNS_PAUSE": 0, **settings}
    (folder / ".env").write_text("".join(f"{k}={v}  # a comment\n" for k, v in values.items())
                                 + f"FNS_PASSWORD={password}\n", encoding="utf-8")
    done = subprocess.run([SCRIPT, "--date", TODAY.isoformat(), *args], cwd=folder, env=env, capture_output=True,
                          text=True, timeout=120)
    files = list(folder.glob("fns-curl-tests-*.txt"))
    return done, files[0].read_text(encoding="utf-8") if files else ""


def sent(calls):
    return sorted((path, json.dumps(body, sort_keys=True)) for path, body in calls)


def daily_import(fake, **settings) -> list:
    """What the importer sends on a night with its history loaded (the database is left out)."""
    api = Fake(ALOJ, TODAY)
    cfg = Config(user=USER, password=PASSWORD, alojamiento_id=ALOJ, pause=0, **settings)
    s = Sync(cfg, FNSClient(cfg, transport=api.transport(), sleep=lambda _: None), sleep=lambda _: None)
    with mock.patch.object(sync_module, "store") as store:
        store.loaded_steps.return_value = set(HISTORY_STEPS)
        store.hotel_currency.return_value = (cfg.moneda_id or 1, "EUR")
        store.save.return_value = 0
        s.run(mock.MagicMock(), today=TODAY)
    return api.calls


@pytest.mark.parametrize("config, env", [
    ({"central_id": 4274, "moneda_id": 3}, {"FNS_CENTRAL_ID": 4274, "FNS_MONEDA_ID": 3}),
    ({"central_id": 4274, "pms_id": 0, "moneda_id": 2}, {"FNS_CENTRAL_ID": 4274, "FNS_PMS_ID": 0, "FNS_MONEDA_ID": 2}),
    ({"central_id": 0, "pms_id": 77}, {"FNS_PMS_ID": 77}),  # the currency comes from the accounting
])
def test_all_sends_what_the_daily_import_sends(fake, tmp_path, config, env):
    done, results = run(fake, tmp_path, "--all", **env)
    assert done.returncode == 0, done.stdout + done.stderr
    assert sent(fake.calls) == sent(daily_import(fake, **config))
    assert f"{len(fake.calls)} calls, none failed." in results


def test_every_method_once(fake, tmp_path):
    done, results = run(fake, tmp_path, FNS_CENTRAL_ID=4274, FNS_MONEDA_ID=3)
    assert done.returncode == 0, done.stdout + done.stderr
    assert len(fake.calls) == len(ENDPOINTS) == 14
    assert {path for path, _ in fake.calls} == set(ENDPOINTS.values())
    assert results.count("curl -sS -X POST") == 14
    assert PASSWORD not in results + done.stderr
    assert not any(guest in results for guest in ("Prieto", "Rodr", "John Doe", "example.com"))


def test_a_command_from_the_file_runs_by_hand(fake, tmp_path):
    _, results = run(fake, tmp_path, "revenue")
    command = next(line for line in results.splitlines() if line.startswith("curl "))
    env = {**os.environ, "FNS_USER": USER, "FNS_PASSWORD": PASSWORD, "no_proxy": "127.0.0.1"}
    by_hand = subprocess.run(["bash", "-c", command], env=env, capture_output=True, text=True, timeout=30)
    assert "2026-10-13" in json.loads(by_hand.stdout)
    assert fake.calls[0] == fake.calls[1]


def test_print_calls_nothing(fake, tmp_path):
    done, results = run(fake, tmp_path, "--print", "--all")
    assert done.returncode == 0 and not fake.calls
    assert "commands, none run." in results


def test_failures_and_what_the_import_can_go_on_without(fake, tmp_path):
    fake.limits = {"/v1/ventas/pos.php": 1}  # too long: the import asks again in parts, not a failure
    answers = {"/v1/ventas/revenue.php": httpx2.Response(500, text="<h1>Down</h1>"),
               "/v1/contabilidad/cobros.php": httpx2.Response(200, text='{"nombre": "Jorge Prieto'),
               "/v1/reservas/bloqueos.php": httpx2.Response(403, json={"error": "PMS not allowed"})}
    handle = fake.handle
    fake.handle = lambda request: answers.get(request.url.path) or handle(request)
    done, results = run(fake, tmp_path)
    assert done.returncode == 1
    assert "14 calls, 2 failed." in results
    assert "-> ERROR  HTTP 500" in results and "<h1>Down</h1>" in results
    assert "incomplete JSON" in results and "Prieto" not in results
    assert "-> DENIED (optional)  HTTP 403" in results
    assert "-> TOO LONG  HTTP 422" in results


GUESTS = {  # method: (path, an answer with a guest in it, what the results show of it)
    "pos": ("/v1/ventas/pos.php", '{"nombre": "Jorge Prieto", "email": "jorge@example.com", "tel', "incomplete JSON"),
    "revenue": ("/v1/ventas/revenue.php", '{"cliente": {"nombre": "Jorge Prieto", "email": "jorge@example.com"}}',
                "{cliente} -> {nombre, email}"),
    "payments": ("/v1/contabilidad/cobros.php", '[{"nombre": "Jorge Prieto"}]', "[1 x {nombre} -> str]"),
    "invoices": ("/v1/contabilidad/facturacion.php", '{"error": {"nombre": "Jorge Prieto"}}', "{error} -> {nombre}"),
    "reservations": ("/v1/reservas/listado.php",
                     '{"mensaje": "Reserva de jorge@example.com (+34 984 200 328) el 2026-10-13"}',
                     "Reserva de [REDACTED] ([REDACTED]) el 2026-10-13"),
    "production": ("/v1/ventas/produccion.php", "<p>jorge@example.com, 984 200 328</p>", "<p>[REDACTED], [REDACTED]</p>"),
}


@pytest.mark.parametrize("status", [200, 403, 422, 500])
def test_guest_data_never_reaches_the_results(fake, tmp_path, status):
    answers = {path: answer for path, answer, _ in GUESTS.values()}
    fake.handle = lambda request: httpx2.Response(status, text=answers[request.url.path])
    done, results = run(fake, tmp_path, *GUESTS)
    assert results.count(f"HTTP {status}") == len(GUESTS)
    assert not [shown for _, _, shown in GUESTS.values() if shown not in results], results
    assert not any(guest in results + done.stdout + done.stderr for guest in ("Prieto", "jorge@", "984 200"))


@pytest.mark.parametrize("line", [
    "'{0}'", "'{0}' # the account's \"password\"", '"{1}"', '"{1}"  # the "password"', "{0}", "{0}  # password", "  '{0}'  ",
])
def test_password_is_read_as_docker_compose_reads_it(fake, tmp_path, line):
    escaped = PASSWORD.replace("\\", "\\\\").replace('"', '\\"').replace("$", "\\$")
    done, _ = run(fake, tmp_path, "pos", password=line.format(PASSWORD, escaped))
    assert done.returncode == 0, done.stdout + done.stderr


def test_wrong_account_is_denied(fake, tmp_path, monkeypatch):
    monkeypatch.setattr("fake_fns.PASSWORD", "changed")
    done, results = run(fake, tmp_path, "pos", FNS_CENTRAL_ID=4274)
    assert done.returncode == 1 and "-> DENIED  HTTP 403" in results


def test_blank_central_is_left_out_when_the_account_refuses_it(fake, tmp_path):
    fake.blank_central_refused = True
    done, results = run(fake, tmp_path, "master", "revenue", FNS_CENTRAL_ID=4274)
    assert done.returncode == 0, results
    assert [body["filter"].get("central_id") for _, body in fake.calls] == [None, None]
    assert "3 calls, none failed." in results  # the refused one, again without it, and the next one


def test_settings_missing(fake, tmp_path):
    done, results = run(fake, tmp_path, FNS_ALOJAMIENTO_ID="")
    assert done.returncode == 2 and "FNS_ALOJAMIENTO_ID" in done.stderr and not results
