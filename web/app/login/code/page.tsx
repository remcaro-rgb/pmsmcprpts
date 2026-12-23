import { SignInForm } from "@/components/SignInForm";
import { SIGN_IN_ERROR, SignInLink, SignInPage } from "@/components/SignInPage";
import { field } from "@/lib/form";
import { messages, signInError } from "@/lib/i18n";
import { serverLocale } from "@/lib/request-prefs";
import { pageStep } from "@/lib/sign-in";

export const dynamic = "force-dynamic";

/** The second step with two-factor authentication: the app's code, or a recovery code (?recovery=1). */
export default async function SignInCode({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  await pageStep("code");
  const params = await searchParams;
  const t = messages(await serverLocale());
  const error = signInError(t, params.error);
  const recovery = !!params.recovery;
  const [label, hint] = recovery ? [t.recoveryCodeLabel, t.recoveryCodeHint] : [t.codeLabel, t.codeHint];
  return (
    <SignInPage title={t.codeTitle} intro={recovery ? t.recoveryIntro : t.codeIntro} error={error}>
      <SignInForm action="/auth/code" button={t.continue} sending={t.signingIn}>
        <div className="text-sm">
          <label htmlFor="code" className="font-medium">{label}</label>
          <p id="code-hint" className="text-xs text-stone-600 dark:text-stone-400">{hint}</p>
          <input
            id="code"
            name="code"
            type="text"
            required
            autoFocus
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            enterKeyHint="go"
            aria-invalid={params.error === "code" || undefined}
            aria-describedby={error ? `code-hint ${SIGN_IN_ERROR}` : "code-hint"}
            className={`${field} font-mono ${recovery ? "" : "text-lg tracking-[0.3em]"}`}
            {...(recovery ? { autoComplete: "off", maxLength: 40 } : { autoComplete: "one-time-code", inputMode: "numeric", maxLength: 10 })}
          />
        </div>
        {recovery && (
          <>
            <input type="hidden" name="recovery" value="1" />
            <label className="flex items-start gap-2 text-sm">
              <input type="checkbox" name="lost" className="mt-0.5 size-4 shrink-0 accent-accent" />
              {t.lostPhone}
            </label>
          </>
        )}
      </SignInForm>
      <SignInLink href={recovery ? "/login/code" : "/login/code?recovery=1"}>{recovery ? t.useAppCode : t.useRecoveryCode}</SignInLink>
      <SignInLink href="/login">{t.otherAccount}</SignInLink>
    </SignInPage>
  );
}
