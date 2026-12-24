// A conversation on screen: its messages, the answer being written, and what can be done with them.
// Leaving the screen or the app doesn't end an answer: the server goes on with it, and coming back
// picks it up where it was (web/lib/answer.ts).

import { randomUUID } from "expo-crypto";
import { useEffect, useRef, useState } from "react";
import { AppState } from "react-native";
import { AnswerRefused, followAnswer } from "@web/answer";
import {
  applyEvent,
  httpErrorMessage,
  messagesFromSaved,
  type AssistantMessage,
  type Message,
  type SavedConversation,
} from "@web/chat";
import type { Period } from "@web/home";
import { browserTimezone } from "@web/reports";
import type { Attachment } from "@web/uploads";
import { call, request, ServerError } from "./server";
import { useTexts, useSettings } from "./settings";

// Text arrives in small pieces: the screen takes it a few times a second.
const DRAW_MS = 80;

type Asked = { hotel: string | null; period: Period };
/** `turn`: the answer's place in the saved conversation. `body` asks it, once; without it, it's already asked. */
type Question = { answerId: string; questionId: string; assistantId: string; turn: number; conversationId?: string; body?: string };

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Resolves once the app is on screen: in the background the phone cuts its connections. */
function onScreen(): Promise<void> {
  if (AppState.currentState !== "background") return Promise.resolve();
  return new Promise((resolve) => {
    const change = AppState.addEventListener("change", (state) => {
      if (state === "background") return;
      change.remove();
      resolve();
    });
  });
}

