"use client";

import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import {
  CALL_COLUMNS, callsQuery, filterCount, modelName, NO_FILTERS, NO_HOTEL, plain, sortBy, TOKEN_KINDS,
  type ApiCall, type ApiCallsPage, type CallColumn, type CallFilters, type CallsView,
} from "@/lib/ai";
import { formatNumber, INTL_LOCALE, type Locale } from "@/lib/i18n";
import { useI18n } from "./I18n";
import { Icon } from "./Icons";

const field =
  "mt-1 w-full min-w-0 rounded-lg border border-stone-300 bg-white px-3 py-1.5 text-sm focus:border-accent max-md:py-2.5 dark:border-stone-700 dark:bg-stone-900";
const button =
  "rounded-lg border border-stone-200 px-3 py-1.5 text-sm hover:bg-stone-100 disabled:opacity-50 disabled:hover:bg-transparent max-md:py-2.5 dark:border-stone-700 dark:hover:bg-stone-900";
const muted = "text-stone-600 dark:text-stone-400";
const NUMBERS: readonly CallColumn[] = ["seconds", "tokens", "cost"];
const SIZES = [25, 50, 100];

/** Four decimals, since most calls cost a few cents or less. */
export const usd = (n: number, locale: Locale) =>
  new Intl.NumberFormat(INTL_LOCALE[locale], { style: "currency", currency: "USD", minimumFractionDigits: 4, maximumFractionDigits: 4 }).format(n);

export const secs = (n: number, locale: Locale) =>
  new Intl.NumberFormat(INTL_LOCALE[locale], { minimumFractionDigits: 1, maximumFractionDigits: 1 }).format(n);

/** The log of calls to Claude: a page at a time, sorted and filtered by any column. `version` changes
 * when there is something new to show. */
