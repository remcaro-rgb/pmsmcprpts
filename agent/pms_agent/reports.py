"""Saved reports: a question kept to ask again on fresh data, from the sidebar, or as a scheduled
task that sends the answer every day, week or month (with its charts and files attached)."""

import asyncio
import html
import json
import logging
import re
from datetime import UTC, datetime, timedelta
from pathlib import Path
from time import monotonic
from typing import Any
from zoneinfo import ZoneInfo

from .config import Settings
from .conversations import Conversation, ConversationStore
from .google_files import GoogleFiles
from .loop import ChatAgent
from .messages import Messenger, whatsapp_text
from .prompts import MESSAGES
from .tasks import recipe_note
from .uploads import UploadStore, attachment_note

log = logging.getLogger(__name__)

SCHEDULES = ("none", "daily", "weekly", "monthly")
BULLET = re.compile(r"^\s*([-*•]|\d+[.)])\s+")

TEXT = {
    "en": {"subject": "{title} · {date}", "open": "Open Hotel Super Intelligence",
           "footer": "A scheduled task, sent {when}. Change it or stop it under Scheduled tasks in the website's sidebar.",
           "footer_none": "A saved report, sent on request.",
           "daily": "every day at {time}", "weekly": "every {day} at {time}", "monthly": "on the 1st of every month at {time}",
           "days": ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"],
           "attached": "Attached: {files}."},
    "es": {"subject": "{title} · {date}", "open": "Abrir Hotel Super Intelligence",
           "footer": "Una tarea programada, enviada {when}. Cámbiala o detenla en Programar tareas, en la barra lateral del sitio.",
           "footer_none": "Un reporte guardado, enviado a pedido.",
           "daily": "todos los días a las {time}", "weekly": "todos los {day} a las {time}",
           "monthly": "el día 1 de cada mes a las {time}",
           "days": ["lunes", "martes", "miércoles", "jueves", "viernes", "sábados", "domingos"],
           "attached": "Adjuntos: {files}."},
}


def strip_suggestions(text: str) -> str:
    at = text.rfind("```suggestions")
    return text[:at].rstrip() if at >= 0 else text


def _inline(s: str) -> str:
    s = html.escape(s)
    s = re.sub(r"\*\*(.+?)\*\*", r"<b>\1</b>", s)
    return re.sub(r"`([^`]+)`", r"<code>\1</code>", s)


def markdown_html(text: str) -> str:
    """The Markdown the assistant writes (paragraphs, headings, lists, tables, bold) as email HTML."""
    out: list[str] = []
    blocks = re.split(r"\n\s*\n", text.strip())
    for block in blocks:
        lines = [ln for ln in block.split("\n") if ln.strip()]
        if not lines:
            continue
        if all(ln.strip().startswith("|") for ln in lines) and len(lines) >= 2:
            rows = [[c.strip() for c in ln.strip().strip("|").split("|")] for ln in lines]
            rows = [r for r in rows if not all(re.fullmatch(r":?-{2,}:?", c) for c in r)]
            head, *body = rows
            th = "".join(f'<th style="text-align:left;padding:6px 10px;border-bottom:1px solid #e7e5e4;'
                         f'color:#78716c;font-size:13px">{_inline(c)}</th>' for c in head)
            trs = "".join("<tr>" + "".join(f'<td style="padding:6px 10px;border-bottom:1px solid #f0efed;'
                                           f'font-size:14px">{_inline(c)}</td>' for c in r) + "</tr>" for r in body)
            out.append(f'<table cellpadding="0" cellspacing="0" style="border-collapse:collapse;margin:8px 0">'
                       f"<tr>{th}</tr>{trs}</table>")
        elif all(BULLET.match(ln) for ln in lines):
            items = "".join(f"<li>{_inline(BULLET.sub('', ln))}</li>" for ln in lines)
            out.append(f'<ul style="margin:8px 0;padding-left:20px">{items}</ul>')
        elif lines[0].startswith("#"):
            out.append(f'<h3 style="font-size:16px;margin:14px 0 4px">{_inline(lines[0].lstrip("# "))}</h3>')
            if lines[1:]:
                out.append(f'<p style="margin:8px 0">{"<br>".join(_inline(ln) for ln in lines[1:])}</p>')
        else:
            out.append(f'<p style="margin:8px 0">{"<br>".join(_inline(ln) for ln in lines)}</p>')
    return "\n".join(out)


class RunError(RuntimeError):
    """A run that produced nothing to send. `code` says why on the website: answer, document, timeout
    or send."""

    def __init__(self, code: str, message: str = ""):
        super().__init__(message or code)
        self.code = code


