import { describe, expect, it } from "vitest";
import { callsQuery, clearColumn, filteredColumns, modelName, NO_FILTERS, NO_HOTEL, plain, sortBy, type CallsView } from "./ai";

describe("modelName", () => {
  it("names Claude models as people know them", () => {
    expect(modelName("claude-opus-5-6")).toBe("Opus 5.6");
    expect(modelName("claude-fable-5-2")).toBe("Fable 5.2");
    expect(modelName("claude-sonnet-5")).toBe("Sonnet 5");
  });

  it("leaves other IDs alone", () => {
    expect(modelName("claude-haiku-4-5-20251001")).toBe("claude-haiku-4-5-20251001");
    expect(modelName("my-gateway/model")).toBe("my-gateway/model");
  });
});

const VIEW: CallsView = { filters: NO_FILTERS, sort: "started", desc: true, page: 3, size: 25 };

describe("the log of API calls", () => {
  const asked = (filters: Partial<typeof NO_FILTERS>) =>
    Object.fromEntries(new URLSearchParams(callsQuery({ ...VIEW, filters: { ...NO_FILTERS, ...filters } })));

  it("asks for a page with only the filters in use", () => {
    expect(callsQuery(VIEW)).toBe("?sort=started&desc=true&page=3&size=25");
    expect(asked({ user: "ann@hotel.test", request: "  ocupación ", failed: "true", cost_min: "0.5" })).toEqual({
      sort: "started", desc: "true", page: "3", size: "25", user: "ann@hotel.test", request: "ocupación", failed: "true", cost_min: "0.5",
    });
  });

  it("tells calls without a hotel from any hotel", () => {
    expect(asked({ hotel: "" })).not.toHaveProperty("hotel");
    expect(asked({ hotel: NO_HOTEL }).hotel).toBe("");
    expect(asked({ hotel: "LIS" }).hotel).toBe("LIS");
  });

  it("sends local times, including the last minute picked", () => {
    const { started_from, started_to } = asked({ started_from: "2026-12-23T09:00", started_to: "2026-12-23T09:59" });
    expect(started_from).toBe(new Date(2026, 11, 23, 9, 0).toISOString());
    expect(started_to).toBe(new Date(2026, 11, 23, 10, 0).toISOString());
    expect(asked({ started_from: "2026-13-99" })).not.toHaveProperty("started_from");
  });

  it("sorts by a column, then the other way round, from the first page", () => {
    const byCost = sortBy(VIEW, "cost");
    expect(byCost).toMatchObject({ sort: "cost", desc: true, page: 1 });
    expect(sortBy(byCost, "cost").desc).toBe(false);
    expect(sortBy(byCost, "user").desc).toBe(false);
    expect(sortBy(byCost, "model").desc).toBe(false);
  });

  it("shows answers without their Markdown marks", () => {
    expect(plain("## Summary\nLisbon had **82.4%** in `v_kpis` #1")).toBe("Summary\nLisbon had 82.4% in v_kpis #1");
  });

  it("counts filtered columns, not fields", () => {
    expect(filteredColumns(NO_FILTERS).size).toBe(0);
    const some = { ...NO_FILTERS, user: "a", tokens_min: "1", tokens_max: "9", reply: " " };
    expect([...filteredColumns(some)]).toEqual(["user", "tokens"]);
    expect(clearColumn(some, "tokens")).toEqual({ ...NO_FILTERS, user: "a", reply: " " });
    const both = { ...NO_FILTERS, model: "claude-opus-5-6", effort: "high" }; // one column has both
    expect([...filteredColumns(both)]).toEqual(["model"]);
    expect(clearColumn(both, "model")).toEqual(NO_FILTERS);
  });
});
