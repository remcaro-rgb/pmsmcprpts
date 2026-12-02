"use client";

import { useState, type InputHTMLAttributes } from "react";
import { useI18n } from "./I18n";

/** A password input with a show/hide eye button. Pass the same className as for a plain input. */
export default function PasswordInput({ className = "", ...props }: Omit<InputHTMLAttributes<HTMLInputElement>, "type">) {
  const { t } = useI18n();
  const [show, setShow] = useState(false);
  const label = show ? t.hidePassword : t.showPassword;
  return (
    <span className="relative block">
      <input {...props} type={show ? "text" : "password"} className={`${className} pr-10`} />
      <button
        type="button"
        onClick={() => setShow((s) => !s)}
        aria-label={label}
        aria-pressed={show}
        title={label}
        disabled={props.disabled}
        className="absolute inset-y-0 right-0 mt-1 flex w-10 items-center justify-center text-stone-500 hover:text-stone-800 disabled:opacity-40 dark:hover:text-stone-200"
      >
        <svg viewBox="0 0 24 24" aria-hidden="true" className="size-5" fill="none" stroke="currentColor"
          strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
          <path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12z" />
          <circle cx="12" cy="12" r="3" />
          {show && <path d="M4 4l16 16" />}
        </svg>
      </button>
    </span>
  );
}
