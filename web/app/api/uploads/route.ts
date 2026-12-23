// Sends a file attached in the chat to the agent, which keeps it for 24 hours and returns its id.
// The request body is the file itself; its name is in ?filename=.

import { AGENT_URL, agentHeaders, signedOut } from "@/lib/agent";
import { USER_HEADER } from "@/lib/auth";
import { messages, requestLocale } from "@/lib/i18n";
import { SlidingWindowLimiter, clientKey } from "@/lib/ratelimit";
import { MAX_UPLOAD_BYTES } from "@/lib/uploads";

export const dynamic = "force-dynamic";

// 30 files a minute per user (or address): plenty for people, little for a script.
const limiter = new SlidingWindowLimiter(30, 60_000);
const TRUST_PROXY = process.env.TRUST_PROXY === "true";

export async function POST(req: Request): Promise<Response> {
  const user = req.headers.get(USER_HEADER);
  const locale = requestLocale(req);
  const t = messages(locale);
  const wait = limiter.check(clientKey(req.headers, user, TRUST_PROXY));
  if (wait > 0) {
    return Response.json({ detail: t.rateLimited(wait) }, { status: 429, headers: { "retry-after": String(wait) } });
  }
  const filename = new URL(req.url).searchParams.get("filename") ?? "";
  if (Number(req.headers.get("content-length") ?? 0) > MAX_UPLOAD_BYTES) {
    return Response.json({ detail: t.uploadTooBig }, { status: 413 });
  }
  const body = await req.arrayBuffer();
  if (body.byteLength > MAX_UPLOAD_BYTES) return Response.json({ detail: t.uploadTooBig }, { status: 413 });
  let upstream: Response;
  try {
    const query = new URLSearchParams({ filename, language: locale });
    upstream = await fetch(`${AGENT_URL}/api/uploads?${query}`, {
      method: "POST",
      headers: agentHeaders(req.headers, { "content-type": "application/octet-stream" }),
      body,
      signal: AbortSignal.timeout(60_000),
    });
  } catch {
    return Response.json({ detail: t.serviceUnreachable }, { status: 502 });
  }
  if (upstream.status === 401) return signedOut(req);
  return new Response(upstream.body, {
    status: upstream.status,
    headers: { "content-type": upstream.headers.get("content-type") ?? "application/json", "cache-control": "no-store" },
  });
}
