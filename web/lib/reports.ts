// Saved reports and scheduled tasks (the agent's /api/reports): a question asked again on fresh
// data, from the sidebar, or by itself every day, week or month with the answer sent by email.

import type { AssistantMessage, FileInfo, Message, UserMessage } from "./chat";
import { INTL_LOCALE, type Locale, type Messages } from "./i18n";
import type { Attachment } from "./uploads";

export type Schedule = "none" | "daily" | "weekly" | "monthly";

export type Recipient = { channel: "email" | "whatsapp"; address: string };

export type Report = {
  id: string;
  title: string;
  question: string;
  hotel: string | null;
  language: "en" | "es";
  schedule: Schedule;
  weekday: number; // for weekly: 0 = Monday
  time: string; // HH:MM on the clock of `timezone`
  timezone: string;
  recipients: Recipient[]; // none: the user's own email
  paused: boolean;
  document: string | null; // the name of the document it makes again
  next_run: number | null; // epoch seconds
  created: number;
  last_run: string | null; // ISO date and time (UTC)
  last_status: "ok" | "partial" | "error" | null;
  last_detail: string | null; // who didn't get it (partial), or why it failed (error)
};

export type ReportList = {
  reports: Report[];
  scheduling_available: boolean;
  send_time: string;
  whatsapp_simulated?: boolean; // no WhatsApp provider yet: those messages don't arrive
};

export const MAX_RECIPIENTS = 10;

const EMAIL = /^[^@\s,;<>]+@[^@\s,;<>]+\.[^@\s,;<>]+$/;
const PHONE = /^\+[1-9]\d{6,14}$/;

/** What someone typed as a recipient: an email address, or a WhatsApp number in international
 * format. Null if it's neither. The agent checks again. */
export function recipientOf(text: string): Recipient | null {
  const typed = text.trim();
  if (EMAIL.test(typed)) return { channel: "email", address: typed.toLowerCase() };
  const number = typed.replace(/[\s().-]/g, "").replace(/^00/, "+");
  return PHONE.test(number) ? { channel: "whatsapp", address: number } : null;
}

/** The request that gets the answer at `index` again on its own: its question and, for a follow-up
 * ("break that down by channel"), the questions before it. */
export function requestOf(messages: Message[], index: number, t: Messages): string {
  const asked = messages.slice(0, index).flatMap((m) => (m.role === "user" ? [m] : [])).reverse();
  // Google files are read again from their links, also the ones attached with the paperclip.
  const withLinks = (text: string, files: Attachment[] = []) =>
    [text, ...files.flatMap((f) => (f.link && !text.includes(f.link) ? [f.link] : []))].join("\n");
  const question = asked[0] ? withLinks(asked[0].text, asked[0].files) : "";
  const before = asked.slice(1);
  if (!before.length) return question;
  const earlier = before.slice(0, 5).reverse().map((m) => `- ${withLinks(m.text.length > 500 ? `${m.text.slice(0, 500)}…` : m.text, m.files)}`);
  return `${question}\n\n${t.taskEarlier}\n${earlier.join("\n")}`;
}

/** "Every Sunday at 9:00 PM", with the time as the rest of the site writes it. */
export function scheduleText(task: Pick<Report, "schedule" | "weekday" | "time">, t: Messages, locale: Locale): string {
  if (task.schedule === "none") return "";
  const [hour, minute] = task.time.split(":").map(Number);
  const time = new Intl.DateTimeFormat(INTL_LOCALE[locale], { timeStyle: "short" }).format(new Date(2026, 0, 1, hour, minute));
  return t.scheduleText[task.schedule](time, task.weekday);
}

/** "Sun, Dec 27, 9:00 PM", on the task's clock. */
export function runTime(when: number | string, timezone: string, locale: Locale): string {
  const date = typeof when === "number" ? new Date(when * 1000) : new Date(when);
  if (Number.isNaN(date.getTime())) return "";
  const options: Intl.DateTimeFormatOptions = {
    weekday: "short", day: "numeric", month: "short", hour: "numeric", minute: "2-digit",
  };
  try {
    return new Intl.DateTimeFormat(INTL_LOCALE[locale], { ...options, timeZone: timezone }).format(date);
  } catch {
    return new Intl.DateTimeFormat(INTL_LOCALE[locale], options).format(date); // a zone this browser doesn't know
  }
}

export type RunOutcome = "never" | "ok" | "partial" | "error";

