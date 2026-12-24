import Svg, { Circle, Path } from "react-native-svg";
import { ICON_PATHS, type IconName } from "@web/icons";

export type { IconName };

/** The website's line icons. Always beside a text or a label of its own, so screen readers skip it. */
export function Icon({ name, color, size = 18 }: { name: IconName; color: string; size?: number }) {
  return (
    <Svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color} strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" accessible={false}>
      <Path d={ICON_PATHS[name]} />
    </Svg>
  );
}

/** The "goliatt" wordmark, as on the website. */
export function Wordmark({ color, height = 28 }: { color: string; height?: number }) {
  return (
    <Svg width={height * 2.5} height={height} viewBox="0 6 120 48" fill="none" stroke={color} strokeWidth={5} accessible accessibilityRole="image" accessibilityLabel="goliatt">
      <Circle cx={11} cy={30} r={7.5} />
      <Circle cx={34} cy={30} r={7.5} />
      <Path d="M49 11v29M58 22v18" />
      <Circle cx={74} cy={30} r={7.5} />
      <Path d="M84 21v19M96 12v28M91 22h10M111 12v28M106 22h10" />
      <Circle cx={58} cy={14.5} r={3} fill={color} stroke="none" />
      <Path d="M2 43a9 9 0 0 0 18 0a9 4 0 0 1-18 0z" fill={color} stroke="none" />
    </Svg>
  );
}
