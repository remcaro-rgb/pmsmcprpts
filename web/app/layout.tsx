import type { Metadata, Viewport } from "next";
import { BRAND_NAME } from "@/components/Logo";
import { messages } from "@/lib/i18n";
import { serverLocale, serverTheme } from "@/lib/request-prefs";
import { THEME_COLOR } from "@/lib/theme";
import "./globals.css";

export async function generateMetadata(): Promise<Metadata> {
  const t = messages(await serverLocale());
  return {
    title: t.appName,
    description: t.tagline,
    applicationName: BRAND_NAME,
    // Opened from the home screen, it runs as an app: full screen, no Safari bars. The icon is
    // app/apple-icon.png and the rest is in app/manifest.ts.
    appleWebApp: { capable: true, title: BRAND_NAME, statusBarStyle: "default" },
    other: { "apple-mobile-web-app-capable": "yes" }, // the tag older iPhones read (Next writes the new one)
    // Figures like 3001234567 aren't phone numbers to call.
    formatDetection: { telephone: false, email: false, address: false, date: false },
  };
}

export async function generateViewport(): Promise<Viewport> {
  return {
    width: "device-width",
    initialScale: 1,
    // Use the whole screen (round corners, notch and home bar included); the page keeps its
    // controls inside the safe area with env(safe-area-inset-*).
    viewportFit: "cover",
    themeColor: THEME_COLOR[await serverTheme()],
  };
}

export default async function RootLayout({ children }: { children: React.ReactNode }) {
  const locale = await serverLocale();
  const theme = await serverTheme();
  return (
    <html lang={locale === "es" ? "es-419" : "en"} className={theme === "dark" ? "dark" : undefined}>
      <body>{children}</body>
    </html>
  );
}
