"""Scheduled tasks ("Programar tareas") the assistant manages in the chat: "email me next week's
occupancy every day", or, after it made a deck, "send me this presentation up to date every Sunday
at 9 PM". A task is a saved report (reports.py) with a schedule and recipients. The tools run in the
agent, not on the MCP server, because tasks belong to the signed-in user."""

import json
import re
from collections.abc import Awaitable, Callable
from datetime import UTC, datetime
from typing import Any
from zoneinfo import ZoneInfo

from .conversations import ConversationStore
from .loop import ToolContext, ToolFailure
from .messages import CHANNELS, Messenger, normalize_address
from .scheduler import valid_zone
from .uploads import UploadStore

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
        "name": "schedule_task",
        "description": (
            "Schedule a task for the user: a request that is done again on fresh data every day, week or "
            "month, with the answer and its files sent by email and/or WhatsApp. Use it when the user asks to "
            "receive something regularly (\"email me the next 7 days' occupancy every day\", \"send me this "
            "presentation, up to date, every Sunday at 9 PM\"). Write `request` as the complete request you "
            "would answer now (hotel, period relative to the day it runs, breakdown, files wanted), as it must "
            "stand alone. To send a document made in this conversation again, pass its file_id in "
            "document_file_id: the task keeps how it was made and makes it again with the same structure and "
            "current figures. Times are on the user's clock. Ask the user for a WhatsApp number if they want "
            "WhatsApp and you don't have one. Other people get it only if the user names them."),
        "input_schema": {
            "type": "object",
            "properties": {
                "title": {"type": "string", "description": "Short name, like \"Weekly sales deck\"."},
                "request": {"type": "string"},
                "document_file_id": {"type": "string", "description": "The file_id in the result of the tool "
                                     "that made the document to send again."},
                "schedule": {"type": "string", "enum": list(SCHEDULES),
                             "description": "monthly is the 1st of each month."},
                "weekday": {"type": "string", "enum": list(WEEKDAYS), "description": "For weekly."},
                "time": {"type": "string", "description": "24-hour HH:MM; leave out for the default time."},
                "recipients": {"type": "array", "items": RECIPIENT, "minItems": 1,
                               "description": "Where it goes: the user's own email unless they say otherwise, "
                               "and anyone else they name."},
            },
            "required": ["title", "request", "schedule", "recipients"],
        },
    },
    {
        "name": "list_scheduled_tasks",
        "description": "The user's scheduled tasks: id, title, schedule, next run, how the last one went and recipients.",
        "input_schema": {"type": "object", "properties": {}},
    },
    {
        "name": "change_scheduled_task",
        "description": ("Change a scheduled task: its request, schedule, weekday, time or title, pause or resume it, "
                        "replace its recipients (the whole list), or add_recipients / remove_recipients to adjust the list."),
        "input_schema": {
            "type": "object",
            "properties": {
                "id": {"type": "string"},
                "title": {"type": "string"},
                "request": {"type": "string"},
                "schedule": {"type": "string", "enum": list(SCHEDULES)},
                "weekday": {"type": "string", "enum": list(WEEKDAYS)},
                "time": {"type": "string"},
                "paused": {"type": "boolean"},
                "recipients": {"type": "array", "items": RECIPIENT, "minItems": 1},
                "add_recipients": {"type": "array", "items": RECIPIENT},
                "remove_recipients": {"type": "array", "items": RECIPIENT},
            },
            "required": ["id"],
        },
    },
    {
        "name": "cancel_scheduled_task",
        "description": "Delete a scheduled task for good. To stop it for a while, pause it instead.",
        "input_schema": {"type": "object", "properties": {"id": {"type": "string"}}, "required": ["id"]},
    },
]


class TaskError(ToolFailure):
    """A task that can't be saved. The message is for the assistant; `code` picks the website's
    (prompts.MESSAGES, with `params`)."""

    def __init__(self, message: str, code: str, **params: Any):
        super().__init__(message)
        self.code, self.params = code, params


