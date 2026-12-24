"use client";

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  MAX_BLOCK_TEXT, addBlock, addable, cleaned, moveBlock, parseColor, removable, sameDesign,
  type MailBlock, type MailDesign, type MailKind, type MailSettings,
} from "@/lib/mail";
import Chevron from "./Chevron";
import { useI18n } from "./I18n";
import { Icon, type IconName } from "./Icons";

export type Api = (path: string, method?: string, body?: unknown, background?: boolean) => Promise<any>;

export const button = "rounded-lg border border-stone-200 px-3 py-1.5 text-sm hover:bg-stone-100 disabled:opacity-50 disabled:hover:bg-transparent dark:border-stone-700 dark:hover:bg-stone-900";
export const primary = "rounded-lg bg-accent px-4 py-1.5 text-sm font-medium text-white hover:opacity-90 disabled:opacity-50";
export const hint = "text-xs text-stone-600 dark:text-stone-400";
export const field = "w-full rounded-lg border border-stone-300 bg-white px-3 py-2 text-sm focus:border-accent dark:border-stone-700 dark:bg-stone-900";

const MAX_INSTRUCTION = 2000; // as the agent takes
const FRAME = { desktop: 720, mobile: 375 };
const chip = "rounded-full border border-stone-300 px-3 py-1 text-xs hover:bg-stone-100 disabled:opacity-50 max-sm:py-2 dark:border-stone-700 dark:hover:bg-stone-900";
const iconButton = "flex size-9 items-center justify-center rounded-lg text-stone-500 hover:bg-stone-100 hover:text-stone-900 disabled:opacity-30 disabled:hover:bg-transparent dark:text-stone-400 dark:hover:bg-stone-800 dark:hover:text-stone-100";

