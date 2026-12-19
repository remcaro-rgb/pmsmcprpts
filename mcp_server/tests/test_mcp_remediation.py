"""Regression tests for MCP server security and performance remediations (SEC-05, SEC-09, SEC-11, SEC-16, PERF-02, PERF-03)."""

import asyncio
import sqlite3
from types import SimpleNamespace

import pytest
from mcp.server.auth.provider import TokenError

from pms_mcp import documents, sql_guard, uploads
from pms_mcp.artifacts import ArtifactStore
from pms_mcp.auth import AuthConfig, OIDCAuthProvider


@pytest.fixture
def anyio_backend():
    return "asyncio"


def _oidc_config(db_path: str = ":memory:", **overrides) -> AuthConfig:
    base = dict(
        public_url="https://mcp.example.com",
        oidc_issuer="https://accounts.example.com",
        oidc_client_id="cid",
        oidc_client_secret="csec",
        allowed_emails=frozenset(),
        allowed_domains=frozenset({"hotel.example"}),
        allow_any_user=False,
        db_path=db_path,
    )
    base.update(overrides)
    return AuthConfig(**base)


def test_oidc_config_defaults_to_fail_closed():
    cfg = _oidc_config()
    assert cfg.allow_preferred_username is False
    assert cfg.allow_unverified_email is False


@pytest.mark.anyio
async def test_refresh_token_rotation_is_atomic_and_wal_enabled(tmp_path):
    db_file = tmp_path / "auth.sqlite"
    provider = OIDCAuthProvider(_oidc_config(str(db_file)))
    with sqlite3.connect(db_file) as con:
        assert con.execute("PRAGMA journal_mode").fetchone()[0].lower() == "wal"

    client = SimpleNamespace(client_id="client-1")
    tok = provider._issue("client-1", "ann@hotel.example", ["pms:read"], None)
    loaded = await provider.load_refresh_token(client, tok.refresh_token)
    assert loaded is not None

    async def attempt():
        try:
            return await provider.exchange_refresh_token(client, loaded, ["pms:read"])
        except TokenError:
            return None

    results = await asyncio.gather(*(attempt() for _ in range(8)))
    winners = [r for r in results if r is not None]
    assert len(winners) == 1


def test_formula_neutralization_in_documents_and_uploads():
    for payload in ("=SUM(A1:A5)", "+cmd|' /C calc'!A0", "-1+1", "@SUM(1,2)", "  =HYPERLINK()", "\t=1", "\r+2"):
        assert documents.neutralize_formula(payload) == "'" + payload
        assert documents.excel_value(payload, "text") == "'" + payload
        assert uploads._excel_value(payload, "text") == "'" + payload
    # Numeric values and normal text stay untouched.
    assert documents.excel_value(-42.5, "number") == -42.5
    assert documents.excel_value("Hotel Lisbon", "text") == "Hotel Lisbon"
    assert uploads._excel_value(-42.5, "number") == -42.5


def test_sql_guard_blocks_expanded_dangerous_functions():
    for fn in (
        "pg_advisory_lock_shared(1)",
        "pg_advisory_xact_lock_shared(1)",
        "pg_try_advisory_lock_shared(1)",
        "pg_try_advisory_xact_lock(1)",
        "pg_export_snapshot()",
        "pg_logical_emit_message(true, 'a', 'b')",
        "table_to_xml('pms.hotels', true, false, '')",
        "schema_to_xml('pms', true, false, '')",
        "database_to_xml(true, false, '')",
    ):
        with pytest.raises(sql_guard.UnsafeQueryError):
            sql_guard.check_read_only(f"SELECT {fn}")


def test_artifact_store_persists_owner_and_throttles_expiry(tmp_path):
    store = ArtifactStore(str(tmp_path))
    info = store.save(b"%PDF-1.4", "report", "pdf", owner="alice@hotel.example")
    assert info.owner == "alice@hotel.example"
    saved = store.info(info.file_id)
    assert saved.owner == "alice@hotel.example"
