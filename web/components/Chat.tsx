"use client";

import { useEffect, useRef, useState } from "react";
import { AnswerRefused, followAnswer } from "@/lib/answer";
import {
  applyEvent,
  httpErrorMessage,
  messagesFromSaved,
  type AssistantMessage,
  type ConversationSummary,
  type FileInfo,
  type Message,
  type SavedConversation,
} from "@/lib/chat";
import { PERIODS, type HotelOverview, type Period } from "@/lib/home";
import { Dictation, keyboardOnly, rememberKeyboardOnly, speechRecognition } from "@/lib/dictation";
import { INTL_LOCALE } from "@/lib/i18n";
import { browserTimezone, requestOf, runTime, TASK_TOOLS, weekdayToday, type Report, type ReportList } from "@/lib/reports";
import type { Theme } from "@/lib/theme";
import { MAX_FILES_PER_MESSAGE, UPLOAD_ACCEPT, pastedFiles, uploadProblem, type Attachment } from "@/lib/uploads";
import AlertsBell from "./AlertsBell";
import { formatSize } from "./ArtifactCard";
import AssistantMessageView from "./AssistantMessageView";
import AttachMenu from "./AttachMenu";
import { ConfirmDialog, RenameDialog } from "./ConfirmDialog";
import ReportDialog, { type ReportDraft, type ReportMode } from "./ReportDialog";
import Home from "./Home";
import HotelPicker from "./HotelPicker";
import { Icon } from "./Icons";
import { GoliattWordmark } from "./Logo";
import { useI18n } from "./I18n";
import Sidebar from "./Sidebar";
import TasksDialog from "./TasksDialog";
import UserMenu from "./UserMenu";
import { useResume } from "./useResume";

/** A file picked for the next message: on its way to the server, or kept there (`file`). */
type PendingFile = { key: string; name: string; size: number; file?: Attachment };

const HOTEL_KEY = "pms_hotel";
// More hotels than this and the header's list gets a search box.
const MANY_HOTELS = 8;
const PERIOD_KEY = "pms_period";
// The last key figures, per user and period: shown at once on the next visit while fresh ones load.
const OVERVIEW_KEY = (user: string | null, period: string) => `pms_overview:${user ?? ""}:${period}`;

