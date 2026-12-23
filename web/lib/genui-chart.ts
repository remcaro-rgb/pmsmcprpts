// The standard A2UI Chart drawn with the app's own charts: turns its props into the payload that
// components/ChartView.tsx draws, as make_chart does on the server (mcp_server/pms_mcp/charts.py,
// where the colours and sizes below come from).

import type { ChartPayload } from "./chat";
import { INTL_LOCALE, type Locale } from "./i18n";

export type ChartSeries = string | { key: string; label?: string; color?: string };

export type ChartProps = {
  chartType?: "bar" | "line" | "area" | "scatter" | "pie" | "donut";
  data?: Record<string, unknown>[];
  xKey?: string;
  series?: ChartSeries[];
  stacked?: boolean;
  layout?: "vertical" | "horizontal";
  yAxis?: { label?: string; min?: number; max?: number };
  height?: number;
  showLegend?: boolean;
  showGrid?: boolean;
  format?: "number" | "currency" | "percent";
  currency?: string;
  title?: string;
};

const FONT = "system-ui, -apple-system, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif";

export const THEMES = {
  light: {
    surface: "#fcfcfb", ink: "#0b0b0b", secondary: "#52514e", muted: "#898781", grid: "#e1e0d9", axis: "#c3c2b7",
    series: ["#2a78d6", "#eb6834", "#1baf7a", "#eda100", "#e87ba4", "#008300", "#6250d6", "#e34948", "#5aa1e8", "#b85a1f", "#7fc8a9", "#8c6d1f"],
  },
  dark: {
    surface: "#1a1a19", ink: "#f0efec", secondary: "#c3c2b7", muted: "#898781", grid: "#2c2c2a", axis: "#383835",
    series: ["#3987e5", "#d95926", "#199e70", "#c98500", "#d55181", "#008300", "#9085e9", "#e66767", "#6fb0f0", "#c46a2f", "#5fb894", "#a8873a"],
  },
};

function themeConfig(theme: keyof typeof THEMES): Record<string, unknown> {
  const t = THEMES[theme];
  const color = t.series[0];
  return {
    background: t.surface, font: FONT, padding: 12,
    title: { color: t.ink, fontSize: 16, fontWeight: 600, anchor: "start", font: FONT, offset: 14 },
    axis: {
      labelColor: t.muted, titleColor: t.secondary, gridColor: t.grid, domainColor: t.axis, tickColor: t.axis,
      labelFontSize: 11, titleFontSize: 11, titleFontWeight: 400, labelFont: FONT, titleFont: FONT,
    },
    axisX: { grid: false },
    axisY: { domain: false, ticks: false },
    legend: {
      labelColor: t.secondary, titleColor: t.secondary, labelFontSize: 12, titleFontSize: 12, orient: "top",
      labelFont: FONT, titleFont: FONT, symbolSize: 80,
    },
    range: { category: t.series },
    view: { stroke: null },
    mark: { color },
    line: { strokeWidth: 2, strokeCap: "round", strokeJoin: "round", color },
    bar: { cornerRadiusEnd: 3, color },
    area: { color },
    point: { filled: true, size: 40, color },
    arc: { stroke: t.surface, strokeWidth: 1 },
  };
}

const SYMBOLS: Record<string, string> = { EUR: "€", USD: "$", GBP: "£" };

