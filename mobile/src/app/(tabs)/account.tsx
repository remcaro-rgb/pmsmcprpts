import Constants from "expo-constants";
import { useRouter } from "expo-router";
import * as WebBrowser from "expo-web-browser";
import { useEffect, useState } from "react";
import { ScrollView, StyleSheet, Switch, View } from "react-native";
import { useAsking } from "@/components/Asking";
import { Icon } from "@/components/Icon";
import { Card, column, Row, T, TabTitle } from "@/components/ui";
import { useHotels } from "@/lib/hotels";
import { useTabInsets } from "@/lib/insets";
import { call, SERVER, ServerError } from "@/lib/server";
import { useSession } from "@/lib/session";
import { useSettings, type LanguageChoice, type ThemeChoice } from "@/lib/settings";
import { useColors } from "@/lib/theme";

type Prefs = { digest: boolean; digest_available: boolean; digest_time: string };

export default function Account() {
  const { t, language, theme, pickLanguage, pickTheme } = useSettings();
  const c = useColors();
  const router = useRouter();
  const insets = useTabInsets();
  const { me, signOut } = useSession();
  const { hotels, hotel } = useHotels();
  const { menu, sure } = useAsking();
  const { app } = t;

  function choose<K extends string>(title: string, names: Record<K, string>, pick: (key: K) => void) {
    menu(title, (Object.keys(names) as K[]).map((key) => ({ label: names[key], run: () => pick(key) })));
  }
  const open = (page: string) => WebBrowser.openBrowserAsync(SERVER + page);
  const more = <Icon name="chevron" color={c.faint} size={16} />;

  return (
    <View style={styles.fill}>
      <TabTitle title={app.tabs.account} />
      <ScrollView contentContainerStyle={[column, styles.page, { paddingBottom: insets.bottom + 24 }]}>
        {me?.email && (
          <Card>
            <Row first icon="user" title={me.name ?? me.email} detail={me.name ? me.email : undefined} />
          </Card>
        )}
        <Card>
          <Row
            first
            icon="globe"
            title={t.language}
            detail={app.languages[language]}
            end={more}
            onPress={() => choose<LanguageChoice>(t.language, app.languages, pickLanguage)}
            testID="language"
          />
          <Row
            icon="moon"
            title={app.appearance}
            detail={app.appearances[theme]}
            end={more}
            onPress={() => choose<ThemeChoice>(app.appearance, app.appearances, pickTheme)}
            testID="appearance"
          />
          {(hotels?.length ?? 0) > 1 && (
            <Row icon="building" title={app.defaultHotel} detail={hotel?.name} end={more} onPress={() => router.push({ pathname: "/pick", params: { what: "hotel" } })} />
          )}
        </Card>
        {me?.email && <DailyEmail hotel={hotel?.hotel_code ?? null} />}
        <Card>
          {me?.is_admin && <Row first icon="sliders" title={app.administration} end={more} onPress={() => open("/admin")} />}
          {me?.email && <Row first={!me.is_admin} icon="lock" title={t.accountTitle} end={more} onPress={() => open("/account")} />}
          <Row first={!me?.email} icon="eye" title={app.privacy} end={more} onPress={() => router.push("/privacy")} />
        </Card>
        {me?.email && (
          <Card>
            <Row
              first
              icon="logout"
              color={c.bad}
              title={t.signOut}
              onPress={async () => {
                if (await sure(app.confirmSignOut, t.signOut)) signOut();
              }}
              testID="sign-out"
            />
          </Card>
        )}
        <T size="tiny" soft style={styles.version}>
          {app.version(Constants.expoConfig?.version ?? "")}
        </T>
      </ScrollView>
    </View>
  );
}

/** The key figures by email every morning, where the server can send email. */
function DailyEmail({ hotel }: { hotel: string | null }) {
  const { t, locale } = useSettings();
  const c = useColors();
  const { notice } = useAsking();
  const [prefs, setPrefs] = useState<Prefs | null>(null);
  const [sending, setSending] = useState(false);

  useEffect(() => {
    call<Prefs>("/api/prefs").then(setPrefs, () => {});
  }, []);
  if (!prefs?.digest_available) return null;

  const say = (e: unknown) => notice(e instanceof ServerError ? e.message : t.changeFailed);
  async function turn(digest: boolean) {
    setPrefs((p) => p && { ...p, digest });
    await call<Prefs>("/api/prefs", "PUT", { digest, language: locale, hotel }).then(setPrefs, (e) => {
      setPrefs((p) => p && { ...p, digest: !digest });
      say(e);
    });
  }
  return (
    <Card>
      <Row
        first
        icon="mail"
        title={t.dailyEmail(prefs.digest_time)}
        detail={t.dailyEmailHelp}
        end={<Switch value={prefs.digest} onValueChange={turn} accessibilityLabel={t.dailyEmail(prefs.digest_time)} trackColor={{ true: c.accent, false: c.control }} />}
      />
      <Row
        icon="send"
        title={t.sendTest}
        color={c.accentText}
        disabled={sending}
        onPress={async () => {
          setSending(true);
          await call("/api/digest/test", "POST", { language: locale, hotel }).then(() => notice(t.testSent), say);
          setSending(false);
        }}
      />
    </Card>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  page: { paddingHorizontal: 16, paddingTop: 4, gap: 14 },
  version: { textAlign: "center" },
});
