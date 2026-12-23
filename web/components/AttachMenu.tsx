"use client";

import { useEffect, useId, useRef, useState } from "react";
import { Icon } from "./Icons";
import { useI18n } from "./I18n";

/** The paperclip of the message box: opens a panel to upload files or add a Google file by its link. */
export default function AttachMenu({
  onUpload,
  onGoogle,
  onProblem,
}: {
  onUpload: () => void;
  onGoogle: (url: string) => Promise<string | null>; // why it can't be attached, or null when it is
  onProblem: (message: string) => void; // the same, when the panel was closed meanwhile
}) {
  const { t } = useI18n();
  const id = useId();
  const [open, setOpen] = useState(false);
  const [url, setUrl] = useState("");
  const [adding, setAdding] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const ref = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const isOpen = useRef(open);
  isOpen.current = open;

  useEffect(() => {
    if (!open) return;
    const outside = (e: MouseEvent) => !ref.current?.contains(e.target as Node) && setOpen(false);
    document.addEventListener("mousedown", outside);
    return () => document.removeEventListener("mousedown", outside);
  }, [open]);

  function close() {
    setOpen(false);
    setError(null);
    buttonRef.current?.focus();
  }

  async function add() {
    if (!url.trim() || adding) return;
    setAdding(true);
    setError(null);
    const problem = await onGoogle(url.trim());
    setAdding(false);
    if (!problem) setUrl("");
    if (!isOpen.current) {
      if (problem) onProblem(problem);
    } else if (problem) setError(problem);
    else close();
  }

  return (
    <div
      ref={ref}
      className="relative shrink-0"
      onKeyDown={(e) => {
        if (e.key === "Escape" && open) close();
      }}
    >
      <button
        ref={buttonRef}
        type="button"
        onClick={() => (open ? close() : setOpen(true))}
        aria-expanded={open}
        aria-controls={`${id}-panel`}
        aria-label={t.attach}
        title={t.attach}
        className="flex size-11 items-center justify-center rounded-xl text-stone-500 hover:bg-stone-100 aria-expanded:bg-stone-100 sm:size-9 dark:hover:bg-stone-800 dark:aria-expanded:bg-stone-800"
      >
        <Icon name="clip" className="size-5" />
      </button>
      {open && (
        <div
          id={`${id}-panel`}
          role="group"
          aria-label={t.attach}
          className="absolute bottom-full left-0 z-40 mb-3 w-88 max-w-[calc(100vw-2.5rem)] rounded-xl border border-stone-200 bg-white p-1.5 shadow-lg dark:border-stone-700 dark:bg-stone-900"
        >
          <button
            type="button"
            autoFocus
            onClick={() => {
              close();
              onUpload();
            }}
            className="flex w-full items-start gap-3 rounded-lg px-3 py-2.5 text-left hover:bg-stone-100 dark:hover:bg-stone-800"
          >
            <Icon name="upload" className="mt-0.5 size-4 text-stone-500" />
            <span className="min-w-0">
              <span className="block text-sm font-medium">{t.uploadFiles}</span>
              <span className="block text-xs text-stone-600 dark:text-stone-400">{t.attachHint}</span>
            </span>
          </button>
          <div className="mt-1 flex items-start gap-3 border-t border-stone-100 px-3 pb-2 pt-3 dark:border-stone-800">
            <Icon name="doc" className="mt-0.5 size-4 text-stone-500" />
            <div className="min-w-0 flex-1">
              <label htmlFor={`${id}-url`} className="block text-sm font-medium">
                {t.googleFile}
              </label>
              <div className="mt-1.5 flex gap-1.5">
                <input
                  id={`${id}-url`}
                  inputMode="url"
                  autoComplete="off"
                  value={url}
                  onChange={(e) => {
                    setUrl(e.target.value);
                    setError(null);
                  }}
                  onKeyDown={(e) => {
                    // The panel is inside the message's form: Enter adds the link instead of sending.
                    if (e.key !== "Enter" || e.nativeEvent.isComposing) return;
                    e.preventDefault();
                    add();
                  }}
                  placeholder="https://docs.google.com/…"
                  aria-invalid={!!error}
                  aria-describedby={`${id}-help`}
                  className="min-w-0 flex-1 rounded-lg border border-stone-300 bg-transparent px-2.5 py-1.5 text-base outline-none placeholder:text-stone-500 focus:border-accent focus:ring-2 focus:ring-accent/40 aria-invalid:border-red-600 sm:text-sm dark:border-stone-700 dark:placeholder:text-stone-400"
                />
                <button
                  type="button"
                  onClick={add}
                  disabled={!url.trim() || adding}
                  className="shrink-0 rounded-lg bg-accent px-3 py-1.5 text-sm font-medium text-white disabled:bg-stone-300 disabled:text-stone-500 dark:disabled:bg-stone-700 dark:disabled:text-stone-400"
                >
                  {adding ? t.uploading : t.addLink}
                </button>
              </div>
              <p
                id={`${id}-help`}
                role={error ? "alert" : undefined}
                className={`mt-1.5 text-xs ${error ? "text-red-700 dark:text-red-400" : "text-stone-600 dark:text-stone-400"}`}
              >
                {error ?? t.googleHint}
              </p>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
