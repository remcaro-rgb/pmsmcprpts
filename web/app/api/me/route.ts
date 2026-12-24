// Who is signed in, for the mobile app (the website's own page gets it while it renders).

import { relay, type Account } from "@/lib/agent";
import { USER_HEADER } from "@/lib/auth";

export const dynamic = "force-dynamic";

export async function GET(req: Request): Promise<Response> {
  const res = await relay(req, "/api/me");
  if (!res.ok) return res;
  const { user: account } = (await res.json()) as { user: Account | null };
  return Response.json(
    { email: req.headers.get(USER_HEADER), name: account?.name ?? null, is_admin: !!account?.is_admin },
    { headers: { "cache-control": "no-store" } },
  );
}