export default function ApiCalls({ version }: { version: number }) {
  const { t, locale } = useI18n();
  const [view, setView] = useState<CallsView>({ filters: NO_FILTERS, sort: "started", desc: true, page: 1, size: SIZES[0] });
  const [page, setPage] = useState<ApiCallsPage | null>(null);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(true);
  const [again, setAgain] = useState(0);
  const [filtering, setFiltering] = useState(false);
  const [open, setOpen] = useState<number | null>(null);
  const typed = useRef(false); // a filter changed: wait for a pause in the typing
  const id = useId();

  useEffect(() => {
    const stop = new AbortController();
    const timer = setTimeout(async () => {
      setBusy(true);
      const data = await get<ApiCallsPage>(`calls${callsQuery(view)}`, stop.signal);
      if (stop.signal.aborted) return; // a newer view replaced this one
      setBusy(false);
      setFailed(!data);
      if (!data) return;
      const last = Math.max(1, Math.ceil(data.total / view.size));
      if (view.page > last) setView((v) => ({ ...v, page: last }));
      else setPage(data);
    }, typed.current ? 350 : 0);
    typed.current = false;
    return () => {
      clearTimeout(timer);
      stop.abort();
    };
  }, [view, version, again]);

  const go = (next: Partial<CallsView>) => {
    setOpen(null);
    setView((v) => ({ ...v, page: 1, ...next }));
  };
  const filter = (name: keyof CallFilters, value: string) => {
    typed.current = true;
    go({ filters: { ...view.filters, [name]: value } });
  };
  const sort = (column: CallColumn) => {
    setOpen(null);
    setView((v) => sortBy(v, column));
  };

  const count = filterCount(view.filters);
  const pages = page ? Math.max(1, Math.ceil(page.total / view.size)) : 1;
  const order = view.desc ? t.callsDescending : t.callsAscending;

  return (
    // Wider than the page's other sections where the window has room: ten columns.
    <section
      aria-labelledby={`${id}-title`}
      data-testid="api-calls"
      className="mx-[min(0px,calc(50%-min(48vw,46rem)))] mt-10 border-t border-stone-200 pt-6 text-sm dark:border-stone-800"
    >
      <h2 id={`${id}-title`} className="text-base font-semibold">{t.callsTitle}</h2>
      <p className={`mt-1 max-w-3xl ${muted}`}>{t.callsIntro}</p>

      <div className="mt-4 flex flex-wrap items-center gap-2">
        <button type="button" className={button} aria-expanded={filtering} aria-controls={`${id}-filters`} onClick={() => setFiltering(!filtering)}>
          {t.callsFilters(count)}
        </button>
        {count > 0 && <button type="button" className={button} onClick={() => go({ filters: NO_FILTERS })}>{t.callsClear}</button>}
        <button type="button" className={button} disabled={busy} onClick={() => setAgain((n) => n + 1)}>{t.callsRefresh}</button>
        <p role="status" className={`ml-auto tabular-nums max-md:ml-0 max-md:w-full ${muted}`}>
          {page && t.callsTotal(page.total, formatNumber(page.total, locale), usd(page.cost, locale))}
          {page && <span className="sr-only"> {t.callsSorted(t.callsColumns[view.sort], order)}</span>}
        </p>
        {/* The headers that sort aren't on phones, where each call is a card. */}
        <div className="flex w-full items-end gap-2 md:hidden">
          <label className="min-w-0 flex-1">
            <span className="font-medium">{t.callsSort}</span>
            <select value={view.sort} onChange={(e) => go({ sort: e.target.value as CallColumn })} className={field}>
              {CALL_COLUMNS.map((c) => <option key={c} value={c}>{t.callsColumns[c]}</option>)}
            </select>
          </label>
          <button type="button" className={`${button} flex items-center gap-1`} aria-label={`${t.callsReverse} (${order})`} onClick={() => go({ desc: !view.desc })}>
            <Icon name="chevron" className={`size-4 ${view.desc ? "rotate-90" : "-rotate-90"}`} />
            {order}
          </button>
        </div>
      </div>

      <div id={`${id}-filters`} hidden={!filtering}>
        {filtering && <Filters filters={view.filters} page={page} onChange={filter} />}
      </div>

      {failed && <p role="alert" className="mt-4 text-red-700 dark:text-red-300">{t.callsError}</p>}
      {!page && !failed && <p className={`mt-4 ${muted}`}>{t.loading}</p>}
      {page?.total === 0 && <p className={`mt-4 ${muted}`}>{count ? t.callsNoMatch : t.callsEmpty}</p>}

      {page && page.total > 0 && (
        <>
          <div
            role="region"
            aria-labelledby={`${id}-title`}
            tabIndex={0}
            className={`relative mt-3 transition-opacity focus-visible:outline-2 focus-visible:outline-accent md:overflow-x-auto md:rounded-xl md:border md:border-stone-200 md:dark:border-stone-800 ${busy ? "opacity-60" : ""}`}
          >
            {/* On phones the table is laid out as cards; the roles keep it a table for screen readers. */}
            <table role="table" aria-labelledby={`${id}-title`} className="w-full text-left max-md:block md:min-w-[66rem]">
              <thead role="rowgroup" className="bg-stone-50 max-md:sr-only dark:bg-stone-900/50">
                <tr role="row">
                  {CALL_COLUMNS.map((c) => (
                    <th
                      key={c}
                      role="columnheader"
                      scope="col"
                      aria-sort={view.sort === c ? (view.desc ? "descending" : "ascending") : undefined}
                      className={`py-1 align-bottom font-medium ${NUMBERS.includes(c) ? "text-right" : ""}`}
                    >
                      <button
                        type="button"
                        onClick={() => sort(c)}
                        className={`group inline-flex items-center gap-1 rounded-md px-2 py-1.5 hover:bg-stone-200/70 dark:hover:bg-stone-800 ${NUMBERS.includes(c) ? "flex-row-reverse text-right" : "text-left"}`}
                      >
                        {t.callsColumns[c]}
                        <Icon
                          name="chevron"
                          className={`size-3 ${view.sort !== c ? "rotate-90 opacity-0 group-hover:opacity-40" : view.desc ? "rotate-90" : "-rotate-90"}`}
                        />
                      </button>
                    </th>
                  ))}
                  <th role="columnheader" scope="col" className="w-10"><span className="sr-only">{t.callsOpen}</span></th>
                </tr>
              </thead>
              <tbody role="rowgroup" className="max-md:block">
                {page.calls.map((call) => (
                  <Line key={call.id} call={call} open={open === call.id} onToggle={() => setOpen(open === call.id ? null : call.id)} />
                ))}
              </tbody>
            </table>
          </div>

          <nav aria-label={t.callsPages} className="mt-3 flex flex-wrap items-center gap-2">
            <button type="button" className={button} disabled={view.page <= 1} onClick={() => go({ page: view.page - 1 })}>{t.callsPrevious}</button>
            <span className="px-1 tabular-nums">{t.callsPageOf(formatNumber(view.page, locale), formatNumber(pages, locale))}</span>
            <button type="button" className={button} disabled={view.page >= pages} onClick={() => go({ page: view.page + 1 })}>{t.callsNext}</button>
            <label className="ml-auto flex items-center gap-2">
              <span className={`whitespace-nowrap ${muted}`}>{t.callsPerPage}</span>
              <select value={view.size} onChange={(e) => go({ size: Number(e.target.value) })} className={`${field} mt-0 w-auto`}>
                {SIZES.map((n) => <option key={n}>{n}</option>)}
              </select>
            </label>
          </nav>
        </>
      )}
    </section>
  );
}

