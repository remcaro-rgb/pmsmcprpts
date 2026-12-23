"""Regression tests for agent security and performance remediations (SEC-01, SEC-04, SEC-07, SEC-15, PERF-02, PERF-03, PERF-06)."""

import asyncio
import json
import sqlite3
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace

import httpx2
import pytest

from fakes import FakeClient, text_reply
from pms_agent.app import create_app
from pms_agent.config import Settings
from pms_agent.conversations import ConversationStore
from pms_agent.digest import Digest
from pms_agent.mailer import Mailer
from pms_agent.recommend import Overviews
from pms_agent.reports import Reports
from test_loop import toy_server


@pytest.fixture
def anyio_backend():
    return "asyncio"


TOKEN = "a" * 64


@pytest.mark.anyio
async def test_service_token_enforced_except_health(tmp_path):
    with pytest.raises(ValueError, match="at least 32"):
        create_app(Settings(mcp_url="unused", conversations_db=":memory:", service_token="too-short"),
                   FakeClient(text_reply("Hi.")), toy_server())

    app = create_app(
        Settings(mcp_url="unused", conversations_db=":memory:", artifacts_dir=str(tmp_path), service_token=TOKEN),
        FakeClient(text_reply("Hi.")),
        toy_server(),
    )
    async with httpx2.AsyncClient(transport=httpx2.ASGITransport(app=app), base_url="http://test") as http:
        assert (await http.get("/api/health")).status_code == 200
        assert (await http.get("/api/conversations")).status_code == 401
        assert (await http.get("/api/conversations", headers={"x-agent-token": "wrong"})).status_code == 401
        assert (await http.get("/api/conversations", headers={"x-agent-token": TOKEN})).status_code == 200


@pytest.mark.anyio
async def test_files_endpoint_enforces_owner_and_security_headers(tmp_path):
    fid = "0123456789abcdef0123456789abcdef"
    (tmp_path / fid).write_bytes(b"secret-report")
    (tmp_path / f"{fid}.json").write_text(json.dumps({
        "file_id": fid, "filename": "report.pdf", "mime": "application/pdf",
        "size_bytes": 13, "owner": "alice@hotel.example",
    }))
    app = create_app(
        Settings(mcp_url="unused", conversations_db=":memory:", artifacts_dir=str(tmp_path), service_token=TOKEN),
        FakeClient(text_reply("Hi.")),
        toy_server(),
    )
    async with httpx2.AsyncClient(transport=httpx2.ASGITransport(app=app), base_url="http://test") as http:
        # Missing service token -> 401
        assert (await http.get(f"/files/{fid}", headers={"x-pms-user": "alice@hotel.example"})).status_code == 401
        # Different user -> 404 (fail closed)
        assert (await http.get(f"/files/{fid}", headers={"x-agent-token": TOKEN, "x-pms-user": "bob@hotel.example"})).status_code == 404
        # No user -> 404
        assert (await http.get(f"/files/{fid}", headers={"x-agent-token": TOKEN})).status_code == 404
        # Owner -> 200 with nosniff and no-referrer
        r = await http.get(f"/files/{fid}", headers={"x-agent-token": TOKEN, "x-pms-user": "alice@hotel.example"})
        assert r.status_code == 200
        assert r.content == b"secret-report"
        assert r.headers.get("x-content-type-options") == "nosniff"
        assert r.headers.get("referrer-policy") == "no-referrer"


