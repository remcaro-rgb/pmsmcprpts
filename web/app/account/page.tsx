import { headers } from "next/headers";
import { redirect } from "next/navigation";
import AccountSecurity from "@/components/AccountSecurity";
import { I18nProvider } from "@/components/I18n";
import { currentAccount } from "@/lib/agent";
import { authConfig } from "@/lib/auth";
import { messages } from "@/lib/i18n";
import { serverLocale } from "@/lib/request-prefs";

export const dynamic = "force-dynamic";

export async function generateMetadata() {
  return { title: `${messages(await serverLocale()).accountTitle} · Hotel Super Intelligence` };
}

/** The signed-in user's password and two-factor authentication. */
export default async function AccountPage({ searchParams }: { searchParams: Promise<Record<string, string | undefined>> }) {
  const account = authConfig()?.mode === "password" ? await currentAccount(await headers(), "/account") : null;
  if (!account) redirect("/"); // with an identity provider, that's where they are
  const { notice } = await searchParams;
  return (
    <I18nProvider initial={await serverLocale()}>
      <AccountSecurity email={account.email} came={notice === "off" || notice === "recovery" ? notice : null} />
    </I18nProvider>
  );
}
