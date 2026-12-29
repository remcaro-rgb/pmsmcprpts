"use client";

import { useCallback, useEffect, useState } from "react";
import { percent, type FnsHotel, type FnsList, type FnsRun } from "@/lib/fns";
import { formatNumber, INTL_LOCALE } from "@/lib/i18n";
import HotelAccess from "./HotelAccess";
import { useI18n } from "./I18n";

type Api = (path: string, method?: string, body?: unknown) => Promise<any>;

type Form = {
  alojamiento_id: string;
  central_id: string;
  pms_id: string;
  zona: string;
  base_url: string;
  code: string;
  name: string;
  city: string;
  country: string;
  timezone: string;
  moneda_id: string;
  currency: string;
  sync_time: string;
  backfill_days: string;
  fns_user: string;
  fns_password: string;
  enabled: boolean;
};

const browserZone = () => {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "Europe/Madrid";
  } catch {
    return "Europe/Madrid";
  }
};

const EMPTY = (): Form => ({
  alojamiento_id: "", central_id: "", pms_id: "", zona: "", base_url: "", code: "", name: "", city: "", country: "", timezone: browserZone(),
  moneda_id: "", currency: "", sync_time: "03:00", backfill_days: "365", fns_user: "", fns_password: "", enabled: true,
});

const input =
  "mt-1 w-full rounded-lg border border-stone-300 bg-white px-3 py-2 text-sm focus:border-accent dark:border-stone-700 dark:bg-stone-900";
const button = "rounded-lg border border-stone-200 px-3 py-1.5 text-sm hover:bg-stone-100 disabled:opacity-50 dark:border-stone-700 dark:hover:bg-stone-900";
const primary = "rounded-lg bg-accent px-4 py-1.5 text-sm font-medium text-white hover:opacity-90 disabled:opacity-50";

const ID = /^[1-9][0-9]{0,9}$/;
// Optional IDs: empty or 0 means none.
const OPTIONAL_ID = /^[0-9]{0,10}$/;
const optionalId = (v: string) => (Number(v.trim()) > 0 ? Number(v.trim()) : null);
// The PMS ID: empty means none, but 0 is sent as 0 (some FNS accounts need pms_id 0).
const pmsId = (v: string) => (v.trim() === "" ? null : Number(v.trim()));

/** The body the agent expects: numbers as numbers, empty optional fields left out (or cleared). */
function body(form: Form, editing: boolean): Record<string, unknown> {
  const num = (v: string) => (v.trim() ? Number(v) : null);
  const out: Record<string, unknown> = {
    alojamiento_id: num(form.alojamiento_id), central_id: optionalId(form.central_id), pms_id: pmsId(form.pms_id),
    zona: form.zona.trim(), base_url: form.base_url.trim(),
    code: form.code.trim().toUpperCase(), name: form.name.trim(), city: form.city.trim(), country: form.country.trim(),
    timezone: form.timezone.trim(), moneda_id: optionalId(form.moneda_id), currency: form.currency.trim().toUpperCase(),
    sync_time: form.sync_time, backfill_days: num(form.backfill_days), fns_user: form.fns_user.trim(), enabled: form.enabled,
  };
  if (form.fns_password) out.fns_password = form.fns_password;
  if (!editing) for (const k of Object.keys(out)) if (out[k] === null || out[k] === "") delete out[k];
  return out;
}

