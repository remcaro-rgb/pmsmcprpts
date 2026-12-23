// Small line icons (24-unit grid, drawn with the current text color).

import { ICON_PATHS, type IconName } from "@/lib/icons";

export type { IconName };

export function Icon({ name, className = "size-4" }: { name: IconName; className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      aria-hidden="true"
      className={`shrink-0 ${className}`}
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d={ICON_PATHS[name]} />
    </svg>
  );
}

/** A small trend line for a daily series (gaps are skipped). */
export function Sparkline({ values, tone }: { values: (number | null)[]; tone: "up" | "down" | "flat" }) {
  const points = values.map((v, i) => [i, v] as const).filter((p): p is readonly [number, number] => p[1] != null);
  if (points.length < 2) return null;
  const ys = points.map((p) => p[1]);
  const lo = Math.min(...ys);
  const span = Math.max(...ys) - lo || 1;
  const w = 100;
  const h = 24;
  const d = points
    .map(([i, v], k) => `${k ? "L" : "M"}${((i / (values.length - 1)) * w).toFixed(1)},${(h - 2 - ((v - lo) / span) * (h - 4)).toFixed(1)}`)
    .join("");
  const color = tone === "down" ? "text-red-700 dark:text-red-400" : tone === "up" ? "text-green-700 dark:text-green-400" : "text-stone-400";
  return (
    <svg viewBox={`0 0 ${w} ${h}`} preserveAspectRatio="none" aria-hidden="true" className={`mt-1 h-6 w-full ${color}`}>
      <path d={d} fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round" vectorEffect="non-scaling-stroke" />
    </svg>
  );
}
