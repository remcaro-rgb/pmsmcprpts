import { safeReturnTo } from "@/lib/auth";
import { askAgent, proceed, signInRoute, type Answer } from "@/lib/sign-in";

export const dynamic = "force-dynamic";

const ERRORS: Record<number, string> = { 401: "invalid", 422: "invalid", 410: "expired", 429: "locked" };

/** Checks the password with the agent's user directory. */
export const POST = signInRoute("/login", ["returnTo"], async ({ auth, origin, text, back }) => {
  const r = await askAgent<Answer>("verify", { login: text("login"), password: text("password") });
  if (!r.data) return back(ERRORS[r.refused] ?? "unavailable");
  return proceed(auth, origin, r.data, safeReturnTo(text("returnTo")));
});
