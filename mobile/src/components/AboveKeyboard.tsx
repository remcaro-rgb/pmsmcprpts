import type { ReactNode } from "react";
import { StyleSheet } from "react-native";
import { useReanimatedKeyboardAnimation } from "react-native-keyboard-controller";
import Animated, { useAnimatedStyle } from "react-native-reanimated";

/**
 * A screen that ends where the phone's does, and gives the keyboard its room at the bottom.
 * KeyboardAvoidingView measures where it starts instead, and on Android it does so before the
 * header above it is in place: what's at the bottom stayed behind the keyboard, by the header's height.
 */
export function AboveKeyboard({ children }: { children: ReactNode }) {
  const { height } = useReanimatedKeyboardAnimation(); // negative while the keyboard is up
  const room = useAnimatedStyle(() => ({ paddingBottom: Math.max(0, -height.value) }));
  return <Animated.View style={[styles.fill, room]}>{children}</Animated.View>;
}

const styles = StyleSheet.create({ fill: { flex: 1 } });
