"""FastAPI service: POST /api/chat streams a Claude answer as server-sent events."""

import asyncio
import hmac
import json
import logging
import re
import secrets
import time
from collections.abc import Callable, Coroutine
from contextlib import asynccontextmanager
from datetime import UTC, date, datetime
from datetime import time as dt_time
from pathlib import Path
from typing import Annotated, Any, Literal

import anthropic
from fastapi import Depends, FastAPI, Header, HTTPException, Query, Request, Response
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse, StreamingResponse
from pydantic import BaseModel, Field, field_validator, model_validator

from .accounts import TEXT as ACCOUNT_TEXT
from .accounts import Accounts
from .ai_settings import AiSettings
from .answers import Answer, Answers
from .api_log import ApiLog, CallQuery
from .config import Settings
from .conversations import ConversationStore
from .devices import Devices
from .digest import Digest
from .fns_days import DAY_SORTS, DAY_STATUSES, SERVICES, FnsDays
from .fns_hotels import LOG_SORTS, FnsHotels
from .google_files import GoogleFiles
from .mail_ai import DesignError, redesign
from .mail_design import Design, for_browser, render, render_text
from .mail_samples import PREFIX, Kind, sample
from .mailer import MailError, Mailer
from .prompts import MESSAGES
from .loop import ChatAgent
from .recommend import DailyRecommendations, Overviews
from .reports import Reports
from .messages import CHANNELS, Messenger, normalize_address
from .scheduler import every_day, every_minute, valid_zone
from .tasks import MAX_RECIPIENTS, MAX_REPORTS, TaskError, TaskTools
from .uploads import MAX_BYTES, MAX_FILES_PER_MESSAGE, UploadError, UploadStore, attachment_note
from .users import MIN_PASSWORD, User, UserDirectory, UserError

log = logging.getLogger(__name__)

FILE_ID = re.compile(r"^[0-9a-f]{32}$")


HOTEL_CODE = r"^[A-Za-z0-9_-]{1,12}$"
ANSWER_ID = r"^[A-Za-z0-9-]{8,64}$"
Period = Literal["mtd", "last_month", "last_7", "last_30", "ytd"]


class ChatRequest(BaseModel):
    # May be empty when files are attached ("here is the template").
    message: str = Field(default="", max_length=8000)
    # Files attached to this message: ids from POST /api/uploads.
    files: list[str] = Field(default_factory=list, max_length=MAX_FILES_PER_MESSAGE)
    conversation_id: str | None = Field(default=None, max_length=64)
    # Website language: "es" answers in Latin American Spanish.
    language: Literal["en", "es"] = "en"
    # The hotel picked in the website's header (a code), assumed unless the question names others.
    hotel: str | None = Field(default=None, pattern=HOTEL_CODE)
    # The key-figure period picked there, for questions that don't say which dates.
    period: Period | None = None
    # The browser's time zone (IANA name): the clock of the tasks scheduled in the chat.
    timezone: str | None = Field(default=None, max_length=64)
    # Names the answer, to follow it again or stop it. Sending the same one twice asks once.
    answer_id: str | None = Field(default=None, pattern=ANSWER_ID)


class ConversationChange(BaseModel):
    title: str | None = Field(default=None, max_length=200)
    pinned: bool | None = None


class Prefs(BaseModel):
    digest: bool | None = None
    language: Literal["en", "es"] | None = None
    hotel: str | None = Field(default=None, pattern=HOTEL_CODE)


class DigestTest(BaseModel):
    language: Literal["en", "es"] = "en"
    hotel: str | None = Field(default=None, pattern=HOTEL_CODE)


class GoogleLink(BaseModel):
    url: str = Field(min_length=1, max_length=2000)
    language: Literal["en", "es"] = "en"


Schedule = Literal["none", "daily", "weekly", "monthly"]
CLOCK = r"^([01]\d|2[0-3]):[0-5]\d$"


class Recipient(BaseModel):
    channel: Literal[CHANNELS]
    address: str = Field(default="", max_length=254)  # empty: the user's own


class NewReport(BaseModel):
    title: str = Field(min_length=1, max_length=200)
    question: str = Field(min_length=1, max_length=8000)
    hotel: str | None = Field(default=None, pattern=HOTEL_CODE)
    period: Period | None = None  # picked on the website when it was asked, for a question without dates
    language: Literal["en", "es"] = "en"
    schedule: Schedule = "none"
    weekday: int = Field(default=0, ge=0, le=6)
    time: str | None = Field(default=None, pattern=CLOCK)  # none: PMS_DIGEST_TIME
    timezone: str | None = Field(default=None, max_length=64)  # none: PMS_TIMEZONE
    recipients: list[Recipient] = Field(default_factory=list, max_length=MAX_RECIPIENTS)  # none: the user's email
    # A document made in one of the user's conversations, to make it again each time.
    conversation_id: str | None = Field(default=None, max_length=64)
    document: str | None = Field(default=None, pattern=FILE_ID.pattern)


class ReportChange(BaseModel):
    title: str | None = Field(default=None, min_length=1, max_length=200)
    question: str | None = Field(default=None, min_length=1, max_length=8000)
    schedule: Schedule | None = None
    weekday: int | None = Field(default=None, ge=0, le=6)
    time: str | None = Field(default=None, pattern=CLOCK)
    timezone: str | None = Field(default=None, max_length=64)
    recipients: list[Recipient] | None = Field(default=None, min_length=1, max_length=MAX_RECIPIENTS)
    paused: bool | None = None


class Feedback(BaseModel):
    kind: Literal["answer", "recommendation"]
    ref: str = Field(min_length=1, max_length=120, pattern=r"^[A-Za-z0-9_:.\-]+$")
    value: Literal["up", "down", "done"] | None = None
    note: str = Field(default="", max_length=1000)


EMAIL = re.compile(r"^[^@\s]+@[^@\s]+\.[^@\s]+$")
PHONE = re.compile(r"^[0-9+()\-.\s]{3,40}$")


class UserFields(BaseModel):
    """Fields an administrator sets on an account; on update, only the ones sent change."""
    name: str | None = Field(default=None, max_length=200)
    email: str | None = Field(default=None, max_length=254)
    phone: str | None = Field(default=None, max_length=40)
    notes: str | None = Field(default=None, max_length=2000)
    uniqueid: str | None = Field(default=None, max_length=100)
    is_admin: bool | None = None
    active: bool | None = None
    hotel_ids: list[int] | None = None
    language: Literal["en", "es"] = "en"  # the administrator's, for the email if the user has none saved

    @field_validator("email")
    @classmethod
    def _email(cls, v):
        if v is not None and v.strip() and not EMAIL.match(v.strip()):
            raise ValueError("Enter a valid email address.")
        return v

    @field_validator("phone")
    @classmethod
    def _phone(cls, v):
        if v is not None and v.strip() and not PHONE.match(v.strip()):
            raise ValueError("Use digits, spaces and + ( ) - . only.")
        return v


class NewUser(UserFields):
    """Without a password: one is made for them and emailed."""
    name: str = Field(min_length=1, max_length=200)
    email: str = Field(min_length=3, max_length=254)


class HotelIds(BaseModel):
    alojamiento_id: int | None = Field(default=None, gt=0, le=2_147_483_647)
    pms_id: int | None = Field(default=None, gt=0, le=2_147_483_647)


