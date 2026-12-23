import { useRouter } from "expo-router";
import { StyleSheet, View } from "react-native";
import { useHotels } from "@/lib/hotels";
import { useTexts } from "@/lib/settings";
import { useColors } from "@/lib/theme";
import { Icon, type IconName } from "./Icon";
import { T, Tap } from "./ui";

/** The hotel and period that the figures and the next question are about; tap one to change it. */
export function About({ small = false }: { small?: boolean }) {
  const t = useTexts();
  const router = useRouter();
  const { hotels, hotel, period } = useHotels();
  return (
    <View style={styles.chips}>
      {(hotels?.length ?? 0) > 1 && (
        <Chip icon="building" small={small} label={hotel?.name ?? ""} hint={t.app.chooseHotel} onPress={() => router.push({ pathname: "/pick", params: { what: "hotel" } })} testID="hotel" />
      )}
      <Chip icon="calendar" small={small} label={t.periods[period]} hint={t.app.choosePeriod} onPress={() => router.push({ pathname: "/pick", params: { what: "period" } })} testID="period" />
    </View>
  );
}

function Chip({ icon, label, hint, small, ...props }: { icon: IconName; label: string; hint: string; small: boolean; onPress: () => void; testID: string }) {
  const c = useColors();
  return (
    <Tap
      {...props}
      accessibilityLabel={label}
      accessibilityHint={hint}
      hitSlop={small ? 6 : undefined}
      style={[styles.chip, icon === "building" && styles.shrink, small ? styles.small : { backgroundColor: c.card, borderColor: c.border, borderWidth: 1 }]}
    >
      <Icon name={icon} color={c.faint} size={small ? 14 : 18} />
      <T size={small ? "tiny" : "small"} bold soft={small} numberOfLines={1} style={styles.label}>
        {label}
      </T>
      <View style={styles.down}>
        <Icon name="chevron" color={c.faint} size={small ? 12 : 14} />
      </View>
    </Tap>
  );
}

const styles = StyleSheet.create({
  chips: { flexDirection: "row", gap: 8 },
  chip: { flexDirection: "row", alignItems: "center", gap: 8, borderRadius: 14, borderCurve: "continuous", paddingHorizontal: 12 },
  shrink: { flexShrink: 1 },
  small: { minHeight: 32, gap: 5, paddingHorizontal: 8 },
  label: { flexShrink: 1 },
  down: { transform: [{ rotate: "90deg" }] },
});
