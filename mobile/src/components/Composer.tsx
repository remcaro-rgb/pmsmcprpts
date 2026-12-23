import { useState } from "react";
import { ActivityIndicator, ScrollView, StyleSheet, TextInput, View } from "react-native";
import { formatSize } from "@web/chat";
import type { Attachment } from "@web/uploads";
import { useTexts } from "@/lib/settings";
import { useColors } from "@/lib/theme";
import { useAttachments } from "@/lib/useAttachments";
import { useDictation } from "@/lib/useDictation";
import { useAsking } from "./Asking";
import { Icon } from "./Icon";
import { IconButton, T } from "./ui";

/** The message box: attach, type or dictate, and send; Stop takes Send's place during an answer. */
export function Composer({
  placeholder,
  busy,
  autoFocus,
  onSend,
  onStop,
}: {
  placeholder: string;
  busy: boolean;
  autoFocus: boolean;
  onSend: (text: string, files: Attachment[]) => void;
  onStop: () => void;
}) {
  const t = useTexts();
  const c = useColors();
  const { menu, line, notice } = useAsking();
  const [text, setText] = useState("");
  const [before, setBefore] = useState(""); // what was typed before dictating
  const { pending, drop, clear, pickFiles, pickPhotos, addGoogle } = useAttachments(notice);
  const dictation = useDictation((said) => setText(before ? `${before} ${said}` : said), notice);
  const ready = pending.every((f) => f.file) && (!!text.trim() || pending.length > 0);

  const attach = () =>
    menu(t.attachHint, [
      { label: t.app.files, icon: "upload", run: () => pickFiles().catch(() => notice(t.uploadFailed)) },
      { label: t.app.photos, icon: "image", run: () => pickPhotos("library").catch(() => notice(t.uploadFailed)) },
      { label: t.app.camera, icon: "camera", run: () => pickPhotos("camera").catch(() => notice(t.uploadFailed)) },
      {
        label: t.app.googleLink,
        icon: "doc",
        run: async () => {
          const url = await line({ title: t.googleFile, hint: t.googleHint, confirm: t.addLink, placeholder: "https://docs.google.com/…", url: true });
          if (url) addGoogle(url);
        },
      },
    ]);

  function send() {
    if (!ready || busy) return;
    dictation.cancel();
    onSend(text, pending.flatMap((f) => (f.file ? [f.file] : [])));
    setText("");
    clear();
  }

  return (
    <View style={[styles.box, { backgroundColor: c.card, borderColor: c.border }]}>
      {pending.length > 0 && (
        <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.files} keyboardShouldPersistTaps="handled">
          {pending.map((f) => (
            <View key={f.key} style={[styles.file, { backgroundColor: c.muted }]}>
              {f.file ? <Icon name="clip" color={c.faint} size={16} /> : <ActivityIndicator size="small" color={c.faint} />}
              <View style={styles.name}>
                <T size="small" bold numberOfLines={1}>
                  {f.name}
                </T>
                <T size="tiny" soft>
                  {f.file ? formatSize(f.size) : t.uploading}
                </T>
              </View>
              <IconButton icon="close" size={16} label={t.removeFile(f.name)} onPress={() => drop(f.key)} />
            </View>
          ))}
        </ScrollView>
      )}
      <View style={styles.line}>
        <IconButton icon="plus" label={t.attach} onPress={attach} />
        <TextInput
          value={text}
          onChangeText={setText}
          autoFocus={autoFocus}
          multiline
          maxLength={8000}
          accessibilityLabel={t.message}
          placeholder={dictation.listening ? t.listening : placeholder}
          placeholderTextColor={c.faint}
          style={[styles.input, { color: c.text }]}
          testID="message"
        />
        {!busy && (
          <IconButton
            icon="mic"
            label={t.dictate}
            selected={dictation.listening}
            onPress={() => {
              if (!dictation.listening) setBefore(text.trim());
              dictation.toggle();
            }}
          />
        )}
        {busy ? (
          <IconButton icon="stop" label={t.stop} color={c.text} onPress={onStop} style={{ backgroundColor: c.muted }} testID="stop" />
        ) : (
          <IconButton
            icon="send"
            label={t.send}
            disabled={!ready}
            color={ready ? c.onAccent : c.faint}
            onPress={send}
            style={{ backgroundColor: ready ? c.accent : c.muted }}
            testID="send"
          />
        )}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  box: { borderWidth: 1, borderRadius: 24, borderCurve: "continuous", padding: 4 },
  line: { flexDirection: "row", alignItems: "flex-end" },
  input: { flex: 1, fontSize: 16, maxHeight: 140, minHeight: 44, paddingTop: 12, paddingBottom: 12, paddingHorizontal: 4 },
  files: { gap: 8, padding: 6 },
  file: { flexDirection: "row", alignItems: "center", gap: 8, borderRadius: 14, paddingLeft: 12 },
  name: { maxWidth: 180 },
});
