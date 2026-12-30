"use client";

import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from "react";
import { percent, type FnsHotel } from "@/lib/fns";
import {
  DAY_COLUMNS, DAY_STATUSES, daysQuery, plusDays, SERVICES, sortDays, yesterday,
  type DayColumn, type DayFilters, type DaysPage, type DayStatus, type DayView, type ImportedDay, type ImportRequest, type ImportRequests, type Service,
} from "@/lib/fns-days";
import { pageCount } from "@/lib/grid";
import { formatNumber, INTL_LOCALE, type Messages } from "@/lib/i18n";
import FnsImportForm, { type ImportChoice } from "./FnsImportForm";
import { ColumnHead, gridBox, gridButton as button, gridField as field, gridHead, GridPages, Labelled, PlainHead, SortMenu } from "./Grid";
import { useI18n } from "./I18n";
import { Icon } from "./Icons";

type Api = (path: string, method?: string, body?: unknown, background?: boolean) => Promise<any>;

const muted = "text-stone-600 dark:text-stone-400";
const red = "bg-red-100 text-red-800 dark:bg-red-950 dark:text-red-200";
const amber = "bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-200";
const green = "bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-200";
const grey = "bg-stone-200 text-stone-700 dark:bg-stone-800 dark:text-stone-300";
const blue = "bg-blue-100 text-blue-800 dark:bg-blue-950 dark:text-blue-200";
const BADGE: Record<DayStatus, string> = { ok: green, partial: amber, failed: red, missing: grey };
const REQUEST_BADGE: Record<ImportRequest["status"], string> = { queued: amber, running: blue, ok: green, partial: amber, failed: red, cancelled: grey };
const pill = "inline-block whitespace-nowrap rounded-full px-2 py-0.5 text-center text-xs font-medium";

const serviceName = (t: Messages, s: Service) => t.daysServices[s] ?? t.fnsSteps[s] ?? s;
/** What the list opens with: the last 30 days that have ended. */
const lastMonth = (): DayFilters => ({ from: plusDays(yesterday(), -29), to: yesterday(), hotel: "", statuses: DAY_STATUSES, service: "" });
const FILTERS: Record<DayColumn, (keyof DayFilters)[]> = { day: ["from", "to"], hotel: ["hotel"], status: ["statuses"], pending: ["service"] };

/** Which days each hotel has imported and which not, web service by web service, and importing the ones
 * chosen: a range, separate dates, a month or all the missing ones. */
