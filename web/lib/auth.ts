// Website sign-in (server side only) with an encrypted session cookie. Two modes:
// - WEB_AUTH=password: accounts in the user directory (email or unique ID and password), checked by
//   the agent; administrators manage them in /admin.
// - WEB_AUTH=oidc: OpenID Connect (e.g. Google) with an email/domain allowlist; the same provider
//   and allowlist as the MCP server's connector sign-in can be reused.

import { EncryptJWT, jwtDecrypt } from "jose";

export const SESSION_COOKIE = "pms_session";
export const LOGIN_COOKIE = "pms_login";
export const STEP_COOKIE = "pms_step";
export const USER_HEADER = "x-pms-user";
export const SESSION_HEADER = "x-pms-session";
const SESSION_HOURS = 12;
const LOGIN_MINUTES = 10;

export type AuthMode = "oidc" | "password";

export type AuthConfig = {
  mode: AuthMode;
  issuer: string;
  clientId: string;
  clientSecret: string;
  publicUrl: string; // where the website is reachable, for the redirect URI ("" in password mode: the request's)
  allowedEmails: Set<string>;
  allowedDomains: Set<string>;
  allowAnyUser: boolean;
  allowPreferredUsername: boolean; // opt-in fallback when OIDC provider omits email claim
  allowUnverifiedEmail: boolean; // opt-in for providers that omit email_verified
  allowHttp: boolean; // tests only: plain-HTTP identity provider
  trustProxy: boolean; // trust X-Forwarded-Host/Proto only behind a trusted proxy/tunnel
  secret: string;
};

