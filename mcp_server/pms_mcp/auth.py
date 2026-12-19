"""Sign-in for remote users, e.g. people adding this server as a custom connector in Claude.

The MCP server is its own OAuth 2.1 authorization server (dynamic client registration, PKCE),
as MCP clients expect, and delegates the actual login to an OpenID Connect provider (Google,
Microsoft Entra, Auth0, Okta, Keycloak, ...). Only users on an allowlist get in.

    Claude --/authorize--> this server --redirect--> OIDC provider (login)
    OIDC provider --/oauth/callback--> this server (checks the allowlist) --code--> Claude
    Claude --/token--> this server --access token (subject = user's email)--> Claude

Clients, codes and tokens live in a small SQLite file; codes and tokens are stored hashed.
"""

import base64
import hashlib
import hmac
import json
import secrets
import sqlite3
import threading
import time
from collections.abc import Callable, Mapping
from dataclasses import dataclass, field
from urllib.parse import urlencode

import httpx2
import jwt
from mcp.server.auth.middleware.auth_context import auth_context_var, get_access_token
from mcp.server.auth.middleware.bearer_auth import AuthenticatedUser
from mcp.server.auth.provider import (
    AccessToken,
    AuthorizationCode,
    AuthorizationParams,
    AuthorizeError,
    RefreshToken,
    TokenError,
    construct_redirect_uri,
)
from mcp.shared.auth import OAuthClientInformationFull, OAuthToken
from starlette.requests import Request
from starlette.responses import HTMLResponse, RedirectResponse, Response

SCOPE = "pms"
ACCESS_TTL = 3600
REFRESH_TTL = 30 * 86400
CODE_TTL = 300
LOGIN_TTL = 600
LINK_TTL = 24 * 3600
ID_TOKEN_ALGORITHMS = ["RS256", "RS384", "RS512", "PS256", "PS384", "PS512", "ES256", "ES384", "ES512", "EdDSA"]
LOCAL_USER = "local"  # stdio / unauthenticated deployments
SERVICE_USER = "website"  # the website's agent, via the service token


_local_identity = LOCAL_USER


def set_local_identity(email: str) -> None:
    """Who local (stdio) use acts as, e.g. an administrator in the user directory."""
    global _local_identity
    _local_identity = email.strip().lower() or LOCAL_USER


def current_user() -> str:
    """Who is calling the current tool: the signed-in user's email, or a fixed owner."""
    token = get_access_token()
    return token.subject if token and token.subject else _local_identity


def service_token_user(token: str, service_token: str) -> str | None:
    """Who a service-token bearer acts for, or None if it isn't the service token.

    The website's agent sends `<service token>` or `<service token>:<base64url email>` to act
    for the user signed in to the website."""
    head, rest = token[: len(service_token)], token[len(service_token):]
    if not hmac.compare_digest(head.encode(), service_token.encode()):
        return None
    if not rest:
        return SERVICE_USER
    if not rest.startswith(":"):
        return None
    try:
        encoded = rest[1:]
        email = base64.urlsafe_b64decode(encoded + "=" * (-len(encoded) % 4)).decode().strip().lower()
    except (ValueError, UnicodeDecodeError):
        return None
    return email if "@" in email and len(email) <= 320 else None


def _hash(value: str) -> str:
    return hashlib.sha256(value.encode()).hexdigest()


def _csv(value: str | None) -> set[str]:
    return {v.strip().lower() for v in (value or "").split(",") if v.strip()}


