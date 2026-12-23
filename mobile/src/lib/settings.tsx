// Language and appearance: the phone's own unless changed in Account.

import { getLocales } from "expo-localization";
import { createContext, use, useEffect, useMemo, useState, type ReactNode } from "react";
import { Appearance } from "react-native";
import { isLocale, type Locale } from "@web/i18n";
import { setLanguage } from "./server";
import { read, write } from "./store";
import { texts, type Texts } from "./texts";

export type LanguageChoice = Locale | "system";
export type ThemeChoice = "light" | "dark" | "system";

type Settings = {
  locale: Locale;
  t: Texts;
  language: LanguageChoice;
  theme: ThemeChoice;
  pickLanguage: (choice: LanguageChoice) => void;
  pickTheme: (choice: ThemeChoice) => void;
};

const Context = createContext<Settings | null>(null);

function phoneLocale(): Locale {
  return getLocales().map((l) => l.languageCode).find(isLocale) ?? "en";
}

const applyTheme = (choice: ThemeChoice) => Appearance.setColorScheme(choice === "system" ? "unspecified" : choice);

export function SettingsProvider({ children }: { children: ReactNode }) {
  const [saved, setSaved] = useState<{ language: LanguageChoice; theme: ThemeChoice } | null>(null);
  const [phone] = useState(phoneLocale);

  useEffect(() => {
    Promise.all([read<LanguageChoice>("language"), read<ThemeChoice>("theme")]).then(([language, theme]) => {
      if (theme && theme !== "system") applyTheme(theme);
      setSaved({ language: language ?? "system", theme: theme ?? "system" });
    });
  }, []);

  const language = saved?.language ?? "system";
  const theme = saved?.theme ?? "system";
  const locale = language === "system" ? phone : language;
  setLanguage(locale); // the server answers and explains errors in it

  const value = useMemo<Settings>(
    () => ({
      locale,
      t: texts(locale),
      language,
      theme,
      pickLanguage(choice) {
        write("language", choice);
        setSaved({ language: choice, theme });
      },
      pickTheme(choice) {
        write("theme", choice);
        applyTheme(choice);
        setSaved({ language, theme: choice });
      },
    }),
    [locale, language, theme],
  );
  if (!saved) return null; // the splash screen is still up
  return <Context value={value}>{children}</Context>;
}

export function useSettings(): Settings {
  const value = use(Context);
  if (!value) throw new Error("useSettings needs SettingsProvider");
  return value;
}

export const useTexts = () => useSettings().t;
