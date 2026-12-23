"""Example emails, to preview a design and to send a test: made-up figures of a hotel that isn't
one of the user's and a password and a link that don't work, put together by the same code as the real ones."""

from datetime import date, timedelta
from typing import Literal

from . import account_mails, digest, reports
from .mail_design import Mail

Kind = Literal["daily", "task", account_mails.AccountKind]
PREFIX = {"en": "[Test] ", "es": "[Prueba] "}
PASSWORD = "Kq7m-Xw3p-Rt9z"
LINK = {"en": "example", "es": "ejemplo"}
HOTEL = {
    "hotel_code": "DEMO", "name": "Hotel Demo", "currency": "COP",
    "occupancy_today": 0.784, "occupancy_today_change_pp": 0.041, "arrivals_today": 14, "departures_today": 9,
    "adr_period": 412_300, "adr_period_change": 0.082, "revpar_period": 318_900, "revpar_period_change": 0.125,
    "revenue_period": 186_400_000, "revenue_period_change": -0.12, "gross_revenue_period": 248_900_000,
    "gross_revenue_period_change": 0.167, "occupancy_next_30": 0.612, "revenue_next_30": 527_000_000,
    "alerts": [{"key": "revenue", "value": -0.12}],
}
RECOMMENDATIONS = {
    "en": [
        {"title": "Raise the rate for the holiday weekend", "impact": "+COP 9.8 M", "kind": "money",
         "detail": "Saturday is 92% booked, 11 points more than a year ago. Raise the last rooms by 12%."},
        {"title": "Win back direct bookings", "impact": "-18 pp", "kind": "risk",
         "detail": "Only 21% of next month's bookings are direct, against 39% a year ago."},
        {"title": "Prepare for Friday's arrivals", "impact": "42 arrivals", "kind": "info",
         "detail": "It's the busiest check-in day of the week: plan one more person at the front desk."},
    ],
    "es": [
        {"title": "Sube la tarifa del puente festivo", "impact": "+COP 9.8 M", "kind": "money",
         "detail": "El sábado está reservado al 92%, 11 puntos más que hace un año. Sube 12% las últimas habitaciones."},
        {"title": "Recupera las reservas directas", "impact": "-18 pp", "kind": "risk",
         "detail": "Solo el 21% de las reservas del próximo mes son directas, frente al 39% de hace un año."},
        {"title": "Prepara las llegadas del viernes", "impact": "42 llegadas", "kind": "info",
         "detail": "Es el día con más entradas de la semana: suma una persona en la recepción."},
    ],
}
TASK = {
    "en": ("Occupancy of the next 7 days", """The hotel is **81.3%** booked for the next 7 days, 6 points above last year.

| Day | Rooms booked | Occupancy |
|---|---|---|
| Friday | 104 | 86.7% |
| Saturday | 110 | 91.7% |
| Sunday | 79 | 65.8% |

- Saturday is almost full: keep the last rooms for direct bookings.
- Sunday has room for a late check-out offer.""", "Occupancy.xlsx"),
    "es": ("Ocupación de los próximos 7 días", """El hotel está reservado al **81.3%** en los próximos 7 días, 6 puntos más que el año pasado.

| Día | Habitaciones reservadas | Ocupación |
|---|---|---|
| Viernes | 104 | 86.7% |
| Sábado | 110 | 91.7% |
| Domingo | 79 | 65.8% |

- El sábado está casi lleno: guarda las últimas habitaciones para reservas directas.
- El domingo hay espacio para ofrecer salida tardía.""", "Ocupacion.xlsx"),
}


def sample(kind: Kind, language: str, name: str, email: str, site_url: str, send_time: str, today: date | None = None) -> Mail:
    today = today or date.today()
    day = today.isoformat()
    if kind == "daily":
        return digest.compose({**HOTEL, "today": day}, RECOMMENDATIONS[language], language, name, site_url, send_time)
    if kind != "task":
        secret = {"password": PASSWORD, "until": today + timedelta(days=7)} if kind in ("welcome", "password_reset") else {}
        return account_mails.compose(kind, language, name, email, site_url, token=LINK[language], **secret)
    title, answer, attached = TASK[language]
    task = {"title": title, "language": language, "schedule": "daily", "weekday": 0, "time": send_time}
    return reports.compose(task, answer, [(attached, "", b"")], site_url, day)
