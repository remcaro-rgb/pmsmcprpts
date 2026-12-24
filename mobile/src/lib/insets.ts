import { isLiquidGlassAvailable } from "expo-glass-effect";
import { useHeaderHeight } from "expo-router/react-navigation";
import { Platform } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

/** The safe area of a tab's screen: on iPhone it runs under the tab bar, on Android it ends above it. */
export function useTabInsets(): { top: number; bottom: number } {
  const { top, bottom } = useSafeAreaInsets();
  return { top, bottom: Platform.OS === "ios" ? bottom : 0 };
}

/** What the header covers of the screen under it: only on iPhones with Liquid Glass does it lie over it. */
export function useHeaderInset(): number {
  const height = useHeaderHeight();
  return isLiquidGlassAvailable() ? height : 0;
}
