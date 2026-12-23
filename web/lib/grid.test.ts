import { describe, expect, it } from "vitest";
import { matches, pageCount, sorted } from "./grid";

describe("grids", () => {
  it("find rows by any words, ignoring case and accents", () => {
    expect(matches("", "Fragata")).toBe(true);
    expect(matches("  bogota ", "EMAUS_BOGOTA", "Hotel Emaus Bogotá")).toBe(true);
    expect(matches("PEREIRA saz", "SAZAGUA_PER", "Sazagua_Pereira")).toBe(true);
    expect(matches("sazagua cocora", "SAZAGUA_PER", "Sazagua_Pereira")).toBe(false);
  });

  it("sort numbers by size and texts A to Z, with the empty ones last either way", () => {
    const rows = [{ n: 9129, city: "Pereira" }, { n: 1001, city: "" }, { n: 10_020, city: "Ávila" }];
    expect(sorted(rows, (r) => r.n).map((r) => r.n)).toEqual([1001, 9129, 10_020]);
    expect(sorted(rows, (r) => r.n, true)[0].n).toBe(10_020);
    expect(sorted(rows, (r) => r.city).map((r) => r.city)).toEqual(["Ávila", "Pereira", ""]);
    expect(sorted(rows, (r) => r.city, true).map((r) => r.city)).toEqual(["Pereira", "Ávila", ""]);
    expect(rows[0].n).toBe(9129); // the original stays as it was
  });

  it("have at least one page", () => {
    expect([pageCount(0, 50), pageCount(50, 50), pageCount(51, 50)]).toEqual([1, 1, 2]);
  });
});
