import type { ExpoConfig } from "expo/config";

// The server the app talks to: the website's address. Builds for a test server set GOLIATT_SERVER_URL.
const SERVER = (process.env.GOLIATT_SERVER_URL ?? "https://aia-demo-cld.goliatt.co").replace(/\/+$/, "");

const config: ExpoConfig = {
  name: "goliatt",
  slug: "goliatt",
  version: "1.0.0",
  scheme: "goliatt",
  orientation: "portrait",
  icon: "./assets/icon.png",
  userInterfaceStyle: "automatic",
  platforms: ["ios", "android"],
  locales: { en: "./locales/en.json", es: "./locales/es.json" },
  ios: {
    bundleIdentifier: "co.goliatt.app",
    supportsTablet: false, // iPads run it with the phone layout
    config: { usesNonExemptEncryption: false },
    infoPlist: { CFBundleAllowMixedLocalizations: true },
  },
  android: {
    package: "co.goliatt.app",
    allowBackup: false, // the hotels' figures stay on this phone
    softwareKeyboardLayoutMode: "resize",
    blockedPermissions: ["android.permission.SYSTEM_ALERT_WINDOW"], // only the development tools use it
    adaptiveIcon: {
      foregroundImage: "./assets/icon-foreground.png",
      monochromeImage: "./assets/icon-foreground.png",
      backgroundColor: "#0468BF",
    },
  },
  plugins: [
    "expo-router",
    ["expo-splash-screen", { image: "./assets/splash.png", imageWidth: 120, backgroundColor: "#fafaf9", dark: { image: "./assets/splash.png", backgroundColor: "#0c0a09" } }],
    ["expo-secure-store", { faceIDPermission: false }],
    "expo-image-picker",
    "expo-speech-recognition", // the microphone, too: the texts that ask for each are in locales/
    "expo-localization",
    // Only a test server is reached without https.
    ["expo-build-properties", { android: { usesCleartextTraffic: SERVER.startsWith("http:") } }],
  ],
  experiments: { typedRoutes: true, reactCompiler: true },
  extra: { server: SERVER },
};

export default config;
