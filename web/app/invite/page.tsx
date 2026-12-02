import { GoliattWordmark } from "@/components/Logo";
import { InviteForm } from "@/components/InviteForm";
import { AGENT_URL } from "@/lib/agent";
import { authConfig } from "@/lib/auth";
import { messages } from "@/lib/i18n";
import { serverLocale } from "@/lib/request-prefs";

export const dynamic = "force-dynamic";

/** Where an invitation link lands: the invited person chooses their password and is signed in. */
export default async function Invite({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const params = await searchParams;
  const t = messages(await serverLocale());
  const token = params.token ?? "";
  let who: { name: string; email: string } | null = null;
  if (authConfig()?.mode === "password" && /^[A-Za-z0-9_-]{20,200}$/.test(token)) {
    try {
      const r = await fetch(`${AGENT_URL}/api/auth/invite?token=${encodeURIComponent(token)}`, { cache: "no-store" });
      if (r.ok) who = await r.json();
    } catch {}
  }
  const error = params.error ? t.inviteErrors[params.error] ?? t.inviteErrors.invalid : null;
  return (
    <main className="mx-auto mt-[12vh] w-full max-w-sm px-4">
      <div className="flex justify-center rounded-2xl bg-accent px-6 py-7 text-white">
        <GoliattWordmark className="h-12" />
      </div>
      {who ? (
        <>
          <h1 className="mt-6 text-xl font-semibold">{t.inviteWelcomeTitle}</h1>
          <p className="mt-1 text-sm text-stone-500">{t.inviteWelcomeBody(who.name, who.email)}</p>
          {error && (
            <p role="alert" className="mt-4 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-800 dark:border-red-900 dark:bg-red-950/40 dark:text-red-300">
              {error}
            </p>
          )}
          <InviteForm
            token={token}
            minLength={10}
            t={{
              label: t.inviteNewPassword,
              hint: t.passwordHint(10),
              showPassword: t.showPassword,
              hidePassword: t.hidePassword,
              button: t.inviteSetPassword,
            }}
          />
        </>
      ) : (
        <>
          <h1 className="mt-6 text-xl font-semibold">{t.inviteInvalidTitle}</h1>
          <p className="mt-1 text-sm text-stone-500">{t.inviteInvalidBody}</p>
        </>
      )}
    </main>
  );
}
