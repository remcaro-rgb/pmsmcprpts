// The Admin page's Imported days: what each FNS web service imported of every past day of a hotel, and
// asking for days to import, as the agent's /api/admin/fns/days and /imports return them.

import type { FnsProgress } from "./fns";

/** The web services asked for by dates, and where FNS has each. */
export const SERVICES = {
  revenue: "ventas/revenue",
  production_cc: "ventas/produccion_cc",
  production: "ventas/produccion",
  sales_reservations: "custom/ventas1",
  reservations: "reservas/listado",
  pos: "ventas/pos",
  pos_tickets: "ventas/produccion (gastro)",
  payments: "contabilidad/cobros",
  invoices: "contabilidad/facturacion",
  accounting_production: "contabilidad/produccion",
  exchange: "maestros/cambio",
} as const;
export type Service = keyof typeof SERVICES;

export const DAY_STATUSES = ["ok", "partial", "failed", "missing"] as const;
export type DayStatus = (typeof DAY_STATUSES)[number];

export type ImportedDay = {
  hotel: number; // its id in the FNS import
  code: string;
  name: string;
  day: string;
  status: DayStatus;
  services: Service[];
  pending: Service[]; // not imported
  last_at: string | null;
  calls: Partial<Record<Service, { ok_at: string | null; failed_at: string | null; error: string | null }>>;
};
export type DaysPage = { days: ImportedDay[]; counts: Record<DayStatus, number>; total: number };

export type ImportRequest = {
  id: number;
  code: string;
  name: string;
  days: number;
  first: string;
  last: string;
  replace: boolean;
  status: "queued" | "running" | "ok" | "partial" | "failed" | "cancelled";
  requested_by: string | null;
  requested_at: string;
  error: string | null;
  progress: FnsProgress | null;
};
export type ImportRequests = { requests: ImportRequest[]; going: number; service_silent: boolean }; // going: waiting or running, listed or not
export type Preview = Record<DayStatus | "days", number>;

export const DAY_COLUMNS = ["day", "hotel", "status", "pending"] as const;
export type DayColumn = (typeof DAY_COLUMNS)[number];
export type DayFilters = { from: string; to: string; hotel: string; statuses: readonly DayStatus[]; service: string };
export type DayView = { filters: DayFilters; sort: DayColumn; desc: boolean; page: number; size: number };

/** The view after a click on a column's header: sorted by it, or the other way round. */
export const sortDays = (view: DayView, column: DayColumn): DayView =>
  // The first click on any column but the hotel starts with the latest, the least imported.
  ({ ...view, page: 1, sort: column, desc: view.sort === column ? !view.desc : column !== "hotel" });

export function daysQuery({ filters: f, sort, desc, page, size }: DayView): string {
  const p = new URLSearchParams({ start: f.from, end: f.to, sort, desc: String(desc), page: String(page), size: String(size) });
  if (f.hotel) p.set("hotel", f.hotel);
  if (f.service) p.set("service", f.service);
  for (const s of f.statuses) p.append("status", s);
  return `?${p}`;
}

// --- choosing days: all as YYYY-MM-DD ---------------------------------------------------------------

export const MAX_DAYS = 366; // in one request
export type Range = { start: string; end: string };

const utc = (day: string) => Date.parse(`${day}T00:00:00Z`);
export const plusDays = (day: string, n: number) => new Date(utc(day) + n * 86_400_000).toISOString().slice(0, 10);
/** A date of the browser's clock. */
export const localDay = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
export const yesterday = () => plusDays(localDay(new Date()), -1);

/** The days of a month (YYYY-MM). */
export function monthRange(month: string): Range {
  const [year, m] = month.split("-").map(Number);
  return { start: `${month}-01`, end: new Date(Date.UTC(year!, m!, 0)).toISOString().slice(0, 10) };
}
export const plusMonths = (month: string, n: number) => {
  const [year, m] = month.split("-").map(Number);
  return new Date(Date.UTC(year!, m! - 1 + n, 1)).toISOString().slice(0, 7);
};
/** How many empty places go before a month's first day in weeks that start on Monday. */
export const monthOffset = (month: string) => (new Date(utc(`${month}-01`)).getUTCDay() + 6) % 7;

/** Separate days as ranges of consecutive ones. */
export function toRanges(days: readonly string[]): Range[] {
  const out: Range[] = [];
  for (const day of [...new Set(days)].sort()) {
    const last = out.at(-1);
    if (last && plusDays(last.end, 1) === day) last.end = day;
    else out.push({ start: day, end: day });
  }
  return out;
}

/** The ranges without the days after `last`, and none when a day isn't written whole or they're backwards. */
export const upTo = (ranges: readonly Range[], last: string): Range[] =>
  ranges.map((r) => ({ start: r.start, end: r.end > last ? last : r.end })).filter((r) => utc(r.start) <= utc(r.end));

export const countDays = (ranges: readonly Range[]) => ranges.reduce((n, r) => n + (utc(r.end) - utc(r.start)) / 86_400_000 + 1, 0);