export default function FnsDays({ api, onNotice }: { api: Api; onNotice: (text: string | null) => void }) {
  const { t, locale } = useI18n();
  const [initial] = useState(lastMonth);
  const [view, setView] = useState<DayView>({ filters: initial, sort: "day", desc: true, page: 1, size: 50 });
  const [hotels, setHotels] = useState<FnsHotel[]>([]);
  const [page, setPage] = useState<DaysPage | null>(null);
  const [requests, setRequests] = useState<ImportRequests | null>(null);
  const [busy, setBusy] = useState(false);
  const [again, setAgain] = useState(0);
  const [open, setOpen] = useState<string | null>(null);
  const [form, setForm] = useState<ImportChoice | null>(null);
  const { filters } = view;

  useEffect(() => {
    api("fns/hotels").then((d) => d && setHotels(d.hotels));
  }, [api]);

  useEffect(() => {
    if (!view.filters.statuses.length) {
      setPage((p) => p && { ...p, days: [], total: 0 }); // no status chosen: nothing to show
      return;
    }
    let current = true;
    setBusy(true);
    api(`fns/days${daysQuery(view)}`).then((data: DaysPage | null) => {
      if (!current) return; // a newer view replaced this one
      setBusy(false);
      if (!data) return;
      const last = pageCount(data.total, view.size);
      if (view.page > last) setView((v) => ({ ...v, page: last }));
      else setPage(data);
    });
    return () => {
      current = false;
    };
  }, [api, view, again]);

  const loadRequests = useCallback(async () => {
    const d = await api("fns/imports", "GET", undefined, true);
    if (d) setRequests(d);
  }, [api]);
  useEffect(() => {
    loadRequests();
  }, [loadRequests]);
  // While something is being imported, its progress every few seconds; when it ends, the list again.
  const active = requests?.going ?? 0;
  const before = useRef(0);
  useEffect(() => {
    if (active < before.current) setAgain((n) => n + 1);
    before.current = active;
    if (!active) return;
    const timer = setInterval(loadRequests, 4000);
    return () => clearInterval(timer);
  }, [active, loadRequests]);

  const go = (next: Partial<DayView>) => {
    setOpen(null);
    setView((v) => ({ ...v, page: 1, ...next }));
  };
  const filter = (next: Partial<DayFilters>) => go({ filters: { ...filters, ...next } });
  const filtered = (c: DayColumn) => FILTERS[c].some((name) => String(filters[name]) !== String(initial[name]));
  const clear = (c: DayColumn) => filter(Object.fromEntries(FILTERS[c].map((name) => [name, initial[name]])));

  const from = <Labelled text={t.logFrom}><input type="date" value={filters.from} max={filters.to} onChange={(e) => e.target.value && filter({ from: e.target.value })} className={field} /></Labelled>;
  const to = <Labelled text={t.logTo}><input type="date" value={filters.to} min={filters.from} max={initial.to} onChange={(e) => e.target.value && filter({ to: e.target.value })} className={field} /></Labelled>;
  const hotel = (
    <Labelled text={t.logHotel}>
      <select value={filters.hotel} onChange={(e) => filter({ hotel: e.target.value })} className={field}>
        <option value="">{t.allHotels}</option>
        {hotels.map((h) => <option key={h.id} value={h.id}>{h.code} · {h.name}</option>)}
      </select>
    </Labelled>
  );
  const service = (
    <Labelled text={t.daysService}>
      <select value={filters.service} onChange={(e) => filter({ service: e.target.value })} className={field}>
        <option value="">{t.daysAnyService}</option>
        {(Object.keys(SERVICES) as Service[]).map((s) => <option key={s} value={s}>{serviceName(t, s)}</option>)}
      </select>
    </Labelled>
  );
  const statuses = DAY_STATUSES.map((s) => (
    <label key={s} className="flex items-center gap-2">
      <input
        type="checkbox"
        checked={filters.statuses.includes(s)}
        onChange={(e) => filter({ statuses: DAY_STATUSES.filter((x) => (x === s ? e.target.checked : filters.statuses.includes(x))) })}
      />
      <span className={`${pill} ${BADGE[s]}`}>{t.daysStatus[s]}</span>
      <span className="tabular-nums text-stone-500" data-testid={`days-count-${s}`}>{formatNumber(page?.counts[s] ?? 0, locale)}</span>
    </label>
  ));
  const columnFilter: Record<DayColumn, ReactNode> = {
    day: <>{from}{to}</>,
    hotel,
    status: <fieldset className="space-y-2"><legend className="mb-2 font-medium">{t.daysColumns.status}</legend>{statuses}</fieldset>,
    pending: service,
  };

  return (
    <section className="mt-4 text-sm" data-testid="fns-days">
      <p className="text-stone-500">{t.daysIntro}</p>
      {form ? (
        <FnsImportForm
          key={`${form.hotels}|${form.day ?? ""}`}
          api={api}
          hotels={hotels}
          choice={form}
          onCancel={() => setForm(null)}
          onAsked={async () => {
            setForm(null);
            onNotice(t.daysAsked);
            await loadRequests();
          }}
        />
      ) : (
        <button
          type="button"
          disabled={!hotels.length}
          className="mt-3 rounded-lg bg-accent px-4 py-1.5 text-sm font-medium text-white hover:opacity-90 disabled:opacity-50 max-md:py-2.5"
          onClick={() => {
            onNotice(null);
            setForm({ hotels: filters.hotel ? [Number(filters.hotel)] : hotels.length === 1 ? [hotels[0]!.id] : [] });
          }}
        >
          {t.daysImport}
        </button>
      )}

      {requests && requests.requests.length > 0 && (
        <Requests
          {...requests}
          onCancel={async (id) => {
            if (await api(`fns/imports/${id}/cancel`, "POST")) await loadRequests();
          }}
          onCancelAll={async () => {
            if (await api("fns/imports/cancel", "POST")) await loadRequests();
          }}
        />
      )}

      <div className="mt-5 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">{from}{to}{hotel}{service}</div>
      <fieldset className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-2">
        <legend className="sr-only">{t.daysColumns.status}</legend>
        {statuses}
        <div className="ml-auto flex gap-2">
          {DAY_COLUMNS.some(filtered) && <button type="button" className={button} onClick={() => go({ filters: initial })}>{t.gridClear}</button>}
          <button type="button" className={button} onClick={() => setAgain((n) => n + 1)} disabled={busy}>{t.logRefresh}</button>
        </div>
      </fieldset>

      {page && (
        <>
          <p role="status" className={`mt-3 text-xs tabular-nums ${muted}`}>
            {t.daysTotal(page.total, formatNumber(page.total, locale))}
            <span className="sr-only"> {t.gridSorted(t.daysColumns[view.sort]!, view.desc ? t.gridDescending : t.gridAscending)}</span>
          </p>
          <div className="mt-2 md:hidden">
            <SortMenu columns={DAY_COLUMNS} labels={t.daysColumns as Record<DayColumn, string>} sort={view.sort} desc={view.desc} onSort={(sort) => go({ sort })} onReverse={() => go({ desc: !view.desc })} />
          </div>
          <div role="region" aria-label={t.daysTab} tabIndex={0} className={`mt-2 transition-opacity ${gridBox} ${busy ? "opacity-60" : ""}`}>
            {/* On phones each day is a card; the roles keep it a table for screen readers. */}
            <table role="table" aria-label={t.daysTab} className="w-full text-left max-md:block">
              <thead role="rowgroup" className={`max-md:sr-only ${gridHead}`}>
                <tr role="row">
                  {DAY_COLUMNS.map((c) => (
                    <ColumnHead
                      key={c}
                      label={t.daysColumns[c]!}
                      sorted={view.sort !== c ? null : view.desc ? "descending" : "ascending"}
                      onSort={() => { setOpen(null); setView((v) => sortDays(v, c)); }}
                      filtered={filtered(c)}
                      onClear={() => clear(c)}
                    >
                      {columnFilter[c]}
                    </ColumnHead>
                  ))}
                  <PlainHead>{t.daysColumns.last_at}</PlainHead>
                  <th role="columnheader" scope="col" className="w-10"><span className="sr-only">{t.gridDetails}</span></th>
                </tr>
              </thead>
              <tbody role="rowgroup" className="max-md:block">
                {page.days.map((d) => {
                  const key = `${d.hotel} ${d.day}`;
                  return (
                    <Day
                      key={key}
                      day={d}
                      open={open === key}
                      onToggle={() => setOpen((o) => (o === key ? null : key))}
                      onImport={() => {
                        onNotice(null);
                        setForm({ hotels: [d.hotel], day: d.day, replace: d.status === "ok" });
                      }}
                    />
                  );
                })}
                {page.days.length === 0 && (
                  <tr role="row" className="max-md:block">
                    <td role="cell" colSpan={DAY_COLUMNS.length + 2} className={`px-3 py-6 text-center max-md:block ${muted}`}>{t.daysEmpty}</td>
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

function Day({ day: d, open, onToggle, onImport }: { day: ImportedDay; open: boolean; onToggle: () => void; onImport: () => void }) {
  const { t, locale } = useI18n();
  const id = useId();
  const when = (iso: string) => new Intl.DateTimeFormat(INTL_LOCALE[locale], { dateStyle: "short", timeStyle: "short" }).format(new Date(iso));
  const date = new Intl.DateTimeFormat(INTL_LOCALE[locale], { weekday: "short", day: "numeric", month: "short", year: "numeric", timeZone: "UTC" }).format(new Date(d.day));
  return (
    <>
      <tr
        role="row"
        data-testid="day-line"
        onClick={() => !window.getSelection()?.toString() && onToggle()}
        className="cursor-pointer border-t border-stone-200 align-top hover:bg-stone-100 max-md:flex max-md:flex-wrap max-md:items-center max-md:gap-x-3 max-md:gap-y-1 max-md:p-3 max-md:first:border-t-0 dark:border-stone-800 dark:hover:bg-stone-900"
      >
        <td role="cell" className="whitespace-nowrap font-medium tabular-nums md:py-2 md:pl-3 md:pr-2">{date}</td>
        <td role="cell" className="whitespace-nowrap text-xs font-semibold md:px-2 md:py-2.5" title={d.name}>{d.code}</td>
        <td role="cell" className="md:px-2 md:py-2"><span className={`${pill} md:w-28 ${BADGE[d.status]}`}>{t.daysStatus[d.status]}</span></td>
        <td role="cell" className={`max-md:order-last max-md:basis-full md:w-full md:px-2 md:py-2 ${d.status === "ok" || d.status === "missing" ? "max-md:sr-only" : ""}`}>
          {d.status === "ok" ? (
            <span className={muted}>{t.daysNone}</span>
          ) : d.status === "missing" ? (
            <span className={muted}>{t.daysAll}</span>
          ) : (
            <span className="flex flex-wrap gap-1">
              {d.pending.map((s) => <span key={s} className={`${pill} ${d.calls[s]?.error ? red : grey}`}>{serviceName(t, s)}</span>)}
            </span>
          )}
        </td>
        <td role="cell" className={`whitespace-nowrap text-xs tabular-nums max-md:hidden md:px-3 md:py-2.5 ${muted}`}>{d.last_at ? when(d.last_at) : "–"}</td>
        <td role="cell" className="max-md:ml-auto md:py-0.5 md:pr-1">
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
          <td role="cell" colSpan={DAY_COLUMNS.length + 2} className="px-3 pb-4 pt-1 max-md:block" data-testid="day-detail">
            <ul className="grid gap-x-6 gap-y-2 md:grid-cols-2">
              {d.services.map((s) => {
                const c = d.calls[s];
                const ok = !!c?.ok_at;
                return (
                  <li key={s} className="flex gap-2">
                    <span aria-hidden="true" className={ok ? "text-emerald-700 dark:text-emerald-400" : c ? "text-red-700 dark:text-red-400" : "text-stone-500"}>{ok ? "✓" : c ? "✕" : "–"}</span>
                    <span className="min-w-0">
                      <span className="font-medium">{serviceName(t, s)}</span> <span className="font-mono text-xs text-stone-500">{SERVICES[s]}</span>
                      <span className={`block text-xs ${muted}`}>{ok ? t.daysOk(when(c.ok_at!)) : c?.failed_at ? t.daysFailed(when(c.failed_at)) : t.daysNever}</span>
                      {ok && c.failed_at && <span className="block text-xs text-amber-800 dark:text-amber-300">{t.daysFailedLater(when(c.failed_at))}</span>}
                      {c?.error && <span className="block wrap-anywhere text-xs text-red-700 dark:text-red-400">{c.error}</span>}
                    </span>
                  </li>
                );
              })}
            </ul>
            <button type="button" className={`${button} mt-3`} onClick={onImport}>{t.daysImportOne}</button>
          </td>
        </tr>
      )}
    </>
  );
}

/** The days asked for: the ones on their way with their progress, and the last ones that ended. */
function Requests({ requests, going: total, service_silent, onCancel, onCancelAll }: ImportRequests & { onCancel: (id: number) => void; onCancelAll: () => void }) {
  const { t, locale } = useI18n();
  const day = (iso: string) => new Intl.DateTimeFormat(INTL_LOCALE[locale], { dateStyle: "medium", timeZone: "UTC" }).format(new Date(iso));
  const going = requests.filter((r) => r.status === "queued" || r.status === "running");
  const line = (r: ImportRequest) => {
    const pct = percent(r.progress ?? undefined);
    return (
      <li key={r.id} data-testid="day-request" className="rounded-xl border border-stone-200 px-3 py-2 dark:border-stone-800">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <span className={`${pill} ${REQUEST_BADGE[r.status]}`}>{t.daysRequestStatus[r.status]}</span>
          <span className="font-semibold">{r.code}</span>
          <span>{r.first === r.last ? day(r.first) : `${day(r.first)} – ${day(r.last)}`}</span>
          <span className={muted}>{t.daysTotal(r.days, formatNumber(r.days, locale))}, {r.replace ? t.daysRequestReplace : t.daysRequestSkip}</span>
          {r.status === "running" && <span className="ml-auto font-semibold tabular-nums">{pct}%</span>}
          {(r.status === "running" || r.status === "queued") && (
            <button type="button" className={`${button} ${r.status === "queued" ? "ml-auto" : ""}`} aria-label={t.daysCancelLabel(r.code)} onClick={() => onCancel(r.id)}>{t.daysCancel}</button>
          )}
        </div>
        {r.status === "running" && (
          <>
            <div role="progressbar" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100} aria-label={`${t.daysImport} ${r.code}`} className="mt-1.5 h-2 overflow-hidden rounded-full bg-stone-200 dark:bg-stone-800">
              <div className="h-full rounded-full bg-accent transition-[width] duration-700" style={{ width: `${pct}%` }} />
            </div>
            {r.progress?.planned ? (
              <p className={`mt-1 text-xs ${muted}`}>
                {t.fnsSteps[r.progress.step ?? ""]} · {t.fnsCalls(formatNumber(r.progress.calls ?? 0, locale), formatNumber(r.progress.planned, locale))}
              </p>
            ) : null}
          </>
        )}
        {r.error && r.status !== "cancelled" && <p className="mt-1 wrap-anywhere text-xs text-red-700 dark:text-red-400">{r.error}</p>}
      </li>
    );
  };
  const ended = requests.filter((r) => !going.includes(r));
  return (
    <div className="mt-4 space-y-2">
      {total > 1 && (
        <p className="flex items-center gap-3">
          <span className={muted}>{t.daysGoing(formatNumber(total, locale))}</span>
          <button type="button" className={button} onClick={onCancelAll}>{t.daysCancelAll}</button>
        </p>
      )}
      {going.length > 0 && <ul className="space-y-2">{going.map(line)}</ul>}
      {service_silent && <p role="alert" className="text-amber-700 dark:text-amber-400">{t.fnsServiceSilent}</p>}
      {ended.length > 0 && (
        <details>
          <summary className={`cursor-pointer ${muted}`}>{t.daysRequests} ({ended.length})</summary>
          <ul className="mt-2 space-y-2">{ended.map(line)}</ul>
        </details>
      )}
    </div>
  );
}