/** Reads the log; null when it can't. */
async function get<T>(path: string, signal?: AbortSignal): Promise<T | null> {
  try {
    const r = await fetch(`/api/admin/ai/${path}`, { signal });
    return r.ok ? await r.json() : null;
  } catch {
    return null;
  }
}

/** A filter for each column. */
function Filters({ filters, page, onChange }: { filters: CallFilters; page: ApiCallsPage | null; onChange: (name: keyof CallFilters, value: string) => void }) {
  const { t } = useI18n();
  const names = t.callsColumns;
  const props = (name: keyof CallFilters) => ({
    value: filters[name],
    onChange: (e: { target: { value: string } }) => onChange(name, e.target.value),
    className: field,
  });
  const range = (column: "started" | "finished") => (
    <div className="grid gap-x-3 gap-y-4 sm:col-span-2 sm:grid-cols-2">
      <Labelled text={t.callsFrom(names[column])}><input type="datetime-local" max={filters[`${column}_to`] || undefined} {...props(`${column}_from`)} /></Labelled>
      <Labelled text={t.callsTo(names[column])}><input type="datetime-local" min={filters[`${column}_from`] || undefined} {...props(`${column}_to`)} /></Labelled>
    </div>
  );
  const between = (column: "seconds" | "tokens" | "cost", unit = "") => (
    <div className="grid grid-cols-2 gap-x-3 sm:col-span-2">
      <Labelled text={t.callsMin(names[column] + unit)}><input type="number" inputMode="decimal" min={0} step="any" {...props(`${column}_min`)} /></Labelled>
      <Labelled text={t.callsMax(names[column] + unit)}><input type="number" inputMode="decimal" min={0} step="any" {...props(`${column}_max`)} /></Labelled>
    </div>
  );
  return (
    <div className="mt-3 grid gap-x-3 gap-y-4 rounded-xl border border-stone-200 p-4 sm:grid-cols-2 lg:grid-cols-4 xl:grid-cols-6 dark:border-stone-800">
      <Labelled text={names.user}>
        <select {...props("user")}>
          <option value="">{t.callsAny}</option>
          {page?.users.map((u) => <option key={u}>{u}</option>)}
        </select>
      </Labelled>
      <Labelled text={names.hotel}>
        <select {...props("hotel")}>
          <option value="">{t.callsAny}</option>
          <option value={NO_HOTEL}>{t.allHotels}</option>
          {page?.hotels.map((h) => <option key={h}>{h}</option>)}
        </select>
      </Labelled>
      <Labelled text={names.failed}>
        <select {...props("failed")}>
          <option value="">{t.callsAny}</option>
          <option value="true">{t.callsYes}</option>
          <option value="false">{t.callsNo}</option>
        </select>
      </Labelled>
      <Labelled text={names.request}><input type="search" maxLength={200} placeholder={t.callsContains} {...props("request")} /></Labelled>
      <Labelled text={names.reply}><input type="search" maxLength={200} placeholder={t.callsContains} {...props("reply")} /></Labelled>
      <Labelled text={t.aiModel}>
        <select {...props("model")}>
          <option value="">{t.callsAny}</option>
          {page?.models.map((m) => <option key={m} value={m}>{modelName(m)}</option>)}
        </select>
      </Labelled>
      <Labelled text={t.aiEffort}>
        <select {...props("effort")}>
          <option value="">{t.callsAny}</option>
          {page?.efforts.map((e) => <option key={e}>{e}</option>)}
        </select>
      </Labelled>
      {range("started")}
      {range("finished")}
      {between("seconds")}
      {between("tokens")}
      {between("cost", " (US$)")}
    </div>
  );
}