export default function FnsPanel({ api, onNotice }: { api: Api; onNotice: (text: string) => void }) {
  const { t } = useI18n();
  const [data, setData] = useState<FnsList | null>(null);
  const [editing, setEditing] = useState<FnsHotel | "new" | "url" | null>(null);
  const [filter, setFilter] = useState<"all" | "attention" | "paused">("all");
  const [query, setQuery] = useState("");

  const load = useCallback(async () => {
    const d = await api("fns/hotels");
    if (d) setData(d);
  }, [api]);

  useEffect(() => {
    load();
  }, [load]);

  // Every few seconds while something imports or waits to, else every minute.
  const busy = data?.hotels.some((h) => h.state === "running" || h.state === "queued");
  useEffect(() => {
    if (editing) return;
    const timer = setInterval(load, busy ? 4000 : 60000);
    return () => clearInterval(timer);
  }, [busy, editing, load]);

  if (editing === "url") {
    return (
      <UrlForm
        list={data}
        api={api}
        onCancel={() => setEditing(null)}
        onSaved={async (n) => {
          setEditing(null);
          onNotice(t.fnsUrlSaved(n));
          await load();
        }}
      />
    );
  }

  if (editing) {
    return (
      <HotelForm
        hotel={editing === "new" ? null : editing}
        list={data}
        api={api}
        onCancel={() => setEditing(null)}
        onSaved={async (isNew) => {
          setEditing(null);
          onNotice(isNew ? t.fnsAdded : t.saved);
          await load();
        }}
      />
    );
  }

  const hotels = data?.hotels ?? [];
  const needsAttention = (h: FnsHotel) => h.last?.status === "failed" || h.last?.status === "partial";
  const troubled = hotels.filter(needsAttention).length;
  // A long list gets filters and a search box, and its cards open on demand.
  const many = hotels.length > 5;
  const counts = { all: hotels.length, attention: troubled, paused: hotels.filter((h) => h.state === "paused").length };
  const q = query.trim().toLowerCase();
  const shown = hotels.filter(
    (h) =>
      (!many || filter === "all" || (filter === "attention" ? needsAttention(h) : h.state === "paused")) &&
      (!many || !q || `${h.code} ${h.name} ${h.city ?? ""}`.toLowerCase().includes(q)),
  );
  return (
    <section className="mt-4" data-testid="fns-panel">
      <p className="text-sm text-stone-500">{t.fnsIntro}</p>
      <div className="mt-3 flex flex-wrap gap-2">
        <button className={primary} onClick={() => setEditing("new")}>{t.fnsAdd}</button>
        {hotels.length > 1 && <button className={button} onClick={() => setEditing("url")}>{t.fnsUrlMany}</button>}
      </div>
      {data && data.hotels.length === 0 && <p className="mt-4 text-sm text-stone-500">{t.fnsNoHotels}</p>}
      {data && data.hotels.length > 0 && (
        <p className={`mt-4 text-sm font-medium ${troubled ? "text-amber-800 dark:text-amber-300" : "text-stone-600 dark:text-stone-400"}`} data-testid="fns-summary">
          {troubled ? t.fnsAttention(troubled, data.hotels.length) : t.fnsAllFine(data.hotels.length)}
        </p>
      )}
      {many && (
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <div role="group" aria-label={t.fnsFilters} className="flex flex-wrap gap-2">
            {(["all", "attention", "paused"] as const).map((f) => (
              <button
                key={f}
                aria-pressed={filter === f}
                onClick={() => setFilter(f)}
                className="rounded-full border border-stone-200 px-3 py-1 text-sm hover:bg-stone-50 aria-pressed:border-stone-900 aria-pressed:bg-stone-900 aria-pressed:text-white max-sm:py-2.5 dark:border-stone-700 dark:hover:bg-stone-900 dark:aria-pressed:border-stone-100 dark:aria-pressed:bg-stone-100 dark:aria-pressed:text-stone-900"
              >
                {{ all: t.fnsFilterAll, attention: t.fnsFilterAttention, paused: t.fnsState.paused }[f]} ({counts[f]})
              </button>
            ))}
          </div>
          <input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t.searchHotels}
            aria-label={t.searchHotels}
            className="ml-auto w-full rounded-lg border border-stone-300 bg-white px-3 py-1.5 text-sm placeholder:text-stone-500 focus:border-accent sm:w-56 dark:border-stone-700 dark:bg-stone-900 dark:placeholder:text-stone-400"
          />
        </div>
      )}
      {many && shown.length === 0 && <p className="mt-4 text-sm text-stone-600 dark:text-stone-400" role="status">{t.noHotelMatch}</p>}
      <ul className="mt-4 space-y-3">
        {shown.map((h) => (
          <HotelCard
            key={h.id}
            hotel={h}
            compact={many}
            api={api}
            onEdit={() => setEditing(h)}
            onChanged={async (notice) => {
              if (notice) onNotice(notice);
              await load();
            }}
          />
        ))}
      </ul>
    </section>
  );
}