class FnsHotelFields(BaseModel):
    """A hotel imported from FNSrooms (Admin page); on update, only the fields sent change. An empty
    fns_user: the FNS account in the server's .env."""
    alojamiento_id: int | None = Field(default=None, gt=0, le=2_147_483_647)
    central_id: int | None = Field(default=None, gt=0, le=2_147_483_647)
    pms_id: int | None = Field(default=None, ge=0, le=2_147_483_647)
    code: str | None = Field(default=None, pattern=r"^[A-Za-z0-9_-]{2,12}$")
    name: str | None = Field(default=None, min_length=1, max_length=200)
    city: str | None = Field(default=None, max_length=100)
    country: str | None = Field(default=None, max_length=100)
    timezone: str | None = Field(default=None, max_length=64)
    moneda_id: int | None = Field(default=None, gt=0, le=2_147_483_647)
    currency: str | None = Field(default=None, pattern=r"^([A-Za-z]{3})?$")
    sync_time: dt_time | None = None
    backfill_days: int | None = Field(default=None, ge=1, le=3660)
    fns_user: str | None = Field(default=None, max_length=200)
    fns_password: str | None = Field(default=None, max_length=200)
    enabled: bool | None = None
    zona: str | None = Field(default=None, max_length=100)
    base_url: str | None = Field(default=None, max_length=300)  # empty: the server's

    @field_validator("currency", "fns_user", "city", "country")
    @classmethod
    def _empty(cls, v):
        return v.strip() if isinstance(v, str) else v

    @field_validator("central_id", "moneda_id", mode="before")
    @classmethod
    def _no_id(cls, v):
        return None if v in (0, "0", "") else v  # an optional ID left at 0: none

    @field_validator("pms_id", mode="before")
    @classmethod
    def _pms_id(cls, v):
        return None if v == "" else v  # 0 is kept: some accounts need pms_id 0


class NewFnsHotel(FnsHotelFields):
    alojamiento_id: int = Field(gt=0, le=2_147_483_647)
    code: str = Field(pattern=r"^[A-Za-z0-9_-]{2,12}$")
    name: str = Field(min_length=1, max_length=200)
    timezone: str = Field(min_length=1, max_length=64)


class FnsUrl(BaseModel):
    """The web service URL for several hotels (their ids in the FNS import); empty: the server's."""
    ids: list[int] = Field(min_length=1, max_length=10_000)
    base_url: str = Field(max_length=300)


class FnsCheck(BaseModel):
    alojamiento_id: int = Field(gt=0, le=2_147_483_647)
    central_id: int | None = Field(default=None, gt=0, le=2_147_483_647)
    pms_id: int | None = Field(default=None, ge=0, le=2_147_483_647)
    language: Literal["en", "es"] = "en"
    fns_user: str | None = Field(default=None, max_length=200)
    fns_password: str | None = Field(default=None, max_length=200)
    zona: str | None = Field(default=None, max_length=100)
    base_url: str | None = Field(default=None, max_length=300)
    hotel: int | None = Field(default=None, gt=0)  # a saved hotel: its account when none is given

    @field_validator("central_id", mode="before")
    @classmethod
    def _no_id(cls, v):
        return None if v in (0, "0", "") else v

    @field_validator("pms_id", mode="before")
    @classmethod
    def _pms_id(cls, v):
        return None if v == "" else v


class DayRange(BaseModel):
    start: date
    end: date


class FnsImport(BaseModel):
    """Days to import for some hotels (their ids in the FNS import): all their data again (replace), or
    only what each day hasn't got yet. missing: instead of days, every day not fully imported, from
    since or else from where each hotel's history starts."""
    hotels: list[int] = Field(min_length=1, max_length=1000)
    days: list[DayRange] = Field(default=[], max_length=366)
    replace: bool = False
    missing: bool = False
    since: date | None = None

    @model_validator(mode="after")
    def days_or_missing(self):
        if self.missing == bool(self.days) or (self.missing and self.replace) or (self.since and not self.missing):
            raise ValueError("send either days, or missing (without replace)")
        return self


class AiChange(BaseModel):
    """The assistant's Claude settings (Admin page); only the fields sent change. An empty api_key goes
    back to the one in the server's .env."""
    model: str | None = Field(default=None, max_length=100)
    effort: Literal["low", "medium", "high", "xhigh", "max"] | None = None
    api_key: str | None = Field(default=None, max_length=500)
    language: Literal["en", "es"] = "en"


class MailChange(BaseModel):
    """How emails are sent (Admin page); only the fields sent change. An empty api_key removes it."""
    api_key: str | None = Field(default=None, max_length=500)
    from_name: str | None = Field(default=None, max_length=100)
    from_address: str | None = Field(default=None, max_length=254)
    language: Literal["en", "es"] = "en"


class MailDesign(BaseModel):
    design: Design


class MailPreview(MailDesign):
    kind: Kind = "daily"
    language: Literal["en", "es"] = "en"


class MailTest(MailPreview):
    to: str = Field(min_length=3, max_length=254)


class MailRedesign(MailDesign):
    instruction: str = Field(min_length=1, max_length=2000)
    language: Literal["en", "es"] = "en"


class InLanguage(BaseModel):
    language: Literal["en", "es"] = "en"


# What a phone calls itself when it signs in to the mobile app; null: it's the website.
Device = Annotated[str | None, Field(max_length=100)]


class SignIn(BaseModel):
    login: str = Field(min_length=1, max_length=254)  # email or unique ID
    password: str = Field(min_length=1, max_length=200)
    device: Device = None


class DeviceToken(BaseModel):
    token: str = Field(min_length=1, max_length=200)


class SignInStep(InLanguage):
    """What the website or the phone kept, sealed, when the password was right: whose sign-in it is."""
    email: str = Field(min_length=3, max_length=254)
    session: str = Field(min_length=1, max_length=40)
    device: Device = None


class SignInCode(SignInStep):
    code: str = Field(min_length=1, max_length=40)  # of the authenticator app, or a recovery code
    turn_off: bool = False  # with a recovery code: the phone is lost, 2FA is to be set up again


class FirstPassword(SignInStep):
    password: str = Field(max_length=200)


class Forgot(InLanguage):
    login: str = Field(min_length=1, max_length=254)


class PasswordLink(InLanguage):
    token: str = Field(min_length=1, max_length=100)


class LinkPassword(PasswordLink):
    password: str = Field(max_length=200)


class PasswordChange(InLanguage):
    current: str = Field(min_length=1, max_length=200)
    password: str = Field(max_length=200)


class Confirm(InLanguage):
    password: str = Field(min_length=1, max_length=200)


class Code(InLanguage):
    code: str = Field(min_length=1, max_length=40)


def _user(header: str | None) -> str | None:
    """The signed-in website user. The website sets this header from its session and strips it from
    browser requests; the agent is only reachable from the website, so it can be trusted here."""
    return header.strip().lower() if header and header.strip() else None


MAX_FAILURE_KEYS = 10_000
FAILURE_WINDOW = 900.0
FAILURE_LIMIT = 10
CODE_LIMIT = 5  # a code has 6 digits
LINK_LIMIT = 3  # password links per account in an hour
EMAIL_RATE_LIMIT = 5
TEST_EMAIL_LIMIT = 20  # an administrator trying the email settings
EMAIL_RATE_WINDOW = 3600.0
MAX_EMAIL_KEYS = 10_000
MAX_BACKGROUND_REPORTS = 20
REPORT_SEND_CONCURRENCY = 3


def _read_artifact_meta(root: Path, file_id: str) -> dict[str, Any] | None:
    payload = root / file_id
    meta_path = root / f"{file_id}.json"
    if not payload.is_file() or not meta_path.is_file():
        return None
    try:
        data = json.loads(meta_path.read_text())
        return data if isinstance(data, dict) else None
    except Exception:
        return None


def _prune_window(buckets: dict[str, list[float]], now: float, window: float, max_keys: int) -> None:
    expired = [k for k, ts in buckets.items() if not ts or now - ts[-1] >= window]
    for k in expired:
        buckets.pop(k, None)
    if len(buckets) > max_keys:
        # Drop oldest-activity keys first.
        oldest = sorted(buckets.items(), key=lambda item: item[1][-1] if item[1] else 0.0)
        for k, _ in oldest[: len(buckets) - max_keys]:
            buckets.pop(k, None)


