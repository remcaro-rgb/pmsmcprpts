"use client";

import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import {
  CALL_COLUMNS, callsQuery, clearColumn, filteredColumns, modelName, NO_FILTERS, NO_HOTEL, plain, sortBy, TOKEN_KINDS,
  type ApiCall, type ApiCallsPage, type CallColumn, type CallFilters, type CallsView,
} from "@/lib/ai";
import { pageCount } from "@/lib/grid";
import { formatNumber, INTL_LOCALE, type Locale } from "@/lib/i18n";
import { ColumnHead, gridBox, gridButton as button, gridField as field, gridHead, GridPages, Labelled, SortMenu } from "./Grid";
import { useI18n } from "./I18n";
import { Icon } from "./Icons";

const muted = "text-stone-600 dark:text-stone-400";
const NUMBERS: readonly CallColumn[] = ["seconds", "tokens", "cost"];

/** Four decimals, since most calls cost a few cents or less. */
export const usd = (n: number, locale: Locale) =>
  new Intl.NumberFormat(INTL_LOCALE[locale], { style: "currency", currency: "USD", minimumFractionDigits: 4, maximumFractionDigits: 4 }).format(n);

export const secs = (n: number, locale: Locale) =>
  new Intl.NumberFormat(INTL_LOCALE[locale], { minimumFractionDigits: 1, maximumFractionDigits: 1 }).format(n);

/** The log of calls to Claude: a page at a time, sorted and filtered by any column. `version` changes
 * when there is something new to show. */
