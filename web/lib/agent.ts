import { USER_HEADER } from "./auth";
import { messages, requestLocale } from "./i18n";

export const AGENT_URL = process.env.AGENT_URL ?? "http://localhost:7001";
export const AGENT_TOKEN_HEADER = "x-agent-token";
const DEFAULT_MAX_BODY = 16_000;
const RELAY_TIMEOUT_MS = 60_000;
const ACCOUNT_TIMEOUT_MS = 10_000;

/** Internal headers sent from Next.js to the agent service (identity + shared service token). */
export function agentHeaders(user?: string | null, extra: Record<string, string> = {}): Record<string, string> {
  const token = (process.env.AGENT_SERVICE_TOKEN ?? "").trim();
  return {
    ...extra,
    ...(user ? { [USER_HEADER]: user } : {}),
    ...(token ? { [AGENT_TOKEN_HEADER]: token } : {}),
  };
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
  const user = req.headers.get(USER_HEADER);
  const headers = agentHeaders(user, body !== undefined ? { "content-type": "application/json" } : {});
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
      headers: agentHeaders(req.headers.get(USER_HEADER), body === undefined ? {} : { "content-type": "application/json" }),
      body,
      signal: req.signal,
    });
  } catch {
    return Response.json({ detail: messages(requestLocale(req)).serviceUnreachable }, { status: 502 });
  }
  return new Response(upstream.body, {
    status: upstream.status,
    headers: {
      "content-type": upstream.headers.get("content-type") ?? "application/json",
      "cache-control": "no-cache, no-transform",
      "x-accel-buffering": "no",
    },
  });
}

/** The signed-in user's account in the user directory, or null (accounts off, or not a user). */
export async function currentAccount(user: string | null): Promise<Account | null> {
  if (!user) return null;
  try {
    const r = await fetch(`${AGENT_URL}/api/me`, {
      headers: agentHeaders(user),
      cache: "no-store",
      signal: AbortSignal.timeout(ACCOUNT_TIMEOUT_MS),
    });
    return r.ok ? ((await r.json()).user ?? null) : null;
  } catch {
    return null;
  }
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
};

export type Hotel = {
  id: number;
  code: string;
  name: string;
  city: string;
  country: string;
  alojamiento_id: number;
  pms_id: number;
};
