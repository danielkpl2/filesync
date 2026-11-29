import * as Application from "expo-application";
import * as Device from "expo-device";
import { Platform } from "react-native";

/**
 * Default backend URL. Override with EXPO_PUBLIC_API_URL, or change it on the login screen.
 * The Android emulator reaches the host machine via 10.0.2.2; the iOS simulator shares the host's localhost.
 */
export function defaultApiUrl(): string {
  return process.env.EXPO_PUBLIC_API_URL || (Platform.OS === "android" ? "http://10.0.2.2:5080" : "http://localhost:5080");
}

export const appVersion = Application.nativeApplicationVersion ?? "0.0.0";

export const platform: "android" | "ios" = Platform.OS === "ios" ? "ios" : "android";

export function defaultDeviceName(): string {
  return Device.deviceName || Device.modelName || (platform === "ios" ? "iPhone" : "Android device");
}
