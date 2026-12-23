"""The daily email: each subscriber's key figures, alerts and the day's three recommendations,
sent (mailer.py) at PMS_DIGEST_TIME (in PMS_TIMEZONE) to the users who turn it on."""

import asyncio
import html
import logging
from datetime import date, datetime
from typing import Any

from .config import Settings
from .conversations import ConversationStore
from .mail_design import Design, Mail, Palette
from .mail_design import render as render_design
from .mail_design import render_text
from .mailer import Mailer
from .recommend import DailyRecommendations, Overviews
from .scheduler import next_run

log = logging.getLogger(__name__)


TEXT = {
    "en": {
        "subject": "{hotel} today: {occupancy} occupancy and {n} recommendations",
        "hello": "Good morning, {name}",
        "hello_anon": "Good morning",
        "summary": "Summary of {hotel} for {date}.",
        "kpis": [("Occupancy today", "occupancy"), ("Arrivals · Departures", "moves"), ("ADR this month", "adr"),
                 ("RevPAR this month", "revpar"), ("Room revenue this month", "revenue"), ("Gross Revenue this month", "gross"),
                 ("Booked next 30 days", "next30")],
        "vs": "vs {year}",
        "today": "today",
        "on_books": "{money} on the books",
        "alert": "Alert",
        "alert_occupancy": "occupancy today is {change} against the same day last year.",
        "alert_adr": "ADR this month is {change} against last year.",
        "alert_revenue": "room revenue this month is {change} against last year.",
        "alert_next_30": "only {value} of the next 30 days is booked.",
        "recommendations": "Today's recommendations",
        "open": "Open Hotel Super Intelligence",
        "footer": "You get this email every morning at {time}. Turn it off in the website's account menu.",
        "months": ["January", "February", "March", "April", "May", "June", "July", "August", "September",
                   "October", "November", "December"],
        "days": ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"],
        "date": "{day}, {month} {d}",
    },
    "es": {
        "subject": "{hotel} hoy: {occupancy} de ocupación y {n} recomendaciones",
        "hello": "Buenos días, {name}",
        "hello_anon": "Buenos días",
        "summary": "Resumen de {hotel} para el {date}.",
        "kpis": [("Ocupación hoy", "occupancy"), ("Llegadas · Salidas", "moves"), ("ADR del mes", "adr"),
                 ("RevPAR del mes", "revpar"), ("Ingresos habitaciones del mes", "revenue"),
                 ("Gross Revenue del mes", "gross"), ("Ocupación 30 días", "next30")],
        "vs": "vs {year}",
        "today": "hoy",
        "on_books": "{money} reservados",
        "alert": "Alerta",
        "alert_occupancy": "la ocupación de hoy está {change} frente al mismo día del año pasado.",
        "alert_adr": "el ADR del mes está {change} frente al año pasado.",
        "alert_revenue": "los ingresos por habitaciones del mes están {change} frente al año pasado.",
        "alert_next_30": "solo está reservado el {value} de los próximos 30 días.",
        "recommendations": "Recomendaciones del día",
        "open": "Abrir Hotel Super Intelligence",
        "footer": "Recibes este correo cada mañana a las {time}. Desactívalo en el menú de tu cuenta en el sitio.",
        "months": ["enero", "febrero", "marzo", "abril", "mayo", "junio", "julio", "agosto", "septiembre",
                   "octubre", "noviembre", "diciembre"],
        "days": ["lunes", "martes", "miércoles", "jueves", "viernes", "sábado", "domingo"],
        "date": "{day} {d} de {month}",
    },
}

MINUS = "−"
SYMBOLS = {"EUR": "€", "GBP": "£"}


def pct(v: float | None) -> str:
    return "–" if v is None else f"{v * 100:.1f}%"


def signed(v: float | None, unit: str) -> str | None:
    if v is None:
        return None
    n = abs(v * 100)
    return f"{MINUS if v < 0 else '+'}{n:.1f}{unit}"


def money(v: float | None, currency: str, short_from: float = 1_000_000) -> str:
    if v is None:
        return "–"
    sign = "-" if v < 0 else ""
    v = abs(v)
    if v >= short_from:
        short = lambda x: f"{x:.1f}".removesuffix(".0")  # noqa: E731
        text = f"{short(v / 1_000_000)} M" if v >= 1_000_000 else f"{short(v / 1000)}K"
    else:
        text = f"{v:,.0f}"
    symbol = SYMBOLS.get(currency)
    return f"{sign}{symbol}{text}" if symbol else f"{sign}{currency} {text}"


def long_date(day: str, language: str) -> str:
    d = date.fromisoformat(day)
    t = TEXT[language]
    return t["date"].format(day=t["days"][d.weekday()], month=t["months"][d.month - 1], d=d.day)