@dataclass
class AuthConfig:
    public_url: str  # e.g. https://pms.example.com; the MCP endpoint is {public_url}/mcp
    oidc_issuer: str
    oidc_client_id: str
    oidc_client_secret: str
    allowed_emails: set[str] = field(default_factory=set)
    allowed_domains: set[str] = field(default_factory=set)
    allow_any_user: bool = False
    db_path: str = "pms-auth.sqlite"
    service_token: str | None = None  # lets the website's agent call the server
    signing_key: str | None = None  # for download links; generated and stored if unset
    allow_preferred_username: bool = False
    allow_unverified_email: bool = False

    @classmethod
    def from_env(cls, env: Mapping[str, str]) -> "AuthConfig | None":
        """None when PMS_PUBLIC_URL is unset (local use without sign-in)."""
        public_url = env.get("PMS_PUBLIC_URL", "").rstrip("/")
        if not public_url:
            return None
        missing = [k for k in ("PMS_OIDC_ISSUER", "PMS_OIDC_CLIENT_ID", "PMS_OIDC_CLIENT_SECRET") if not env.get(k)]
        if missing:
            raise ValueError(f"PMS_PUBLIC_URL is set, so sign-in is on; also set {', '.join(missing)}.")
        config = cls(
            public_url=public_url,
            oidc_issuer=env["PMS_OIDC_ISSUER"].rstrip("/"),
            oidc_client_id=env["PMS_OIDC_CLIENT_ID"],
            oidc_client_secret=env["PMS_OIDC_CLIENT_SECRET"],
            allowed_emails=_csv(env.get("PMS_ALLOWED_EMAILS")),
            allowed_domains=_csv(env.get("PMS_ALLOWED_DOMAINS")),
            allow_any_user=env.get("PMS_ALLOW_ANY_USER", "").lower() == "true",
            db_path=env.get("PMS_AUTH_DB", "pms-auth.sqlite"),
            service_token=env.get("PMS_MCP_SERVICE_TOKEN") or None,
            signing_key=env.get("PMS_SIGNING_KEY") or None,
            allow_preferred_username=env.get("PMS_OIDC_ALLOW_PREFERRED_USERNAME", "").lower() == "true",
            allow_unverified_email=env.get("PMS_OIDC_ALLOW_UNVERIFIED_EMAIL", "").lower() == "true",
        )
        if not (config.allowed_emails or config.allowed_domains or config.allow_any_user):
            raise ValueError("Set PMS_ALLOWED_EMAILS and/or PMS_ALLOWED_DOMAINS to say who may connect "
                             "(or PMS_ALLOW_ANY_USER=true to accept any account the provider signs in).")
        if config.service_token is not None and len(config.service_token) < 32:
            raise ValueError("PMS_MCP_SERVICE_TOKEN must be at least 32 characters (openssl rand -hex 32).")
        return config

    @property
    def callback_url(self) -> str:
        return f"{self.public_url}/oauth/callback"

    def allows(self, email: str) -> bool:
        email = email.lower()
        return (self.allow_any_user or email in self.allowed_emails
                or email.rsplit("@", 1)[-1] in self.allowed_domains)


class AuthStore:
    def __init__(self, path: str):
        self._lock = threading.Lock()
        self.db = sqlite3.connect(path, check_same_thread=False)
        self.db.execute("PRAGMA journal_mode = WAL")
        self.db.execute("PRAGMA synchronous = NORMAL")
        self.db.execute("PRAGMA busy_timeout = 5000")
        self.db.executescript("""
            CREATE TABLE IF NOT EXISTS clients (client_id TEXT PRIMARY KEY, data TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS logins (state TEXT PRIMARY KEY, data TEXT NOT NULL, expires REAL NOT NULL);
            CREATE TABLE IF NOT EXISTS codes (code_hash TEXT PRIMARY KEY, data TEXT NOT NULL, expires REAL NOT NULL);
            CREATE TABLE IF NOT EXISTS tokens (
                token_hash TEXT PRIMARY KEY, kind TEXT NOT NULL, pair_hash TEXT, client_id TEXT NOT NULL,
                subject TEXT NOT NULL, scopes TEXT NOT NULL, resource TEXT, expires REAL NOT NULL);
            CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        """)
        self.db.commit()

    def execute(self, sql: str, args: tuple = ()) -> sqlite3.Cursor:
        with self._lock:
            cur = self.db.execute(sql, args)
            self.db.commit()
            return cur

    def fetchone(self, sql: str, args: tuple = ()):
        with self._lock:
            return self.db.execute(sql, args).fetchone()

    def executemany(self, sql: str, rows: list[tuple]) -> None:
        with self._lock:
            self.db.executemany(sql, rows)
            self.db.commit()

    def setting(self, key: str, default: Callable[[], str]) -> str:
        row = self.fetchone("SELECT value FROM settings WHERE key = ?", (key,))
        if row:
            return row[0]
        value = default()
        self.execute("INSERT INTO settings VALUES (?, ?)", (key, value))
        return value

    def purge(self) -> None:
        now = time.time()
        with self._lock:
            for table in ("logins", "codes", "tokens"):
                self.db.execute(f"DELETE FROM {table} WHERE expires < ?", (now,))
            self.db.commit()


