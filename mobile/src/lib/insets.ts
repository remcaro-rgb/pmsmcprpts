import { Platform } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

/** The safe area of a tab's screen: on iPhone it runs under the tab bar, on Android it ends above it. */
export function useTabInsets(): { top: number; bottom: number } {
  const { top, bottom } = useSafeAreaInsets();
  return { top, bottom: Platform.OS === "ios" ? bottom : 0 };
}
