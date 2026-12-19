"use client";

import { useEffect, useId, useRef, useState } from "react";
import { Icon } from "./Icons";
import { useI18n } from "./I18n";

/** The hotel in the header when there are many: a button that opens a list with a search box.
 * Arrow keys move through the list, Enter picks, Escape closes. */
export default function HotelPicker({
  hotels,
  value,
  onChange,
}: {
  hotels: { hotel_code: string; name: string }[];
  value: string | null;
  onChange: (code: string) => void;
}) {
  const { t } = useI18n();
  const id = useId();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const ref = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const current = hotels.find((h) => h.hotel_code === value);
  const q = query.trim().toLowerCase();
  const shown = q ? hotels.filter((h) => `${h.name} ${h.hotel_code}`.toLowerCase().includes(q)) : hotels;

  useEffect(() => {
    if (!open) return;
    const outside = (e: MouseEvent) => !ref.current?.contains(e.target as Node) && setOpen(false);
    document.addEventListener("mousedown", outside);
    return () => document.removeEventListener("mousedown", outside);
  }, [open]);

  useEffect(() => {
    if (open) document.getElementById(`${id}-${active}`)?.scrollIntoView({ block: "nearest" });
  }, [open, active, id]);

  function show() {
    setQuery("");
    setActive(Math.max(0, hotels.findIndex((h) => h.hotel_code === value)));
    setOpen(true);
  }

  function close(focus = true) {
    setOpen(false);
    if (focus) buttonRef.current?.focus();
  }

  function pick(code: string) {
    onChange(code);
    close();
  }

  return (
    <div ref={ref} className="relative flex min-w-0 flex-1 sm:flex-none">
      <button
        ref={buttonRef}
        type="button"
        onClick={() => (open ? close() : show())}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label={`${t.hotel}: ${current?.name ?? ""}`}
        className="flex min-w-0 flex-1 items-center gap-1.5 rounded-xl border border-stone-200 bg-white py-1 pl-2.5 pr-2 text-sm font-medium max-sm:min-h-11 dark:border-stone-700 dark:bg-stone-900"
      >
        <Icon name="building" className="size-4 text-stone-500" />
        <span className="min-w-0 flex-1 truncate text-left sm:max-w-44">{current?.name}</span>
        <Icon name="chevron" className="size-3.5 rotate-90 text-stone-500" />
      </button>
      {open && (
        <div className="absolute left-0 top-full z-40 mt-1 w-80 max-w-[calc(100vw-1.5rem)] rounded-xl border border-stone-200 bg-white p-1.5 shadow-lg dark:border-stone-700 dark:bg-stone-900">
          <label className="flex items-center gap-2 rounded-lg border border-stone-200 px-2.5 py-1.5 text-sm focus-within:border-accent focus-within:ring-2 focus-within:ring-accent/40 dark:border-stone-700">
            <Icon name="search" className="size-4 text-stone-500" />
            <input
              autoFocus
              role="combobox"
              aria-expanded="true"
              aria-controls={`${id}-list`}
              aria-activedescendant={shown[active] ? `${id}-${active}` : undefined}
              aria-autocomplete="list"
              aria-label={t.searchHotels}
              placeholder={t.searchHotels}
              value={query}
              onChange={(e) => {
                setQuery(e.target.value);
                setActive(0);
              }}
              onKeyDown={(e) => {
                if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                  e.preventDefault();
                  if (shown.length) setActive((a) => (a + (e.key === "ArrowDown" ? 1 : -1) + shown.length) % shown.length);
                } else if (e.key === "Enter") {
                  e.preventDefault();
                  if (shown[active]) pick(shown[active].hotel_code);
                } else if (e.key === "Escape") {
                  e.preventDefault();
                  close();
                } else if (e.key === "Tab") close(false);
              }}
              className="min-w-0 flex-1 bg-transparent outline-none placeholder:text-stone-500 dark:placeholder:text-stone-400"
            />
          </label>
          <ul id={`${id}-list`} role="listbox" aria-label={t.hotel} className="mt-1 max-h-72 overflow-y-auto overscroll-contain">
            {shown.map((h, i) => (
              <li
                key={h.hotel_code}
                id={`${id}-${i}`}
                role="option"
                aria-selected={h.hotel_code === value}
                onMouseDown={(e) => e.preventDefault()} // the search box keeps the focus
                onClick={() => pick(h.hotel_code)}
                onMouseEnter={() => setActive(i)}
                className={`flex min-h-10 cursor-pointer items-center gap-2 rounded-lg px-2.5 py-1.5 text-sm ${i === active ? "bg-stone-100 dark:bg-stone-800" : ""}`}
              >
                <span className="min-w-0 flex-1 truncate">{h.name}</span>
                {h.hotel_code === value && <Icon name="check" className="size-4 text-accent dark:text-sky-400" />}
              </li>
            ))}
          </ul>
          {shown.length === 0 && <p className="px-2.5 py-2 text-sm text-stone-600 dark:text-stone-400" role="status">{t.noHotelMatch}</p>}
        </div>
      )}
    </div>
  );
}