/** Designs the emails, by hand or by asking Claude, next to a preview of them. */
export default function MailTemplate({ api, saved, original, design, onDesign, kind, onKind, onSaved, onNotice }: {
  api: Api;
  saved: MailDesign;
  original: MailDesign;
  design: MailDesign;
  onDesign: (design: MailDesign) => void;
  kind: MailKind;
  onKind: (kind: MailKind) => void;
  onSaved: (data: MailSettings) => void;
  onNotice: (text: string | null) => void;
}) {
  const { t, locale } = useI18n();
  const [busy, setBusy] = useState<"ai" | "save" | null>(null);
  const [instruction, setInstruction] = useState("");
  const [note, setNote] = useState<string | null>(null);
  const [past, setPast] = useState<MailDesign[]>([]); // before each design by AI
  const dirty = !sameDesign(design, saved);

  const ask = async () => {
    if (!instruction.trim()) return;
    setBusy("ai");
    setNote(null);
    onNotice(null);
    const made = await api("mail/redesign", "POST", { instruction: instruction.trim(), design: cleaned(design), language: locale });
    setBusy(null);
    if (!made) return;
    setPast([...past, design]);
    onDesign(made.design);
    setNote(made.note || t.mailAiDone);
    setInstruction("");
  };

  const back = (to: MailDesign) => {
    onDesign(to);
    setPast([]);
    setNote(null);
  };

  return (
    <section aria-labelledby="mail-template">
      <h2 id="mail-template" className="text-base font-semibold">{t.mailTemplate}</h2>
      <p className="mt-1 max-w-2xl text-sm text-stone-600 dark:text-stone-400">{t.mailTemplateIntro}</p>

      <div className="mt-5 grid items-start gap-6 lg:grid-cols-[minmax(0,22rem)_minmax(0,1fr)] lg:grid-rows-[auto_1fr]">
        <fieldset disabled={busy !== null} className="min-w-0 text-sm">
          <legend className="sr-only">{t.mailAi}</legend>
          <form
            className="rounded-xl border border-stone-200 p-4 dark:border-stone-800"
            onSubmit={(e) => {
              e.preventDefault();
              ask();
            }}
          >
            <label htmlFor="mail-ai" className="flex items-center gap-1.5 font-medium">
              <Icon name="spark" className="size-4 text-accent dark:text-sky-400" />
              {t.mailAi}
            </label>
            <textarea
              id="mail-ai"
              rows={3}
              value={instruction}
              onChange={(e) => setInstruction(e.target.value)}
              maxLength={MAX_INSTRUCTION}
              placeholder={t.mailAiPlaceholder}
              aria-describedby="mail-ai-hint"
              className={`mt-2 ${field}`}
            />
            <div className="mt-2 flex flex-wrap gap-1.5">
              {t.mailAiIdeas.map((idea) => (
                <button key={idea} type="button" className={`${chip} text-left`} onClick={() => setInstruction(idea)}>{idea}</button>
              ))}
            </div>
            <p id="mail-ai-hint" className={`mt-2 ${hint}`}>{t.mailAiHint}</p>
            <div className="mt-3 flex flex-wrap items-center gap-2">
              <button type="submit" disabled={busy !== null || !instruction.trim()} className={primary}>
                {busy === "ai" ? t.mailAiBusy : t.mailAiAsk}
              </button>
              {past.length > 0 && busy === null && (
                <button
                  type="button"
                  className={button}
                  onClick={() => {
                    onDesign(past[past.length - 1]);
                    setPast(past.slice(0, -1));
                    setNote(null);
                  }}
                >
                  {t.mailAiUndo}
                </button>
              )}
            </div>
            <p role="status" className="mt-3 rounded-lg bg-stone-100 px-3 py-2 empty:hidden dark:bg-stone-900">{note}</p>
          </form>
        </fieldset>

        {/* On a phone it comes right after asking the AI; next to everything on wider screens. */}
        <div className="min-w-0 lg:sticky lg:top-4 lg:col-start-2 lg:row-span-2 lg:row-start-1">
          <Preview api={api} design={design} kind={kind} onKind={onKind} busy={busy === "ai"} />
        </div>

        <fieldset disabled={busy !== null} className="min-w-0 space-y-6 text-sm">
          <legend className="sr-only">{t.mailTemplate}</legend>
          <Look design={design} onDesign={onDesign} />
          <Blocks design={design} onDesign={onDesign} />

          <div className="flex flex-wrap items-center gap-2 border-t border-stone-200 pt-4 dark:border-stone-800">
            <button
              type="button"
              disabled={busy !== null || !dirty}
              className={primary}
              onClick={async () => {
                setBusy("save");
                onNotice(null);
                const d = await api("mail/design", "PATCH", { design: cleaned(design) });
                setBusy(null);
                if (d) {
                  setPast([]);
                  setNote(null);
                  onSaved(d);
                }
              }}
            >
              {t.mailTemplateSave}
            </button>
            {dirty && <button type="button" className={button} onClick={() => back(saved)}>{t.discard}</button>}
            {!sameDesign(design, original) && (
              <button type="button" className={button} onClick={() => back(original)}>{t.mailTemplateRestore}</button>
            )}
            {dirty && <p className={`basis-full ${hint}`}>{t.mailTemplateUnsaved}</p>}
          </div>
        </fieldset>
      </div>
    </section>
  );
}

// ---------- fields ----------

/** One of a few options, all in sight. */
function Choice<T extends string>({ label, value, options, onChange, hidden }: {
  label: string;
  value: T;
  options: Record<T, string>;
  onChange: (value: T) => void;
  hidden?: boolean; // the label, when what's around says it
}) {
  const name = `mail-${label}`;
  return (
    <fieldset>
      <legend className={hidden ? "sr-only" : "text-xs font-medium"}>{label}</legend>
      <div className={`inline-flex max-w-full flex-wrap rounded-lg border border-stone-300 p-0.5 dark:border-stone-700 ${hidden ? "" : "mt-1"}`}>
        {(Object.keys(options) as T[]).map((key) => (
          <label
            key={key}
            className="cursor-pointer rounded-md px-2.5 py-1 text-xs has-checked:bg-accent has-checked:text-white has-focus-visible:outline-2 has-focus-visible:outline-offset-2 has-focus-visible:outline-accent has-disabled:cursor-default max-sm:py-2 dark:has-focus-visible:outline-sky-400"
          >
            <input type="radio" name={name} value={key} checked={value === key} onChange={() => onChange(key)} className="sr-only" />
            {options[key]}
          </label>
        ))}
      </div>
    </fieldset>
  );
}

