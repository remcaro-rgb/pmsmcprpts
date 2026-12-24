import { StyleSheet, View, type StyleProp, type ViewStyle } from "react-native";
import { useColors } from "@/lib/theme";
import { Sparkline } from "./Sparkline";
import { T, Tap } from "./ui";

type Props = {
  label: string;
  value: string;
  note?: string;
  tone?: "up" | "down" | "flat"; // the colour of the note: good, bad or neither
  series?: (number | null)[];
  hint?: string; // what tapping it asks
  onPress?: () => void;
  style?: StyleProp<ViewStyle>;
};

/** A figure with its change and its trend. */
export function Tile({ label, value, note, tone = "flat", series, hint, onPress, style }: Props) {
  const c = useColors();
  const color = tone === "up" ? c.good : tone === "down" ? c.bad : c.soft;
  const box = [styles.tile, { backgroundColor: c.card, borderColor: c.border }, style];
  const said = `${label}: ${value}${note ? `, ${note}` : ""}`;
  const inside = (
    <>
      <T size="tiny" bold soft numberOfLines={2}>
        {label}
      </T>
      <T style={styles.value} numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.7}>
        {value}
      </T>
      {!!note && (
        <T size="tiny" bold color={color}>
          {note}
        </T>
      )}
      {series && <Sparkline values={series} color={color} />}
    </>
  );
  return onPress ? (
    <Tap onPress={onPress} accessibilityLabel={said} accessibilityHint={hint} style={box}>
      {inside}
    </Tap>
  ) : (
    <View accessible accessibilityLabel={said} style={box}>
      {inside}
    </View>
  );
}

const styles = StyleSheet.create({
  tile: { flexGrow: 1, borderWidth: 1, borderRadius: 18, borderCurve: "continuous", padding: 12, gap: 3 },
  value: { fontSize: 21, lineHeight: 27, fontWeight: "700", letterSpacing: -0.4, fontVariant: ["tabular-nums"] },
});
