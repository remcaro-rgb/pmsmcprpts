import { describe, expect, it } from "vitest";
import { countDays, daysQuery, monthOffset, monthRange, plusMonths, SERVICES, sortDays, toRanges, upTo, type DayView } from "./fns-days";
import { LOCALES, messages } from "./i18n";

const view: DayView = { filters: { from: "2026-12-01", to: "2026-12-28", hotel: "", statuses: ["partial", "failed"], service: "" }, sort: "day", desc: true, page: 3, size: 50 };

describe("the list of imported days", () => {
  it("asks for what is filtered and sorted", () => {
    expect(daysQuery(view)).toBe("?start=2026-12-01&end=2026-12-28&sort=day&desc=true&page=3&size=50&status=partial&status=failed");
    expect(daysQuery({ ...view, filters: { ...view.filters, hotel: "4", service: "production" } })).toContain("&hotel=4&service=production&");
  });
  it("sorts by a column from its first page, then the other way round", () => {
    expect(sortDays(view, "day")).toMatchObject({ sort: "day", desc: false, page: 1 });
    expect(sortDays(view, "hotel")).toMatchObject({ sort: "hotel", desc: false });
    expect(sortDays(view, "pending")).toMatchObject({ sort: "pending", desc: true });
  });
  it("names every web service in both languages", () => {
    for (const t of LOCALES.map(messages)) for (const s of Object.keys(SERVICES)) expect(t.daysServices[s] ?? t.fnsSteps[s]).toBeTruthy();
  });
});

describe("choosing days", () => {
  it("knows each month's days and where its weeks start", () => {
    expect(monthRange("2028-02")).toEqual({ start: "2028-02-01", end: "2028-02-29" });
    expect(monthRange("2026-12")).toEqual({ start: "2026-12-01", end: "2026-12-31" });
    expect([plusMonths("2026-12", 1), plusMonths("2026-01", -1)]).toEqual(["2027-01", "2025-12"]);
    expect([monthOffset("2026-12"), monthOffset("2026-02"), monthOffset("2026-06")]).toEqual([1, 6, 0]); // Tuesday, Sunday, Monday
  });
  it("groups separate dates, also across months", () => {
    const ranges = toRanges(["2026-03-01", "2026-02-28", "2026-03-05", "2026-03-01"]);
    expect(ranges).toEqual([{ start: "2026-02-28", end: "2026-03-01" }, { start: "2026-03-05", end: "2026-03-05" }]);
    expect(countDays(ranges)).toBe(3);
  });
  it("leaves out the days that haven't ended, and ranges that aren't one", () => {
    expect(upTo([monthRange("2026-12")], "2026-12-28")).toEqual([{ start: "2026-12-01", end: "2026-12-28" }]);
    expect(upTo([monthRange("2027-01"), { start: "", end: "2026-12-01" }, { start: "2026-12-02", end: "2026-12-01" }], "2026-12-28")).toEqual([]);
  });
});
