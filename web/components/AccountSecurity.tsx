"use client";

import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { MIN_PASSWORD, field } from "@/lib/form";
import Copy from "./Copy";
import { useI18n } from "./I18n";
import { GoliattMark } from "./Logo";
import { AccountName, PasswordField } from "./PasswordField";

type Security = { two_factor: boolean; two_factor_available: boolean; recovery_codes: number };
type Doing = "turnOn" | "turnOff" | "newCodes" | null;

const button = "rounded-lg border border-stone-200 px-3 py-1.5 text-sm hover:bg-stone-100 dark:border-stone-700 dark:hover:bg-stone-900";
const primary = "rounded-lg bg-accent px-4 py-1.5 text-sm font-medium text-white hover:opacity-90 disabled:opacity-50";
const small = "text-sm text-stone-600 dark:text-stone-400";

/** Posts to /api/account. The answer is null after an error, in words in `error`. */
function usePost() {
  const { t, locale } = useI18n();
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  async function post(path: string, body: Record<string, string>): Promise<any> {
    setBusy(true);
    setError(null);
    try {
      const r = await fetch(`/api/account/${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ...body, language: locale }),
      });
      const data = r.status === 204 ? {} : await r.json().catch(() => ({}));
      if (r.ok) return data;
      if (r.status === 401) window.location.assign("/login?returnTo=/account"); // the session ended
      setError(typeof data.detail === "string" ? data.detail : t.serviceUnreachable);
    } catch {
      setError(t.serviceUnreachable);
    } finally {
      setBusy(false);
    }
    return null;
  }
  return { post, error, busy };
}

/** The signed-in user's password and two-factor authentication. */
export default function AccountSecurity({ email, came }: { email: string; came: "off" | "recovery" | null }) {
  const { t } = useI18n();
  const [security, setSecurity] = useState<Security | null>(null);
  const [failed, setFailed] = useState(false);
  const [notice, setNotice] = useState<string | null>(came && t.cameWith[came]);

  const load = useCallback(async () => {
    const r = await fetch("/api/account/security", { cache: "no-store" }).catch(() => null);
    setFailed(!r?.ok);
    if (r?.ok) setSecurity(await r.json());
  }, []);
  useEffect(() => {
    load();
    if (came) window.history.replaceState(null, "", "/account"); // the notice is for now only
  }, [load, came]);

  return (
    <main className="mx-auto w-full max-w-xl px-4 py-6">
      <header className="flex flex-wrap items-center gap-3">
        <GoliattMark />
        <h1 className="text-lg font-semibold">{t.accountTitle}</h1>
        <a href="/" className="ml-auto text-sm text-accent hover:underline dark:text-blue-300">{t.backToChat}</a>
      </header>
      <p className={`mt-2 ${small}`}>{email}</p>
      <p role="status" className={notice ? "mt-4 rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2 text-sm text-emerald-800 dark:border-emerald-900 dark:bg-emerald-950 dark:text-emerald-300" : "sr-only"}>
        {notice}
      </p>
      <TwoFactor email={email} security={security} failed={failed} onChange={load} onNotice={setNotice} />
      <Password email={email} onNotice={setNotice} />
    </main>
  );
}

function Section({ title, badge, children }: { title: string; badge?: ReactNode; children: ReactNode }) {
  return (
    <section className="mt-6 space-y-3 rounded-xl border border-stone-200 p-4 dark:border-stone-800">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="text-base font-semibold">{title}</h2>
        {badge}
      </div>
      {children}
    </section>
  );
}

function Problem({ id, children }: { id: string; children: string | null }) {
  if (!children) return null;
  return <p id={id} role="alert" className="text-sm text-red-700 dark:text-red-400">{children}</p>;
}

function Password({ email, onNotice }: { email: string; onNotice: (text: string | null) => void }) {
  const { t } = useI18n();
  const { post, error, busy } = usePost();
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = e.currentTarget;
    const values = new FormData(form);
    onNotice(null);
    if (await post("password", { current: String(values.get("current")), password: String(values.get("password")) })) {
      form.reset();
      onNotice(t.passwordChanged);
      window.scrollTo({ top: 0 });
    }
  }
  return (
    <Section title={t.changePassword}>
      <p className={small}>{t.changePasswordIntro}</p>
      <form onSubmit={submit} className="space-y-4">
        <AccountName email={email} />
        <PasswordField id="current" name="current" label={t.currentPassword} labels={t} autoComplete="current-password"
          aria-describedby={error ? "password-error" : undefined} />
        <PasswordField id="password" name="password" label={t.newPassword} hint={t.passwordHint(MIN_PASSWORD)} labels={t}
          autoComplete="new-password" minLength={MIN_PASSWORD} aria-describedby={error ? "password-error" : undefined} />
        <Problem id="password-error">{error}</Problem>
        <button disabled={busy} className={primary}>{t.savePassword}</button>
      </form>
    </Section>
  );
}

function TwoFactor({ email, security, failed, onChange, onNotice }: {
  email: string;
  security: Security | null;
  failed: boolean;
  onChange: () => Promise<void>;
  onNotice: (text: string | null) => void;
}) {
  const { t } = useI18n();
  const [doing, setDoing] = useState<Doing>(null);
  const [codes, setCodes] = useState<string[] | null>(null); // the new recovery codes, seen once
  const start = (what: Doing) => {
    onNotice(null);
    setDoing(what);
  };
  const on = security?.two_factor;

  async function gotCodes(list: string[]) {
    setDoing(null);
    setCodes(list);
    await onChange();
  }

  return (
    <Section
      title={t.twoFactor}
      badge={security && (
        <span className={`rounded-full px-2 py-0.5 text-xs font-medium ${on ? "bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-300" : "bg-stone-100 text-stone-700 dark:bg-stone-800 dark:text-stone-300"}`}>
          {on ? t.twoFactorOn : t.twoFactorOff}
        </span>
      )}
    >
      <p className={small}>{t.twoFactorIntro}</p>
      {failed && <p role="alert" className="text-sm text-red-700 dark:text-red-400">{t.serviceUnreachable}</p>}
      {codes ? (
        <RecoveryCodes codes={codes} email={email} onDone={() => setCodes(null)} />
      ) : doing === "turnOn" ? (
        <TurnOn email={email} onCancel={() => setDoing(null)} onDone={(list) => {
          onNotice(t.twoFactorTurnedOn);
          gotCodes(list);
        }} />
      ) : doing === "turnOff" ? (
        <WithCode key="off" path="two-factor/disable" action={t.turnOffTwoFactor} onCancel={() => setDoing(null)}
          onDone={async () => {
            setDoing(null);
            onNotice(t.twoFactorTurnedOff);
            await onChange();
          }} />
      ) : doing === "newCodes" ? (
        <WithCode key="codes" path="two-factor/recovery-codes" action={t.newRecoveryCodes} intro={t.newRecoveryCodesIntro}
          onCancel={() => setDoing(null)} onDone={(data) => gotCodes(data.recovery_codes)} />
      ) : on ? (
        <>
          <p className="text-sm">{t.recoveryCodesLeft(security.recovery_codes)}</p>
          <div className="flex flex-wrap gap-2">
            <button className={button} onClick={() => start("newCodes")}>{t.newRecoveryCodes}</button>
            <button className={`${button} text-red-700 dark:text-red-400`} onClick={() => start("turnOff")}>{t.turnOffTwoFactor}</button>
          </div>
        </>
      ) : security && !security.two_factor_available ? (
        <p className="text-sm">{t.twoFactorUnavailable}</p>
      ) : (
        security && <button className={primary} onClick={() => start("turnOn")}>{t.turnOnTwoFactor}</button>
      )}
    </Section>
  );
}

/** The password, then the app gets the key, and its first code shows that it did. */
function TurnOn({ email, onCancel, onDone }: { email: string; onCancel: () => void; onDone: (codes: string[]) => void }) {
  const { t } = useI18n();
  const { post, error, busy } = usePost();
  const [setup, setSetup] = useState<{ secret: string; qr: string } | null>(null);
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const values = new FormData(e.currentTarget);
    if (!setup) {
      const data = await post("two-factor/setup", { password: String(values.get("password")) });
      if (data) setSetup(data);
    } else {
      const data = await post("two-factor/enable", { code: String(values.get("code")) });
      if (data) onDone(data.recovery_codes);
    }
  }
  const key = setup?.secret.match(/.{1,4}/g)?.join(" ");
  return (
    <form key={setup ? "code" : "password"} onSubmit={submit} className="space-y-4">
      {setup ? (
        <ol className="list-decimal space-y-4 pl-5 text-sm">
          <li>
            <p className="font-medium">{t.scanStep}</p>
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src={setup.qr} alt={t.qrAlt} width={184} height={184} className="mt-2 rounded-lg border border-stone-200 bg-white p-2" />
            <p className={`mt-2 ${small}`}>{t.keyStep}</p>
            <p className="mt-1 flex flex-wrap items-center gap-2">
              <code data-testid="totp-key" className="rounded bg-stone-100 px-2 py-1 font-mono text-sm dark:bg-stone-800">{key}</code>
              <Copy text={setup.secret} />
            </p>
          </li>
          <li>
            <CodeField label={t.codeStep} appOnly error={error} />
          </li>
        </ol>
      ) : (
        <>
          <AccountName email={email} />
          <PasswordField id="confirm" name="password" label={t.confirmPassword} labels={t} autoComplete="current-password" autoFocus
            aria-describedby={error ? "code-error" : undefined} />
        </>
      )}
      <Problem id="code-error">{error}</Problem>
      <Buttons busy={busy} action={setup ? t.turnOnTwoFactor : t.continue} onCancel={onCancel} />
    </form>
  );
}

/** Something that needs a code of the app, or a recovery code. */
function WithCode({ path, action, intro, onCancel, onDone }: {
  path: string;
  action: string;
  intro?: string;
  onCancel: () => void;
  onDone: (data: { recovery_codes: string[] }) => void;
}) {
  const { t } = useI18n();
  const { post, error, busy } = usePost();
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const data = await post(path, { code: String(new FormData(e.currentTarget).get("code")) });
    if (data) onDone(data);
  }
  return (
    <form onSubmit={submit} className="space-y-4">
      {intro && <p className="text-sm">{intro}</p>}
      <CodeField label={t.confirmCode} error={error} />
      <Problem id="code-error">{error}</Problem>
      <Buttons busy={busy} action={action} onCancel={onCancel} />
    </form>
  );
}

function CodeField({ label, appOnly, error }: { label: string; appOnly?: boolean; error: string | null }) {
  return (
    <label className="block text-sm">
      <span className="font-medium">{label}</span>
      <input name="code" type="text" required autoFocus={!appOnly} autoComplete="one-time-code" autoCapitalize="none" autoCorrect="off"
        spellCheck={false} enterKeyHint="done" inputMode={appOnly ? "numeric" : undefined} maxLength={40}
        aria-invalid={!!error || undefined} aria-describedby={error ? "code-error" : undefined} className={`${field} max-w-xs font-mono`} />
    </label>
  );
}

function Buttons({ busy, action, onCancel }: { busy: boolean; action: string; onCancel: () => void }) {
  const { t } = useI18n();
  return (
    <div className="flex flex-wrap gap-2">
      <button disabled={busy} className={primary}>{action}</button>
      <button type="button" onClick={onCancel} className={button}>{t.cancel}</button>
    </div>
  );
}

function RecoveryCodes({ codes, email, onDone }: { codes: string[]; email: string; onDone: () => void }) {
  const { t } = useI18n();
  const title = useRef<HTMLHeadingElement>(null);
  useEffect(() => title.current?.focus(), []);
  const file = `goliatt · ${t.recoveryCodes}\n${email}\n\n${codes.join("\n")}\n`;
  return (
    <div className="space-y-3">
      <h3 ref={title} tabIndex={-1} className="text-sm font-semibold outline-none">{t.recoveryCodes}</h3>
      <p className="text-sm">{t.recoveryCodesIntro}</p>
      <ul className="grid gap-x-6 gap-y-1 rounded-lg bg-stone-100 px-4 py-3 font-mono text-sm sm:grid-cols-2 dark:bg-stone-800" data-testid="recovery-codes">
        {codes.map((code) => <li key={code}>{code}</li>)}
      </ul>
      <div className="flex flex-wrap gap-2">
        <Copy text={codes.join("\n")} />
        <a className={button} download="goliatt-recovery-codes.txt" href={`data:text/plain;charset=utf-8,${encodeURIComponent(file)}`}>{t.downloadCodes}</a>
        <button className={primary} onClick={onDone}>{t.recoveryCodesSaved}</button>
      </div>
    </div>
  );
}
