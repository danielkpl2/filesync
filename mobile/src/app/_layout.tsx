import { Link, Stack } from "expo-router";
import { StatusBar } from "expo-status-bar";
import { ActivityIndicator, View } from "react-native";
import { colors } from "@/components/ui";
import { AppProvider, useApp } from "@/state/AppProvider";

const settingsLink = () => (
  <Link href="/settings" style={{ color: colors.primary, fontSize: 16, padding: 4 }}>
    Settings
  </Link>
);

function RootStack() {
  const { status } = useApp();
  if (status === "loading") {
    return (
      <View style={{ flex: 1, alignItems: "center", justifyContent: "center" }}>
        <ActivityIndicator size="large" />
      </View>
    );
  }
  const signedIn = status === "signed-in";
  return (
    <Stack>
      {/* No device or file information is reachable before authentication. */}
      <Stack.Protected guard={!signedIn}>
        <Stack.Screen name="login" options={{ headerShown: false }} />
      </Stack.Protected>
      <Stack.Protected guard={signedIn}>
        <Stack.Screen name="index" options={{ title: "Device Sync", headerRight: settingsLink }} />
        <Stack.Screen name="settings" options={{ title: "Settings" }} />
      </Stack.Protected>
    </Stack>
  );
}

export default function RootLayout() {
  return (
    <AppProvider>
      <StatusBar style="dark" />
      <RootStack />
    </AppProvider>
  );
}
