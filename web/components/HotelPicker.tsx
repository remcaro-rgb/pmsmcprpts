"use client";

import { useMemo, useState } from "react";
import type { Hotel } from "@/lib/agent";
import { useI18n } from "./I18n";

/** Searchable multi-select for many hotels: filter box, select/clear for the visible rows, and
 * removable chips for what's chosen. The parent holds the state. */
export default function HotelPicker({
  hotels,
  value,
  onChange,
}: {
  hotels: Hotel[];
  value: number[];
  onChange: (ids: number[]) => void;
}) {
  const { t } = useI18n();
  const [q, setQ] = useState("");
  const selected = useMemo(() => new Set(value), [value]);
  const visible = useMemo(() => {
    const needle = q.trim().toLowerCase();
    if (!needle) return hotels;
    return hotels.filter((h) => `${h.code} ${h.name} ${h.city ?? ""}`.toLowerCase().includes(needle));
  }, [hotels, q]);
  const chosen = hotels.filter((h) => selected.has(h.id));
  const filtering = q.trim() !== "";
  const small = "rounded-md border border-stone-200 px-2 py-1 text-xs hover:bg-stone-100 dark:border-stone-700 dark:hover:bg-stone-900";

  return (
    <div className="mt-1 space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        <input
          type="search"
          value={q}
          onChange={(e) => setQ(e.target.value)}
          onKeyDown={(e) => { if (e.key === "Enter") e.preventDefault(); }}
          placeholder={t.hotelSearch}
          aria-label={t.hotelFilterLabel}
          className="min-w-48 flex-1 rounded-lg border border-stone-300 bg-white px-3 py-1.5 text-sm outline-none focus:border-accent dark:border-stone-700 dark:bg-stone-900"
        />
        <button type="button" className={small} onClick={() => onChange([...new Set([...value, ...visible.map((h) => h.id)])])}>
          {filtering ? t.hotelSelectShown : t.hotelSelectAll}
        </button>
        <button
          type="button"
          className={small}
          onClick={() => onChange(filtering ? value.filter((id) => !visible.some((h) => h.id === id)) : [])}
        >
          {filtering ? t.hotelClearShown : t.hotelClearAll}
        </button>
      </div>
      <p className="text-xs text-stone-500" aria-live="polite">{t.hotelsSelectedCount(chosen.length, hotels.length)}</p>
      {chosen.length > 0 && (
        <ul className="flex max-h-24 flex-wrap gap-1 overflow-y-auto">
          {chosen.map((h) => (
            <li key={h.id} className="flex items-center gap-1 rounded-full bg-stone-100 py-0.5 pl-2.5 pr-1 text-xs dark:bg-stone-800">
              {h.code}
              <button
                type="button"
                aria-label={`${t.hotelRemove} ${h.code}`}
                onClick={() => onChange(value.filter((id) => id !== h.id))}
                className="flex size-4 items-center justify-center rounded-full hover:bg-stone-300 dark:hover:bg-stone-600"
              >×</button>
            </li>
          ))}
        </ul>
      )}
      <ul className="max-h-60 overflow-y-auto rounded-lg border border-stone-200 dark:border-stone-700">
        {visible.length === 0 && <li className="px-3 py-2 text-stone-500">{t.hotelNoMatches}</li>}
        {visible.map((h) => (
          <li key={h.id}>
            <label className="flex cursor-pointer items-center gap-2 px-3 py-1.5 hover:bg-stone-50 dark:hover:bg-stone-900">
              <input
                type="checkbox"
                checked={selected.has(h.id)}
                onChange={(e) => onChange(e.target.checked ? [...value, h.id] : value.filter((id) => id !== h.id))}
              />
              <span className="font-medium">{h.code}</span>
              <span className="truncate">{h.name}</span>
              {h.city && <span className="ml-auto shrink-0 text-xs text-stone-500">{h.city}</span>}
            </label>
          </li>
        ))}
      </ul>
    </div>
  );
}
