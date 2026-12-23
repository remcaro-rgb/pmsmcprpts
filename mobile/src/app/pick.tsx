import { useLocalSearchParams, useRouter } from "expo-router";
import { useState } from "react";
import { FlatList, StyleSheet, TextInput, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { PERIODS } from "@web/home";
import { Icon } from "@/components/Icon";
import { Row, T } from "@/components/ui";
import { useHotels } from "@/lib/hotels";
import { useTexts } from "@/lib/settings";
import { useColors } from "@/lib/theme";

const MANY = 8; // from here on, a box to search

/** The hotel or the period, from a list. */
export default function Pick() {
  const t = useTexts();
  const c = useColors();
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const { what } = useLocalSearchParams<{ what: "hotel" | "period" }>();
  const { hotels, hotel, period, pickHotel, pickPeriod } = useHotels();
  const [query, setQuery] = useState("");
  const q = query.trim().toLowerCase();
  const isHotel = what === "hotel";
  const options = isHotel
    ? (hotels ?? []).map((h) => ({ key: h.hotel_code, label: h.name, on: h.hotel_code === hotel?.hotel_code, pick: () => pickHotel(h.hotel_code) }))
    : PERIODS.map((p) => ({ key: p, label: t.periods[p], on: p === period, pick: () => pickPeriod(p) }));
  return (
    <FlatList
      data={options.filter((o) => o.label.toLowerCase().includes(q))}
      keyExtractor={(o) => o.key}
      keyboardShouldPersistTaps="handled"
      contentContainerStyle={{ paddingTop: 24, paddingBottom: insets.bottom + 16 }}
      ListHeaderComponent={
        <View style={styles.header}>
          <T size="heading">{isHotel ? t.app.chooseHotel : t.app.choosePeriod}</T>
          {options.length > MANY && (
            <TextInput
              value={query}
              onChangeText={setQuery}
              placeholder={t.searchHotels}
              accessibilityLabel={t.searchHotels}
              placeholderTextColor={c.faint}
              autoCorrect={false}
              style={[styles.search, { color: c.text, backgroundColor: c.card, borderColor: c.border }]}
            />
          )}
        </View>
      }
      ListEmptyComponent={
        <T soft style={styles.header}>
          {t.noHotelMatch}
        </T>
      }
      renderItem={({ item, index }) => (
        <Row
          first={index === 0}
          title={item.label}
          accessibilityRole="radio"
          accessibilityState={{ checked: item.on }}
          end={item.on && <Icon name="check" color={c.accentText} size={20} />}
          onPress={() => {
            item.pick();
            router.back();
          }}
        />
      )}
    />
  );
}

const styles = StyleSheet.create({
  header: { paddingHorizontal: 16, paddingBottom: 12, gap: 12 },
  search: { borderWidth: 1, borderRadius: 12, fontSize: 16, minHeight: 44, paddingHorizontal: 12 },
});
