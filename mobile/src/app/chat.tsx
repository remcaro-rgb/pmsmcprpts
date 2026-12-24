import { Stack, useLocalSearchParams, useRouter } from "expo-router";
import { useEffect, useRef } from "react";
import { AccessibilityInfo, Keyboard, ScrollView, StyleSheet, TextInput, View, type NativeScrollEvent, type NativeSyntheticEvent, type ScrollViewInstance } from "react-native";
import { KeyboardEvents, useKeyboardState } from "react-native-keyboard-controller";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import type { AssistantMessage, UserMessage } from "@web/chat";
import type { Period } from "@web/home";
import { About } from "@/components/About";
import { AboveKeyboard } from "@/components/AboveKeyboard";
import { Answer } from "@/components/Answer";
import { useAsking } from "@/components/Asking";
import { Composer } from "@/components/Composer";
import { Icon } from "@/components/Icon";
import { column, IconButton, Loading, Problem, T } from "@/components/ui";
import { useHotels } from "@/lib/hotels";
import { useHeaderInset } from "@/lib/insets";
import { useReports } from "@/lib/reports";
import { useSession } from "@/lib/session";
import { useTexts } from "@/lib/settings";
import { useColors } from "@/lib/theme";
import { useChat } from "@/lib/useChat";

const NEAR_END = 80;

/** A conversation: a saved one (`id`), or a new one that may start with a question (`q`). */
export default function Chat() {
  const t = useTexts();
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const header = useHeaderInset();
  const keyboard = useKeyboardState((s) => s.isVisible);
  const { id, q, hotel: forHotel, type } = useLocalSearchParams<{ id?: string; q?: string; hotel?: string; type?: string }>();
  const { me } = useSession();
  const { hotels, hotel, period } = useHotels();
  const reports = useReports();
  const { notice } = useAsking();
  const chat = useChat(id ?? null);
  const { messages, busy } = chat;
  const list = useRef<ScrollViewInstance>(null);
  const following = useRef(true); // the newest words stay in view until they scroll up
  const wasBusy = useRef(false);
  const again = useRef<ReturnType<typeof setTimeout>>(undefined);
  const typing = useRef(false); // from the keyboard's first move up to its first move down
  const asked = { hotel: hotel?.hotel_code ?? null, period };

  useEffect(() => {
    // A saved report asks about its own hotel, whichever is picked.
    if (q) chat.ask(q, { ...asked, hotel: forHotel || asked.hotel });
    // Once, when the screen opens.
  }, []);

  useEffect(() => {
    const last = messages.at(-1);
    if (wasBusy.current && !busy && last?.role === "assistant" && last.status === "done") {
      AccessibilityInfo.announceForAccessibility(t.answerReady);
    }
    wasBusy.current = busy;
  }, [busy]);

  useEffect(() => {
    const up = KeyboardEvents.addListener("keyboardWillShow", () => (typing.current = true));
    const down = KeyboardEvents.addListener("keyboardWillHide", () => (typing.current = false));
    return () => {
      up.remove();
      down.remove();
    };
  }, []);

  // Now, and once more in a moment: Android scrolls before it has laid out what's new.
  const twice = (scroll: () => void) => {
    scroll();
    clearTimeout(again.current);
    again.current = setTimeout(scroll, 100);
  };
  const toEnd = () => {
    if (following.current && messages.length) list.current?.scrollToEnd({ animated: false });
  };
  // Only a finger decides: the content also moves by itself as it grows.
  const follow = ({ nativeEvent: { contentOffset, contentSize, layoutMeasurement } }: NativeSyntheticEvent<NativeScrollEvent>) => {
    following.current = contentSize.height - layoutMeasurement.height - contentOffset.y < NEAR_END;
  };
  // The keyboard has just taken part of the screen: the field of an answer being typed in stays above it.
  const toField = (height: number) => {
    const inside = list.current?.getInnerViewRef();
    if (!inside) return;
    TextInput.State.currentlyFocusedInput()?.measureLayout(
      inside,
      (_x, y, _width, fieldHeight) => {
        following.current = false;
        list.current?.scrollTo({ y: Math.max(0, y + fieldHeight + 16 - height), animated: false });
      },
      () => {}, // it's the box to ask, below the conversation
    );
  };
  const askedFor = (m: AssistantMessage) =>
    m.asked && t.askedFor(hotels?.find((h) => h.hotel_code === m.asked?.hotel)?.name ?? m.asked.hotel ?? t.hotel, t.periods[m.asked.period as Period]);
  const send: Parameters<typeof Composer>[0]["onSend"] = (text, files) => {
    if (busy) return notice(t.progressWriting); // a button of an earlier answer: one question at a time
    Keyboard.dismiss(); // the answer needs the room
    following.current = true;
    chat.ask(text, asked, { files });
  };

  return (
    <AboveKeyboard>
      <Stack.Screen
        options={{
          title: chat.title ?? (messages[0] as UserMessage | undefined)?.text.slice(0, 80) ?? t.newChat,
          // None rather than an empty one, which an iPhone draws as an empty button.
          headerRight: messages.length
            ? () => <IconButton icon="plus" label={t.newChat} onPress={() => router.replace({ pathname: "/chat", params: { type: "1" } })} testID="new-chat" />
            : undefined,
        }}
      />
      <ScrollView
        ref={list}
        style={styles.fill}
        contentContainerStyle={[column, styles.page, { paddingTop: header + 16 }]}
        scrollIndicatorInsets={{ top: header }}
        keyboardDismissMode="on-drag"
        keyboardShouldPersistTaps="handled"
        onScrollBeginDrag={() => (following.current = false)}
        onScrollEndDrag={follow}
        onMomentumScrollEnd={follow}
        onContentSizeChange={() => twice(toEnd)}
        onLayout={({ nativeEvent: { layout } }) =>
          twice(() => {
            toEnd();
            if (typing.current) toField(layout.height);
          })
        }
      >
        {chat.loading && <Loading label={t.loading} />}
        {chat.failed && <Problem text={chat.failed} again={t.retry} onAgain={chat.reload} />}
        {!chat.loading && !chat.failed && messages.length === 0 && (
          <View style={styles.empty}>
            <T size="heading">{t.emptyTitle}</T>
            <T size="small" soft style={styles.center}>
              {t.emptyBody}
            </T>
          </View>
        )}
        {messages.map((m, i) => {
          if (m.role === "user") return <Question key={m.id} message={m} />;
          const last = i === messages.length - 1 && !busy;
          return (
            <Answer
              key={m.id}
              message={m}
              last={last}
              askedFor={askedFor(m)}
              usage={me?.is_admin ?? false}
              hadFiles={!!(messages[i - 1] as UserMessage | undefined)?.files?.some((f) => !f.link)}
              onAsk={(question) => send(question, [])}
              onAgain={() => {
                following.current = true;
                chat.retry(asked);
              }}
              onRate={chat.rate}
              onKeep={(mode, _, document) => reports.keep(mode, messages, i, chat.conversationId, document)}
              onOpenTasks={() => router.navigate("/reports")}
            />
          );
        })}
      </ScrollView>
      <View style={[column, styles.bottom, { paddingBottom: keyboard ? 8 : insets.bottom + 4 }]}>
        <About small />
        <Composer placeholder={t.placeholder} busy={busy} autoFocus={type === "1"} onSend={send} onStop={chat.stop} />
        {!keyboard && (
          <T size="tiny" soft style={styles.center}>
            {t.aiDisclosure}
          </T>
        )}
      </View>
    </AboveKeyboard>
  );
}

