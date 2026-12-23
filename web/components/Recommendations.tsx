"use client";

import { useEffect, useState } from "react";
import { clock, type Recommendation } from "@/lib/home";
import type { Locale } from "@/lib/i18n";
import { Icon } from "./Icons";
import { useI18n } from "./I18n";
import RecommendationItem, { ON_BUTTON, PLAIN_BUTTON } from "./RecommendationItem";
import { useResume } from "./useResume";

type Day = { generated_at: string; recommendations: Recommendation[] };

// One request per language and hotel while the page is open; the agent makes them once a day.
const loaded = new Map<string, Promise<Day>>();

function load(locale: Locale, hotel: string | null): Promise<Day> {
  const key = `${locale}:${hotel ?? ""}`;
  let p = loaded.get(key);
  if (!p) {
    const query = `language=${locale}${hotel ? `&hotel=${encodeURIComponent(hotel)}` : ""}`;
    p = fetch(`/api/recommendations?${query}`, { cache: "no-store" }).then(async (r) => {
      if (!r.ok) throw new Error(`recommendations ${r.status}`);
      return (await r.json()) as Day;
    });
    // A failure is tried again next time.
    p.catch(() => loaded.delete(key));
    loaded.set(key, p);
  }
  return p;
}

// Today's recommendations as last seen, per user, language and hotel: shown at once on the next
// visit while the request confirms them.
const STORE_KEY = (user: string | null, key: string) => `pms_recs:${user ?? ""}:${key}`;

