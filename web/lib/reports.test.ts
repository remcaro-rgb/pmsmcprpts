import { describe, expect, it } from "vitest";
import { messages } from "./i18n";
import {
  answerDraft,
  changesOf,
  draftOf,
  lastRun,
  newDraft,
  newReportOf,
  recipientOf,
  requestOf,
  runTime,
  scheduleText,
  taskOf,
  weekdayIndex,
  weekdayToday,
  zoneCity,
  type Report,
} from "./reports";

describe("scheduled tasks", () => {
  it("takes an email address or an international WhatsApp number", () => {
    expect(recipientOf(" Boss@Hotel.com ")).toEqual({ channel: "email", address: "boss@hotel.com" });
    expect(recipientOf("+57 (300) 123-4567")).toEqual({ channel: "whatsapp", address: "+573001234567" });
    expect(recipientOf("0034 600 111 222")).toEqual({ channel: "whatsapp", address: "+34600111222" });
    for (const wrong of ["", "boss@", "a b@c.d", "3001234567", "+12"]) expect(recipientOf(wrong)).toBeNull();
  });

  it("says when a task runs, in both languages", () => {
    const sunday = { schedule: "weekly", weekday: 6, time: "21:00" } as const;
    const text = (task: Parameters<typeof scheduleText>[0], locale: "en" | "es") =>
      scheduleText(task, messages(locale), locale).replace(/\s/g, " "); // Intl puts a narrow space before PM
    expect(text(sunday, "es")).toBe("Todos los domingos a las 9:00 p.m.");
    expect(text({ ...sunday, weekday: 0 }, "es")).toBe("Todos los lunes a las 9:00 p.m.");
    expect(text(sunday, "en")).toBe("Every Sunday at 9:00 PM");
    expect(text({ ...sunday, schedule: "daily", time: "13:05" }, "es")).toBe("Todos los días a la 1:05 p.m.");
    expect(text({ ...sunday, schedule: "monthly", time: "00:30" }, "es")).toBe("El día 1 de cada mes a las 12:30 a.m.");
    expect(text({ ...sunday, schedule: "none" }, "es")).toBe("");
  });

  it("shows the next run on the task's clock", () => {
    const run = Date.UTC(2026, 11, 28, 2, 0) / 1000; // Sunday 27 at 21:00 in Bogota
    expect(runTime(run, "America/Bogota", "en")).toMatch(/Sun.*27.*9:00\sPM/);
    expect(runTime(run, "Europe/Madrid", "es")).toMatch(/lun.*28.*3:00\sa/);
    expect(runTime("2026-12-28T02:00:00+00:00", "America/Bogota", "en")).toMatch(/27.*9:00\sPM/);
    expect(runTime(run, "Mars/Base", "en")).not.toBe("");
    expect(runTime("nonsense", "America/Bogota", "en")).toBe("");
    expect(zoneCity("America/Mexico_City")).toBe("Mexico City");
    expect(weekdayToday(new Date(2026, 11, 27))).toBe(6);
    expect(weekdayIndex("sunday")).toBe(6);
  });

  it("keeps the questions before a follow-up, so it makes sense on its own", () => {
    const t = messages("en");
    const ask = (id: string, text: string) => ({ role: "user" as const, id, text });
    const answer = (id: string) => ({ role: "assistant" as const, id, parts: [], status: "done" as const });
    const chat = [ask("1", "Occupancy last quarter?"), answer("2"), ask("3", "Break that down by channel"), answer("4"), ask("5", "Thanks"), answer("6")];
    expect(requestOf(chat, 1, t)).toBe("Occupancy last quarter?");
    expect(requestOf(chat, 3, t)).toBe(`Break that down by channel\n\n${t.taskEarlier}\n- Occupancy last quarter?`);
    const link = "https://docs.google.com/spreadsheets/d/budget-0123456789";
    const google = { file_id: "f", filename: "Budget.xlsx", ext: "xlsx", size: 9, link };
    expect(requestOf([{ ...ask("1", "Compare with it"), files: [google] }, answer("2")], 1, t)).toBe(`Compare with it\n${link}`);
    expect(requestOf([{ ...ask("1", `Compare with ${link}/edit`), files: [google] }, answer("2")], 1, t)).toBe(`Compare with ${link}/edit`);
    const long = [...Array.from({ length: 8 }, (_, i) => ask(`${i}`, "x".repeat(900))), answer("a")];
    expect(requestOf(long, 8, t).length).toBeLessThan(8000);
  });

  it("finds the task in the assistant's tool result", () => {
    const task = { id: "rep_1", title: "Deck", recipients: [] };
    expect(taskOf({ scheduled: task })).toBe(task);
    expect(taskOf({ updated: task })).toBe(task);
    expect(taskOf({ cancelled: "Deck" })).toBeNull();
    expect(taskOf("The tool failed")).toBeNull();
    expect(taskOf(null)).toBeNull();
  });

  const task = {
    id: "rep_1", title: "Deck", question: "Make the deck", schedule: "weekly", weekday: 6, time: "21:00", timezone: "America/Bogota",
    recipients: [], document: "Deck.pptx", last_run: "2026-12-28T02:00:00+00:00", last_status: "ok", last_detail: null,
  } as unknown as Report;

  it("says how the last run went", () => {
    const t = messages("en");
    expect(lastRun({ ...task, last_run: null }, t, "en")).toEqual({ text: "Hasn't run yet", outcome: "never" });
    expect(lastRun({ ...task, last_status: null }, t, "en")).toBeNull();
    expect(lastRun(task, t, "en")?.text).toMatch(/^Last sent: Sun.*9:00\sPM$/);
    expect(lastRun({ ...task, last_status: "partial", last_detail: "boss@hotel.com" }, t, "en")?.text).toMatch(/but not to boss@hotel\.com$/);
    expect(lastRun({ ...task, last_status: "error", last_detail: "timeout" }, t, "en")).toMatchObject({ outcome: "error" });
    expect(lastRun({ ...task, last_status: "error", last_detail: "new" }, t, "en")?.text).toContain(t.taskErrors.answer);
  });

  it("turns an answer, or a document it made, into a draft", () => {
    const t = messages("en");
    const chat = [
      { role: "user" as const, id: "1", text: "Make the deck" },
      { role: "assistant" as const, id: "2", parts: [], status: "done" as const, asked: { hotel: "BOG", period: "mtd" } },
    ];
    const file = { file_id: "f1", filename: "Deck Q3.pptx", mime: "", size: 9 };
    expect(answerDraft("save", chat, 1, undefined, t)).toEqual({
      title: "Make the deck", question: "Make the deck", schedule: "none", asked: { hotel: "BOG", period: "mtd" },
    });
    const draft = newDraft(answerDraft("schedule", chat, 1, file, t), "Ana@Hotel.com", "06:30");
    expect(draft).toMatchObject({ title: "Deck Q3", schedule: "weekly", time: "06:30", recipients: [{ address: "ana@hotel.com" }] });
    expect(newReportOf(draft, { hotel: "LIS", language: "en", conversationId: "c1" })).toMatchObject({
      hotel: "BOG", period: "mtd", document: "f1", conversation_id: "c1",
    });
    expect(newReportOf(newDraft({ schedule: "none" }, "a@b.co"), { hotel: "LIS", language: "es", conversationId: null })).toMatchObject({
      hotel: "LIS", language: "es", recipients: [],
    });
  });

  it("changes a report without giving an unscheduled one a clock", () => {
    const draft = draftOf(task, "ana@hotel.com");
    expect(draft).toMatchObject({ recipients: [{ address: "ana@hotel.com" }], document: { filename: "Deck.pptx" } });
    expect(changesOf(draft)).toMatchObject({ time: "21:00", schedule: "weekly" });
    expect(changesOf({ ...draft, schedule: "none" })).not.toHaveProperty("time");
  });
});
