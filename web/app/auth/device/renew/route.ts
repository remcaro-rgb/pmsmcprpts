import { deviceTokens, textFields } from "@/lib/devices";
import { messages, requestLocale } from "@/lib/i18n";

export const dynamic = "force-dynamic";

/** New tokens for a phone that is still signed in; 401 when it has to sign in again. */
export async function POST(req: Request): Promise<Response> {
  const { refresh_token } = await textFields(req, "refresh_token");
  return deviceTokens(req, "/api/auth/devices/renew", { token: refresh_token }, messages(requestLocale(req)).signInToContinue);
}
