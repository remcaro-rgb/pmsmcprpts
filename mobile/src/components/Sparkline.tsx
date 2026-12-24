import Svg, { Path } from "react-native-svg";

const [W, H] = [100, 24];

/** A small trend line for a daily series (gaps are skipped). */
export function Sparkline({ values, color }: { values: (number | null)[]; color: string }) {
  const points = values.flatMap((v, i) => (v == null ? [] : [[i, v] as const]));
  if (points.length < 2) return null;
  const ys = points.map((p) => p[1]);
  const low = Math.min(...ys);
  const span = Math.max(...ys) - low || 1;
  const d = points
    .map(([i, v], k) => `${k ? "L" : "M"}${((i / (values.length - 1)) * W).toFixed(1)},${(H - 2 - ((v - low) / span) * (H - 4)).toFixed(1)}`)
    .join("");
  return (
    <Svg width="100%" height={H} viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" accessible={false}>
      <Path d={d} fill="none" stroke={color} strokeWidth={1.6} strokeLinejoin="round" vectorEffect="non-scaling-stroke" />
    </Svg>
  );
}
