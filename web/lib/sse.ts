/** `id`: the event's number, when the server numbers them. */
export type SseEvent = { event: string; data: unknown; id?: string };

/** Incremental parser for a text/event-stream body. Feed it chunks; it calls onEvent per event. */
export function createSseParser(onEvent: (event: SseEvent) => void) {
  let buffer = "";
  return (chunk: string) => {
    buffer += chunk.replace(/\r\n?/g, "\n");
    let boundary: number;
    while ((boundary = buffer.indexOf("\n\n")) >= 0) {
      const raw = buffer.slice(0, boundary);
      buffer = buffer.slice(boundary + 2);
      let event = "message";
      let id: string | undefined;
      const data: string[] = [];
      for (const line of raw.split("\n")) {
        if (line.startsWith("event:")) event = line.slice(6).trim();
        else if (line.startsWith("id:")) id = line.slice(3).trim();
        else if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
      }
      if (data.length) onEvent({ event, data: JSON.parse(data.join("\n")), ...(id ? { id } : {}) });
    }
  };
}

/** One chunk, or an error when nothing at all arrives for `silentMs`. */
async function readWithin(reader: ReadableStreamDefaultReader<Uint8Array>, silentMs?: number) {
  if (!silentMs) return reader.read();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const silence = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error("The connection went silent."));
      reader.cancel().catch(() => {});
    }, silentMs);
  });
  try {
    return await Promise.race([reader.read(), silence]);
  } finally {
    clearTimeout(timer);
  }
}

/** Yields the events of a server-sent-events response body as they arrive. With `silentMs`, gives up
 * when the connection says nothing for that long. */
export async function* readSse(body: ReadableStream<Uint8Array>, silentMs?: number): AsyncGenerator<SseEvent> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  const queue: SseEvent[] = [];
  const parse = createSseParser((e) => queue.push(e));
  try {
    while (true) {
      const { done, value } = await readWithin(reader, silentMs);
      if (done) break;
      parse(decoder.decode(value, { stream: true }));
      while (queue.length) yield queue.shift()!;
    }
  } finally {
    reader.releaseLock();
  }
}
