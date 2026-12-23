import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { compile, type TopLevelSpec } from "vega-lite";
import { THEMES, chartPayload, type ChartProps } from "./genui-chart";

const MONTHS: ChartProps = {
  chartType: "line", title: "Occupancy", xKey: "month", format: "percent", series: [{ key: "occ", label: "Occupancy" }],
  data: [{ month: "2026-01-01", occ: 0.612 }, { month: "2026-02-01", occ: 0.7 }],
};
const CHANNELS: ChartProps = {
  xKey: "channel", format: "currency", currency: "COP", stacked: true,
  data: [{ channel: "Direct", rooms: 1200000, food: 300000 }, { channel: "OTA", rooms: -500, food: null }],
};

type Encoding = Record<string, { type?: string; axis?: { format?: string }; stack?: unknown }>;
const encoding = (spec: Record<string, unknown>) => spec.encoding as Encoding;

describe("chartPayload", () => {
  it("draws months on a time axis and offers the other types", () => {
    const chart = chartPayload(MONTHS, "en")!;
    expect(encoding(chart.spec).x).toMatchObject({ type: "temporal", axis: { format: "%b %Y" } });
    expect(encoding(chart.spec).y.axis).toMatchObject({ format: ".0%" });
    expect(chart.type).toBe("line");
    expect(Object.keys(chart.variants!)).toEqual(["bar", "area"]);
    expect(chart.table).toEqual({ columns: ["month", "Occupancy"], rows: [["2026-01-01", "61.2%"], ["2026-02-01", "70%"]], numeric: [false, true] });
  });

  it("stacks every number field when no series are named, with money in its currency", () => {
    const chart = chartPayload(CHANNELS, "es")!;
    expect(chart.type).toBe("stacked_bar");
    expect(encoding(chart.spec).y.stack).toBe("zero");
    expect(chart.table.rows).toEqual([["Direct", "COP 1,200,000", "COP 300,000"], ["OTA", "-COP 500", "–"]]);
    expect((chart.locale.time.months as string[])[0]).toBe("enero");
  });

  it("makes specs that Vega-Lite accepts, for every type", () => {
    for (const chartType of ["bar", "line", "area", "scatter", "pie", "donut"] as const) {
      const chart = chartPayload({ ...CHANNELS, chartType }, "en")!;
      for (const spec of [chart.spec, ...Object.values(chart.variants ?? {})]) {
        const warnings: string[] = [];
        const logger = { warn: (...m: unknown[]) => (warnings.push(m.join(" ")), logger), info: () => logger, debug: () => logger, error: (...m: unknown[]) => (warnings.push(m.join(" ")), logger), level: () => logger };
        compile({ ...spec, data: (chart.spec as { data: unknown }).data } as unknown as TopLevelSpec, { logger: logger as never });
        expect(warnings, chartType).toEqual([]);
      }
    }
  });

  it("has nothing to draw while its rows are still arriving", () => {
    expect(chartPayload({}, "en")).toBeNull();
    expect(chartPayload({ xKey: "month", data: [{ month: "2026-01-01" }] }, "en")).toBeNull();
  });

  it("uses the colours of the charts made on the server", () => {
    const python = readFileSync(new URL("../../mcp_server/pms_mcp/charts.py", import.meta.url), "utf8").toLowerCase();
    for (const color of Object.values(THEMES).flatMap((t) => Object.values(t).flat())) expect(python).toContain(color);
  });
});
