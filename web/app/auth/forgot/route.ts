import { askAgent, signInRoute } from "@/lib/sign-in";

export const dynamic = "force-dynamic";

/** Asks for an email with a link to choose a new password. The answer is the same for any account. */
export const POST = signInRoute("/login/forgot", [], async ({ text, language, to, back }) => {
  const r = await askAgent("password/forgot", { login: text("login").trim(), language });
  return r.data ? to("/login/forgot", { sent: "1" }) : back("unavailable");
});
