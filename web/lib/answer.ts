// Follows an answer to its end, across lost connections. The website and the mobile app share it:
// the answer goes on in the agent, whose events are numbered, so a new connection asks for the rest.

import { readSse, type SseEvent } from "./sse";

/** Ids the agent accepts for an answer (the asker makes one up for each question). */
export const ANSWER_ID = /^[A-Za-z0-9-]{8,64}$/;

const LAST_EVENTS = new Set(["done", "error", "refusal", "stopped"]);
const RETRY_AFTER_MS = [500, 1500, 4000];
// The agent sends something at least every 15 seconds; after this long the connection is dead.
const SILENT_MS = 45_000;

/** The server refused the question, or no longer has the answer (404). */
export class AnswerRefused extends Error {
  constructor(readonly status: number, readonly body: string) {
    super(`HTTP ${status}`);
  }
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Yields the answer's events. `open(after)` asks for the ones after that number: the question
 * itself when it's 0 (the agent asks once however often it's sent), else GET /api/chat/{id}?after=.
 * Throws AnswerRefused, or the last connection's error when trying again doesn't help. */
export async function* followAnswer(
  open: (after: number) => Promise<Response>,
  { signal, wait = sleep, silentMs = SILENT_MS }: { signal?: AbortSignal; wait?: (ms: number) => Promise<void>; silentMs?: number } = {},
): AsyncGenerator<SseEvent> {
  let after = 0;
  let failures = 0;
  while (true) {
    let ended = false;
    let problem: unknown = new Error("The connection closed.");
    try {
      const res = await open(after);
      if (!res.ok && (after === 0 || res.status === 404)) throw new AnswerRefused(res.status, await res.text());
      if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
      for await (const ev of readSse(res.body, silentMs)) {
        if (ev.id) after = Number(ev.id);
        failures = 0;
        ended ||= LAST_EVENTS.has(ev.event);
        yield ev;
      }
    } catch (e) {
      if (e instanceof AnswerRefused) throw e;
      problem = e;
    }
    // Read to the end of the stream, not just to the last event: then the next question can be asked.
    if (ended) return;
    if (signal?.aborted || failures >= RETRY_AFTER_MS.length) throw problem;
    await wait(RETRY_AFTER_MS[failures++]);
    if (signal?.aborted) throw problem;
  }
}
