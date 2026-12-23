"use client";

import { useState, type ComponentProps } from "react";
import { field } from "@/lib/form";

/** A password, with a button to see what was typed. */
export function PasswordField({ id, label, hint, labels, ...input }: ComponentProps<"input"> & {
  id: string;
  label: string;
  hint?: string;
  labels: { showPassword: string; hidePassword: string };
}) {
  const [show, setShow] = useState(false);
  const name = show ? labels.hidePassword : labels.showPassword;
  return (
    <div className="text-sm">
      <label htmlFor={id} className="font-medium">{label}</label>
      {hint && <p id={`${id}-hint`} className="text-xs text-stone-600 dark:text-stone-400">{hint}</p>}
      <div className="relative">
        <input
          {...input}
          id={id}
          type={show ? "text" : "password"}
          required
          maxLength={200}
          autoCapitalize="none"
          spellCheck={false}
          aria-describedby={[hint && `${id}-hint`, input["aria-describedby"]].filter(Boolean).join(" ") || undefined}
          className={`${field} pr-10`}
        />
        <button
          type="button"
          onClick={() => setShow((s) => !s)}
          aria-label={name}
          aria-pressed={show}
          title={name}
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
    </div>
  );
}

/** Tells password managers whose new password it is, without showing it. */
export function AccountName({ email }: { email: string }) {
  return <input type="text" name="username" autoComplete="username" value={email} readOnly tabIndex={-1} aria-hidden="true" className="sr-only" />;
}
