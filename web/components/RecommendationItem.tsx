"use client";

import type { ReactNode } from "react";
import type { Recommendation } from "@/lib/home";
import { Icon } from "./Icons";
import { useI18n } from "./I18n";

const IMPACT = {
  money: "bg-green-50 text-green-700 dark:bg-green-950 dark:text-green-400",
  risk: "bg-amber-50 text-amber-700 dark:bg-amber-950 dark:text-amber-400",
  info: "bg-stone-100 text-stone-600 dark:bg-stone-800 dark:text-stone-300",
};

export const SMALL_BUTTON = "inline-flex items-center gap-1 rounded-lg border px-2 py-1 text-xs max-sm:min-h-11 max-sm:px-3 max-sm:text-sm";
export const PLAIN_BUTTON = `${SMALL_BUTTON} border-stone-200 text-stone-600 hover:bg-stone-50 dark:border-stone-700 dark:text-stone-300 dark:hover:bg-stone-800`;
export const ON_BUTTON = `${SMALL_BUTTON} border-blue-200 bg-blue-50 text-blue-700 dark:border-blue-900 dark:bg-blue-950 dark:text-blue-300`;

/** One recommended action: what to do, what's at stake and why, with a button that asks for the
 * analysis behind it. `children` are more buttons after that one. */
export default function RecommendationItem({
  number,
  title,
  detail,
  impact,
  kind = "info",
  hotel,
  done = false,
  onAsk,
  children,
}: Pick<Recommendation, "title" | "detail"> & {
  number?: number;
  impact?: string;
  kind?: Recommendation["kind"];
  hotel?: string;
  done?: boolean;
  onAsk?: () => void;
  children?: ReactNode;
}) {
  const { t } = useI18n();
  return (
    <div className={`flex gap-3 px-4 py-3.5 ${done ? "opacity-60" : ""}`}>
      <span className={`flex size-6 shrink-0 items-center justify-center rounded-full text-xs font-bold text-white ${done ? "bg-green-600" : "bg-accent"}`}>
        {done ? <Icon name="check" className="size-3.5" /> : (number ?? <Icon name="spark" className="size-3.5" />)}
      </span>
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
          <span className={`text-base font-semibold ${done ? "line-through" : ""}`}>{title}</span>
          {impact && <span className={`rounded-full px-2 py-0.5 text-xs font-semibold ${IMPACT[kind] ?? IMPACT.info}`}>{impact}</span>}
          {hotel && <span className="text-xs text-stone-500">{hotel}</span>}
        </div>
        <p className="mt-1 max-w-prose text-sm text-stone-600 dark:text-stone-400">{detail}</p>
        {(onAsk || children) && (
          <div className="mt-2 flex flex-wrap items-center gap-1.5">
            {onAsk && (
              <button type="button" onClick={onAsk} className={`${ON_BUTTON} font-semibold`}>
                <Icon name="send" className="size-3.5" />
                {t.recommendationAsk}
              </button>
            )}
            {children}
          </div>
        )}
      </div>
    </div>
  );
}
