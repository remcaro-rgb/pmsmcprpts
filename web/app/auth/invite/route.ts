import { NextResponse, type NextRequest } from "next/server";
import { AGENT_URL } from "@/lib/agent";
import { SESSION_COOKIE, authConfig, cookieOptions, seal, sessionTtl, siteOrigin } from "@/lib/auth";
import { SlidingWindowLimiter, clientKey } from "@/lib/ratelimit";

export const dynamic = "force-dynamic";

// Per client: 20 attempts per 15 minutes (the link itself is an unguessable one-time token).
const limiter = new SlidingWindowLimiter(20, 15 * 60_000);
const TRUST_PROXY = process.env.TRUST_PROXY === "true";

/** Sets the invited person's password with the agent, then starts their session. */
export async function POST(req: NextRequest): Promise<Response> {
  const auth = authConfig();
  if (!auth || auth.mode !== "password") return NextResponse.redirect(new URL("/", req.url), 303);
  const origin = siteOrigin(auth, req);
  const form = await req.formData();
  const token = String(form.get("token") ?? "");
  const back = (error: string) => {
    const url = new URL("/invite", origin);
    url.searchParams.set("token", token);
    url.searchParams.set("error", error);
    return NextResponse.redirect(url, 303);
  };
  if (limiter.check(clientKey(req.headers, null, TRUST_PROXY)) > 0) return back("unavailable");

  let upstream: Response;
  try {
    upstream = await fetch(`${AGENT_URL}/api/auth/invite`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token, password: String(form.get("password") ?? "") }),
    });
  } catch {
    return back("unavailable");
  }
  if (upstream.status === 422) return back("weak");
  if (upstream.status === 404) return back("invalid");
  if (!upstream.ok) return back("unavailable");
  const user = (await upstream.json()) as { email: string };
  const res = NextResponse.redirect(new URL("/", origin), 303);
  res.cookies.set(SESSION_COOKIE, await seal(auth.secret, "session", { email: user.email }, sessionTtl),
    cookieOptions(auth, sessionTtl, origin));
  return res;
}
