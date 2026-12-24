// The pieces every screen is made of.

import type { ReactNode } from "react";
import {
  ActivityIndicator,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
  type PressableProps,
  type StyleProp,
  type TextInputProps,
  type TextProps,
  type ViewStyle,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { TAP, useColors } from "@/lib/theme";
import { Icon, type IconName } from "./Icon";

/** What a screen scrolls: on a tablet, no wider than is comfortable to read. */
export const column = { width: "100%", maxWidth: 720, alignSelf: "center" } as const;

const SIZES = {
  title: { fontSize: 24, fontWeight: "700", letterSpacing: -0.4 },
  heading: { fontSize: 18, fontWeight: "600", letterSpacing: -0.2 },
  body: { fontSize: 16, lineHeight: 22 },
  small: { fontSize: 14, lineHeight: 19 },
  tiny: { fontSize: 12, lineHeight: 16 },
} as const;

/** Text in one of the app's sizes; it grows with the phone's text size. */
export function T({
  size = "body",
  soft = false,
  bold = false,
  color,
  style,
  ...props
}: TextProps & { size?: keyof typeof SIZES; soft?: boolean; bold?: boolean; color?: string }) {
  const c = useColors();
  return (
    <Text
      accessibilityRole={size === "title" || size === "heading" ? "header" : undefined}
      {...props}
      style={[SIZES[size], { color: color ?? (soft ? c.soft : c.text) }, bold && { fontWeight: "600" }, style]}
    />
  );
}

/** The name at the top of a tab, with its button. */
export function TabTitle({ title, children }: { title: string; children?: ReactNode }) {
  const { top } = useSafeAreaInsets();
  return (
    <View style={[column, styles.tabTitle, { paddingTop: top + 8 }]}>
      <T size="title" style={styles.fill}>
        {title}
      </T>
      {children}
    </View>
  );
}

/** Something to tap: dims while it's held, and is never smaller than a finger. */
export function Tap({ style, disabled, ...props }: PressableProps & { style?: StyleProp<ViewStyle> }) {
  return (
    <Pressable
      accessibilityRole="button"
      disabled={disabled}
      {...props}
      style={({ pressed }) => [{ minHeight: TAP, opacity: disabled ? 0.45 : pressed ? 0.6 : 1 }, style]}
    />
  );
}

export function Button({
  label,
  icon,
  kind = "main",
  busy = false,
  disabled,
  style,
  ...props
}: Omit<PressableProps, "style"> & {
  label: string;
  icon?: IconName;
  kind?: "main" | "plain" | "danger" | "soft" | "bare";
  busy?: boolean;
  style?: StyleProp<ViewStyle>;
}) {
  const c = useColors();
  const color = { main: c.onAccent, plain: c.text, danger: c.bad, soft: c.accentText, bare: c.accentText }[kind];
  const back = { main: c.accent, plain: c.card, danger: c.card, soft: c.accentSoft, bare: undefined }[kind];
  return (
    <Tap
      accessibilityLabel={label}
      accessibilityState={{ busy, disabled: !!disabled || busy }}
      disabled={disabled || busy}
      {...props}
      style={[
        styles.button,
        { backgroundColor: back },
        (kind === "plain" || kind === "danger") && { borderWidth: 1, borderColor: c.border },
        style,
      ]}
    >
      {busy ? <ActivityIndicator color={color} /> : icon && <Icon name={icon} color={color} />}
      <T color={color} bold style={styles.shrink}>
        {label}
      </T>
    </Tap>
  );
}

/** A button that is only an icon; `label` is what screen readers say. */
export function IconButton({
  icon,
  label,
  color,
  size = 20,
  selected,
  style,
  ...props
}: Omit<PressableProps, "style"> & { icon: IconName; label: string; color?: string; size?: number; selected?: boolean; style?: StyleProp<ViewStyle> }) {
  const c = useColors();
  return (
    <Tap
      accessibilityLabel={label}
      accessibilityState={selected === undefined ? undefined : { selected }}
      hitSlop={4}
      {...props}
      style={[styles.icon, selected && { backgroundColor: c.accentSoft }, style]}
    >
      <Icon name={icon} color={selected ? c.accentText : (color ?? c.soft)} size={size} />
    </Tap>
  );
}

/** A small action written out, under a card. */
export function TextAction({ label, danger = false, ...props }: { label: string; danger?: boolean; onPress: () => void; disabled?: boolean; accessibilityLabel?: string }) {
  const c = useColors();
  return (
    <Tap {...props} style={styles.textAction}>
      <T size="small" bold color={danger ? c.bad : c.accentText}>
        {label}
      </T>
    </Tap>
  );
}

export function Card({ children, style }: { children: ReactNode; style?: StyleProp<ViewStyle> }) {
  const c = useColors();
  return <View style={[styles.card, { backgroundColor: c.card, borderColor: c.border }, style]}>{children}</View>;
}

/** A few words on a colour that says how things are. */
export function Badge({ label, color = "plain" }: { label: string; color?: "plain" | "good" | "bad" | "warn" | "accent" }) {
  const c = useColors();
  const [text, back] = {
    plain: [c.soft, c.muted],
    good: [c.good, c.goodSoft],
    bad: [c.bad, c.badSoft],
    warn: [c.warn, c.warnSoft],
    accent: [c.accentText, c.accentSoft],
  }[color];
  return (
    <View style={[styles.badge, { backgroundColor: back }]}>
      <T size="tiny" bold color={text}>
        {label}
      </T>
    </View>
  );
}

/** What a field is called, the field, and what's wrong with it or good to know. */
export function Field({ label, hint, problem, children }: { label?: string; hint?: string; problem?: string | false; children: ReactNode }) {
  const c = useColors();
  return (
    <View style={styles.field}>
      {!!label && (
        <T size="small" bold>
          {label}
        </T>
      )}
      {children}
      {!!(problem || hint) && (
        <T size="tiny" soft={!problem} color={problem ? c.bad : undefined} accessibilityLiveRegion="polite">
          {problem || hint}
        </T>
      )}
    </View>
  );
}

/** A box to type in. */
export function Input({ style, ...props }: TextInputProps) {
  const c = useColors();
  return (
    <TextInput
      placeholderTextColor={c.faint}
      {...props}
      style={[styles.input, { color: c.text, backgroundColor: c.card, borderColor: c.control }, props.multiline && styles.long, style]}
    />
  );
}

/** One line of a list: a title, what's under it, and what's at its end. */
export function Row({
  title,
  detail,
  icon,
  end,
  color,
  first = false,
  onPress,
  ...props
}: Omit<PressableProps, "style" | "children"> & { title: string; detail?: string; icon?: IconName; end?: ReactNode; color?: string; first?: boolean }) {
  const c = useColors();
  const inside = (
    <>
      {icon && <Icon name={icon} color={color ?? c.faint} />}
      <View style={styles.fill}>
        <T color={color}>{title}</T>
        {detail && (
          <T size="small" soft>
            {detail}
          </T>
        )}
      </View>
      {end}
    </>
  );
  const line = [styles.row, !first && { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: c.border }];
  return onPress ? (
    <Tap onPress={onPress} {...props} style={line}>
      {inside}
    </Tap>
  ) : (
    <View style={[line, { minHeight: TAP }]}>{inside}</View>
  );
}

/** What went wrong, and a button to try again. */
export function Problem({ text, again, onAgain }: { text: string; again?: string; onAgain?: () => void }) {
  const c = useColors();
  return (
    <View accessibilityRole="alert" style={[styles.problem, { backgroundColor: c.badSoft, borderColor: c.badLine }]}>
      <T size="small" color={c.bad} style={styles.fill}>
        {text}
      </T>
      {onAgain && again && (
        <Tap onPress={onAgain} accessibilityLabel={again} style={styles.again}>
          <T size="small" bold color={c.bad}>
            {again}
          </T>
        </Tap>
      )}
    </View>
  );
}

export function Loading({ label }: { label: string }) {
  const c = useColors();
  return (
    <View style={styles.loading} accessible accessibilityLabel={label} accessibilityRole="progressbar">
      <ActivityIndicator color={c.faint} />
    </View>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1, minWidth: 0 },
  shrink: { flexShrink: 1 },
  tabTitle: { flexDirection: "row", alignItems: "center", minHeight: TAP, paddingLeft: 16, paddingRight: 8, paddingBottom: 6 },
  button: { flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 8, borderRadius: 14, paddingHorizontal: 16, paddingVertical: 10 },
  textAction: { paddingHorizontal: 10, justifyContent: "center" },
  icon: { minWidth: TAP, alignItems: "center", justifyContent: "center", borderRadius: 12 },
  card: { borderWidth: 1, borderRadius: 18, borderCurve: "continuous" },
  badge: { alignSelf: "flex-start", borderRadius: 10, paddingHorizontal: 8, paddingVertical: 2 },
  field: { gap: 8 },
  input: { borderWidth: 1, borderRadius: 12, borderCurve: "continuous", fontSize: 16, minHeight: 46, paddingHorizontal: 12, paddingVertical: 10 },
  long: { minHeight: 110, textAlignVertical: "top" },
  row: { flexDirection: "row", alignItems: "center", gap: 12, paddingHorizontal: 16, paddingVertical: 10 },
  problem: { flexDirection: "row", alignItems: "center", gap: 8, borderWidth: 1, borderRadius: 12, paddingLeft: 12, paddingRight: 4, paddingVertical: 4, minHeight: TAP },
  again: { paddingHorizontal: 12, justifyContent: "center" },
  loading: { padding: 32, alignItems: "center" },
});
