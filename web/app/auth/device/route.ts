import { deviceTokens, textFields } from "@/lib/devices";
import { messages, requestLocale } from "@/lib/i18n";
import { SlidingWindowLimiter, clientKey } from "@/lib/ratelimit";

export const dynamic = "force-dynamic";

// As on the website's sign-in page: 20 attempts per client in 15 minutes.
const limiter = new SlidingWindowLimiter(20, 15 * 60_000);
const TRUST_PROXY = process.env.TRUST_PROXY === "true";

/** Signs a phone in with an email or ID and a password. */
export async function POST(req: Request): Promise<Response> {
  if (limiter.check(clientKey(req.headers, null, TRUST_PROXY)) > 0) {
    return Response.json({ detail: messages(requestLocale(req)).signInErrors.locked }, { status: 429 });
  }
  return deviceTokens(req, "/api/auth/devices", await textFields(req, "login", "password", "device"));
}
