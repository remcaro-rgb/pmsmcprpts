"use client";

import { useState } from "react";

/** Choose a password from an invitation link; posts to /auth/invite, which signs the person in. */
export function InviteForm({
  token,
  minLength,
  t,
}: {
  token: string;
  minLength: number;
  t: Record<"label" | "hint" | "showPassword" | "hidePassword" | "button", string>;
}) {
  const [show, setShow] = useState(false);
  const field =
    "mt-1 w-full rounded-lg border border-stone-300 bg-white px-3 py-2 pr-10 outline-none focus:border-accent dark:border-stone-700 dark:bg-stone-900";
  return (
    <form action="/auth/invite" method="post" className="mt-5 space-y-4">
      <input type="hidden" name="token" value={token} />
      <div className="text-sm">
        <label htmlFor="password" className="font-medium">{t.label}</label>
        <div className="relative">
          <input id="password" name="password" type={show ? "text" : "password"} required minLength={minLength}
            maxLength={200} autoComplete="new-password" autoFocus className={field} />
          <button
            type="button"
            onClick={() => setShow((s) => !s)}
            aria-label={show ? t.hidePassword : t.showPassword}
            aria-pressed={show}
            title={show ? t.hidePassword : t.showPassword}
            className="absolute inset-y-0 right-0 mt-1 flex w-10 items-center justify-center text-stone-500 hover:text-stone-800 dark:hover:text-stone-200"
          >
            <svg viewBox="0 0 24 24" aria-hidden="true" className="size-5" fill="none" stroke="currentColor"
              strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
              <path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12z" />
              <circle cx="12" cy="12" r="3" />
              {show && <path d="M4 4l16 16" />}
            </svg>
          </button>
        </div>
        <span className="mt-1 block text-xs text-stone-500">{t.hint}</span>
      </div>
      <button className="w-full rounded-lg bg-accent px-4 py-2 font-medium text-white hover:opacity-90">{t.button}</button>
    </form>
  );
}
