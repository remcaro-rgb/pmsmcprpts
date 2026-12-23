import { useFocusEffect, useRouter } from "expo-router";
import { useCallback, useState } from "react";
import { RefreshControl, SectionList, StyleSheet, TextInput, View } from "react-native";
import { groupConversations, shortDate, type ConversationSummary } from "@web/chat";
import { useAsking } from "@/components/Asking";
import { Icon } from "@/components/Icon";
import { column, IconButton, Loading, Problem, T, TabTitle, Tap } from "@/components/ui";
import { useTabInsets } from "@/lib/insets";
import { call, ServerError } from "@/lib/server";
import { useSettings } from "@/lib/settings";
import { useColors } from "@/lib/theme";

/** The saved conversations: pinned first, then by day. */
export default function Chats() {
  const { t, locale } = useSettings();
  const c = useColors();
  const router = useRouter();
  const insets = useTabInsets();
  const { menu, line, sure, notice } = useAsking();
  const [conversations, setConversations] = useState<ConversationSummary[] | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [pulled, setPulled] = useState(false);
  const [query, setQuery] = useState("");

  const refresh = useCallback(async () => {
    try {
      setConversations((await call<{ conversations: ConversationSummary[] }>("/api/conversations")).conversations);
      setFailed(null);
    } catch (e) {
      setFailed(e instanceof ServerError ? e.message : String(e));
    }
  }, []);
  // Answers asked since, here or on the website, show up each time the tab is opened.
  useFocusEffect(useCallback(() => void refresh(), [refresh]));

  const change = (conversation: ConversationSummary, body: { title?: string; pinned?: boolean }) =>
    call(`/api/conversations/${conversation.id}`, "PATCH", body).then(refresh, () => notice(t.changeFailed));

  const actions = (conversation: ConversationSummary) =>
    menu(conversation.title, [
      { label: conversation.pinned ? t.unpin : t.pin, icon: "pin", run: () => change(conversation, { pinned: !conversation.pinned }) },
      {
        label: t.rename,
        icon: "edit",
        run: async () => {
          const title = await line({ title: t.renamePrompt, value: conversation.title, confirm: t.save });
          if (title) change(conversation, { title });
        },
      },
      {
        label: t.delete,
        icon: "trash",
        danger: true,
        run: async () => {
          if (!(await sure(t.confirmDelete(conversation.title), t.delete))) return;
          await call(`/api/conversations/${conversation.id}`, "DELETE").catch((e) => {
            if (!(e instanceof ServerError && e.status === 404)) notice(t.changeFailed);
          });
          refresh();
        },
      },
    ]);

  const q = query.trim().toLowerCase();
  const sections = groupConversations((conversations ?? []).filter((x) => x.title.toLowerCase().includes(q))).map((g) => ({ key: g.key, data: g.items }));
  return (
    <View style={styles.fill}>
      <TabTitle title={t.app.tabs.chats}>
        <IconButton icon="plus" size={24} label={t.newChat} color={c.accentText} onPress={() => router.push({ pathname: "/chat", params: { type: "1" } })} testID="new-chat" />
      </TabTitle>
      <SectionList
        sections={sections}
        keyExtractor={(x) => x.id}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
        stickySectionHeadersEnabled={false}
        contentContainerStyle={[column, { paddingBottom: insets.bottom + 24 }]}
        refreshControl={
          <RefreshControl
            refreshing={pulled}
            tintColor={c.faint}
            onRefresh={async () => {
              setPulled(true);
              await refresh();
              setPulled(false);
            }}
          />
        }
        ListHeaderComponent={
          <View style={styles.header}>
            {failed && <Problem text={failed} again={t.retry} onAgain={refresh} />}
            {!!conversations?.length && (
              <View style={[styles.search, { backgroundColor: c.card, borderColor: c.border }]}>
                <Icon name="search" color={c.faint} />
                <TextInput
                  value={query}
                  onChangeText={setQuery}
                  placeholder={t.searchConversations}
                  accessibilityLabel={t.searchConversations}
                  placeholderTextColor={c.faint}
                  autoCorrect={false}
                  clearButtonMode="while-editing"
                  returnKeyType="search"
                  style={[styles.input, { color: c.text }]}
                />
              </View>
            )}
          </View>
        }
        ListEmptyComponent={
          conversations === null ? (
            failed ? undefined : <Loading label={t.loading} />
          ) : conversations.length ? (
            <T soft style={styles.nothing}>
              {t.noMatches}
            </T>
          ) : (
            <View style={[styles.guide, { backgroundColor: c.accentSoft, borderColor: c.accentLine }]}>
              <T bold>{t.guideTitle}</T>
              {t.guideItems.map((g) => (
                <T key={g} size="small">
                  {g}
                </T>
              ))}
              <T size="small" soft>
                {t.noConversations}
              </T>
            </View>
          )
        }
        renderSectionHeader={({ section }) => (
          <T size="small" bold soft accessibilityRole="header" style={styles.day}>
            {t.groups[section.key]}
          </T>
        )}
        renderItem={({ item }) => (
          <View style={styles.row}>
            <Tap onPress={() => router.push({ pathname: "/chat", params: { id: item.id } })} onLongPress={() => actions(item)} style={styles.open} testID="conversation">
              {item.pinned && <Icon name="pin" color={c.faint} size={14} />}
              <T numberOfLines={1} style={styles.fill}>
                {item.title}
              </T>
              <T size="tiny" soft>
                {shortDate(item.updated, undefined, locale)}
              </T>
            </Tap>
            <IconButton icon="more" label={t.app.conversationActions(item.title)} onPress={() => actions(item)} />
          </View>
        )}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1, minWidth: 0 },
  header: { paddingHorizontal: 16, gap: 10 },
  search: { flexDirection: "row", alignItems: "center", gap: 8, borderWidth: 1, borderRadius: 14, borderCurve: "continuous", paddingHorizontal: 12 },
  input: { flex: 1, fontSize: 16, minHeight: 44 },
  nothing: { padding: 16 },
  guide: { margin: 16, padding: 16, gap: 8, borderWidth: 1, borderRadius: 18, borderCurve: "continuous" },
  day: { paddingHorizontal: 16, paddingTop: 18, paddingBottom: 4 },
  row: { flexDirection: "row", alignItems: "center", paddingLeft: 16, paddingRight: 4 },
  open: { flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: 8, minHeight: 48 },
});
