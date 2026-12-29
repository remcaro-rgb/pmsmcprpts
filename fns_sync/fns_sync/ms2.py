"""FNS's new web services (https://ms2.fnsmanager.com/docs/), for hotels with a zona and their own web
service URL. They have reservations, accounting, master data and exchange rates; everything else
(revenue, availability, blocks, production, sales by reservation, POS) is only in the older API.

The importer keeps asking in the older API's terms: `call` translates one of its requests, reads
every page, and gives the answer the older API's layout, so parse.py and the tables are the same."""

from datetime import date, datetime
from typing import Any, Callable

ENDPOINTS = {
    "master": "/maestros/v1/maestros/alojamiento/listar",
    "exchange": "/maestros/v1/maestros/cambio/listar",
    "payments": "/contabilidad/v1/contabilidad/cobros/listar",
    "invoices": "/contabilidad/v1/contabilidad/facturacion/listar",
    "accounting_production": "/contabilidad/v1/contabilidad/produccion/listar",
    "reservations": "/reservas/v1/reservas/reservas/listar",
}
ACCOUNTING_PAGE = 500  # the most each service gives at once (reservations: up to 1000, but they are large)
RESERVATIONS_PAGE = 200
MASTER_PAGE = 1000
# What a search by estado of the older API means here, up to today (after today: by stay).
DATE_KINDS = {"canceladas": "cancelado", "modificadas": "modificado"}
# estado, as text like the older API's. The documentation only says "1 to 9": 5 and 7 were always seen
# with a cancellation date (7 with its rooms as no-show), 3 and 4 never.
STATES = {"3": "Confirmada", "4": "Confirmada", "5": "Cancelada", "7": "Cancelada (no show)"}
INHOUSE = {"1": "Check In", "2": "Cobrado", "3": "Check Out", "4": "No Show"}  # estado_inhouse_id

Post = Callable[[str, dict], Any]  # (method path, body) -> the answer's JSON, or None without data


def call(post: Post, cfg, name: str, body: dict[str, Any], names: dict[str, dict]) -> Any:
    """`names` keeps the hotel's channel, rate and room names between calls (reservations bring only ids)."""
    asked = body.get("filter", body)
    path = ENDPOINTS[name]
    where = {"zona": cfg.zona, "pms_id": cfg.pms_id or 0, "alojamiento_id": cfg.alojamiento_id}
    if name == "master":
        return _master(post, path, where, asked["listado"])
    if name == "exchange":
        answer = post(path, {"filter": {**where, "central_id": cfg.central_id,  # required, 0 too
                                        **{k: asked[k] for k in ("start_date", "end_date", "moneda_src_id",
                                                                 "moneda_dst_id")}}})
        return answer and answer["data"]
    where |= {"fecha_inicio": asked["start_date"], "fecha_fin": asked["end_date"]}
    if name == "reservations":
        if not names:
            names.update(_names(post, cfg))
        return _reservations(post, path, where, asked, datetime.now(cfg.tz).date(), names)
    return _accounting(post, path, where)


def _master(post: Post, path: str, where: dict, listado: str) -> dict | None:
    # The client list repeats every guest with their identity document, and nothing uses it.
    kinds = [k for k in listado.split(",") if k != "clientes"]
    out: dict[str, dict] = {k: {} for k in kinds}
    offset = 0
    while kinds:
        answer = post(path, {"filter": {**where, "listado": ",".join(kinds), "limite": MASTER_PAGE, "offset": offset}})
        if answer is None:
            break
        offset += MASTER_PAGE
        more = []
        for kind, page in answer["data"].items():
            entries = page.get("items") or []
            for e in entries:
                extra = e.get("datos")
                out.setdefault(kind, {})[str(e["id"])] = \
                    {**extra, "id": e["id"], "nombre": e.get("nombre")} if isinstance(extra, dict) and extra \
                    else e.get("nombre")
            if entries and (page.get("total") or 0) > offset:
                more.append(kind)
        kinds = more
    return out if any(out.values()) else None


def _names(post: Post, cfg) -> dict[str, dict]:
    where = {"zona": cfg.zona, "pms_id": cfg.pms_id or 0, "alojamiento_id": cfg.alojamiento_id}
    kinds = ("canales", "th", "ofertas", "habitaciones")
    found = _master(post, ENDPOINTS["master"], where, ",".join(kinds)) or {}
    return {k: found.get(k, {}) for k in kinds}