function HotelCard({
  hotel: h,
  compact = false,
  api,
  onEdit,
  onChanged,
}: {
  hotel: FnsHotel;
  compact?: boolean; // one line, with the details on demand
  api: Api;
  onEdit: () => void;
  onChanged: (notice?: string) => Promise<void>;
}) {
  const { t, locale } = useI18n();
  const [runs, setRuns] = useState<FnsRun[] | null>(null);
  const [opened, setOpened] = useState(false);
  const open = !compact || opened;
  const n = (v: number | undefined) => formatNumber(v ?? 0, locale);
  // In the hotel's time, as its import time is set.
  const when = (iso: string) =>
    new Intl.DateTimeFormat(INTL_LOCALE[locale], { dateStyle: "medium", timeStyle: "short", timeZone: h.timezone }).format(new Date(iso));
  const p = h.current?.progress;
  const pct = percent(p);
  const running = p?.kind === "days" ? t.fnsChosenDays : h.current?.backfill ? t.fnsLoadingHistory : t.fnsDaily;
  const badge = {
    running: "bg-blue-100 text-blue-800 dark:bg-blue-950 dark:text-blue-200",
    queued: "bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-200",
    scheduled: "bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-200",
    paused: "bg-stone-200 text-stone-700 dark:bg-stone-800 dark:text-stone-300",
  }[h.state];
  // "Up to date" only when the last import finished: a failed one says so in the badge.
  const trouble = h.state === "scheduled" && (h.last?.status === "failed" || h.last?.status === "partial") ? h.last.status : null;
  const warn = "bg-amber-100 text-amber-900 dark:bg-amber-950 dark:text-amber-200";

  const showRuns = async () => {
    if (runs) return setRuns(null);
    const d = await api(`fns/hotels/${h.id}/runs`);
    if (d) setRuns(d.runs);
  };

  return (
    <li className="rounded-xl border border-stone-200 p-4 dark:border-stone-800" data-testid={`fns-hotel-${h.code}`}>
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-semibold">{h.code}</span>
        <span>{h.name}</span>
        {h.city && <span className="text-sm text-stone-500">{h.city}</span>}
        <span className={`rounded-full px-2 py-0.5 text-xs font-medium ${trouble ? warn : badge}`} data-testid="fns-state">
          {trouble === "failed" ? t.fnsLastFailed : trouble === "partial" ? t.fnsLastPartial : t.fnsState[h.state]}
        </span>
        <span className="ml-auto flex flex-wrap gap-2">
          <button
            className={button}
            disabled={h.state !== "scheduled"}
            onClick={async () => {
              if (await api(`fns/hotels/${h.id}/run`, "POST")) await onChanged(t.fnsImportAsked);
            }}
          >
            {t.fnsImportNow}
          </button>
          <button
            className={button}
            onClick={async () => {
              if (await api(`fns/hotels/${h.id}`, "PATCH", { enabled: !h.enabled })) await onChanged();
            }}
          >
            {h.enabled ? t.fnsPause : t.fnsResume}
          </button>
          <button className={button} aria-label={`${t.edit} ${h.code}`} onClick={onEdit}>{t.edit}</button>
          {compact && (
            <button className={button} aria-expanded={opened} aria-label={`${t.details} ${h.code}`} onClick={() => setOpened((o) => !o)}>
              {t.details}
            </button>
          )}
        </span>
      </div>
      {open && (
        <p className="mt-1 break-words text-xs text-stone-500">
          {t.fnsAlojamientoId} {h.alojamiento_id}{h.central_id ? ` · ${t.fnsCentralId} ${h.central_id}` : ""}{h.zona ? ` · ${t.fieldNames.zona} ${h.zona}` : ""}{h.base_url ? ` · ${h.base_url}` : ""} · {h.timezone} · {h.currency ?? t.currencyNotSet}
        </p>
      )}

      {h.current && (
        <div className="mt-3" data-testid="fns-progress">
          <div className="flex flex-wrap items-baseline gap-x-2 text-sm">
            <span className="font-medium">{running}</span>
            <span className="text-stone-500">· {t.fnsSteps[p?.step ?? ""] ?? p?.step}</span>
            {p?.steps_total ? <span className="text-stone-500">({t.fnsStepOf(Math.min((p.steps_done ?? 0) + 1, p.steps_total), p.steps_total)})</span> : null}
            <span className="ml-auto font-semibold tabular-nums">{pct}%</span>
          </div>
          <div
            className="mt-1.5 h-2 overflow-hidden rounded-full bg-stone-200 dark:bg-stone-800"
            role="progressbar"
            aria-valuenow={pct}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-label={running}
          >
            <div className="h-full rounded-full bg-accent transition-[width] duration-700" style={{ width: `${pct}%` }} />
          </div>
          <p className="mt-1 text-xs text-stone-500">
            {t.fnsCalls(n(p?.calls), n(p?.planned))} · {t.fnsRows(n(p?.rows))}
            {p?.failed ? <span className="text-red-700 dark:text-red-400"> · {t.fnsFailedCalls(p.failed)}</span> : null}
            {p?.window ? ` · ${p.window}` : ""} · {t.fnsStarted(when(h.current.started_at))}
          </p>
        </div>
      )}

      {open && (
        <div className="mt-3 grid gap-1 text-sm sm:grid-cols-2">
          <p>
            {t.fnsHistory(h.history.loaded, h.history.total)}
            {h.history.from && (
              <span className="text-stone-500">
                {" "}· {t.fnsHistoryFrom(new Intl.DateTimeFormat(INTL_LOCALE[locale], { dateStyle: "medium", timeZone: "UTC" }).format(new Date(h.history.from)))}
              </span>
            )}
          </p>
          {h.state !== "running" && (
            <p className="sm:text-right">
              {h.next_at === null ? t.fnsState.paused : h.state === "queued" || new Date(h.next_at) <= new Date() ? t.fnsNextNow : t.fnsNext(when(h.next_at))}
            </p>
          )}
        </div>
      )}
      {h.service_silent && (
        <p role="alert" className="mt-2 text-sm text-amber-700 dark:text-amber-400">{t.fnsServiceSilent}</p>
      )}
      {open && (
        <>
          {h.last && <RunLine run={h.last} when={when} label={t.fnsLast} />}

          <button className="mt-2 text-sm text-accent hover:underline" onClick={showRuns}>{runs ? t.fnsHideRuns : t.fnsShowRuns}</button>
          {runs && (
            <ul className="mt-2 space-y-1 border-l-2 border-stone-200 pl-3 dark:border-stone-800">
              {runs.length === 0 && <li className="text-sm text-stone-500">{t.fnsNoRuns}</li>}
              {runs.map((r) => <li key={r.id}><RunLine run={r} when={when} /></li>)}
            </ul>
          )}
        </>
      )}
    </li>
  );
}

