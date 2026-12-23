import { MIN_PASSWORD } from "@/lib/form";
import { askAgent, signInRoute } from "@/lib/sign-in";

export const dynamic = "force-dynamic";

/** The new password, with the link from the email. They sign in with it next. */
export const POST = signInRoute("/login/reset", ["token"], async ({ text, language, to, back }) => {
  const password = text("password");
  if (password.length < MIN_PASSWORD) return back("short");
  const r = await askAgent("password/reset", { token: text("token"), password, language });
  if (r.data) return to("/login", { notice: "password" });
  return r.refused === 410 ? to("/login/reset") : back("unavailable"); // without its link, the page says it no longer works
});
