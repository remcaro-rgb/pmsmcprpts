// Who is signed in, for the mobile app (the website's own page gets it while it renders).

import { currentAccount } from "@/lib/agent";
import { USER_HEADER } from "@/lib/auth";

export const dynamic = "force-dynamic";

export async function GET(req: Request): Promise<Response> {
  const email = req.headers.get(USER_HEADER);
  const account = await currentAccount(email);
  return Response.json(
    { email, name: account?.name ?? null, is_admin: !!account?.is_admin },
    { headers: { "cache-control": "no-store" } },
  );
}