async def run_report(agent: ChatAgent, settings: Settings, owner: str | None, report: dict[str, Any],
                     note: str = "", google: GoogleFiles | None = None) -> tuple[str, list[tuple[str, str, bytes]]]:
    """Asks the report's question on today's data, as its owner: the answer's text and its files.
    `note` follows the question (how the document it repeats was made). Google files linked in the
    question are read again each time."""
    conv = Conversation(f"report_{report['id']}", owner)
    question = report["question"]
    if google:
        copies, unopened = await google.attach(owner, question, [])
        reasons = MESSAGES[report["language"]]
        question += attachment_note(copies, [(link, reasons[code]) for link, code in unopened])
    texts: list[str] = []
    files: dict[str, tuple[str, str, bytes]] = {}
    embedded = ""  # what the documents were made from
    error = None
    async with conv.lock:
        async for ev in agent.run_turn(conv, question + note, owner, report["language"], report["hotel"],
                                       report["period"], scheduled=True):
            data = ev["data"]
            if ev["event"] == "text":
                texts.append(data["text"])
            elif ev["event"] == "tool_call":
                texts.append("\n\n")
                if data["name"] in ("make_presentation", "make_report"):
                    embedded += json.dumps(data["input"])
            elif ev["event"] == "tool_result" and not data.get("is_error"):
                info = data["result"].get("file") if isinstance(data["result"], dict) else None
                path = Path(settings.artifacts_dir) / str(info.get("file_id", "")) if info else None
                if path and re.fullmatch(r"[0-9a-f]{32}", path.name) and path.is_file():
                    meta = json.loads((path.parent / f"{path.name}.json").read_text())
                    files[path.name] = (meta["filename"], meta["mime"], path.read_bytes())
            elif ev["event"] in ("error", "refusal"):
                error = data.get("message")
    answer = strip_suggestions("".join(texts)).strip()
    if error or not (answer or files):  # half an answer isn't sent
        raise RunError("answer", error or "The answer was empty.")
    # A chart that went into a deck or a report isn't attached again on its own.
    return answer, [f for file_id, f in files.items() if file_id not in embedded]


def render(report: dict[str, Any], answer: str, files: list[tuple[str, str, bytes]], site_url: str,
           today: str) -> tuple[str, str, str]:
    t = TEXT.get(report["language"], TEXT["en"])
    subject = t["subject"].format(title=report["title"], date=today)
    footer = t["footer_none"] if report["schedule"] == "none" else t["footer"].format(
        when=t[report["schedule"]].format(time=report["time"], day=t["days"][report["weekday"]]))
    attached = t["attached"].format(files=", ".join(f[0] for f in files)) if files else ""
    text = f"{report['title']}\n\n{answer}\n\n{attached}\n\n{t['open']}: {site_url}\n\n{footer}".replace("\n\n\n", "\n\n")
    body = f"""<!doctype html><html><body style="margin:0;background:#eceae7;font-family:Inter,Segoe UI,Roboto,Helvetica,Arial,sans-serif;color:#1c1917">
<table width="100%" cellpadding="0" cellspacing="0" style="background:#eceae7;padding:24px 0"><tr><td align="center">
<table width="640" cellpadding="0" cellspacing="0" style="max-width:640px;width:100%;background:#ffffff;border-radius:16px;padding:24px"><tr><td style="font-size:15px;line-height:1.5">
<div style="font-size:15px;font-weight:700;margin-bottom:14px"><span style="display:inline-block;background:#1d4ed8;color:#fff;border-radius:8px;padding:4px 7px;margin-right:8px;font-size:13px">HS</span>Hotel Super Intelligence</div>
<div style="font-size:20px;font-weight:700">{html.escape(report["title"])}</div>
<div style="font-size:13px;color:#78716c;margin-bottom:8px">{html.escape(today)}</div>
{markdown_html(answer)}
{f'<p style="font-size:13px;color:#57534e">📎 {html.escape(attached)}</p>' if attached else ""}
<div style="text-align:center;margin:20px 0 6px"><a href="{html.escape(site_url)}" style="display:inline-block;background:#2563eb;color:#ffffff;text-decoration:none;font-weight:600;border-radius:10px;padding:11px 20px">{html.escape(t["open"])}</a></div>
<div style="font-size:12px;color:#78716c;text-align:center;margin-top:14px">{html.escape(footer)}</div>
</td></tr></table></td></tr></table></body></html>"""
    return subject, text, body


