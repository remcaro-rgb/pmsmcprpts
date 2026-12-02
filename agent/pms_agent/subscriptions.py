"""Report subscriptions the assistant manages in the chat: "send me the revenue report every Monday
at 3:00 AM by WhatsApp, and to the owner too". The tools run in the agent (not on the MCP server)
because subscriptions are saved reports (reports.py) belonging to the signed-in user."""

import re
from collections.abc import Awaitable, Callable
from typing import Any

from .conversations import ConversationStore
from .loop import ToolFailure
from .messages import CHANNELS, Messenger, normalize_address

WEEKDAYS = ("monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday")
SCHEDULES = ("daily", "weekly", "monthly")
MAX_RECIPIENTS = 10
MAX_REPORTS = 100
CLOCK = re.compile(r"([01]?\d|2[0-3]):([0-5]\d)")

RECIPIENT = {
    "type": "object",
    "properties": {
        "channel": {"type": "string", "enum": list(CHANNELS)},
        "address": {"type": "string", "description": "An email address, or a WhatsApp number in international "
                    "format (+57 300 123 4567). Leave it out for the user's own email or WhatsApp number."},
    },
    "required": ["channel"],
}
TOOLS = [
    {
        "name": "subscribe_to_report",
        "description": (
            "Subscribe the user to a report that is sent on a schedule, by email and/or WhatsApp: the "
            "question is asked again on fresh data each time. Use it when the user asks to receive a report "
            "(\"send me the revenue report every Monday at 3:00\"). Write `question` as the complete request "
            "you would answer now (period, hotel, breakdown and the files wanted, like \"revenue report for "
            "the last 7 days with a chart\"), as it must stand alone. Reports are sent at the hotels' time zone. "
            "Ask the user for a WhatsApp number if they want WhatsApp and you don't have one. Other people "
            "get it only if the user names them."),
        "input_schema": {
            "type": "object",
            "properties": {
                "title": {"type": "string", "description": "Short name, like \"Weekly revenue\"."},
                "question": {"type": "string"},
                "schedule": {"type": "string", "enum": list(SCHEDULES),
                             "description": "monthly is the 1st of each month."},
                "weekday": {"type": "string", "enum": list(WEEKDAYS), "description": "For weekly."},
                "time": {"type": "string", "description": "24-hour HH:MM; leave out for the default time."},
                "recipients": {"type": "array", "items": RECIPIENT, "minItems": 1,
                               "description": "Where it goes: the user's own destinations and anyone else they add."},
            },
            "required": ["title", "question", "schedule", "recipients"],
        },
    },
    {
        "name": "list_report_subscriptions",
        "description": "The user's scheduled reports: id, title, schedule, time and recipients.",
        "input_schema": {"type": "object", "properties": {}},
    },
    {
        "name": "change_report_subscription",
        "description": ("Change a scheduled report: its schedule, weekday, time or title, replace its recipients "
                        "(the whole list), or add_recipients / remove_recipients to adjust the list."),
        "input_schema": {
            "type": "object",
            "properties": {
                "id": {"type": "string"},
                "title": {"type": "string"},
                "schedule": {"type": "string", "enum": list(SCHEDULES)},
                "weekday": {"type": "string", "enum": list(WEEKDAYS)},
                "time": {"type": "string"},
                "recipients": {"type": "array", "items": RECIPIENT, "minItems": 1},
                "add_recipients": {"type": "array", "items": RECIPIENT},
                "remove_recipients": {"type": "array", "items": RECIPIENT},
            },
            "required": ["id"],
        },
    },
    {
        "name": "cancel_report_subscription",
        "description": "Stop a scheduled report for good (deletes the saved report).",
        "input_schema": {"type": "object", "properties": {"id": {"type": "string"}}, "required": ["id"]},
    },
]
NAMES = {t["name"] for t in TOOLS}


