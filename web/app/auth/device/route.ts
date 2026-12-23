import { deviceRoute } from "@/lib/devices";

export const dynamic = "force-dynamic";

/** Signs a phone in with an email or ID and a password. */
export const POST = deviceRoute(null, ["login", "password", "device"], ({ login, password, device }, e) => ({
  path: "verify",
  body: { login, password, device },
  refusals: { 401: e.invalid, 410: e.expired, 429: e.locked },
}));
