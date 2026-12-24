// The day's three recommendations for a hotel: the last ones seen show at once while the server
// confirms them (it writes them once a day). A vote or "done" is kept there too.

import { useEffect, useState } from "react";
import type { Recommendation } from "@web/home";
import { call } from "./server";
import { useSettings } from "./settings";
import { read, write } from "./store";

export type Day = { generated_at: string; recommendations: Recommendation[] };

function today(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

export function useRecommendations(hotel: string | null) {
  const { locale } = useSettings();
  const key = `user:recommendations:${locale}:${hotel ?? ""}`;
  const [state, setState] = useState<{ key: string; day: Day | null; failed: boolean } | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!hotel) return;
    let gone = false;
    (async () => {
      const last = await read<Day>(key);
      const known = last?.generated_at.slice(0, 10) === today() ? last : null;
      if (!gone) setState({ key, day: known, failed: false });
      try {
        // The first request of the day waits for the assistant to write them.
        const day = await call<Day>(`/api/recommendations?language=${locale}&hotel=${encodeURIComponent(hotel)}`, "GET", undefined, 180_000);
        write(key, day);
        if (!gone) setState({ key, day, failed: false });
      } catch {
        if (!gone && !known) setState({ key, day: null, failed: true });
      }
    })();
    return () => {
      gone = true;
    };
  }, [key, hotel, locale, attempt]);

  const current = state?.key === key ? state : null;

  function change(index: number, patch: Partial<Recommendation>, ref: string, value: string | null) {
    if (!current?.day) return;
    const recommendations = current.day.recommendations.map((r, i) => (i === index ? { ...r, ...patch } : r));
    const day = { ...current.day, recommendations };
    write(key, day);
    setState({ key, day, failed: false });
    call("/api/feedback", "POST", { kind: "recommendation", ref, value, note: recommendations[index].title }).catch(() => {});
  }

  return {
    day: current?.day ?? null,
    failed: current?.failed ?? false,
    refresh: () => setAttempt((n) => n + 1),
    toggleDone(index: number) {
      const rec = current?.day?.recommendations[index];
      if (rec) change(index, { done: !rec.done }, `${rec.ref}:done`, rec.done ? null : "done");
    },
    vote(index: number, value: "up" | "down") {
      const rec = current?.day?.recommendations[index];
      const next = rec?.feedback === value ? null : value;
      if (rec) change(index, { feedback: next }, rec.ref, next);
    },
  };
}
