// Attaches a copy of a Google Docs, Sheets or Slides file, from its link: { url }.

import { relay } from "@/lib/agent";
import { USER_HEADER } from "@/lib/auth";
import { messages, requestLocale } from "@/lib/i18n";
import { SlidingWindowLimiter, clientKey } from "@/lib/ratelimit";

export const dynamic = "force-dynamic";

const limiter = new SlidingWindowLimiter(30, 60_000);
const TRUST_PROXY = process.env.TRUST_PROXY === "true";

export async function POST(req: Request): Promise<Response> {
  const locale = requestLocale(req);
  const wait = limiter.check(clientKey(req.headers, req.headers.get(USER_HEADER), TRUST_PROXY));
  if (wait > 0) {
    return Response.json({ detail: messages(locale).rateLimited(wait) }, { status: 429, headers: { "retry-after": String(wait) } });
  }
  const { url } = (await req.json().catch(() => ({}))) as { url?: unknown };
  return relay(req, "/api/uploads/google", "POST", JSON.stringify({ url: String(url ?? ""), language: locale }));
}
