import * as Application from "expo-application";
import * as Device from "expo-device";
import { Platform } from "react-native";

/**
 * Default backend URL. Override with EXPO_PUBLIC_API_URL, or change it on the login screen.
 * The Android emulator reaches the host machine via 10.0.2.2; the iOS simulator shares the host's localhost.
 */
/**
 * Pre-filled server URL on the login screen. The Android emulator reaches the host computer at 10.0.2.2;
 * real devices and the iOS simulator use localhost (on a phone via `adb reverse tcp:5080 tcp:5080`).
 */
export function defaultApiUrl(): string {
  if (process.env.EXPO_PUBLIC_API_URL) return process.env.EXPO_PUBLIC_API_URL;
  return Platform.OS === "android" && !Device.isDevice ? "http://10.0.2.2:5080" : "http://localhost:5080";
}

export const appVersion = Application.nativeApplicationVersion ?? "0.0.0";

export const platform: "android" | "ios" = Platform.OS === "ios" ? "ios" : "android";

export function defaultDeviceName(): string {
  return Device.deviceName || Device.modelName || (platform === "ios" ? "iPhone" : "Android device");
}

/**
 * Device ID for a fresh install: stable across reinstalls where the OS allows it, so a reinstalled app is
 * recognised as the same device (backend: device login updates it and clears a revocation).
 * - Android: ANDROID_ID, stable per app-signing key, user and device (Android 8+).
 * - iOS: identifierForVendor, stable while any app from this vendor stays installed.
 * Falls back to a random UUID. Only used when no ID is stored yet.
 */
export async function stableDeviceId(randomId: () => string): Promise<string> {
  try {
    const raw = Platform.OS === "android" ? Application.getAndroidId() : await Application.getIosIdForVendorAsync();
    const cleaned = (raw ?? "").replace(/[^A-Za-z0-9_-]/g, "");
    if (cleaned.length >= 8) return `${Platform.OS}-${cleaned}`.slice(0, 64);
  } catch {
    // Not available (e.g. tests, web): fall back below.
  }
  return randomId();
}
