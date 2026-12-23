// The signed-in user's own password and two-factor authentication, relayed to the agent.

import { NextResponse } from "next/server";
import { relay } from "@/lib/agent";
import { SESSION_COOKIE, authConfig, cookieOptions, sessionTtl, siteOrigin } from "@/lib/auth";
import { sessionToken } from "@/lib/sign-in";

export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ path: string[] }> };

export async function GET(req: Request, ctx: Ctx): Promise<Response> {
  if ((await ctx.params).path.join("/") !== "security") return Response.json({ detail: "Not found." }, { status: 404 });
  return relay(req, "/api/account/security");
}

export async function POST(req: Request, ctx: Ctx): Promise<Response> {
  const path = (await ctx.params).path.join("/");
  if (!/^(password|two-factor\/(setup|enable|disable|recovery-codes))$/.test(path)) {
    return Response.json({ detail: "Not found." }, { status: 404 });
  }
  const answer = await relay(req, `/api/account/${path}`, "POST", await req.text());
  const auth = authConfig();
  if (path !== "password" || !answer.ok || !auth) return answer;
  // A new password ends every session: this one goes on in a new one.
  const { email, session } = (await answer.json()) as { email: string; session: string };
  const res = NextResponse.json({ ok: true }, { headers: { "cache-control": "no-store" } });
  res.cookies.set(SESSION_COOKIE, await sessionToken(auth, email, session), cookieOptions(auth, sessionTtl, siteOrigin(auth, req)));
  return res;
}
