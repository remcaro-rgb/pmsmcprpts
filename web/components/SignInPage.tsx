import type { ReactNode } from "react";
import { GoliattWordmark } from "./Logo";

export const SIGN_IN_ERROR = "sign-in-error"; // the id of the error, for the field it is about

/** The frame of the sign-in pages: the logo, what to do, and what went wrong or was done. */
export function SignInPage({ title, intro, error, notice, children }: {
  title: string;
  intro: string;
  error?: string | null;
  notice?: string | null;
  children?: ReactNode;
}) {
  return (
    <main className="mx-auto mt-[12vh] w-full max-w-sm px-4 pb-8">
      <div className="flex justify-center rounded-2xl bg-accent px-6 py-7 text-white">
        <GoliattWordmark className="h-12" />
      </div>
      <h1 className="mt-6 text-xl font-semibold">{title}</h1>
      <p className="mt-1 text-sm text-stone-600 dark:text-stone-400">{intro}</p>
      {error && (
        <p id={SIGN_IN_ERROR} role="alert" className="mt-4 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-800 dark:border-red-900 dark:bg-red-950/40 dark:text-red-300">
          {error}
        </p>
      )}
      {notice && (
        <p role="status" className="mt-4 rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2 text-sm text-emerald-800 dark:border-emerald-900 dark:bg-emerald-950 dark:text-emerald-300">
          {notice}
        </p>
      )}
      {children}
    </main>
  );
}

/** A way out of the step, under its form. */
export function SignInLink({ href, children }: { href: string; children: ReactNode }) {
  return (
    <p className="mt-4 text-center text-sm">
      <a href={href} className="text-accent hover:underline dark:text-blue-300">{children}</a>
    </p>
  );
}
