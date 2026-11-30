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
