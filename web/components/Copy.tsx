"use client";

import { useState } from "react";
import { useI18n } from "./I18n";

/** Copies `text`, and says so for a moment. */
export default function Copy({ text }: { text: string }) {
  const { t } = useI18n();
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      className="rounded-lg border border-stone-200 px-3 py-1.5 text-sm hover:bg-stone-100 dark:border-stone-700 dark:hover:bg-stone-800"
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(text);
          setCopied(true);
          setTimeout(() => setCopied(false), 2000);
        } catch {} // not allowed: the text is there to select
      }}
    >
      <span role="status">{copied ? t.copied : t.copy}</span>
    </button>
  );
}
