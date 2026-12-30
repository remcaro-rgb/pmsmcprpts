"""HTTP client for the FNSrooms PMS API (https://ms.fnsmanager.com/api-doc/pms/).

Every method is a POST with a JSON body (usually {"filter": {...}}) and HTTP Basic credentials."""

import json
import re
import time
from typing import Any

import httpx2

from . import ms2, php_text
from .config import Config
from .runlog import redact_pii

ENDPOINTS = {
    "master": "/v1/maestros/alojamiento.php",
    "exchange": "/v1/maestros/cambio.php",
    "production": "/v1/ventas/produccion.php",
    "pos_tickets": "/v1/ventas/produccion.php",
    "production_cc": "/v1/ventas/produccion_cc.php",
    "sales_reservations": "/v1/custom/ventas1.php",
    "pos": "/v1/ventas/pos.php",
    "revenue": "/v1/ventas/revenue.php",
    "payments": "/v1/contabilidad/cobros.php",
    "invoices": "/v1/contabilidad/facturacion.php",
    "accounting_production": "/v1/contabilidad/produccion.php",
    "reservations": "/v1/reservas/listado.php",
    "blocks": "/v1/reservas/bloqueos.php",
    "availability": "/v1/disponibilidad/consulta.php",
}


class FNSError(Exception):
    def __init__(self, message: str, status: int | None = None):
        super().__init__(message)
        self.status = status


class AuthError(FNSError):
    """Wrong credentials, or the account may not read this hotel: stop the run."""


class NoSuchMethod(AuthError):
    """The web service URL has no such method (a wrong address, not "no data"): stop the run."""


class Unreachable(FNSError):
    """The API didn't answer (timeouts, refused or dropped connections) after the retries."""


class TooSlow(FNSError):
    """The API accepted the request but didn't finish the answer in time (e.g. a long date range)."""


class RangeTooLong(FNSError):
    """The API refuses the date range as too long (disponibilidad says so with a 403)."""


class MissingRate(FNSError):
    """FNS has no exchange rate for the requested currency on a date (usually the latest days)."""


# Answers that mean "nothing to return" whatever their status (bloqueos.php says it with a 403).
NO_DATA = re.compile(r"no se (han )?encontrad|sin (datos|resultados)|no hay (datos|resultados|registros)", re.I)
# A 404 for the address itself, from the web server or gateway: never "no data", which would empty the
# days being refreshed.
NO_METHOD = re.compile(r'no route matched|<title>\s*404|"detail"\s*:\s*"not found"', re.I)
MISSING_RATE = re.compile(r"no existe tipo de cambio", re.I)
RANGE_TOO_LONG = re.compile(r"rango de fechas no puede|superior a \d+ d[ií]as|period not valid", re.I)
SAFE_KEY_RE = re.compile(r"[A-Za-z_@ ]{1,30}")


def _without_blank_central(body: dict[str, Any]) -> dict[str, Any]:
    out = {k: v for k, v in body.items() if not (k == "central_id" and v == "")}
    if isinstance(body.get("filter"), dict):
        out["filter"] = _without_blank_central(body["filter"])
    return out


def _message(payload: Any, fallback: str) -> str:
    if isinstance(payload, dict):
        for key in ("mensaje", "error", "message"):
            if payload.get(key):
                return str(payload[key])
        detail = payload.get("detail")  # the new web services
        if isinstance(detail, list):
            detail = "; ".join(sorted({str(d["msg"]) for d in detail if isinstance(d, dict) and d.get("msg")}))
        if detail:
            return str(detail)
    return fallback


def _summarize_response(payload: Any, nbytes: int) -> str:
    """Compact structural summary of a successful response without raw guest values."""
    if isinstance(payload, dict):
        keys = list(payload)
        named = all(SAFE_KEY_RE.fullmatch(str(k)) for k in keys[:20])
        desc = f"keys={','.join(map(str, keys[:10]))}" if named else f"{len(keys)} entries"
        return f"body omitted ({nbytes:,} bytes, dict: {desc})"
    if isinstance(payload, list):
        return f"body omitted ({nbytes:,} bytes, list: {len(payload)} items)"
    return f"body omitted ({nbytes:,} bytes)"