class SubscriptionTools:
    """`contacts` finds a user's own phone number (the user directory)."""

    def __init__(self, store: ConversationStore, messenger: Messenger, default_time: str,
                 contacts: Callable[[str], Awaitable[str | None]] | None = None):
        self.store = store
        self.messenger = messenger
        self.default_time = default_time
        self.contacts = contacts

    def definitions(self) -> list[dict[str, Any]]:
        return [{**t, "eager_input_streaming": True} for t in TOOLS]

    async def call(self, name: str, args: dict[str, Any], user: str | None, language: str,
                   hotel: str | None) -> dict[str, Any]:
        """The tool's result; raises ToolFailure with what to tell the user."""
        if not user:
            raise ToolFailure("Subscriptions need a signed-in user.")
        if name == "subscribe_to_report":
            return await self.subscribe(user, args, language, hotel)
        if name == "list_report_subscriptions":
            return {"subscriptions": [self.view(r) for r in self.store.reports(user) if r["schedule"] != "none"]}
        report = self.store.report(user, str(args.get("id", "")))
        if report is None or report["schedule"] == "none":
            raise ToolFailure("No scheduled report with that id; list them first.")
        if name == "cancel_report_subscription":
            self.store.delete_report(user, report["id"])
            return {"cancelled": report["title"]}
        return await self.change(user, report, args)

    async def resolve(self, user: str, items: list[dict[str, Any]]) -> list[dict[str, str]]:
        out: list[dict[str, str]] = []
        for item in items:
            channel, address = item.get("channel"), (item.get("address") or "").strip()
            if channel not in CHANNELS:
                raise ToolFailure(f"Unknown channel {channel!r}: use email or whatsapp.")
            if not address:
                address = user if channel == "email" else (await self.contacts(user) if self.contacts else None) or ""
                if not address:
                    raise ToolFailure("The user's own WhatsApp number isn't on file: ask them for it.")
            try:
                address = normalize_address(channel, address)
            except ValueError as e:
                raise ToolFailure(str(e)) from None
            if not self.messenger.available(channel):
                raise ToolFailure("Email isn't set up on this server (SMTP), so reports can't be sent by email.")
            entry = {"channel": channel, "address": address}
            if entry not in out:
                out.append(entry)
        return out

    def clock(self, value: str) -> str:
        match = CLOCK.fullmatch(value.strip())
        if not match:
            raise ToolFailure(f"{value!r} is not a time: use 24-hour HH:MM.")
        return f"{int(match[1]):02d}:{match[2]}"

    async def subscribe(self, user: str, args: dict[str, Any], language: str, hotel: str | None) -> dict[str, Any]:
        recipients = await self.resolve(user, args.get("recipients") or [])
        if not recipients:
            raise ToolFailure("Say where to send it (email and/or WhatsApp).")
        if len(recipients) > MAX_RECIPIENTS:
            raise ToolFailure(f"At most {MAX_RECIPIENTS} recipients per report.")
        if len(self.store.reports(user)) >= MAX_REPORTS:
            raise ToolFailure(f"You can keep up to {MAX_REPORTS} reports.")
        schedule = args.get("schedule")
        if schedule not in SCHEDULES:
            raise ToolFailure("The schedule must be daily, weekly or monthly.")
        weekday = WEEKDAYS.index(args["weekday"]) if args.get("weekday") in WEEKDAYS else 0
        at = self.clock(args["time"]) if args.get("time") else ""
        question = str(args.get("question") or "").strip()
        if not question:
            raise ToolFailure("The question is empty.")
        report = self.store.create_report(user, str(args.get("title") or question), question, hotel, language,
                                          schedule, weekday, at, recipients)
        return {"subscribed": self.view(report)}

    async def change(self, user: str, report: dict[str, Any], args: dict[str, Any]) -> dict[str, Any]:
        changes: dict[str, Any] = {}
        if args.get("title"):
            changes["title"] = args["title"]
        if args.get("schedule"):
            if args["schedule"] not in SCHEDULES:
                raise ToolFailure("The schedule must be daily, weekly or monthly.")
            changes["schedule"] = args["schedule"]
        if args.get("weekday"):
            if args["weekday"] not in WEEKDAYS:
                raise ToolFailure("Unknown weekday.")
            changes["weekday"] = WEEKDAYS.index(args["weekday"])
        if args.get("time"):
            changes["time"] = self.clock(args["time"])
        current = report["recipients"] or [{"channel": "email", "address": user}]
        recipients = await self.resolve(user, args["recipients"]) if args.get("recipients") else list(current)
        recipients += [r for r in await self.resolve(user, args.get("add_recipients") or []) if r not in recipients]
        removed = await self.resolve_known(user, args.get("remove_recipients") or [])
        recipients = [r for r in recipients if r not in removed]
        if recipients != current:
            if not recipients:
                raise ToolFailure("A report needs at least one recipient; cancel it instead.")
            if len(recipients) > MAX_RECIPIENTS:
                raise ToolFailure(f"At most {MAX_RECIPIENTS} recipients per report.")
            changes["recipients"] = recipients
        updated = self.store.update_report(user, report["id"], **changes)
        return {"updated": self.view(updated)}

    async def resolve_known(self, user: str, items: list[dict[str, Any]]) -> list[dict[str, str]]:
        """Recipients to remove: valid addresses, whether or not this server can send to them now."""
        out = []
        for item in items:
            channel, address = item.get("channel"), (item.get("address") or "").strip()
            if channel not in CHANNELS:
                raise ToolFailure("Name the channel and address to remove.")
            if not address:
                address = user if channel == "email" else (await self.contacts(user) if self.contacts else None) or ""
            try:
                out.append({"channel": channel, "address": normalize_address(channel, address)})
            except ValueError as e:
                raise ToolFailure(str(e)) from None
        return out

    def view(self, report: dict[str, Any]) -> dict[str, Any]:
        return {"id": report["id"], "title": report["title"], "question": report["question"],
                "schedule": report["schedule"],
                "weekday": WEEKDAYS[report["weekday"]] if report["schedule"] == "weekly" else None,
                "time": report["time"] or self.default_time, "recipients": report["recipients"],
                "hotel": report["hotel"]}
