import { ScrollView, StyleSheet, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { DataNotice } from "@/components/DataNotice";
import { Button, T } from "@/components/ui";
import { useSession } from "@/lib/session";
import { useTexts } from "@/lib/settings";

/** Shown once per account, before anything can be asked. */
export default function Notice() {
  const t = useTexts();
  const insets = useSafeAreaInsets();
  const { agree, signOut } = useSession();
  return (
    <ScrollView contentContainerStyle={[styles.page, { paddingTop: insets.top + 32, paddingBottom: insets.bottom + 24 }]}>
      <T size="title">{t.app.notice.title}</T>
      <DataNotice />
      <View style={styles.fill} />
      <Button label={t.app.notice.accept} onPress={agree} testID="agree" />
      <Button kind="plain" label={t.app.notice.decline} onPress={signOut} />
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  fill: { flexGrow: 1 },
  page: { flexGrow: 1, paddingHorizontal: 24, gap: 16 },
});
