// The steps of a password sign-in (WEB_AUTH=password), server side only. The right password opens the
// session, unless the account has two-factor authentication or a temporary password: then a sealed
// cookie remembers for a few minutes that the password was right, while the next page asks for the
// code or for a password of their own.

import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { NextResponse, type NextRequest } from "next/server";
import { AGENT_URL, agentHeaders } from "./agent";
import {
  SESSION_COOKIE, STEP_COOKIE, authConfig, cookieOptions, loginTtl, seal, sessionTtl, siteOrigin, unseal, type AuthConfig,
} from "./auth";
import { requestLocale, type Locale } from "./i18n";
import { SlidingWindowLimiter, clientKey } from "./ratelimit";

const PAGES = { code: "/login/code", password: "/login/new-password" } as const;
const STEP_PURPOSE = "sign-in-step";
const TRUST_PROXY = process.env.TRUST_PROXY === "true";

export type Step = { email: string; session: string; next: keyof typeof PAGES; returnTo: string };
/** The agent's answer to a step: who, their session, and what is still missing. */
export type Answer = { email: string; session: string; next: keyof typeof PAGES | null };

export function openStep(auth: AuthConfig, cookie: string | undefined): Promise<Step | null> {
  return unseal<Step>(auth.secret, STEP_PURPOSE, cookie);
}

/** For the page of a step: who got there with the right password; without it, back to sign in. */
export async function pageStep(next: Step["next"]): Promise<Step> {
  const auth = authConfig();
  if (auth?.mode !== "password") redirect("/");
  const step = await openStep(auth, (await cookies()).get(STEP_COOKIE)?.value);
  if (step?.next !== next) redirect("/login");
  return step;
}

/** Opens the session, or goes on to the page of the next step. */
export async function proceed(auth: AuthConfig, origin: string, answer: Answer, returnTo: string): Promise<NextResponse> {
  const { email, session, next } = answer; // it has the rest of the account too
  const res = NextResponse.redirect(new URL(next ? PAGES[next] : returnTo, origin), 303);
  if (next) {
    res.cookies.set(STEP_COOKIE, await seal(auth.secret, STEP_PURPOSE, { email, session, next, returnTo }, loginTtl),
      cookieOptions(auth, loginTtl, origin));
    return res;
  }
  res.cookies.set(SESSION_COOKIE, await sessionToken(auth, email, session), cookieOptions(auth, sessionTtl, origin));
  res.cookies.delete(STEP_COOKIE);
  return res;
}

export function sessionToken(auth: AuthConfig, email: string, session: string): Promise<string> {
  return seal(auth.secret, "session", { email, v: session }, sessionTtl);
}

/** Asks the agent for a step of the sign-in; `refused` is its status, or 0 when it can't be reached. */
export async function askAgent<T>(path: string, body?: unknown): Promise<{ data: T; refused: null } | { data: null; refused: number }> {
  try {
    const r = await fetch(`${AGENT_URL}/api/auth/${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: agentHeaders(null, { "content-type": "application/json" }),
      body: body === undefined ? undefined : JSON.stringify(body),
      cache: "no-store",
      signal: AbortSignal.timeout(15_000),
    });
    return r.ok ? { data: (await r.json()) as T, refused: null } : { data: null, refused: r.status };
  } catch {
    return { data: null, refused: 0 };
  }
}

/** A route a sign-in form posts to. Each client can post 20 times in 15 minutes to each one (the agent
 * also limits the tries of each account). */
export function signInRoute(
  page: string, // where the form is
  keep: string[], // the form's fields its address needs
  work: (o: {
    auth: AuthConfig;
    origin: string;
    text: (field: string) => string;
    language: Locale;
    step: Step | null;
    to: (path: string, params?: Record<string, string>) => NextResponse;
    back: (error: string) => NextResponse; // to the form, with one of signInErrors
  }) => Promise<Response>,
): (req: NextRequest) => Promise<Response> {
  const limiter = new SlidingWindowLimiter(20, 15 * 60_000);
  return async (req) => {
    const auth = authConfig();
    if (auth?.mode !== "password") return NextResponse.redirect(new URL("/", req.url), 303);
    const origin = siteOrigin(auth, req);
    const form = await req.formData();
    const text = (field: string) => String(form.get(field) ?? "");
    const to = (path: string, params: Record<string, string> = {}) => {
      const url = new URL(path, origin);
      for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
      return NextResponse.redirect(url, 303);
    };
    const back = (error: string) =>
      to(page, { ...Object.fromEntries(keep.map((k) => [k, text(k)]).filter(([, v]) => v)), error });
    if (limiter.check(clientKey(req.headers, null, TRUST_PROXY)) > 0) return back("locked");
    const step = await openStep(auth, req.cookies.get(STEP_COOKIE)?.value);
    return work({ auth, origin, text, language: requestLocale(req), step, to, back });
  };
}