export default function ApiCalls({ version }: { version: number }) {
  const { t, locale } = useI18n();
  const [view, setView] = useState<CallsView>({ filters: NO_FILTERS, sort: "started", desc: true, page: 1, size: 25 });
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
      const last = pageCount(data.total, view.size);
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

  const filtered = filteredColumns(view.filters);
  const count = filtered.size;
  const order = view.desc ? t.gridDescending : t.gridAscending;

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
        {count > 0 && <button type="button" className={button} onClick={() => go({ filters: NO_FILTERS })}>{t.gridClear}</button>}
        <button type="button" className={button} disabled={busy} onClick={() => setAgain((n) => n + 1)}>{t.callsRefresh}</button>
        <p role="status" className={`ml-auto tabular-nums max-md:ml-0 max-md:w-full ${muted}`}>
          {page && t.callsTotal(page.total, formatNumber(page.total, locale), usd(page.cost, locale))}
          {page && <span className="sr-only"> {t.gridSorted(t.callsColumns[view.sort], order)}</span>}
        </p>
        <SortMenu columns={CALL_COLUMNS} labels={t.callsColumns} sort={view.sort} desc={view.desc} onSort={(c) => go({ sort: c })} onReverse={() => go({ desc: !view.desc })} />
      </div>

      <div id={`${id}-filters`} hidden={!filtering}>
        {filtering && <Filters filters={view.filters} page={page} onChange={filter} />}
      </div>

      {failed && <p role="alert" className="mt-4 text-red-700 dark:text-red-300">{t.callsError}</p>}
      {!page && !failed && <p className={`mt-4 ${muted}`}>{t.loading}</p>}

      {page && (
        <>
          <div
            role="region"
            aria-labelledby={`${id}-title`}
            tabIndex={0}
            className={`relative mt-3 transition-opacity focus-visible:outline-2 focus-visible:outline-accent max-md:overflow-visible max-md:rounded-none max-md:border-0 ${gridBox} ${busy ? "opacity-60" : ""}`}
          >
            {/* On phones the table is laid out as cards; the roles keep it a table for screen readers. */}
            <table role="table" aria-labelledby={`${id}-title`} className="w-full text-left max-md:block md:min-w-[72rem]">
              <thead role="rowgroup" className={`max-md:sr-only ${gridHead}`}>
                <tr role="row">
                  {CALL_COLUMNS.map((c) => (
                    <ColumnHead
                      key={c}
                      label={t.callsColumns[c]}
                      sorted={view.sort !== c ? null : view.desc ? "descending" : "ascending"}
                      onSort={() => sort(c)}
                      filtered={filtered.has(c)}
                      onClear={() => go({ filters: clearColumn(view.filters, c) })}
                      right={NUMBERS.includes(c)}
                    >
                      <ColumnFilter column={c} filters={view.filters} page={page} onChange={filter} />
                    </ColumnHead>
                  ))}
                  <th role="columnheader" scope="col" className="w-10"><span className="sr-only">{t.gridDetails}</span></th>
                </tr>
              </thead>
              <tbody role="rowgroup" className="max-md:block">
                {page.calls.map((call) => (
                  <Line key={call.id} call={call} open={open === call.id} onToggle={() => setOpen(open === call.id ? null : call.id)} />
                ))}
                {page.total === 0 && (
                  <tr role="row" className="max-md:block">
                    <td role="cell" colSpan={CALL_COLUMNS.length + 1} className={`px-3 py-6 text-center max-md:block ${muted}`}>{count ? t.callsNoMatch : t.callsEmpty}</td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>

          <GridPages label={t.gridPages} page={view.page} pages={pageCount(page.total, view.size)} size={view.size} onPage={(n) => go({ page: n })} onSize={(size) => go({ size })} />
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

type FilterProps = { filters: CallFilters; page: ApiCallsPage | null; onChange: (name: keyof CallFilters, value: string) => void };

/** A filter for each column, together. */
function Filters(props: FilterProps) {
  return (
    <div className="mt-3 grid gap-x-3 gap-y-4 rounded-xl border border-stone-200 p-4 sm:grid-cols-2 lg:grid-cols-4 xl:grid-cols-6 dark:border-stone-800">
      {CALL_COLUMNS.map((c) =>
        c === "started" || c === "finished" || NUMBERS.includes(c) ? (
          <div key={c} className={`grid gap-x-3 gap-y-4 sm:col-span-2 ${NUMBERS.includes(c) ? "grid-cols-2" : "sm:grid-cols-2"}`}>
            <ColumnFilter column={c} {...props} />
          </div>
        ) : (
          <ColumnFilter key={c} column={c} {...props} />
        ),
      )}
    </div>
  );
}

/** The fields that filter a column: here, among all of them, or under its header. */
function ColumnFilter({ column, filters, page, onChange }: FilterProps & { column: CallColumn }) {
  const { t } = useI18n();
  const label = t.callsColumns[column];
  const props = (name: keyof CallFilters) => ({
    value: filters[name],
    onChange: (e: { target: { value: string } }) => onChange(name, e.target.value),
    className: field,
  });
  const choice = (text: string, name: keyof CallFilters, options: [value: string, name: string][] = []) => (
    <Labelled text={text}>
      <select {...props(name)}>
        <option value="">{t.gridAny}</option>
        {options.map(([value, words]) => <option key={value} value={value}>{words}</option>)}
      </select>
    </Labelled>
  );
  switch (column) {
    case "user":
      return choice(label, column, page?.users.map((u) => [u, u]));
    case "hotel":
      return choice(label, column, [[NO_HOTEL, t.allHotels], ...(page?.hotels ?? []).map((h): [string, string] => [h, h])]);
    case "failed":
      return choice(label, column, [["true", t.callsYes], ["false", t.callsNo]]);
    case "model":
      return (
        <>
          {choice(t.aiModel, "model", page?.models.map((m) => [m, modelName(m)]))}
          {choice(t.aiEffort, "effort", page?.efforts.map((e) => [e, e]))}
        </>
      );
    case "request":
    case "reply":
      return <Labelled text={label}><input type="search" maxLength={200} placeholder={t.gridContains} {...props(column)} /></Labelled>;
    case "started":
    case "finished":
      return (
        <>
          <Labelled text={t.gridFrom(label)}><input type="datetime-local" max={filters[`${column}_to`] || undefined} {...props(`${column}_from`)} /></Labelled>
          <Labelled text={t.gridTo(label)}><input type="datetime-local" min={filters[`${column}_from`] || undefined} {...props(`${column}_to`)} /></Labelled>
        </>
      );
    default: {
      const name = column === "cost" ? `${label} (US$)` : label;
      return (
        <>
          <Labelled text={t.gridMin(name)}><input type="number" inputMode="decimal" min={0} step="any" {...props(`${column}_min`)} /></Labelled>
          <Labelled text={t.gridMax(name)}><input type="number" inputMode="decimal" min={0} step="any" {...props(`${column}_max`)} /></Labelled>
        </>
      );
    }
  }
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
            className={`max-md:grid max-md:grid-cols-[8.5rem_1fr] max-md:gap-2 max-md:py-1 max-md:before:text-stone-600 max-md:before:content-[attr(data-label)] md:px-2 md:py-2 md:first:pl-3 dark:max-md:before:text-stone-400 ${NUMBERS.includes(c) ? "tabular-nums md:whitespace-nowrap md:text-right" : ""} ${width[c] ?? ""}`}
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
            title={t.gridDetails}
            className="flex items-center justify-center gap-1 rounded-lg hover:bg-stone-100 max-md:w-full max-md:border max-md:border-stone-200 max-md:py-2.5 md:size-9 dark:border-stone-700 dark:hover:bg-stone-800"
          >
            <span className="md:sr-only">{t.gridDetails}</span>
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