/** A color to pick, or to paste from a brand guide. */
function Color({ label, value, onChange }: { label: string; value: string; onChange: (value: string) => void }) {
  const { t } = useI18n();
  const [typed, setTyped] = useState<string | null>(null);
  const wrong = typed !== null && !parseColor(typed);
  return (
    <div role="group" aria-label={label}>
      <span className="text-xs font-medium" aria-hidden="true">{label}</span>
      <div className="mt-1 flex items-center gap-2">
        <input
          type="color"
          aria-label={label}
          value={value.toLowerCase()}
          onChange={(e) => {
            setTyped(null);
            onChange(e.target.value.toUpperCase());
          }}
          className="h-9 w-10 shrink-0 cursor-pointer rounded-lg border border-stone-300 bg-white p-1 dark:border-stone-700 dark:bg-stone-900"
        />
        <input
          aria-label={t.mailColorCode(label)}
          value={typed ?? value}
          onChange={(e) => {
            setTyped(e.target.value);
            const color = parseColor(e.target.value);
            if (color) onChange(color);
          }}
          onBlur={() => setTyped(null)}
          aria-invalid={wrong}
          maxLength={9}
          autoComplete="off"
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          className={`${field} min-w-0 px-2 font-mono text-xs uppercase aria-invalid:border-red-600`}
        />
      </div>
    </div>
  );
}

function Look({ design, onDesign }: { design: MailDesign; onDesign: (design: MailDesign) => void }) {
  const { t } = useI18n();
  const set = (changes: Partial<MailDesign>) => onDesign({ ...design, ...changes });
  return (
    <div className="space-y-4">
      <h3 className="font-medium">{t.mailLook}</h3>
      <div className="grid grid-cols-[repeat(auto-fit,minmax(8.5rem,1fr))] gap-3">
        <Color label={t.mailAccent} value={design.accent} onChange={(accent) => set({ accent })} />
        <Color label={t.mailCard} value={design.card} onChange={(card) => set({ card })} />
        <Color label={t.mailBackground} value={design.background} onChange={(background) => set({ background })} />
      </div>
      <Choice label={t.mailFont} value={design.font} options={t.mailFonts} onChange={(font) => set({ font })} />
      <Choice label={t.mailCorners} value={design.corners} options={t.mailCornerNames} onChange={(corners) => set({ corners })} />
    </div>
  );
}

// ---------- the blocks ----------

const BLOCK_ICONS: Record<MailBlock["type"], IconName> = {
  logo: "building", title: "bars", text: "edit", content: "table", button: "send", divider: "more", footer: "doc",
};

