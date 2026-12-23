"use client";

import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import {
  clearLogColumn, LOG_COLUMNS, LOG_LEVELS, logFiltered, logQuery, NO_LOG_HOTEL, sortLog,
  type FnsHotel, type FnsLogEntry, type FnsLogLevel, type FnsLogPage, type LogColumn, type LogFilters, type LogView,
} from "@/lib/fns";
import { pageCount } from "@/lib/grid";
import { formatNumber, INTL_LOCALE } from "@/lib/i18n";
import { ColumnHead, gridBox, gridButton as button, gridField as field, gridHead, GridPages, Labelled, SortMenu } from "./Grid";
import { useI18n } from "./I18n";
import { Icon } from "./Icons";

type Api = (path: string, method?: string, body?: unknown) => Promise<any>;

const muted = "text-stone-600 dark:text-stone-400";
const BADGE: Record<FnsLogLevel, string> = {
  error: "bg-red-100 text-red-800 dark:bg-red-950 dark:text-red-200",
  warning: "bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-200",
  info: "bg-stone-200 text-stone-700 dark:bg-stone-800 dark:text-stone-300",
};

const day = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

/** What the log opens with: everything of the last 7 days. */
function lastWeek(): LogFilters {
  const today = new Date();
  return {
    from: day(new Date(today.getFullYear(), today.getMonth(), today.getDate() - 6)), to: day(today),
    hotel: "", levels: LOG_LEVELS, q: "", message: "",
  };
}

/** The importer's log, newest first: a page at a time, sorted by any column, and filtered above the grid
 * or under a column's header (the same filter in both places). Open a line to see the API command that
 * made it and what FNS answered. */