function Labelled({ text, children }: { text: string; children: ReactNode }) {
  return (
    <label className="block min-w-0">
      <span className="font-medium">{text}</span>
      {children}
    </label>
  );
}

function Line({ call, open, onToggle }: { call: ApiCall; open: boolean; onToggle: () => void }) {
  const { t, locale } = useI18n();
  const id = useId();
  const part = (iso: string, options: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat(INTL_LOCALE[locale], options).format(new Date(iso));
  const when = (iso: string) => (
    <time dateTime={iso} className="whitespace-nowrap">
      {part(iso, { dateStyle: "short" })} <span className="md:block">{part(iso, { timeStyle: "medium" })}</span>
    </time>
  );
  const account = call.user?.split("@")[0] ?? "";
  const cells: Record<CallColumn, ReactNode> = {
    user: <span className="break-words">{call.user ? <>{account}<wbr />{call.user.slice(account.length)}</> : "—"}</span>,
    hotel: call.hotel ?? t.allHotels,
    request: (
      <>
        {call.kind !== "chat" && <span className={`block text-xs font-medium ${muted}`}>{t.callsKinds[call.kind] ?? call.kind}</span>}
        <span className="line-clamp-2 wrap-anywhere">{call.request}</span>
      </>
    ),
    failed: call.failed
      ? <span className="rounded-full bg-red-100 px-2 py-0.5 text-xs font-medium text-red-800 dark:bg-red-950 dark:text-red-200">{t.callsYes}</span>
      : t.callsNo,
    reply: <span className={`line-clamp-2 wrap-anywhere ${call.failed ? "text-red-800 dark:text-red-300" : ""}`}>{call.error || plain(call.reply)}</span>,
    model: (
      <>
        <span className="wrap-anywhere">{modelName(call.model)}</span> <span className={`md:block ${muted}`}>{call.effort}</span>
      </>
    ),
    started: when(call.started),
    finished: when(call.finished),
    seconds: secs(call.seconds, locale),
    tokens: formatNumber(call.tokens, locale),
    cost: call.cost === null ? <span title={t.callsNoPrice}>—</span> : usd(call.cost, locale),
  };
  const width: Partial<Record<CallColumn, string>> = {
    user: "md:max-w-48", hotel: "md:min-w-24", request: "md:min-w-40 md:max-w-80", reply: "md:min-w-40 md:max-w-96",
  };
  return (
    <>
      <tr
        role="row"
        data-testid="api-call"
        className={`align-top max-md:mt-3 max-md:block max-md:rounded-xl max-md:border max-md:border-stone-200 max-md:p-3 md:border-t md:border-stone-200 dark:border-stone-800 ${open ? "max-md:rounded-b-none max-md:border-b-0" : ""}`}
      >
        {CALL_COLUMNS.map((c) => (
          <td
            key={c}
            role="cell"
            data-label={t.callsColumns[c]}
            className={`max-md:grid max-md:grid-cols-[8.5rem_1fr] max-md:gap-2 max-md:py-1 max-md:before:text-stone-600 max-md:before:content-[attr(data-label)] md:px-2 md:py-2 dark:max-md:before:text-stone-400 ${NUMBERS.includes(c) ? "tabular-nums md:whitespace-nowrap md:text-right" : ""} ${width[c] ?? ""}`}
          >
            <div className="min-w-0">{cells[c]}</div>
          </td>
        ))}
        <td role="cell" className="max-md:block max-md:pt-2 md:pr-1 md:py-1">
          <button
            type="button"
            onClick={onToggle}
            aria-expanded={open}
            aria-controls={`${id}-more`}
            title={t.callsOpen}
            className="flex items-center justify-center gap-1 rounded-lg hover:bg-stone-100 max-md:w-full max-md:border max-md:border-stone-200 max-md:py-2.5 md:size-9 dark:border-stone-700 dark:hover:bg-stone-800"
          >
            <span className="md:sr-only">{t.callsOpen}</span>
            <Icon name="chevron" className={`size-4 ${open ? "-rotate-90" : "rotate-90"}`} />
          </button>
        </td>
      </tr>
      {open && (
        <tr role="row" id={`${id}-more`} className="max-md:block max-md:rounded-b-xl max-md:border max-md:border-t-0 max-md:border-stone-200 dark:border-stone-800">
          <td role="cell" colSpan={CALL_COLUMNS.length + 1} className="p-3 max-md:block md:pt-0">
            <Detail call={call} />
          </td>
        </tr>
      )}
    </>
  );
}

/** The whole question and answer, and what Anthropic was asked for. */
function Detail({ call }: { call: ApiCall }) {
  const { t, locale } = useI18n();
  const [whole, setWhole] = useState<ApiCall | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const stop = new AbortController();
    get<ApiCall>(`calls/${call.id}`, stop.signal).then((d) => {
      if (stop.signal.aborted) return;
      setWhole(d);
      setFailed(!d);
    });
    return () => stop.abort();
  }, [call.id]);

  if (failed) return <p role="alert" className="text-red-700 dark:text-red-300">{t.callsError}</p>;
  if (!whole) return <p className={muted}>{t.loading}</p>;
  const facts: [string, ReactNode][] = [
    [t.callsKind, t.callsKinds[whole.kind] ?? whole.kind],
    [t.aiModel, <>{modelName(whole.model)} <code className={`text-xs ${muted}`}>{whole.model}</code></>],
    [t.aiEffort, whole.effort],
    [t.callsRequests, formatNumber(whole.requests, locale)],
    ...TOKEN_KINDS.map((k): [string, ReactNode] => [`Tokens: ${t.callsTokens[k]}`, formatNumber(whole.usage[k], locale)]),
  ];
  const text = (title: string, words: string, tone = "") => (
    <div className="min-w-0">
      <h3 className="font-medium">{title}</h3>
      <div tabIndex={0} role="group" aria-label={title} className={`mt-1 max-h-80 overflow-y-auto whitespace-pre-wrap rounded-lg bg-white p-3 wrap-anywhere dark:bg-stone-950 ${tone}`}>{words}</div>
    </div>
  );
  return (
    <div data-testid="api-call-detail" className="space-y-4 rounded-lg bg-stone-100 p-4 dark:bg-stone-900">
      <dl className="grid grid-cols-2 gap-x-6 gap-y-3 md:grid-cols-4">
        {facts.map(([name, value]) => (
          <div key={name}>
            <dt className={`text-xs ${muted}`}>{name}</dt>
            <dd className="tabular-nums wrap-anywhere">{value}</dd>
          </div>
        ))}
      </dl>
      <div className="grid gap-4 lg:grid-cols-2">
        {text(t.callsColumns.request, whole.request)}
        <div className="min-w-0 space-y-4">
          {whole.error && text(t.callsColumns.failed, whole.error, "text-red-800 dark:text-red-300")}
          {(whole.reply || !whole.error) && text(t.callsColumns.reply, whole.reply || t.callsNoReply)}
        </div>
      </div>
    </div>
  );
}
