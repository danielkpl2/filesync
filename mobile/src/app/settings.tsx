import { useNetworkState } from "expo-network";
import { runBackgroundSyncForTesting } from "@/background/syncTask";
import { Alert, ScrollView, Text } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { Button, Card, colors, Row, Segmented, styles as ui } from "@/components/ui";
import { appVersion, platform } from "@/lib/config";
import { connectivityLabel, networkKind, networkLabel, syncModeLabel } from "@/lib/syncPolicy";
import type { ConflictPolicy } from "@/lib/types";
import { useApp } from "@/state/AppProvider";

export default function SettingsScreen() {
  const { settings, lastReport, signOut, executor, setConflictPolicy } = useApp();
  const network = networkKind(useNetworkState());
  const insets = useSafeAreaInsets();
  const s = settings!;

  async function triggerBackgroundSync() {
    const ok = await runBackgroundSyncForTesting().catch((e) => String(e));
    Alert.alert("Background sync", ok === true ? "Requested; the OS runs it shortly." : `Could not trigger: ${ok}`);
  }

  function confirmSignOut() {
    Alert.alert("Sign out?", "This device's token will be revoked. Local files are kept. You will need the password to sign in again.", [
      { text: "Cancel", style: "cancel" },
      { text: "Sign out", style: "destructive", onPress: () => void signOut() },
    ]);
  }

  return (
    <ScrollView style={{ backgroundColor: colors.background }} contentContainerStyle={{ padding: 14, paddingBottom: 14 + insets.bottom, gap: 12 }}>
      <Card>
        <Text style={ui.sectionTitle}>Device</Text>
        <Row label="Device name" value={s.deviceName} />
        <Row label="Platform" value={platform === "ios" ? "iOS" : "Android"} />
        <Row label="App version" value={appVersion} />
        <Row label="Device ID" value={s.deviceId} />
      </Card>
      <Card>
        <Text style={ui.sectionTitle}>When a file changed on both sides</Text>
        <Segmented<ConflictPolicy>
          label="Conflict handling"
          value={s.conflictPolicy}
          onChange={(p) => void setConflictPolicy(p)}
          options={[
            { value: "ask", label: "Ask" },
            { value: "keep-both", label: "Keep both" },
            { value: "newest", label: "Newest wins" },
          ]}
        />
        <Text style={[ui.muted, { fontSize: 12 }]}>
          Applies with two-way or to-device syncing. Keep both saves the cloud version as a separate “(cloud copy)” file.
        </Text>
      </Card>
      <Card>
        <Text style={ui.sectionTitle}>Sync</Text>
        <Row label="Server" value={s.apiBaseUrl} />
        <Row label="Current connectivity" value={networkLabel[network]} />
        <Row label="Sync mode" value={syncModeLabel[s.syncMode]} />
        <Row label="Connectivity policy" value={connectivityLabel[s.connectivityPolicy]} />
        <Row label="Last manifest report" value={s.lastManifestSync ? new Date(s.lastManifestSync).toLocaleString() : "never"} />
        {lastReport && !lastReport.ok && <Row label="Last report error" value={lastReport.error ?? "unknown"} />}
        <Row
          label="Background transfers"
          value={executor ? `${executor.name}${executor.runsInBackground ? "" : " — uploads pause when the app is closed"}` : "…"}
        />
        <Row label="Background sync" value="Every ~15 min when allowed by the OS" />
      </Card>
      {executor?.runsInBackground && (
        <Card>
          <Text style={ui.sectionTitle}>When uploads continue</Text>
          <Text style={ui.muted}>
            {platform === "ios"
              ? "Uploads continue when you leave the app or iOS closes it. If you swipe the app away in the app switcher, iOS stops them; they resume (missing parts only) the next time you open the app."
              : "Uploads continue when you leave the app or swipe it away. \"Force stop\" in Android settings stops them until the app is opened again. Some battery savers may delay them."}
          </Text>
        </Card>
      )}
      {__DEV__ && <Button title="Run background sync now (dev)" variant="secondary" onPress={triggerBackgroundSync} />}
      <Button title="Sign out" variant="danger" onPress={confirmSignOut} />
    </ScrollView>
  );
}
