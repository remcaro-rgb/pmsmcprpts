import { useRouter } from "expo-router";
import { ScrollView, StyleSheet, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { alertValue } from "@web/home";
import { T, Tap } from "@/components/ui";
import { useHotels } from "@/lib/hotels";
import { useSettings } from "@/lib/settings";
import { useColors } from "@/lib/theme";

/** The hotel's alerts today; choosing one asks the assistant about it. */
export default function Alerts() {
  const { t, locale } = useSettings();
  const c = useColors();
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const { hotel } = useHotels();
  if (!hotel) return null;
  return (
    <ScrollView contentContainerStyle={[styles.page, { paddingBottom: insets.bottom + 16 }]}>
      <T size="heading">
        {t.alertsTitle} · {hotel.name}
      </T>
      {hotel.alerts.length === 0 && <T soft>{t.noAlerts}</T>}
      {hotel.alerts.map((a) => (
        <Tap
          key={a.key}
          onPress={() => router.replace({ pathname: "/chat", params: { q: t.alertAsk[a.key](hotel.name) } })}
          style={[styles.alert, { backgroundColor: c.card, borderColor: c.border }]}
        >
          <View style={[styles.dot, { backgroundColor: c.bad }]} />
          <View style={styles.fill}>
            <T>{t.alertText[a.key](alertValue(a, locale))}</T>
            <T size="small" bold color={c.accentText}>
              {t.recommendationAsk}
            </T>
          </View>
        </Tap>
      ))}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1, gap: 4 },
  page: { paddingTop: 24, paddingHorizontal: 16, gap: 12 },
  alert: { flexDirection: "row", gap: 12, borderWidth: 1, borderRadius: 16, borderCurve: "continuous", padding: 14 },
  dot: { width: 9, height: 9, borderRadius: 5, marginTop: 7 },
});
