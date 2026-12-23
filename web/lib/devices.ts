// Sign-in for the mobile app (WEB_AUTH=password). A phone holds two tokens: a short-lived access
// token, sealed like the website's session cookie and sent as "Authorization: Bearer", and a renewal
// token the agent keeps track of (agent/pms_agent/devices.py), traded for new ones as it runs out.

import { AGENT_URL, agentHeaders } from "./agent";
import { authConfig, seal } from "./auth";
import { messages, requestLocale } from "./i18n";

export const ACCESS_PURPOSE = "device";
/** How long a phone keeps getting in after its sign-in is cancelled, at most. */
export const ACCESS_SECONDS = 15 * 60;

export type DeviceTokens = { access_token: string; expires_in: number; refresh_token: string };

export function bearerToken(authorization: string | null): string | undefined {
  return /^Bearer\s+(\S+)$/i.exec(authorization?.trim() ?? "")?.[1];
}

/** Asks the agent to sign a phone in or renew it, and answers with the phone's next tokens.
 * `refused`: what a 401 says, a wrong password by default. */
export async function deviceTokens(req: Request, path: string, body: Record<string, string>, refused?: string): Promise<Response> {
  const auth = authConfig();
  const t = messages(requestLocale(req));
  if (auth?.mode !== "password") return Response.json({ detail: t.appSignInOff }, { status: 404 });
  let upstream: Response;
  try {
    upstream = await fetch(`${AGENT_URL}${path}`, {
      method: "POST",
      headers: agentHeaders(null, { "content-type": "application/json" }),
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    return Response.json({ detail: t.signInErrors.unavailable }, { status: 502 });
  }
  if (!upstream.ok) {
    if (upstream.status === 401 || upstream.status === 422) {
      return Response.json({ detail: refused ?? t.signInErrors.invalid }, { status: 401 });
    }
    if (upstream.status === 429) return Response.json({ detail: t.signInErrors.locked }, { status: 429 });
    return Response.json({ detail: t.signInErrors.unavailable }, { status: 502 });
  }
  const { email, token } = (await upstream.json()) as { email: string; token: string };
  const tokens: DeviceTokens = {
    access_token: await seal(auth.secret, ACCESS_PURPOSE, { email }, ACCESS_SECONDS),
    expires_in: ACCESS_SECONDS,
    refresh_token: token,
  };
  return Response.json(tokens, { headers: { "cache-control": "no-store" } });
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
