// The home screen's key figures (the agent's /api/overview) and how they're written.

import { INTL_LOCALE, type Locale, type Messages } from "./i18n";

export type HotelOverview = {
  hotel_code: string;
  name: string;
  currency: string;
  data_as_of: string | null; // when FNSrooms data was last imported; null for the sample hotels
  today: string;
  period: { key: Period; start: string; end: string };
  occupancy_today: number | null;
  occupancy_today_change_pp: number | null;
  arrivals_today: number | null;
  departures_today: number | null;
  adr_period: number | null;
  adr_period_change: number | null;
  revpar_period: number | null;
  revpar_period_change: number | null;
  revenue_period: number;
  revenue_period_change: number | null;
  gross_revenue_period: number;
  gross_revenue_period_change: number | null;
  occupancy_next_30: number | null;
  revenue_next_30: number;
  series: Record<string, (number | null)[]>;
  alerts: { key: AlertKey; value: number }[];
};

export const PERIODS = ["mtd", "last_month", "last_7", "last_30", "ytd"] as const;
export type Period = (typeof PERIODS)[number];
export type AlertKey = "occupancy_today" | "adr" | "revenue" | "next_30";

export type Recommendation = {
  title: string;
  detail: string;
  hotel: string;
  question: string;
  impact: string;
  kind: "money" | "risk" | "info";
  ref: string;
  feedback: "up" | "down" | null;
  done: boolean;
};

const MINUS = "−";

const fmt = (locale: Locale, options: Intl.NumberFormatOptions) => new Intl.NumberFormat(INTL_LOCALE[locale], options);

/** 0.784 -> "78.4%". */
export function pct(v: number | null, locale: Locale): string {
  return v == null ? "–" : fmt(locale, { style: "percent", minimumFractionDigits: 1, maximumFractionDigits: 1 }).format(v);
}

/** Occupancy points: 0.061 -> "+6.1 pp". */
export function pp(v: number | null, locale: Locale): string | null {
  if (v == null) return null;
  const n = fmt(locale, { minimumFractionDigits: 1, maximumFractionDigits: 1 }).format(Math.abs(v * 100));
  return `${v < 0 ? MINUS : "+"}${n} pp`;
}

/** Relative change: 0.082 -> "+8.2%". */
export function change(v: number | null, locale: Locale): string | null {
  if (v == null) return null;
  const n = fmt(locale, { style: "percent", minimumFractionDigits: 1, maximumFractionDigits: 1 }).format(Math.abs(v));
  return `${v < 0 ? MINUS : "+"}${n}`;
}

// Currencies written with their symbol (as the charts do); the rest with their code ("COP").
const SYMBOLS = new Set(["EUR", "GBP"]);

/** Money in the hotel's currency, shortened from `shortFrom` up: "COP 412,300", "COP 186.4 M", "€147". */
export function money(v: number | null, currency: string, locale: Locale, shortFrom = 1_000_000): string {
  if (v == null) return "–";
  const short = Math.abs(v) >= shortFrom;
  return fmt(locale, {
    style: "currency",
    currency,
    currencyDisplay: SYMBOLS.has(currency) ? "narrowSymbol" : "code",
    notation: short ? "compact" : "standard",
    minimumFractionDigits: 0,
    maximumFractionDigits: short ? 1 : 0,
  }).format(v);
}

/** "sábado, 24 de octubre" for a YYYY-MM-DD date. */
export function longDate(day: string, locale: Locale): string {
  const [y, m, d] = day.split("-").map(Number);
  return new Intl.DateTimeFormat(INTL_LOCALE[locale], { weekday: "long", day: "numeric", month: "long" }).format(
    new Date(y, m - 1, d),
  );
}

/** "24 Oct 2026" for a business date. */
export function mediumDate(day: string, locale: Locale): string {
  const [y, m, d] = day.split("-").map(Number);
  return new Intl.DateTimeFormat(INTL_LOCALE[locale], { dateStyle: "medium" }).format(new Date(y, m - 1, d));
}

