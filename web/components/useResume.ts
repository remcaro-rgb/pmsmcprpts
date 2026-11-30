"use client";

import { useEffect, useRef } from "react";

// Away this long (or into another day), the page counts as reopened.
export const RESUME_AFTER_MS = 15 * 60 * 1000;

/** Calls onResume when the page is shown again after a while away, and onHide when it's hidden.
 * An app added to the iPhone home screen has no reload button and stays open in the background for
 * days: coming back to it should bring fresh figures, as opening the site again would. */
export function useResume(onResume: () => void, onHide?: () => void, awayMs = RESUME_AFTER_MS): void {
  const latest = useRef({ onResume, onHide });
  useEffect(() => {
    latest.current = { onResume, onHide };
  });
  useEffect(() => {
    let hiddenAt: number | null = null;
    const changed = () => {
      if (document.visibilityState === "hidden") {
        hiddenAt ??= Date.now();
        latest.current.onHide?.();
        return;
      }
      if (hiddenAt === null) return;
      const away = Date.now() - hiddenAt;
      const newDay = new Date(hiddenAt).toDateString() !== new Date().toDateString();
      hiddenAt = null;
      if (away >= awayMs || newDay) latest.current.onResume();
    };
    document.addEventListener("visibilitychange", changed);
    return () => document.removeEventListener("visibilitychange", changed);
  }, [awayMs]);
}