def alerts(h: dict[str, Any], language: str) -> list[str]:
    """The overview's alerts (figures well below last year's, low occupancy ahead) in plain words."""
    t, out = TEXT[language], []
    for a in h.get("alerts") or []:
        if a["key"] == "next_30":
            out.append(t["alert_next_30"].format(value=pct(a["value"])))
        elif a["key"] in ("occupancy_today", "adr", "revenue"):
            unit = " pp" if a["key"] == "occupancy_today" else "%"
            out.append(t[f"alert_{a['key'].removesuffix('_today')}"].format(change=signed(a["value"], unit)))
    return out


def tiles(h: dict[str, Any], language: str) -> list[tuple[str, str, str | None, str]]:
    """(label, value, sub, tone) for each key figure."""
    t = TEXT[language]
    year = int(h["today"][:4]) - 1
    cur = h["currency"]

    def vs(change: str | None) -> str | None:
        return f"{change} {t['vs'].format(year=year)}" if change else None

    def tone(v: float | None) -> str:
        return "flat" if not v else "up" if v > 0 else "down"

    values = {
        "occupancy": (pct(h.get("occupancy_today")), vs(signed(h.get("occupancy_today_change_pp"), " pp")),
                      tone(h.get("occupancy_today_change_pp"))),
        "moves": (f"{h.get('arrivals_today') or 0} · {h.get('departures_today') or 0}", t["today"], "flat"),
        "adr": (money(h.get("adr_period"), cur), vs(signed(h.get("adr_period_change"), "%")), tone(h.get("adr_period_change"))),
        "revpar": (money(h.get("revpar_period"), cur), vs(signed(h.get("revpar_period_change"), "%")),
                   tone(h.get("revpar_period_change"))),
        "revenue": (money(h.get("revenue_period"), cur), vs(signed(h.get("revenue_period_change"), "%")),
                    tone(h.get("revenue_period_change"))),
        "gross": (money(h.get("gross_revenue_period"), cur), vs(signed(h.get("gross_revenue_period_change"), "%")),
                  tone(h.get("gross_revenue_period_change"))),
        "next30": (pct(h.get("occupancy_next_30")),
                   t["on_books"].format(money=money(h.get("revenue_next_30"), cur, 100_000)), "flat"),
    }
    return [(label, *values[key]) for label, key in t["kpis"]]


def _content(h: dict[str, Any], recs: list[dict[str, Any]], language: str, c: Palette) -> str:
    """The key figures, alerts and recommendations as email HTML (inline styles, tables)."""
    t = TEXT[language]
    e = html.escape
    colors = {"up": ("#ecfdf3", "#15803d"), "down": ("#fef2f2", "#b91c1c"), "flat": ("#f5f5f4", "#57534e")}
    kinds = {"money": ("#ecfdf3", "#15803d"), "risk": ("#fff7ed", "#b45309"), "info": ("#f5f5f4", "#57534e")}
    cells = []
    for label, value, sub, tone in tiles(h, language):
        bg, fg = colors[tone]
        badge = (f'<span style="background:{bg};color:{fg};border-radius:6px;padding:1px 6px;font-size:12px;'
                 f'font-weight:600">{e(sub)}</span>') if sub else ""
        cells.append(f'<div style="border:1px solid {c.line};'
                     f'border-radius:12px;padding:10px 12px"><div style="font-size:12px;color:{c.muted}">{e(label)}</div>'
                     f'<div style="font-size:19px;font-weight:700;margin:2px 0 4px">{e(value)}</div>'
                     f'{badge}</div>')
    rows = ""
    for i in range(0, len(cells), 3):
        row = cells[i:i + 3]
        # A short last row stretches its last tile across the rest of the width.
        stretch = f' colspan="{4 - len(row)}"' if len(row) < 3 else ""
        tds = [f'<td width="33%"{stretch if j == len(row) - 1 else ""} style="padding:5px;vertical-align:top">{cell}</td>'
               for j, cell in enumerate(row)]
        rows += f"<tr>{''.join(tds)}</tr>"
    alert_html = "".join(
        f'<div style="margin:14px 0 0;padding:10px 12px;background:#fef2f2;border-radius:10px;color:#7f1d1d;'
        f'font-size:14px"><b>{e(t["alert"])}:</b> {e(a)}</div>' for a in alerts(h, language))
    rec_html = ""
    for i, r in enumerate(recs, 1):
        bg, fg = kinds.get(r.get("kind", "info"), kinds["info"])
        impact = (f' <span style="background:{bg};color:{fg};border-radius:999px;padding:1px 8px;font-size:12px;'
                  f'font-weight:600">{e(r["impact"])}</span>') if r.get("impact") else ""
        rec_html += (f'<tr><td style="padding:10px 10px 10px 0;vertical-align:top;border-top:1px solid {c.line}">'
                     f'<div style="width:24px;height:24px;border-radius:12px;background:{c.accent};color:{c.on_accent};'
                     f'font-size:12px;font-weight:700;text-align:center;line-height:24px">{i}</div></td>'
                     f'<td style="padding:10px 0;border-top:1px solid {c.line}"><b>'
                     f'{e(r["title"])}</b>{impact}<div style="font-size:14px;color:{c.muted};margin-top:3px">'
                     f'{e(r["detail"])}</div></td></tr>')
    # Table cells don't take the color of what's around them in every email app.
    table = f'<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="color:{c.text};font-size:15px">'
    return (f'{table}{rows}</table>{alert_html}'
            f'<div style="font-size:16px;font-weight:700;margin:20px 0 4px">{e(t["recommendations"])}</div>'
            f'{table}{rec_html}</table>')


