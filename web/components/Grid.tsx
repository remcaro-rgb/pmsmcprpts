"use client";

import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { formatNumber } from "@/lib/i18n";
import { useI18n } from "./I18n";
import { Icon } from "./Icons";

// The parts the Admin page's grids share: the look, the column headers that sort and filter, and the pages.

export const gridField =
  "mt-1 w-full min-w-0 rounded-lg border border-stone-300 bg-white px-3 py-1.5 text-sm focus:border-accent max-md:py-2.5 dark:border-stone-700 dark:bg-stone-900";
export const gridButton =
  "rounded-lg border border-stone-200 px-3 py-1.5 text-sm hover:bg-stone-100 disabled:opacity-50 disabled:hover:bg-transparent max-md:py-2.5 dark:border-stone-700 dark:hover:bg-stone-900";
export const gridBox = "overflow-x-auto rounded-xl border border-stone-200 dark:border-stone-800";
/** The header's row: the colour of the main buttons, with white labels, in both themes. */
export const gridHead = "bg-accent text-white";
const SIZES = [25, 50, 100];

/** A header without anything to click. */
export function PlainHead({ children }: { children: ReactNode }) {
  return <th scope="col" className="px-3 py-2.5 font-medium">{children}</th>;
}

/** A column's header: its label sorts, and the funnel opens its filter, `children`. */
export function ColumnHead({ label, sorted, onSort, filtered, onClear, right = false, children }: {
  label: string;
  sorted: "ascending" | "descending" | null;
  onSort: () => void;
  filtered: boolean;
  onClear: () => void;
  right?: boolean; // numbers line up on the right
  children: ReactNode;
}) {
  const { t } = useI18n();
  const onBlue = "rounded-md hover:bg-white/15 focus-visible:-outline-offset-2 focus-visible:outline-white";
  return (
    <th
      role="columnheader"
      scope="col"
      aria-label={label}
      aria-sort={sorted ?? undefined}
      className="px-1 py-1 font-medium first:pl-2"
    >
      <div className={`flex items-center ${right ? "justify-end" : ""}`}>
        <button
          type="button"
          onClick={onSort}
          aria-description={t.gridSortable}
          className={`group flex min-h-8 items-center gap-1 px-1 py-1 ${onBlue} ${right ? "flex-row-reverse text-right" : "text-left"}`}
        >
          {label}
          {sorted
            ? <Icon name="chevron" className={`size-3 ${sorted === "descending" ? "rotate-90" : "-rotate-90"}`} />
            : <Icon name="sort" className="size-3 opacity-60 group-hover:opacity-100" />}
        </button>
        <HeadFilter label={label} filtered={filtered} onClear={onClear} look={onBlue}>{children}</HeadFilter>
      </div>
    </th>
  );
}

const ROOM = 280; // px a filter needs under its button; with less, it opens above if there's more there

