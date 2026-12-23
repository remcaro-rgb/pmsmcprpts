// Saved reports and scheduled tasks (the agent's /api/reports): a question asked again on fresh
// data, from the sidebar, or by itself every day, week or month with the answer sent by email.

import type { Message } from "./chat";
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