# ---------- repeating a document made in the chat ----------

DOCUMENT_TOOLS = ("make_presentation", "make_report", "make_spreadsheet", "fill_spreadsheet")
RESULT_ID = re.compile(r"\b(ds_[0-9a-f]{16}|[0-9a-f]{32})\b")
MAX_RECIPE_CHARS = 60_000


def _results(messages: list[dict[str, Any]]) -> "tuple[list[dict[str, Any]], dict[str, dict[str, Any]]]":
    """The conversation's tool calls in order, and each one's result by the call's id."""
    calls, results = [], {}
    for message in messages:
        if not isinstance(message["content"], list):
            continue
        for block in message["content"]:
            if block.get("type") == "tool_use":
                calls.append(block)
            elif block.get("type") == "tool_result" and not block.get("is_error"):
                text = block["content"] if isinstance(block["content"], str) else ""
                try:
                    value = json.loads(text)
                except ValueError:  # a long result is cut off; its dataset_id comes first
                    cut = re.match(r'\{"dataset_id":"(ds_[0-9a-f]{16})"', text)
                    value = {"dataset_id": cut[1]} if cut else None
                if isinstance(value, dict):
                    results[block["tool_use_id"]] = value
    return calls, results


def documents_in(messages: list[dict[str, Any]]) -> dict[str, str]:
    """The documents made in a conversation: file_id -> file name, oldest first."""
    calls, results = _results(messages)
    files = [results[c["id"]].get("file") for c in calls if c["name"] in DOCUMENT_TOOLS and c["id"] in results]
    return {f["file_id"]: f["filename"] for f in files if isinstance(f, dict) and "file_id" in f}


def document_recipe(messages: list[dict[str, Any]], file_id: str) -> dict[str, Any] | None:
    """How a document in the conversation was made: the call that made it and, before it, the queries
    and charts it reads from. None if the conversation didn't make it."""
    calls, results = _results(messages)
    made_by: dict[str, dict[str, Any]] = {}  # dataset, chart or file id -> the call that made it
    for call in calls:
        result = results.get(call["id"], {})
        file = result.get("file") if isinstance(result.get("file"), dict) else {}
        for key in (result.get("dataset_id") if call["name"] != "get_dataset" else None, result.get("chart_id"),
                    file.get("file_id")):
            if key:
                made_by[key] = call
    target = made_by.get(file_id)
    if target is None or target["name"] not in DOCUMENT_TOOLS:
        return None

    needed: list[dict[str, Any]] = []

    def need(call: dict[str, Any]) -> None:
        if call in needed:
            return
        for ref in RESULT_ID.findall(json.dumps(call["input"])):
            if ref in made_by and made_by[ref] is not call:
                need(made_by[ref])
        needed.append(call)

    need(target)
    step_of = {id(call): i for i, call in enumerate(needed, 1)}
    names = {ref: f"<result of step {step_of[id(call)]}>" for ref, call in made_by.items() if id(call) in step_of}
    upload = target["input"].get("file_id") if target["name"] == "fill_spreadsheet" else None
    if upload:
        names[upload] = "<the attached template>"
    steps = [{"tool": call["name"],
              "input": json.loads(RESULT_ID.sub(lambda m: names.get(m[1], m[1]), json.dumps(call["input"])))}
             for call in needed]
    return {"filename": results[target["id"]]["file"]["filename"], "made": datetime.now(UTC).date().isoformat(),
            "steps": steps, **({"upload": upload} if upload else {})}


def recipe_note(document: dict[str, Any], template: dict[str, Any] | None = None) -> str:
    """What a task's run is told about the document it makes again, after its request."""
    steps = "\n".join(f"{i}. {s['tool']} {json.dumps(s['input'], ensure_ascii=False)}"
                      for i, s in enumerate(document["steps"], 1))
    attached = (f"\nThe attached template is {json.dumps(template['filename'], ensure_ascii=False)}, "
                f"file_id {template['file_id']}.") if template else ""
    return (f"\n\n<document_to_repeat>\nThis request makes {json.dumps(document['filename'], ensure_ascii=False)} "
            f"again. It was made on {document['made']} with these steps:\n{steps}{attached}\n</document_to_repeat>")


