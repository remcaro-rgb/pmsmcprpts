// The assistant's DataTable (lib/genui-catalog.ts) as figures already written: money, percentages and
// dates the way the app writes them, with the numbers to line up on the right.

import type { ChartPayload } from "./chat";
import { mediumDate, money } from "./home";
import { formatNumber, type Locale } from "./i18n";

type Format = "text" | "number" | "money" | "percent" | "date";

export type TableProps = {
  columns: { key: string; label: string; format?: Format }[];
  rows: Record<string, string | number | null>[];
  currency?: string;
};

function cell(value: string | number | null | undefined, format: Format | undefined, currency: string, locale: Locale): string {
  if (value === null || value === undefined) return "–";
  if (format === "date" && typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value)) return mediumDate(value, locale);
  if (typeof value !== "number") return value;
  if (format === "money") return money(value, currency, locale, Infinity);
  if (format === "percent") return `${formatNumber(value * 100, locale, 1)}%`;
  return formatNumber(value, locale, 2);
}

export function tableFigures({ columns, rows, currency = "EUR" }: TableProps, locale: Locale): ChartPayload["table"] {
  const code = /^[a-z]{3}$/i.test(currency) ? currency : "EUR";
  return {
    columns: columns.map((c) => c.label),
    rows: rows.map((r) => columns.map((c) => cell(r[c.key], c.format, code, locale))),
    numeric: columns.map((c) => c.format !== "text" && c.format !== "date" && rows.some((r) => typeof r[c.key] === "number")),
  };
}
