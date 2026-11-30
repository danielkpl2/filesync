import type { ExpoConfig } from "expo/config";

// Development builds may talk to a local backend over plain HTTP; production builds require HTTPS.
const isProduction = process.env.APP_VARIANT === "production";

const version = "0.1.1";
/** Android only installs updates with a higher versionCode: derived from the version (1.2.3 -> 10203). */
const versionCode = version.split(".").reduce((code, part) => code * 100 + Number(part), 0);

const config: ExpoConfig = {
  name: "FileSync",
  slug: "filesync",
  scheme: "filesync",
  version,
  orientation: "portrait",
  icon: "./assets/icon.png",
  userInterfaceStyle: "light",
  newArchEnabled: true,
  splash: {
    image: "./assets/splash-icon.png",
    resizeMode: "contain",
    backgroundColor: "#ffffff",
  },
  ios: {
    supportsTablet: false,
    bundleIdentifier: "com.danielkpl2.filesync",
    infoPlist: isProduction
      ? undefined
      : { NSAppTransportSecurity: { NSAllowsArbitraryLoads: true, NSAllowsLocalNetworking: true } },
  },
  android: {
    package: "com.danielkpl2.filesync",
    versionCode,
    adaptiveIcon: {
      foregroundImage: "./assets/adaptive-icon.png",
      backgroundColor: "#ffffff",
    },
    edgeToEdgeEnabled: true,
    predictiveBackGestureEnabled: false,
  },
  plugins: [
    "expo-router",
    "expo-sqlite",
    "expo-secure-store",
    // Periodic headless sync (WorkManager / BGTaskScheduler).
    "expo-background-task",
    ["expo-build-properties", { android: { usesCleartextTraffic: !isProduction } }],
    // Release signing from FILESYNC_KEYSTORE* environment variables (see scripts/release-android.sh).
    "./plugins/withReleaseSigning",
  ],
  experiments: { typedRoutes: true },
};

export default config;
