import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  Dictation,
  GRACE_MS,
  NOTHING_MS,
  PAUSE_MS,
  heardText,
  type DictationEnd,
  type Recognition,
  type RecognitionResult,
} from "./dictation";

/** A stand-in for the browser's speech recognition: the test plays the browser's part. */
class FakeRecognition implements Recognition {
  static all: FakeRecognition[] = [];
  static failStart = false;
  lang = "";
  interimResults = false;
  continuous = true;
  maxAlternatives = 0;
  started = false;
  stopped = false;
  aborted = false;
  onstart: (() => void) | null = null;
  onaudiostart: (() => void) | null = null;
  onresult: ((e: { results: ArrayLike<RecognitionResult> }) => void) | null = null;
  onerror: ((e: { error?: string }) => void) | null = null;
  onend: (() => void) | null = null;
  constructor() {
    FakeRecognition.all.push(this);
  }
  start() {
    if (FakeRecognition.failStart) throw new Error("InvalidStateError");
    this.started = true;
  }
  stop() {
    this.stopped = true;
  }
  abort() {
    this.aborted = true;
  }
  say(...phrases: (string | [string, boolean])[]) {
    const results = phrases.map((p) => {
      const [text, isFinal] = typeof p === "string" ? [p, false] : p;
      return Object.assign([{ transcript: text }], { isFinal });
    });
    this.onresult?.({ results });
  }
}

let now = 0;
let ends: DictationEnd[];
let texts: string[];
const handlers = () => ({ onText: (s: string) => texts.push(s), onEnd: (e: DictationEnd) => ends.push(e) });
const latest = () => FakeRecognition.all[FakeRecognition.all.length - 1];

beforeEach(() => {
  vi.useFakeTimers();
  FakeRecognition.all = [];
  FakeRecognition.failStart = false;
  now = 0;
  ends = [];
  texts = [];
});
afterEach(() => vi.useRealTimers());

function dictation() {
  return new Dictation(FakeRecognition, () => now);
}

function wait(ms: number) {
  now += ms;
  vi.advanceTimersByTime(ms);
}

describe("dictation", () => {
  it("puts the words in as they come and ends with the final phrase", () => {
    const d = dictation();
    expect(d.start("es-CO", handlers())).toBe(true);
    const rec = latest();
    expect(rec).toMatchObject({ lang: "es-CO", interimResults: true, continuous: false, started: true });
    wait(800);
    rec.say("cómo va");
    rec.say(["cómo va diciembre", true]);
    expect(texts).toEqual(["cómo va", "cómo va diciembre"]);
    expect(rec.stopped).toBe(true);
    rec.onend?.();
    expect(ends).toEqual(["done"]);
    expect(d.active).toBe(false);
  });

  it("works again after a session the browser never ended (Safari on iPhone)", () => {
    const d = dictation();
    d.start("es-CO", handlers());
    const first = latest();
    wait(500);
    first.say("ocupación de hoy"); // and then nothing: no final result, no end event
    wait(PAUSE_MS);
    expect(first.stopped).toBe(true);
    wait(GRACE_MS);
    expect(ends).toEqual(["done"]); // the button is free again without the browser's end event
    expect(first.aborted).toBe(true); // and the microphone is let go of
    expect(d.active).toBe(false);

    d.start("es-CO", handlers());
    const second = latest();
    expect(second).not.toBe(first);
    expect(second.started).toBe(true);
    first.onend?.(); // a late event from the first session changes nothing
    second.say(["tarifa promedio", true]);
    expect(texts.at(-1)).toBe("tarifa promedio");
  });

  it("starting again ends the earlier session first", () => {
    const d = dictation();
    d.start("en-US", handlers());
    const first = latest();
    d.start("en-US", handlers());
    expect(first.aborted).toBe(true);
    expect(first.onresult).toBeNull();
    expect(ends).toEqual([]); // replaced quietly
  });

  it("a tap stops it, keeping what was heard, even if the browser never answers", () => {
    const d = dictation();
    d.start("en-US", handlers());
    wait(2000);
    d.stop();
    expect(latest().stopped).toBe(true);
    latest().say(["last words", true]); // what stop() hands back
    wait(GRACE_MS);
    expect(texts).toEqual(["last words"]);
    expect(ends).toEqual(["done"]);
  });

  it("a tap before any words is just a stop", () => {
    const d = dictation();
    d.start("en-US", handlers());
    wait(3000);
    d.stop();
    latest().onend?.();
    expect(ends).toEqual(["stopped"]);
  });

  it("cancel (sending the message) lets nothing more into the box", () => {
    const d = dictation();
    d.start("en-US", handlers());
    const rec = latest();
    rec.say("how is");
    d.cancel();
    expect(rec.aborted).toBe(true);
    rec.onresult?.({ results: [Object.assign([{ transcript: "how is December" }], { isFinal: true })] });
    wait(NOTHING_MS + GRACE_MS);
    expect(texts).toEqual(["how is"]);
    expect(ends).toEqual([]);
  });

  it("gives up when nothing is heard", () => {
    const d = dictation();
    d.start("en-US", handlers());
    wait(NOTHING_MS);
    expect(latest().stopped).toBe(true);
    wait(GRACE_MS);
    expect(ends).toEqual(["nothing"]);
  });

  it("reports a browser that won't dictate (Chrome on iPhone)", () => {
    const d = dictation();
    d.start("es-CO", handlers());
    wait(50);
    latest().onerror?.({ error: "service-not-allowed" });
    latest().onend?.();
    expect(ends).toEqual(["unsupported"]);
  });

  it("an end straight away with nothing heard is a refusal; later it's silence", () => {
    const d = dictation();
    d.start("es-CO", handlers());
    wait(200);
    latest().onend?.();
    d.start("es-CO", handlers());
    wait(6000);
    latest().onend?.();
    expect(ends).toEqual(["refused", "nothing"]);
  });

  it("tells a refused microphone from one the person said no to", () => {
    const d = dictation();
    d.start("es-CO", handlers());
    wait(100);
    latest().onerror?.({ error: "not-allowed" });
    d.start("es-CO", handlers());
    wait(4000); // the person read the question and said no
    latest().onerror?.({ error: "not-allowed" });
    expect(ends).toEqual(["refused", "denied"]);
  });

  it("a browser that throws on start", () => {
    FakeRecognition.failStart = true;
    const d = dictation();
    expect(d.start("en-US", handlers())).toBe(false);
    expect(ends).toEqual(["refused"]);
    expect(d.active).toBe(false);
  });
});

describe("heard text", () => {
  const results = (...texts: string[]) => texts.map((t) => Object.assign([{ transcript: t }], { isFinal: false }));

  it("joins the phrases", () => {
    expect(heardText(results("ocupación ", " de hoy"))).toBe("ocupación de hoy");
  });

  it("doesn't repeat a phrase Safari sends again", () => {
    expect(heardText(results("how is", "how is December looking"))).toBe("how is December looking");
    expect(heardText(results("how is December", "how is"))).toBe("how is December");
    expect(heardText(results("", "  "))).toBe("");
  });
});
