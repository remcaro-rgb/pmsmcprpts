import { MIN_PASSWORD } from "@/lib/form";
import type { Messages } from "@/lib/i18n";
import { AccountName, PasswordField } from "./PasswordField";
import { SignInForm } from "./SignInForm";

/** Asks for a new password, once: they can see what they typed. */
export function NewPasswordForm({ action, email, token, t }: { action: string; email: string; token?: string; t: Messages }) {
  return (
    <SignInForm action={action} button={t.savePassword} sending={t.savingPassword}>
      <AccountName email={email} />
      {token && <input type="hidden" name="token" value={token} />}
      <PasswordField id="password" name="password" label={t.newPassword} hint={t.passwordHint(MIN_PASSWORD)}
        labels={{ showPassword: t.showPassword, hidePassword: t.hidePassword }}
        autoComplete="new-password" minLength={MIN_PASSWORD} enterKeyHint="done" autoFocus />
    </SignInForm>
  );
}