# ---------- the assistant's tools ----------

class TaskTools:
    """`contacts` finds a user's own phone number (the user directory)."""

    def __init__(self, store: ConversationStore, messenger: Messenger, uploads: UploadStore | None = None,
                 contacts: Callable[[str], Awaitable[str | None]] | None = None):
        self.store = store
        self.messenger = messenger
        self.uploads = uploads
        self.contacts = contacts

    def definitions(self) -> list[dict[str, Any]]:
        return [{**t, "eager_input_streaming": True} for t in TOOLS]

    async def call(self, name: str, args: dict[str, Any], ctx: ToolContext) -> dict[str, Any]:
        """The tool's result; raises ToolFailure with what to tell the user."""
        user = ctx.user
        if not user:
            raise ToolFailure("Scheduled tasks need a signed-in user.")
        if name == "schedule_task":
            return await self.schedule(user, args, ctx)
        if name == "list_scheduled_tasks":
            return {"tasks": [self.view(r) for r in self.store.reports(user) if r["schedule"] != "none"]}
        report = self.store.report(user, str(args.get("id", "")))
        if report is None or report["schedule"] == "none":
            raise ToolFailure("No scheduled task with that id; list them first.")
        if name == "cancel_scheduled_task":
            self.store.delete_report(user, report["id"])
            return {"cancelled": report["title"]}
        return await self.change(user, report, args)

    async def resolve(self, user: str, items: list[dict[str, Any]], check: bool = True) -> list[dict[str, str]]:
        """Recipients in canonical form, without repeats; an empty address is the user's own. `check`:
        this server has to be able to send to them."""
        out: list[dict[str, str]] = []
        for item in items:
            channel, address = item.get("channel"), (item.get("address") or "").strip()
            if channel not in CHANNELS:
                raise TaskError(f"Unknown channel {channel!r}: use email or whatsapp.", "task_recipient", address=address)
            if not address:
                address = user if channel == "email" else (await self.contacts(user) if self.contacts else None) or ""
                if not address:
                    raise TaskError("The user's own WhatsApp number isn't on file: ask them for it.", "task_no_phone")
            try:
                address = normalize_address(channel, address)
            except ValueError as e:
                raise TaskError(str(e), "task_recipient", address=address) from None
            if check and not self.messenger.available(channel):
                raise TaskError("Email isn't set up on this server (an administrator does it in the Admin page, under "
                                "Notification settings), so tasks can't be sent by email.", "no_digest")
            entry = {"channel": channel, "address": address}
            if entry not in out:
                out.append(entry)
        if len(out) > MAX_RECIPIENTS:
            raise TaskError(f"At most {MAX_RECIPIENTS} recipients per task.", "task_recipients", n=MAX_RECIPIENTS)
        return out

    def clock(self, value: str) -> str:
        match = CLOCK.fullmatch(value.strip())
        if not match:
            raise ToolFailure(f"{value!r} is not a time: use 24-hour HH:MM.")
        return f"{int(match[1]):02d}:{match[2]}"

    def document(self, messages: list[dict[str, Any]], file_id: str,
                 user: str | None) -> "tuple[dict[str, Any], tuple[str, bytes] | None]":
        """How the document was made, and a copy of the attached file it was filled from (attached
        files are only kept a day)."""
        recipe = document_recipe(messages, file_id)
        if recipe is None:
            made = documents_in(messages)
            raise TaskError("No document with that file_id was made in this conversation. "
                            + (f"Documents made here (file_id: name): {json.dumps(made, ensure_ascii=False)}."
                               if made else "Make it first, then schedule it."), "task_document")
        upload = recipe.pop("upload", None)
        if len(json.dumps(recipe)) > MAX_RECIPE_CHARS:
            raise TaskError("The document is too large to repeat: schedule it with a request that describes it instead.",
                            "task_document")
        template = None
        if upload:
            template = self.uploads.read(upload, user) if self.uploads else None
            if template is None:
                raise TaskError("The attached file this document was filled from has expired: ask the user to attach "
                                "it again and make the document again, then schedule it.", "upload_missing")
        return recipe, template

    async def schedule(self, user: str, args: dict[str, Any], ctx: ToolContext) -> dict[str, Any]:
        recipients = await self.resolve(user, args.get("recipients") or [])
        if not recipients:
            raise ToolFailure("Say where to send it (email and/or WhatsApp).")
        if len(self.store.reports(user)) >= MAX_REPORTS:
            raise ToolFailure(f"The user can keep up to {MAX_REPORTS} reports and tasks.")
        schedule = args.get("schedule")
        if schedule not in SCHEDULES:
            raise ToolFailure("The schedule must be daily, weekly or monthly.")
        if schedule == "weekly" and args.get("weekday") not in WEEKDAYS:
            raise ToolFailure("Say which day of the week (weekday).")
        weekday = WEEKDAYS.index(args["weekday"]) if args.get("weekday") in WEEKDAYS else 0
        at = self.clock(args["time"]) if args.get("time") else ""
        request = str(args.get("request") or "").strip()
        if not request:
            raise ToolFailure("The request is empty.")
        document = template = None
        if args.get("document_file_id"):
            document, template = self.document(ctx.messages, str(args["document_file_id"]), user)
        report = self.store.create_report(
            user, str(args.get("title") or request), request, ctx.hotel, ctx.language, schedule, weekday, at, recipients,
            ctx.timezone if valid_zone(ctx.timezone) else "", document, template)
        return self.result("scheduled", report)

    async def change(self, user: str, report: dict[str, Any], args: dict[str, Any]) -> dict[str, Any]:
        changes: dict[str, Any] = {}
        if args.get("title"):
            changes["title"] = args["title"]
        if str(args.get("request") or "").strip():
            changes["question"] = args["request"].strip()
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
        if isinstance(args.get("paused"), bool):
            changes["paused"] = args["paused"]
        current = report["recipients"] or [{"channel": "email", "address": user}]
        recipients = await self.resolve(user, args["recipients"]) if args.get("recipients") else list(current)
        recipients += [r for r in await self.resolve(user, args.get("add_recipients") or []) if r not in recipients]
        removed = await self.resolve(user, args.get("remove_recipients") or [], check=False)
        recipients = [r for r in recipients if r not in removed]
        if recipients != current:
            if not recipients:
                raise ToolFailure("A task needs at least one recipient; pause or cancel it instead.")
            if len(recipients) > MAX_RECIPIENTS:
                raise ToolFailure(f"At most {MAX_RECIPIENTS} recipients per task.")
            changes["recipients"] = recipients
        return self.result("updated", self.store.update_report(user, report["id"], **changes))

    def result(self, what: str, report: dict[str, Any]) -> dict[str, Any]:
        out = {what: self.view(report)}
        if self.messenger.simulated and any(r["channel"] == "whatsapp" for r in report["recipients"]):
            out["note"] = ("WhatsApp isn't connected to a provider on this server yet, so WhatsApp messages are "
                           "only simulated: tell the user they won't arrive until it's connected.")
        return out

    def view(self, report: dict[str, Any]) -> dict[str, Any]:
        zone = ZoneInfo(report["timezone"])
        next_run = datetime.fromtimestamp(report["next_run"], zone) if report["next_run"] else None
        return {"id": report["id"], "title": report["title"], "request": report["question"],
                "schedule": report["schedule"],
                "weekday": WEEKDAYS[report["weekday"]] if report["schedule"] == "weekly" else None,
                "time": report["time"], "timezone": report["timezone"], "paused": report["paused"],
                "next_run": next_run.strftime("%A %Y-%m-%d %H:%M") if next_run else None,
                "recipients": report["recipients"], "hotel": report["hotel"], "document": report["document"],
                "last_run": report["last_run"], "last_status": report["last_status"]}