export default function FnsLog({ api }: { api: Api }) {
  const { t, locale } = useI18n();
  const [initial] = useState(lastWeek);
  const [view, setView] = useState<LogView>({ filters: initial, sort: "at", desc: true, page: 1, size: 50 });
  const [hotels, setHotels] = useState<FnsHotel[]>([]);
  const [page, setPage] = useState<FnsLogPage | null>(null);
  const [busy, setBusy] = useState(false);
  const [again, setAgain] = useState(0);
  const [open, setOpen] = useState<number | null>(null);
  const [details, setDetails] = useState<Record<number, FnsLogEntry>>({});
  const typed = useRef(false); // a text changed: wait for a pause in the typing
  const { filters } = view;

  useEffect(() => {
    api("fns/hotels").then((d) => d && setHotels(d.hotels));
  }, [api]);

  useEffect(() => {
    let current = true;
    const timer = setTimeout(async () => {
      if (!view.filters.levels.length) {
        // No status chosen: nothing to show (the agent would read none as all).
        setPage((p) => p && { ...p, entries: [], total: 0 });
        setBusy(false);
        return;
      }
      setBusy(true);
      const data: FnsLogPage | null = await api(`fns/log${logQuery(view)}`);
      if (!current) return; // a newer view replaced this one
      setBusy(false);
      if (!data) return;
      const last = pageCount(data.total, view.size);
      if (view.page > last) setView((v) => ({ ...v, page: last }));
      else setPage(data);
    }, typed.current ? 400 : 0);
    typed.current = false;
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [api, view, again]);

  const go = (next: Partial<LogView>) => {
    setOpen(null);
    setView((v) => ({ ...v, page: 1, ...next }));
  };
  const filter = (next: Partial<LogFilters>) => {
    typed.current = "q" in next || "message" in next;
    go({ filters: { ...filters, ...next } });
  };
  const toggle = async (entry: number) => {
    setOpen((o) => (o === entry ? null : entry));
    if (!details[entry]) {
      const d = await api(`fns/log/${entry}`);
      if (d) setDetails((all) => ({ ...all, [entry]: d }));
    }
  };

  const when = (iso: string) =>
    new Intl.DateTimeFormat(INTL_LOCALE[locale], { dateStyle: "short", timeStyle: "medium" }).format(new Date(iso));
  const filtered = filters.q.trim() !== "" || LOG_COLUMNS.some((c) => logFiltered(filters, initial, c));

  // The same fields above the grid and under the headers.
  const from = <Labelled text={t.logFrom}><input type="date" value={filters.from} max={filters.to} onChange={(e) => e.target.value && filter({ from: e.target.value })} className={field} /></Labelled>;
  const to = <Labelled text={t.logTo}><input type="date" value={filters.to} min={filters.from} onChange={(e) => e.target.value && filter({ to: e.target.value })} className={field} /></Labelled>;
  const hotel = (
    <Labelled text={t.logHotel}>
      <select value={filters.hotel} onChange={(e) => filter({ hotel: e.target.value })} className={field}>
        <option value="">{t.allHotels}</option>
        <option value={NO_LOG_HOTEL}>{t.logService}</option>
        {hotels.filter((h) => h.hotel_id).map((h) => (
          <option key={h.id} value={h.hotel_id!}>{h.code} · {h.name}</option>
        ))}
      </select>
    </Labelled>
  );
  const levels = LOG_LEVELS.map((lv) => (
    <label key={lv} className="flex items-center gap-2">
      <input
        type="checkbox"
        checked={filters.levels.includes(lv)}
        onChange={(e) => filter({ levels: LOG_LEVELS.filter((x) => (x === lv ? e.target.checked : filters.levels.includes(x))) })}
      />
      <span className={`rounded-full px-2 py-0.5 text-xs font-medium ${BADGE[lv]}`}>{t.logLevels[lv]}</span>
      <span className="tabular-nums text-stone-500" data-testid={`log-count-${lv}`}>{formatNumber(page?.counts[lv] ?? 0, locale)}</span>
    </label>
  ));
  const columnFilter: Record<LogColumn, ReactNode> = {
    at: <>{from}{to}</>,
    hotel,
    level: <fieldset className="space-y-2"><legend className="mb-2 font-medium">{t.logStatus}</legend>{levels}</fieldset>,
    message: (
      <Labelled text={t.logColumns.message}>
        <input type="search" value={filters.message} onChange={(e) => filter({ message: e.target.value })} placeholder={t.gridContains} maxLength={200} className={field} />
      </Labelled>
    ),
  };

  return (
    <section className="mt-4 text-sm" data-testid="fns-log">
      <p className="text-stone-500">{t.logIntro}</p>
      <div className="mt-3 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        {from}
        {to}
        {hotel}
        <Labelled text={t.logSearch}>
          <input type="search" value={filters.q} onChange={(e) => filter({ q: e.target.value })} placeholder={t.logSearchHint} maxLength={200} className={`${field} placeholder:text-stone-500 dark:placeholder:text-stone-400`} />
        </Labelled>
      </div>
      <fieldset className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-2">
        <legend className="sr-only">{t.logStatus}</legend>
        {levels}
        <div className="ml-auto flex gap-2">
          {filtered && <button type="button" className={button} onClick={() => go({ filters: initial })}>{t.gridClear}</button>}
          <button type="button" className={button} onClick={() => setAgain((n) => n + 1)} disabled={busy}>{t.logRefresh}</button>
        </div>
      </fieldset>

      {page && (
        <>
          <p role="status" className={`mt-3 text-xs tabular-nums ${muted}`}>
            {t.logTotal(page.total, formatNumber(page.total, locale))}
            <span className="sr-only"> {t.gridSorted(t.logColumns[view.sort], view.desc ? t.gridDescending : t.gridAscending)}</span>
          </p>
          <div className="mt-2 md:hidden">
            <SortMenu columns={LOG_COLUMNS} labels={t.logColumns as Record<LogColumn, string>} sort={view.sort} desc={view.desc} onSort={(sort) => go({ sort })} onReverse={() => go({ desc: !view.desc })} />
          </div>
          <div role="region" aria-label={t.logTab} tabIndex={0} className={`mt-2 transition-opacity ${gridBox} ${busy ? "opacity-60" : ""}`}>
            {/* On phones each line is a card; the roles keep it a table for screen readers. */}
            <table role="table" aria-label={t.logTab} className="w-full text-left max-md:block">
              <thead role="rowgroup" className={`max-md:sr-only ${gridHead}`}>
                <tr role="row">
                  {LOG_COLUMNS.map((c) => (
                    <ColumnHead
                      key={c}
                      label={t.logColumns[c]}
                      sorted={view.sort !== c ? null : view.desc ? "descending" : "ascending"}
                      onSort={() => { setOpen(null); setView((v) => sortLog(v, c)); }}
                      filtered={logFiltered(filters, initial, c)}
                      onClear={() => go({ filters: clearLogColumn(filters, initial, c) })}
                    >
                      {columnFilter[c]}
                    </ColumnHead>
                  ))}
                  <th role="columnheader" scope="col" className="w-10"><span className="sr-only">{t.gridDetails}</span></th>
                </tr>
              </thead>
              <tbody role="rowgroup" className="max-md:block">
                {page.entries.map((e) => (
                  <Line key={e.id} entry={e} when={when(e.at)} open={open === e.id} detail={details[e.id]} onToggle={() => toggle(e.id)} />
                ))}
                {page.entries.length === 0 && (
                  <tr role="row" className="max-md:block">
                    <td role="cell" colSpan={LOG_COLUMNS.length + 1} className={`px-3 py-6 text-center max-md:block ${muted}`}>{t.logEmpty}</td>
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

function Line({ entry: e, when, open, detail, onToggle }: { entry: FnsLogEntry; when: string; open: boolean; detail: FnsLogEntry | undefined; onToggle: () => void }) {
  const { t } = useI18n();
  const id = useId();
  return (
    <>
      <tr
        role="row"
        data-testid="log-line"
        // A click anywhere on the line opens it too, unless it's the end of selecting its text.
        onClick={() => !window.getSelection()?.toString() && onToggle()}
        className="cursor-pointer border-t border-stone-200 align-top hover:bg-stone-100 max-md:flex max-md:flex-wrap max-md:items-center max-md:gap-x-3 max-md:gap-y-1 max-md:p-3 max-md:first:border-t-0 dark:border-stone-800 dark:hover:bg-stone-900"
      >
        <td role="cell" className={`whitespace-nowrap text-xs tabular-nums md:pl-3 md:pr-2 md:py-2.5 ${muted}`}>{when}</td>
        <td role="cell" className="whitespace-nowrap text-xs font-semibold md:px-2 md:py-2.5">{e.code ?? t.logService}</td>
        <td role="cell" className="md:px-2 md:py-2">
          <span className={`inline-block whitespace-nowrap rounded-full px-2 py-0.5 text-center text-xs font-medium md:w-24 ${BADGE[e.level]}`}>{t.logLevels[e.level]}</span>
        </td>
        <td role="cell" className="wrap-anywhere max-md:min-w-0 max-md:basis-[calc(100%-3.5rem)] md:w-full md:px-2 md:py-2">{e.message}</td>
        <td role="cell" className="md:py-0.5 md:pr-1">
          <button
            type="button"
            onClick={(event) => { event.stopPropagation(); onToggle(); }}
            aria-expanded={open}
            aria-controls={`${id}-more`}
            aria-label={t.gridDetails}
            title={t.gridDetails}
            className="flex size-9 items-center justify-center rounded-lg hover:bg-stone-200 max-md:size-11 dark:hover:bg-stone-800"
          >
            <Icon name="chevron" className={`size-4 ${open ? "-rotate-90" : "rotate-90"}`} />
          </button>
        </td>
      </tr>
      {open && (
        <tr role="row" id={`${id}-more`} className="max-md:block">
          <td role="cell" colSpan={LOG_COLUMNS.length + 1} className="max-md:block"><Detail entry={detail} summary={e} /></td>
        </tr>
      )}
    </>
  );
}

function Detail({ entry, summary }: { entry: FnsLogEntry | undefined; summary: FnsLogEntry }) {
  const { t } = useI18n();
  if (!entry) return <p className="px-3 pb-3 pt-1 text-sm text-stone-500">{t.loading}</p>;
  return (
    <div className="space-y-3 px-3 pb-3 pt-1" data-testid="log-detail">
      {summary.run_id && <p className="text-xs text-stone-500">{t.logRun(summary.run_id)}</p>}
      {!entry.command && !entry.output ? (
        <p className="text-sm text-stone-500">{t.logNoCommand}</p>
      ) : (
        <>
          {entry.command && <Block title={t.logCommand} text={entry.command} hint={t.logCommandHint} />}
          <Block title={t.logOutput} text={entry.output ?? t.logNoOutput} />
        </>
      )}
    </div>
  );
}

function Block({ title, text, hint }: { title: string; text: string; hint?: string }) {
  const { t } = useI18n();
  const [copied, setCopied] = useState(false);
  return (
    <div>
      <div className="flex items-center gap-2">
        <h4 className="text-xs font-semibold uppercase tracking-wide text-stone-500">{title}</h4>
        <button
          className="ml-auto rounded-md border border-stone-200 px-2 py-0.5 text-xs hover:bg-stone-100 dark:border-stone-700 dark:hover:bg-stone-800"
          onClick={async () => {
            try {
              await navigator.clipboard.writeText(text);
              setCopied(true);
              setTimeout(() => setCopied(false), 1500);
            } catch {}
          }}
        >
          {copied ? t.copied : t.copy}
        </button>
      </div>
      <pre className="mt-1 max-h-80 overflow-auto whitespace-pre-wrap break-all rounded-lg bg-stone-100 p-2 font-mono text-xs dark:bg-stone-900">{text}</pre>
      {hint && <p className="mt-1 text-xs text-stone-500">{hint}</p>}
    </div>
  );
}