class Reports:
    """Runs saved reports and scheduled tasks and sends them (email and/or WhatsApp); `start_due`
    starts the tasks whose time has come."""

    CONCURRENCY = 3
    TIMEOUT = 600.0  # a deck takes a few minutes
    RETRIES = 2  # after a failed run, before waiting for the next scheduled time
    RETRY_AFTER = 600.0

    def __init__(self, settings: Settings, store: ConversationStore, agent: ChatAgent, sender=None,
                 messenger: Messenger | None = None, is_active=None, uploads: UploadStore | None = None,
                 google: GoogleFiles | None = None):
        self.settings = settings
        self.store = store
        self.agent = agent
        self.messenger = messenger or Messenger(settings, email_sender=sender)  # sender replaces send_email (tests)
        self.is_active = is_active  # async email -> bool, skips deactivated accounts
        self.uploads = uploads or UploadStore(settings.artifacts_dir)
        self.google = google  # opens the Google files a question links to
        self.running: dict[str, asyncio.Task[bool]] = {}  # scheduled runs under way, by report id
        self.slots = asyncio.Semaphore(self.CONCURRENCY)

    @property
    def available(self) -> bool:
        return self.messenger.available("email")

    async def send(self, owner: str, report: dict[str, Any], now: datetime | None = None) -> str:
        """Runs the report now, sends it to its recipients (its owner's email if it has none) and
        records how it went; returns the subject. Raises RunError if it reached nobody."""
        try:
            subject, failed = await asyncio.wait_for(self._send(owner, report, now), timeout=self.TIMEOUT)
        except Exception as e:
            code = e.code if isinstance(e, RunError) else "timeout" if isinstance(e, TimeoutError) else "answer"
            self.store.record_run(report["id"], "error", code, now)
            raise e if isinstance(e, RunError) else RunError(code, str(e)) from e
        self.store.record_run(report["id"], "partial" if failed else "ok", ", ".join(failed), now)
        return subject

    async def _send(self, owner: str, report: dict[str, Any], now: datetime | None) -> tuple[str, list[str]]:
        document, template = await asyncio.to_thread(self.store.report_document, report["id"])
        note = ""
        if document:
            # The template goes back among the user's attached files, where the tools read it.
            attached = await asyncio.to_thread(self.uploads.save, owner, *template) if template else None
            note = recipe_note(document, attached)
        answer, files = await run_report(self.agent, self.settings, owner, report, note, self.google)
        if document and not any(name.rsplit(".", 1)[-1] == document["filename"].rsplit(".", 1)[-1] for name, _, _ in files):
            raise RunError("document", f"{document['filename']} wasn't made.")
        today = (now or datetime.now(UTC)).astimezone(ZoneInfo(report["timezone"])).date().isoformat()
        subject, text, body = render(report, answer, files, self.settings.site_url, today)
        chat = whatsapp_text(report["title"], answer, files, self.settings.site_url)
        failed: list[str] = []
        recipients = report["recipients"] or [{"channel": "email", "address": owner}]
        for r in recipients:
            try:
                await self.messenger.send(r["channel"], r["address"], subject,
                                          chat if r["channel"] == "whatsapp" else text, body, files)
            except Exception:
                log.exception("report %s to %s (%s) failed", report["id"], r["address"], r["channel"])
                failed.append(r["address"])
        if len(failed) == len(recipients):
            raise RunError("send", f"The report couldn't be sent to {', '.join(failed)}.")
        return subject, failed

    def start_due(self, now: datetime | None = None) -> "list[asyncio.Task[bool]]":
        """Starts every task whose time has come and isn't running yet. Called every minute; a task
        missed while the service was down runs once when it's back."""
        now = now or datetime.now(UTC)
        started = []
        for owner, report in self.store.due_reports(now.timestamp()):
            if report["id"] in self.running:
                continue
            task = asyncio.create_task(self._run(owner, report["id"], now))
            self.running[report["id"]] = task
            task.add_done_callback(lambda _, key=report["id"]: self.running.pop(key, None))
            started.append(task)
        return started

    async def run_due(self, now: datetime | None = None) -> int:
        """Runs the tasks that are due and waits for them; how many were sent."""
        return sum(await asyncio.gather(*self.start_due(now)))

    async def _run(self, owner: str, report_id: str, now: datetime) -> bool:
        started = monotonic()
        async with self.slots:
            try:
                if self.is_active and not await self.is_active(owner):
                    log.info("skipping scheduled report %s: its user is inactive", report_id)
                    self.store.plan_report(owner, report_id, now)
                    return False
                # As it is now: it may have been changed, paused or deleted while it waited its turn.
                report = self.store.report(owner, report_id)
                if report is None or not report["next_run"] or report["next_run"] > now.timestamp():
                    return False
                await self.send(owner, report, now)
            except Exception:
                log.exception("scheduled report %s failed", report_id)
                report = self.store.report(owner, report_id)
                again = report is not None and report["attempts"] < self.RETRIES
                failed = now + timedelta(seconds=monotonic() - started)  # minutes later, if it queued or timed out
                self.store.plan_report(owner, report_id, failed, failed.timestamp() + self.RETRY_AFTER if again else None)
                return False
            self.store.plan_report(owner, report_id, now)
            return True
