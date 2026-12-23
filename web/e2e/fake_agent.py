"""The real agent service with a scripted stand-in for Claude, for browser tests and demos
without an API key. Tools run for real against the PMS MCP server and database.

    PMS_DATABASE_URL=postgresql://pms_readonly:...@localhost:5432/pms python web/e2e/fake_agent.py --port 8101

With PMS_MCP_URL (and PMS_MCP_TOKEN) set it uses that MCP server instead of one in-process;
PMS_APP_DATABASE_URL turns on user accounts, as in the real agent.

The stand-in picks a plan from keywords in the question, runs its tool steps (each step's input
is built from earlier real results), then answers. Keywords: "refuse" -> refusal, "slow" -> a
slowly streamed answer (to test Stop), "chart", "excel", "deck", "report" -> document flows,
"dashboard", "compare dates", "tabs" -> an interface drawn in the chat, "broken" -> one with a mistake first,
"template", "picture" -> read the attached file, "channel" -> run_sql on v_channel_mix, "every day"
or "every Sunday" -> schedule_task (with the last document made in the conversation, if any), anything
else -> get_kpis for last quarter.
"""

import argparse
import asyncio
import json
import os
import re
import sys
from pathlib import Path
from types import SimpleNamespace

ROOT = Path(__file__).resolve().parents[2]
sys.path[:0] = [str(ROOT / "agent"), str(ROOT / "mcp_server")]

import anthropic  # noqa: E402
import httpx2  # noqa: E402
import uvicorn  # noqa: E402
from anthropic.types.beta import BetaTextBlock, BetaThinkingBlock, BetaToolUseBlock  # noqa: E402
from jiter import from_json  # noqa: E402

from pms_agent.app import create_app  # noqa: E402
from pms_agent.config import Settings  # noqa: E402
from pms_mcp.server import build_server  # noqa: E402

CHANNEL_SQL = """SELECT channel,
       sum(reservations) AS reservations,
       round(sum(cancellations)::numeric / sum(reservations), 4) AS cancellation_rate,
       round(sum(room_revenue) / nullif(sum(room_nights), 0), 2) AS adr
FROM v_channel_mix
WHERE arrival_month >= '2026-01-01' AND arrival_month < '2026-10-01'
GROUP BY channel
ORDER BY cancellation_rate DESC"""


class ScriptedStream:
    model = ""  # as the answer names it

    def __init__(self, content, stop_reason, chunks, delay):
        self.content, self.stop_reason, self.chunks, self.delay = content, stop_reason, chunks, delay

    async def __aenter__(self):
        return self

    async def __aexit__(self, *exc):
        return False

    async def _events(self):
        for event in self.chunks:
            await asyncio.sleep(self.delay)
            yield event

    def __aiter__(self):
        return self._events()

    @property
    def current_message_snapshot(self):
        usage = SimpleNamespace(input_tokens=1200, output_tokens=180, cache_read_input_tokens=5400,
                                cache_creation_input_tokens=0)
        details = SimpleNamespace(category="cyber") if self.stop_reason == "refusal" else None
        return SimpleNamespace(content=self.content, stop_reason=self.stop_reason, usage=usage,
                               stop_details=details, model=self.model)

    async def get_final_message(self):
        return self.current_message_snapshot


def text_stream(text, delay=0.02, size=12):
    pieces = [text[i:i + size] for i in range(0, len(text), size)]
    return ScriptedStream([BetaTextBlock(type="text", text=text)], "end_turn",
                          [SimpleNamespace(type="text", text=p) for p in pieces], delay)


def written(tool_input, size=120):
    """The events of a tool's input arriving in pieces, as the SDK's stream gives them."""
    text = json.dumps(tool_input)
    for end in range(size, len(text), size):
        yield SimpleNamespace(type="input_json", partial_json=text[end - size:end],
                              snapshot=from_json(text[:end].encode(), partial_mode=True))


