"use client";

// The interface an agent can compose in its answers (A2UI 1.0, drawn by CopilotKit): the standard
// components, plus this app's own from lib/genui-catalog.ts.

import { useMemo } from "react";
import { createGenerativeUI, standardUI, useGenerativeUIAccessibility, type GenerativeUITheme } from "@copilotkit/react-core/v2/generative-ui";
import ChartView from "@/components/ChartView";
import FiguresTable from "@/components/FiguresTable";
import HotelPickerField from "@/components/HotelPicker";
import { useI18n } from "@/components/I18n";
import RecommendationItem from "@/components/RecommendationItem";
import StatTileView from "@/components/StatTile";
import { GENUI_ID, catalog, type DataTableProps, type HotelPickerProps, type RecommendationCardProps, type StatTileProps } from "@/lib/genui-catalog";
import { chartPayload, type ChartProps } from "@/lib/genui-chart";
import { mediumDate, money } from "@/lib/home";
import { formatNumber, type Locale } from "@/lib/i18n";

type Click = (args: Record<string, never>) => unknown;

function StatTile({ onSelect, ...props }: StatTileProps & { onSelect?: Click }) {
  return (
    <div {...useGenerativeUIAccessibility()} className="h-full min-w-0">
      <StatTileView {...props} onSelect={onSelect && (() => onSelect({}))} />
    </div>
  );
}

function cell(value: string | number | null | undefined, format: DataTableProps["columns"][number]["format"], currency: string, locale: Locale): string {
  if (value === null || value === undefined) return "–";
  if (format === "date" && typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value)) return mediumDate(value, locale);
  if (typeof value !== "number") return value;
  if (format === "money") return money(value, currency, locale, Infinity);
  if (format === "percent") return `${formatNumber(value * 100, locale, 1)}%`;
  return formatNumber(value, locale, 2);
}

function DataTable({ title, columns, rows, currency = "EUR" }: DataTableProps) {
  const { locale } = useI18n();
  const numeric = columns.map((c) => c.format !== "text" && c.format !== "date" && rows.some((r) => typeof r[c.key] === "number"));
  return (
    <figure
      {...useGenerativeUIAccessibility()}
      className="w-full min-w-0 overflow-hidden rounded-xl border border-stone-200 bg-white text-stone-900 dark:border-stone-800 dark:bg-stone-900 dark:text-stone-100"
    >
      {title && <figcaption className="px-3 py-2 text-sm font-semibold">{title}</figcaption>}
      <FiguresTable
        table={{
          columns: columns.map((c) => c.label),
          rows: rows.map((r) => columns.map((c) => cell(r[c.key], c.format, /^[a-z]{3}$/i.test(currency) ? currency : "EUR", locale))),
          numeric,
        }}
      />
    </figure>
  );
}

function RecommendationCard({ onAsk, ...props }: RecommendationCardProps & { onAsk?: Click }) {
  return (
    <div
      {...useGenerativeUIAccessibility()}
      className="w-full rounded-2xl border border-stone-200 bg-white text-stone-900 dark:border-stone-800 dark:bg-stone-900 dark:text-stone-100"
    >
      <RecommendationItem {...props} onAsk={onAsk && (() => onAsk({}))} />
    </div>
  );
}

function HotelPicker({ label, hotels, value, setValue }: HotelPickerProps & { setValue: (code: string) => void }) {
  return (
    <div {...useGenerativeUIAccessibility()} className="flex flex-col items-start gap-2 text-stone-900 dark:text-stone-100">
      {label && <span className="text-sm font-medium text-stone-600 dark:text-stone-400">{label}</span>}
      <HotelPickerField hotels={hotels.map((h) => ({ hotel_code: h.code, name: h.name }))} value={value ?? null} onChange={setValue} />
    </div>
  );
}

/** The standard Chart in the app's look, with its switch of types, data table and full screen.
 * Only the props that change what is shown are read, not the fine tuning of radii and angles. */
function Chart(props: ChartProps) {
  const { locale } = useI18n();
  const aria = useGenerativeUIAccessibility();
  // The props are new objects each time the surface changes; draw again only when they differ.
  const key = JSON.stringify(props);
  const chart = useMemo(() => chartPayload(JSON.parse(key) as ChartProps, locale), [key, locale]);
  if (!chart) return null;
  return (
    <div {...aria} className="w-full min-w-0 text-stone-900 dark:text-stone-100">
      <ChartView chart={chart} file={null} />
    </div>
  );
}

export const ui = createGenerativeUI({
  id: GENUI_ID,
  extends: [standardUI],
  overrides: { Chart: { component: Chart } },
  components: {
    StatTile: { component: StatTile, ...catalog.StatTile },
    DataTable: { component: DataTable, ...catalog.DataTable },
    RecommendationCard: { component: RecommendationCard, ...catalog.RecommendationCard },
    HotelPicker: { component: HotelPicker, ...catalog.HotelPicker },
  },
});

/** The standard components in the app's colours (app/globals.css), light and dark. */
export const theme: GenerativeUITheme = {
  "--a2ui-font-family": "var(--font-sans)",
  "--a2ui-color-accent": "#0468bf",
  "--a2ui-color-on-accent": "#fff",
  "--a2ui-color-focus": "#0468bf",
  "--a2ui-color-text-default": "#1c1917",
  "--a2ui-color-text-prose": "#1c1917",
  "--a2ui-color-text-primary": "#1c1917",
  "--a2ui-color-text-emphasis": "#0c0a09",
  "--a2ui-color-text-secondary": "#57534e",
  "--a2ui-color-text-tertiary": "#78716c",
  "--a2ui-color-panel": "#fff",
  "--a2ui-color-control": "#fff",
  "--a2ui-color-surface": "#fff",
  "--a2ui-color-surface-secondary": "#f5f5f4",
  "--a2ui-color-surface-tertiary": "#e7e5e4",
  "--a2ui-color-border-default": "#e7e5e4",
  "--a2ui-color-border-subtle": "#f5f5f4",
  "--a2ui-color-border-strong": "#a8a29e",
  "--a2ui-color-border-control": "#d6d3d1",
  "--a2ui-radius-md": "8px",
  "--a2ui-radius-lg": "12px",
  "--a2ui-radius-xl": "16px",
  dark: {
    "--a2ui-color-accent": "#0468bf",
    "--a2ui-color-on-accent": "#fff",
    "--a2ui-color-focus": "#38bdf8",
    "--a2ui-color-text-default": "#f5f5f4",
    "--a2ui-color-text-prose": "#f5f5f4",
    "--a2ui-color-text-primary": "#f5f5f4",
    "--a2ui-color-text-emphasis": "#fff",
    "--a2ui-color-text-secondary": "#a8a29e",
    "--a2ui-color-text-tertiary": "#a8a29e",
    "--a2ui-color-panel": "#1c1917",
    "--a2ui-color-control": "#1c1917",
    "--a2ui-color-surface": "#1c1917",
    "--a2ui-color-surface-secondary": "#292524",
    "--a2ui-color-surface-tertiary": "#44403c",
    "--a2ui-color-border-default": "#292524",
    "--a2ui-color-border-subtle": "#292524",
    "--a2ui-color-border-strong": "#57534e",
    "--a2ui-color-border-control": "#44403c",
  },
};