def _accounting(post: Post, path: str, where: dict) -> dict | None:
    entries: dict[str, Any] = {}
    parties: dict[str, Any] = {}
    page = 1
    while True:
        answer = post(path, {"filter": {**where, "page": page, "limit": ACCOUNTING_PAGE}})
        if answer is None:
            break
        data = answer["data"] if isinstance(answer["data"], dict) else {}  # [] is PHP's empty object
        before = len(entries)
        entries.update(_pairs(data.get("movimientos"), "identificador"))
        parties.update(_pairs(data.get("terceros"), "cif"))
        if len(entries) == before or len(entries) >= (data.get("total") or 0):
            break
        page += 1
    return {"movimientos": entries, "terceros": parties} if entries else None


def _reservations(post: Post, path: str, where: dict, asked: dict, today: date, names: dict) -> dict | None:
    state = asked.get("estado")
    ahead = date.fromisoformat(asked["start_date"]) > today
    # The older search finds bookings by the day they were made (cancelled, modified) up to today, and
    # by their stay after today.
    search = {**where, "tipo_fecha": "estancia" if ahead else DATE_KINDS.get(state, "creado"),
              **({"condicion_especial": "activas"} if state == "activas" else {}),
              "incluir": ["todo"], "verComentarios": False, "limite": RESERVATIONS_PAGE}
    out: dict[str, dict] = {}
    offset = 0
    while True:
        answer = post(path, {"filter": {**search, "offset": offset}})
        page = (answer or {}).get("data") or []
        for b in page:
            out[str(b["info"]["reservation_id"])] = _booking(b, names)
        offset += len(page)
        # meta.total is the size of the page when the answer is cut: only truncado says there is more.
        if not page or not (answer.get("meta") or {}).get("truncado"):
            return out or None


def _pairs(v: Any, id_field: str) -> dict[str, Any]:
    if isinstance(v, dict):
        return v
    return {str(x.get(id_field) or i): x for i, x in enumerate(v or []) if isinstance(x, dict)}


def _name(entries: dict, item_id: Any) -> str | None:
    found = entries.get(str(item_id))
    return found.get("nombre") if isinstance(found, dict) else found


def _done(inhouse: Any) -> dict[str, dict]:
    """The check-in, payment and check-out marks, under the older API's names."""
    return {INHOUSE.get(k, k): {**v, "valor": "Realizado" if str(v.get("valor")) == "1" else "Pendiente"}
            for k, v in (inhouse.items() if isinstance(inhouse, dict) else ()) if isinstance(v, dict)}


def _nights(d: dict) -> int | None:
    try:
        return (date.fromisoformat(str(d["fecha_salida"])[:10]) - date.fromisoformat(str(d["fecha_entrada"])[:10])).days
    except (KeyError, ValueError):
        return None


def _booking(b: dict, names: dict[str, dict]) -> dict:
    info, details, no_shows = dict(b["info"]), {}, 0
    state = str(info.get("estado"))
    info["estado"] = STATES.get(state, f"Estado {state}")
    info["channel_nombre"] = _name(names["canales"], info.get("channel_id"))
    for key, line in _pairs(b.get("details"), "detail_id").items():
        if not isinstance(line, dict) or not isinstance(line.get("detail"), dict):
            continue
        d = dict(line["detail"])
        room = d.get("habitacion") if isinstance(d.get("habitacion"), dict) else {}
        room_info = names["habitaciones"].get(str(room.get("habitacion_id")))
        room_info = room_info if isinstance(room_info, dict) else {}
        d.update(habitacion_id=room.get("habitacion_id"), habitacion_nombre=room.get("nombre"),
                 habitacion_codigo=room_info.get("codigo"), habitacion_th_id=room_info.get("tipo_habitacion"),
                 habitacion_th_nombre=room_info.get("nombre_tipo_habitacion"),
                 th_nombre=_name(names["th"], d.get("tipo_habitacion_id")),
                 oferta_nombre=_name(names["ofertas"], d.get("oferta_id")), noches=_nights(d))
        no_shows += str(d.get("noshow")) == "1"
        details[str(d.get("detail_id") or key)] = {**line, "detail": d, "inhouse": _done(line.get("inhouse"))}
    info["numero_noshow"] = no_shows
    return {**b, "info": info, "details": details, "inhouse": _done(b.get("inhouse"))}
