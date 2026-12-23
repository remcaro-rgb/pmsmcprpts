import { redirect } from "next/navigation";
import { LoginForm } from "@/components/LoginForm";
import { SignInPage } from "@/components/SignInPage";
import { authConfig, safeReturnTo } from "@/lib/auth";
import { messages, signInError } from "@/lib/i18n";
import { serverLocale } from "@/lib/request-prefs";

export const dynamic = "force-dynamic";

/** Password sign-in (WEB_AUTH=password); the form posts to /auth/password. */
export default async function Login({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const params = await searchParams;
  const returnTo = safeReturnTo(params.returnTo ?? null);
  if (authConfig()?.mode !== "password") redirect(`/auth/login?returnTo=${encodeURIComponent(returnTo)}`);
  const t = messages(await serverLocale());
  const error = signInError(t, params.error);
  return (
    <SignInPage title={t.signInTitle} intro={t.signInIntro} error={error} notice={params.notice === "password" ? t.passwordChosen : null}>
      <LoginForm
        returnTo={returnTo}
        failed={!!error}
        t={{
          loginLabel: t.loginLabel,
          passwordLabel: t.passwordLabel,
          showPassword: t.showPassword,
          hidePassword: t.hidePassword,
          rememberMe: t.rememberMe,
          signInButton: t.signInButton,
          signingIn: t.signingIn,
          forgotPassword: t.forgotPassword,
        }}
      />
    </SignInPage>
  );
}