function Blocks({ design, onDesign }: { design: MailDesign; onDesign: (design: MailDesign) => void }) {
  const { t } = useI18n();
  const [open, setOpen] = useState<number | null>(null);
  const list = useRef<HTMLOListElement>(null);
  const focus = useRef<string | null>(null); // what to focus once the list has changed

  useEffect(() => {
    if (!focus.current) return;
    const buttons = focus.current.split(",").map((id) => list.current?.querySelector<HTMLButtonElement>(`[data-do="${id}"]`));
    focus.current = null;
    buttons.find((b) => b && !b.disabled)?.focus();
  });
  // A design from elsewhere (AI, undo, restore) can have fewer blocks.
  const shown = open !== null && open < design.blocks.length ? open : null;

  const set = (at: number, changes: Partial<MailBlock>) =>
    onDesign({ ...design, blocks: design.blocks.map((b, i) => (i === at ? { ...b, ...changes } : b)) });
  const move = (from: number, to: number) => {
    onDesign(moveBlock(design, from, to));
    setOpen(shown === from ? to : shown === to ? from : shown);
    // The keyboard stays with the block that moved.
    focus.current = to < from ? `up-${to},down-${to}` : `down-${to},up-${to}`;
  };

  return (
    <div>
      <h3 className="font-medium">{t.mailBlocks}</h3>
      <p className={`mt-1 ${hint}`}>{t.mailBlocksHint}</p>
      <ol ref={list} className="mt-2 divide-y divide-stone-200 rounded-xl border border-stone-200 dark:divide-stone-800 dark:border-stone-800" data-testid="mail-blocks">
        {design.blocks.map((block, i) => {
          const name = t.mailBlockNames[block.type];
          return (
            <li key={i}>
              <div className="flex items-center pr-1">
                <button
                  type="button"
                  data-do={`open-${i}`}
                  aria-expanded={shown === i}
                  onClick={() => setOpen(shown === i ? null : i)}
                  className="flex min-w-0 flex-1 items-center gap-2 px-3 py-2.5 text-left"
                >
                  <Chevron className={shown === i ? "rotate-90" : ""} />
                  <Icon name={BLOCK_ICONS[block.type]} className="size-4 text-stone-500 dark:text-stone-400" />
                  <span className="shrink-0">{name}</span>
                  <span className={`min-w-0 truncate ${hint}`}>{block.type === "text" ? block.text || t.mailTextEmpty : ""}</span>
                </button>
                <button type="button" data-do={`up-${i}`} className={iconButton} disabled={i === 0} aria-label={t.mailBlockUp(name)} title={t.mailBlockUp(name)} onClick={() => move(i, i - 1)}>
                  <Icon name="chevron" className="size-4 -rotate-90" />
                </button>
                <button type="button" data-do={`down-${i}`} className={iconButton} disabled={i === design.blocks.length - 1} aria-label={t.mailBlockDown(name)} title={t.mailBlockDown(name)} onClick={() => move(i, i + 1)}>
                  <Icon name="chevron" className="size-4 rotate-90" />
                </button>
                {removable(design, i) ? (
                  <button
                    type="button"
                    className={iconButton}
                    aria-label={t.mailBlockRemove(name)}
                    title={t.mailBlockRemove(name)}
                    onClick={() => {
                      onDesign({ ...design, blocks: design.blocks.toSpliced(i, 1) });
                      setOpen(null);
                      focus.current = `open-${Math.min(i, design.blocks.length - 2)}`;
                    }}
                  >
                    <Icon name="trash" className="size-4" />
                  </button>
                ) : (
                  <span className="size-9" />
                )}
              </div>
              {shown === i && <BlockSettings block={block} design={design} onChange={(changes) => set(i, changes)} />}
            </li>
          );
        })}
      </ol>
      {addable(design).length > 0 && (
        <div className="mt-2 flex flex-wrap items-center gap-1.5">
          <span className="text-xs font-medium">{t.mailBlockAdd}</span>
          {addable(design).map((type) => (
            <button
              key={type}
              type="button"
              className={`${chip} flex items-center gap-1`}
              onClick={() => {
                const [next, at] = addBlock(design, type);
                onDesign(next);
                setOpen(at);
                focus.current = `open-${at}`;
              }}
            >
              <Icon name="plus" className="size-3" />
              {t.mailBlockNames[type]}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

function BlockSettings({ block, design, onChange }: { block: MailBlock; design: MailDesign; onChange: (changes: Partial<MailBlock>) => void }) {
  const { t } = useI18n();
  const written = block.type === "text" || block.type === "footer" || block.type === "button";
  const placed = block.type !== "content" && block.type !== "divider";
  return (
    <div className="space-y-3 px-3 pb-4 pt-1">
      {block.type === "logo" && (
        <Choice label={t.mailLogo} value={block.logo} options={t.mailLogos} onChange={(logo) => onChange({ logo })} />
      )}
      {written && (
        <label className="block">
          <span className="text-xs font-medium">{t.mailBlockText[block.type as "text" | "footer" | "button"]}</span>
          {block.type === "button" ? (
            <input value={block.text} onChange={(e) => onChange({ text: e.target.value })} maxLength={60} placeholder={t.mailButtonUsual} className={`mt-1 ${field}`} />
          ) : (
            <textarea rows={4} value={block.text} onChange={(e) => onChange({ text: e.target.value })} maxLength={MAX_BLOCK_TEXT} className={`mt-1 ${field}`} />
          )}
          <span className={`mt-1 block ${hint}`}>
            {block.type === "button" ? t.mailButtonHint : block.type === "footer" ? t.mailFooterHint : t.mailTextHint}
          </span>
        </label>
      )}
      {(block.type === "content" || block.type === "title") && (
        <p className={hint}>{block.type === "content" ? t.mailContentHint : t.mailTitleHint}</p>
      )}
      {placed && (
        <div className="flex flex-wrap gap-x-4 gap-y-3">
          <Choice label={t.mailAlign} value={block.align} options={t.mailAligns} onChange={(align) => onChange({ align })} />
          <Choice label={t.mailSize} value={block.size} options={t.mailSizes} onChange={(size) => onChange({ size })} />
        </div>
      )}
      <label className="flex items-center gap-2">
        <input
          type="checkbox"
          checked={block.background !== ""}
          onChange={(e) => onChange({ background: e.target.checked ? design.accent : "" })}
          className="size-4 accent-accent"
        />
        {t.mailBand}
      </label>
      {block.background && <Color label={t.mailBandColor} value={block.background} onChange={(background) => onChange({ background })} />}
    </div>
  );
}

// ---------- the preview ----------

/** The email as the agent builds it, with made-up figures. */
function Preview({ api, design, kind, onKind, busy }: {
  api: Api;
  design: MailDesign;
  kind: MailKind;
  onKind: (kind: MailKind) => void;
  busy: boolean;
}) {
  const { t, locale } = useI18n();
  const [mail, setMail] = useState<{ subject: string; html: string } | null>(null);
  const [device, setDevice] = useState<keyof typeof FRAME>(() => (window.matchMedia("(max-width: 639px)").matches ? "mobile" : "desktop"));
  const box = useRef<HTMLDivElement>(null);
  const frame = useRef<HTMLIFrameElement>(null);
  const [room, setRoom] = useState(FRAME.desktop);
  const [height, setHeight] = useState(480);

  const request = JSON.stringify({ design: cleaned(design), kind, language: locale });
  useEffect(() => {
    let current = true;
    const timer = setTimeout(async () => {
      const d = await api("mail/preview", "POST", JSON.parse(request), true);
      if (d && current) setMail(d);
    }, 200);
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [api, request]);

  // The whole email is shown, and scrolls outside the frame, so a change doesn't lose the place.
  const measure = () => {
    const body = frame.current?.contentDocument?.body;
    if (body) setHeight(Math.ceil(body.getBoundingClientRect().height));
  };
  useLayoutEffect(measure, [device]);
  useEffect(() => {
    const observer = new ResizeObserver(([entry]) => setRoom(entry.contentRect.width));
    if (box.current) observer.observe(box.current);
    return () => observer.disconnect();
  }, []);
  const width = FRAME[device];
  const scale = Math.min(1, room / width);

  return (
    <div>
      <div className="flex flex-wrap items-center gap-2">
        <label className="mr-auto flex min-w-0 items-center gap-2">
          <span className="text-sm font-medium">{t.mailPreviewKind}</span>
          <select
            value={kind}
            onChange={(e) => onKind(e.target.value as MailKind)}
            className="min-w-0 max-w-full cursor-pointer rounded-lg border border-stone-300 bg-white px-2 py-1 text-xs max-sm:py-2 dark:border-stone-700 dark:bg-stone-900"
          >
            {Object.entries(t.mailKinds).map(([key, name]) => <option key={key} value={key}>{name}</option>)}
          </select>
        </label>
        <Choice label={t.mailPreviewDevice} value={device} options={t.mailDevices} onChange={setDevice} hidden />
      </div>
      <div className="mt-2 overflow-hidden rounded-xl border border-stone-200 dark:border-stone-800">
        <p className="truncate border-b border-stone-200 px-3 py-2 text-xs dark:border-stone-800">
          <span className="text-stone-600 dark:text-stone-400">{t.mailSubject}</span> {mail?.subject}
        </p>
        <div
          tabIndex={0}
          role="group"
          aria-label={t.mailPreview}
          aria-busy={busy}
          className={`max-h-[70dvh] overflow-y-auto bg-stone-100 [scrollbar-gutter:stable] transition-opacity lg:max-h-[calc(100dvh-8rem)] dark:bg-stone-900 ${busy ? "opacity-50" : ""}`}
        >
          <div ref={box}>
            <div className="mx-auto overflow-hidden" style={{ width: width * scale, height: height * scale }}>
              {mail && (
                // No scripts, forms or windows: same-origin only to measure it. Its links open nothing.
                <iframe
                  ref={frame}
                  title={t.mailPreview}
                  sandbox="allow-same-origin"
                  srcDoc={mail.html.replace("<head>", '<head><base target="_blank">')}
                  onLoad={measure}
                  style={{ width, height, transform: `scale(${scale})`, transformOrigin: "0 0", colorScheme: "light" }}
                  className="border-0"
                  data-testid="mail-preview"
                />
              )}
            </div>
          </div>
        </div>
      </div>
      <p className={`mt-1.5 ${hint}`}>{t.mailPreviewHint}</p>
    </div>
  );
}
