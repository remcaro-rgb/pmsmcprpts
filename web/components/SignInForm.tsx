"use client";

import { useEffect, useState, type ReactNode } from "react";

/** A form of the sign-in pages: it goes to a route under /auth, with or without JavaScript. */
export function SignInForm({ action, button, sending, onSend, children }: {
  action: string;
  button: string;
  sending: string; // on the button, on its way
  onSend?: () => void;
  children: ReactNode;
}) {
  const [pending, setPending] = useState(false);
  useEffect(() => {
    // Back from the browser's history: the form is usable again.
    const back = () => setPending(false);
    window.addEventListener("pageshow", back);
    return () => window.removeEventListener("pageshow", back);
  }, []);
  return (
    <form
      action={action}
      method="post"
      onSubmit={() => {
        onSend?.();
        setPending(true);
      }}
      className="mt-5 space-y-4"
    >
      {children}
      <button disabled={pending} className="w-full rounded-lg bg-accent px-4 py-2 font-medium text-white hover:opacity-90 disabled:opacity-70">
        {pending ? sending : button}
      </button>
    </form>
  );
}
