import "@/lib/intl";
import { DarkTheme, DefaultTheme, Stack, ThemeProvider } from "expo-router";
import * as SplashScreen from "expo-splash-screen";
import { StatusBar } from "expo-status-bar";
import * as SystemUI from "expo-system-ui";
import { useEffect } from "react";
import { KeyboardProvider } from "react-native-keyboard-controller";
import { SafeAreaProvider } from "react-native-safe-area-context";
import { AskingProvider } from "@/components/Asking";
import { HotelsProvider } from "@/lib/hotels";
import { ReportsProvider } from "@/lib/reports";
import { SessionProvider, useSession } from "@/lib/session";
import { SettingsProvider, useTexts } from "@/lib/settings";
import { useColors, useDark } from "@/lib/theme";

SplashScreen.preventAutoHideAsync();

export default function Root() {
  return (
    <SafeAreaProvider>
      <KeyboardProvider>
        <SettingsProvider>
          <SessionProvider>
            <AskingProvider>
              <Screens />
            </AskingProvider>
          </SessionProvider>
        </SettingsProvider>
      </KeyboardProvider>
    </SafeAreaProvider>
  );
}

function Screens() {
  const t = useTexts();
  const c = useColors();
  const dark = useDark();
  const { me, agreed, outdated } = useSession();
  const inside = !!me && agreed && !outdated;

  useEffect(() => {
    SplashScreen.hide();
  }, []);
  useEffect(() => {
    SystemUI.setBackgroundColorAsync(c.page).catch(() => {});
  }, [c.page]);

  const base = dark ? DarkTheme : DefaultTheme;
  const theme = { ...base, colors: { ...base.colors, primary: c.accentText, background: c.page, card: c.page, text: c.text, border: c.border } };
  const sheet = { presentation: "formSheet", headerShown: false, sheetGrabberVisible: true, contentStyle: { backgroundColor: c.page } } as const;
  return (
    <ThemeProvider value={theme}>
      <StatusBar style={dark ? "light" : "dark"} />
      <HotelsProvider on={inside}>
        <ReportsProvider on={inside}>
          <Stack
            screenOptions={{
              headerShadowVisible: false,
              headerBackButtonDisplayMode: "minimal",
              contentStyle: { backgroundColor: c.page },
              // Said here too: after an alert, an iPhone asks the screen and not <StatusBar>.
              statusBarStyle: dark ? "light" : "dark",
            }}
          >
            <Stack.Protected guard={outdated}>
              <Stack.Screen name="update" options={{ headerShown: false }} />
            </Stack.Protected>
            <Stack.Protected guard={!me && !outdated}>
              <Stack.Screen name="sign-in" options={{ headerShown: false, animation: "fade" }} />
            </Stack.Protected>
            <Stack.Protected guard={!!me && !agreed && !outdated}>
              <Stack.Screen name="notice" options={{ headerShown: false, animation: "fade" }} />
            </Stack.Protected>
            <Stack.Protected guard={inside}>
              <Stack.Screen name="(tabs)" options={{ headerShown: false, title: t.home, animation: "fade" }} />
              <Stack.Screen name="chat" options={{ title: t.newChat }} />
              <Stack.Screen name="privacy" options={{ title: t.app.privacy }} />
              <Stack.Screen
                name="pick"
                options={({ route }) => ({ ...sheet, sheetAllowedDetents: [(route.params as { what?: string } | undefined)?.what === "period" ? 0.42 : 0.6, 1] })}
              />
              <Stack.Screen name="alerts" options={{ ...sheet, sheetAllowedDetents: [0.5, 1] }} />
              <Stack.Screen name="report" options={{ presentation: "modal", title: t.scheduleTask }} />
            </Stack.Protected>
          </Stack>
        </ReportsProvider>
      </HotelsProvider>
    </ThemeProvider>
  );
}