@pytest.mark.anyio
async def test_scheduled_digest_and_reports_skip_inactive_users():
    store = ConversationStore(":memory:")
    store.set_prefs("active@hotel.example", digest=True, language="en")
    store.set_prefs("inactive@hotel.example", digest=True, language="en")
    store.create_report("active@hotel.example", "Daily", "How is today?", None, "en", "daily", 0)
    store.create_report("inactive@hotel.example", "Daily", "How is today?", None, "en", "daily", 0)

    async def is_active(email: str) -> bool:
        return email == "active@hotel.example"

    sent_digests: list[str] = []
    sent_reports: list[str] = []

    class FakeOverviews:
        async def get(self, user, hotel=None):
            return {"hotels": [{"hotel_code": "LIS", "name": "Lisbon", "today": "2026-10-20", "currency": "EUR",
                                "occupancy_today": 0.8, "arrivals_today": 5, "departures_today": 4}]}

    class FakeDaily:
        zone = timezone.utc

        async def get(self, user, language, hotel=None):
            return {"recommendations": [{"title": "Raise BAR", "detail": "High demand.", "impact": "+5%", "kind": "money"}]}

    settings = Settings(mcp_url="unused", conversations_db=":memory:", smtp_host="smtp.example")
    digest = Digest(settings, store, FakeOverviews(), FakeDaily(),
                    mailer=Mailer(settings, smtp=lambda _s, to, *_a: sent_digests.append(to)), is_active=is_active)
    assert await digest.send_all() == 1
    assert sent_digests == ["active@hotel.example"]

    reports = Reports(settings, store, None, is_active=is_active)

    async def fake_send(owner, _report, _now):
        sent_reports.append(owner)
        return "ok"

    reports.send = fake_send
    assert await reports.run_due(datetime.now(timezone.utc) + timedelta(days=1)) == 1
    assert sent_reports == ["active@hotel.example"]


@pytest.mark.anyio
async def test_overviews_lru_eviction_and_single_flight():
    calls = 0

    class FakeMCP:
        async def __aenter__(self):
            return self

        async def __aexit__(self, *a):
            return False

        async def call_tool(self, name, args):
            nonlocal calls
            calls += 1
            await asyncio.sleep(0.02)
            return SimpleNamespace(is_error=False, structured_content={"hotels": [{"hotel_code": args.get("hotel") or "ALL"}]}, content=[])

    agent = SimpleNamespace(_mcp=lambda _user: FakeMCP())
    overviews = Overviews(agent)
    overviews.MAX_CACHE = 3

    # Concurrent cold requests for the same key share one fetch (single-flight).
    r1, r2, r3 = await asyncio.gather(
        overviews.get("u1", "LIS", "mtd"),
        overviews.get("u1", "LIS", "mtd"),
        overviews.get("u1", "LIS", "mtd"),
    )
    assert calls == 1
    assert r1 == r2 == r3

    # LRU evicts oldest single entry instead of clearing all entries.
    await overviews.get("u2", "OPO", "mtd")
    await overviews.get("u3", "BCN", "mtd")
    # Touch u1 so u2 becomes the oldest.
    await overviews.get("u1", "LIS", "mtd")
    await overviews.get("u4", "FRA", "mtd")
    assert len(overviews.cache) == 3
    assert ("u2", "OPO", "mtd") not in overviews.cache
    assert ("u1", "LIS", "mtd") in overviews.cache
    assert ("u3", "BCN", "mtd") in overviews.cache
    assert ("u4", "FRA", "mtd") in overviews.cache


def test_conversation_store_uses_wal_mode(tmp_path):
    db_file = tmp_path / "conversations.sqlite"
    store = ConversationStore(str(db_file))
    store.get_or_create(None, "alice@hotel.example")
    with sqlite3.connect(db_file) as con:
        mode = con.execute("PRAGMA journal_mode").fetchone()[0]
    assert mode.lower() == "wal"


@pytest.mark.anyio
async def test_email_send_rate_limit():
    app = create_app(
        Settings(mcp_url="unused", conversations_db=":memory:", smtp_host="smtp.example"),
        FakeClient(text_reply("Hi.")),
        toy_server(),
    )
    async with httpx2.AsyncClient(transport=httpx2.ASGITransport(app=app), base_url="http://test") as http:
        headers = {"x-pms-user": "alice@hotel.example"}
        # First 5 attempts pass rate limit (may fail upstream SMTP with 502, which is fine); 6th is 429.
        statuses = []
        for _ in range(6):
            r = await http.post("/api/digest/test", headers=headers, json={"language": "en"})
            statuses.append(r.status_code)
        assert all(s != 429 for s in statuses[:5])
        assert statuses[5] == 429