def tool_stream(name, tool_input, thinking):
    tool_id = f"toolu_{abs(hash((name, json.dumps(tool_input)))) % 10**8}"
    content = [BetaThinkingBlock(type="thinking", thinking=thinking, signature="sig"),
               BetaToolUseBlock(type="tool_use", id=tool_id, name=name, input=tool_input)]
    events = [SimpleNamespace(type="thinking", thinking=thinking),
              SimpleNamespace(type="content_block_start",
                              content_block=SimpleNamespace(type="tool_use", id=tool_id, name=name))]
    if name == "show_interface":
        return ScriptedStream(content, "tool_use", [*events, *written(tool_input)], 0.03)
    return ScriptedStream(content, "tool_use", events, 0.05)


def fmt(value, column):
    if isinstance(value, (int, float)):
        if column in ("occupancy", "cancellation_rate"):
            return f"{value * 100:.1f}%"
        if column in ("adr", "revpar") or column.endswith("revenue"):
            return f"€{value:,.2f}"
        return f"{value:,}"
    return str(value)


SUGGESTIONS = ("\n\n```suggestions\n- Which booking channels have the highest cancellation rates this year?\n"
               "- Compare it with 2024\n```")
SUGGESTIONS_ES = ("\n\n```suggestions\n- ¿Qué canales de reserva tienen las tasas de cancelación más altas este año?\n"
                  "- Compáralo con 2024\n```")


def answer_from(result: dict, spanish: bool = False) -> str:
    wanted = [c["name"] for c in result["columns"]
              if c["name"] in ("hotel_code", "period", "channel", "occupancy", "adr", "revpar",
                               "reservations", "cancellation_rate", "room_revenue")]
    idx = [[c["name"] for c in result["columns"]].index(w) for w in wanted]
    lines = ["| " + " | ".join(wanted) + " |", "|" + "---|" * len(wanted)]
    for row in result["rows"][:15]:
        lines.append("| " + " | ".join(fmt(row[i], wanted[j]) for j, i in enumerate(idx)) + " |")
    if spanish:
        return ("Esto es lo que muestra la base de datos (respuesta simulada para pruebas, armada con el "
                "resultado de la herramienta):\n\n" + "\n".join(lines)
                + SUGGESTIONS_ES)
    return ("Here is what the database shows (stand-in answer for testing, built from the tool "
            "result):\n\n" + "\n".join(lines) + SUGGESTIONS)


def by_name(result: dict) -> list[dict]:
    return [dict(zip([c["name"] for c in result["columns"]], row)) for row in result["rows"]]


def ask(name: str, message: str, **context) -> dict:
    return {"event": {"name": name, "userMessage": message, **({"context": context} if context else {})}}


