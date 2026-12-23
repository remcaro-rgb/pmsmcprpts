import { relay } from "@/lib/agent";
import { textFields } from "@/lib/devices";

export const dynamic = "force-dynamic";

/** Cancels a phone's sign-in. */
export async function POST(req: Request): Promise<Response> {
  const { refresh_token } = await textFields(req, "refresh_token");
  return relay(req, "/api/auth/devices/sign-out", "POST", JSON.stringify({ token: refresh_token }));
}
