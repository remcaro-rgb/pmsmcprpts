// Dictating into the message box with the browser's speech recognition (Safari on iPhone, iPad and
// Mac; Chrome and Edge on computers and Android).
//
// Each tap of the microphone starts a fresh session, and the page ends it itself: when the browser
// says the phrase is final, after a pause, after a time limit, or when the message is sent. It never
// waits for the browser to report the end, because Safari on iPhone sometimes never does after the
// first phrase (no "end", no "error", the microphone still on: WebKit's speech-api issue 96). The
// old code waited, so the button stayed "on" and every later tap only stopped a session that was
// already dead.
//
// Chrome, Firefox and Edge on iPhone run on Apple's WebKit without its speech service: the page sees
// the API, but the browser refuses it at once ("service-not-allowed", WebKit bug 239816). There, and
// in any other browser that refuses it, the keyboard's own microphone is the way to dictate; the
// page says so and remembers it for that browser.

export type RecognitionAlternative = { transcript: string };
export type RecognitionResult = ArrayLike<RecognitionAlternative> & { isFinal?: boolean };
export type Recognition = {
  lang: string;
  interimResults: boolean;
  continuous: boolean;
  maxAlternatives: number;
  start: () => void;
  stop: () => void;
  abort: () => void;
  onstart: (() => void) | null;
  onaudiostart: (() => void) | null;
  onresult: ((e: { results: ArrayLike<RecognitionResult> }) => void) | null;
  onerror: ((e: { error?: string }) => void) | null;
  onend: (() => void) | null;
};
export type RecognitionCtor = new () => Recognition;

/** How a session ended:
 * - "done": it heard something (the text is in the box);
 * - "stopped": the person stopped it before anything was heard;
 * - "nothing": it heard nothing (silence, or the browser stopped delivering words);
 * - "unsupported": this browser won't let the page dictate (remembered: later taps use the keyboard);
 * - "refused": it was refused at once without saying it can't (most likely the same, or a setting
 *   on the phone; not remembered);
 * - "denied": the microphone or speech recognition isn't allowed for the site. */
export type DictationEnd = "done" | "stopped" | "nothing" | "unsupported" | "refused" | "denied";

export type DictationHandlers = {
  onText: (said: string) => void; // everything heard so far in this session
  onEnd: (end: DictationEnd) => void;
};

export const PAUSE_MS = 2000; // quiet after the last words: the phrase is over
export const NOTHING_MS = 8000; // no words at all since the tap
export const LIMIT_MS = 60_000; // one session at most
export const GRACE_MS = 1200; // after asking it to stop, how long to wait for the browser to end
export const QUICK_MS = 1500; // ending sooner than this, with nothing heard, is a refusal

const UNSUPPORTED = new Set(["service-not-allowed", "audio-capture", "language-not-supported", "bad-grammar"]);

export function speechRecognition(): RecognitionCtor | null {
  if (typeof window === "undefined") return null;
  const w = window as unknown as { SpeechRecognition?: RecognitionCtor; webkitSpeechRecognition?: RecognitionCtor };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
}

/** The words of a session's results. Safari sometimes repeats what it already sent in a new result
 * (each one the whole phrase so far): keep the longest of those instead of saying it twice. */
export function heardText(results: ArrayLike<RecognitionResult>): string {
  const parts: string[] = [];
  for (const result of Array.from(results)) {
    const text = (result[0]?.transcript ?? "").replace(/\s+/g, " ").trim();
    if (!text) continue;
    const last = parts[parts.length - 1];
    if (last !== undefined && text.toLowerCase().startsWith(last.toLowerCase())) parts[parts.length - 1] = text;
    else if (last === undefined || !last.toLowerCase().startsWith(text.toLowerCase())) parts.push(text);
  }
  return parts.join(" ");
}

type Session = {
  rec: Recognition;
  handlers: DictationHandlers;
  startedAt: number;
  heard: boolean;
  stopping: boolean; // the page asked it to stop (tap, pause, limit or final phrase)
  byPerson: boolean; // the person tapped to stop
  timers: Partial<Record<"pause" | "nothing" | "limit" | "grace", ReturnType<typeof setTimeout>>>;
};

export class Dictation {
  private session: Session | null = null;

  constructor(
    private readonly Ctor: RecognitionCtor,
    private readonly now: () => number = () => Date.now(),
  ) {}

