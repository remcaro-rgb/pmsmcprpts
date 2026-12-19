// Sends the signed-in user today's daily email now.

import { relay } from "@/lib/agent";
import { USER_HEADER } from "@/lib/auth";
import { messages, requestLocale } from "@/lib/i18n";
import { SlidingWindowLimiter, clientKey } from "@/lib/ratelimit";

export const dynamic = "force-dynamic";

const limiter = new SlidingWindowLimiter(5, 3600_000);
const TRUST_PROXY = process.env.TRUST_PROXY === "true";

export async function POST(req: Request): Promise<Response> {
  const user = req.headers.get(USER_HEADER);
  const wait = limiter.check(clientKey(req.headers, user, TRUST_PROXY));
  if (wait > 0) {
    return Response.json(
      { detail: messages(requestLocale(req)).rateLimited(wait) },
      { status: 429, headers: { "retry-after": String(wait) } },
    );
  }
  return relay(req, "/api/digest/test", "POST", await req.text());
}