export default function Chat({
  user = null,
  name = null,
  isAdmin = false,
  theme = "light",
}: {
  user?: string | null;
  name?: string | null; // the account's name, for the greeting
  isAdmin?: boolean;
  theme?: Theme;
}) {
  const { locale, t } = useI18n();
  const [overview, setOverview] = useState<HotelOverview[] | null>(null);
  const [overviewFailed, setOverviewFailed] = useState(false);
  const [hotel, setHotel] = useState<string | null>(null);
  const [period, setPeriod] = useState<Period>("mtd");
  const [listening, setListening] = useState(false);
  const [canDictate, setCanDictate] = useState(false);
  const dictationRef = useRef<Dictation | null>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const [reportList, setReportList] = useState<ReportList | null>(null);
  const [dialog, setDialog] = useState<{ mode: ReportMode; report: Report | null; draft: ReportDraft } | null>(null);
  const [tasksOpen, setTasksOpen] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  // A question before deleting, or the box to rename a conversation.
  const [confirming, setConfirming] = useState<{ text: string; run: () => void } | null>(null);
  const [renaming, setRenaming] = useState<ConversationSummary | null>(null);
  const [announcement, setAnnouncement] = useState(""); // read out by screen readers
  const wasBusy = useRef(false);
  const [messages, setMessages] = useState<Message[]>([]);
  const [conversationId, setConversationId] = useState<string | null>(null);
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [pending, setPending] = useState<PendingFile[]>([]);
  const [dragging, setDragging] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  // The answer being written: how to leave it, and Stop's request while it's on its way.
  const answeringRef = useRef<{ id: string; controller: AbortController; stopping?: Promise<unknown> } | null>(null);
  const scrollRef = useRef<HTMLElement>(null);
  const stickToBottom = useRef(true);
  const [conversations, setConversations] = useState<ConversationSummary[] | null>(null);
  const [sidebarOpen, setSidebarOpen] = useState(false);

  async function refreshConversations() {
    try {
      const res = await fetch("/api/conversations", { cache: "no-store" });
      if (res.ok) setConversations((await res.json()).conversations);
      else setConversations((c) => c ?? []);
    } catch {
      setConversations((c) => c ?? []);
    }
  }

  // The open conversation is kept in the address (?c=…) so reloading or sharing the tab keeps it.
  function showInAddressBar(id: string | null) {
    const url = new URL(window.location.href);
    if (id) url.searchParams.set("c", id);
    else url.searchParams.delete("c");
    window.history.replaceState(null, "", url);
  }

  async function openConversation(id: string) {
    setSidebarOpen(false);
    if (busy || id === conversationId) return;
    await loadConversation(id);
  }

  /** Shows a saved conversation and, if it's answering a question, the rest of that answer. */
  async function loadConversation(id: string) {
    try {
      const res = await fetch(`/api/conversations/${id}`, { cache: "no-store" });
      if (!res.ok) {
        if (res.status === 404) showInAddressBar(null);
        flash(t.openFailed);
        return;
      }
      const saved: SavedConversation = await res.json();
      stickToBottom.current = true;
      setMessages(messagesFromSaved(saved));
      setConversationId(saved.id);
      showInAddressBar(saved.id);
      if (saved.answering) {
        const { answer_id, user: text } = saved.answering;
        const [questionId, assistantId] = [crypto.randomUUID(), crypto.randomUUID()];
        setMessages((m) => [
          ...m,
          { role: "user", id: questionId, text },
          { role: "assistant", id: assistantId, parts: [], status: "streaming", turn: saved.turns.length, feedback: null },
        ]);
        follow(answer_id, questionId, assistantId, (after, signal) =>
          fetch(`/api/chat/${answer_id}?after=${after}`, { cache: "no-store", signal }));
      }
    } catch {
      flash(t.openFailed); // the current view stays
    }
  }

  function deleteConversation(c: ConversationSummary) {
    setConfirming({
      text: t.confirmDelete(c.title),
      run: async () => {
        const res = await fetch(`/api/conversations/${c.id}`, { method: "DELETE" }).catch(() => null);
        if (res?.ok || res?.status === 404) {
          setConversations((list) => list?.filter((x) => x.id !== c.id) ?? null);
          if (c.id === conversationId) newChat();
        } else flash(t.changeFailed);
      },
    });
  }

  function showOverview(hotels: HotelOverview[]) {
    let saved: string | null = null;
    try {
      saved = localStorage.getItem(HOTEL_KEY);
    } catch {}
    setOverview(hotels);
    setHotel((current) =>
      hotels.find((h) => h.hotel_code === current)?.hotel_code ??
      hotels.find((h) => h.hotel_code === saved)?.hotel_code ??
      hotels[0]?.hotel_code ??
      null,
    );
  }

  async function loadOverview(forPeriod: Period = period) {
    setOverviewFailed(false);
    let cached = false;
    try {
      const last = localStorage.getItem(OVERVIEW_KEY(user, forPeriod));
      if (last) {
        showOverview(JSON.parse(last) as HotelOverview[]);
        cached = true;
      }
    } catch {}
    try {
      const res = await fetch(`/api/overview?period=${forPeriod}`, { cache: "no-store" });
      if (!res.ok) throw new Error(String(res.status));
      const hotels: HotelOverview[] = (await res.json()).hotels ?? [];
      showOverview(hotels);
      try {
        localStorage.setItem(OVERVIEW_KEY(user, forPeriod), JSON.stringify(hotels));
      } catch {}
    } catch {
      if (!cached) setOverviewFailed(true);
    }
  }

  function pickPeriod(next: Period) {
    setPeriod(next);
    try {
      localStorage.setItem(PERIOD_KEY, next);
    } catch {}
    loadOverview(next);
  }

  function pickHotel(code: string) {
    setHotel(code);
    try {
      localStorage.setItem(HOTEL_KEY, code);
    } catch {}
  }

  /** The keyboard's microphone is the way to dictate here: open the keyboard and say so. */
  function keyboardMic() {
    inputRef.current?.focus();
    flash(t.dictateWithKeyboard);
  }

  function dictate() {
    const dictation = dictationRef.current;
    if (!dictation) return;
    if (listening) {
      dictation.stop(); // keeps what was heard; the button is free again at once
      setListening(false);
      return;
    }
    if (keyboardOnly()) return keyboardMic();
    // The words show as they're recognised, after what was already typed.
    const before = input.trim();
    setListening(true);
    dictation.start(INTL_LOCALE[locale], {
      onText: (said) => setInput(before ? `${before} ${said}` : said),
      onEnd: (end) => {
        setListening(false);
        if (end === "unsupported") rememberKeyboardOnly();
        if (end === "unsupported" || end === "refused") flash(t.dictationUnavailable);
        else if (end === "denied") flash(t.dictationDenied);
        else if (end === "nothing") flash(t.dictationNothing);
      },
    });
  }

  function stopDictation() {
    dictationRef.current?.cancel();
    setListening(false);
  }

  useEffect(() => {
    const Recognition = speechRecognition();
    if (Recognition) dictationRef.current = new Dictation(Recognition);
    setCanDictate(!!Recognition);
    let saved: Period = "mtd";
    try {
      const p = localStorage.getItem(PERIOD_KEY);
      if (p && (PERIODS as readonly string[]).includes(p)) saved = p as Period;
    } catch {}
    setPeriod(saved);
    loadOverview(saved);
    loadReports();
    refreshConversations();
    const id = new URL(window.location.href).searchParams.get("c");
    if (id) openConversation(id);
    return () => dictationRef.current?.cancel();
  }, []);

  // Back to the app after a while (the home-screen app stays open for days): fresh key figures.
  // Leaving it lets go of the microphone (Safari can leave a session stuck otherwise).
  useResume(() => loadOverview(period), stopDictation);

  async function changeConversation(c: ConversationSummary, change: { title?: string; pinned?: boolean }) {
    const res = await fetch(`/api/conversations/${c.id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(change),
    }).catch(() => null);
    if (res?.ok) refreshConversations();
    else flash(t.changeFailed);
  }

  // Screen readers hear when the answer is complete (a failed one is an alert of its own).
  useEffect(() => {
    if (busy) setAnnouncement("");
    else if (wasBusy.current) {
      const last = messages[messages.length - 1];
      if (last?.role === "assistant" && last.status === "done") setAnnouncement(t.answerReady);
    }
    wasBusy.current = busy;
  }, [busy]);

  useEffect(() => {
    const el = scrollRef.current;
    // Only a conversation follows its newest message: the start page opens at its top.
    if (el && stickToBottom.current && messages.length) el.scrollTop = el.scrollHeight;
  }, [messages]);

  /** Uploads the files picked, dropped or pasted, to attach them to the next message. */
  function attach(list: FileList | File[]) {
    const files = Array.from(list);
    if (!files.length) return;
    const room = MAX_FILES_PER_MESSAGE - pending.length;
    if (files.length > room) flash(t.uploadTooMany(MAX_FILES_PER_MESSAGE));
    for (const file of files.slice(0, Math.max(0, room))) {
      const problem = uploadProblem(file);
      if (problem) {
        flash(problem === "type" ? t.uploadType : problem === "empty" ? t.uploadEmpty : t.uploadTooBig);
        continue;
      }
      const key = crypto.randomUUID();
      setPending((p) => [...p, { key, name: file.name, size: file.size }]);
      fetch(`/api/uploads?filename=${encodeURIComponent(file.name)}`, {
        method: "POST",
        headers: { "content-type": "application/octet-stream" },
        body: file,
      })
        .then(async (r) => {
          if (!r.ok) throw new Error(httpErrorMessage(r.status, await r.text(), { ...t, requestFailed: () => t.uploadFailed }));
          const saved: Attachment = await r.json();
          setPending((p) => p.map((f) => (f.key === key ? { ...f, file: saved } : f)));
        })
        .catch((e) => {
          setPending((p) => p.filter((f) => f.key !== key));
          flash(e instanceof Error && e.message && !(e instanceof TypeError) ? e.message : t.uploadFailed);
        });
    }
  }

  /** Attaches a copy of a Google file, from its link. Returns why it can't be, or null. */
  async function attachGoogle(url: string): Promise<string | null> {
    if (pending.length >= MAX_FILES_PER_MESSAGE) return t.uploadTooMany(MAX_FILES_PER_MESSAGE);
    // In the list from the start, like an upload: the message waits for it, and it takes its place.
    const key = crypto.randomUUID();
    const drop = () => setPending((p) => p.filter((f) => f.key !== key));
    setPending((p) => [...p, { key, name: t.googleCopy, size: 0 }]);
    try {
      const r = await fetch("/api/uploads/google", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ url }),
      });
      if (!r.ok) {
        const problem = httpErrorMessage(r.status, await r.text(), { ...t, requestFailed: () => t.uploadFailed });
        drop();
        return problem;
      }
      const file: Attachment = await r.json();
      setPending((p) => p.map((f) => (f.key === key ? { key, name: file.filename, size: file.size, file } : f)));
      return null;
    } catch {
      drop();
      return t.uploadFailed;
    }
  }

  const uploading = pending.some((f) => !f.file);
  const canSend = !uploading && (!!input.trim() || pending.length > 0);

  /** Asks a question; `fresh` starts a new conversation (a saved report), `forHotel` overrides the
   * hotel picked in the header, and `again` takes the place of the last question, which failed. */
  async function send(
    text: string,
    {
      fresh = false,
      forHotel,
      files = [],
      again = false,
    }: { fresh?: boolean; forHotel?: string | null; files?: Attachment[]; again?: boolean } = {},
  ) {
    text = text.trim() || (files.length ? t.useAttached : "");
    if (!text || busy) return;
    stopDictation(); // no more words into the box once the message is on its way
    const assistantId = crypto.randomUUID();
    const questionId = crypto.randomUUID();
    // Saved turns are numbered from 0; failed turns aren't saved.
    const turn = fresh ? 0 : messages.filter((m) => m.role === "assistant" && m.status === "done").length;
    const askConversation = fresh ? null : conversationId;
    if (fresh) {
      setConversationId(null);
      showInAddressBar(null);
      setSidebarOpen(false);
    }
    setMessages((m) => [
      ...(fresh ? [] : again ? m.slice(0, -2) : m),
      { role: "user", id: questionId, text, ...(files.length ? { files } : {}) },
      { role: "assistant", id: assistantId, parts: [], status: "streaming", turn, feedback: null, asked: { hotel: forHotel ?? hotel, period } },
    ]);
    setInput("");
    if (files.length) setPending([]);
    const answerId = crypto.randomUUID();
    const question = JSON.stringify({
      message: text, conversation_id: askConversation, language: locale, hotel: forHotel ?? hotel, period,
      files: files.map((f) => f.file_id), timezone: browserTimezone(), answer_id: answerId,
    });
    await follow(answerId, questionId, assistantId, (after, signal) =>
      after === 0
        ? fetch("/api/chat", { method: "POST", headers: { "content-type": "application/json" }, body: question, signal })
        : fetch(`/api/chat/${answerId}?after=${after}`, { cache: "no-store", signal }));
  }

  /** Shows an answer as it's written, until it ends; `open` asks for its events after a number. */
  async function follow(
    answerId: string,
    questionId: string,
    assistantId: string,
    open: (after: number, signal: AbortSignal) => Promise<Response>,
  ) {
    setBusy(true);
    stickToBottom.current = true;
    const update = (fn: (m: AssistantMessage) => AssistantMessage) =>
      setMessages((ms) => ms.map((m) => (m.id === assistantId ? fn(m as AssistantMessage) : m)));

    const controller = new AbortController();
    answeringRef.current = { id: answerId, controller };
    let id: string | null = null; // the conversation, once the agent says which
    let pendingDelta: { event: "text" | "thinking"; text: string } | null = null;
    let flushTimer: ReturnType<typeof setTimeout> | null = null;
    const flushDelta = () => {
      if (flushTimer !== null) {
        clearTimeout(flushTimer);
        flushTimer = null;
      }
      if (!pendingDelta) return;
      const batch = pendingDelta;
      pendingDelta = null;
      update((m) => applyEvent(m, { event: batch.event, data: { text: batch.text } }));
    };
    try {
      try {
        for await (const ev of followAnswer((after) => open(after, controller.signal), { signal: controller.signal })) {
          if (ev.event === "text" || ev.event === "thinking") {
            const chunk = String((ev.data as { text?: string }).text ?? "");
            if (pendingDelta && pendingDelta.event === ev.event) {
              pendingDelta.text += chunk;
            } else {
              flushDelta();
              pendingDelta = { event: ev.event, text: chunk };
            }
            if (flushTimer === null) {
              flushTimer = setTimeout(flushDelta, 50);
            }
          } else {
            flushDelta();
            if (ev.event === "conversation") {
              id = (ev.data as { id: string }).id;
              setConversationId(id);
              showInAddressBar(id);
            } else if (ev.event === "files") {
              // Also copies of the Google files the message links to.
              const attached = (ev.data as { files: Attachment[] }).files;
              setMessages((ms) => ms.map((m) => (m.id === questionId && m.role === "user" ? { ...m, files: attached } : m)));
            } else if (ev.event === "asked") {
              const asked = ev.data as { hotel: string | null; period: string | null };
              if (asked.period) update((m) => ({ ...m, asked: { hotel: asked.hotel, period: asked.period! } }));
            } else {
              update((m) => applyEvent(m, ev));
              if (ev.event === "tool_result" && TASK_TOOLS.includes((ev.data as { name?: string }).name ?? "")) loadReports();
            }
          }
        }
      } finally {
        flushDelta();
      }
    } catch (e) {
      if (controller.signal.aborted) update((m) => ({ ...m, status: "stopped" }));
      else if (id && e instanceof AnswerRefused) {
        // It ended while this page was away (a laptop asleep), too long ago to follow: show what was saved.
        await loadConversation(id);
      } else {
        const error = e instanceof AnswerRefused ? httpErrorMessage(e.status, e.body, t) : id ? t.connectionClosed : t.assistantUnreachable;
        update((m) => ({ ...m, status: "error", error }));
      }
    } finally {
      await answeringRef.current?.stopping; // until then the conversation takes no other question
      answeringRef.current = null;
      setBusy(false);
      refreshConversations();
    }
  }

  /** Ends the answer in the agent too: closing the connection alone leaves it going. */
  function stop() {
    const answer = answeringRef.current;
    if (!answer) return;
    answer.stopping ??= fetch(`/api/chat/${answer.id}/stop`, { method: "POST", signal: AbortSignal.timeout(5000) }).catch(() => {});
    answer.controller.abort();
  }

  async function loadReports() {
    try {
      const r = await fetch("/api/reports", { cache: "no-store" });
      if (r.ok) setReportList(await r.json());
    } catch {}
  }

  function flash(text: string) {
    setNotice(text);
    // Long enough to read: 5 seconds, more for a long one.
    setTimeout(() => setNotice((n) => (n === text ? null : n)), Math.max(5000, text.length * 70));
  }

  /** A new report or task: at the usual time on this browser's clock, to the user's own email. */
  function newDraft(draft: Partial<ReportDraft>): ReportDraft {
    return {
      title: "", question: "", schedule: "daily", weekday: weekdayToday(), time: reportList?.send_time ?? "07:00",
      timezone: browserTimezone(), recipients: user ? [{ channel: "email", address: user.toLowerCase() }] : [], ...draft,
    };
  }

  function editReport(r: Report) {
    const own = newDraft({}).recipients;
    setDialog({
      mode: r.schedule === "none" ? "save" : "edit",
      report: r,
      draft: {
        title: r.title, question: r.question, schedule: r.schedule, weekday: r.weekday, time: r.time, timezone: r.timezone,
        recipients: r.recipients.length ? r.recipients : own, ...(r.document ? { document: { filename: r.document } } : {}),
      },
    });
  }

  /** Keeps the answer at `index` as a report, or schedules it or a document it made (the quick actions). */
  function keepAnswer(mode: "save" | "schedule", index: number, document?: FileInfo) {
    const answer = messages[index] as AssistantMessage;
    setDialog({
      mode,
      report: null,
      draft: newDraft({
        title: document ? document.filename.replace(/\.[a-z]+$/i, "") : (messages[index - 1] as { text: string }).text.slice(0, 200),
        question: requestOf(messages, index, t),
        schedule: mode === "save" ? "none" : document ? "weekly" : "daily",
        ...(answer.asked ? { asked: answer.asked } : {}),
        ...(document ? { document } : {}),
      }),
    });
  }

  async function pauseTask(task: Report) {
    const r = await fetch(`/api/reports/${task.id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ paused: !task.paused }),
    }).catch(() => null);
    if (r?.ok) loadReports();
    else flash(t.changeFailed);
  }

  async function saveReport(draft: ReportDraft): Promise<string | null> {
    const editing = dialog?.report;
    const r = await fetch(editing ? `/api/reports/${editing.id}` : "/api/reports", {
      method: editing ? "PATCH" : "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(
        editing
          ? {
              title: draft.title, question: draft.question, schedule: draft.schedule, weekday: draft.weekday,
              // A report kept for the sidebar has no clock or recipients of its own until it's scheduled.
              ...(draft.schedule !== "none" ? { time: draft.time, recipients: draft.recipients } : {}),
            }
          : {
              title: draft.title, question: draft.question, schedule: draft.schedule, weekday: draft.weekday,
              time: draft.time, timezone: draft.timezone, recipients: draft.schedule === "none" ? [] : draft.recipients,
              ...(draft.asked ?? { hotel }), language: locale,
              ...(draft.document?.file_id ? { document: draft.document.file_id, conversation_id: conversationId } : {}),
            },
      ),
    }).catch(() => null);
    if (!r?.ok) return r ? httpErrorMessage(r.status, await r.text(), t) : t.assistantUnreachable;
    const saved: Report = await r.json();
    setDialog(null);
    loadReports();
    if (saved.next_run) flash(t.taskSaved(runTime(saved.next_run, saved.timezone, locale)));
    return null;
  }

  async function emailReport(report: Report) {
    const r = await fetch(`/api/reports/${report.id}/send`, { method: "POST" }).catch(() => null);
    flash(r?.ok ? t.reportSending : r ? httpErrorMessage(r.status, await r.text(), t) : t.assistantUnreachable);
  }

  function deleteReport(report: Report) {
    setConfirming({
      text: report.schedule === "none" ? t.confirmDeleteReport(report.title) : t.confirmDeleteTask(report.title),
      run: async () => {
        const r = await fetch(`/api/reports/${report.id}`, { method: "DELETE" }).catch(() => null);
        if (r?.ok || r?.status === 404) loadReports();
        else flash(t.changeFailed);
      },
    });
  }

  function answerFeedback(message: AssistantMessage, value: "up" | "down" | null) {
    if (!conversationId || message.turn == null) return;
    setMessages((ms) => ms.map((m) => (m.id === message.id ? { ...(m as AssistantMessage), feedback: value } : m)));
    fetch("/api/feedback", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ kind: "answer", ref: `${conversationId}:${message.turn}`, value }),
    }).catch(() => {});
  }

  /** Back to the start page: the key figures, recommendations and questions. */
  function goHome() {
    newChat();
    scrollRef.current?.scrollTo({ top: 0 });
    loadOverview();
  }

  function newChat() {
    setMessages([]);
    setConversationId(null);
    setSidebarOpen(false);
    showInAddressBar(null);
  }

  /** Sends what's in the box, with the files attached to it. */
  function submit() {
    if (!canSend) return;
    send(input, { files: pending.flatMap((f) => (f.file ? [f.file] : [])) });
  }

  const current = overview?.find((h) => h.hotel_code === hotel) ?? null;
  // The message box lines up with the view above it: the start page is wider than a conversation.
  const wide = messages.length === 0 ? "max-w-5xl" : "max-w-3xl";
  const placeholder = current ? t.placeholderHotel(current.name) : t.placeholder;

  return (
    // The insets keep clear of the iPhone's notch, rounded corners and home bar (an app added to the
    // home screen fills the whole screen).
    <div className="flex h-dvh pt-[env(safe-area-inset-top)] pr-[env(safe-area-inset-right)] pl-[env(safe-area-inset-left)]">
      <a
        href="#main"
        className="sr-only focus:not-sr-only focus:fixed focus:left-3 focus:top-3 focus:z-50 focus:rounded-lg focus:bg-white focus:px-3 focus:py-2 focus:text-sm focus:font-medium focus:shadow-lg dark:focus:bg-stone-900"
      >
        {t.skipToContent}
      </a>
      <Sidebar
        conversations={conversations}
        activeId={conversationId}
        disabled={busy}
        open={sidebarOpen}
        onSelect={openConversation}
        onNewChat={newChat}
        onDelete={deleteConversation}
        onPin={(c) => changeConversation(c, { pinned: !c.pinned })}
        onRename={setRenaming}
        onClose={() => setSidebarOpen(false)}
        reports={reportList?.reports ?? []}
        canEmailReports={!!reportList?.scheduling_available}
        onRunReport={(r) => send(r.question, { fresh: true, forHotel: r.hotel })}
        onOpenTasks={() => {
          setSidebarOpen(false);
          setTasksOpen(true);
        }}
        onEditReport={editReport}
        onEmailReport={emailReport}
        onDeleteReport={deleteReport}
      />
      <div className="flex min-w-0 flex-1 flex-col">
        <header className="flex shrink-0 flex-wrap items-center gap-2 border-b border-stone-200 bg-white/80 px-3 py-2.5 backdrop-blur sm:h-14 sm:flex-nowrap sm:gap-3 sm:px-4 sm:py-0 dark:border-stone-800 dark:bg-stone-950/80">
          <button
            onClick={() => setSidebarOpen(true)}
            aria-label={t.showConversations}
            className="flex size-11 shrink-0 items-center justify-center rounded-lg text-stone-600 hover:bg-stone-100 md:hidden dark:text-stone-300 dark:hover:bg-stone-900"
          >
            <Icon name="menu" className="size-5" />
          </button>
          <button
            onClick={goHome}
            disabled={busy}
            aria-label={`${t.appName}: ${t.home}`}
            title={t.home}
            className="flex min-w-0 shrink-0 items-center gap-2 rounded-xl disabled:cursor-default max-sm:min-h-11"
          >
            <GoliattWordmark className="h-7 text-accent dark:text-sky-400" />
            <h1 className="sr-only">{t.appName}</h1>
          </button>
          <button
            onClick={goHome}
            disabled={busy || messages.length === 0}
            aria-current={messages.length === 0 ? "page" : undefined}
            className="hidden h-9 shrink-0 items-center gap-1.5 rounded-xl border border-stone-200 px-2.5 text-sm font-medium text-stone-700 hover:bg-stone-100 disabled:opacity-40 sm:flex aria-[current]:opacity-100 aria-[current]:bg-stone-100 dark:border-stone-700 dark:text-stone-200 dark:hover:bg-stone-900 dark:aria-[current]:bg-stone-800"
          >
            <Icon name="home" />
            <span className="hidden sm:inline">{t.home}</span>
          </button>
          {/* The hotel and the period: a row of their own on phones, in line from tablets up. One
              period picker, on every screen size: it sets the key figures and what's asked next. */}
          <div className="order-last flex w-full min-w-0 gap-2 sm:contents">
            {overview && overview.length > MANY_HOTELS ? (
              <HotelPicker hotels={overview} value={hotel} onChange={pickHotel} />
            ) : overview && overview.length > 1 ? (
              <label className="flex min-w-0 flex-1 items-center gap-1.5 rounded-xl border border-stone-200 bg-white py-1 pl-2.5 pr-1 text-sm font-medium focus-within:border-accent focus-within:ring-2 focus-within:ring-accent/40 sm:flex-none dark:border-stone-700 dark:bg-stone-900">
                <Icon name="building" className="size-4 text-stone-500" />
                <select
                  value={hotel ?? ""}
                  onChange={(e) => pickHotel(e.target.value)}
                  aria-label={t.hotel}
                  className="min-w-0 flex-1 cursor-pointer truncate bg-white py-0.5 outline-none max-sm:py-2 sm:max-w-44 dark:bg-stone-900"
                >
                  {overview.map((h) => (
                    <option key={h.hotel_code} value={h.hotel_code}>
                      {h.name}
                    </option>
                  ))}
                </select>
              </label>
            ) : (
              current && (
                <span className="flex min-w-0 flex-1 items-center gap-1.5 truncate rounded-xl border border-stone-200 px-2.5 py-1 text-sm font-medium sm:flex-none dark:border-stone-700">
                  <Icon name="building" className="size-4 text-stone-500" />
                  {current.name}
                </span>
              )
            )}
            <label className="flex shrink-0 items-center gap-1.5 rounded-xl border border-stone-200 bg-white py-1 pl-2.5 pr-1 text-sm font-medium focus-within:border-accent focus-within:ring-2 focus-within:ring-accent/40 dark:border-stone-700 dark:bg-stone-900">
              <Icon name="calendar" className="size-4 text-stone-500" />
              <select
                value={period}
                onChange={(e) => pickPeriod(e.target.value as Period)}
                aria-label={t.period}
                className="cursor-pointer bg-white py-0.5 outline-none max-sm:py-2 dark:bg-stone-900"
              >
                {PERIODS.map((p) => (
                  <option key={p} value={p}>
                    {t.periods[p]}
                  </option>
                ))}
              </select>
            </label>
          </div>
          <div className="ml-auto" />
          <AlertsBell hotel={current} onAsk={send} />
          <button
            onClick={newChat}
            disabled={busy || messages.length === 0}
            aria-label={t.newChat}
            title={t.newChat}
            className="flex size-11 shrink-0 items-center justify-center rounded-xl border border-stone-200 text-stone-600 hover:bg-stone-100 disabled:opacity-40 md:hidden dark:border-stone-700 dark:text-stone-300 dark:hover:bg-stone-900"
          >
            <Icon name="edit" />
          </button>
          <UserMenu name={name} user={user} isAdmin={isAdmin} hotel={hotel} theme={theme} />
        </header>

        <main
          id="main"
          tabIndex={-1}
          ref={scrollRef}
          onScroll={(e) => {
            const el = e.currentTarget;
            stickToBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
          }}
          className="flex-1 overflow-y-auto outline-none"
        >
          {messages.length === 0 ? (
            <Home name={name} user={user} hotel={current} failed={overviewFailed} period={period} onAsk={send} onRetry={() => loadOverview()} />
          ) : (
            <div className="mx-auto max-w-3xl space-y-6 px-4 py-6">
              {messages.map((m, i) =>
                m.role === "user" ? (
                  <div key={m.id} className="flex flex-col items-end gap-1.5">
                    {m.files?.map((f) => (
                      <span
                        key={f.file_id}
                        data-testid="attachment"
                        className="flex max-w-[85%] items-center gap-2 rounded-xl border border-stone-200 bg-white px-3 py-1.5 text-sm dark:border-stone-700 dark:bg-stone-900"
                      >
                        <Icon name="clip" className="size-4 text-stone-500" />
                        <span className="truncate font-medium">{f.filename}</span>
                        <span className="shrink-0 text-xs text-stone-500">{formatSize(f.size)}</span>
                      </span>
                    ))}
                    <p className="max-w-[85%] whitespace-pre-wrap rounded-2xl bg-stone-200/80 px-4 py-2 text-base dark:bg-stone-800">
                      {m.text}
                    </p>
                  </div>
                ) : (
                  <AssistantMessageView
                    key={m.id}
                    message={m}
                    isLast={i === messages.length - 1 && !busy}
                    showUsage={isAdmin || !user}
                    askedFor={
                      m.asked
                        ? t.askedFor(overview?.find((h) => h.hotel_code === m.asked?.hotel)?.name ?? m.asked.hotel ?? t.hotel, t.periods[m.asked.period as Period])
                        : undefined
                    }
                    onAgain={
                      i === messages.length - 1 && !busy && messages[i - 1]?.role === "user"
                        ? () => {
                            const asked = messages[i - 1] as { text: string; files?: Attachment[] };
                            send(asked.text, { files: asked.files ?? [], again: m.status !== "done" });
                          }
                        : undefined
                    }
                    onAsk={send}
                    onFeedback={conversationId ? (v) => answerFeedback(m, v) : undefined}
                    onSave={
                      messages[i - 1]?.role === "user"
                        ? () => keepAnswer("save", i)
                        : undefined
                    }
                    onSchedule={
                      messages[i - 1]?.role === "user" && conversationId
                        ? (document) => keepAnswer("schedule", i, document)
                        : undefined
                    }
                    onOpenTasks={() => setTasksOpen(true)}
                    hadFiles={!!(messages[i - 1] as { files?: Attachment[] } | undefined)?.files?.some((f) => !f.link)}
                  />
                ),
              )}
            </div>
          )}
        </main>
        <p className="sr-only" aria-live="polite" data-testid="announcement">{announcement}</p>

        <form
          onSubmit={(e) => {
            e.preventDefault();
            submit();
          }}
          onDragOver={(e) => {
            if (!e.dataTransfer.types.includes("Files")) return;
            e.preventDefault();
            setDragging(true);
          }}
          onDragLeave={(e) => {
            if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragging(false);
          }}
          onDrop={(e) => {
            if (!e.dataTransfer.files.length) return;
            e.preventDefault();
            setDragging(false);
            attach(e.dataTransfer.files);
          }}
          className="border-t border-stone-200 bg-white px-3 pb-[calc(0.5rem+env(safe-area-inset-bottom))] pt-3 sm:px-4 dark:border-stone-800 dark:bg-stone-950"
        >
          {pending.length > 0 && (
            <ul className={`mx-auto mb-2 flex ${wide} flex-wrap gap-1.5`} aria-label={t.attach}>
              {pending.map((f) => (
                <li
                  key={f.key}
                  data-testid="pending-file"
                  className="flex max-w-full items-center gap-2 rounded-xl border border-stone-200 bg-stone-50 py-1 pl-2.5 pr-1 text-sm dark:border-stone-700 dark:bg-stone-900"
                >
                  <Icon name="clip" className="size-4 text-stone-500" />
                  <span className="truncate font-medium">{f.name}</span>
                  <span className="shrink-0 text-xs text-stone-500" aria-live="polite">
                    {f.file ? formatSize(f.size) : t.uploading}
                  </span>
                  <button
                    type="button"
                    onClick={() => setPending((p) => p.filter((x) => x.key !== f.key))}
                    aria-label={t.removeFile(f.name)}
                    title={t.removeFile(f.name)}
                    className="flex size-7 shrink-0 items-center justify-center rounded-lg text-stone-500 hover:bg-stone-200 dark:hover:bg-stone-800"
                  >
                    <Icon name="close" className="size-3.5" />
                  </button>
                </li>
              ))}
            </ul>
          )}
          <div
            className={`mx-auto flex ${wide} items-end gap-1.5 rounded-2xl border bg-white py-1.5 pl-1.5 pr-1.5 shadow-sm focus-within:border-accent focus-within:ring-2 focus-within:ring-accent/40 dark:bg-stone-900 ${
              dragging ? "border-dashed border-accent" : "border-stone-300 dark:border-stone-700"
            }`}
          >
            <input
              ref={fileInputRef}
              type="file"
              multiple
              accept={UPLOAD_ACCEPT}
              className="hidden"
              data-testid="file-input"
              onChange={(e) => {
                if (e.target.files) attach(e.target.files);
                e.target.value = ""; // the same file can be picked again
              }}
            />
            <AttachMenu onUpload={() => fileInputRef.current?.click()} onGoogle={attachGoogle} onProblem={flash} />
            <textarea
              ref={inputRef}
              value={input}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  submit();
                }
              }}
              onPaste={(e) => {
                const files = pastedFiles(e.clipboardData);
                if (!files.length) return;
                e.preventDefault();
                attach(files);
              }}
              rows={1}
              placeholder={dragging ? t.dropHere : listening ? t.listening : placeholder}
              aria-label={t.message}
              className="field-sizing-content max-h-40 min-h-9 flex-1 resize-none self-center bg-transparent py-1.5 text-base outline-none placeholder:text-stone-500 dark:placeholder:text-stone-400"
            />
            {canDictate && !busy && (
              <button
                type="button"
                onClick={dictate}
                aria-label={t.dictate}
                title={t.dictate}
                aria-pressed={listening}
                className="flex size-11 shrink-0 items-center justify-center rounded-xl text-stone-500 hover:bg-stone-100 sm:size-9 aria-pressed:bg-red-50 aria-pressed:text-red-600 dark:hover:bg-stone-800"
              >
                <Icon name="mic" className="size-5" />
              </button>
            )}
            {busy ? (
              <button
                type="button"
                onClick={stop}
                className="flex h-11 shrink-0 items-center gap-1.5 rounded-xl border border-stone-300 px-3 sm:h-9 text-sm font-medium hover:bg-stone-100 dark:border-stone-700 dark:hover:bg-stone-800"
              >
                <Icon name="stop" className="size-3.5" />
                {t.stop}
              </button>
            ) : (
              <button
                type="submit"
                disabled={!canSend}
                aria-label={t.send}
                title={t.send}
                className="flex size-11 shrink-0 items-center justify-center rounded-xl bg-accent text-white sm:size-9 disabled:bg-stone-300 disabled:text-stone-500 dark:disabled:bg-stone-700 dark:disabled:text-stone-400"
              >
                <Icon name="send" className="size-5" />
              </button>
            )}
          </div>
          <p className={`mx-auto mt-1.5 flex ${wide} flex-wrap gap-x-4 text-xs text-stone-600 dark:text-stone-400`}>
            <span data-testid="ai-disclosure">{t.aiDisclosure}</span>
            <span className="hidden sm:inline">{t.hintKeys}</span>
          </p>
        </form>
      </div>
      {tasksOpen && (
        <TasksDialog
          tasks={reportList?.reports.filter((r) => r.schedule !== "none") ?? null}
          available={!!reportList?.scheduling_available}
          user={user}
          notice={notice}
          onNew={(example) =>
            setDialog({
              mode: "schedule",
              report: null,
              draft: newDraft(example ? { title: example.title, question: example.text, schedule: example.schedule } : {}),
            })
          }
          onEdit={editReport}
          onRun={emailReport}
          onPause={pauseTask}
          onDelete={deleteReport}
          onRefresh={loadReports}
          onClose={() => setTasksOpen(false)}
        />
      )}
      {dialog && (
        <ReportDialog
          mode={dialog.mode}
          draft={dialog.draft}
          user={user?.toLowerCase() ?? null}
          schedulingAvailable={!!reportList?.scheduling_available}
          whatsappSimulated={!!reportList?.whatsapp_simulated}
          onSave={saveReport}
          onClose={() => setDialog(null)}
        />
      )}
      {confirming && (
        <ConfirmDialog text={confirming.text} confirmLabel={t.delete} onConfirm={confirming.run} onClose={() => setConfirming(null)} />
      )}
      {renaming && (
        <RenameDialog
          title={t.renamePrompt}
          value={renaming.title}
          onSave={(title) => changeConversation(renaming, { title })}
          onClose={() => setRenaming(null)}
        />
      )}
      {notice && !tasksOpen && (
        <p role="status" className="fixed bottom-[calc(6rem+env(safe-area-inset-bottom))] left-1/2 z-50 w-max max-w-[calc(100vw-2rem)] -translate-x-1/2 rounded-xl bg-stone-900 px-4 py-2 text-center text-sm text-white shadow-lg sm:max-w-md dark:bg-stone-100 dark:text-stone-900">
          {notice}
        </p>
      )}
    </div>
  );
}