function RunLine({ run, when, label }: { run: FnsRun; when: (iso: string) => string; label?: string }) {
  const { t, locale } = useI18n();
  const color = { ok: "text-emerald-700 dark:text-emerald-400", partial: "text-amber-700 dark:text-amber-400", failed: "text-red-700 dark:text-red-400", running: "text-blue-700 dark:text-blue-300" }[run.status];
  return (
    <div className="mt-2 text-sm">
      <p>
        {label && <span className="font-medium">{label}: </span>}
        <span className={`font-medium ${color}`}>{t.fnsRunStatus[run.status]}</span>
        <span className="text-stone-500">
          {" "}· {when(run.started_at)}
          {run.chosen_days ? ` · ${t.fnsChosenDays}` : run.backfill ? ` · ${t.fnsFirst}` : ""} · {t.fnsRows(formatNumber(run.rows, locale))}
          {run.failed_calls ? ` · ${t.fnsFailedCalls(run.failed_calls)}` : ""}
        </span>
      </p>
      {run.errors.length > 0 && (
        <details className="mt-1">
          <summary className="cursor-pointer text-xs text-stone-500">{t.fnsRetry}</summary>
          <ul className="mt-1 space-y-0.5 text-xs text-red-700 dark:text-red-400">
            {run.errors.map((e, i) => <li key={i} className="break-words">{e}</li>)}
          </ul>
        </details>
      )}
    </div>
  );
}