def create_app(settings: Settings | None = None, client: Any = None, mcp_target: Any = None,
               make_client: Callable[[str], Any] | None = None, google_transport: Any = None,
               resend_transport: Any = None) -> FastAPI:
    """`client`, `make_client` (an API key's client), `google_transport` and `resend_transport` stand
    in for Anthropic, Google and Resend in tests."""
    settings = settings or Settings()
    if settings.service_token and len(settings.service_token) < 32:
        raise ValueError("AGENT_SERVICE_TOKEN must be at least 32 characters.")
    client = client or anthropic.AsyncAnthropic()
    store = ConversationStore(settings.conversations_db, default_time=settings.digest_time,
                              default_zone=settings.timezone)
    # Administrators exist only with accounts on; without them the .env decides.
    admin_store = store if settings.app_database_url else None
    calls = ApiLog(admin_store, settings.api_log_days)
    ai = AiSettings(settings, client, admin_store, make_client, calls)
    mailer = Mailer(settings, admin_store, resend_transport)
    messenger = Messenger(settings, mailer)
    agent = ChatAgent(settings, client, mcp_target, ai, calls=calls)
    answers = Answers()
    uploads = UploadStore(settings.artifacts_dir)
    google = GoogleFiles(uploads, google_transport)
    overviews = Overviews(agent)
    directory = UserDirectory(settings.app_database_url) if settings.app_database_url else None
    devices = Devices(store, directory) if directory else None
    failures: dict[str, list[float]] = {}  # sign-in failures per login / user id, for lockout
    email_sends: dict[str, list[float]] = {}  # manual email triggers per user, rate-limited

    def need_directory() -> UserDirectory:
        if directory is None:
            raise HTTPException(404, "User accounts are not enabled (set PMS_APP_DATABASE_URL).")
        return directory

    def need_accounts() -> Accounts:
        need_directory()
        assert accounts is not None
        return accounts

    async def current_session(x_pms_user: str | None = Header(default=None),
                              x_pms_session: str | None = Header(default=None)) -> None:
        """A new password ends the sessions opened before it: the website sends which one each request
        belongs to (with WEB_AUTH=password)."""
        if directory is not None and x_pms_session is not None and (email := _user(x_pms_user)):
            account = await directory.get_by_email(email)
            if account is None or account.session != x_pms_session:
                raise HTTPException(401, "Sign in again.")

    async def admin(x_pms_user: str | None = Header(default=None)) -> User:
        """The signed-in administrator, checked against the directory on every request."""
        directory = need_directory()
        email = _user(x_pms_user)
        account = await directory.get_by_email(email) if email else None
        if account is None or not account.active or not account.is_admin:
            raise HTTPException(403, "Only administrators can do this.")
        return account

    def user_error(e: UserError) -> HTTPException:
        return HTTPException(e.status, str(e))

    async def display_name(email: str) -> str | None:
        account = await directory.get_by_email(email) if directory else None
        return account.name if account else None

    async def is_active_user(email: str) -> bool:
        if directory is None:
            return True
        account = await directory.get_by_email(email)
        return bool(account and account.active)

    async def own_phone(email: str) -> str | None:
        account = await directory.get_by_email(email) if directory else None
        return account.phone if account else None

    daily = DailyRecommendations(agent, settings.timezone, store, is_active=is_active_user)
    digest = Digest(settings, store, overviews, daily, names=display_name, mailer=mailer, is_active=is_active_user)
    reports = Reports(settings, store, agent, messenger=messenger, is_active=is_active_user, uploads=uploads, google=google)
    tasks = agent.local_tools = TaskTools(store, messenger, uploads, contacts=own_phone)
    background: set[asyncio.Task] = set()  # reports being sent on request
    mailing: set[asyncio.Task] = set()  # emails about accounts being sent
    inflight_reports: set[tuple[str, str]] = set()
    report_sem = asyncio.Semaphore(REPORT_SEND_CONCURRENCY)

    accounts = Accounts(settings, directory, mailer, store, daily.zone) if directory else None

    def in_background(work: Coroutine[Any, Any, Any], what: str) -> None:
        async def run() -> None:
            try:
                await work
            except Exception:
                log.exception("sending %s failed", what)

        task = asyncio.create_task(run())
        mailing.add(task)
        task.add_done_callback(mailing.discard)

    def check_email_rate(user: str, limit: int = EMAIL_RATE_LIMIT) -> None:
        now = time.monotonic()
        if len(email_sends) >= MAX_EMAIL_KEYS // 2:
            _prune_window(email_sends, now, EMAIL_RATE_WINDOW, MAX_EMAIL_KEYS)
        recent = [t for t in email_sends.get(user, []) if now - t < EMAIL_RATE_WINDOW]
        if len(recent) >= limit:
            email_sends[user] = recent
            raise HTTPException(429, "Too many email requests. Try again later.")
        email_sends[user] = [*recent, now]

    async def prepare() -> str:
        """The day's recommendations, then the key figures, for everyone who looked lately (after
        the nightly import), so the first visit of the day doesn't wait for either."""
        calls.prune()  # what is past PMS_API_LOG_DAYS goes even when nobody asks or reads anything
        made = await daily.prepare()
        readers = {owner or None for owner, _, _ in store.recommendation_readers()}
        active_readers = [u for u in readers if not u or await is_active_user(u)]
        return f"{made} recommendations, key figures for {await overviews.warm(active_readers)} users"

    async def morning() -> str:
        return f"{await digest.send_all()} daily emails"

    async def due_reports() -> str:
        started = reports.start_due()  # they run on their own, so a slow one doesn't hold up the next
        return f"{len(started)} started" if started else ""

    fns = FnsHotels(settings.app_database_url, settings.fns_secret_key, settings.fns_user, settings.fns_password,
                    settings.fns_base_url) if settings.app_database_url else None

    @asynccontextmanager
    async def lifespan(_app: FastAPI):
        jobs = [asyncio.create_task(every_day(daily.zone, settings.prepare_time, prepare,
                                              "preparing recommendations and key figures"))]
        # Also while email isn't set up: an administrator can do it at any time.
        jobs.append(asyncio.create_task(every_day(daily.zone, settings.digest_time, morning, "daily email")))
        jobs.append(asyncio.create_task(every_minute(due_reports, "scheduled tasks")))
        try:
            yield
        finally:
            for task in [*jobs, *background, *mailing, *reports.running.values()]:
                task.cancel()
            answers.close()
            if directory is not None:
                await directory.close()
            if fns is not None:
                await fns.close()

    app = FastAPI(title="PMS Reports agent", lifespan=lifespan, dependencies=[Depends(current_session)])
    app.add_middleware(CORSMiddleware, allow_origins=settings.cors_origins,
                       allow_methods=["GET", "POST", "PUT", "PATCH", "DELETE"], allow_headers=["*"])

    if settings.service_token:
        expected_token = settings.service_token

        @app.middleware("http")
        async def require_service_token(request: Request, call_next):
            if request.url.path == "/api/health" or request.method == "OPTIONS":
                return await call_next(request)
            token = request.headers.get("x-agent-token", "")
            if not token or not hmac.compare_digest(token, expected_token):
                return JSONResponse({"detail": "Unauthorized."}, status_code=401)
            return await call_next(request)

    async def active_user(header: str | None, language: str) -> str | None:
        """With accounts on, only active users get answers; the database limits them to their hotels."""
        user = _user(header)
        if directory is not None:
            if user is None:
                raise HTTPException(401, MESSAGES[language]["sign_in"])
            account = await directory.get_by_email(user)
            if account is None or not account.active:
                raise HTTPException(403, MESSAGES[language]["no_account"])
        return user

    @app.get("/api/health")
    async def health() -> dict[str, str]:
        return {"status": "ok", "model": ai.current().model}

    @app.get("/files/{file_id}")
    async def download(file_id: str, x_pms_user: str | None = Header(default=None)) -> FileResponse:
        """Files generated by the MCP server's document tools (shared artifacts directory)."""
        user = await active_user(x_pms_user, "en")
        if not FILE_ID.match(file_id):
            raise HTTPException(404, "File not found or expired.")
        root = Path(settings.artifacts_dir)
        meta = await asyncio.to_thread(_read_artifact_meta, root, file_id)
        if meta is None:
            raise HTTPException(404, "File not found or expired.")
        owner = str(meta.get("owner") or "").strip().lower()
        if directory is not None:
            if not owner or owner == "local" or owner != user:
                raise HTTPException(404, "File not found or expired.")
        elif owner and owner != "local" and owner != (user or ""):
            raise HTTPException(404, "File not found or expired.")
        inline = str(meta["mime"]).startswith("image/")
        return FileResponse(
            root / file_id,
            media_type=meta["mime"],
            filename=meta["filename"],
            content_disposition_type="inline" if inline else "attachment",
            headers={"X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer"},
        )

    def count_try(keys: list[str], limit: int, language: str = "en") -> None:
        """Counts a sign-in try before it's checked, so many at once can't slip through; `forgive` takes
        back the ones that were right. At most `limit` wrong ones per key in 15 minutes."""
        now = time.monotonic()
        if len(failures) >= MAX_FAILURE_KEYS // 2:
            _prune_window(failures, now, FAILURE_WINDOW, MAX_FAILURE_KEYS)
        recent = {k: [t for t in failures.get(k, []) if now - t < FAILURE_WINDOW] for k in keys}
        if any(len(times) >= limit for times in recent.values()):
            raise HTTPException(429, ACCOUNT_TEXT[language]["locked"])
        failures.update({k: [*times, now] for k, times in recent.items()})

    def forgive(*keys: str) -> None:
        for k in keys:
            failures.pop(k, None)

    @app.get("/api/auth/options")
    async def sign_in_options() -> dict[str, bool]:
        """What the sign-in page can offer."""
        return {"password_reset": accounts is not None and await accounts.can_reset()}

    async def signed_in(account: User, device: str | None, code_given: bool = False) -> dict[str, Any]:
        """The account, and what is left before the website opens its session: `code` (2FA) or
        `password` (they have a temporary one). With nothing left, a phone gets its renewal token."""
        left = "code" if account.two_factor and not code_given else "password" if account.temporary_until else None
        token = {} if left or device is None else {"token": await devices.sign_in(account, device.strip())}
        return {**account.public(), "session": account.session, "next": left, **token}

    @app.post("/api/auth/verify")
    async def verify(body: SignIn) -> dict[str, Any]:
        """Password sign-in. At most 10 failures per login/account in 15 minutes."""
        directory = need_directory()
        uid = await directory.resolve_login_id(body.login)
        keys = [body.login.strip().lower(), *([] if uid is None else [f"uid:{uid}"])]
        count_try(keys, FAILURE_LIMIT)
        account = await directory.verify(body.login, body.password)
        if account is None:
            raise HTTPException(401, "Wrong email or password.")
        forgive(*keys, account.email.lower())
        if account.temporary_until and account.temporary_until < datetime.now(UTC):
            raise HTTPException(410, "This temporary password has expired.")
        return await signed_in(account, body.device)

    async def at_step(body: SignInStep) -> User:
        account = await need_directory().get_by_email(body.email)
        if account is None or not account.active or account.session != body.session:
            raise HTTPException(410, "Sign in again.")
        return account

    async def check_code(account: User, code: str, language: str) -> str:
        """"app" or "recovery". At most 5 wrong codes per account in 15 minutes."""
        count_try([f"code:{account.id}"], CODE_LIMIT, language)
        kind = await need_accounts().security.check(account.id, code)
        if kind is None:
            raise HTTPException(401, ACCOUNT_TEXT[language]["wrong_code"])
        forgive(f"code:{account.id}")
        return kind

    @app.post("/api/auth/code")
    async def verify_code(body: SignInCode) -> dict[str, Any]:
        """The second step, with 2FA on. `recovery`: they used one of their recovery codes."""
        account = await at_step(body)
        if not account.two_factor:  # turned off meanwhile
            return {**await signed_in(account, body.device), "recovery": False}
        recovery = await check_code(account, body.code, body.language) == "recovery"
        if recovery:
            log.info("%s signed in with a recovery code", account.email)
        if recovery and body.turn_off:
            await turn_off_two_factor(account, body.language)
            account = await at_step(body)
        return {**await signed_in(account, body.device, code_given=True), "recovery": recovery}

    @app.post("/api/auth/password/first")
    async def first_password(body: FirstPassword) -> dict[str, Any]:
        """A password of their own in place of the temporary one they signed in with."""
        account = await at_step(body)
        if account.temporary_until is None:
            raise HTTPException(410, "Sign in again.")
        try:
            changed = await need_accounts().choose_password(account, body.password, body.language, body.session)
        except UserError as e:
            raise user_error(e) from None
        if changed is None:
            raise HTTPException(410, "Sign in again.")
        return await signed_in(changed, body.device, code_given=True)

    @app.post("/api/auth/devices/renew")
    async def renew_device(body: DeviceToken) -> dict[str, str]:
        """The next token of a phone, for one it has."""
        need_directory()
        renewed = await devices.renew(body.token)
        if renewed is None:
            raise HTTPException(401, "Sign in again.")
        account, token = renewed
        return {"email": account.email, "session": account.session, "token": token}

    @app.post("/api/auth/devices/sign-out", status_code=204)
    async def sign_out_device(body: DeviceToken) -> None:
        need_directory()
        devices.sign_out(body.token)

    @app.post("/api/auth/password/forgot", status_code=202)
    async def forgot_password(body: Forgot) -> dict[str, bool]:
        """Emails a link to choose a new password, if there's such an account. The answer is the same,
        and takes the same time, when there isn't."""
        reset = need_accounts()
        if not await reset.can_reset():
            raise HTTPException(409, "Email isn't set up.")

        async def send() -> None:
            directory = need_directory()
            uid = await directory.resolve_login_id(body.login)
            account = await directory.get(uid) if uid is not None else None
            if account is None or not account.active or not account.has_password:
                return
            try:
                check_email_rate(f"link:{account.id}", LINK_LIMIT)
            except HTTPException:
                log.warning("too many password links asked for %s", account.email)
                return
            await reset.send_link(account, body.language)

        in_background(send(), "a password link")
        return {"ok": True}

    @app.post("/api/auth/password/check")
    async def check_password_link(body: PasswordLink) -> dict[str, str | None]:
        """Whose link it is; null when it no longer works."""
        reset = need_accounts()
        return {"email": await reset.security.link_email(body.token) if await reset.can_reset() else None}

    @app.post("/api/auth/password/reset")
    async def reset_password(body: LinkPassword) -> dict[str, str]:
        """A new password with the link from the email. They sign in with it next, 2FA included."""
        reset = need_accounts()
        if len(body.password) < MIN_PASSWORD:
            raise HTTPException(400, ACCOUNT_TEXT[body.language]["short"])
        uid = await reset.security.use_link(body.token) if await reset.can_reset() else None
        account = await need_directory().set_password(uid, body.password) if uid is not None else None
        if account is None:
            raise HTTPException(410, "This link has expired or was already used.")
        log.info("%s chose a new password with a link", account.email)
        forgive(account.email.lower(), (account.uniqueid or "").lower(), f"uid:{account.id}")
        in_background(reset.tell(account, "password_changed", body.language), "an account email")
        return {"email": account.email}

    # ---------- the signed-in user's own password and 2FA ----------

    async def own_account(x_pms_user: str | None = Header(default=None)) -> User:
        email = await active_user(x_pms_user, "en")
        account = await need_directory().get_by_email(email or "")
        if account is None:
            raise HTTPException(403, MESSAGES["en"]["no_account"])
        return account

    async def confirm_password(account: User, password: str, language: str) -> None:
        """Someone who finds the site open can't change how its owner signs in."""
        key = f"uid:{account.id}"
        count_try([key], FAILURE_LIMIT, language)
        if not await need_directory().has_password(account.id, password):
            raise HTTPException(403, ACCOUNT_TEXT[language]["wrong_password"])
        forgive(key)

    async def turn_off_two_factor(account: User, language: str) -> None:
        reset = need_accounts()
        if await reset.security.turn_off(account.id):
            log.info("%s turned 2FA off", account.email)
            in_background(reset.tell(account, "2fa_off", language), "an account email")

    @app.get("/api/account/security")
    async def account_security(account: User = Depends(own_account)) -> dict[str, Any]:
        own = need_accounts()
        return {"passwords": own.passwords and account.has_password, "two_factor": account.two_factor,
                "two_factor_available": own.security.can_encrypt and await need_directory().up_to_date(),
                "recovery_codes": await own.security.recovery_codes_left(account.id) if account.two_factor else 0}

    @app.post("/api/account/password")
    async def change_password(body: PasswordChange, account: User = Depends(own_account)) -> dict[str, str]:
        """Ends their other sessions: the website goes on with the `session` in the answer."""
        await confirm_password(account, body.current, body.language)
        try:
            changed = await need_accounts().choose_password(account, body.password, body.language)
        except UserError as e:
            raise user_error(e) from None
        if changed is None:
            raise HTTPException(410, "Sign in again.")
        in_background(need_accounts().tell(changed, "password_changed", body.language), "an account email")
        return {"email": changed.email, "session": changed.session}

    @app.post("/api/account/two-factor/setup")
    async def set_up_two_factor(body: Confirm, account: User = Depends(own_account)) -> dict[str, str]:
        """The secret for the authenticator app, and its QR code; it's on once `enable` gets a code."""
        await confirm_password(account, body.password, body.language)
        try:
            return await need_accounts().set_up_two_factor(account, body.language)
        except UserError as e:
            raise user_error(e) from None

    @app.post("/api/account/two-factor/enable")
    async def enable_two_factor(body: Code, account: User = Depends(own_account)) -> dict[str, list[str]]:
        count_try([f"code:{account.id}"], CODE_LIMIT, body.language)
        codes = await need_accounts().security.turn_on(account.id, body.code)
        if codes is None:
            raise HTTPException(400, ACCOUNT_TEXT[body.language]["wrong_code"])
        forgive(f"code:{account.id}")
        log.info("%s turned 2FA on", account.email)
        in_background(need_accounts().tell(account, "2fa_on", body.language), "an account email")
        return {"recovery_codes": codes}

    async def confirm_code(account: User, body: Code) -> None:
        try:
            await check_code(account, body.code, body.language)
        except HTTPException as e:  # 401 would mean that the session ended
            raise HTTPException(400 if e.status_code == 401 else e.status_code, e.detail) from None

    @app.post("/api/account/two-factor/disable", status_code=204)
    async def disable_two_factor(body: Code, account: User = Depends(own_account)) -> None:
        """With a code of the app, or a recovery code."""
        await confirm_code(account, body)
        await turn_off_two_factor(account, body.language)

    @app.post("/api/account/two-factor/recovery-codes")
    async def renew_recovery_codes(body: Code, account: User = Depends(own_account)) -> dict[str, list[str]]:
        """New ones: the ones before stop working."""
        await confirm_code(account, body)
        return {"recovery_codes": await need_accounts().security.renew_recovery_codes(account.id)}

    @app.get("/api/me")
    async def me(x_pms_user: str | None = Header(default=None)) -> dict[str, Any]:
        """The signed-in user's account, when the user directory is on."""
        email = _user(x_pms_user)
        if directory is None or not email:
            return {"directory": directory is not None, "user": None}
        account = await directory.get_by_email(email)
        return {"directory": True, "user": account.public() if account and account.active else None}

    @app.get("/api/admin/users")
    async def list_users(_: User = Depends(admin)) -> dict[str, Any]:
        """`passwords`: false when people sign in with an identity provider."""
        return {"users": [u.public() for u in await need_directory().list_users()], "passwords": need_accounts().passwords}

    # `delivery` says whether the user was emailed: {sent, to, problem, temporary_password}, the last
    # one only when the email couldn't be sent, for the administrator to hand it over.

    @app.post("/api/admin/users", status_code=201)
    async def create_user(body: NewUser, acting: User = Depends(admin)) -> dict[str, Any]:
        """Makes a temporary password and emails it to the user, who changes it on signing in."""
        try:
            user, delivery = await need_accounts().create(body.model_dump(exclude={"language"}, exclude_none=True),
                                                          acting.email, body.language)
        except UserError as e:
            raise user_error(e) from None
        return {**user.public(), "delivery": delivery}

    @app.patch("/api/admin/users/{user_id}")
    async def update_user(user_id: int, body: UserFields, acting: User = Depends(admin)) -> dict[str, Any]:
        try:
            user, delivery = await need_accounts().update(user_id, body.model_dump(exclude={"language"}, exclude_unset=True),
                                                          acting.email, body.language)
        except UserError as e:
            raise user_error(e) from None
        return {**user.public(), "delivery": delivery}

    @app.post("/api/admin/users/{user_id}/reset-password")
    async def reset_user_password(user_id: int, body: InLanguage, acting: User = Depends(admin)) -> dict[str, Any]:
        """A new temporary password, emailed to the user. The one they had stops working at once."""
        try:
            user, delivery = await need_accounts().reset_password(user_id, acting.email, body.language)
        except UserError as e:
            raise user_error(e) from None
        return {**user.public(), "delivery": delivery}

    @app.post("/api/admin/users/{user_id}/reset-two-factor")
    async def reset_user_two_factor(user_id: int, body: InLanguage, acting: User = Depends(admin)) -> dict[str, Any]:
        """Turns the user's 2FA off, for someone who lost their phone and recovery codes, and emails them."""
        try:
            user, delivery = await need_accounts().reset_two_factor(user_id, acting.email, body.language)
        except UserError as e:
            raise user_error(e) from None
        return {**user.public(), "delivery": delivery}

    @app.delete("/api/admin/users/{user_id}", status_code=204)
    async def delete_user(user_id: int, acting: User = Depends(admin)) -> None:
        try:
            await need_directory().delete(user_id, acting.email)
        except UserError as e:
            raise user_error(e) from None

    def need_fns() -> FnsHotels:
        if fns is None:
            raise HTTPException(404, "User accounts are not enabled (set PMS_APP_DATABASE_URL).")
        return fns

    @app.get("/api/admin/fns/hotels")
    async def list_fns_hotels(_: User = Depends(admin)) -> dict[str, Any]:
        try:
            return await need_fns().listing()
        except UserError as e:
            raise user_error(e) from None

    @app.post("/api/admin/fns/hotels", status_code=201)
    async def add_fns_hotel(body: NewFnsHotel, _: User = Depends(admin)) -> dict[str, Any]:
        try:
            return await need_fns().create(body.model_dump(exclude_none=True))
        except UserError as e:
            raise user_error(e) from None

    @app.patch("/api/admin/fns/hotels/{hotel_id}")
    async def update_fns_hotel(hotel_id: int, body: FnsHotelFields, _: User = Depends(admin)) -> dict[str, Any]:
        try:
            return await need_fns().update(hotel_id, body.model_dump(exclude_unset=True))
        except UserError as e:
            raise user_error(e) from None

    @app.post("/api/admin/fns/url")
    async def set_fns_url(body: FnsUrl, _: User = Depends(admin)) -> dict[str, Any]:
        try:
            return {"updated": await need_fns().set_url(body.ids, body.base_url)}
        except UserError as e:
            raise user_error(e) from None

    @app.post("/api/admin/fns/hotels/{hotel_id}/run")
    async def run_fns_hotel(hotel_id: int, _: User = Depends(admin)) -> dict[str, Any]:
        try:
            return await need_fns().request_run(hotel_id)
        except UserError as e:
            raise user_error(e) from None

    @app.get("/api/admin/fns/hotels/{hotel_id}/runs")
    async def fns_hotel_runs(hotel_id: int, _: User = Depends(admin)) -> dict[str, Any]:
        try:
            return {"runs": await need_fns().runs(hotel_id)}
        except UserError as e:
            raise user_error(e) from None

    @app.get("/api/admin/fns/log")
    async def fns_log(since: datetime | None = Query(default=None), until: datetime | None = Query(default=None),
                      hotel: int | None = Query(default=None, ge=0),
                      level: list[Literal["error", "warning", "info"]] = Query(default=[]),
                      q: str | None = Query(default=None, max_length=200),
                      message: str | None = Query(default=None, max_length=200),
                      sort: Literal[tuple(LOG_SORTS)] = "at", desc: bool = True,
                      page: int = Query(default=1, ge=1, le=1_000_000),
                      size: int = Query(default=50, ge=1, le=100), _: User = Depends(admin)) -> dict[str, Any]:
        """A page of the import log: since/until (ISO date-times), hotel (its id; 0 for the importer's own
        lines), level (any of error, warning, info), q (text in the line or its request), message (text in
        the line); sorted by any column."""
        try:
            return await need_fns().log(since, until, hotel, list(level), (q or "").strip() or None,
                                        (message or "").strip() or None, sort, desc, page, size)
        except UserError as e:
            raise user_error(e) from None

    @app.get("/api/admin/fns/log/{entry_id}")
    async def fns_log_entry(entry_id: int, _: User = Depends(admin)) -> dict[str, Any]:
        try:
            return await need_fns().log_entry(entry_id)
        except UserError as e:
            raise user_error(e) from None

    def need_fns_days() -> FnsDays:
        return FnsDays(need_fns())

    @app.get("/api/admin/fns/days")
    async def fns_days(start: date, end: date, hotel: list[int] = Query(default=[]),
                       status: list[Literal[DAY_STATUSES]] = Query(default=[]),
                       service: list[Literal[SERVICES]] = Query(default=[]),
                       sort: Literal[tuple(DAY_SORTS)] = "day", desc: bool = True,
                       page: int = Query(default=1, ge=1, le=1_000_000),
                       size: int = Query(default=50, ge=1, le=100), _: User = Depends(admin)) -> dict[str, Any]:
        """A page of the hotels' past days with what each FNS web service imported of them. service: only
        the days any of these wasn't imported for."""
        try:
            return await need_fns_days().page(start, end, hotel, status, service, sort, desc, page, size)
        except UserError as e:
            raise user_error(e) from None

    @app.get("/api/admin/fns/imports")
    async def fns_imports(_: User = Depends(admin)) -> dict[str, Any]:
        """The latest days asked for, with the progress of the one running."""
        try:
            return await need_fns_days().requests()
        except UserError as e:
            raise user_error(e) from None

    @app.post("/api/admin/fns/imports", status_code=201)
    async def import_fns_days(body: FnsImport, acting: User = Depends(admin)) -> dict[str, Any]:
        try:
            if body.missing:
                return await need_fns_days().ask_missing(body.hotels, body.since, acting.email)
            return await need_fns_days().ask(body.hotels, [(d.start, d.end) for d in body.days], body.replace, acting.email)
        except UserError as e:
            raise user_error(e) from None

    @app.post("/api/admin/fns/imports/preview")
    async def preview_fns_import(body: FnsImport, _: User = Depends(admin)) -> dict[str, Any]:
        """How many of these days are already imported, before asking for them."""
        try:
            return await need_fns_days().preview(body.hotels, [(d.start, d.end) for d in body.days],
                                                 body.missing, body.since)
        except UserError as e:
            raise user_error(e) from None

    @app.post("/api/admin/fns/imports/cancel")
    async def cancel_fns_imports(_: User = Depends(admin)) -> dict[str, Any]:
        """All the ones waiting or running."""
        try:
            return {"cancelled": await need_fns_days().cancel_all()}
        except UserError as e:
            raise user_error(e) from None

    @app.post("/api/admin/fns/imports/{request_id}/cancel")
    async def cancel_fns_import(request_id: int, _: User = Depends(admin)) -> dict[str, Any]:
        try:
            await need_fns_days().cancel(request_id)
        except UserError as e:
            raise user_error(e) from None
        return {"cancelled": request_id}

    @app.post("/api/admin/fns/check")
    async def check_fns_account(body: FnsCheck, _: User = Depends(admin)) -> dict[str, Any]:
        try:
            return await need_fns().verify(body.model_dump(exclude_none=True), body.hotel, body.language)
        except UserError as e:
            raise user_error(e) from None

    @app.get("/api/admin/ai")
    async def get_ai(_: User = Depends(admin)) -> dict[str, Any]:
        """The model and effort in use, the choices, and where the API key comes from (masked)."""
        return ai.public()

    @app.patch("/api/admin/ai")
    async def update_ai(body: AiChange, acting: User = Depends(admin)) -> dict[str, Any]:
        try:
            return await ai.update(body.model_dump(exclude={"language"}, exclude_none=True), acting.email, body.language)
        except UserError as e:
            raise user_error(e) from None

    @app.post("/api/admin/ai/test")
    async def test_ai(body: AiChange, acting: User = Depends(admin)) -> dict[str, Any]:
        """Asks Claude a short question with the settings in use, or with these changes to them, which
        aren't saved. A failed test is an answer too: {ok: false, error}."""
        try:
            config = ai.trial(body.model_dump(exclude={"language"}, exclude_none=True), body.language)
        except UserError as e:
            raise user_error(e) from None
        return await agent.test(config, acting.email, body.language)

    @app.get("/api/admin/ai/calls")
    def list_ai_calls(query: Annotated[CallQuery, Query()], _: User = Depends(admin)) -> dict[str, Any]:
        """A page of the log of calls to Claude, with the total and cost of all that match."""
        return calls.page(query)

    @app.get("/api/admin/ai/calls/{call_id}")
    def get_ai_call(call_id: int, _: User = Depends(admin)) -> dict[str, Any]:
        """One call, with the whole question and answer."""
        if (call := calls.get(call_id)) is None:
            raise HTTPException(404, "Call not found.")
        return call

    @app.post("/api/admin/ai/key")
    async def reveal_ai_key(response: Response, acting: User = Depends(admin)) -> dict[str, str]:
        """The API key in use, when an administrator asks to see it. A POST, so nothing caches it or
        fetches it ahead; each time is logged."""
        key = ai.api_key()
        if key is None:
            raise HTTPException(404, "No API key is set.")
        log.info("API key shown to %s", acting.email)
        response.headers["Cache-Control"] = "no-store"
        return {"api_key": key}

    @app.get("/api/admin/hotels")
    async def list_hotels(_: User = Depends(admin)) -> dict[str, Any]:
        return {"hotels": await need_directory().list_hotels()}

    @app.patch("/api/admin/hotels/{hotel_id}")
    async def update_hotel(hotel_id: int, body: HotelIds, _: User = Depends(admin)) -> dict[str, Any]:
        try:
            return await need_directory().update_hotel(hotel_id, body.model_dump(exclude_none=True))
        except UserError as e:
            raise user_error(e) from None

    def need_mail() -> Mailer:
        """The email settings an administrator can change."""
        need_directory()
        return mailer

    @app.get("/api/admin/mail")
    async def get_mail(_: User = Depends(admin)) -> dict[str, Any]:
        """How emails are sent (the API key masked), and their design."""
        return need_mail().public()

    @app.patch("/api/admin/mail")
    async def update_mail(body: MailChange, acting: User = Depends(admin)) -> dict[str, Any]:
        try:
            return await need_mail().update(body.model_dump(exclude={"language"}, exclude_none=True), acting.email,
                                            body.language)
        except UserError as e:
            raise user_error(e) from None

    @app.patch("/api/admin/mail/design")
    async def save_mail_design(body: MailDesign, acting: User = Depends(admin)) -> dict[str, Any]:
        """Every email uses it from the next one on."""
        need_mail().save_design(body.design, acting.email)
        return mailer.public()

    @app.post("/api/admin/mail/preview")
    async def preview_mail(body: MailPreview, acting: User = Depends(admin)) -> dict[str, str]:
        """An example email in a design that needn't be saved, as HTML with its images in it."""
        mail = sample(body.kind, body.language, acting.name, acting.email, settings.site_url, settings.digest_time)
        return {"subject": mail.subject, "html": for_browser(render(mail, body.design))}

    @app.post("/api/admin/mail/redesign")
    async def redesign_mail(body: MailRedesign, acting: User = Depends(admin)) -> dict[str, Any]:
        """The design changed by Claude as the instruction says, to preview; it isn't saved."""
        text = MESSAGES[body.language]
        try:
            design, note = await redesign(agent, body.instruction, body.design, body.language, acting.email)
        except DesignError as e:
            raise HTTPException(502, text[e.code]) from None
        except Exception:
            log.exception("designing the emails failed")
            raise HTTPException(502, text["mail_design_failed"]) from None
        log.info("email design proposed by Claude for %s", acting.email)
        return {"design": design.model_dump(), "note": note}

    @app.post("/api/admin/mail/test")
    async def test_mail(body: MailTest, acting: User = Depends(admin)) -> dict[str, str]:
        """Sends an example email with the saved settings, in the design given."""
        try:
            to = normalize_address("email", body.to)
        except ValueError:
            raise HTTPException(400, MESSAGES[body.language]["mail_test_address"]) from None
        check_email_rate(f"test:{acting.email}", TEST_EMAIL_LIMIT)
        mail = sample(body.kind, body.language, acting.name, acting.email, settings.site_url, settings.digest_time)
        try:
            await need_mail().send(to, PREFIX[body.language] + mail.subject, render_text(mail, body.design),
                                   render(mail, body.design))
        except MailError as e:
            raise HTTPException(502, e.say(body.language)) from None
        log.info("test email sent to %s by %s", to, acting.email)
        return {"to": to, "via": mailer.via}

    @app.get("/api/recommendations")
    async def recommendations(language: Literal["en", "es"] = Query(default="en"),
                              hotel: str | None = Query(default=None, pattern=HOTEL_CODE),
                              x_pms_user: str | None = Header(default=None)) -> dict[str, Any]:
        """Today's three recommendations for the user's hotels, or one of them (made on the first
        request of the day), with the user's feedback on each."""
        user = await active_user(x_pms_user, language)
        try:
            result = await daily.get(user, language, hotel)
        except Exception:
            log.exception("recommendations failed")
            raise HTTPException(503, MESSAGES[language]["no_recommendations"]) from None
        prefix = f"{result['date']}:{result['hotel'] or 'ALL'}:"
        votes = store.feedback(user, "recommendation", prefix)
        # A vote (up or down) and "done" are kept apart: the vote under the item's ref, done under ref:done.
        items = [{**r, "ref": f"{prefix}{i}", "feedback": votes.get(f"{prefix}{i}"),
                  "done": votes.get(f"{prefix}{i}:done") == "done"}
                 for i, r in enumerate(result["recommendations"])]
        return {**result, "recommendations": items}

    @app.get("/api/overview")
    async def overview(hotel: str | None = Query(default=None, pattern=HOTEL_CODE),
                       period: Period = Query(default="mtd"),
                       x_pms_user: str | None = Header(default=None)) -> dict[str, Any]:
        """The home screen's key figures for the user's hotels, or one of them, for a period."""
        user = await active_user(x_pms_user, "en")
        try:
            return await overviews.get(user, hotel, period)
        except Exception:
            log.exception("overview failed")
            raise HTTPException(503, "The key figures aren't available right now.") from None

    @app.get("/api/prefs")
    async def get_prefs(x_pms_user: str | None = Header(default=None)) -> dict[str, Any]:
        """The signed-in user's settings: the daily email (available when email is set up)."""
        user = await active_user(x_pms_user, "en")
        prefs = store.prefs(user) if user else {"digest": False, "language": "en", "hotel": None}
        return {"digest": prefs["digest"], "language": prefs["language"], "hotel": prefs["hotel"],
                "digest_available": digest.available and bool(user), "digest_time": settings.digest_time}

    @app.put("/api/prefs")
    async def put_prefs(body: Prefs, x_pms_user: str | None = Header(default=None)) -> dict[str, Any]:
        user = await active_user(x_pms_user, body.language or "en")
        if not user:
            raise HTTPException(400, "Sign in to keep settings.")
        store.set_prefs(user, digest=body.digest, language=body.language,
                        hotel=body.hotel.upper() if body.hotel else None)
        return await get_prefs(x_pms_user)

    @app.post("/api/digest/test", status_code=204)
    async def digest_test(body: DigestTest, x_pms_user: str | None = Header(default=None)) -> None:
        """Sends the signed-in user today's email now, to check it arrives."""
        user = await active_user(x_pms_user, body.language)
        if not user or not digest.available:
            raise HTTPException(503, MESSAGES[body.language]["no_digest"])
        check_email_rate(user)
        try:
            await digest.send_to(user, body.language, body.hotel)
        except Exception:
            log.exception("test email failed")
            raise HTTPException(502, MESSAGES[body.language]["digest_failed"]) from None

    def scheduled_needs_email(user: str | None, schedule: str | None, language: str) -> None:
        if schedule and schedule != "none" and not (user and reports.available):
            raise HTTPException(400, MESSAGES[language]["no_digest"])

    def task_error(e: TaskError, language: str) -> HTTPException:
        return HTTPException(400, MESSAGES[language][e.code].format(**e.params))

    def task_zone(name: str | None) -> str:
        return name if name and valid_zone(name) else ""

    async def task_recipients(user: str, items: list[Recipient], language: str) -> list[dict[str, str]]:
        try:
            return await tasks.resolve(user, [r.model_dump() for r in items])
        except TaskError as e:
            raise task_error(e, language) from None

    @app.get("/api/reports")
    async def list_reports(x_pms_user: str | None = Header(default=None)) -> dict[str, Any]:
        """The user's saved reports, and whether they can be emailed on a schedule."""
        user = await active_user(x_pms_user, "en")
        return {"reports": store.reports(user), "scheduling_available": reports.available and bool(user),
                "send_time": settings.digest_time, "whatsapp_simulated": messenger.simulated}

    @app.post("/api/reports", status_code=201)
    async def create_report(body: NewReport, x_pms_user: str | None = Header(default=None)) -> dict[str, Any]:
        user = await active_user(x_pms_user, body.language)
        scheduled_needs_email(user, body.schedule, body.language)
        text = MESSAGES[body.language]
        if len(store.reports(user)) >= MAX_REPORTS:
            raise HTTPException(400, text["task_limit"].format(n=MAX_REPORTS))
        recipients = await task_recipients(user, body.recipients, body.language) if user else []
        document = template = None
        if body.document:
            try:
                conv = store.get_or_create(body.conversation_id, user) if body.conversation_id else None
                document, template = await asyncio.to_thread(tasks.document, conv.messages if conv else [], body.document,
                                                             user)
            except LookupError:
                raise HTTPException(404, text["not_found"]) from None
            except TaskError as e:
                raise task_error(e, body.language) from None
        return store.create_report(user, body.title, body.question, body.hotel, body.language, body.schedule,
                                   body.weekday, body.time or "", recipients, task_zone(body.timezone), document, template,
                                   body.period)

    @app.patch("/api/reports/{report_id}")
    async def change_report(report_id: str, body: ReportChange,
                            x_pms_user: str | None = Header(default=None)) -> dict[str, Any]:
        user = await active_user(x_pms_user, "en")
        report = store.report(user, report_id)
        if report is None:
            raise HTTPException(404, "Report not found.")
        scheduled_needs_email(user, body.schedule, report["language"])
        changes = body.model_dump(exclude_unset=True)
        if body.recipients and user:
            changes["recipients"] = await task_recipients(user, body.recipients, report["language"])
        if "timezone" in changes:
            changes["timezone"] = task_zone(body.timezone) or None  # an unknown one: as it was
        return store.update_report(user, report_id, **changes)

    @app.delete("/api/reports/{report_id}", status_code=204)
    async def delete_report(report_id: str, x_pms_user: str | None = Header(default=None)) -> None:
        user = await active_user(x_pms_user, "en")
        if not store.delete_report(user, report_id):
            raise HTTPException(404, "Report not found.")

    @app.post("/api/reports/{report_id}/send", status_code=202)
    async def send_report(report_id: str, x_pms_user: str | None = Header(default=None)) -> dict[str, str]:
        """Runs the report and emails it now, in the background (it takes a minute or so)."""
        user = await active_user(x_pms_user, "en")
        report = store.report(user, report_id)
        if report is None:
            raise HTTPException(404, "Report not found.")
        if not user or not reports.available:
            raise HTTPException(503, MESSAGES[report["language"]]["no_digest"])
        inflight_key = (user, report_id)
        if inflight_key in inflight_reports:
            return {"status": "sending"}
        if len(background) >= MAX_BACKGROUND_REPORTS:
            raise HTTPException(429, "Too many reports are currently being sent. Try again shortly.")
        check_email_rate(user)
        inflight_reports.add(inflight_key)

        async def go():
            try:
                async with report_sem:
                    await reports.send(user, report)
            except Exception:
                log.exception("sending report %s failed", report_id)
            finally:
                inflight_reports.discard(inflight_key)

        task = asyncio.create_task(go())
        background.add(task)
        task.add_done_callback(background.discard)
        return {"status": "sending"}

    @app.post("/api/feedback", status_code=204)
    async def feedback(body: Feedback, x_pms_user: str | None = Header(default=None)) -> None:
        """A thumbs up or down on an answer or a recommendation, or a recommendation marked done."""
        user = await active_user(x_pms_user, "en")
        store.set_feedback(user, body.kind, body.ref, body.value, body.note)

    @app.post("/api/uploads", status_code=201)
    async def upload(request: Request, filename: str = Query(min_length=1, max_length=300),
                     language: Literal["en", "es"] = Query(default="en"),
                     x_pms_user: str | None = Header(default=None)) -> dict[str, Any]:
        """Keeps a file to attach to a chat message (the request body is the file). Returns its
        file_id, to send in /api/chat's `files`."""
        user = await active_user(x_pms_user, language)
        try:
            declared = int(request.headers.get("content-length") or 0)
        except ValueError:
            declared = 0
        data = bytearray()
        if declared <= MAX_BYTES:
            async for chunk in request.stream():
                data += chunk
                if len(data) > MAX_BYTES:
                    break
        try:
            if declared > MAX_BYTES or len(data) > MAX_BYTES:
                raise UploadError("upload_too_big", 413)
            return await asyncio.to_thread(uploads.save, user, filename, bytes(data))
        except UploadError as e:
            raise HTTPException(e.status, MESSAGES[language][e.code]) from None

    @app.post("/api/uploads/google", status_code=201)
    async def upload_google(body: GoogleLink, x_pms_user: str | None = Header(default=None)) -> dict[str, Any]:
        """Keeps a copy of a Google Docs, Sheets or Slides file shared by link, like /api/uploads."""
        user = await active_user(x_pms_user, body.language)
        try:
            return await google.fetch(user, body.url)
        except UploadError as e:
            raise HTTPException(e.status, MESSAGES[body.language][e.code]) from None

    def follow(answer: Answer, after: int = 0) -> StreamingResponse:
        return StreamingResponse(answer.follow(after), media_type="text/event-stream",
                                 headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"})

    @app.post("/api/chat")
    async def chat(req: ChatRequest, x_pms_user: str | None = Header(default=None)) -> StreamingResponse:
        """Asks a question and streams its answer. The answer goes on if the connection closes: GET
        /api/chat/{answer_id} follows it again, and POST /api/chat/{answer_id}/stop ends it."""
        user = await active_user(x_pms_user, req.language)
        if req.answer_id and (asked_before := answers.get(user, req.answer_id)):
            return follow(asked_before)
        files = [uploads.get(file_id, user) for file_id in dict.fromkeys(req.files)]
        if not all(files):
            raise HTTPException(410, MESSAGES[req.language]["upload_missing"])
        message = req.message.strip()
        if not message and not files:
            raise HTTPException(422, "Write a message.")
        # What is shown and saved as the user's message, and what the model reads.
        shown = message or MESSAGES[req.language]["upload_ask"]
        try:
            conv = store.get_or_create(req.conversation_id, user)
        except LookupError:
            raise HTTPException(404, MESSAGES[req.language]["not_found"]) from None
        if conv.lock.locked():
            raise HTTPException(409, MESSAGES[req.language]["busy"])

        async def write(answer: Answer) -> None:
            answer.add("conversation", {"id": conv.id})
            copies, unopened = await google.attach(user, message, files)
            attached = [*files, *copies]
            # Saved with the turn, so the attachments show again when the conversation is reopened.
            events = [{"event": "files", "data": {"files": attached}}] if attached else []
            if req.hotel or req.period:  # and what it was asked about, for the answer's own line
                events.append({"event": "asked", "data": {"hotel": req.hotel, "period": req.period}})
            for ev in events:
                answer.add(ev["event"], ev["data"])
            reasons = MESSAGES[req.language]
            asked = shown + attachment_note(attached, [(link, reasons[code]) for link, code in unopened])
            async for ev in agent.run_turn(conv, asked, user, req.language, req.hotel, req.period,
                                           req.timezone, shown=shown):
                events.append(ev)
                # Only completed turns are kept, matching the history (failed turns are rolled
                # back), and before anyone hears it's done.
                if ev["event"] == "done":
                    store.save_turn(conv, shown, events)
                answer.add(ev["event"], ev["data"])

        await conv.lock.acquire()  # free, as checked above, so nothing else gets in between
        answer = answers.start(user, Answer(req.answer_id or secrets.token_hex(16), conv.id, shown), write,
                               MESSAGES[req.language]["failed"])
        answer.task.add_done_callback(lambda _: conv.lock.release())
        return follow(answer)

    async def own_answer(answer_id: str, user_header: str | None) -> Answer:
        answer = answers.get(await active_user(user_header, "en"), answer_id)
        if answer is None:
            raise HTTPException(404, "Answer not found.")
        return answer

    @app.get("/api/chat/{answer_id}")
    async def follow_answer(answer_id: str, after: int = Query(default=0, ge=0),
                            x_pms_user: str | None = Header(default=None)) -> StreamingResponse:
        """The answer's events after number `after` (each event's id), then the rest as they happen.
        404 a while after it finished: a completed one is in its conversation."""
        return follow(await own_answer(answer_id, x_pms_user), after)

    @app.post("/api/chat/{answer_id}/stop", status_code=204)
    async def stop_answer(answer_id: str, x_pms_user: str | None = Header(default=None)) -> None:
        await answers.stop(await own_answer(answer_id, x_pms_user))

    @app.get("/api/conversations")
    async def list_conversations(x_pms_user: str | None = Header(default=None)) -> dict[str, Any]:
        user = await active_user(x_pms_user, "en")
        return {"conversations": store.list(user)}

    @app.get("/api/conversations/{conversation_id}")
    async def get_conversation(conversation_id: str, x_pms_user: str | None = Header(default=None)) -> dict[str, Any]:
        user = await active_user(x_pms_user, "en")
        conv = store.load(conversation_id, user)
        answer = answers.running(user, conversation_id)
        if answer is not None:  # its question isn't saved yet, nor is a conversation that starts with it
            conv = conv or {"id": conversation_id, "title": answer.question, "updated": time.time(), "turns": []}
            conv["answering"] = {"answer_id": answer.id, "user": answer.question}
        if conv is None:
            raise HTTPException(404, "Conversation not found.")
        return conv

    @app.patch("/api/conversations/{conversation_id}")
    async def change_conversation(conversation_id: str, body: ConversationChange,
                                  x_pms_user: str | None = Header(default=None)) -> dict[str, Any]:
        """Renames or pins a conversation."""
        user = await active_user(x_pms_user, "en")
        if not store.update(conversation_id, user, body.title, body.pinned):
            raise HTTPException(404, "Conversation not found.")
        return {"id": conversation_id}

    @app.delete("/api/conversations/{conversation_id}", status_code=204)
    async def delete_conversation(conversation_id: str, x_pms_user: str | None = Header(default=None)) -> None:
        user = await active_user(x_pms_user, "en")
        try:
            deleted = store.delete(conversation_id, user)
        except RuntimeError:
            raise HTTPException(409, "This conversation is answering a message; try again when it's done.") from None
        if not deleted:
            raise HTTPException(404, "Conversation not found.")

    return app
