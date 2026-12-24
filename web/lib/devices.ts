// Sign-in for the mobile app (WEB_AUTH=password). A phone holds two tokens: a short-lived access
// token, sealed like the website's session cookie and sent as "Authorization: Bearer", and a renewal
// token the agent keeps track of (agent/pms_agent/devices.py), traded for new ones as it runs out.
// When the account has two-factor authentication or a temporary password, the right password only gets
// it a sealed `step`, which it sends back with the code or with a password of their own.

import { authConfig, loginTtl, seal, unseal } from "./auth";
import { messages, requestLocale, type Locale, type Messages } from "./i18n";
import { SlidingWindowLimiter, clientKey } from "./ratelimit";
import { askAgent, type Answer } from "./sign-in";

export const ACCESS_PURPOSE = "device";
const STEP_PURPOSE = "device-step";
/** How long a phone keeps getting in after its sign-in is cancelled, at most. */
export const ACCESS_SECONDS = 15 * 60;
const TRUST_PROXY = process.env.TRUST_PROXY === "true";

export type DeviceTokens = { access_token: string; expires_in: number; refresh_token: string };
/** What is still missing: a code, or a password of their own. */
export type DeviceStep = { next: "code" | "password"; step: string; email: string };
type Step = { email: string; session: string; next: DeviceStep["next"]; device: string };

export function bearerToken(authorization: string | null): string | undefined {
  return /^Bearer\s+(\S+)$/i.exec(authorization?.trim() ?? "")?.[1];
}

/** Asks the agent to sign a phone in or renew it, and answers with the phone's next tokens, or with the
 * step that is left. `refusals`: what to say for each status of the agent's. */
export async function deviceTokens(
  req: Request, path: string, body: Record<string, unknown>, refusals: Record<number, string>,
): Promise<Response> {
  const auth = authConfig();
  const t = messages(requestLocale(req));
  if (auth?.mode !== "password") return Response.json({ detail: t.appSignInOff }, { status: 404 });
  const { data, refused } = await askAgent<Answer & { token: string }>(path, body);
  if (!data) {
    const status = refused === 422 ? 401 : refused;
    return Object.hasOwn(refusals, status)
      ? Response.json({ detail: refusals[status] }, { status })
      : Response.json({ detail: t.signInErrors.unavailable }, { status: 502 });
  }
  const { email, session, next, token } = data;
  const answer: DeviceTokens | DeviceStep = next
    ? { next, email, step: await seal(auth.secret, STEP_PURPOSE, { email, session, next, device: body.device }, loginTtl) }
    : {
        access_token: await seal(auth.secret, ACCESS_PURPOSE, { email, v: session }, ACCESS_SECONDS),
        expires_in: ACCESS_SECONDS,
        refresh_token: token,
      };
  return Response.json(answer, { headers: { "cache-control": "no-store" } });
}

/** A route a phone signs in with; `next` is the step it's for, or null for the first one. Each client can
 * post 20 times in 15 minutes to each one, as on the website. */
export function deviceRoute<K extends string>(
  next: DeviceStep["next"] | null,
  keys: K[],
  work: (text: Record<K, string>, e: Messages["signInErrors"], language: Locale) => {
    path: string;
    body: Record<string, unknown>;
    refusals: Record<number, string>;
  },
): (req: Request) => Promise<Response> {
  const limiter = new SlidingWindowLimiter(20, 15 * 60_000);
  return async (req) => {
    const language = requestLocale(req);
    const e = messages(language).signInErrors;
    if (limiter.check(clientKey(req.headers, null, TRUST_PROXY)) > 0) return Response.json({ detail: e.locked }, { status: 429 });
    const text = await textFields<K | "step">(req, "step", ...keys);
    const { path, body, refusals } = work(text, e, language);
    if (!next) return deviceTokens(req, path, body, refusals);
    const step = await unseal<Step>(authConfig()?.secret ?? "", STEP_PURPOSE, text.step);
    if (step?.next !== next) return Response.json({ detail: e.step }, { status: 410 });
    const { email, session, device } = step;
    return deviceTokens(req, path, { ...body, email, session, device, language }, { ...refusals, 410: e.step });
  };
}

/** The text fields of a small JSON body; anything else counts as empty. */
export async function textFields<K extends string>(req: Request, ...keys: K[]): Promise<Record<K, string>> {
  const text = await req.text();
  let body: Record<string, unknown> = {};
  try {
    if (text.length <= 2000) body = JSON.parse(text) ?? {};
  } catch {
    // not JSON
  }
  return Object.fromEntries(keys.map((k) => [k, typeof body[k] === "string" ? body[k] : ""])) as Record<K, string>;
}