def dashboard(r) -> dict:
    """What show_interface gets for a dashboard: the last twelve months, then the last quarter by hotel."""
    months, hotels = by_name(r[0]), by_name(r[1])
    first, last = months[0], months[-1]
    change = (last["occupancy"] - first["occupancy"]) * 100
    return {"components": [
        {"id": "root", "component": "Column", "gap": 3, "children": ["title", "dates", "tiles", "trend", "hotels", "next", "more"]},
        {"id": "title", "component": "Title", "text": "Performance of all hotels"},
        {"id": "dates", "component": "Caption", "text": "1 October 2025 to 30 September 2026"},
        {"id": "tiles", "component": "Grid", "columns": 3, "gap": 2, "children": ["occupancy", "adr", "revpar"]},
        {"id": "occupancy", "component": "StatTile", "label": "Occupancy · last month", "value": f"{last['occupancy'] * 100:.1f}%",
         "note": f"{change:+.1f} pp vs first month", "tone": "up" if change > 0 else "down",
         "series": [m["occupancy"] for m in months], "onSelect": ask("channels", "Which channels bring the most bookings?")},
        {"id": "adr", "component": "StatTile", "label": "ADR · last month", "value": f"€{last['adr']:,.0f}", "series": [m["adr"] for m in months]},
        {"id": "revpar", "component": "StatTile", "label": "RevPAR · last month", "value": f"€{last['revpar']:,.0f}", "series": [m["revpar"] for m in months]},
        {"id": "trend", "component": "Chart", "chartType": "line", "title": "Occupancy by month", "xKey": "month", "format": "percent",
         "series": [{"key": "occupancy", "label": "Occupancy"}],
         "data": [{"month": str(m["period"])[:10], "occupancy": m["occupancy"]} for m in months]},
        {"id": "hotels", "component": "DataTable", "title": "Last quarter by hotel", "currency": "EUR",
         "columns": [{"key": "hotel", "label": "Hotel"}, {"key": "occupancy", "label": "Occupancy", "format": "percent"},
                     {"key": "adr", "label": "ADR", "format": "money"}, {"key": "revenue", "label": "Room revenue", "format": "money"}],
         "rows": [{"hotel": h["hotel_code"], "occupancy": h["occupancy"], "adr": h["adr"], "revenue": h["room_revenue"]} for h in hotels]},
        {"id": "next", "component": "RecommendationCard", "title": "Look at the quietest hotel first",
         "detail": "It has the most rooms left to sell.", "impact": "Occupancy", "kind": "money",
         "onAsk": ask("quietest", "Which hotel has the lowest occupancy?")},
        {"id": "more", "component": "Row", "gap": 2, "children": ["cancellations"]},
        {"id": "cancellations", "component": "Button", "label": "See cancellations by channel",
         "onClick": ask("cancellations", "Which booking channels have the highest cancellation rates this year?")},
    ]}


COMPARE_FORM = {
    "data": {"hotel": "LIS", "measure": "occupancy", "from": "2026-07-01"},
    "components": [
        {"id": "root", "component": "Card", "children": ["form"]},
        {"id": "form", "component": "Form", "label": "Comparison", "gap": 3, "children": ["title", "hotel", "from", "measure", "note", "send"],
         "onSubmit": ask("compare", "Compare these dates with last year", Hotel={"@path": "/hotel"}, From={"@path": "/from"},
                         Measure={"@path": "/measure"}, Note={"@path": "/note"})},
        {"id": "title", "component": "Title", "text": "What should I compare?"},
        {"id": "hotel", "component": "HotelPicker", "label": "Hotel", "value": {"@path": "/hotel"},
         "hotels": [{"code": "LIS", "name": "Lisbon"}, {"code": "BCN", "name": "Barcelona"}]},
        {"id": "from", "component": "DateTimeInput", "label": "From", "value": {"@path": "/from"}},
        {"id": "measure", "component": "SegmentedControl", "label": "Measure", "value": {"@path": "/measure"},
         "options": [{"value": "occupancy", "label": "Occupancy"}, {"value": "adr", "label": "ADR"}]},
        {"id": "note", "component": "TextField", "label": "Note", "value": {"@path": "/note"}},
        {"id": "send", "component": "Button", "label": "Compare", "submit": True, "variant": "primary"},
    ],
}
# The components that the others don't use, in tabs.
TABS = {
    "data": {"cities": True, "channel": "ota", "nights": "2"},
    "components": [
        {"id": "root", "component": "Tabs", "tabs": [{"title": "By channel", "child": "channels"}, {"title": "Options", "child": "options"}]},
        {"id": "channels", "component": "Column", "gap": 3, "children": ["status", "line", "shares", "kinds"]},
        {"id": "status", "component": "Row", "gap": 2, "align": "center", "children": ["badge", "words"]},
        {"id": "badge", "component": "Badge", "label": "On track", "color": "success"},
        {"id": "words", "component": "Text", "text": "**Direct** sells most of the rooms."},
        {"id": "line", "component": "Divider"},
        {"id": "shares", "component": "Chart", "chartType": "donut", "title": "Rooms by channel", "xKey": "channel", "format": "percent",
         "series": ["share"], "data": [{"channel": "Direct", "share": 0.6}, {"channel": "OTA", "share": 0.4}]},
        {"id": "kinds", "component": "Chart", "chartType": "bar", "stacked": True, "title": "Revenue by hotel", "xKey": "hotel",
         "format": "currency", "currency": "EUR", "data": [{"hotel": "LIS", "rooms": 900, "food": 200}, {"hotel": "BCN", "rooms": 800, "food": 300}]},
        {"id": "options", "component": "Card", "gap": 3, "children": ["form"]},
        {"id": "form", "component": "Form", "gap": 3, "children": ["cities", "channel", "nights", "send"],
         "onSubmit": ask("options", "Show it with these options", Cities={"@path": "/cities"}, Channel={"@path": "/channel"}, Nights={"@path": "/nights"})},
        {"id": "cities", "component": "CheckBox", "label": "Only city hotels", "value": {"@path": "/cities"}},
        {"id": "channel", "component": "Select", "label": "Channel", "value": {"@path": "/channel"},
         "options": [{"value": "direct", "label": "Direct"}, {"value": "ota", "label": "OTA"}]},
        {"id": "nights", "component": "RadioGroup", "label": "Nights", "direction": "row", "options": ["1", "2", "3"], "value": {"@path": "/nights"}},
        {"id": "send", "component": "Button", "label": "Show", "submit": True, "variant": "primary"},
    ],
}
BROKEN = {"components": [{"id": "root", "component": "Column", "children": ["globe"]}, {"id": "globe", "component": "Globe"}]}
FIXED = {"components": [{"id": "root", "component": "Column", "children": ["tile"]},
                        {"id": "tile", "component": "StatTile", "label": "Hotels", "value": "3"}]}

