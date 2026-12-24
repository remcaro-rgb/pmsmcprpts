import { redirect } from "next/navigation";
import { SESSION_HEADER, USER_HEADER } from "./auth";
import { messages, requestLocale } from "./i18n";

export const AGENT_URL = process.env.AGENT_URL ?? "http://localhost:7001";
export const AGENT_TOKEN_HEADER = "x-agent-token";
const DEFAULT_MAX_BODY = 16_000;
const RELAY_TIMEOUT_MS = 60_000;
const ACCOUNT_TIMEOUT_MS = 10_000;

/** Internal headers sent from Next.js to the agent service: who is asking and in which session (as
 * proxy.ts set them in the request's), and the shared service token. */
export function agentHeaders(from: Headers | null, extra: Record<string, string> = {}): Record<string, string> {
  const token = (process.env.AGENT_SERVICE_TOKEN ?? "").trim();
  const user = from?.get(USER_HEADER);
  const session = from?.get(SESSION_HEADER);
  return {
    ...extra,
    ...(user ? { [USER_HEADER]: user } : {}),
    ...(session ? { [SESSION_HEADER]: session } : {}),
    ...(token ? { [AGENT_TOKEN_HEADER]: token } : {}),
  };
}

/** The agent's 401: the session ended, with a new password for the account. */
export function signedOut(req: Request): Response {
  return Response.json({ detail: messages(requestLocale(req)).signInToContinue }, { status: 401 });
}

/** JSON request to the agent on behalf of the signed-in user (set by proxy.ts), relayed as-is. */
export async function relay(
  req: Request,
  path: string,
  method = "GET",
  body?: string,
  opts: { maxBody?: number; timeoutMs?: number } = {},
): Promise<Response> {
  const maxBody = opts.maxBody ?? DEFAULT_MAX_BODY;
  const timeoutMs = opts.timeoutMs ?? RELAY_TIMEOUT_MS;
  if (body !== undefined) {
    if (body.length > maxBody) {
      return Response.json({ detail: "Request too large." }, { status: 413 });
    }
    const ct = req.headers.get("content-type")?.trim().toLowerCase() ?? "";
    if (ct && !ct.startsWith("application/json")) {
      return Response.json({ detail: "Content-Type must be application/json." }, { status: 415 });
    }
  }
  const headers = agentHeaders(req.headers, body !== undefined ? { "content-type": "application/json" } : {});
  let upstream: Response;
  try {
    upstream = await fetch(`${AGENT_URL}${path}`, {
      method,
      headers,
      body,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    return Response.json({ detail: messages(requestLocale(req)).serviceUnreachable }, { status: 502 });
  }
  if (upstream.status === 401) return signedOut(req);
  return new Response(upstream.status === 204 ? null : upstream.body, {
    status: upstream.status,
    headers: { "content-type": upstream.headers.get("content-type") ?? "application/json", "cache-control": "no-store" },
  });
}

/** An answer's server-sent events, relayed as the agent sends them. The answer goes on in the agent
 * when this connection closes. */
export async function followStream(req: Request, path: string, body?: string): Promise<Response> {
  let upstream: Response;
  try {
    upstream = await fetch(`${AGENT_URL}${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: agentHeaders(req.headers, body === undefined ? {} : { "content-type": "application/json" }),
      body,
      signal: req.signal,
    });
  } catch {
    return Response.json({ detail: messages(requestLocale(req)).serviceUnreachable }, { status: 502 });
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

/** The signed-in user's account in the user directory, or null (accounts off, or not a user). For
 * pages, with their request's headers: goes to sign in and back to `path` if the session ended. */
export async function currentAccount(from: Headers, path: string): Promise<Account | null> {
  if (!from.get(USER_HEADER)) return null;
  const r = await fetch(`${AGENT_URL}/api/me`, {
    headers: agentHeaders(from),
    cache: "no-store",
    signal: AbortSignal.timeout(ACCOUNT_TIMEOUT_MS),
  }).catch(() => null);
  if (r?.status === 401 && from.get(SESSION_HEADER)) redirect(`/login?returnTo=${encodeURIComponent(path)}`);
  return r?.ok ? ((await r.json().catch(() => null))?.user ?? null) : null;
}

export type Account = {
  id: number;
  uniqueid: string | null;
  name: string;
  email: string;
  phone: string | null;
  notes: string | null;
  is_admin: boolean;
  active: boolean;
  has_password: boolean;
  hotel_ids: number[];
  created_at: string;
  temporary_until: string | null; // hasn't chosen a password of their own yet; the temporary one works until then
  two_factor: boolean;
};

/** Whether someone was emailed about their account, and what to do when it couldn't be sent. */
export type Delivery = { sent: boolean; to: string; problem: string | null; temporary_password: string | null };

export type Hotel = {
  id: number;
  code: string;
  name: string;
  city: string;
  country: string;
  alojamiento_id: number;
  pms_id: number;
};