function HeadFilter({ label, filtered, onClear, look, children }: { label: string; filtered: boolean; onClear: () => void; look: string; children: ReactNode }) {
  const { t } = useI18n();
  const id = useId();
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);

  // Next to its button, inside the window. (Firefox doesn't have CSS anchor positioning.)
  function place() {
    if (!button.current || !panel.current) return;
    const at = button.current.getBoundingClientRect();
    const { clientWidth, clientHeight } = document.documentElement;
    const width = Math.min(272, clientWidth - 16);
    const under = clientHeight - at.bottom;
    const above = under < ROOM && at.top > under;
    Object.assign(panel.current.style, {
      width: `${width}px`,
      left: `${Math.max(8, Math.min(at.left, clientWidth - width - 8))}px`,
      top: above ? "auto" : `${at.bottom + 6}px`,
      bottom: above ? `${clientHeight - at.top + 6}px` : "auto",
      maxHeight: `${(above ? at.top : under) - 14}px`,
    });
  }
  useEffect(() => {
    if (!open) return;
    window.addEventListener("scroll", place, true);
    window.addEventListener("resize", place);
    return () => {
      window.removeEventListener("scroll", place, true);
      window.removeEventListener("resize", place);
    };
  }, [open]);

  const name = filtered ? t.gridFilterOn(label) : t.gridFilter(label);
  return (
    <>
      <button
        ref={button}
        type="button"
        popoverTarget={id}
        aria-label={name}
        title={name}
        className={`flex h-8 w-6 shrink-0 items-center justify-center ${look}`}
      >
        <span className={`flex size-5 items-center justify-center rounded ${filtered ? "bg-white text-accent" : ""}`}>
          <Icon name="filter" className={`size-3.5 ${filtered ? "fill-current" : ""}`} />
        </span>
      </button>
      {/* In the top layer, so the grid's scrolling box doesn't cut it off. */}
      <div
        ref={panel}
        id={id}
        popover="auto"
        role="group"
        aria-label={t.gridFilter(label)}
        onBeforeToggle={(e) => {
          if (e.newState !== "open") return;
          place();
          setOpen(true);
        }}
        onToggle={(e) => {
          if (e.newState === "open") panel.current?.querySelector<HTMLElement>("input, select")?.focus();
          else setOpen(false);
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter" && e.target instanceof HTMLInputElement) {
            e.preventDefault();
            panel.current?.hidePopover();
          }
        }}
        className="fixed inset-auto m-0 overflow-y-auto rounded-xl border border-stone-200 bg-white p-3 text-left text-sm font-normal text-stone-900 shadow-lg dark:border-stone-700 dark:bg-stone-900 dark:text-stone-100"
      >
        {open && (
          <div className="space-y-3">
            {children}
            <button type="button" disabled={!filtered} onClick={onClear} className={`w-full ${gridButton} dark:hover:bg-stone-800`}>{t.gridClearColumn}</button>
          </div>
        )}
      </div>
    </>
  );
}

/** A filter's field under its name. */
export function Labelled({ text, children }: { text: string; children: ReactNode }) {
  return (
    <label className="block min-w-0">
      <span className="font-medium">{text}</span>
      {children}
    </label>
  );
}

/** Sorting on phones, where each row is a card and the headers aren't in sight. */
export function SortMenu<C extends string>({ columns, labels, sort, desc, onSort, onReverse }: {
  columns: readonly C[];
  labels: Record<C, string>;
  sort: C;
  desc: boolean;
  onSort: (column: C) => void;
  onReverse: () => void;
}) {
  const { t } = useI18n();
  const order = desc ? t.gridDescending : t.gridAscending;
  return (
    <div className="flex w-full items-end gap-2 md:hidden">
      <label className="min-w-0 flex-1">
        <span className="font-medium">{t.gridSort}</span>
        <select value={sort} onChange={(e) => onSort(e.target.value as C)} className={gridField}>
          {columns.map((c) => <option key={c} value={c}>{labels[c]}</option>)}
        </select>
      </label>
      <button type="button" className={`${gridButton} flex items-center gap-1`} aria-label={`${t.gridReverse} (${order})`} onClick={onReverse}>
        <Icon name="chevron" className={`size-4 ${desc ? "rotate-90" : "-rotate-90"}`} />
        {order}
      </button>
    </div>
  );
}

export function GridPages({ label, page, pages, size, onPage, onSize }: {
  label: string;
  page: number;
  pages: number;
  size: number;
  onPage: (page: number) => void;
  onSize: (size: number) => void;
}) {
  const { t, locale } = useI18n();
  return (
    <nav aria-label={label} className="mt-3 flex flex-wrap items-center gap-2 text-sm">
      <button type="button" className={gridButton} disabled={page <= 1} onClick={() => onPage(page - 1)}>{t.gridPrevious}</button>
      <span className="px-1 tabular-nums">{t.gridPageOf(formatNumber(page, locale), formatNumber(pages, locale))}</span>
      <button type="button" className={gridButton} disabled={page >= pages} onClick={() => onPage(page + 1)}>{t.gridNext}</button>
      <label className="ml-auto flex items-center gap-2">
        <span className="whitespace-nowrap text-stone-600 dark:text-stone-400">{t.gridPerPage}</span>
        <select value={size} onChange={(e) => onSize(Number(e.target.value))} className={`${gridField} mt-0 w-auto`}>
          {SIZES.map((n) => <option key={n}>{n}</option>)}
        </select>
      </label>
    </nav>
  );
}
