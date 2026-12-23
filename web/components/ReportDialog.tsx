"use client";

import { useEffect, useRef, useState } from "react";
import { MAX_RECIPIENTS, recipientOf, zoneCity, type Recipient, type Schedule } from "@/lib/reports";
import { Icon } from "./Icons";
import { useI18n } from "./I18n";
import Modal from "./Modal";

export type ReportDraft = {
  title: string;
  question: string;
  schedule: Schedule;
  weekday: number;
  time: string;
  timezone: string | null;
  recipients: Recipient[];
  document?: { file_id?: string; filename: string }; // the document a task makes again
  asked?: { hotel: string | null; period: string }; // what the answer it comes from was about
};

/** How the window is used: keeping an answer's question as a report (emailing it is optional), or a
 * scheduled task: a new one, or one being changed. */
export type ReportMode = "save" | "schedule" | "edit";

/** Saves a report or a scheduled task: its name, what it asks, when it runs and who gets it. */
export default function ReportDialog({
  mode,
  draft,
  user,
  schedulingAvailable,
  whatsappSimulated,
  onSave,
  onClose,
}: {
  mode: ReportMode;
  draft: ReportDraft;
  user: string | null;
  schedulingAvailable: boolean;
  whatsappSimulated: boolean;
  onSave: (draft: ReportDraft) => Promise<string | null>; // an error to show, or null when saved
  onClose: () => void;
}) {
  const { t } = useI18n();
  const [value, setValue] = useState(draft);
  const [adding, setAdding] = useState("");
  const [recipientError, setRecipientError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const titleRef = useRef<HTMLInputElement>(null);
  const addRef = useRef<HTMLInputElement>(null);
  const heading = mode === "save" ? t.saveReport : mode === "schedule" ? t.scheduleTask : t.editTask;
  const scheduled = schedulingAvailable && value.schedule !== "none";
  const change = (part: Partial<ReportDraft>) => setValue((v) => ({ ...v, ...part }));

  useEffect(() => {
    titleRef.current?.select();
  }, []);

  /** The recipients with what's typed in the box added, or null (and says why) if it isn't valid. */
  function withTyped(): Recipient[] | null {
    if (!adding.trim()) return value.recipients;
    const added = recipientOf(adding);
    const problem = !added
      ? t.taskRecipientInvalid
      : value.recipients.length >= MAX_RECIPIENTS
        ? t.taskRecipientsMax(MAX_RECIPIENTS)
        : null;
    if (problem || !added) {
      setRecipientError(problem);
      addRef.current?.focus();
      return null;
    }
    const next = value.recipients.some((r) => r.address === added.address) ? value.recipients : [...value.recipients, added];
    change({ recipients: next });
    setAdding("");
    return next;
  }

  async function save() {
    const recipients = scheduled ? withTyped() : value.recipients;
    if (!recipients) return;
    if (scheduled && !recipients.length) {
      setRecipientError(t.taskNoRecipient);
      addRef.current?.focus();
      return;
    }
    setSaving(true);
    setError(await onSave({ ...value, recipients, title: value.title.trim() || draft.title || value.question.trim().slice(0, 80) }));
    setSaving(false);
  }

  const field =
    "w-full rounded-lg border border-stone-300 bg-white px-3 py-2 text-sm max-sm:text-base focus:border-accent dark:border-stone-700 dark:bg-stone-950";
  const small = "rounded-lg border border-stone-300 bg-white px-2 py-1.5 text-sm max-sm:min-h-11 max-sm:text-base dark:border-stone-700 dark:bg-stone-950";
  const schedules: Schedule[] = mode === "save" ? ["none", "daily", "weekly", "monthly"] : ["daily", "weekly", "monthly"];
  // A task can't be made without email; a report can still be kept.
  const blocked = mode === "schedule" && !schedulingAvailable;
  return (
    <Modal label={heading} onClose={onClose} className="items-end justify-center pb-[calc(0.75rem+env(safe-area-inset-bottom))] sm:items-center">
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (!saving && !blocked) save();
        }}
        className="max-h-full w-full max-w-md space-y-4 overflow-y-auto overscroll-contain rounded-2xl bg-white p-5 shadow-2xl dark:bg-stone-900"
      >
        <h2 className="text-lg font-semibold">{heading}</h2>
        <label className="block space-y-1 text-sm">
          <span className="font-medium">{t.reportName}</span>
          <input ref={titleRef} autoFocus value={value.title} maxLength={200} onChange={(e) => change({ title: e.target.value })} className={field} />
        </label>
        {mode === "save" ? (
          <div className="text-sm">
            <p className="text-stone-500">{t.reportQuestion}</p>
            <p className="mt-1 rounded-lg bg-stone-100 px-3 py-2 whitespace-pre-line dark:bg-stone-800">{value.question}</p>
          </div>
        ) : (
          <div className="space-y-1 text-sm">
            <label className="block space-y-1">
              <span className="font-medium">{t.taskRequest}</span>
              <textarea
                required
                value={value.question}
                maxLength={8000}
                rows={3}
                onChange={(e) => change({ question: e.target.value })}
                aria-describedby="task-request-hint"
                className={field}
              />
            </label>
            <p id="task-request-hint" className="text-xs text-stone-600 dark:text-stone-400">{t.taskRequestHint}</p>
          </div>
        )}
        {value.document && (
          <p className="flex items-start gap-2 rounded-lg border border-blue-100 bg-blue-50 px-3 py-2 text-sm text-blue-900 dark:border-blue-950 dark:bg-blue-950/50 dark:text-blue-100" data-testid="task-document">
            <Icon name="doc" className="mt-0.5 size-4" />
            <span className="min-w-0 break-words">{t.taskDocument(value.document.filename)}</span>
          </p>
        )}
        {schedulingAvailable ? (
          <>
            <fieldset className="space-y-2 text-sm">
              <legend className="mb-1 font-medium">{mode === "save" ? t.emailIt : t.taskWhen}</legend>
              {schedules.map((s) => (
                <label key={s} className="flex items-center gap-2 max-sm:min-h-8">
                  <input type="radio" name="schedule" value={s} checked={value.schedule === s} onChange={() => change({ schedule: s })} className="accent-blue-600" />
                  {t.schedules[s]}
                </label>
              ))}
              {scheduled && (
                <div className="flex flex-wrap items-center gap-2 pt-1">
                  {value.schedule === "weekly" && (
                    <select value={value.weekday} onChange={(e) => change({ weekday: Number(e.target.value) })} aria-label={t.weekdayLabel} className={small}>
                      {t.weekdays.map((d, i) => (
                        <option key={d} value={i}>
                          {d}
                        </option>
                      ))}
                    </select>
                  )}
                  <input type="time" required value={value.time} onChange={(e) => change({ time: e.target.value })} aria-label={t.taskTime} className={small} />
                  {value.timezone && <span className="text-stone-600 dark:text-stone-400">{t.taskZone(zoneCity(value.timezone))}</span>}
                </div>
              )}
            </fieldset>
            {scheduled && (
              <div className="space-y-1.5 text-sm">
                <p id="task-to" className="font-medium">{t.taskTo}</p>
                {value.recipients.length > 0 && (
                  <ul className="flex flex-wrap gap-1.5" aria-labelledby="task-to">
                    {value.recipients.map((r) => (
                      <li key={r.address} className="flex max-w-full items-center gap-1 rounded-full bg-stone-100 py-0.5 pl-3 pr-1 dark:bg-stone-800" data-testid="recipient">
                        <span className="truncate">
                          {r.address}
                          {r.address === user && <span className="text-stone-600 dark:text-stone-400"> ({t.taskMe})</span>}
                        </span>
                        <button
                          type="button"
                          onClick={() => {
                            change({ recipients: value.recipients.filter((x) => x.address !== r.address) });
                            addRef.current?.focus();
                          }}
                          aria-label={t.taskRemoveRecipient(r.address)}
                          title={t.taskRemoveRecipient(r.address)}
                          className="flex size-7 shrink-0 items-center justify-center rounded-full text-stone-500 max-sm:size-9 hover:bg-stone-200 dark:hover:bg-stone-700"
                        >
                          <Icon name="close" className="size-3.5" />
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
                <div className="flex gap-2">
                  <input
                    ref={addRef}
                    value={adding}
                    onChange={(e) => {
                      setAdding(e.target.value);
                      setRecipientError(null);
                    }}
                    onKeyDown={(e) => {
                      if (e.key !== "Enter" || !adding.trim()) return;
                      e.preventDefault(); // adds this one; the form is sent with its button
                      withTyped();
                    }}
                    placeholder={t.taskAddRecipient}
                    aria-label={t.taskAddRecipient}
                    aria-invalid={!!recipientError}
                    aria-describedby={recipientError ? "recipient-error" : undefined}
                    autoCapitalize="none"
                    autoCorrect="off"
                    spellCheck={false}
                    className={field}
                  />
                  <button type="button" onClick={withTyped} disabled={!adding.trim()} className="shrink-0 rounded-lg border border-stone-300 px-3 text-sm font-medium disabled:opacity-50 dark:border-stone-700">
                    {t.taskAdd}
                  </button>
                </div>
                {recipientError && <p id="recipient-error" role="alert" className="text-red-700 dark:text-red-400">{recipientError}</p>}
                {whatsappSimulated && value.recipients.some((r) => r.channel === "whatsapp") && (
                  <p className="text-amber-800 dark:text-amber-300">{t.taskWhatsappSimulated}</p>
                )}
              </div>
            )}
          </>
        ) : (
          <p className="text-sm text-stone-600 dark:text-stone-400" data-testid="no-email">{t.scheduleNeedsEmail}</p>
        )}
        {error && <p role="alert" className="text-sm text-red-700 dark:text-red-400">{error}</p>}
        <div className="flex justify-end gap-2">
          <button type="button" onClick={onClose} className="rounded-lg border border-stone-200 px-4 py-1.5 text-sm max-sm:min-h-11 dark:border-stone-700">
            {blocked ? t.close : t.cancel}
          </button>
          {!blocked && (
            <button type="submit" disabled={saving} className="rounded-lg bg-accent px-4 py-1.5 text-sm font-medium text-white max-sm:min-h-11 disabled:opacity-50">
              {mode === "schedule" ? t.scheduleIt : t.save}
            </button>
          )}
        </div>
      </form>
    </Modal>
  );
}