MONTHLY = {"start": "2025-10-01", "end": "2026-09-30", "granularity": "month"}
Q3 = {"start": "2026-07-01", "end": "2026-09-30", "granularity": "quarter"}

# Each plan: tool steps (functions of earlier results -> (tool, input)), then a closing text.
PLANS = {
    "dashboard": ([
        lambda r: ("get_kpis", {**MONTHLY, "by_hotel": False}),
        lambda r: ("get_kpis", Q3),
        lambda r: ("show_interface", dashboard(r)),
    ], "Occupancy and rates moved together over the last twelve months." + SUGGESTIONS),
    "compare dates": ([lambda r: ("show_interface", COMPARE_FORM)], "Tell me what to compare."),
    "tabs": ([lambda r: ("show_interface", TABS)], "Direct sells most of the rooms."),
    "broken": ([lambda r: ("show_interface", FIXED)], "The group has three hotels."),
    "trend": ([
        lambda r: ("get_kpis", {**MONTHLY, "by_hotel": False}),
        lambda r: ("make_chart", {"dataset_id": r[0]["dataset_id"], "chart_type": "bar", "x": "period",
                                  "y": "occupancy", "trend": "linear", "y2": "adr", "title": "Occupancy and ADR",
                                  "subtitle": "All hotels, Oct 2025 – Sep 2026"}),
    ], "Occupancy by month with its trend line, and ADR on the right-hand axis."),
    "chart": ([
        lambda r: ("get_kpis", MONTHLY),
        lambda r: ("make_chart", {"dataset_id": r[0]["dataset_id"], "x": "period", "y": "occupancy",
                                  "series": "hotel_code", "title": "Occupancy by hotel",
                                  "subtitle": "Monthly, Oct 2025 – Sep 2026"}),
    ], "Here is monthly occupancy by hotel for the last 12 months. All three hotels peaked in summer."),
    "excel": ([
        lambda r: ("get_kpis", MONTHLY),
        lambda r: ("make_spreadsheet", {"title": "Monthly KPIs Oct 2025 - Sep 2026",
                                        "sheets": [{"name": "Monthly by hotel", "dataset_id": r[0]["dataset_id"]}]}),
    ], "I put the monthly KPIs by hotel into a spreadsheet."),
    "deck": ([
        lambda r: ("get_kpis", {**Q3, "by_hotel": False}),
        lambda r: ("get_kpis", Q3),
        lambda r: ("make_chart", {"dataset_id": r[1]["dataset_id"], "x": "hotel_code", "y": "revpar",
                                  "chart_type": "bar", "title": "RevPAR by hotel", "subtitle": "Q3 2026"}),
        lambda r: ("make_presentation", {"title": "Q3 2026 performance review", "subtitle": "All hotels", "slides": [
            {"kind": "kpis", "title": "Q3 2026 at a glance", "kpis": [
                {"label": "Occupancy", "dataset_id": r[0]["dataset_id"], "column": "occupancy"},
                {"label": "ADR", "dataset_id": r[0]["dataset_id"], "column": "adr"},
                {"label": "Total revenue", "dataset_id": r[0]["dataset_id"], "column": "total_revenue"}]},
            {"kind": "chart", "title": "Barcelona leads RevPAR", "chart_id": r[2]["chart_id"]},
            {"kind": "table", "title": "KPIs by hotel", "table": {"dataset_id": r[1]["dataset_id"]}}]}),
    ], "The Q3 2026 deck is ready: headline KPIs, RevPAR by hotel and a KPI table."),
    # A report in the layout of an attached workbook (the file_id comes from the message's note).
    "template": ([
        lambda r: ("read_uploaded_file", {"file_id": ATTACHED["file_id"]}),
        lambda r: ("get_kpis", Q3),
        lambda r: ("fill_spreadsheet", {"file_id": ATTACHED["file_id"], "writes": [
            {"cell": "B1", "text": "Q3 2026"},
            {"cell": "A4", "dataset_id": r[1]["dataset_id"], "columns": ["hotel_code", "occupancy", "adr"]}]}),
    ], "I filled in your template with Q3 2026 figures for the three hotels."),
    "picture": ([
        lambda r: ("read_uploaded_file", {"file_id": ATTACHED["file_id"]}),
    ], "I can see your picture."),
    "report": ([
        lambda r: ("get_kpis", MONTHLY),
        lambda r: ("make_chart", {"dataset_id": r[0]["dataset_id"], "x": "period", "y": "occupancy",
                                  "series": "hotel_code", "title": "Occupancy by hotel"}),
        lambda r: ("make_report", {"title": "Occupancy report", "format": "pdf", "sections": [
            {"heading": "Occupancy", "text": "Monthly occupancy for the last 12 months.",
             "chart_id": r[1]["chart_id"]}]}),
    ], "The occupancy report is ready as a PDF."),
}


