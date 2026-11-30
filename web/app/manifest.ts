import type { MetadataRoute } from "next";
import { BRAND_NAME } from "@/components/Logo";
import { messages } from "@/lib/i18n";
import { serverLocale } from "@/lib/request-prefs";
import { THEME_COLOR } from "@/lib/theme";

// What a phone needs to install the site as an app ("Add to Home Screen" on iPhone, "Install app"
// on Android): it opens full screen at the chat, with the goliatt icon. Served at
// /manifest.webmanifest without signing in (proxy.ts), as phones fetch it without the cookie; the
// language follows the phone's.
export default async function manifest(): Promise<MetadataRoute.Manifest> {
  const t = messages(await serverLocale());
  return {
    id: "/",
    name: `${BRAND_NAME} · ${t.appName}`,
    short_name: BRAND_NAME,
    description: t.tagline,
    start_url: "/",
    scope: "/",
    display: "standalone",
    background_color: "#fafaf9", // the page's background (stone-50), shown while it opens
    theme_color: THEME_COLOR.light,
    icons: [
      { src: "/icons/icon-192.png", sizes: "192x192", type: "image/png", purpose: "any" },
      { src: "/icons/icon-512.png", sizes: "512x512", type: "image/png", purpose: "any" },
      { src: "/icons/icon-maskable-512.png", sizes: "512x512", type: "image/png", purpose: "maskable" },
    ],
  };
}
