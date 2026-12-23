// Runs before every request. With WEB_PASSWORD set, asks for that user name and password first.
// With sign-in on (WEB_AUTH=password or oidc), requires a valid session and passes the signed-in
// email to route handlers in the x-pms-user header; the mobile app sends an access token instead of
// the session cookie. With neither, does nothing.

import { NextResponse, type NextRequest } from "next/server";
import {
  SESSION_COOKIE,
  SESSION_HEADER,
  USER_HEADER,
  authConfig,
  isAllowed,
  siteOrigin,
  unseal,
  type AuthConfig,
  type Session,
} from "@/lib/auth";
import { AGENT_TOKEN_HEADER } from "@/lib/agent";
import { ACCESS_PURPOSE, bearerToken } from "@/lib/devices";
import { messages, requestLocale } from "@/lib/i18n";
import { messagePage } from "@/lib/pages";
import { passwordAccepted, passwordChallenge, passwordGate, type PasswordGate } from "@/lib/password";

const PUBLIC_PATHS = ["/auth/", "/signed-out", "/login", "/api/app-config"];
const MUTATING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

export async function proxy(req: NextRequest): Promise<Response> {
  // Never trust internal identity or service-token headers sent by the browser.
  const headers = new Headers(req.headers);
  headers.delete(USER_HEADER);
  headers.delete(SESSION_HEADER);
  headers.delete(AGENT_TOKEN_HEADER);

  let auth: AuthConfig | null;
  let gate: PasswordGate | null;
  try {
    gate = passwordGate();
    auth = authConfig();
  } catch (e) {
    const locale = requestLocale(req);
    return messagePage(messages(locale).misconfiguredTitle, e instanceof Error ? e.message : String(e), 500, false, locale);
  }
  if (gate && !passwordAccepted(gate, req.headers.get("authorization"))) return passwordChallenge();

  // CSRF defense-in-depth: reject cross-origin mutating requests when browsers send Origin.
  if (MUTATING_METHODS.has(req.method.toUpperCase())) {
    const origin = req.headers.get("origin");
    if (origin) {
      const expected = siteOrigin(auth, req);
      if (origin !== expected) {
        return Response.json({ detail: "Cross-origin request rejected." }, { status: 403 });
      }
    }
  }

  const { pathname, search } = req.nextUrl;
  if (!auth || PUBLIC_PATHS.some((p) => pathname.startsWith(p))) {
    return NextResponse.next({ request: { headers } });
  }

  const bearer = bearerToken(req.headers.get("authorization"));
  const session = bearer
    ? await unseal<Session>(auth.secret, ACCESS_PURPOSE, bearer)
    : await unseal<Session>(auth.secret, "session", req.cookies.get(SESSION_COOKIE)?.value);
  // Re-check the allowlist so removing someone takes effect without waiting for their cookie to expire.
  const passwords = auth.mode === "password";
  if (!session?.email || !isAllowed(auth, session.email) || (passwords && !session.v)) {
    if (pathname.startsWith("/api/")) {
      return Response.json({ detail: messages(requestLocale(req)).signInToContinue }, { status: 401 });
    }
    const login = new URL(passwords ? "/login" : "/auth/login", siteOrigin(auth, req));
    login.searchParams.set("returnTo", pathname + search);
    return NextResponse.redirect(login);
  }
  headers.set(USER_HEADER, session.email);
  if (passwords) headers.set(SESSION_HEADER, session.v!); // the agent refuses it once a new password ended it
  return NextResponse.next({ request: { headers } });
}

// Not for the build's files, nor the app icon and manifest: phones fetch those without the sign-in
// cookie when the site is added to the home screen.
export const config = {
  matcher: ["/((?!_next/static|_next/image|favicon.ico|icon.svg|apple-icon.png|manifest.webmanifest|icons/).*)"],
};
