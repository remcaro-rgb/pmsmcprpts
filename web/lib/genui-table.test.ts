import { expect, it } from "vitest";
import { tableFigures, type TableProps } from "./genui-table";

const HOTELS: TableProps = {
  currency: "COP",
  columns: [
    { key: "hotel", label: "Hotel" },
    { key: "since", label: "Since", format: "date" },
    { key: "occ", label: "Occupancy", format: "percent" },
    { key: "revenue", label: "Revenue", format: "money" },
    { key: "nights", label: "Nights", format: "number" },
  ],
  rows: [
    { hotel: "Lisbon", since: "2026-07-01", occ: 0.7842, revenue: 18400, nights: 1204.5 },
    { hotel: "Porto", since: "soon", occ: null, nights: 7 },
  ],
};

it("writes money, percentages, dates and what is missing", () => {
  const { columns, rows, numeric } = tableFigures(HOTELS, "en");
  expect(columns).toEqual(["Hotel", "Since", "Occupancy", "Revenue", "Nights"]);
  expect(rows.map((r) => r.map((c) => c.replace(/\s/g, " ")))).toEqual([
    ["Lisbon", expect.stringContaining("2026"), "78.4%", "COP 18,400", "1,204.5"],
    ["Porto", "soon", "–", "–", "7"],
  ]);
  expect(numeric).toEqual([false, false, true, true, true]);
});

it("falls back to euros when the currency isn't a code", () => {
  expect(tableFigures({ ...HOTELS, currency: "$$$" }, "en").rows[0][3]).toContain("€");
});
