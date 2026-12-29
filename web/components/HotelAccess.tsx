"use client";

import { useState } from "react";
import type { Hotel } from "@/lib/agent";
import { matches, sorted } from "@/lib/grid";
import { useI18n } from "./I18n";
import { Icon } from "./Icons";

/** Hotels to choose (the ones a user can see, or to change at once): a list to tick, with a filter, and a first box that ticks or unticks
 * all the hotels in the list (the ones that match, when it's filtered). */
export default function HotelAccess({ hotels, value, onChange }: { hotels: Pick<Hotel, "id" | "code" | "name" | "city">[]; value: number[]; onChange: (ids: number[]) => void }) {
  const { t } = useI18n();
  const [search, setSearch] = useState("");
  const chosen = new Set(value);
  const all = sorted(hotels, (h) => h.name);
  const shown = all.filter((h) => matches(search, h.name, h.code, h.city));
  const ticked = shown.filter((h) => chosen.has(h.id)).length;
  const names = all.filter((h) => chosen.has(h.id)).map((h) => h.name);

  function set(ids: number[], on: boolean) {
    onChange(on ? [...new Set([...value, ...ids])] : value.filter((id) => !ids.includes(id)));
  }

  return (
    <div className="mt-2 rounded-xl border border-stone-200 dark:border-stone-800">
      <label className="flex items-center gap-2 rounded-t-xl px-3 focus-within:outline-2 focus-within:-outline-offset-2 focus-within:outline-accent dark:focus-within:outline-sky-400">
        <Icon name="search" className="size-4 text-stone-500" />
        <input
          type="search"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && e.preventDefault()} // it isn't for sending the form
          placeholder={t.hotelFilter}
          aria-label={t.hotelFilter}
          className="min-w-0 flex-1 bg-transparent py-2.5 outline-none placeholder:text-stone-500 dark:placeholder:text-stone-400"
        />
      </label>
      <div className="flex items-center gap-3 border-y border-stone-200 bg-stone-100 pr-3 dark:border-stone-800 dark:bg-stone-900">
        <label className={`flex min-w-0 flex-1 items-center gap-3 py-2.5 pl-3 font-medium ${shown.length ? "cursor-pointer" : "opacity-60"}`}>
          <input
            type="checkbox"
            ref={(box) => { if (box) box.indeterminate = ticked > 0 && ticked < shown.length; }}
            checked={shown.length > 0 && ticked === shown.length}
            disabled={!shown.length}
            onChange={(e) => set(shown.map((h) => h.id), e.target.checked)}
            className="size-4 shrink-0"
          />
          {search.trim() ? t.hotelsMatching(shown.length) : t.hotelsAll(shown.length)}
        </label>
        <span role="status" className="text-right tabular-nums text-stone-600 dark:text-stone-400">{t.hotelsChosen(names.length, hotels.length)}</span>
      </div>
      <ul className="max-h-80 overflow-y-auto overscroll-contain py-1">
        {shown.map((h) => (
          <li key={h.id}>
            <label className="flex cursor-pointer items-center gap-3 px-3 py-1.5 hover:bg-stone-100 has-checked:bg-accent/8 max-md:py-2.5 dark:hover:bg-stone-900 dark:has-checked:bg-accent/25">
              <input type="checkbox" name="hotel" value={h.code} checked={chosen.has(h.id)} onChange={(e) => set([h.id], e.target.checked)} className="size-4 shrink-0" />
              <span className="min-w-0 flex-1">
                {h.name} <span className="text-xs text-stone-600 dark:text-stone-400">{h.code}</span>
              </span>
              <span className="text-xs text-stone-600 dark:text-stone-400">{h.city}</span>
            </label>
          </li>
        ))}
        {!shown.length && <li className="px-3 py-4 text-center text-stone-600 dark:text-stone-400">{t.noHotelMatch}</li>}
      </ul>
      {names.length > 0 && names.length < hotels.length && (
        <p className="line-clamp-3 border-t border-stone-200 px-3 py-2 text-xs text-stone-600 dark:border-stone-800 dark:text-stone-400">{names.join(", ")}</p>
      )}
    </div>
  );
}
