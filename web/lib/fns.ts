// Hotels imported from FNSrooms, as the agent's /api/admin/fns API returns them.

export type FnsProgress = {
  kind?: "days"; // importing days chosen by an administrator
  step?: string;
  steps_done?: number;
  steps_total?: number;
  method?: string;
  window?: string;
  calls?: number;
  planned?: number;
  rows?: number;
  failed?: number;
};

export type FnsRun = {
  id: number;
  started_at: string;
  finished_at: string | null;
  status: "running" | "ok" | "partial" | "failed";
  backfill: boolean;
  chosen_days?: boolean;
  calls: number;
  rows: number;
  failed_calls: number;
  errors: string[];
};

export type FnsHotel = {
  id: number;
  alojamiento_id: number;
  central_id: number | null;
  pms_id: number | null;
  zona: string | null;
  base_url: string | null; // null: the server's (FnsList.default_url)
  code: string;
  name: string;
  city: string;
  country: string;
  timezone: string;
  moneda_id: number | null;
  currency: string | null;
  sync_time: string; // HH:MM, hotel time
  backfill_days: number;
  enabled: boolean;
  fns_user: string | null;
  has_password: boolean;
  hotel_id: number | null;
  state: "running" | "queued" | "scheduled" | "paused";
  service_silent: boolean;
  current: { id: number; started_at: string; backfill: boolean; progress: FnsProgress } | null;
  last: FnsRun | null;
  history: { loaded: number; total: number; from: string | null };
  next_at: string | null;
};

export type FnsList = {
  hotels: FnsHotel[];
  default_account: boolean;
  can_save_passwords: boolean;
  default_url: string;
  history_steps: number;
};

/** How far a running import is, 0–100: API calls made of those planned (a range the API rejects is
 * read again in parts, so it stays below 100 until the import finishes). */
export function percent(p: FnsProgress | undefined): number {
  if (!p?.planned) return 0;
  return Math.max(1, Math.min(99, Math.round(((p.calls ?? 0) / p.planned) * 100)));
}

export const LOG_LEVELS = ["error", "warning", "info"] as const;
export type FnsLogLevel = (typeof LOG_LEVELS)[number];

export type FnsLogEntry = {
  id: number;
  at: string;
  level: FnsLogLevel;
  message: string;
  hotel_id: number | null;
  code: string | null;
  run_id: number | null;
  command?: string | null; // a single line's, with its output
  output?: string | null;
};

export type FnsLogPage = {
  entries: FnsLogEntry[];
  counts: Record<FnsLogLevel, number>; // of all the lines that match, whichever statuses are chosen
  total: number; // of the statuses chosen
};

export const LOG_COLUMNS = ["at", "hotel", "level", "message"] as const;
export type LogColumn = (typeof LOG_COLUMNS)[number];

export const NO_LOG_HOTEL = "0"; // the hotel filter's choice for the importer's own lines
export type LogFilters = {
  from: string; // local days, YYYY-MM-DD
  to: string;
  hotel: string;
  levels: readonly FnsLogLevel[];
  q: string; // in the line or its command
  message: string; // in the line
};
export type LogView = { filters: LogFilters; sort: LogColumn; desc: boolean; page: number; size: number };

/** The view after a click on a column's header: sorted by it, or the other way round. */
export function sortLog(view: LogView, column: LogColumn): LogView {
  // The first click on a date starts with the latest, and on a status with the failed ones.
  return { ...view, page: 1, sort: column, desc: view.sort === column ? !view.desc : column === "at" || column === "level" };
}

/** The filters each column has in its header. */
const LOG_FILTERS: Record<LogColumn, readonly (keyof LogFilters)[]> = { at: ["from", "to"], hotel: ["hotel"], level: ["levels"], message: ["message"] };

/** Whether a column is filtered by something other than what the log opens with. */
export const logFiltered = (filters: LogFilters, initial: LogFilters, column: LogColumn) =>
  LOG_FILTERS[column].some((name) => String(filters[name]) !== String(initial[name]));

/** The filters with a column's as the log opens with. */
export const clearLogColumn = (filters: LogFilters, initial: LogFilters, column: LogColumn): LogFilters =>
  ({ ...filters, ...Object.fromEntries(LOG_FILTERS[column].map((name) => [name, initial[name]])) });

/** The import log's query string: whole local days from..to. */
export function logQuery({ filters: f, sort, desc, page, size }: LogView): string {
  const p = new URLSearchParams({ sort, desc: String(desc), page: String(page), size: String(size) });
  const start = new Date(`${f.from}T00:00:00`);
  const end = new Date(`${f.to}T00:00:00`);
  end.setDate(end.getDate() + 1); // through the end of the last day
  if (!Number.isNaN(start.getTime())) p.set("since", start.toISOString());
  if (!Number.isNaN(end.getTime())) p.set("until", end.toISOString());
  if (f.hotel) p.set("hotel", f.hotel);
  for (const lv of f.levels) p.append("level", lv);
  if (f.q.trim()) p.set("q", f.q.trim());
  if (f.message.trim()) p.set("message", f.message.trim());
  return `?${p.toString()}`;
}
