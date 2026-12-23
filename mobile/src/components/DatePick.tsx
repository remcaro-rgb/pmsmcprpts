import DateTimePicker, { DateTimePickerAndroid } from "@react-native-community/datetimepicker";
import { Platform, StyleSheet } from "react-native";
import { INTL_LOCALE } from "@web/i18n";
import { useSettings } from "@/lib/settings";
import type { DateMode } from "@/lib/surface";
import { useColors, useDark } from "@/lib/theme";
import { T, Tap } from "./ui";

const WRITTEN: Record<DateMode, Intl.DateTimeFormatOptions> = {
  date: { dateStyle: "medium" },
  time: { timeStyle: "short" },
  datetime: { dateStyle: "medium", timeStyle: "short" },
};

type Props = { mode: DateMode; value: Date | null; label: string; min?: Date; max?: Date; onPick: (date: Date) => void; testID?: string };

/** A day, a time or both, chosen in the phone's own picker. */
export function DatePick({ mode, value, label, min, max, onPick, testID }: Props) {
  const { t, locale } = useSettings();
  const c = useColors();
  const dark = useDark();
  if (Platform.OS === "ios" && value) {
    return (
      <DateTimePicker
        mode={mode}
        display="compact"
        value={value}
        minimumDate={min}
        maximumDate={max}
        locale={INTL_LOCALE[locale]}
        themeVariant={dark ? "dark" : "light"}
        accessibilityLabel={label}
        onChange={(_, date) => date && onPick(date)}
      />
    );
  }
  const now = new Date();
  const start = value ?? (min && now < min ? min : max && now > max ? max : now);
  // Android asks for the day and the time one after the other.
  const open = (part: "date" | "time", from: Date) =>
    DateTimePickerAndroid.open({
      mode: part,
      value: from,
      ...(part === "date" ? { minimumDate: min, maximumDate: max } : {}),
      onChange: (event, date) => {
        if (event.type !== "set" || !date) return;
        if (part === "date" && mode === "datetime") open("time", date);
        else onPick(date);
      },
    });
  const written = value ? new Intl.DateTimeFormat(INTL_LOCALE[locale], WRITTEN[mode]).format(value) : t.app.choose;
  return (
    <Tap
      accessibilityLabel={`${label}: ${written}`}
      hitSlop={8}
      style={styles.value}
      onPress={() => (Platform.OS === "ios" ? onPick(start) : open(mode === "time" ? "time" : "date", start))}
      testID={testID}
    >
      <T bold color={c.accentText}>
        {written}
      </T>
    </Tap>
  );
}

const styles = StyleSheet.create({ value: { justifyContent: "center" } });