class OIDCAuthProvider:
    """OAuthAuthorizationServerProvider that signs users in through an OIDC provider."""

    def __init__(self, config: AuthConfig, http_client: Callable[[], httpx2.AsyncClient] | None = None):
        self.config = config
        self.store = AuthStore(config.db_path)
        self.signing_key = (config.signing_key or self.store.setting("signing_key", lambda: secrets.token_hex(32))).encode()
        self._http = http_client or (lambda: httpx2.AsyncClient(timeout=15))
        self._discovery: dict | None = None
        self._jwks: jwt.PyJWKSet | None = None

    # ---------- OIDC provider metadata ----------

    async def discovery(self) -> dict:
        if self._discovery is None:
            async with self._http() as http:
                r = await http.get(f"{self.config.oidc_issuer}/.well-known/openid-configuration")
                r.raise_for_status()
                self._discovery = r.json()
        return self._discovery

    async def _signing_key(self, kid: str | None) -> jwt.PyJWK:
        for attempt in range(2):
            if self._jwks is None or attempt:
                async with self._http() as http:
                    r = await http.get((await self.discovery())["jwks_uri"])
                    r.raise_for_status()
                    self._jwks = jwt.PyJWKSet.from_dict(r.json())
            for key in self._jwks.keys:
                if kid is None or key.key_id == kid:
                    return key
        raise ValueError("The ID token was signed with an unknown key.")

    # ---------- client registration ----------

    async def get_client(self, client_id: str) -> OAuthClientInformationFull | None:
        row = self.store.execute("SELECT data FROM clients WHERE client_id = ?", (client_id,)).fetchone()
        return OAuthClientInformationFull.model_validate_json(row[0]) if row else None

    async def register_client(self, client_info: OAuthClientInformationFull) -> None:
        self.store.execute("INSERT OR REPLACE INTO clients VALUES (?, ?)",
                           (client_info.client_id, client_info.model_dump_json()))

    # ---------- authorization: hand off to the OIDC provider ----------

    async def authorize(self, client: OAuthClientInformationFull, params: AuthorizationParams) -> str:
        try:
            meta = await self.discovery()
        except httpx2.HTTPError as e:
            raise AuthorizeError("temporarily_unavailable", "The sign-in provider is unreachable.") from e
        self.store.purge()
        state, verifier, nonce = secrets.token_urlsafe(32), secrets.token_urlsafe(48), secrets.token_urlsafe(16)
        login = {"client_id": client.client_id, "params": params.model_dump(mode="json"),
                 "verifier": verifier, "nonce": nonce}
        self.store.execute("INSERT INTO logins VALUES (?, ?, ?)", (state, json.dumps(login), time.time() + LOGIN_TTL))
        challenge = base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).rstrip(b"=").decode()
        return meta["authorization_endpoint"] + "?" + urlencode({
            "response_type": "code",
            "client_id": self.config.oidc_client_id,
            "redirect_uri": self.config.callback_url,
            "scope": "openid email profile",
            "state": state,
            "nonce": nonce,
            "code_challenge": challenge,
            "code_challenge_method": "S256",
        })

    async def handle_callback(self, request: Request) -> Response:
        """GET /oauth/callback: the OIDC provider returns here after the user signs in."""
        state = request.query_params.get("state", "")
        row = self.store.execute("SELECT data, expires FROM logins WHERE state = ?", (state,)).fetchone()
        self.store.execute("DELETE FROM logins WHERE state = ?", (state,))
        if not row or row[1] < time.time():
            return _page("Sign-in expired", "This sign-in link has expired. Start connecting again from Claude.", 400)
        login = json.loads(row[0])
        params = AuthorizationParams.model_validate(login["params"])

        def back_to_client(**query: str | None) -> Response:
            return RedirectResponse(construct_redirect_uri(str(params.redirect_uri), state=params.state, **query), 302)

        if request.query_params.get("error"):
            return back_to_client(error="access_denied", error_description="Sign-in was cancelled or failed.")
        try:
            email = await self._verified_email(request.query_params.get("code", ""), login)
        except (httpx2.HTTPError, jwt.PyJWTError, ValueError, KeyError) as e:
            return _page("Sign-in failed", f"We could not verify your sign-in: {e}", 400)
        if not self.config.allows(email):
            return _page("Access not allowed",
                         f"{email} is not allowed to use this hotel reporting server. Ask the administrator "
                         "to add your account, then connect again.", 403)

        code = secrets.token_urlsafe(32)
        auth_code = AuthorizationCode(
            code=code, scopes=params.scopes or [SCOPE], expires_at=time.time() + CODE_TTL,
            client_id=login["client_id"], code_challenge=params.code_challenge,
            redirect_uri=params.redirect_uri, redirect_uri_provided_explicitly=params.redirect_uri_provided_explicitly,
            resource=params.resource, subject=email,
        )
        self.store.execute("INSERT INTO codes VALUES (?, ?, ?)",
                           (_hash(code), auth_code.model_dump_json(), auth_code.expires_at))
        return back_to_client(code=code)

    async def _verified_email(self, code: str, login: dict) -> str:
        meta = await self.discovery()
        async with self._http() as http:
            r = await http.post(meta["token_endpoint"], data={
                "grant_type": "authorization_code",
                "code": code,
                "redirect_uri": self.config.callback_url,
                "client_id": self.config.oidc_client_id,
                "client_secret": self.config.oidc_client_secret,
                "code_verifier": login["verifier"],
            }, headers={"Accept": "application/json"})
            r.raise_for_status()
        id_token = r.json()["id_token"]
        key = await self._signing_key(jwt.get_unverified_header(id_token).get("kid"))
        # Asymmetric algorithms only, so a forged HS256 token can't use the public key as a secret.
        claims = jwt.decode(id_token, key, algorithms=ID_TOKEN_ALGORITHMS, audience=self.config.oidc_client_id,
                            issuer=meta["issuer"], options={"require": ["exp", "iat", "sub"]})
        if not hmac.compare_digest(claims.get("nonce", ""), login["nonce"]):
            raise ValueError("nonce mismatch")
        email = claims.get("email") or (claims.get("preferred_username") if self.config.allow_preferred_username else None)
        if not email or "@" not in email:
            raise ValueError("the provider did not share an email address")
        if not self.config.allow_unverified_email and claims.get("email_verified") is not True:
            raise ValueError(f"the email address {email} is not verified")
        return email.lower()

    # ---------- codes and tokens ----------

    async def load_authorization_code(self, client: OAuthClientInformationFull,
                                      authorization_code: str) -> AuthorizationCode | None:
        row = self.store.fetchone("SELECT data, expires FROM codes WHERE code_hash = ?",
                                  (_hash(authorization_code),))
        if not row or row[1] < time.time():
            return None
        code = AuthorizationCode.model_validate_json(row[0])
        return code if code.client_id == client.client_id else None

    async def exchange_authorization_code(self, client: OAuthClientInformationFull,
                                          authorization_code: AuthorizationCode) -> OAuthToken:
        deleted = self.store.execute("DELETE FROM codes WHERE code_hash = ?", (_hash(authorization_code.code),))
        if deleted.rowcount != 1:
            raise TokenError("invalid_grant", "authorization code already used")
        return self._issue(client.client_id, authorization_code.subject or "", authorization_code.scopes,
                           authorization_code.resource)

    def _issue(self, client_id: str, subject: str, scopes: list[str], resource: str | None) -> OAuthToken:
        access, refresh = secrets.token_urlsafe(32), secrets.token_urlsafe(32)
        now = time.time()
        rows = [(_hash(access), "access", _hash(refresh), client_id, subject, json.dumps(scopes), resource,
                 now + ACCESS_TTL),
                (_hash(refresh), "refresh", _hash(access), client_id, subject, json.dumps(scopes), resource,
                 now + REFRESH_TTL)]
        self.store.executemany("INSERT INTO tokens VALUES (?, ?, ?, ?, ?, ?, ?, ?)", rows)
        return OAuthToken(access_token=access, token_type="Bearer", expires_in=ACCESS_TTL,
                          refresh_token=refresh, scope=" ".join(scopes))

    def _load(self, token: str, kind: str) -> tuple | None:
        row = self.store.fetchone(
            "SELECT client_id, subject, scopes, resource, expires FROM tokens WHERE token_hash = ? AND kind = ?",
            (_hash(token), kind))
        if not row or row[4] < time.time() or not self.config.allows(row[1]):
            return None
        return row

    async def load_refresh_token(self, client: OAuthClientInformationFull, refresh_token: str) -> RefreshToken | None:
        row = self._load(refresh_token, "refresh")
        if not row or row[0] != client.client_id:
            return None
        return RefreshToken(token=refresh_token, client_id=row[0], subject=row[1], scopes=json.loads(row[2]),
                            resource=row[3], expires_at=int(row[4]))

    async def exchange_refresh_token(self, client: OAuthClientInformationFull, refresh_token: RefreshToken,
                                     scopes: list[str]) -> OAuthToken:
        h = _hash(refresh_token.token)
        with self.store._lock:
            row = self.store.db.execute(
                "SELECT pair_hash FROM tokens WHERE token_hash = ? AND kind = 'refresh' AND client_id = ?",
                (h, client.client_id)).fetchone()
            deleted = self.store.db.execute(
                "DELETE FROM tokens WHERE token_hash = ? AND kind = 'refresh' AND client_id = ?",
                (h, client.client_id))
            if deleted.rowcount == 1 and row and row[0]:
                self.store.db.execute("DELETE FROM tokens WHERE token_hash = ?", (row[0],))
            self.store.db.commit()
        if deleted.rowcount != 1:
            raise TokenError("invalid_grant", "refresh token already used")
        return self._issue(client.client_id, refresh_token.subject or "", scopes or refresh_token.scopes,
                           refresh_token.resource)

    async def load_access_token(self, token: str) -> AccessToken | None:
        if self.config.service_token:
            user = service_token_user(token, self.config.service_token)
            if user is not None:
                return AccessToken(token=token, client_id=SERVICE_USER, scopes=[SCOPE], subject=user,
                                   resource=f"{self.config.public_url}/mcp")
        row = self._load(token, "access")
        if not row:
            return None
        return AccessToken(token=token, client_id=row[0], subject=row[1], scopes=json.loads(row[2]),
                           resource=row[3], expires_at=int(row[4]))

    async def revoke_token(self, token: AccessToken | RefreshToken) -> None:
        h = _hash(token.token)
        with self.store._lock:
            row = self.store.db.execute("SELECT pair_hash FROM tokens WHERE token_hash = ?", (h,)).fetchone()
            self.store.db.execute("DELETE FROM tokens WHERE token_hash IN (?, ?)", (h, row[0] if row else h))
            self.store.db.commit()

    # ---------- signed download links ----------

    def _signature(self, file_id: str, expires: int) -> str:
        return hmac.new(self.signing_key, f"{file_id}:{expires}".encode(), hashlib.sha256).hexdigest()[:40]

    def download_url(self, file_id: str) -> str:
        expires = int(time.time()) + LINK_TTL
        return f"{self.config.public_url}/files/{file_id}?exp={expires}&sig={self._signature(file_id, expires)}"

    def link_is_valid(self, file_id: str, expires: str, signature: str) -> bool:
        if not expires.isdigit() or int(expires) < time.time():
            return False
        return hmac.compare_digest(self._signature(file_id, int(expires)), signature)


