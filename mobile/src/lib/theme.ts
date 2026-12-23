import { useColorScheme } from "react-native";

// The website's colours (Tailwind's stone, and goliatt's blue).
const light = {
  page: "#fafaf9",
  card: "#ffffff",
  muted: "#f5f5f4", // chips, the question's bubble
  border: "#e7e5e4",
  control: "#d6d3d1", // the outline of something to fill in
  raised: "#ffffff", // the chosen one of a few, on muted
  text: "#1c1917",
  soft: "#57534e",
  faint: "#78716c",
  accent: "#0468BF",
  onAccent: "#ffffff",
  accentSoft: "#eff6ff",
  accentLine: "#bfdbfe",
  accentText: "#1d4ed8",
  good: "#15803d",
  goodSoft: "#f0fdf4",
  bad: "#b91c1c",
  badSoft: "#fef2f2",
  badLine: "#fecaca",
  warn: "#b45309",
  warnSoft: "#fffbeb",
  chart: "#fcfcfb",
};

const dark: typeof light = {
  page: "#0c0a09",
  card: "#1c1917",
  muted: "#292524",
  border: "#292524",
  control: "#44403c",
  raised: "#44403c",
  text: "#f5f5f4",
  soft: "#a8a29e",
  faint: "#a8a29e",
  accent: "#0468BF",
  onAccent: "#ffffff",
  accentSoft: "#172554",
  accentLine: "#1e3a8a",
  accentText: "#93c5fd",
  good: "#4ade80",
  goodSoft: "#052e16",
  bad: "#f87171",
  badSoft: "#450a0a",
  badLine: "#7f1d1d",
  warn: "#fbbf24",
  warnSoft: "#451a03",
  chart: "#1a1a19",
};

export type Colors = typeof light;

export const useDark = () => useColorScheme() === "dark";
export const useColors = (): Colors => (useDark() ? dark : light);

/** The smallest height of something to tap. */
export const TAP = 44;