/** "14:05" (or "2:05 PM") in the reader's own time, for when something was written. */
export function clock(iso: string, locale: Locale): string {
  const at = new Date(iso);
  return Number.isNaN(at.getTime()) ? iso.slice(11, 16) : new Intl.DateTimeFormat(INTL_LOCALE[locale], { timeStyle: "short" }).format(at);
}

/** "24 oct, 03:00" for an import time. */
export function stamp(iso: string, locale: Locale): string {
  return new Intl.DateTimeFormat(INTL_LOCALE[locale], {
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(new Date(iso));
}

/** "up", "down" or "flat" for a change. */
export const trend = (v: number | null): "up" | "down" | "flat" => (v == null || v === 0 ? "flat" : v > 0 ? "up" : "down");

export type KpiTile = {
  key: string;
  label: string;
  value: string;
  sub: string | null;
  tone: "up" | "down" | "flat";
  series?: (number | null)[];
  ask: string; // the question it opens
  wide?: boolean; // two columns on tablets and up, last on phones (so the rest pair up)
};

/** The seven key figures of the home screen, as they're written on the website and in the app. */
export function kpiTiles(hotel: HotelOverview, t: Messages, locale: Locale): KpiTile[] {
  const year = Number(hotel.today.slice(0, 4)) - 1;
  const vs = (s: string | null) => (s ? t.vsYear(s, year) : null);
  const m = (v: number | null) => money(v, hotel.currency, locale);
  const h = hotel.name;
  const p = t.periodShort[hotel.period.key];
  return [
    {
      key: "occupancy", label: t.kpiOccupancyToday, value: pct(hotel.occupancy_today, locale),
      sub: vs(pp(hotel.occupancy_today_change_pp, locale)), tone: trend(hotel.occupancy_today_change_pp),
      series: hotel.series.occupancy, ask: t.kpiAsk.occupancy(h),
    },
    {
      key: "moves", label: t.kpiMoves, value: `${hotel.arrivals_today ?? "–"} · ${hotel.departures_today ?? "–"}`,
      sub: t.kpiMovesSub, tone: "flat", ask: t.kpiAsk.moves(h),
    },
    {
      key: "adr", label: t.kpiAdr(p), value: m(hotel.adr_period), sub: vs(change(hotel.adr_period_change, locale)),
      tone: trend(hotel.adr_period_change), series: hotel.series.adr, ask: t.kpiAsk.adr(h, p),
    },
    {
      key: "revpar", label: t.kpiRevpar(p), value: m(hotel.revpar_period), sub: vs(change(hotel.revpar_period_change, locale)),
      tone: trend(hotel.revpar_period_change), series: hotel.series.revpar, ask: t.kpiAsk.revpar(h, p),
    },
    {
      key: "revenue", label: t.kpiRevenue(p), value: m(hotel.revenue_period), sub: vs(change(hotel.revenue_period_change, locale)),
      tone: trend(hotel.revenue_period_change), series: hotel.series.revenue_period, ask: t.kpiAsk.revenue(h, p),
    },
    {
      key: "gross", label: t.kpiGrossRevenue(p), value: m(hotel.gross_revenue_period), sub: vs(change(hotel.gross_revenue_period_change, locale)),
      tone: trend(hotel.gross_revenue_period_change), series: hotel.series.gross_revenue_period, ask: t.kpiAsk.gross(h, p), wide: true,
    },
    {
      key: "next30", label: t.kpiNext30, value: pct(hotel.occupancy_next_30, locale), sub: t.kpiOnBooks(money(hotel.revenue_next_30, hotel.currency, locale, 100_000)),
      tone: "flat", series: hotel.series.occupancy_next_30, ask: t.kpiAsk.next30(h),
    },
  ];
}

/** An alert's figure, written the way its text takes it. */
export const alertValue = (alert: HotelOverview["alerts"][number], locale: Locale): string =>
  (alert.key === "occupancy_today" ? pp : alert.key === "next_30" ? pct : change)(alert.value, locale) ?? "";
