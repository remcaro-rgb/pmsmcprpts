"use client";

import { useEffect, useRef, useState } from "react";
import { field } from "@/lib/form";
import { PasswordField } from "./PasswordField";
import { SignInForm } from "./SignInForm";

const REMEMBER_KEY = "pms_login";
// The email or ID of the attempt under way, so a refused sign-in doesn't ask for it again.
const ATTEMPT_KEY = "pms_login_attempt";

export type LoginLabels = Record<
  "loginLabel" | "passwordLabel" | "showPassword" | "hidePassword" | "rememberMe" | "signInButton" | "signingIn" | "forgotPassword",
  string
>;

/** The password sign-in form: show/hide password, and "remember me" keeps the email or ID on this
 * device. The password itself is never stored here; the browser's password manager offers to save
 * it (the fields carry the standard autocomplete hints). */
export function LoginForm({ returnTo, failed = false, t }: { returnTo: string; failed?: boolean; t: LoginLabels }) {
  const [login, setLogin] = useState("");
  const [remember, setRemember] = useState(false);
  const loginRef = useRef<HTMLInputElement>(null);
  const passwordRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    let known = "";
    try {
      const saved = localStorage.getItem(REMEMBER_KEY);
      if (saved) setRemember(true);
      known = (failed && sessionStorage.getItem(ATTEMPT_KEY)) || saved || "";
      sessionStorage.removeItem(ATTEMPT_KEY);
    } catch {}
    if (known) setLogin(known);
    // With a keyboard at hand, start in the first empty field (a phone's keyboard would cover the
    // form before it's read).
    if (window.matchMedia("(pointer: fine)").matches) (known ? passwordRef : loginRef).current?.focus();
  }, [failed]);

  function onSend() {
    try {
      if (remember) localStorage.setItem(REMEMBER_KEY, login.trim());
      else localStorage.removeItem(REMEMBER_KEY);
      sessionStorage.setItem(ATTEMPT_KEY, login.trim());
    } catch {}
  }

  return (
    <SignInForm action="/auth/password" button={t.signInButton} sending={t.signingIn} onSend={onSend}>
      <input type="hidden" name="returnTo" value={returnTo} />
      <label className="block text-sm">
        <span className="font-medium">{t.loginLabel}</span>
        <input ref={loginRef} name="login" required autoComplete="username" autoCapitalize="none" autoCorrect="off"
          spellCheck={false} enterKeyHint="next" value={login}
          onChange={(e) => setLogin(e.target.value)} className={field} />
      </label>
      <PasswordField ref={passwordRef} id="password" name="password" label={t.passwordLabel} labels={t}
        autoComplete="current-password" enterKeyHint="go" />
      <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
        <label className="flex items-center gap-2">
          <input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)}
            className="size-4 accent-accent" />
          {t.rememberMe}
        </label>
        <a href="/login/forgot" className="text-accent hover:underline dark:text-blue-300">{t.forgotPassword}</a>
      </div>
    </SignInForm>
  );
}
