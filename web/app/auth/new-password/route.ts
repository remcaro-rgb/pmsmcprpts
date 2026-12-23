import { MIN_PASSWORD } from "@/lib/form";
import { askAgent, proceed, signInRoute, type Answer } from "@/lib/sign-in";

export const dynamic = "force-dynamic";

/** The password someone chooses in place of the temporary one they signed in with. */
export const POST = signInRoute("/login/new-password", [], async ({ auth, origin, text, language, step, to, back }) => {
  if (step?.next !== "password") return to("/login", { error: "step" });
  const password = text("password");
  if (password.length < MIN_PASSWORD) return back("short");
  const r = await askAgent<Answer>("password/first", { email: step.email, session: step.session, password, language });
  if (r.data) return proceed(auth, origin, r.data, step.returnTo);
  if (r.refused === 410) return to("/login", { error: "step" });
  return back(r.refused === 400 ? "same" : "unavailable");
});
