import { describe, expect, it } from "vitest";
import { alertValue, change, kpiTiles, longDate, money, pct, pp, trend, type HotelOverview } from "./home";
import { messages } from "./i18n";

describe("key figures", () => {
  it("writes percentages, points and changes", () => {
    expect(pct(0.7845, "es")).toBe("78.5%");
    expect(pct(null, "en")).toBe("–");
    expect(pp(0.061, "es")).toBe("+6.1 pp");
    expect(pp(-0.043, "en")).toBe("−4.3 pp");
    expect(change(0.0823, "en")).toBe("+8.2%");
    expect(change(null, "en")).toBeNull();
    expect(trend(-0.1)).toBe("down");
    expect(trend(0)).toBe("flat");
  });

  it("shortens money from a million up", () => {
    expect(money(412300, "COP", "es")).toMatch(/^COP\s412,300$/); // a no-break space
    expect(money(186_400_000, "COP", "en")).toMatch(/^COP\s?186\.4\s?M$/);
    expect(money(147.1, "EUR", "en")).toBe("€147");
    expect(money(147.1, "EUR", "es")).toBe("€147");
    expect(money(527_000, "EUR", "en", 100_000)).toBe("€527K");
  });

  it("writes the date in the website's language", () => {
    expect(longDate("2026-10-24", "es")).toBe("sábado, 24 de octubre");
    expect(longDate("2026-10-24", "en")).toBe("Saturday, October 24");
  });

  const hotel = {
    hotel_code: "BOG", name: "Hotel Andes", currency: "COP", today: "2026-10-17", period: { key: "last_month" },
    occupancy_today: 0.945, occupancy_today_change_pp: 0.009, arrivals_today: 81, departures_today: null,
    adr_period: 512_300, adr_period_change: -0.041, revenue_period: 186_400_000, revenue_next_30: 527_000,
    series: { adr: [1, null, 3] },
  } as unknown as HotelOverview;

  it("writes the home screen's figures", () => {
    const tiles = Object.fromEntries(kpiTiles(hotel, messages("en"), "en").map((k) => [k.key, k]));
    expect(Object.keys(tiles)).toEqual(["occupancy", "moves", "adr", "revpar", "revenue", "gross", "next30"]);
    expect(tiles.occupancy).toMatchObject({ value: "94.5%", sub: "+0.9 pp vs 2025", tone: "up" });
    expect(tiles.moves.value).toBe("81 · –");
    expect(tiles.adr).toMatchObject({ label: "ADR · last month", sub: "−4.1% vs 2025", tone: "down", series: [1, null, 3] });
    expect(tiles.revpar).toMatchObject({ value: "–", sub: null, tone: "flat" });
    expect(tiles.revenue.value).toMatch(/^COP\s186\.4\s?M$/);
    expect(tiles.next30.sub).toMatch(/^COP\s527\s?K on the books$/);
  });

  it("writes an alert's figure as its text takes it", () => {
    expect(alertValue({ key: "occupancy_today", value: -0.12 }, "en")).toBe("−12.0 pp");
    expect(alertValue({ key: "adr", value: -0.12 }, "en")).toBe("−12.0%");
    expect(alertValue({ key: "next_30", value: 0.31 }, "en")).toBe("31.0%");
  });
});
