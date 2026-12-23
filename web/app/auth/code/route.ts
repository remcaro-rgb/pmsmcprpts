import { askAgent, proceed, signInRoute, type Answer } from "@/lib/sign-in";

export const dynamic = "force-dynamic";

const ERRORS: Record<number, string> = { 401: "code", 422: "code", 429: "locked" };

/** The second step with two-factor authentication: the app's code, or a recovery code. */
export const POST = signInRoute("/login/code", ["recovery"], async ({ auth, origin, text, language, step, to, back }) => {
  if (step?.next !== "code") return to("/login", { error: "step" });
  const lost = text("lost") === "on"; // the phone: turn 2FA off, to set it up again
  const r = await askAgent<Answer & { recovery: boolean; two_factor: boolean }>("code", {
    email: step.email, session: step.session, code: text("code"), turn_off: lost, language,
  });
  if (!r.data) return r.refused === 410 ? to("/login", { error: "step" }) : back(ERRORS[r.refused] ?? "unavailable");
  const account = `/account?notice=${r.data.two_factor ? "recovery" : "off"}`;
  return proceed(auth, origin, r.data, r.data.recovery ? account : step.returnTo);
});