const csv = (v: string | undefined) =>
  new Set((v ?? "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean));

/** Null when sign-in is off. Throws when it's on but misconfigured. */
export function authConfig(env: Record<string, string | undefined> = process.env): AuthConfig | null {
  // Tolerate spaces and quotes copied into .env.
  const mode = (env.WEB_AUTH ?? "").trim().replace(/^(["'])(.*)\1$/, "$2").trim().toLowerCase();
  const trustProxy = env.TRUST_PROXY === "true";
  if (mode === "password") {
    const secret = env.WEB_SESSION_SECRET ?? "";
    if (secret.length < 32) throw new Error("WEB_SESSION_SECRET must be at least 32 characters.");
    return {
      mode: "password",
      issuer: "",
      clientId: "",
      clientSecret: "",
      publicUrl: (env.WEB_PUBLIC_URL ?? "").replace(/\/$/, ""),
      allowedEmails: new Set(),
      allowedDomains: new Set(),
      allowAnyUser: true, // the user directory decides, through the agent
      allowPreferredUsername: false,
      allowUnverifiedEmail: false,
      allowHttp: false,
      trustProxy,
      secret,
    };
  }
  if (mode && mode !== "oidc") throw new Error(`WEB_AUTH must be "oidc", "password" or empty (it is ${JSON.stringify(env.WEB_AUTH)}).`);
  if (mode !== "oidc") return null;
  const config: AuthConfig = {
    mode: "oidc",
    issuer: (env.PMS_OIDC_ISSUER ?? "").replace(/\/$/, ""),
    clientId: env.WEB_OIDC_CLIENT_ID || env.PMS_OIDC_CLIENT_ID || "",
    clientSecret: env.WEB_OIDC_CLIENT_SECRET || env.PMS_OIDC_CLIENT_SECRET || "",
    publicUrl: (env.WEB_PUBLIC_URL ?? "").replace(/\/$/, ""),
    allowedEmails: csv(env.PMS_ALLOWED_EMAILS),
    allowedDomains: csv(env.PMS_ALLOWED_DOMAINS),
    allowAnyUser: env.PMS_ALLOW_ANY_USER === "true",
    allowPreferredUsername: env.PMS_OIDC_ALLOW_PREFERRED_USERNAME === "true",
    allowUnverifiedEmail: env.PMS_OIDC_ALLOW_UNVERIFIED_EMAIL === "true",
    allowHttp: env.PMS_OIDC_ALLOW_HTTP === "true",
    trustProxy,
    secret: env.WEB_SESSION_SECRET ?? "",
  };
  const missing = Object.entries({
    PMS_OIDC_ISSUER: config.issuer,
    WEB_OIDC_CLIENT_ID: config.clientId,
    WEB_OIDC_CLIENT_SECRET: config.clientSecret,
    WEB_PUBLIC_URL: config.publicUrl,
  }).filter(([, v]) => !v).map(([k]) => k);
  if (missing.length) throw new Error(`WEB_AUTH=oidc needs ${missing.join(", ")}.`);
  if (config.secret.length < 32) throw new Error("WEB_SESSION_SECRET must be at least 32 characters.");
  if (!config.allowedEmails.size && !config.allowedDomains.size && !config.allowAnyUser) {
    throw new Error("Set PMS_ALLOWED_EMAILS and/or PMS_ALLOWED_DOMAINS (or PMS_ALLOW_ANY_USER=true).");
  }
  return config;
}

export function isAllowed(config: AuthConfig, email: string): boolean {
  const e = email.toLowerCase();
  return config.allowAnyUser || config.allowedEmails.has(e) || config.allowedDomains.has(e.split("@").pop() ?? "");
}

async function key(secret: string, purpose: string): Promise<Uint8Array> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${purpose}:${secret}`));
  return new Uint8Array(digest);
}

/** Encrypted, integrity-protected token (JWE, A256GCM) carrying `payload`. */
export async function seal(secret: string, purpose: string, payload: Record<string, unknown>, ttlSeconds: number) {
  return new EncryptJWT(payload)
    .setProtectedHeader({ alg: "dir", enc: "A256GCM" })
    .setIssuedAt()
    .setExpirationTime(`${ttlSeconds}s`)
    .setAudience(purpose)
    .encrypt(await key(secret, purpose));
}

export async function unseal<T>(secret: string, purpose: string, token: string | undefined): Promise<T | null> {
  if (!token) return null;
  try {
    const { payload } = await jwtDecrypt(token, await key(secret, purpose), { audience: purpose });
    return payload as T;
  } catch {
    return null;
  }
}

export const sessionTtl = SESSION_HOURS * 3600;
export const loginTtl = LOGIN_MINUTES * 60;

/** `v` (password mode) names the account's session the agent gave: a new password ends it. */
export type Session = { email: string; v?: string };
export type PendingLogin = { state: string; nonce: string; verifier: string; returnTo: string };

/** Only same-site relative paths, so the login can't bounce users to another site. */
export function safeReturnTo(value: string | null): string {
  return value && value.startsWith("/") && !value.startsWith("//") && !value.startsWith("/\\") ? value : "/";
}

const VALID_HOST = /^(?:[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)*|\[[0-9a-fA-F:]+\])(?::\d{1,5})?$/;
const LOCAL_HTTP = /^http:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?$/i;

function rightMostHeader(value: string | null): string | null {
  if (!value) return null;
  const parts = value.split(",").map((p) => p.trim()).filter(Boolean);
  return parts.length ? parts[parts.length - 1] : null;
}

/** Where the site is reached: the configured public URL, else the request's own origin (only
 * honoring X-Forwarded-Host/Proto when TRUST_PROXY=true, with strict hostname/scheme checks). */
export function siteOrigin(config: AuthConfig | null, req: Request): string {
  if (config?.publicUrl) return config.publicUrl;
  const url = new URL(req.url);
  const trustProxy = config ? config.trustProxy : process.env.TRUST_PROXY === "true";
  if (trustProxy) {
    const rawHost = rightMostHeader(req.headers.get("x-forwarded-host"));
    const rawProto = rightMostHeader(req.headers.get("x-forwarded-proto"))?.toLowerCase();
    const proto = rawProto === "http" || rawProto === "https" ? rawProto : url.protocol.replace(":", "");
    if (rawHost && VALID_HOST.test(rawHost) && (proto === "http" || proto === "https")) {
      return `${proto}://${rawHost}`;
    }
  }
  const hostHeader = req.headers.get("host")?.trim();
  const proto = url.protocol.replace(":", "");
  if (hostHeader && VALID_HOST.test(hostHeader) && (proto === "http" || proto === "https")) {
    return `${proto}://${hostHeader}`;
  }
  return url.origin;
}

export function cookieOptions(config: AuthConfig, maxAge: number, origin = config.publicUrl) {
  const secure =
    origin.startsWith("https://") ||
    (process.env.NODE_ENV === "production" && !LOCAL_HTTP.test(origin));
  return {
    httpOnly: true,
    sameSite: "lax" as const,
    secure,
    path: "/",
    maxAge,
  };
}