def _page(title: str, message: str, status: int) -> HTMLResponse:
    from html import escape

    return HTMLResponse(
        f"<!doctype html><meta charset=utf-8><meta name=viewport content='width=device-width,initial-scale=1'>"
        f"<title>{escape(title)}</title><body style='font-family:system-ui,sans-serif;max-width:32rem;"
        f"margin:15vh auto;padding:0 1rem;color:#0b0b0b'><h1 style='font-size:1.4rem'>{escape(title)}</h1>"
        f"<p style='color:#52514e;line-height:1.5'>{escape(message)}</p></body>",
        status_code=status)


class ServiceTokenMiddleware:
    """For a private MCP server (no PMS_PUBLIC_URL): only the website's agent may call it, with
    PMS_MCP_SERVICE_TOKEN, and tools see the website user it acts for (for per-hotel access)."""

    def __init__(self, app, service_token: str):
        if len(service_token) < 32:
            raise ValueError("PMS_MCP_SERVICE_TOKEN must be at least 32 characters (openssl rand -hex 32).")
        self.app, self.service_token = app, service_token

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http":
            return await self.app(scope, receive, send)
        auth = dict(scope.get("headers") or []).get(b"authorization", b"").decode("latin-1")
        scheme, _, token = auth.partition(" ")
        user = service_token_user(token, self.service_token) if scheme.lower() == "bearer" else None
        if user is None:
            response = Response('{"error": "invalid_token"}', status_code=401, media_type="application/json",
                                headers={"WWW-Authenticate": 'Bearer error="invalid_token"'})
            return await response(scope, receive, send)
        access = AccessToken(token=token, client_id=SERVICE_USER, scopes=[SCOPE], subject=user)
        context = auth_context_var.set(AuthenticatedUser(access))
        try:
            await self.app(scope, receive, send)
        finally:
            auth_context_var.reset(context)
