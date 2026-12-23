// Proxies chat requests to the agent service and streams its server-sent events back,
// so the browser only talks to this origin.

import { AGENT_URL, agentHeaders, signedOut } from "@/lib/agent";
import { USER_HEADER } from "@/lib/auth";
import { messages, requestLocale } from "@/lib/i18n";
import { SlidingWindowLimiter, clientKey, parseLimit } from "@/lib/ratelimit";

export const dynamic = "force-dynamic";

const { limit, windowMs } = parseLimit(process.env.CHAT_RATE_LIMIT);
const limiter = new SlidingWindowLimiter(limit, windowMs);
const TRUST_PROXY = process.env.TRUST_PROXY === "true";
const MAX_CHAT_BODY = 32_000;

export async function POST(req: Request): Promise<Response> {
  // Set by proxy.ts from the session when sign-in is on (and always stripped from the browser request).
  const user = req.headers.get(USER_HEADER);
  const t = messages(requestLocale(req));
  const wait = limiter.check(clientKey(req.headers, user, TRUST_PROXY));
  if (wait > 0) {
    return Response.json(
      { detail: t.rateLimited(wait) },
      { status: 429, headers: { "retry-after": String(wait) } },
    );
  }
  const ct = req.headers.get("content-type")?.trim().toLowerCase() ?? "";
  if (ct && !ct.startsWith("application/json")) {
    return Response.json({ detail: "Content-Type must be application/json." }, { status: 415 });
  }
  const body = await req.text();
  if (body.length > MAX_CHAT_BODY) {
    return Response.json({ detail: "Request too large." }, { status: 413 });
  }
  let upstream: Response;
  try {
    upstream = await fetch(`${AGENT_URL}/api/chat`, {
      method: "POST",
      headers: agentHeaders(req.headers, { "content-type": "application/json" }),
      body,
      // Aborting the browser request closes the agent stream, which discards the turn.
      signal: req.signal,
    });
  } catch {
    return Response.json({ detail: t.serviceUnreachable }, { status: 502 });
  }
  if (upstream.status === 401) return signedOut(req);
  return new Response(upstream.body, {
    status: upstream.status,
    headers: {
      "content-type": upstream.headers.get("content-type") ?? "application/json",
      "cache-control": "no-cache, no-transform",
      "x-accel-buffering": "no",
    },
  });
}