function today(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function remembered(user: string | null, key: string): Day | null {
  try {
    const day = JSON.parse(localStorage.getItem(STORE_KEY(user, key)) ?? "null") as Day | null;
    return day && day.generated_at?.slice(0, 10) === today() ? day : null;
  } catch {
    return null;
  }
}

function remember(user: string | null, key: string, day: Day) {
  try {
    localStorage.setItem(STORE_KEY(user, key), JSON.stringify(day));
  } catch {}
}

/** "Recomendaciones del día": choosing one asks the agent for its analysis; each takes a thumbs up
 * or down and can be marked done. */
export default function Recommendations({
  user = null,
  hotel,
  ready,
  onAsk,
}: {
  user?: string | null;
  hotel: string | null;
  ready: boolean; // the hotel is known (or the key figures failed)
  onAsk: (question: string) => void;
}) {
  const { locale, t } = useI18n();
  const key = `${locale}:${hotel ?? ""}`;
  const [state, setState] = useState<{ key: string; day: Day | null; failed: boolean }>({ key, day: null, failed: false });
  const [attempt, setAttempt] = useState(0);
  const [rating, setRating] = useState<string | null>(null); // the one whose thumbs are out
  // Reopened from the background (the home-screen app stays open for days): ask again, as the day's
  // may be new.
  useResume(() => {
    loaded.clear();
    setAttempt((a) => a + 1);
  });

  useEffect(() => {
    if (!ready) return;
    let cancelled = false;
    const last = remembered(user, key);
    if (last) setState((s) => (s.key === key && s.day ? s : { key, day: last, failed: false }));
    load(locale, hotel).then(
      (day) => {
        if (cancelled) return;
        remember(user, key, day);
        setState({ key, day, failed: false });
      },
      () => !cancelled && !last && setState({ key, day: null, failed: true }),
    );
    return () => {
      cancelled = true;
    };
  }, [locale, hotel, ready, key, attempt, user]);

  const current = state.key === key ? state : { day: null, failed: false };

  function save(i: number, change: Partial<Recommendation>, ref: string, value: string | null) {
    if (!current.day) return;
    const recommendations = current.day.recommendations.map((r, j) => (j === i ? { ...r, ...change } : r));
    const day = { ...current.day, recommendations };
    loaded.set(key, Promise.resolve(day));
    remember(user, key, day);
    setState({ key, day, failed: false });
    fetch("/api/feedback", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ kind: "recommendation", ref, value, note: recommendations[i].title }),
    }).catch(() => {});
  }

  function vote(i: number, value: "up" | "down") {
    const rec = current.day?.recommendations[i];
    if (!rec) return;
    const next = rec.feedback === value ? null : value;
    save(i, { feedback: next }, rec.ref, next);
  }

  function toggleDone(i: number) {
    const rec = current.day?.recommendations[i];
    if (!rec) return;
    save(i, { done: !rec.done }, `${rec.ref}:done`, rec.done ? null : "done");
  }

  return (
    <section aria-labelledby="recommendations-title" data-testid="recommendations">
      <div className="mb-2 flex items-center gap-2">
        <Icon name="spark" className="size-[18px] text-accent" />
        <h2 id="recommendations-title" className="text-lg font-semibold tracking-tight">
          {t.recommendationsTitle}
        </h2>
        <span
          className="rounded-md border border-stone-300 px-1.5 py-0.5 text-xs font-semibold text-stone-600 dark:border-stone-700 dark:text-stone-300"
          title={t.aiLabelHint}
        >
          {t.aiLabel}
          <span className="sr-only">: {t.aiLabelHint}</span>
        </span>
        {current.day && (
          <span className="ml-auto hidden text-xs text-stone-500 sm:inline">{t.updatedAt(clock(current.day.generated_at, locale))}</span>
        )}
      </div>
      {current.failed ? (
        <p className="flex items-center gap-3 text-sm text-stone-500">
          {t.recommendationsFailed}
          <button
            onClick={() => {
              setState({ key, day: null, failed: false });
              setAttempt((a) => a + 1);
            }}
            className="rounded-lg border border-stone-200 px-2.5 py-1 font-medium dark:border-stone-700"
          >
            {t.retry}
          </button>
        </p>
      ) : !current.day ? (
        <div className="space-y-2" aria-busy="true">
          <p className="text-sm text-stone-500">{t.recommendationsLoading}</p>
          {[0, 1, 2].map((i) => (
            <div key={i} className="h-20 animate-pulse rounded-2xl bg-stone-200/70 dark:bg-stone-800/70" />
          ))}
        </div>
      ) : (
        <ol className="divide-y divide-stone-100 overflow-hidden rounded-2xl border border-stone-200 bg-white dark:divide-stone-800 dark:border-stone-800 dark:bg-stone-900">
          {current.day.recommendations.map((r, i) => {
            const done = r.done;
            return (
              <li key={r.ref}>
                <RecommendationItem
                  number={i + 1}
                  title={r.title}
                  detail={r.detail}
                  impact={r.impact}
                  kind={r.kind}
                  hotel={r.hotel}
                  done={done}
                  onAsk={() => onAsk(r.question || r.title)}
                >
                  <button onClick={() => toggleDone(i)} aria-pressed={done} className={done ? ON_BUTTON : PLAIN_BUTTON}>
                    <Icon name="check" className="size-3.5" />
                    {done ? t.markedDone : t.markDone}
                  </button>
                  <span className="flex-1" />
                  {/* The thumbs wait behind "…" until asked for (or used): fewer buttons to read past. */}
                  <button
                    onClick={() => setRating(rating === r.ref ? null : r.ref)}
                    aria-expanded={rating === r.ref || !!r.feedback}
                    aria-label={t.rateThis}
                    title={t.rateThis}
                    className={`${PLAIN_BUTTON} ${r.feedback ? "hidden" : ""}`}
                  >
                    <Icon name="more" className="size-3.5" />
                  </button>
                  {(rating === r.ref || r.feedback) && (
                    <>
                      <button onClick={() => vote(i, "up")} aria-pressed={r.feedback === "up"} aria-label={t.useful} title={t.useful} className={r.feedback === "up" ? ON_BUTTON : PLAIN_BUTTON}>
                        <Icon name="up" className="size-3.5" />
                      </button>
                      <button onClick={() => vote(i, "down")} aria-pressed={r.feedback === "down"} aria-label={t.notUseful} title={t.notUseful} className={r.feedback === "down" ? ON_BUTTON : PLAIN_BUTTON}>
                        <Icon name="down" className="size-3.5" />
                      </button>
                    </>
                  )}
                </RecommendationItem>
              </li>
            );
          })}
        </ol>
      )}
    </section>
  );
}
