"use client";

import { useEffect, useState } from "react";
import type { FnsHotel } from "@/lib/fns";
import { countDays, MAX_DAYS, monthOffset, monthRange, plusDays, plusMonths, toRanges, upTo, yesterday, type Preview, type Range } from "@/lib/fns-days";
import { INTL_LOCALE } from "@/lib/i18n";
import { gridButton as button, gridField as field, Labelled } from "./Grid";
import HotelAccess from "./HotelAccess";
import { useI18n } from "./I18n";
import { Icon } from "./Icons";

type Api = (path: string, method?: string, body?: unknown, background?: boolean) => Promise<any>;
const WAYS = ["range", "dates", "month", "missing"] as const;
type Way = (typeof WAYS)[number];
/** What the form opens with: hotels, and a day when it's to import that one. */
export type ImportChoice = { hotels: number[]; day?: string; replace?: boolean };

const YEARS = 10;

/** Chooses hotels and days to import: a range, separate dates or a month, skipping the days that are
 * already imported or replacing them; or all the days that are missing. */
export default function FnsImportForm({ api, hotels, choice, onCancel, onAsked }: {
  api: Api;
  hotels: FnsHotel[];
  choice: ImportChoice;
  onCancel: () => void;
  onAsked: () => Promise<void>;
}) {
  const { t, locale } = useI18n();
  const [last] = useState(yesterday); // today isn't over: the daily import covers it
  const [chosen, setChosen] = useState(choice.hotels);
  const [way, setWay] = useState<Way>(choice.day ? "dates" : "range");
  const [range, setRange] = useState<Range>({ start: plusDays(last, -6), end: last });
  const [dates, setDates] = useState<string[]>(choice.day ? [choice.day] : []);
  const [month, setMonth] = useState(last.slice(0, 7));
  const [since, setSince] = useState(""); // of the missing days: empty, from where each hotel's history starts
  const [replace, setReplace] = useState(choice.replace ?? false);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [busy, setBusy] = useState(false);

  const days = upTo(way === "range" ? [range] : way === "month" ? [monthRange(month)] : way === "dates" ? toRanges(dates) : [], last);
  const count = countDays(days);
  const tooMany = count > MAX_DAYS;
  const missing = way === "missing";
  const ready = chosen.length > 0 && (missing || (count > 0 && !tooMany));
  const asked = JSON.stringify(missing ? { hotels: chosen, missing, since: since || null } : { hotels: chosen, days });

  // How many of them are already imported, a moment after the last change.
  useEffect(() => {
    setPreview(null);
    if (!ready) return;
    let current = true;
    const timer = setTimeout(async () => {
      const d = await api("fns/imports/preview", "POST", JSON.parse(asked));
      if (current && d) setPreview(d);
    }, 250);
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [api, asked, ready]);

  const going = preview ? preview.days - (replace ? 0 : preview.ok) : 0; // the missing ones have none imported
  const monthName = new Intl.DateTimeFormat(INTL_LOCALE[locale], { month: "long", timeZone: "UTC" });
  const year = Number(last.slice(0, 4));
  const mode = (value: boolean, label: string, hint: string) => (
    <label className="flex cursor-pointer items-start gap-2">
      <input type="radio" name="mode" checked={replace === value} onChange={() => setReplace(value)} className="mt-1" />
      <span>{label}<span className="block text-xs text-stone-600 dark:text-stone-400">{hint}</span></span>
    </label>
  );

  return (
    <form
      data-testid="import-days"
      aria-label={t.daysImport}
      className="mt-3 max-w-2xl space-y-5 rounded-xl border border-stone-200 p-4 dark:border-stone-800"
      onSubmit={async (e) => {
        e.preventDefault();
        setBusy(true);
        const done = await api("fns/imports", "POST", { ...JSON.parse(asked), replace: replace && !missing });
        setBusy(false);
        if (done) await onAsked();
      }}
    >
      <h2 className="text-base font-semibold">{t.daysImport}</h2>

      <fieldset>
        <legend className="font-medium">{t.daysHotels}</legend>
        <HotelAccess hotels={hotels} value={chosen} onChange={setChosen} />
      </fieldset>

      <fieldset className="space-y-3">
        <legend className="mb-2 font-medium">{t.daysWhich}</legend>
        <div className="flex flex-wrap gap-2">
          {WAYS.map((w) => (
            <label key={w} className="cursor-pointer rounded-full border border-stone-200 px-3 py-1 hover:bg-stone-100 has-checked:border-accent has-checked:bg-accent has-checked:text-white has-focus-visible:outline-2 has-focus-visible:outline-offset-2 has-focus-visible:outline-accent max-md:py-2.5 dark:border-stone-700 dark:hover:bg-stone-900 dark:has-checked:bg-accent">
              <input type="radio" name="way" value={w} checked={way === w} onChange={() => setWay(w)} className="sr-only" />
              {t.daysBy[w]}
            </label>
          ))}
        </div>
        {way === "range" && (
          <div className="grid max-w-md grid-cols-2 gap-3">
            <Labelled text={t.daysFrom}><input type="date" required value={range.start} max={range.end || last} onChange={(e) => setRange({ ...range, start: e.target.value })} className={field} /></Labelled>
            <Labelled text={t.daysTo}><input type="date" required value={range.end} min={range.start} max={last} onChange={(e) => setRange({ ...range, end: e.target.value })} className={field} /></Labelled>
          </div>
        )}
        {way === "month" && (
          <div className="grid max-w-md grid-cols-2 gap-3">
            <Labelled text={t.daysMonth}>
              <select value={month.slice(5)} onChange={(e) => setMonth(`${month.slice(0, 4)}-${e.target.value}`)} className={field}>
                {Array.from({ length: 12 }, (_, i) => String(i + 1).padStart(2, "0")).map((m) => (
                  <option key={m} value={m} disabled={`${month.slice(0, 4)}-${m}` > last.slice(0, 7)}>{monthName.format(new Date(`2026-${m}-01`))}</option>
                ))}
              </select>
            </Labelled>
            <Labelled text={t.daysYear}>
              <select
                value={month.slice(0, 4)}
                onChange={(e) => {
                  const next = `${e.target.value}-${month.slice(5)}`;
                  setMonth(next > last.slice(0, 7) ? last.slice(0, 7) : next);
                }}
                className={field}
              >
                {Array.from({ length: YEARS }, (_, i) => year - i).map((y) => <option key={y}>{y}</option>)}
              </select>
            </Labelled>
          </div>
        )}
        {way === "dates" && <Calendar value={dates} onChange={setDates} last={last} />}
        {missing && (
          <div className="max-w-md space-y-2">
            <p className="text-stone-600 dark:text-stone-400">{t.daysMissingHint}</p>
            <Labelled text={t.daysSince}><input type="date" value={since} max={last} onChange={(e) => setSince(e.target.value)} className={field} /></Labelled>
            <p className="text-xs text-stone-600 dark:text-stone-400">{t.daysSinceHint}</p>
          </div>
        )}
      </fieldset>

      {!missing && (
        <fieldset className="space-y-2">
          <legend className="mb-2 font-medium">{t.daysMode}</legend>
          {mode(false, t.daysSkip, t.daysSkipHint)}
          {mode(true, t.daysReplace, t.daysReplaceHint)}
        </fieldset>
      )}

      <p role="status" className="min-h-5 text-stone-600 dark:text-stone-400" data-testid="import-preview">
        {tooMany ? t.daysTooMany(MAX_DAYS) : preview && missing ? (going ? t.daysMissing(preview.days, preview.partial, preview.failed + preview.missing) : t.daysNoneMissing) : preview ? `${t.daysPreview(preview.days, preview.ok, preview.partial, preview.failed + preview.missing)}${preview.days && !going ? ` ${t.daysNothing}` : ""}` : ""}
      </p>
      <div className="flex flex-wrap gap-2">
        <button type="submit" disabled={busy || !ready || !going} className="rounded-lg bg-accent px-4 py-1.5 text-sm font-medium text-white hover:opacity-90 disabled:opacity-50 max-md:py-2.5">
          {going ? t.daysGo(going) : t.daysImport}
        </button>
        <button type="button" onClick={onCancel} className={button}>{t.cancel}</button>
      </div>
    </form>
  );
}

/** A month at a time, where each click takes a day or leaves it. */
function Calendar({ value, onChange, last }: { value: string[]; onChange: (days: string[]) => void; last: string }) {
  const { t, locale } = useI18n();
  const [month, setMonth] = useState((value[0] ?? last).slice(0, 7));
  const format = (options: Intl.DateTimeFormatOptions) => {
    const f = new Intl.DateTimeFormat(INTL_LOCALE[locale], { ...options, timeZone: "UTC" });
    return (day: string) => f.format(new Date(day));
  };
  const full = format({ dateStyle: "full" });
  const { start, end } = monthRange(month);
  const days = Array.from({ length: Number(end.slice(8)) }, (_, i) => plusDays(start, i));
  const nav = "flex size-9 items-center justify-center rounded-lg hover:bg-stone-100 disabled:opacity-30 max-md:size-11 dark:hover:bg-stone-900";
  return (
    <div className="max-w-xs" data-testid="calendar">
      <div className="flex items-center justify-between">
        <button type="button" className={nav} aria-label={t.daysPreviousMonth} onClick={() => setMonth(plusMonths(month, -1))}><Icon name="chevron" className="size-4 rotate-180" /></button>
        <span aria-live="polite" className="font-medium first-letter:uppercase">{format({ month: "long", year: "numeric" })(start)}</span>
        <button type="button" className={nav} aria-label={t.daysNextMonth} disabled={month >= last.slice(0, 7)} onClick={() => setMonth(plusMonths(month, 1))}><Icon name="chevron" className="size-4" /></button>
      </div>
      <div className="mt-1 grid grid-cols-7 gap-1 text-center">
        {/* 2026-06-01 was a Monday. */}
        {Array.from({ length: 7 }, (_, i) => <span key={i} aria-hidden="true" className="py-1 text-xs text-stone-500">{format({ weekday: "narrow" })(plusDays("2026-06-01", i))}</span>)}
        {days.map((d, i) => (
          <button
            key={d}
            type="button"
            aria-pressed={value.includes(d)}
            aria-label={full(d)}
            disabled={d > last}
            style={i === 0 ? { gridColumnStart: monthOffset(month) + 1 } : undefined}
            onClick={() => onChange(value.includes(d) ? value.filter((x) => x !== d) : [...value, d])}
            className="flex h-9 items-center justify-center rounded-lg tabular-nums hover:bg-stone-100 disabled:opacity-30 disabled:hover:bg-transparent aria-pressed:bg-accent aria-pressed:font-medium aria-pressed:text-white max-md:h-11 dark:hover:bg-stone-900 dark:aria-pressed:bg-accent"
          >
            {i + 1}
          </button>
        ))}
      </div>
      <p className="mt-2 flex min-h-9 items-center gap-2 text-stone-600 dark:text-stone-400">
        <span role="status">{t.daysChosen(value.length)}</span>
        {value.length > 0 && <button type="button" className={`${button} ml-auto`} onClick={() => onChange([])}>{t.daysClear}</button>}
      </p>
    </div>
  );
}
