"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { Account, Delivery, Hotel } from "@/lib/agent";
import { matches, sorted } from "@/lib/grid";
import AiPanel from "./AiPanel";
import { ConfirmDialog } from "./ConfirmDialog";
import Copy from "./Copy";
import FnsDays from "./FnsDays";
import FnsLog from "./FnsLog";
import FnsPanel from "./FnsPanel";
import { ColumnHead, gridBox, gridButton, gridField, gridHead, Labelled, PlainHead } from "./Grid";
import HotelAccess from "./HotelAccess";
import { useI18n } from "./I18n";
import { GoliattMark } from "./Logo";
import MailPanel from "./MailPanel";
import Modal from "./Modal";

const MAX_ID = 2_147_483_647;
const TABS = ["users", "hotels", "fns", "days", "log", "ai", "mail"] as const;
type Tab = (typeof TABS)[number];

type Form = {
  name: string;
  email: string;
  phone: string;
  uniqueid: string;
  notes: string;
  is_admin: boolean;
  active: boolean;
  hotel_ids: number[];
};

const EMPTY: Form = {
  name: "", email: "", phone: "", uniqueid: "", notes: "", is_admin: false, active: true, hotel_ids: [],
};

const input =
  "mt-1 w-full rounded-lg border border-stone-300 bg-white px-3 py-2 text-sm focus:border-accent dark:border-stone-700 dark:bg-stone-900";
const button = "rounded-lg border border-stone-200 px-3 py-1.5 text-sm hover:bg-stone-100 dark:border-stone-700 dark:hover:bg-stone-900";
const primary = "rounded-lg bg-accent px-4 py-1.5 text-sm font-medium text-white hover:opacity-90 disabled:opacity-50";

