"use client";

import { useLayoutEffect, useRef, type ReactNode } from "react";

/** A modal window: the browser keeps the keyboard inside it and the page behind it inert, Escape
 * and a click outside close it, and focus goes back to where it was. */
export default function Modal({
  label,
  onClose,
  className = "",
  children,
}: {
  label: string;
  onClose: () => void;
  className?: string; // how the content is placed in the window
  children: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);

  useLayoutEffect(() => {
    const dialog = ref.current;
    const before = document.activeElement as HTMLElement | null;
    if (dialog && !dialog.open) dialog.showModal();
    return () => {
      if (dialog?.open) dialog.close();
      if (before?.isConnected) before.focus();
    };
  }, []);

  return (
    <dialog
      ref={ref}
      aria-label={label}
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      onMouseDown={(e) => e.target === e.currentTarget && onClose()}
      onKeyDown={(e) => {
        // Tab goes round inside the window (left alone, it would step out to the browser's bars).
        if (e.key !== "Tab") return;
        const stops = [...e.currentTarget.querySelectorAll<HTMLElement>("button:not(:disabled), input:not(:disabled), select, textarea, a[href], [tabindex='0']")];
        const first = stops[0];
        const last = stops[stops.length - 1];
        if (!first || !last) return;
        if (e.shiftKey ? document.activeElement === first : document.activeElement === last) {
          e.preventDefault();
          (e.shiftKey ? last : first).focus();
        }
      }}
      className={`fixed inset-0 m-0 h-dvh max-h-none w-screen max-w-none overscroll-contain bg-transparent p-3 text-inherit backdrop:bg-black/50 open:flex ${className}`}
    >
      {children}
    </dialog>
  );
}