  get active(): boolean {
    return this.session !== null;
  }

  /** Starts listening (ending any earlier session first). False if the browser refused to start. */
  start(lang: string, handlers: DictationHandlers): boolean {
    this.cancel(); // an earlier session still holding the microphone keeps the next one deaf
    const rec = new this.Ctor();
    rec.lang = lang;
    rec.interimResults = true; // Safari on iPhone often sends no final result without them
    rec.continuous = false; // Safari stops sending words in continuous mode
    rec.maxAlternatives = 1;
    const s: Session = { rec, handlers, startedAt: this.now(), heard: false, stopping: false, byPerson: false, timers: {} };
    this.session = s;

    rec.onresult = (e) => {
      if (this.session !== s) return;
      const said = heardText(e.results);
      if (said) {
        s.heard = true;
        clearTimeout(s.timers.nothing);
        handlers.onText(said);
      }
      const results = Array.from(e.results);
      if (results.length && results[results.length - 1].isFinal) this.askToStop(s);
      else if (said && !s.stopping) {
        clearTimeout(s.timers.pause);
        s.timers.pause = setTimeout(() => this.askToStop(s), PAUSE_MS);
      }
    };
    rec.onerror = (e) => {
      if (this.session !== s || e.error === "aborted") return;
      const error = e.error ?? "";
      if (UNSUPPORTED.has(error)) this.finish(s, "unsupported");
      // Refused at once: the browser's or the phone's setting (not remembered: it can be changed).
      // After a while: the person said no when asked.
      else if (error === "not-allowed") this.finish(s, this.now() - s.startedAt < QUICK_MS ? "refused" : "denied");
      else if (s.heard) this.finish(s, "done");
      else this.finish(s, "nothing"); // "no-speech", "network", …
    };
    rec.onend = () => {
      if (this.session !== s) return;
      this.finish(s, this.ending(s));
    };

    s.timers.nothing = setTimeout(() => this.askToStop(s), NOTHING_MS);
    s.timers.limit = setTimeout(() => this.askToStop(s), LIMIT_MS);
    try {
      rec.start();
    } catch {
      this.finish(s, "refused"); // e.g. the browser still thinks another session is running
      return false;
    }
    return true;
  }

  /** The person tapped to stop: keeps what was heard (a last result may still arrive). */
  stop(): void {
    const s = this.session;
    if (!s) return;
    s.byPerson = true;
    this.askToStop(s);
  }

  /** Ends the session at once and quietly: no more words, no end report (e.g. the message was sent). */
  cancel(): void {
    const s = this.session;
    if (!s) return;
    this.release(s);
  }

  private ending(s: Session): DictationEnd {
    if (s.heard) return "done";
    if (s.byPerson) return "stopped";
    if (!s.stopping && this.now() - s.startedAt < QUICK_MS) return "refused";
    return "nothing";
  }

  private askToStop(s: Session): void {
    if (this.session !== s || s.stopping) return;
    s.stopping = true;
    clearTimeout(s.timers.pause);
    clearTimeout(s.timers.nothing);
    try {
      s.rec.stop();
    } catch {}
    // Safari may never report the end: don't wait for it.
    s.timers.grace = setTimeout(() => this.finish(s, this.ending(s)), GRACE_MS);
  }

  private finish(s: Session, end: DictationEnd): void {
    if (this.session !== s) return;
    this.release(s);
    s.handlers.onEnd(end);
  }

  private release(s: Session): void {
    for (const timer of Object.values(s.timers)) clearTimeout(timer);
    const rec = s.rec;
    rec.onresult = rec.onerror = rec.onend = rec.onstart = rec.onaudiostart = null;
    try {
      rec.abort(); // let go of the microphone even if the browser lost track of the session
    } catch {}
    if (this.session === s) this.session = null;
  }
}

// Browsers that refused (remembered with the browser's user agent, so an update tries again).
const UNSUPPORTED_KEY = "pms_dictation_unsupported";

export function keyboardOnly(): boolean {
  try {
    return localStorage.getItem(UNSUPPORTED_KEY) === navigator.userAgent;
  } catch {
    return false;
  }
}

export function rememberKeyboardOnly(): void {
  try {
    localStorage.setItem(UNSUPPORTED_KEY, navigator.userAgent);
  } catch {}
}