export default function AdminPanel({ me }: { me: Account }) {
  const { t, locale } = useI18n();
  const [tab, setTab] = useState<Tab>("users");
  const [deleting, setDeleting] = useState<Account | null>(null);
  const [handover, setHandover] = useState<{ name: string; delivery: Delivery } | null>(null);

  // The open tab is kept in the address (?tab=…), so reloading or sharing the link keeps it.
  useEffect(() => {
    const wanted = new URL(window.location.href).searchParams.get("tab");
    if ((TABS as readonly string[]).includes(wanted ?? "")) setTab(wanted as Tab);
  }, []);
  function showTab(key: Tab, focus = false) {
    setTab(key);
    setNotice(null);
    const url = new URL(window.location.href);
    if (key === "users") url.searchParams.delete("tab");
    else url.searchParams.set("tab", key);
    window.history.replaceState(null, "", url);
    if (focus) document.getElementById(`tab-${key}`)?.focus();
  }
  const [users, setUsers] = useState<Account[]>([]);
  const [passwords, setPasswords] = useState(true); // false when they sign in with an identity provider
  const [hotels, setHotels] = useState<Hotel[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  // null: no form; "new": creating; a user: editing them.
  const [editing, setEditing] = useState<Account | "new" | null>(null);

  /** The fields a request was refused for (the agent's validation errors), in words. */
  const invalid = useCallback(
    (detail: unknown) => {
      if (tab === "users" || !Array.isArray(detail)) return t.invalidFields;
      const names = detail.map((d) => d?.loc?.at?.(-1)).filter((n): n is string => typeof n === "string");
      return t.checkFields([...new Set(names)].map((n) => t.fieldNames[n] ?? n).join(", "));
    },
    [t, tab],
  );

  /** Calls the admin API; returns the JSON body, or null after showing the error. A call nobody asked
      for, in the background, leaves the error in sight. */
  const api = useCallback(
    async (path: string, method = "GET", body?: unknown, background = false) => {
      if (!background) setError(null);
      try {
        const r = await fetch(`/api/admin/${path}`, {
          method,
          headers: body === undefined ? {} : { "content-type": "application/json" },
          body: body === undefined ? undefined : JSON.stringify(body),
        });
        if (r.status === 204) return {};
        const data = await r.json().catch(() => ({}));
        if (!r.ok) {
          setError(typeof data.detail === "string" ? data.detail : r.status >= 500 ? t.serverFailed(r.status) : invalid(data.detail));
          return null;
        }
        return data;
      } catch {
        setError(t.serviceUnreachable);
        return null;
      }
    },
    [t, invalid],
  );

  const load = useCallback(async () => {
    const [u, h] = await Promise.all([api("users"), api("hotels")]);
    if (u) {
      setUsers(u.users);
      setPasswords(u.passwords);
    }
    if (h) setHotels(h.hotels);
  }, [api]);

  useEffect(() => {
    load();
  }, [load]);

  /** After a change to a user: says whether they were emailed, or shows what to hand over. */
  async function savedUser(saved: Account & { delivery: Delivery | null }, done: string) {
    const { delivery } = saved;
    setNotice(delivery?.sent ? `${done} ${t.emailedTo(delivery.to)}` : done);
    if (delivery && !delivery.sent) setHandover({ name: saved.name, delivery });
    await load();
  }
  const status = (u: Account) =>
    [
      !u.active ? t.inactive : u.temporary_until ? t.notSignedInYet : t.active,
      u.two_factor ? "2FA" : "",
    ].filter(Boolean).join(" · ");

  const codes = (ids: number[]) =>
    hotels.filter((h) => ids.includes(h.id)).map((h) => h.code).join(", ") || t.noHotelsAssigned;

  return (
    <main className="mx-auto w-full max-w-5xl px-4 py-6">
      <header className="flex flex-wrap items-center gap-3">
        <GoliattMark />
        <h1 className="text-lg font-semibold">{t.adminTitle}</h1>
        <a href="/" className="ml-auto text-sm text-accent hover:underline">{t.backToChat}</a>
      </header>

      <div role="tablist" aria-label={t.adminTitle} className="mt-6 flex gap-1 overflow-x-auto border-b border-stone-200 dark:border-stone-800">
        {TABS.map((key, i) => (
          <button
            key={key}
            id={`tab-${key}`}
            role="tab"
            aria-selected={tab === key}
            aria-controls="admin-panel"
            tabIndex={tab === key ? 0 : -1}
            onClick={() => showTab(key)}
            onKeyDown={(e) => {
              const to = { ArrowRight: i + 1, ArrowLeft: i - 1, Home: 0, End: TABS.length - 1 }[e.key];
              if (to === undefined) return;
              e.preventDefault();
              showTab(TABS[(to + TABS.length) % TABS.length], true);
            }}
            className={`-mb-px shrink-0 whitespace-nowrap border-b-2 px-3 py-2 text-sm -outline-offset-2 ${tab === key ? "border-accent font-medium" : "border-transparent text-stone-500 hover:text-stone-800 dark:hover:text-stone-200"}`}
          >
            {{ users: t.usersTab, hotels: t.hotelsTab, fns: t.fnsTab, days: t.daysTab, log: t.logTab, ai: t.aiTab, mail: t.mailTab }[key]}
          </button>
        ))}
      </div>

      {/* In sight also when the button pressed is far down the page. */}
      {error && (
        <p role="alert" className="sticky top-2 z-10 mt-4 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-800 dark:border-red-900 dark:bg-red-950 dark:text-red-300">
          {error}
        </p>
      )}
      {notice && !error && (
        <p role="status" className="sticky top-2 z-10 mt-4 rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2 text-sm text-emerald-800 dark:border-emerald-900 dark:bg-emerald-950 dark:text-emerald-300">
          {notice}
        </p>
      )}

      <div id="admin-panel" role="tabpanel" aria-labelledby={`tab-${tab}`}>
      {tab === "days" ? (
        <FnsDays api={api} onNotice={setNotice} />
      ) : tab === "log" ? (
        <FnsLog api={api} />
      ) : tab === "ai" ? (
        <AiPanel api={api} onNotice={setNotice} />
      ) : tab === "mail" ? (
        <MailPanel api={api} email={me.email} onNotice={setNotice} />
      ) : tab === "fns" ? (
        <FnsPanel api={api} onNotice={setNotice} />
      ) : tab === "users" ? (
        editing ? (
          <UserForm
            key={editing === "new" ? "new" : editing.id}
            user={editing === "new" ? null : editing}
            me={me}
            hotels={hotels}
            onCancel={() => setEditing(null)}
            onSubmit={async (form) => {
              const body = { ...form, language: locale };
              const saved = editing === "new" ? await api("users", "POST", body) : await api(`users/${editing.id}`, "PATCH", body);
              if (!saved) return;
              setEditing(null);
              await savedUser(saved, editing === "new" ? t.userCreated : t.saved);
            }}
            passwords={passwords}
            onReset={async (what) => {
              if (editing === "new") return;
              const saved = await api(`users/${editing.id}/reset-${what}`, "POST", { language: locale });
              if (!saved) return;
              setEditing(saved); // the form stays open, with what they were changing
              await savedUser(saved, what === "password" ? t.passwordWasReset(saved.name) : t.twoFactorWasReset(saved.name));
            }}
            onDelete={
              editing !== "new" && editing.id !== me.id
                ? () => setDeleting(editing)
                : undefined
            }
          />
        ) : (
          <section className="mt-4">
            <button className={primary} onClick={() => { setNotice(null); setEditing("new"); }}>{t.newUser}</button>
            {/* Phones: one card per user (seven columns don't fit). */}
            <ul className="mt-4 space-y-2 sm:hidden">
              {users.map((u) => (
                <li key={u.id} className="rounded-xl border border-stone-200 p-3 text-sm dark:border-stone-800">
                  <div className="flex items-start gap-2">
                    <div className="min-w-0 flex-1">
                      <p className="font-medium">{u.name}</p>
                      <p className="truncate text-stone-600 dark:text-stone-400">{u.email}</p>
                    </div>
                    <button className={button} aria-label={`${t.edit} ${u.name}`} onClick={() => { setNotice(null); setEditing(u); }}>
                      {t.edit}
                    </button>
                  </div>
                  <p className="mt-1.5 text-xs text-stone-600 dark:text-stone-400">
                    {u.is_admin ? t.roleAdmin : t.roleUser} · {status(u)} · {u.is_admin ? t.allHotels : codes(u.hotel_ids)}
                    {u.uniqueid ? ` · ${u.uniqueid}` : ""}
                  </p>
                </li>
              ))}
            </ul>
            <div className={`mt-4 max-sm:hidden ${gridBox}`}>
              <table className="w-full text-left text-sm">
                <thead className={gridHead}>
                  <tr>
                    <PlainHead>{t.fieldName}</PlainHead>
                    <PlainHead>{t.fieldEmail}</PlainHead>
                    <PlainHead>{t.fieldUniqueId}</PlainHead>
                    <PlainHead>{t.roleLabel}</PlainHead>
                    <PlainHead>{t.colHotels}</PlainHead>
                    <PlainHead>{t.statusLabel}</PlainHead>
                    <PlainHead><span className="sr-only">{t.actions}</span></PlainHead>
                  </tr>
                </thead>
                <tbody>
                  {users.map((u) => (
                    <tr key={u.id} className="border-t border-stone-200 dark:border-stone-800">
                      <td className="px-3 py-2">{u.name}</td>
                      <td className="px-3 py-2">{u.email}</td>
                      <td className="px-3 py-2">{u.uniqueid ?? ""}</td>
                      <td className="px-3 py-2">{u.is_admin ? t.roleAdmin : t.roleUser}</td>
                      <td className="px-3 py-2">{u.is_admin ? t.allHotels : codes(u.hotel_ids)}</td>
                      <td className="px-3 py-2">{status(u)}</td>
                      <td className="px-3 py-2 text-right">
                        <button className={button} aria-label={`${t.edit} ${u.name}`} onClick={() => { setNotice(null); setEditing(u); }}>
                          {t.edit}
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {users.length === 0 && <p className="mt-4 text-sm text-stone-500">{t.noUsers}</p>}
          </section>
        )
      ) : (
        <HotelsTable
          hotels={hotels}
          onSave={async (hotel, values) => {
            const saved = await api(`hotels/${hotel.id}`, "PATCH", values);
            if (saved) {
              setHotels((hs) => hs.map((h) => (h.id === saved.id ? saved : h)));
              setNotice(t.saved);
            }
          }}
        />
      )}
      </div>
      {handover && <Handover {...handover} onClose={() => setHandover(null)} />}
      {deleting && (
        <ConfirmDialog
          text={t.confirmDeleteUser(deleting.name)}
          confirmLabel={t.deleteUser}
          onClose={() => setDeleting(null)}
          onConfirm={async () => {
            if (await api(`users/${deleting.id}`, "DELETE")) {
              setEditing(null);
              await load();
            }
          }}
        />
      )}
    </main>
  );
}

/** The email couldn't be sent: why, and the temporary password to give them, this once. */
function Handover({ name, delivery, onClose }: { name: string; delivery: Delivery; onClose: () => void }) {
  const { t } = useI18n();
  const password = delivery.temporary_password;
  return (
    <Modal label={t.notEmailedTitle(name)} onClose={onClose} className="items-end justify-center pb-[calc(0.75rem+env(safe-area-inset-bottom))] sm:items-center">
      <div className="w-full max-w-md space-y-3 rounded-2xl bg-white p-5 text-sm shadow-2xl dark:bg-stone-900">
        <h2 className="text-base font-semibold">{t.notEmailedTitle(name)}</h2>
        <p>{delivery.problem}</p>
        {password ? (
          <>
            <p>{t.handOver}</p>
            <p className="flex flex-wrap items-center gap-2">
              <code data-testid="temporary-password" className="rounded bg-stone-100 px-3 py-1.5 font-mono text-base dark:bg-stone-800">{password}</code>
              <Copy text={password} />
            </p>
          </>
        ) : (
          <p>{t.tellThem}</p>
        )}
        <div className="flex justify-end">
          <button autoFocus onClick={onClose} className={primary}>{t.close}</button>
        </div>
      </div>
    </Modal>
  );
}

function UserForm({
  user,
  me,
  hotels,
  passwords,
  onCancel,
  onSubmit,
  onReset,
  onDelete,
}: {
  user: Account | null;
  me: Account;
  hotels: Hotel[];
  passwords: boolean;
  onCancel: () => void;
  onSubmit: (form: Form) => Promise<void>;
  onReset: (what: "password" | "two-factor") => Promise<void>;
  onDelete?: () => void;
}) {
  const { t } = useI18n();
  const [form, setForm] = useState<Form>(
    user
      ? {
          name: user.name, email: user.email, phone: user.phone ?? "", uniqueid: user.uniqueid ?? "",
          notes: user.notes ?? "", is_admin: user.is_admin, active: user.active, hotel_ids: user.hotel_ids,
        }
      : EMPTY,
  );
  const [busy, setBusy] = useState(false);
  const [errors, setErrors] = useState<Partial<Record<keyof Form, string>>>({});
  const [dirty, setDirty] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const [resetting, setResetting] = useState<"password" | "two-factor" | null>(null);
  const formRef = useRef<HTMLFormElement>(null);
  const self = user?.id === me.id;
  const set = <K extends keyof Form>(key: K, value: Form[K]) => {
    setForm((f) => ({ ...f, [key]: value }));
    setDirty(true);
    setErrors((e) => (e[key] ? { ...e, [key]: undefined } : e));
  };

  // Closing or reloading the tab with changes not saved asks first.
  useEffect(() => {
    if (!dirty) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty]);

  /** What's wrong with each field, in words, shown under it. */
  function problems(): Partial<Record<keyof Form, string>> {
    const found: Partial<Record<keyof Form, string>> = {};
    if (!form.name.trim()) found.name = t.fieldRequired;
    if (!form.email.trim()) found.email = t.fieldRequired;
    else if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(form.email.trim())) found.email = t.emailInvalid;
    return found;
  }

  const fieldError = (key: keyof Form) =>
    errors[key] ? (
      <span id={`${key}-error`} className="mt-1 block text-xs text-red-700 dark:text-red-400">
        {errors[key]}
      </span>
    ) : null;
  const invalidProps = (key: keyof Form, hint?: string) => ({
    "aria-invalid": errors[key] ? true : undefined,
    "aria-describedby": [errors[key] ? `${key}-error` : "", hint ?? ""].filter(Boolean).join(" ") || undefined,
  });
  const text = (key: "name" | "email" | "phone" | "uniqueid", label: string, extra: object = {}) => (
    <label className="block text-sm">
      <span className="font-medium">{label}</span>
      <input
        name={key}
        value={form[key]}
        onChange={(e) => set(key, e.target.value)}
        className={`${input} ${errors[key] ? "border-red-600 dark:border-red-500" : ""}`}
        {...invalidProps(key)}
        {...extra}
      />
      {fieldError(key)}
    </label>
  );

  return (
    <form
      ref={formRef}
      noValidate
      className="mt-4 max-w-2xl space-y-4"
      onSubmit={async (e) => {
        e.preventDefault();
        const found = problems();
        setErrors(found);
        const first = Object.keys(found)[0];
        if (first) {
          formRef.current?.querySelector<HTMLElement>(`[name="${first}"]`)?.focus();
          return;
        }
        setBusy(true);
        await onSubmit(form);
        setBusy(false);
      }}
    >
      <h2 className="text-base font-semibold">{user ? t.editUser : t.newUser}</h2>
      <div className="grid gap-4 sm:grid-cols-2">
        {text("name", t.fieldName, { required: true, maxLength: 200 })}
        {text("email", t.fieldEmail, { required: true, type: "email", maxLength: 254 })}
        {text("phone", t.fieldPhone, { type: "tel", maxLength: 40 })}
        {text("uniqueid", t.fieldUniqueId, { maxLength: 100 })}
      </div>
      <label className="block text-sm">
        <span className="font-medium">{t.fieldNotes}</span>
        <textarea name="notes" value={form.notes} onChange={(e) => set("notes", e.target.value)} rows={3} maxLength={2000} className={input} />
      </label>
      {!user && <p className="rounded-lg bg-stone-100 px-3 py-2 text-sm dark:bg-stone-900">{!form.active ? t.inactiveHint : passwords ? t.welcomeHint : t.welcomeHintProvider}</p>}

      <fieldset className="text-sm">
        <legend className="font-medium">{t.roleLabel}</legend>
        <label className="mt-1 flex items-center gap-2">
          <input type="checkbox" name="is_admin" checked={form.is_admin} disabled={self} onChange={(e) => set("is_admin", e.target.checked)} />
          {t.roleAdmin}
        </label>
        <span className="block text-xs text-stone-500">{t.adminHint}</span>
      </fieldset>
      <fieldset className="text-sm">
        <legend className="font-medium">{t.statusLabel}</legend>
        <label className="mt-1 flex items-center gap-2">
          <input type="checkbox" name="active" checked={form.active} disabled={self} onChange={(e) => set("active", e.target.checked)} />
          {t.active}
        </label>
      </fieldset>
      <fieldset className="text-sm">
        <legend className="font-medium">{t.hotelsLabel}</legend>
        {form.is_admin ? (
          <p className="mt-1 text-stone-500">{t.allHotels}</p>
        ) : (
          <>
            <HotelAccess hotels={hotels} value={form.hotel_ids} onChange={(ids) => set("hotel_ids", ids)} />
            {form.hotel_ids.length === 0 && <span className="mt-1 block text-xs text-amber-700 dark:text-amber-400">{t.noHotelsHint}</span>}
          </>
        )}
      </fieldset>

      {user && !self && passwords && user.active && (
        <fieldset className="text-sm">
          <legend className="font-medium">{t.signInSection}</legend>
          <p className="mt-1 text-xs text-stone-600 dark:text-stone-400">{user.two_factor ? t.twoFactorTurnedOn : t.twoFactorTurnedOff}</p>
          <div className="mt-2 flex flex-wrap gap-2">
            <button type="button" disabled={busy} onClick={() => setResetting("password")} className={button}>{t.resetPassword}</button>
            {user.two_factor && (
              <button type="button" disabled={busy} onClick={() => setResetting("two-factor")} className={button}>{t.resetTwoFactor}</button>
            )}
          </div>
        </fieldset>
      )}

      <div className="flex flex-wrap gap-2">
        <button type="submit" disabled={busy} className={primary}>{busy ? t.savingPassword : user || !form.active ? t.save : t.createUser}</button>
        <button type="button" onClick={() => (dirty ? setLeaving(true) : onCancel())} className={button}>{t.cancel}</button>
        {onDelete && (
          <button
            type="button"
            onClick={onDelete}
            className="ml-auto rounded-lg px-3 py-1.5 text-sm text-red-700 hover:bg-red-50 dark:text-red-400 dark:hover:bg-red-950/40"
          >
            {t.deleteUser}
          </button>
        )}
      </div>
      {resetting && user && (
        <ConfirmDialog
          text={resetting === "password" ? t.confirmResetPassword(user.name) : t.confirmResetTwoFactor(user.name)}
          confirmLabel={resetting === "password" ? t.resetPassword : t.resetTwoFactor}
          onClose={() => setResetting(null)}
          onConfirm={async () => {
            setBusy(true);
            await onReset(resetting);
            setBusy(false);
          }}
        />
      )}
      {leaving && (
        <ConfirmDialog text={t.discardChanges} confirmLabel={t.discard} onClose={() => setLeaving(false)} onConfirm={onCancel} />
      )}
    </form>
  );
}

const HOTEL_COLUMNS = ["code", "name", "city", "alojamiento_id", "pms_id"] as const;
type HotelColumn = (typeof HOTEL_COLUMNS)[number];
const NO_CITY = "-"; // the city filter's choice for hotels without one
const NO_HOTEL_FILTERS: Record<HotelColumn, string> = { code: "", name: "", city: "", alojamiento_id: "", pms_id: "" };

/** Every hotel with its IDs, sorted and filtered by any column. */
function HotelsTable({
  hotels,
  onSave,
}: {
  hotels: Hotel[];
  onSave: (hotel: Hotel, values: { alojamiento_id: number; pms_id: number }) => Promise<void>;
}) {
  const { t } = useI18n();
  const [filters, setFilters] = useState(NO_HOTEL_FILTERS);
  const [sort, setSort] = useState<{ column: HotelColumn; desc: boolean } | null>(null);
  const labels: Record<HotelColumn, string> = { code: t.colCode, name: t.colHotel, city: t.colCity, alojamiento_id: t.alojamientoId, pms_id: t.pmsId };
  const filter = (column: HotelColumn, value: string) => setFilters((f) => ({ ...f, [column]: value }));
  const filtered = HOTEL_COLUMNS.some((c) => filters[c].trim());
  const fits = (h: Hotel) =>
    HOTEL_COLUMNS.every((c) => (c === "city" && filters.city ? h.city === (filters.city === NO_CITY ? "" : filters.city) : matches(filters[c], String(h[c]))));
  const rows = sort ? sorted(hotels, (h) => h[sort.column], sort.desc) : hotels;
  const count = hotels.filter(fits).length;
  const cities = sorted([...new Set(hotels.map((h) => h.city))].filter(Boolean), (c) => c);

  return (
    <section className="mt-4 text-sm">
      <p className="text-stone-500">{t.idHint}</p>
      <div className="mt-3 flex min-h-9 flex-wrap items-center gap-3">
        <p role="status" className="tabular-nums text-stone-600 dark:text-stone-400">{t.hotelsShown(count, hotels.length)}</p>
        {filtered && <button type="button" className={gridButton} onClick={() => setFilters(NO_HOTEL_FILTERS)}>{t.gridClear}</button>}
      </div>
      <div role="region" aria-label={t.hotelsTab} tabIndex={0} className={`mt-2 ${gridBox}`}>
        <table className="w-full text-left">
          <thead className={gridHead}>
            <tr>
              {HOTEL_COLUMNS.map((c) => (
                <ColumnHead
                  key={c}
                  label={labels[c]}
                  sorted={sort?.column !== c ? null : sort.desc ? "descending" : "ascending"}
                  onSort={() => setSort({ column: c, desc: sort?.column === c && !sort.desc })}
                  filtered={filters[c].trim() !== ""}
                  onClear={() => filter(c, "")}
                >
                  <Labelled text={labels[c]}>
                    {c === "city" ? (
                      <select value={filters.city} onChange={(e) => filter(c, e.target.value)} className={gridField}>
                        <option value="">{t.gridAny}</option>
                        {hotels.some((h) => !h.city) && <option value={NO_CITY}>{t.noCity}</option>}
                        {cities.map((city) => <option key={city}>{city}</option>)}
                      </select>
                    ) : (
                      <input type="search" value={filters[c]} onChange={(e) => filter(c, e.target.value)} placeholder={t.gridContains} inputMode={c.endsWith("_id") ? "numeric" : undefined} className={gridField} />
                    )}
                  </Labelled>
                </ColumnHead>
              ))}
              <PlainHead><span className="sr-only">{t.actions}</span></PlainHead>
            </tr>
          </thead>
          <tbody>
            {/* The rows that don't match are hidden, not removed: they keep what was typed in them. */}
            {rows.map((h) => (
              <HotelRow key={`${h.id}-${h.alojamiento_id}-${h.pms_id}`} hotel={h} hidden={!fits(h)} onSave={onSave} />
            ))}
            {count === 0 && hotels.length > 0 && (
              <tr><td colSpan={HOTEL_COLUMNS.length + 1} className="px-3 py-6 text-center text-stone-600 dark:text-stone-400">{t.noHotelMatch}</td></tr>
            )}
          </tbody>
        </table>
      </div>
    </section>
  );
}

const validId = (value: string) => /^[1-9][0-9]{0,9}$/.test(value) && Number(value) <= MAX_ID;

function HotelRow({
  hotel,
  hidden,
  onSave,
}: {
  hotel: Hotel;
  hidden: boolean;
  onSave: (hotel: Hotel, values: { alojamiento_id: number; pms_id: number }) => Promise<void>;
}) {
  const { t } = useI18n();
  const [alojamiento, setAlojamiento] = useState(String(hotel.alojamiento_id));
  const [pms, setPms] = useState(String(hotel.pms_id));
  const changed = alojamiento !== String(hotel.alojamiento_id) || pms !== String(hotel.pms_id);
  const valid = validId(alojamiento) && validId(pms);
  const field = (label: string, value: string, onChange: (v: string) => void) => (
    <input
      aria-label={`${label} ${hotel.code}`}
      inputMode="numeric"
      value={value}
      onChange={(e) => onChange(e.target.value.trim())}
      aria-invalid={!validId(value)}
      title={validId(value) ? undefined : t.invalidId}
      className={`w-28 rounded-lg border bg-white px-2 py-1 focus:border-accent dark:bg-stone-900 ${validId(value) ? "border-stone-300 dark:border-stone-700" : "border-red-500"}`}
    />
  );
  return (
    <tr hidden={hidden} className="border-t border-stone-200 dark:border-stone-800">
      <td className="py-2 pl-3 pr-2 font-medium">{hotel.code}</td>
      <td className="px-2 py-2">{hotel.name}</td>
      <td className="px-2 py-2">{hotel.city}</td>
      <td className="px-2 py-2">{field(t.alojamientoId, alojamiento, setAlojamiento)}</td>
      <td className="px-2 py-2">{field(t.pmsId, pms, setPms)}</td>
      <td className="px-3 py-2 text-right">
        <button
          className={primary}
          disabled={!changed || !valid}
          aria-label={`${t.save} ${hotel.code}`}
          onClick={() => onSave(hotel, { alojamiento_id: Number(alojamiento), pms_id: Number(pms) })}
        >
          {t.save}
        </button>
      </td>
    </tr>
  );
}