export function useChat(savedId: string | null) {
  const t = useTexts();
  const { locale } = useSettings();
  const [messages, setMessages] = useState<Message[]>([]);
  const [conversationId, setConversationId] = useState(savedId);
  const [title, setTitle] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(savedId !== null);
  const [failed, setFailed] = useState<string | null>(null); // why the conversation didn't open
  const answering = useRef<{ id: string; leave: AbortController; connection: AbortController; stopping?: Promise<unknown> } | null>(null);
  const lost = useRef<Question | null>(null); // the question whose answer couldn't be followed
  const left = useRef(false);

  /** Shows an answer as it's written, until it ends. */
  async function follow(question: Question) {
    const { answerId, questionId, assistantId, body } = question;
    const leave = new AbortController();
    const answer = { id: answerId, leave, connection: new AbortController(), stopping: undefined as Promise<unknown> | undefined };
    answering.current = answer;
    lost.current = null;
    setBusy(true);
    const update = (fn: (m: AssistantMessage) => AssistantMessage) =>
      setMessages((all) => all.map((m) => (m.id === assistantId ? fn(m as AssistantMessage) : m)));

    const open = (after: number) => {
      answer.connection = new AbortController();
      const signal = answer.connection.signal;
      return after === 0 && body
        ? request("/api/chat", { method: "POST", body, signal })
        : request(`/api/chat/${answerId}?after=${after}`, { signal });
    };

    let id = question.conversationId; // once the server says which
    let waiting = null as { event: "text" | "thinking"; text: string } | null;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const draw = () => {
      if (timer !== null) clearTimeout(timer);
      timer = null;
      const piece = waiting;
      waiting = null;
      if (piece) update((m) => applyEvent(m, { event: piece.event, data: { text: piece.text } }));
    };
    try {
      for await (const ev of followAnswer(open, { signal: leave.signal, wait: (ms) => sleep(ms).then(onScreen) })) {
        if (ev.event === "text" || ev.event === "thinking") {
          const text = String((ev.data as { text?: string }).text ?? "");
          if (waiting && waiting.event !== ev.event) draw();
          waiting = { event: ev.event, text: (waiting?.text ?? "") + text };
          timer ??= setTimeout(draw, DRAW_MS);
          continue;
        }
        draw();
        if (ev.event === "conversation") {
          id = (ev.data as { id: string }).id;
          setConversationId(id);
        } else if (ev.event === "files") {
          const files = (ev.data as { files: Attachment[] }).files;
          setMessages((all) => all.map((m) => (m.id === questionId && m.role === "user" ? { ...m, files } : m)));
        } else if (ev.event === "asked") {
          const { hotel, period } = ev.data as { hotel: string | null; period: string | null };
          if (period) update((m) => ({ ...m, asked: { hotel, period } }));
        } else update((m) => applyEvent(m, ev));
      }
      draw();
    } catch (e) {
      draw();
      const fail = (error: string) => update((m) => ({ ...m, status: "error", error }));
      const lose = (why: unknown) => {
        // Trying again looks for this same answer, which may well be finished by then.
        lost.current = id ? { ...question, conversationId: id, body: undefined } : question;
        fail(why instanceof ServerError ? why.message : t.app.offline);
      };
      if (leave.signal.aborted) update((m) => ({ ...m, status: "stopped" }));
      else if (!(e instanceof AnswerRefused)) lose(e);
      else if (e.status !== 404 || !id) fail(httpErrorMessage(e.status, e.body, t));
      else {
        // It ended while the phone was asleep, too long ago to follow: the conversation has it, unless it failed.
        try {
          const saved = await call<SavedConversation>(`/api/conversations/${id}`);
          if (saved.turns.length > question.turn) show(saved);
          else fail(t.connectionClosed);
        } catch (why) {
          if (why instanceof ServerError && why.status === 404) fail(t.connectionClosed);
          else lose(why);
        }
      }
    } finally {
      await answer.stopping; // until then the conversation takes no other question
      if (answering.current === answer) {
        answering.current = null;
        setBusy(false);
      }
    }
  }

  /** Shows a saved conversation, and goes on with the answer being written in it. */
  function show(saved: SavedConversation) {
    if (left.current) return;
    setTitle(saved.title);
    const shown = messagesFromSaved(saved);
    const running = saved.answering;
    if (running) {
      const [questionId, assistantId, turn] = [randomUUID(), randomUUID(), saved.turns.length];
      shown.push(
        { role: "user", id: questionId, text: running.user },
        { role: "assistant", id: assistantId, parts: [], status: "streaming", turn, feedback: null },
      );
      follow({ answerId: running.answer_id, questionId, assistantId, turn, conversationId: saved.id });
    }
    setMessages(shown);
  }

  async function load(id: string) {
    setLoading(true);
    setFailed(null);
    try {
      show(await call<SavedConversation>(`/api/conversations/${id}`));
    } catch (e) {
      setFailed(e instanceof ServerError && e.status !== 404 ? e.message : t.openFailed);
    }
    setLoading(false);
  }

  useEffect(() => {
    left.current = false;
    if (savedId) load(savedId);
    return () => {
      left.current = true;
      answering.current?.leave.abort();
      answering.current?.connection.abort();
    };
    // Once per screen: a change of language doesn't open the conversation again.
  }, [savedId]);

  // Back on screen: the connection from before is most likely dead, and says nothing about it.
  useEffect(() => {
    let away = false;
    const change = AppState.addEventListener("change", (state) => {
      if (state === "background") away = true;
      else if (state === "active" && away) {
        away = false;
        answering.current?.connection.abort();
      }
    });
    return () => change.remove();
  }, []);

  /** Asks a question; `again` takes the place of the last one, which failed. */
  function ask(typed: string, asked: Asked, { files = [], again = false }: { files?: Attachment[]; again?: boolean } = {}) {
    const text = typed.trim() || (files.length ? t.useAttached : "");
    if (!text || answering.current) return;
    const [answerId, questionId, assistantId] = [randomUUID(), randomUUID(), randomUUID()];
    // Saved turns are numbered from 0; failed ones aren't saved.
    const turn = messages.filter((m) => m.role === "assistant" && m.status === "done").length;
    setMessages((all) => [
      ...(again ? all.slice(0, -2) : all),
      { role: "user", id: questionId, text, ...(files.length ? { files } : {}) },
      { role: "assistant", id: assistantId, parts: [], status: "streaming", turn, feedback: null, asked },
    ]);
    const body = JSON.stringify({
      message: text, conversation_id: conversationId, language: locale, ...asked,
      files: files.map((f) => f.file_id), timezone: browserTimezone(), answer_id: answerId,
    });
    follow({ answerId, questionId, assistantId, turn, body });
  }

  /** Asks the last question once more, or for the same answer when only the connection failed. */
  function retry(asked: Asked) {
    const last = messages.at(-1) as AssistantMessage;
    const question = messages.at(-2);
    if (question?.role !== "user" || answering.current) return;
    if (lost.current) {
      setMessages((all) => all.map((m) => (m.id === last.id ? { ...(m as AssistantMessage), parts: [], status: "streaming", error: undefined } : m)));
      follow(lost.current);
    } else ask(question.text, asked, { files: question.files ?? [], again: last.status !== "done" });
  }

  /** Ends the answer on the server too: closing the connection alone leaves it going. */
  function stop() {
    const answer = answering.current;
    if (!answer) return;
    answer.stopping ??= call(`/api/chat/${answer.id}/stop`, "POST", undefined, 5000).catch(() => {});
    answer.leave.abort();
    answer.connection.abort();
  }

  /** A thumb up or down, or a problem reported with a note. */
  async function rate(message: AssistantMessage, value: "up" | "down" | null, note?: string): Promise<void> {
    if (!conversationId || message.turn == null) return;
    await call("/api/feedback", "POST", { kind: "answer", ref: `${conversationId}:${message.turn}`, value, ...(note ? { note } : {}) });
    setMessages((all) => all.map((m) => (m.id === message.id ? { ...(m as AssistantMessage), feedback: value } : m)));
  }

  return { messages, conversationId, title, busy, loading, failed, reload: () => savedId && load(savedId), ask, retry, stop, rate };
}