ATTACHED: dict[str, str] = {}  # the file attached to the question being answered

# Spanish versions for when the system prompt asks for Latin American Spanish: keywords that pick
# each plan, closing texts, and the titles the plans give their documents.
KEYWORDS_ES = {"dashboard": "tablero", "compare dates": "comparar fechas", "tabs": "pestañas", "broken": "con error", "template": "plantilla", "picture": "imagen", "trend": "tendencia", "chart": "gráfico", "excel": "hoja de cálculo", "deck": "presentación", "report": "reporte"}
CLOSINGS_ES = {
    "dashboard": "La ocupación y las tarifas se movieron juntas en los últimos doce meses.",
    "compare dates": "Dime qué comparar.",
    "tabs": "El canal directo vende la mayoría de las habitaciones.",
    "broken": "El grupo tiene tres hoteles.",
    "template": "Llené tu plantilla con las cifras del T3 2026 de los tres hoteles.",
    "picture": "Puedo ver tu imagen.",
    "trend": "Ocupación mensual con su línea de tendencia y el ADR en el eje derecho.",
    "chart": "Esta es la ocupación mensual por hotel de los últimos 12 meses. Los tres hoteles tuvieron su pico en verano.",
    "excel": "Puse los KPI mensuales por hotel en una hoja de cálculo.",
    "deck": "La presentación del T3 2026 está lista: KPI principales, RevPAR por hotel y una tabla de KPI.",
    "report": "El reporte de ocupación está listo en PDF.",
}
TITLES_ES = {
    "Occupancy by hotel": "Ocupación por hotel", "Monthly, Oct 2025 – Sep 2026": "Mensual, oct 2025 – sept 2026",
    "Monthly KPIs Oct 2025 - Sep 2026": "KPI mensuales oct 2025 - sept 2026", "Monthly by hotel": "Mensual por hotel",
    "Occupancy report": "Reporte de ocupación", "Occupancy": "Ocupación",
    "Monthly occupancy for the last 12 months.": "Ocupación mensual de los últimos 12 meses.",
}


