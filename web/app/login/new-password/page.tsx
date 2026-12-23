import { NewPasswordForm } from "@/components/NewPasswordForm";
import { SignInPage } from "@/components/SignInPage";
import { messages, signInError } from "@/lib/i18n";
import { serverLocale } from "@/lib/request-prefs";
import { pageStep } from "@/lib/sign-in";

export const dynamic = "force-dynamic";

/** Someone who signed in with a temporary password chooses one of their own. */
export default async function FirstPassword({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const { email } = await pageStep("password");
  const { error } = await searchParams;
  const t = messages(await serverLocale());
  return (
    <SignInPage title={t.choosePasswordTitle} intro={t.firstPasswordIntro(email)} error={signInError(t, error)}>
      <NewPasswordForm action="/auth/new-password" email={email} t={t} />
    </SignInPage>
  );
}