class FNSClient:
    def __init__(self, config: Config, transport: httpx2.BaseTransport | None = None,
                 retries: int = 2, sleep=time.sleep):
        self.config = config
        self.retries = retries
        self.sleep = sleep
        self.last: dict[str, str] = {}
        self.names: dict[str, dict] = {}  # ms2.call
        self.no_blank_central = False  # this account refuses central_id ""
        self.http = httpx2.Client(base_url=config.base_url, auth=(config.user, config.password),
                                  timeout=httpx2.Timeout(300, connect=20), transport=transport,
                                  headers={"Accept": "application/json"})

    def close(self) -> None:
        self.http.close()

    def url(self, name: str) -> str:
        """The address of a method for this hotel: in the new web services when it uses them and they have it."""
        if self.config.new_url and name in ms2.ENDPOINTS:
            return self.config.new_url + ms2.ENDPOINTS[name]
        return self.config.base_url + ENDPOINTS[name]

    def curl(self, url: str, body: dict[str, Any]) -> str:
        """The request as a curl command that reads the account from .env (set -a; source .env)."""
        data = json.dumps(body, ensure_ascii=False, separators=(",", ":")).replace("'", "'\\''")
        return (f"curl -sS -X POST '{url}' -u \"$FNS_USER:$FNS_PASSWORD\" "
                f"-H 'Content-Type: application/json' -H 'Accept: application/json' -d '{data}'")

    def call(self, name: str, body: dict[str, Any]) -> Any:
        """The decoded JSON response, or None when the API has no data for the request (404, or a
        "No se han encontrado..." message). Some accounts refuse central_id "" (sent by the methods
        that don't filter by central) as wrong credentials: then the call is made again without it,
        and so are the next ones."""
        if self.config.new_url and name in ms2.ENDPOINTS:
            self.last = {"command": "", "output": ""}
            return ms2.call(self._new, self.config, name, body, self.names)
        if self.no_blank_central:
            body = _without_blank_central(body)
        try:
            return self._post(self.url(name), ENDPOINTS[name], body)
        except NoSuchMethod:
            raise
        except AuthError:
            if self.no_blank_central or _without_blank_central(body) == body:
                raise
            self.no_blank_central = True
            return self._post(self.url(name), ENDPOINTS[name], _without_blank_central(body))

    def _new(self, path: str, body: dict[str, Any]) -> dict[str, Any] | None:
        """One page of a new web service: {"status": ..., "data": ...}, or None without data."""
        if self.last["command"] and self.config.pause:  # between the pages of one call
            self.sleep(self.config.pause)
        payload = self._post(self.config.new_url + path, path, body)
        if payload is not None and (not isinstance(payload, dict) or "data" not in payload):
            raise FNSError(f"{path}: {_message(payload, 'the answer has no data field')}")
        return payload

    def _post(self, url: str, path: str, body: dict[str, Any]) -> Any:
        # The request and its answers, for the import log (the password is never in it).
        self.last = {"command": self.curl(url, body), "output": ""}
        attempts: list[str] = []
        for attempt in range(self.retries + 1):
            started = time.monotonic()
            took = lambda: f"{time.monotonic() - started:.1f} s"  # noqa: E731
            try:
                r = self.http.post(url, json=body)
            except httpx2.ReadTimeout as e:
                # Not retried: the same request would be as slow. The caller can ask for less.
                attempts.append(f"no answer after {took()} ({e.__class__.__name__}: {e})")
                self.last["output"] = "\n".join(attempts)
                raise TooSlow(f"{path}: no answer within {self.http.timeout.read:.0f} s") from e
            except httpx2.TransportError as e:
                attempts.append(f"could not connect after {took()} ({e.__class__.__name__}: {e})")
                self.last["output"] = "\n".join(attempts)
                if attempt == self.retries:
                    raise Unreachable(f"{path}: could not reach the API ({e.__class__.__name__}: {e})") from e
                self.sleep(2 ** (attempt + 1))
                continue
            attempts.append(f"HTTP {r.status_code} in {took()}")
            if r.status_code >= 500 and attempt < self.retries:
                attempts[-1] += f": {redact_pii(r.text, limit=300)}"
                self.sleep(2 ** (attempt + 1))
                continue
            break
        try:
            payload = r.json()
        except (json.JSONDecodeError, ValueError):
            payload = php_text.read(r.text) if r.status_code < 400 else None
        message = _message(payload, "")
        if r.status_code == 404 and NO_METHOD.search(r.text[:2000]):
            self.last["output"] = "\n".join(attempts) + "\n" + (redact_pii(r.text, limit=300) or "")
            raise NoSuchMethod(f"{url}: this web service doesn't have this method (HTTP 404). "
                               "Check the hotel's web service URL and zona in the Admin page.", 404)
        no_data = r.status_code == 404 or (r.status_code >= 400 and NO_DATA.search(message))
        if r.status_code < 400 or no_data:
            # Never persist raw 2xx/404 response bodies (which contain guest PII) into fns_sync_log.
            self.last["output"] = "\n".join(attempts) + "\n" + _summarize_response(payload, len(r.content))
        else:
            self.last["output"] = "\n".join(attempts) + "\n" + (redact_pii(r.text, limit=2000) or "")
        if no_data:
            return None
        if MISSING_RATE.search(message):
            raise MissingRate(f"{path}: {message} (HTTP {r.status_code})", r.status_code)
        if r.status_code >= 400 and RANGE_TOO_LONG.search(message):
            raise RangeTooLong(f"{path}: {message} (HTTP {r.status_code})", r.status_code)
        if r.status_code in (401, 403):
            raise AuthError(f"{path}: {_message(payload, 'access denied')} (HTTP {r.status_code}). "
                            "Check FNS_USER, FNS_PASSWORD, FNS_CENTRAL_ID and FNS_ALOJAMIENTO_ID.",
                            r.status_code)
        if r.status_code >= 400:
            raise FNSError(f"{path}: {_message(payload, redact_pii(r.text, limit=300) or '')} (HTTP {r.status_code})",
                           r.status_code)
        if payload is None:
            if not r.text.strip():
                return None
            raise FNSError(f"{path}: the response is not JSON: {(redact_pii(r.text, limit=300) or '')!r}",
                           r.status_code)
        if isinstance(payload, dict) and set(payload) <= {"error", "@attributes", "mensaje"} and payload:
            raise FNSError(f"{path}: {_message(payload, 'error')}", r.status_code)
        return payload
