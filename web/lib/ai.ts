// The assistant's Claude settings, as the agent's /api/admin/ai API returns them.

export type AiSettings = {
  model: string;
  effort: string; // Anthropic's own name (low … max), shown as it is in every language
  // What the server's .env says, used until an administrator changes it here.
  default_model: string;
  default_effort: string;
  models: string[];
  efforts: string[];
  key_source: "saved" | "env" | "none";
  key_hint: string | null; // masked, e.g. sk-ant-••••••••wxyz
  key_unreadable: boolean; // saved here, but FNS_SECRET_KEY has changed since
  env_key: boolean;
  can_save_key: boolean; // FNS_SECRET_KEY is set
};

/** "claude-opus-5-6" → "Opus 5.6"; other IDs are shown as they are. */
export function modelName(id: string): string {
  const m = /^claude-([a-z]+)-(\d{1,2})(?:-(\d{1,2}))?$/.exec(id);
  return m ? `${m[1][0].toUpperCase()}${m[1].slice(1)} ${m[2]}${m[3] ? `.${m[3]}` : ""}` : id;
}

/** What a test request got: `ok` is false when Claude couldn't answer, with why in `error`. */
export type AiTest = {
  ok: boolean;
  model: string; // the one asked for
  answered_by: string | null; // the one Anthropic's answer names
  effort: string;
  request: string;
  reply: string;
  error: string | null;
  seconds: number;
  tokens: number;
  cost: number | null;
};

/** A line of the log of calls to Claude: one question, with everything its requests used. */
export type ApiCall = {
  id: number;
  kind: string; // chat, task, recommendations, test or check
  user: string | null;
  hotel: string | null; // null: no hotel was picked
  request: string; // the start of it in the list, all of it when the call is opened
  failed: boolean;
  error: string; // why there's no complete answer, or ""
  reply: string;
  started: string;
  finished: string;
  seconds: number;
  tokens: number;
  usage: Record<(typeof TOKEN_KINDS)[number], number>;
  cost: number | null; // US dollars, estimated; null when the model's price isn't known
  model: string;
  effort: string;
  requests: number;
};
export const TOKEN_KINDS = ["input_tokens", "output_tokens", "cache_creation_input_tokens", "cache_read_input_tokens"] as const;

export type ApiCallsPage = {
  calls: ApiCall[];
  total: number; // of all the calls that match, like `cost`
  cost: number;
  users: string[];
  hotels: string[];
  models: string[];
  efforts: string[];
};

export const CALL_COLUMNS = ["user", "hotel", "request", "failed", "reply", "model", "started", "finished", "seconds", "tokens", "cost"] as const;
export type CallColumn = (typeof CALL_COLUMNS)[number];
/** The columns whose first click sorts A to Z; the others start with the latest or the largest. */
const TEXT_COLUMNS: readonly CallColumn[] = ["user", "hotel", "request", "reply", "model"];

export const NO_HOTEL = "-"; // the hotel filter's choice for calls without a hotel picked
export const NO_FILTERS = {
  user: "", hotel: "", request: "", reply: "", failed: "", model: "", effort: "",
  started_from: "", started_to: "", finished_from: "", finished_to: "",
  seconds_min: "", seconds_max: "", tokens_min: "", tokens_max: "", cost_min: "", cost_max: "",
};
export type CallFilters = typeof NO_FILTERS;
export type CallsView = { filters: CallFilters; sort: CallColumn; desc: boolean; page: number; size: number };

/** The view after a click on a column's header: sorted by it, or the other way round. */
export function sortBy(view: CallsView, column: CallColumn): CallsView {
  return { ...view, page: 1, sort: column, desc: view.sort === column ? !view.desc : !TEXT_COLUMNS.includes(column) };
}

/** The start of an answer without its Markdown marks, for the list. */
export const plain = (markdown: string) => markdown.replace(/\*\*|`|^#{1,6} /gm, "");

/** The column a filter is for: some have two, and the model's also has the effort. */
const columnOf = (filter: string) => filter.replace(/_(from|to|min|max)$/, "").replace("effort", "model");

/** The columns that are filtered. */
export function filteredColumns(filters: CallFilters): Set<string> {
  return new Set(Object.entries(filters).filter(([, value]) => value.trim()).map(([name]) => columnOf(name)));
}

/** The filters without a column's. */
export const clearColumn = (filters: CallFilters, column: CallColumn): CallFilters =>
  Object.fromEntries(Object.entries(filters).map(([name, value]) => [name, columnOf(name) === column ? "" : value])) as CallFilters;

/** The log's query string. Dates and times are the browser's local ones, up to the end of the minute picked. */
export function callsQuery({ filters, sort, desc, page, size }: CallsView): string {
  const p = new URLSearchParams({ sort, desc: String(desc), page: String(page), size: String(size) });
  for (const [name, raw] of Object.entries(filters)) {
    const value = raw.trim();
    if (!value) continue;
    if (name === "hotel") p.set(name, value === NO_HOTEL ? "" : value);
    else if (/_(from|to)$/.test(name)) {
      const at = new Date(value);
      if (Number.isNaN(at.getTime())) continue;
      if (name.endsWith("_to")) at.setMinutes(at.getMinutes() + 1);
      p.set(name, at.toISOString());
    } else p.set(name, value);
  }
  return `?${p.toString()}`;
}