def to_spanish(value):
    """Tool input with Spanish titles and language="es" (document tools)."""
    if isinstance(value, dict):
        return {k: to_spanish(v) for k, v in value.items()}
    if isinstance(value, list):
        return [to_spanish(v) for v in value]
    return TITLES_ES.get(value, value) if isinstance(value, str) else value


def result_json(content):
    """The JSON of a tool result, which comes with pictures when the tool read an image."""
    text = content if isinstance(content, str) else content[0]["text"]
    return json.loads(text) if text.startswith("{") else text


def turn_results(messages):
    """Model-facing JSON of every tool result since the last question."""
    results = []
    for m in reversed(messages):
        if m["role"] == "user" and isinstance(m["content"], str):
            break
        if m["role"] == "user":
            results[:0] = [result_json(b["content"]) for b in m["content"] if not b.get("is_error")]
    return results


def task_from(messages) -> dict | None:
    """schedule_task's input for "... every day" or "... every Sunday": with the last document made in
    the conversation, if there is one. None when the question asks for no schedule."""
    question = next(m["content"] for m in reversed(messages) if m["role"] == "user" and isinstance(m["content"], str))
    when = re.search(r"every (day|sunday)|todos los (días|domingos)", question.lower())
    if not when:
        return None
    files = [f for m in messages if m["role"] == "user" and isinstance(m["content"], list)
             for f in re.findall(r'"file_id": ?"([0-9a-f]{32})"', " ".join(str(b.get("content")) for b in m["content"]))]
    weekly = when[0].endswith(("sunday", "domingos"))
    return {"title": "Weekly deck" if files else "Occupancy for the next 7 days",
            "request": "Make the deck again with current figures." if files else "Occupancy for the next 7 days, day by day.",
            "schedule": "weekly" if weekly else "daily", **({"weekday": "sunday", "time": "21:00"} if weekly else {}),
            "recipients": [{"channel": "email"}], **({"document_file_id": files[-1]} if files else {})}


RECOMMENDATIONS = {"recommendations": [
    {"title": "Cut OTA cancellations", "detail": "Booking.com cancels 31% of its bookings this year.",
     "hotel": "Lisbon", "impact": "€18,400 at risk", "kind": "risk", "question": "Which booking channels have the highest cancellation rates this year?"},
    {"title": "Raise weekend rates", "detail": "Weekends are 94% full 30 days out.", "hotel": "Porto",
     "impact": "+€6,200 estimated", "kind": "money", "question": "Show weekend occupancy on the books"},
    {"title": "Fill midweek in March", "detail": "Tuesday to Thursday sit at 52%.", "hotel": "",
     "impact": "−12 pp vs 2025", "kind": "risk", "question": "Show midweek occupancy in March"},
]}
RECOMMENDATIONS_ES = {"recommendations": [
    {"title": "Reducir las cancelaciones de OTA", "detail": "Booking.com cancela el 31% de sus reservas este año.",
     "hotel": "Lisboa", "impact": "€18,400 en riesgo", "kind": "risk", "question": "¿Qué canales de reserva tienen las tasas de cancelación más altas este año?"},
    {"title": "Subir las tarifas de fin de semana", "detail": "Los fines de semana están al 94% a 30 días.",
     "hotel": "Oporto", "impact": "+€6,200 estimados", "kind": "money", "question": "Muestra la ocupación de fin de semana"},
    {"title": "Llenar entre semana en marzo", "detail": "De martes a jueves están al 52%.", "hotel": "",
     "impact": "−12 pp vs 2025", "kind": "risk", "question": "Muestra la ocupación entre semana en marzo"},
]}


