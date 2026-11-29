import { useNetworkState } from "expo-network";
import { Alert, ScrollView, Text } from "react-native";
import { Button, Card, colors, Row, styles as ui } from "@/components/ui";
import { appVersion, platform } from "@/lib/config";
import { connectivityLabel, networkKind, networkLabel, syncModeLabel } from "@/lib/syncPolicy";
import { useApp } from "@/state/AppProvider";

export default function SettingsScreen() {
  const { settings, lastReport, signOut } = useApp();
  const network = networkKind(useNetworkState());
  const s = settings!;

  function confirmSignOut() {
    Alert.alert("Sign out?", "This device's token will be revoked. Local files are kept. You will need the password to sign in again.", [
      { text: "Cancel", style: "cancel" },
      { text: "Sign out", style: "destructive", onPress: () => void signOut() },
    ]);
  }

  return (
    <ScrollView style={{ backgroundColor: colors.background }} contentContainerStyle={{ padding: 14, gap: 12 }}>
      <Card>
        <Text style={ui.sectionTitle}>Device</Text>
        <Row label="Device name" value={s.deviceName} />
        <Row label="Platform" value={platform === "ios" ? "iOS" : "Android"} />
        <Row label="App version" value={appVersion} />
        <Row label="Device ID" value={s.deviceId} />
      </Card>
      <Card>
        <Text style={ui.sectionTitle}>Sync</Text>
        <Row label="Server" value={s.apiBaseUrl} />
        <Row label="Current connectivity" value={networkLabel[network]} />
        <Row label="Sync mode" value={syncModeLabel[s.syncMode]} />
        <Row label="Connectivity policy" value={connectivityLabel[s.connectivityPolicy]} />
        <Row label="Last manifest report" value={s.lastManifestSync ? new Date(s.lastManifestSync).toLocaleString() : "never"} />
        {lastReport && !lastReport.ok && <Row label="Last report error" value={lastReport.error ?? "unknown"} />}
        <Row label="Background transfers" value="Not implemented yet (Phase 4)" />
      </Card>
      <Button title="Sign out" variant="danger" onPress={confirmSignOut} />
    </ScrollView>
  );
}
