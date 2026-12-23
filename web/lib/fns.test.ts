import { describe, expect, it } from "vitest";
import { clearLogColumn, LOG_LEVELS, logFiltered, logQuery, percent, sortLog, type LogView } from "./fns";

describe("import progress", () => {
  it("is the share of planned calls made, below 100 until the import ends", () => {
    expect(percent(undefined)).toBe(0);
    expect(percent({ calls: 23, planned: 51 })).toBe(45);
    expect(percent({ calls: 0, planned: 51 })).toBe(1);
    expect(percent({ calls: 60, planned: 51 })).toBe(99);
  });
});

describe("the import log", () => {
  const filters = { from: "2026-11-01", to: "2026-11-06", hotel: "", levels: LOG_LEVELS, q: "", message: "" };
  const view: LogView = { filters, sort: "at", desc: true, page: 3, size: 50 };
  const query = (v: LogView) => new URLSearchParams(logQuery(v).slice(1));

  it("asks for whole local days, the hotel, the statuses and the texts, in pages", () => {
    const q = query({ ...view, filters: { ...filters, hotel: "7", levels: ["error", "warning"], q: " pos ", message: "HTTP 500" } });
    expect(new Date(q.get("since")!).getTime()).toBe(new Date("2026-11-01T00:00:00").getTime());
    expect(new Date(q.get("until")!).getTime()).toBe(new Date("2026-11-07T00:00:00").getTime());
    expect(q.get("hotel")).toBe("7");
    expect(q.getAll("level")).toEqual(["error", "warning"]);
    expect([q.get("q"), q.get("message")]).toEqual(["pos", "HTTP 500"]);
    expect([q.get("sort"), q.get("desc"), q.get("page"), q.get("size")]).toEqual(["at", "true", "3", "50"]);
    expect([query(view).has("hotel"), query(view).has("q"), query(view).has("message")]).toEqual([false, false, false]);
  });

  it("goes back to the first page when a header sorts it", () => {
    expect(sortLog(view, "at")).toEqual({ ...view, desc: false, page: 1 });
    expect(sortLog(view, "level")).toMatchObject({ sort: "level", desc: true });
    expect(sortLog(view, "message")).toMatchObject({ sort: "message", desc: false });
  });

  it("knows which columns are filtered, and clears one at a time", () => {
    const some = { ...filters, to: "2026-11-02", levels: ["error" as const], q: "pos" };
    expect((["at", "hotel", "level", "message"] as const).map((c) => logFiltered(some, filters, c))).toEqual([true, false, true, false]);
    expect(clearLogColumn(some, filters, "at")).toEqual({ ...some, to: "2026-11-06" });
    expect(clearLogColumn(some, filters, "level").levels).toEqual(LOG_LEVELS);
  });
});