def compose(h: dict[str, Any], recs: list[dict[str, Any]], language: str, name: str | None,
            site_url: str, send_time: str) -> Mail:
    """What the email says."""
    t = TEXT[language]
    hello = t["hello"].format(name=name) if name else t["hello_anon"]
    summary = t["summary"].format(hotel=h["name"], date=long_date(h["today"], language))
    footer = t["footer"].format(time=send_time)
    text = [hello, summary, ""]
    text += [f"- {label}: {value}" + (f" ({sub})" if sub else "") for label, value, sub, _ in tiles(h, language)]
    text += [""] + [f"{t['alert']}: {a}" for a in alerts(h, language)]
    text += ["", t["recommendations"]]
    text += [f"{i}. {r['title']}" + (f" ({r['impact']})" if r.get("impact") else "") + f"\n   {r['detail']}"
             for i, r in enumerate(recs, 1)]
    text += ["", f"{t['open']}: {site_url}", "", footer]
    return Mail(subject=t["subject"].format(hotel=h["name"], occupancy=pct(h.get("occupancy_today")), n=len(recs)),
                title=hello, subtitle=summary, content=lambda colors: _content(h, recs, language, colors),
                text="\n".join(text), button=t["open"], url=site_url, note=footer)


def render(h: dict[str, Any], recs: list[dict[str, Any]], language: str, name: str | None,
           site_url: str, send_time: str, design: Design | None = None) -> tuple[str, str, str]:
    """The email's subject, plain text and HTML."""
    mail = compose(h, recs, language, name, site_url, send_time)
    return mail.subject, render_text(mail, design), render_design(mail, design)


class Digest:
    """Builds and sends the daily email; `run` sends it every morning."""

    CONCURRENCY = 3
    TIMEOUT = 180.0

    def __init__(self, settings: Settings, store: ConversationStore, overviews: Overviews,
                 daily: DailyRecommendations, names=None, mailer: Mailer | None = None, is_active=None):
        self.settings = settings
        self.store = store
        self.overviews = overviews
        self.daily = daily
        self.names = names  # async email -> display name, from the user directory
        self.mailer = mailer or Mailer(settings)
        self.is_active = is_active  # async email -> bool, skips deactivated accounts
        self.zone = daily.zone

    @property
    def available(self) -> bool:
        return self.mailer.available

    async def send_to(self, user: str, language: str, hotel: str | None) -> str:
        """Sends one user their email now; returns the subject."""
        hotels = (await self.overviews.get(user, hotel))["hotels"]
        if not hotels:
            raise LookupError("No hotels for this user.")
        h = next((x for x in hotels if x["hotel_code"] == (hotel or "").upper()), hotels[0])
        recs = (await self.daily.get(user, language, h["hotel_code"]))["recommendations"]
        name = await self.names(user) if self.names else None
        subject, text, body = render(h, recs, language, name, self.settings.site_url, self.settings.digest_time,
                                     self.mailer.design())
        await self.mailer.send(user, subject, text, body)
        return subject

    async def send_all(self) -> int:
        """Today's email to every active subscriber that hasn't had it yet (none while email isn't set up)."""
        if not self.available:
            return 0
        today = datetime.now(self.zone).date().isoformat()
        sem = asyncio.Semaphore(self.CONCURRENCY)

        async def _one(user: str, prefs: dict[str, Any]) -> int:
            if prefs["last_sent"] == today:
                return 0
            if self.is_active and not await self.is_active(user):
                log.info("skipping daily email for inactive user %s", user)
                return 0
            async with sem:
                try:
                    await asyncio.wait_for(
                        self.send_to(user, prefs["language"], prefs["hotel"]),
                        timeout=self.TIMEOUT,
                    )
                    self.store.set_prefs(user, last_sent=today)
                    return 1
                except Exception:
                    log.exception("daily email to %s failed", user)
                    return 0

        results = await asyncio.gather(*(_one(user, prefs) for user, prefs in self.store.subscribers()))
        return sum(results)

    def next_run(self, now: datetime) -> datetime:
        return next_run(now, self.settings.digest_time)