/** How a task's last run went, or null for one sent before results were kept. */
export function lastRun(task: Report, t: Messages, locale: Locale): { text: string; outcome: RunOutcome } | null {
  if (!task.last_run) return { text: t.taskNever, outcome: "never" };
  if (!task.last_status) return null;
  const when = runTime(task.last_run, task.timezone, locale);
  if (task.last_status === "ok") return { text: t.taskLastOk(when), outcome: "ok" };
  if (task.last_status === "partial") return { text: t.taskLastPartial(when, task.last_detail ?? ""), outcome: "partial" };
  return { text: t.taskLastFailed(when, t.taskErrors[task.last_detail ?? ""] ?? t.taskErrors.answer), outcome: "error" };
}

/** "America/Mexico_City" as people say it: "Mexico City". */
export const zoneCity = (timezone: string) => (timezone.split("/").pop() ?? timezone).replaceAll("_", " ");

/** The browser's time zone, the clock new tasks run on. */
export function browserTimezone(): string | null {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || null;
  } catch {
    return null;
  }
}

/** Today's weekday, 0 = Monday. */
export const weekdayToday = (now = new Date()) => (now.getDay() + 6) % 7;

/** The task the assistant scheduled or changed, from its tool's result. */
export type ChatTask = {
  id: string;
  title: string;
  schedule: Exclude<Schedule, "none">;
  weekday: string | null; // "sunday"
  time: string;
  paused: boolean;
  recipients: Recipient[];
  document: string | null;
};

const DAYS = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"];
export const weekdayIndex = (name: string | null) => Math.max(0, DAYS.indexOf(name ?? ""));

export function taskOf(result: unknown): ChatTask | null {
  const r = result as { scheduled?: ChatTask; updated?: ChatTask } | null;
  const task = r && typeof r === "object" ? (r.scheduled ?? r.updated) : null;
  return task && typeof task.id === "string" && Array.isArray(task.recipients) ? task : null;
}

/** The assistant's tools that change the user's tasks. */
export const TASK_TOOLS = ["schedule_task", "change_scheduled_task", "cancel_scheduled_task"];

/** A report or task being written, before it's saved. */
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

/** How the form is used: keeping an answer's question as a report (emailing it is optional), or a
 * scheduled task: a new one, or one being changed. */
export type ReportMode = "save" | "schedule" | "edit";

/** A new report or task: at the usual time on this device's clock, to the user's own email. */
export function newDraft(part: Partial<ReportDraft>, user: string | null, sendTime = "07:00"): ReportDraft {
  return {
    title: "", question: "", schedule: "daily", weekday: weekdayToday(), time: sendTime, timezone: browserTimezone(),
    recipients: user ? [{ channel: "email", address: user.toLowerCase() }] : [], ...part,
  };
}

/** The answer at `index` kept as a report, or scheduled (it, or a document it made). */
export function answerDraft(
  mode: "save" | "schedule",
  messages: Message[],
  index: number,
  document: FileInfo | undefined,
  t: Messages,
): Partial<ReportDraft> {
  const { asked } = messages[index] as AssistantMessage;
  return {
    title: document ? document.filename.replace(/\.[a-z]+$/i, "") : (messages[index - 1] as UserMessage).text.slice(0, 200),
    question: requestOf(messages, index, t),
    schedule: mode === "save" ? "none" : document ? "weekly" : "daily",
    ...(asked ? { asked } : {}),
    ...(document ? { document } : {}),
  };
}

/** A saved report or task, to change it. */
export function draftOf(r: Report, user: string | null): ReportDraft {
  return {
    title: r.title, question: r.question, schedule: r.schedule, weekday: r.weekday, time: r.time, timezone: r.timezone,
    recipients: r.recipients.length ? r.recipients : newDraft({}, user).recipients,
    ...(r.document ? { document: { filename: r.document } } : {}),
  };
}

/** What the server is sent to change a report. */
export const changesOf = (draft: ReportDraft) => ({
  title: draft.title, question: draft.question, schedule: draft.schedule, weekday: draft.weekday,
  // A report that isn't emailed has no clock or recipients of its own until it's scheduled.
  ...(draft.schedule !== "none" ? { time: draft.time, recipients: draft.recipients } : {}),
});

/** What the server is sent to save a new report. */
export const newReportOf = (
  draft: ReportDraft,
  { hotel, language, conversationId }: { hotel: string | null; language: Locale; conversationId: string | null },
) => ({
  title: draft.title, question: draft.question, schedule: draft.schedule, weekday: draft.weekday,
  time: draft.time, timezone: draft.timezone, recipients: draft.schedule === "none" ? [] : draft.recipients,
  ...(draft.asked ?? { hotel }), language,
  ...(draft.document?.file_id ? { document: draft.document.file_id, conversation_id: conversationId } : {}),
});
