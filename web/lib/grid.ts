// Sorting and filtering for the Admin page's grids.

/** Lower case without accents, so "bogota" finds "Bogotá". */
export const fold = (text: string) => text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();

/** Whether every word of the search is in one of the texts. An empty search finds everything. */
export function matches(search: string, ...texts: string[]): boolean {
  const all = texts.map(fold).join("\n");
  return fold(search).split(/\s+/).every((word) => all.includes(word));
}

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

/** A copy of the rows sorted by a value of theirs: numbers by size, texts A to Z, the empty ones last. */
export function sorted<T>(rows: readonly T[], value: (row: T) => string | number, desc = false): T[] {
  const way = desc ? -1 : 1;
  return [...rows].sort((x, y) => {
    const a = value(x);
    const b = value(y);
    if (a === "" || b === "") return Number(a === "") - Number(b === "");
    return way * (typeof a === "number" && typeof b === "number" ? a - b : collator.compare(String(a), String(b)));
  });
}

/** How many pages these rows take: one at least. */
export const pageCount = (total: number, size: number) => Math.max(1, Math.ceil(total / size));
