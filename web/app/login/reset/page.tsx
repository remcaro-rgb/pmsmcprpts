import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { NewPasswordForm } from "@/components/NewPasswordForm";
import { SignInLink, SignInPage } from "@/components/SignInPage";
import { authConfig } from "@/lib/auth";
import { messages, signInError } from "@/lib/i18n";
import { serverLocale } from "@/lib/request-prefs";
import { askAgent } from "@/lib/sign-in";

export const dynamic = "force-dynamic";
// The address opens the account for an hour: no other site gets it.
export const metadata: Metadata = { referrer: "same-origin", robots: { index: false } };

/** Where the link of the "forgot password" email goes. Opening it doesn't use it up (some mail
 * programs open every link first): choosing the password does. */
export default async function ResetPassword({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  if (authConfig()?.mode !== "password") redirect("/");
  const { token = "", error } = await searchParams;
  const t = messages(await serverLocale());
  const link = token ? await askAgent<{ email: string | null }>("password/check", { token }) : null;
  if (link?.refused === 0 || link?.refused === 503) {
    return <SignInPage title={t.choosePasswordTitle} intro={t.signInErrors.unavailable} />;
  }
  const email = link?.data?.email;
  if (!email) {
    return (
      <SignInPage title={t.linkExpiredTitle} intro={t.linkExpiredBody}>
        <SignInLink href="/login/forgot">{t.askNewLink}</SignInLink>
        <SignInLink href="/login">{t.backToSignIn}</SignInLink>
      </SignInPage>
    );
  }
  return (
    <SignInPage title={t.choosePasswordTitle} intro={t.resetIntro(email)} error={signInError(t, error)}>
      <NewPasswordForm action="/auth/reset" email={email} token={token} t={t} />
    </SignInPage>
  );
}