def google(request: httpx2.Request) -> httpx2.Response:
    """Stands in for docs.google.com: every file is e2e/fixtures/layout.xlsx, and those with "private"
    in their id ask to sign in."""
    if "private" in request.url.path:
        return httpx2.Response(302, headers={"location": "https://accounts.google.com/signin"})
    return httpx2.Response(200, content=(Path(__file__).parent / "fixtures" / "layout.xlsx").read_bytes(),
                           headers={"content-disposition": "attachment; filename=\"Budget 2026.xlsx\""})


def redesigned(message: str, spanish: bool) -> dict:
    """What set_email_design gets: the design in the message, with a dark blue header in the middle."""
    design = json.loads(message.split("<current_design>")[1].split("</current_design>")[0])
    for block in design["blocks"]:
        if block["type"] in ("logo", "title"):
            block.update(align="center", background="#0B2545")
    return {"design": design, "note": "El encabezado ahora es azul oscuro, con el logo en el centro." if spanish
            else "The header is dark blue now, with the logo in the center."}


def resend(request: httpx2.Request) -> httpx2.Response:
    """Resend, for the Admin page's notification settings: a key with "refused" in it fails, only
    accounts.test is verified, and the emails end up as <n>.json in E2E_MAIL_FOLDER."""
    if "refused" in request.headers["authorization"]:
        return httpx2.Response(401, json={"statusCode": 401, "name": "validation_error", "message": "API key is invalid"})
    if request.url.path == "/domains":
        return httpx2.Response(200, json={"data": [{"name": "accounts.test", "status": "verified"}]})
    folder = Path(os.environ["E2E_MAIL_FOLDER"])
    name = f"{len(list(folder.glob('*.json'))) + 1}.json"
    (folder / "email.part").write_bytes(request.content)
    (folder / "email.part").rename(folder / name)  # whole, or not there yet
    return httpx2.Response(200, json={"id": name})


