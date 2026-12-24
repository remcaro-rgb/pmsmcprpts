// Questions the app asks over whatever is on screen: a list of actions, a line to type, a yes or no,
// and short notices. The iPhone's own list and alerts where it has them.

import { createContext, use, useMemo, useRef, useState, type ReactNode } from "react";
import { AccessibilityInfo, ActionSheetIOS, Alert, Modal, Platform, Pressable, ScrollView, StyleSheet, TextInput, View } from "react-native";
import { KeyboardAvoidingView } from "react-native-keyboard-controller";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useTexts } from "@/lib/settings";
import { useColors, useDark } from "@/lib/theme";
import { Icon, type IconName } from "./Icon";
import { Button, T, Tap } from "./ui";

export type Action = { label: string; icon?: IconName; danger?: boolean; run: () => void };
type Line = { title: string; hint?: string; value?: string; confirm: string; placeholder?: string; long?: boolean; url?: boolean };

type Asking = {
  menu: (title: string | null, actions: Action[]) => void;
  /** What was typed, or null when they gave up. */
  line: (question: Line) => Promise<string | null>;
  sure: (question: string, confirm: string) => Promise<boolean>;
  notice: (text: string) => void;
};

const Context = createContext<Asking | null>(null);

export function AskingProvider({ children }: { children: ReactNode }) {
  const t = useTexts();
  const c = useColors();
  const dark = useDark();
  const insets = useSafeAreaInsets();
  const [menu, setMenu] = useState<{ title: string | null; actions: Action[] } | null>(null);
  const [line, setLine] = useState<(Line & { answer: (text: string | null) => void }) | null>(null);
  const [typed, setTyped] = useState("");
  const [note, setNote] = useState<string | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const value = useMemo<Asking>(
    () => ({
      menu(title, actions) {
        if (Platform.OS !== "ios") return setMenu({ title, actions });
        ActionSheetIOS.showActionSheetWithOptions(
          {
            title: title ?? undefined,
            options: [...actions.map((a) => a.label), t.cancel],
            cancelButtonIndex: actions.length,
            destructiveButtonIndex: actions.flatMap((a, i) => (a.danger ? [i] : [])),
            userInterfaceStyle: dark ? "dark" : "light",
          },
          (i) => actions[i]?.run(),
        );
      },
      line: (question) =>
        new Promise((answer) => {
          setTyped(question.value ?? "");
          setLine({ ...question, answer });
        }),
      sure: (question, confirm) =>
        new Promise((answer) =>
          Alert.alert(
            question,
            undefined,
            [
              { text: t.cancel, style: "cancel", onPress: () => answer(false) },
              { text: confirm, style: "destructive", onPress: () => answer(true) },
            ],
            { cancelable: true, onDismiss: () => answer(false), userInterfaceStyle: dark ? "dark" : "light" },
          ),
        ),
      notice(text) {
        setNote(text);
        AccessibilityInfo.announceForAccessibility(text);
        if (timer.current) clearTimeout(timer.current);
        timer.current = setTimeout(() => setNote(null), Math.max(4000, text.length * 70)); // long enough to read
      },
    }),
    [t, dark],
  );

  function finish(text: string | null) {
    line?.answer(text);
    setLine(null);
  }

  return (
    <Context value={value}>
      {children}
      {note && (
        <View pointerEvents="none" style={[styles.note, { bottom: insets.bottom + 96, backgroundColor: c.text }]}>
          <T size="small" color={c.page} style={styles.center}>
            {note}
          </T>
        </View>
      )}
      <Modal visible={!!menu} transparent animationType="fade" onRequestClose={() => setMenu(null)} statusBarTranslucent navigationBarTranslucent>
        <Pressable style={[styles.shade, styles.bottom]} onPress={() => setMenu(null)} accessibilityLabel={t.close}>
          <View style={[styles.sheet, { backgroundColor: c.card, paddingBottom: insets.bottom + 12 }]}>
            {menu?.title && (
              <T size="small" soft numberOfLines={2} style={styles.sheetTitle}>
                {menu.title}
              </T>
            )}
            <ScrollView>
              {menu?.actions.map((a) => (
                <Tap
                  key={a.label}
                  accessibilityRole="menuitem"
                  style={styles.action}
                  onPress={() => {
                    setMenu(null);
                    a.run();
                  }}
                >
                  {a.icon ? <Icon name={a.icon} color={a.danger ? c.bad : c.soft} size={20} /> : menu.actions.some((o) => o.icon) && <View style={styles.noIcon} />}
                  <T color={a.danger ? c.bad : undefined}>{a.label}</T>
                </Tap>
              ))}
            </ScrollView>
          </View>
        </Pressable>
      </Modal>
      <Modal visible={!!line} transparent animationType="fade" onRequestClose={() => finish(null)} statusBarTranslucent navigationBarTranslucent>
        <KeyboardAvoidingView behavior="padding" style={[styles.shade, styles.middle]}>
          {line && (
            <View style={[styles.dialog, { backgroundColor: c.card }]} accessibilityViewIsModal>
              <T size="heading">{line.title}</T>
              {line.hint && (
                <T size="small" soft>
                  {line.hint}
                </T>
              )}
              <TextInput
                autoFocus
                value={typed}
                onChangeText={setTyped}
                accessibilityLabel={line.title}
                placeholder={line.placeholder}
                placeholderTextColor={c.faint}
                multiline={line.long}
                maxLength={line.long ? 1000 : 500}
                keyboardType={line.url ? "url" : "default"}
                autoCapitalize={line.url ? "none" : "sentences"}
                autoCorrect={!line.url}
                selectTextOnFocus={!line.long}
                returnKeyType="done"
                onSubmitEditing={line.long ? undefined : () => typed.trim() && finish(typed.trim())}
                style={[styles.input, line.long && styles.long, { color: c.text, borderColor: c.border, backgroundColor: c.page }]}
              />
              <View style={styles.buttons}>
                <Button kind="plain" label={t.cancel} onPress={() => finish(null)} style={styles.fill} />
                <Button label={line.confirm} disabled={!typed.trim()} onPress={() => finish(typed.trim())} style={styles.fill} />
              </View>
            </View>
          )}
        </KeyboardAvoidingView>
      </Modal>
    </Context>
  );
}

export function useAsking(): Asking {
  const value = use(Context);
  if (!value) throw new Error("useAsking needs AskingProvider");
  return value;
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  center: { textAlign: "center" },
  note: { position: "absolute", alignSelf: "center", maxWidth: "88%", borderRadius: 14, paddingHorizontal: 16, paddingVertical: 10 },
  shade: { flex: 1, backgroundColor: "rgba(0,0,0,0.45)" },
  bottom: { justifyContent: "flex-end" },
  middle: { justifyContent: "center", padding: 24 },
  sheet: { maxHeight: "75%", borderTopLeftRadius: 24, borderTopRightRadius: 24, paddingTop: 12 },
  sheetTitle: { paddingHorizontal: 20, paddingVertical: 8 },
  action: { flexDirection: "row", alignItems: "center", gap: 14, minHeight: 52, paddingHorizontal: 20 },
  noIcon: { width: 20 },
  dialog: { borderRadius: 24, borderCurve: "continuous", padding: 20, gap: 14 },
  input: { borderWidth: 1, borderRadius: 12, paddingHorizontal: 12, paddingVertical: 10, fontSize: 16 },
  long: { minHeight: 110, textAlignVertical: "top" },
  buttons: { flexDirection: "row", gap: 10 },
});