const urlInput = { type: "url", inputMode: "url", maxLength: 300, autoComplete: "off" } as const;

/** The same web service URL for the hotels ticked. */
function UrlForm({ list, api, onCancel, onSaved }: { list: FnsList | null; api: Api; onCancel: () => void; onSaved: (n: number) => Promise<void> }) {
  const { t } = useI18n();
  const [url, setUrl] = useState("");
  const [ids, setIds] = useState<number[]>([]);
  const [busy, setBusy] = useState(false);
  return (
    <form
      className="mt-4 max-w-2xl space-y-4 text-sm"
      onSubmit={async (e) => {
        e.preventDefault();
        setBusy(true);
        const saved = await api("fns/url", "POST", { ids, base_url: url.trim() });
        setBusy(false);
        if (saved) await onSaved(saved.updated);
      }}
    >
      <h2 className="text-base font-semibold">{t.fnsUrlMany}</h2>
      <p className="text-stone-500">{t.fnsUrlManyIntro}</p>
      <div>
        <label className="block">
          <span className="font-medium">{t.fnsUrl}</span>
          <input {...urlInput} name="base_url" value={url} onChange={(e) => setUrl(e.target.value)} placeholder={list?.default_url} className={input} aria-describedby="fns-url-hint" />
        </label>
        <span id="fns-url-hint" className="mt-1 block text-xs text-stone-500">{t.fnsUrlHint(list?.default_url ?? "")}</span>
      </div>
      <fieldset>
        <legend className="font-medium">{t.colHotels}</legend>
        <HotelAccess hotels={list?.hotels ?? []} value={ids} onChange={setIds} />
      </fieldset>
      <div className="flex flex-wrap gap-2">
        <button type="submit" disabled={busy || ids.length === 0} className={primary}>{t.fnsUrlApply(ids.length)}</button>
        <button type="button" onClick={onCancel} className={button}>{t.cancel}</button>
      </div>
    </form>
  );
}