function timeLocale(locale: Locale): Record<string, unknown> {
  const names = (count: number, options: Intl.DateTimeFormatOptions, day: (i: number) => Date) => {
    const format = new Intl.DateTimeFormat(INTL_LOCALE[locale], options);
    return Array.from({ length: count }, (_, i) => format.format(day(i)));
  };
  const month = (i: number) => new Date(2026, i, 1);
  const weekday = (i: number) => new Date(2026, 1, 1 + i); // 1 February 2026 is a Sunday
  return {
    dateTime: "%A, %e %B %Y, %X", date: "%d/%m/%Y", time: "%H:%M:%S", periods: ["AM", "PM"],
    days: names(7, { weekday: "long" }, weekday), shortDays: names(7, { weekday: "short" }, weekday),
    months: names(12, { month: "long" }, month), shortMonths: names(12, { month: "short" }, month),
  };
}

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;
const CSS_COLOR = /^(#[0-9a-f]{3,8}|(rgb|hsl)a?\([\d\s.,%/]+\))$/i;
const isNumber = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

/** The fields to plot: the ones named, or every number field but the category. */
function plotted(props: ChartProps, data: Record<string, unknown>[], xKey: string) {
  const named = props.series?.map((s) => (typeof s === "string" ? { key: s } : s));
  const all: { key: string; label?: string; color?: string }[] =
    named ?? [...new Set(data.flatMap((row) => Object.keys(row).filter((k) => k !== xKey && isNumber(row[k]))))].map((key) => ({ key }));
  return all.map((s) => ({ key: s.key, label: s.label || s.key, color: s.color && CSS_COLOR.test(s.color) ? s.color : undefined }));
}

/** The payload for ChartView, or null when there is nothing to draw (yet: props stream in). */
export function chartPayload(props: ChartProps, locale: Locale): ChartPayload | null {
  const data = props.data ?? [];
  const type = props.chartType ?? "bar";
  const xKey = props.xKey ?? Object.keys(data[0] ?? {}).find((k) => !isNumber(data[0][k])) ?? Object.keys(data[0] ?? {})[0];
  if (!data.length || xKey === undefined) return null;
  const series = plotted(props, data, xKey);
  // One row for each point, with fixed field names (a field's own could hold "." or "[").
  const values = data.flatMap((row) =>
    series.filter((s) => isNumber(row[s.key])).map((s) => ({ x: type === "scatter" ? row[xKey] : String(row[xKey] ?? ""), y: row[s.key] as number, s: s.label })),
  );
  if (!values.length) return null;

  const percent = props.format === "percent";
  const money = props.format === "currency";
  const axisFormat = percent ? ".0%" : money ? "$,.0f" : ",.2~f";
  const format = percent ? ".1%" : money ? "$,.2~f" : ",.2~f";
  const many = series.length > 1;
  const dates = values.every((v) => typeof v.x === "string" && ISO_DAY.test(v.x));
  // Monthly figures come dated on the first of each month.
  const months = dates && new Set(values.map((v) => v.x)).size > 1 && values.every((v) => String(v.x).endsWith("-01"));
  const dayFormat = (day: string) => (months ? "%b %Y" : day);
  const yTitle = props.yAxis?.label ?? (many ? null : series[0].label);

  const colors = series.some((s) => s.color)
    ? { scale: { domain: series.map((s) => s.label), range: series.map((s, i) => s.color ?? THEMES.light.series[i % THEMES.light.series.length]) } }
    : {};
  const legend = props.showLegend === false ? { legend: null } : {};
  const color = { field: "s", type: "nominal", title: null, sort: null, ...colors, ...legend };
  const x = dates
    ? { field: "x", type: "temporal", timeUnit: "yearmonthdate", title: null, axis: { format: dayFormat("%d %b"), labelOverlap: true } }
    : { field: "x", type: type === "scatter" && values.every((v) => isNumber(v.x)) ? "quantitative" : "nominal", title: type === "scatter" ? xKey : null, sort: null, axis: { labelAngle: 0, labelOverlap: true, labelLimit: 120 } };
  const range = {
    ...(props.yAxis?.min !== undefined ? { domainMin: props.yAxis.min } : {}),
    ...(props.yAxis?.max !== undefined ? { domainMax: props.yAxis.max } : {}),
  };
  const y = {
    field: "y", type: "quantitative", title: yTitle,
    axis: { format: axisFormat, ...(props.showGrid === false ? { grid: false } : {}) },
    ...(Object.keys(range).length ? { scale: range } : {}),
  };
  const tooltip = [
    { field: "x", type: x.type, title: xKey, ...(dates ? { format: dayFormat("%-d %b %Y") } : {}) },
    ...(many ? [{ field: "s", type: "nominal", title: " " }] : []),
    { field: "y", type: "quantitative", title: many ? " " : series[0].label, format },
  ];

  const draw = (as: string): Record<string, unknown> => {
    const base = { x, tooltip, ...(many ? { color } : {}) };
    const stack = as.startsWith("stacked") ? "zero" : null;
    if (as.endsWith("bar")) {
      const day = dates ? { ...x, type: "ordinal", axis: { format: dayFormat("%-d %b"), labelOverlap: "greedy", labelAngle: 0 } } : x;
      const side = many && !stack ? { [props.layout === "horizontal" ? "yOffset" : "xOffset"]: { field: "s", sort: null } } : {};
      const measure = { ...y, stack };
      return {
        mark: { type: "bar" },
        encoding: props.layout === "horizontal"
          ? { ...base, x: measure, y: { ...day, axis: { ...day.axis, labelLimit: 160 } }, ...side }
          : { ...base, x: day, y: measure, ...side },
      };
    }
    if (as.endsWith("area")) return { mark: { type: "area", opacity: stack ? 0.85 : 0.35, line: true }, encoding: { ...base, y: { ...y, stack } } };
    if (as === "scatter") return { mark: { type: "point", size: 60, opacity: 0.8 }, encoding: { ...base, y } };
    return { mark: { type: "line", point: { size: 30 } }, encoding: { ...base, y } };
  };
  const slices = {
    mark: { type: "arc", ...(type === "donut" ? { innerRadius: 70 } : {}) },
    encoding: {
      theta: { field: "y", type: "quantitative", stack: true },
      color: { field: "x", type: "nominal", title: null, sort: null, ...legend },
      tooltip,
    },
  };

  const heading = props.title ? { title: { text: props.title } } : {};
  const size = { width: "container", height: Math.min(Math.max(props.height ?? 240, 120), 600), autosize: { type: "fit-x", contains: "padding" } };
  const round = type === "pie" || type === "donut";
  const as = type === "scatter" || round ? type : props.stacked && many && type !== "line" ? `stacked_${type}` : type;
  const switches: Record<string, string[]> = {
    bar: ["line", "area"], line: ["bar", "area"], area: ["bar", "line"],
    stacked_bar: ["line", "stacked_area"], stacked_area: ["stacked_bar", "line"],
  };
  const others = props.layout === "horizontal" ? undefined : switches[as];

  // "Show data": a row for each category and a column for each series, as they came.
  const text = new Intl.NumberFormat("en-US", percent ? { style: "percent", maximumFractionDigits: 1 } : { maximumFractionDigits: 2 });
  const prefix = moneyPrefix(props.currency);
  const written = (v: unknown) => (!isNumber(v) ? "–" : `${v < 0 ? "-" : ""}${money ? prefix : ""}${text.format(Math.abs(v))}`);
  return {
    kind: "vega-lite",
    title: props.title ?? series.map((s) => s.label).join(", "),
    spec: { ...heading, ...size, ...(round ? slices : draw(as)), data: { values } },
    config: { light: themeConfig("light"), dark: themeConfig("dark") },
    locale: {
      number: { decimal: ".", thousands: ",", grouping: [3], currency: [prefix, ""] },
      time: timeLocale(locale),
    },
    table: {
      columns: [xKey, ...series.map((s) => s.label)],
      rows: data.map((row) => [String(row[xKey] ?? ""), ...series.map((s) => written(row[s.key]))]),
      numeric: [false, ...series.map(() => true)],
    },
    ...(others ? { type: as, variants: Object.fromEntries(others.map((o) => [o, { ...heading, ...size, ...draw(o) }])) } : {}),
  };
}

/** What money starts with: "€", "COP ". Dollars by default, as the standard Chart says. */
function moneyPrefix(currency = "USD"): string {
  const code = currency.toUpperCase();
  return SYMBOLS[code] ?? `${code} `;
}
