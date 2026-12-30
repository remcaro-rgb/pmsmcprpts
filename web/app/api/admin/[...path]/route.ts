// User, hotel, AI model and email administration, relayed to the agent, which checks that the signed-in user is an
// administrator on every request.

import { relay } from "@/lib/agent";

export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ path: string[] }> };
const PATH = /^(hotels(\/[1-9][0-9]{0,9})?|users(\/[1-9][0-9]{0,9}(\/reset-(password|two-factor))?)?|fns\/hotels(\/[1-9][0-9]{0,9}(\/(run|runs))?)?|ai(\/(key|test|calls(\/[1-9][0-9]{0,15})?))?|mail(\/(design|preview|redesign|test))?|fns\/(check|url)|fns\/log(\/[1-9][0-9]{0,18})?)$/;
const DEFAULT = { maxBody: 16_000 };
// Email designs carry their texts, and designing one with AI or trying Resend takes longer. A tunnel
// in front of the site gives up at 100 seconds.
const MAIL = { maxBody: 32_000, timeoutMs: 98_000 };
const FNS_DAYS = /^fns\/(days|imports(\/preview|\/cancel|\/[1-9][0-9]{0,18}\/cancel)?)$/;
const USERS = { ...DEFAULT, timeoutMs: 60_000 }; // the agent emails them, for up to 45 seconds
const AI_TEST = { ...DEFAULT, timeoutMs: 75_000 }; // the agent gives Claude 60 seconds, and then says so

async function forward(req: Request, ctx: Ctx, method: string): Promise<Response> {
  const path = (await ctx.params).path.join("/");
  if (!PATH.test(path) && !FNS_DAYS.test(path)) return Response.json({ detail: "Not found." }, { status: 404 });
  const opts = path.startsWith("mail") ? MAIL : path === "ai/test" ? AI_TEST : path.startsWith("users") ? USERS : DEFAULT;
  let body: string | undefined;
  if (method === "POST" || method === "PATCH") {
    body = await req.text();
    if (body.length > opts.maxBody) return Response.json({ detail: "Request too large." }, { status: 413 });
  }
  // Filters of the logs (dates, hotel, text…) travel as the query string.
  const query = method === "GET" ? new URL(req.url).search : "";
  if (query.length > 2000) return Response.json({ detail: "Request too large." }, { status: 413 });
  return relay(req, `/api/admin/${path}${query}`, method, body, opts);
}

export const GET = (req: Request, ctx: Ctx) => forward(req, ctx, "GET");
export const POST = (req: Request, ctx: Ctx) => forward(req, ctx, "POST");
export const PATCH = (req: Request, ctx: Ctx) => forward(req, ctx, "PATCH");
export const DELETE = (req: Request, ctx: Ctx) => forward(req, ctx, "DELETE");
