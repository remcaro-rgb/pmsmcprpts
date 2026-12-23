import { redirect } from "next/navigation";
import { SignInForm } from "@/components/SignInForm";
import { SignInLink, SignInPage } from "@/components/SignInPage";
import { authConfig } from "@/lib/auth";
import { field } from "@/lib/form";
import { messages, signInError } from "@/lib/i18n";
import { serverLocale } from "@/lib/request-prefs";
import { askAgent } from "@/lib/sign-in";

export const dynamic = "force-dynamic";

/** Asks for an email with a link to choose a new password. */
export default async function ForgotPassword({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  if (authConfig()?.mode !== "password") redirect("/");
  const { sent, error } = await searchParams;
  const t = messages(await serverLocale());
  const options = sent ? null : await askAgent<{ password_reset: boolean }>("options");
  const byEmail = options?.data?.password_reset !== false; // without email, an administrator does it
  return (
    <SignInPage
      title={sent ? t.linkSentTitle : t.forgotTitle}
      intro={sent ? t.linkSentBody : byEmail ? t.forgotIntro : t.forgotNoEmail}
      error={signInError(t, error)}
    >
      {!sent && byEmail && (
        <SignInForm action="/auth/forgot" button={t.sendLink} sending={t.sendingLink}>
          <label className="block text-sm">
            <span className="font-medium">{t.loginLabel}</span>
            <input name="login" required maxLength={254} autoFocus autoComplete="username" autoCapitalize="none" autoCorrect="off"
              spellCheck={false} enterKeyHint="send" className={field} />
          </label>
        </SignInForm>
      )}
      <SignInLink href="/login">{t.backToSignIn}</SignInLink>
    </SignInPage>
  );
}