class ScriptedMessages:
    def __init__(self, api_key=""):
        self.api_key = api_key

    async def create(self, **params):
        """The question asked before AI settings are saved."""
        self._check_key()
        return SimpleNamespace(content=[], stop_reason="end_turn", model=params["model"],
                               usage=SimpleNamespace(input_tokens=8, output_tokens=1))

    def _check_key(self):
        """A key with "refused" in it fails, as Anthropic answers a wrong one."""
        if "refused" in self.api_key:
            request = httpx2.Request("POST", "https://api.anthropic.com/v1/messages")
            raise anthropic.AuthenticationError("invalid x-api-key", response=httpx2.Response(401, request=request),
                                                body={"type": "error", "error": {"message": "invalid x-api-key"}})

    def stream(self, **params):
        self._check_key()
        stream = self._answer(params)
        stream.model = params["model"]
        return stream

    def _answer(self, params):
        messages = params["messages"]
        question = next(m["content"] for m in reversed(messages)
                        if m["role"] == "user" and isinstance(m["content"], str)).lower()
        attached = re.search(r"file_id ([0-9a-f]{32})", question)
        if attached:
            ATTACHED["file_id"] = attached.group(1)
        last = messages[-1]
        if "broken" in question and isinstance(last["content"], str):  # the mistake comes back as an error
            return tool_stream("show_interface", BROKEN, "Drawing it.")
        if "broken" in question and last["content"][0].get("is_error"):
            return tool_stream("show_interface", FIXED, "Fixing it.")
        if isinstance(last["content"], list) and any(b.get("is_error") for b in last["content"]):
            return text_stream("The tool failed: " + last["content"][0]["content"])
        results = turn_results(messages)
        spanish = "Latin American Spanish" in params["system"]
        if "tools" not in params:  # the Admin page's test request
            model, effort = params["model"], params["output_config"]["effort"]
            return text_stream(f"Confirmado: modelo {model} con esfuerzo {effort}." if spanish
                               else f"Confirmed: model {model} at {effort} effort.")
        if any(t["name"] == "set_email_design" for t in params["tools"]):
            return tool_stream("set_email_design", redesigned(messages[0]["content"], spanish), "Changing the header.")
        if any(t["name"] == "give_recommendations" for t in params["tools"]):
            return tool_stream("give_recommendations", RECOMMENDATIONS_ES if spanish else RECOMMENDATIONS,
                               "Picking today's recommendations.")

        task = task_from(messages) if any(t["name"] == "schedule_task" for t in params["tools"]) else None
        if task and results:
            return text_stream("Listo, quedó programada." if spanish else "Done, it's scheduled.")
        if task:
            return tool_stream("schedule_task", task, "They want this regularly.")
        asked = question.split("<document_to_repeat>")[0]  # a task's own words, not its document's steps
        key = next((k for k in PLANS if k in asked or (spanish and KEYWORDS_ES[k] in asked)), None)
        if key:
            steps, closing = PLANS[key]
            if len(results) < len(steps):
                name, tool_input = steps[len(results)](results)
                if spanish and name.startswith("make_"):
                    tool_input = {**to_spanish(tool_input), "language": "es"}
                return tool_stream(name, tool_input, f"Step {len(results) + 1}: {name}.")
            return text_stream(CLOSINGS_ES[key] if spanish else closing)
        if results:  # one query done: answer from it
            return text_stream(answer_from(results[-1], spanish))
        if "refuse" in question:
            return ScriptedStream([], "refusal", [], 0)
        if "slow" in question:
            return text_stream("This answer streams slowly so the Stop button can be tested. " * 40,
                               delay=0.15)
        if "channel" in question or (spanish and "canal" in question):
            return tool_stream("run_sql", {"query": CHANNEL_SQL},
                               "Cancellation rates by channel for 2026 year to date.")
        return tool_stream("get_kpis", Q3, "Last quarter relative to the business date is Q3 2026.")


def scripted_client(api_key=""):
    messages = ScriptedMessages(api_key)
    return SimpleNamespace(messages=messages, beta=SimpleNamespace(messages=messages))


def main():
    p = argparse.ArgumentParser()
    p.add_argument("--port", type=int, default=8101)
    args = p.parse_args()
    client = scripted_client()
    artifacts = os.environ.get("PMS_ARTIFACTS_DIR", "/tmp/pms-artifacts-e2e")
    settings = Settings(cors_origins=[], artifacts_dir=artifacts, conversations_db=":memory:")
    if os.environ.get("PMS_MCP_URL"):
        # A separate MCP server (PMS_MCP_URL, PMS_MCP_TOKEN), e.g. with the user directory on.
        app = create_app(settings, client, google_transport=httpx2.MockTransport(google), make_client=scripted_client,
                         resend_transport=httpx2.MockTransport(resend))
    else:
        app = create_app(settings, client, build_server(os.environ["PMS_DATABASE_URL"], artifacts_dir=artifacts),
                         google_transport=httpx2.MockTransport(google))
    uvicorn.run(app, host="127.0.0.1", port=args.port, log_level="warning")


if __name__ == "__main__":
    main()