function HotelForm({
  hotel,
  list,
  api,
  onCancel,
  onSaved,
}: {
  hotel: FnsHotel | null;
  list: FnsList | null;
  api: Api;
  onCancel: () => void;
  onSaved: (isNew: boolean) => Promise<void>;
}) {
  const { t, locale } = useI18n();
  const [form, setForm] = useState<Form>(
    hotel
      ? {
          alojamiento_id: String(hotel.alojamiento_id), central_id: hotel.central_id ? String(hotel.central_id) : "", pms_id: hotel.pms_id === null ? "" : String(hotel.pms_id),
          zona: hotel.zona ?? "", base_url: hotel.base_url ?? "",
          code: hotel.code, name: hotel.name, city: hotel.city, country: hotel.country, timezone: hotel.timezone,
          moneda_id: hotel.moneda_id ? String(hotel.moneda_id) : "", currency: hotel.currency ?? "", sync_time: hotel.sync_time,
          backfill_days: String(hotel.backfill_days), fns_user: hotel.fns_user ?? "", fns_password: "", enabled: hotel.enabled,
        }
      : EMPTY(),
  );
  const [busy, setBusy] = useState(false);
  const [check, setCheck] = useState<{ ok: boolean; message: string; checks?: { name: string; ok: boolean; message: string }[] } | null>(null);
  const set = <K extends keyof Form>(key: K, value: Form[K]) => setForm((f) => ({ ...f, [key]: value }));
  const field = (key: keyof Omit<Form, "enabled">, label: string, extra: Record<string, unknown> = {}, hint?: string) => (
    <div className="text-sm">
      <label className="block">
        <span className="font-medium">{label}</span>
        <input
          name={key}
          value={form[key]}
          onChange={(e) => set(key, e.target.value)}
          className={input}
          aria-describedby={hint ? `fns-${key}-hint` : undefined}
          {...extra}
        />
      </label>
      {hint && <span id={`fns-${key}-hint`} className="mt-1 block text-xs text-stone-500">{hint}</span>}
    </div>
  );
  const id = { inputMode: "numeric", pattern: ID.source, maxLength: 10 };
  const optional = { ...id, pattern: OPTIONAL_ID.source };
  const ownAccount = form.fns_user.trim() !== "";
  const accountHint = list?.default_account ? t.fnsAccountDefault : t.fnsAccountRequired;

  return (
    <form
      className="mt-4 max-w-2xl space-y-5"
      onSubmit={async (e) => {
        e.preventDefault();
        setBusy(true);
        const saved = hotel ? await api(`fns/hotels/${hotel.id}`, "PATCH", body(form, true)) : await api("fns/hotels", "POST", body(form, false));
        setBusy(false);
        if (saved) await onSaved(!hotel);
      }}
    >
      <h2 className="text-base font-semibold">{hotel ? t.fnsEdit : t.fnsAdd}</h2>

      <fieldset className="space-y-3">
        <legend className="text-sm font-semibold text-stone-600 dark:text-stone-300">{t.fnsSectionIds}</legend>
        <div className="grid gap-4 sm:grid-cols-2">
          {field("alojamiento_id", t.fnsAlojamientoId, { ...id, required: true })}
          {field("central_id", t.fnsCentralIdOptional, optional)}
          {field("pms_id", t.fnsPmsId, optional)}
          {field("zona", t.fnsZona, { maxLength: 100, autoCapitalize: "none", spellCheck: false }, t.fnsZonaHint)}
        </div>
        {field("base_url", t.fnsUrl, { ...urlInput, placeholder: list?.default_url }, t.fnsUrlHint(list?.default_url ?? ""))}
      </fieldset>

      <fieldset className="space-y-3">
        <legend className="text-sm font-semibold text-stone-600 dark:text-stone-300">{t.fnsSectionAccount}</legend>
        <div className="grid gap-4 sm:grid-cols-2">
          {field("fns_user", t.fnsUser, { autoComplete: "off", maxLength: 200, required: !list?.default_account })}
          {field("fns_password", t.fnsPassword, {
            type: "password", autoComplete: "new-password", maxLength: 200,
            required: ownAccount && !(hotel?.has_password && hotel.fns_user === form.fns_user.trim()),
            disabled: !ownAccount && !!list?.default_account,
          }, hotel?.has_password && ownAccount ? t.fnsPasswordKeep : undefined)}
        </div>
        <p className="text-xs text-stone-500">{accountHint}</p>
        {ownAccount && list && !list.can_save_passwords && <p className="text-xs text-amber-700 dark:text-amber-400">{t.fnsNoSecretKey}</p>}
        <div className="flex flex-wrap items-center gap-3">
          <button
            type="button"
            className={button}
            disabled={!ID.test(form.alojamiento_id) || check?.message === t.fnsChecking}
            onClick={async () => {
              setCheck({ ok: true, message: t.fnsChecking });
              const r = await api("fns/check", "POST", {
                alojamiento_id: Number(form.alojamiento_id),
                central_id: optionalId(form.central_id) ?? undefined,
                pms_id: pmsId(form.pms_id) ?? undefined,
                zona: form.zona.trim() || undefined,
                base_url: form.base_url.trim() || undefined,
                language: locale,
                fns_user: form.fns_user.trim() || undefined,
                fns_password: form.fns_password || undefined,
                hotel: hotel?.id,
              });
              setCheck(r ?? null);
            }}
          >
            {t.fnsCheck}
          </button>
          {check && (
            <span role="status" data-testid="fns-check" className={`text-sm ${!check.ok ? "text-red-700 dark:text-red-400" : check.checks?.some((c) => !c.ok) ? "text-amber-700 dark:text-amber-400" : "text-emerald-700 dark:text-emerald-400"}`}>
              {check.message}
            </span>
          )}
        </div>
        {check?.checks && check.checks.length > 0 && (
          <ul className="space-y-0.5 text-sm" data-testid="fns-check-list">
            {check.checks.map((c) => (
              <li key={c.name} className="flex gap-2">
                <span aria-hidden="true" className={c.ok ? "text-emerald-600" : "text-red-600"}>{c.ok ? "✓" : "✕"}</span>
                <span className="font-medium">{c.name}:</span>
                <span className="text-stone-600 dark:text-stone-400">{c.message}</span>
              </li>
            ))}
          </ul>
        )}
      </fieldset>

      <fieldset className="space-y-3">
        <legend className="text-sm font-semibold text-stone-600 dark:text-stone-300">{t.fnsSectionHotel}</legend>
        <div className="grid gap-4 sm:grid-cols-2">
          {field("name", t.fieldName, { required: true, maxLength: 200 })}
          {field("code", t.fnsCode, { required: true, pattern: "[A-Za-z0-9_\\-]{2,12}", maxLength: 12 }, t.fnsCodeHint)}
          {field("city", t.colCity, { maxLength: 100 })}
          {field("country", t.fnsCountry, { maxLength: 100 })}
          {field("timezone", t.fnsTimezone, { required: true, maxLength: 64, list: "fns-zones" }, t.fnsTimezoneHint)}
        </div>
        <datalist id="fns-zones">
          {["America/Bogota", "America/Mexico_City", "America/Lima", "America/Santiago", "America/Argentina/Buenos_Aires", "America/New_York", "Europe/Madrid", "Europe/Lisbon", "Atlantic/Canary", "UTC"].map((z) => (
            <option key={z} value={z} />
          ))}
        </datalist>
        <div className="grid gap-4 sm:grid-cols-2">
          {field("moneda_id", t.fnsMonedaId, optional)}
          {field("currency", t.fnsCurrency, { pattern: "[A-Za-z]{3}", maxLength: 3 })}
        </div>
        <p className="text-xs text-stone-500">{t.fnsCurrencyHint}</p>
      </fieldset>

      <fieldset className="space-y-3">
        <legend className="text-sm font-semibold text-stone-600 dark:text-stone-300">{t.fnsSectionImport}</legend>
        <div className="grid gap-4 sm:grid-cols-2">
          {field("sync_time", t.fnsSyncTime, { type: "time", required: true })}
          {field("backfill_days", t.fnsBackfill, { type: "number", min: 1, max: 3660, required: true })}
        </div>
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" name="enabled" checked={form.enabled} onChange={(e) => set("enabled", e.target.checked)} />
          {t.fnsEnabled}
        </label>
      </fieldset>

      <div className="flex flex-wrap gap-2">
        <button type="submit" disabled={busy} className={primary}>{hotel ? t.save : t.fnsSaveNew}</button>
        <button type="button" onClick={onCancel} className={button}>{t.cancel}</button>
      </div>
    </form>
  );
}
