import { describe, expect, it } from "vitest";
import { AnswerRefused, followAnswer } from "./answer";
import type { SseEvent } from "./sse";

const EVENTS = [
  { event: "conversation", data: { id: "conv_1" } },
  { event: "text", data: { text: "First, " } },
  { event: "text", data: { text: "second." } },
  { event: "done", data: {} },
];

/** The agent's stream of the events after `after`, cut before number `cut`. */
function stream(after: number, cut = EVENTS.length + 1, { hang = false } = {}): Response {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      EVENTS.forEach((ev, i) => {
        const id = i + 1;
        if (id <= after || id >= cut) return;
        controller.enqueue(new TextEncoder().encode(`id: ${id}\nevent: ${ev.event}\ndata: ${JSON.stringify(ev.data)}\n\n`));
      });
      if (!hang) controller.close();
    },
  });
  return new Response(body);
}

async function collect(open: (after: number) => Promise<Response>, options: Parameters<typeof followAnswer>[1] = {}) {
  const events: SseEvent[] = [];
  const waits: number[] = [];
  const wait = async (ms: number) => void waits.push(ms);
  let error: unknown = null;
  try {
    for await (const ev of followAnswer(open, { wait, ...options })) events.push(ev);
  } catch (e) {
    error = e;
  }
  return { names: events.map((e) => e.event), ids: events.map((e) => e.id), waits, error };
}

describe("followAnswer", () => {
  it("asks for what it missed when the connection closes early", async () => {
    const asked: number[] = [];
    const r = await collect(async (after) => {
      asked.push(after);
      return stream(after, asked.length === 1 ? 3 : undefined);
    });
    expect(asked).toEqual([0, 2]);
    expect(r).toMatchObject({ names: ["conversation", "text", "text", "done"], ids: ["1", "2", "3", "4"], error: null });
  });

  it("sends the question again when no reply came, and gives up after a few tries", async () => {
    let tries = 0;
    const back = await collect(async (after) => {
      if (++tries < 3) throw new TypeError("offline");
      return stream(after);
    });
    expect(back.names.at(-1)).toBe("done");
    const lost = await collect(async () => {
      throw new TypeError("offline");
    });
    expect(lost.waits).toEqual([500, 1500, 4000]);
    expect(String(lost.error)).toContain("offline");
  });

  it("starts counting tries again after every event", async () => {
    const r = await collect(async (after) => stream(after, after + 2)); // one event per connection
    expect(r).toMatchObject({ names: ["conversation", "text", "text", "done"], waits: [500, 500, 500], error: null });
  });

  it("doesn't insist when the server refuses, or no longer has the answer", async () => {
    const refused = await collect(async () => Response.json({ detail: "Busy." }, { status: 409 }));
    expect(refused.error).toBeInstanceOf(AnswerRefused);
    expect(refused.error).toMatchObject({ status: 409, body: '{"detail":"Busy."}' });
    const gone = await collect(async (after) => (after ? new Response("", { status: 404 }) : stream(0, 3)));
    expect(gone.names).toEqual(["conversation", "text"]);
    expect(gone.error).toMatchObject({ status: 404 });
    // A server that is starting again is worth waiting for.
    let restarts = 0;
    const back = await collect(async (after) =>
      after && ++restarts < 2 ? new Response("", { status: 502 }) : stream(after, after ? undefined : 3));
    expect(back.names.at(-1)).toBe("done");
  });

  it("leaves a connection that went silent", async () => {
    let first = true;
    const r = await collect(async (after) => {
      const res = stream(after, first ? 3 : undefined, { hang: first });
      first = false;
      return res;
    }, { silentMs: 20 });
    expect(r).toMatchObject({ names: ["conversation", "text", "text", "done"], error: null });
  });

  it("stops at once when told to", async () => {
    const controller = new AbortController();
    const r = await collect(async (after) => {
      controller.abort();
      return stream(after, 3);
    }, { signal: controller.signal });
    expect(r.waits).toEqual([]);
    expect(r.error).not.toBeNull();
  });
});
