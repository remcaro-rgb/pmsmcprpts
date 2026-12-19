// Runs a saved report and emails it now.

import { relay } from "@/lib/agent";
import { USER_HEADER } from "@/lib/auth";
import { messages, requestLocale } from "@/lib/i18n";
import { SlidingWindowLimiter, clientKey } from "@/lib/ratelimit";

export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ id: string }> };

const limiter = new SlidingWindowLimiter(5, 3600_000);
const TRUST_PROXY = process.env.TRUST_PROXY === "true";

export async function POST(req: Request, ctx: Ctx): Promise<Response> {
  const { id } = await ctx.params;
  if (!/^rep_[0-9a-f]{16}$/.test(id)) return Response.json({ detail: "Report not found." }, { status: 404 });
  const user = req.headers.get(USER_HEADER);
  const wait = limiter.check(clientKey(req.headers, user, TRUST_PROXY));
  if (wait > 0) {
    return Response.json(
      { detail: messages(requestLocale(req)).rateLimited(wait) },
      { status: 429, headers: { "retry-after": String(wait) } },
    );
  }
  return relay(req, `/api/reports/${id}/send`, "POST", "{}");
}
