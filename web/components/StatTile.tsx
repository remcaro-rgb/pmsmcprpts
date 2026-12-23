"use client";

import { Sparkline } from "./Icons";

export type Tone = "up" | "down" | "flat";

const BADGE: Record<Tone, string> = {
  up: "bg-green-50 text-green-700 dark:bg-green-950 dark:text-green-400",
  down: "bg-red-50 text-red-700 dark:bg-red-950 dark:text-red-400",
  flat: "bg-stone-100 text-stone-600 dark:bg-stone-800 dark:text-stone-300",
};

/** One key figure: its label, value, change (green up, red down) and a small trend line. With
 * `onSelect` the whole tile is a button. */
export default function StatTile({
  label,
  value,
  note,
  tone = "flat",
  series,
  title,
  onSelect,
}: {
  label: string;
  value: string;
  note?: string | null;
  tone?: Tone;
  series?: (number | null)[];
  title?: string;
  onSelect?: () => void;
}) {
  const box = "flex h-full w-full flex-col items-start gap-0.5 rounded-2xl border border-stone-200 bg-white px-3 py-2.5 text-left dark:border-stone-800 dark:bg-stone-900";
  const content = (
    <>
      <span className="w-full truncate text-xs font-medium text-stone-500">{label}</span>
      <span className="whitespace-nowrap text-lg font-bold tracking-tight tabular-nums sm:text-xl">{value}</span>
      {note && <span className={`rounded-md px-1.5 py-0.5 text-xs font-semibold ${BADGE[tone]}`}>{note}</span>}
      {series && (
        <span className="hidden w-full sm:block">
          <Sparkline values={series} tone={tone} />
        </span>
      )}
    </>
  );
  return onSelect ? (
    <button type="button" onClick={onSelect} title={title} className={`${box} hover:border-blue-300 dark:hover:border-blue-800`}>
      {content}
    </button>
  ) : (
    <div title={title} className={box}>
      {content}
    </div>
  );
}
