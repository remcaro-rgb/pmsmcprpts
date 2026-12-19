"use client";

import { useState } from "react";
import { useI18n } from "./I18n";
import Modal from "./Modal";

const cancelButton = "rounded-lg border border-stone-200 px-4 py-1.5 text-sm hover:bg-stone-100 dark:border-stone-700 dark:hover:bg-stone-800";
const card = "w-full max-w-sm space-y-4 rounded-2xl bg-white p-5 shadow-2xl dark:bg-stone-900";
const placed = "items-end justify-center pb-[calc(0.75rem+env(safe-area-inset-bottom))] sm:items-center";

/** Asks before something that can't be undone. */
export function ConfirmDialog({
  text,
  confirmLabel,
  onConfirm,
  onClose,
}: {
  text: string;
  confirmLabel: string;
  onConfirm: () => void;
  onClose: () => void;
}) {
  const { t } = useI18n();
  return (
    <Modal label={text} onClose={onClose} className={placed}>
      <div className={card}>
        <p className="text-[15px] font-medium">{text}</p>
        <div className="flex justify-end gap-2">
          <button type="button" autoFocus onClick={onClose} className={cancelButton}>
            {t.cancel}
          </button>
          <button
            type="button"
            onClick={() => {
              onClose();
              onConfirm();
            }}
            className="rounded-lg bg-red-700 px-4 py-1.5 text-sm font-medium text-white hover:bg-red-800"
          >
            {confirmLabel}
          </button>
        </div>
      </div>
    </Modal>
  );
}

/** Asks for a new name. */
export function RenameDialog({
  title,
  value: initial,
  onSave,
  onClose,
}: {
  title: string;
  value: string;
  onSave: (value: string) => void;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const [value, setValue] = useState(initial);
  return (
    <Modal label={title} onClose={onClose} className={placed}>
      <form
        className={card}
        onSubmit={(e) => {
          e.preventDefault();
          onClose();
          if (value.trim() && value.trim() !== initial) onSave(value.trim());
        }}
      >
        <label className="block space-y-1 text-sm">
          <span className="font-medium">{title}</span>
          <input
            autoFocus
            value={value}
            maxLength={200}
            onChange={(e) => setValue(e.target.value)}
            onFocus={(e) => e.target.select()}
            className="w-full rounded-lg border border-stone-300 bg-white px-3 py-2 text-sm focus:border-accent dark:border-stone-700 dark:bg-stone-950"
          />
        </label>
        <div className="flex justify-end gap-2">
          <button type="button" onClick={onClose} className={cancelButton}>
            {t.cancel}
          </button>
          <button type="submit" disabled={!value.trim()} className="rounded-lg bg-accent px-4 py-1.5 text-sm font-medium text-white disabled:opacity-50">
            {t.save}
          </button>
        </div>
      </form>
    </Modal>
  );
}