function Question({ message }: { message: UserMessage }) {
  const c = useColors();
  return (
    <View style={styles.question}>
      {message.files?.map((f) => (
        <View key={f.file_id} style={[styles.file, { borderColor: c.border, backgroundColor: c.card }]}>
          <Icon name="clip" color={c.faint} size={16} />
          <T size="small" numberOfLines={1} style={styles.name}>
            {f.filename}
          </T>
        </View>
      ))}
      <View style={[styles.bubble, { backgroundColor: c.muted }]} testID="question">
        <T selectable>{message.text}</T>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  center: { textAlign: "center" },
  page: { padding: 16, gap: 20, flexGrow: 1 },
  empty: { flexGrow: 1, justifyContent: "center", alignItems: "center", gap: 6 },
  bottom: { paddingHorizontal: 12, paddingTop: 4, gap: 6 },
  question: { alignItems: "flex-end", gap: 6, paddingLeft: 40 },
  bubble: { borderRadius: 20, borderCurve: "continuous", borderBottomRightRadius: 6, paddingHorizontal: 16, paddingVertical: 10 },
  file: { flexDirection: "row", alignItems: "center", gap: 6, borderWidth: 1, borderRadius: 12, paddingHorizontal: 10, paddingVertical: 6, maxWidth: "100%" },
  name: { flexShrink: 1 },
});
