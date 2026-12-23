import { deviceRoute } from "@/lib/devices";

export const dynamic = "force-dynamic";

/** The second step with two-factor authentication: the authenticator app's code, or a recovery code. */
export const POST = deviceRoute("code", ["code", "lost"], ({ code, lost }, e) => ({
  path: "code",
  body: { code, turn_off: lost === "yes" }, // the phone with the app: turn 2FA off, to set it up again
  refusals: { 401: e.code, 429: e.locked },
}));
