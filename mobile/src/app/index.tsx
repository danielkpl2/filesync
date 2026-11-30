import { useMemo, useState } from "react";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { ActivityIndicator, Alert, FlatList, Platform, Pressable, RefreshControl, StyleSheet, Text, View, type AlertButton } from "react-native";
import { Button, Card, colors, Segmented, styles as ui } from "@/components/ui";
import type { DeleteTarget } from "@/lib/deletion";
import { countByStatus, describeFile, type DisplayStatus } from "@/lib/fileStatus";
import { connectivityLabel, networkLabel } from "@/lib/syncPolicy";
import { formatBytes, TEST_FILE_KINDS } from "@/lib/testFiles";
import type { ConnectivityPolicy, LocalFile, SyncDirection, SyncMode } from "@/lib/types";
import { useApp } from "@/state/AppProvider";

const statusColor: Record<DisplayStatus, string> = {
  synced: colors.success,
  uploading: colors.primary,
  downloading: colors.primary,
  waiting: colors.muted,
  failed: colors.danger,
  missing: colors.warning,
};

function formatRelative(ms: number | null): string {
  if (!ms) return "never";
  const s = Math.round((Date.now() - ms) / 1000);
  if (s < 10) return "just now";
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  return new Date(ms).toLocaleString();
}

export default function SyncScreen() {
  const app = useApp();
  // Android draws edge-to-edge: keep the end of the list clear of the navigation bar.
  const insets = useSafeAreaInsets();
  const network = app.network;
  const [refreshing, setRefreshing] = useState(false);
  const [showGenerator, setShowGenerator] = useState(false);
  const settings = app.settings!;
  const activeFileId = app.upload?.fileId ?? null;

  const rows = useMemo(
    () =>
      app.files.map((file) => ({
        file,
        view: describeFile(file, {
          policy: settings.connectivityPolicy,
          network,
          mode: settings.syncMode,
          direction: settings.syncDirection,
          activeFileId,
          conflicts: app.conflicts,
        }),
      })),
    [app.files, settings.connectivityPolicy, settings.syncMode, settings.syncDirection, network, activeFileId, app.conflicts],
  );
  const counts = countByStatus(rows.map((r) => r.view));
  const uploadable = rows.filter((r) => r.view.canUpload && r.file.localStatus !== "failed").map((r) => r.file.id);

  async function run(action: () => Promise<unknown>) {
    try {
      await action();
    } catch (e) {
      Alert.alert("Something went wrong", e instanceof Error ? e.message : String(e));
    }
  }

  async function download(ids: string[]) {
    const errors = await app.downloadFiles(ids);
    if (errors.length > 0) Alert.alert("Some downloads failed", errors.join("\n"));
  }

  function confirmCancel(file: LocalFile, download: boolean) {
    Alert.alert(
      download ? `Cancel downloading ${file.filename}?` : `Cancel uploading ${file.filename}?`,
      download
        ? "It stays in the cloud and isn't downloaded automatically. You can download it again later."
        : "Uploaded parts are discarded and it isn't uploaded automatically. You can upload it again later.",
      [
        { text: "Keep going", style: "cancel" },
        { text: download ? "Cancel download" : "Cancel upload", style: "destructive", onPress: () => void run(() => app.cancelTransfer(file.id)) },
      ],
    );
  }

  function confirmResolve(file: LocalFile) {
    const resolve = (choice: "keep-device" | "keep-cloud" | "keep-both") => () => void run(() => app.resolveConflict(file.id, choice));
    Alert.alert(
      `${file.filename} changed on both sides`,
      "Keep this device's version (uploaded over the cloud copy), the cloud version (downloaded over this one), or both (the cloud version is saved as a copy).",
      [
        { text: "Keep this device's", onPress: resolve("keep-device") },
        { text: "Keep cloud's", onPress: resolve("keep-cloud") },
        { text: "Keep both", onPress: resolve("keep-both") },
      ],
      { cancelable: true },
    );
  }

  function confirmDeleteCloudOnly(fileId: string, name: string) {
    Alert.alert(`Delete ${name} from the cloud?`, "Permanently deletes the S3 copy. It is not on this device.", [
      { text: "Cancel", style: "cancel" },
      { text: "Delete from cloud", style: "destructive", onPress: () => void run(() => app.deleteCloudOnly(fileId)) },
    ]);
  }

  /** One dialog that both picks the deletion target and confirms exactly what will be deleted. */
  function confirmDelete(file: LocalFile) {
    const inCloud = file.localStatus === "completed";
    const remove = (target: DeleteTarget) => () => void run(() => app.deleteFile(file.id, target));
    const buttons: AlertButton[] = [{ text: "Delete from device", style: "destructive", onPress: remove("device") }];
    if (inCloud) {
      buttons.push({ text: "Delete from cloud", style: "destructive", onPress: remove("cloud") });
      buttons.push({ text: "Delete everywhere", style: "destructive", onPress: remove("everywhere") });
    }
    // Android dialogs show at most three buttons; there, back or tapping outside cancels instead.
    if (Platform.OS === "ios" || buttons.length < 3) buttons.unshift({ text: "Cancel", style: "cancel" });
    Alert.alert(
      `Delete ${file.filename}?`,
      inCloud
        ? "Device: removes the file from this phone; the cloud copy is kept.\nCloud: permanently deletes the S3 copy; the file stays on this phone and is not re-uploaded automatically.\nEverywhere: both."
        : "Removes the file from this phone. It has no cloud copy yet, and any upload in progress is cancelled.",
      buttons,
      { cancelable: true },
    );
  }

  async function pullToRefresh() {
    setRefreshing(true);
    await run(app.refresh);
    setRefreshing(false);
  }

  const serverStatus = app.lastReport === null ? "Checking…" : app.lastReport.ok ? "Connected" : `Offline (${app.lastReport.error})`;

  const header = (
    <View style={{ gap: 12 }}>
      <Card>
        <Text style={styles.deviceName}>{settings.deviceName}</Text>
        <Text style={ui.muted}>
          Network: {networkLabel[network]} · Server: {serverStatus}
        </Text>
        <Text style={ui.muted}>Last inventory report: {formatRelative(settings.lastManifestSync)}</Text>
      </Card>

      <Card>
        <Text style={ui.sectionTitle}>Sync mode</Text>
        <Segmented<SyncMode>
          label="Sync mode"
          value={settings.syncMode}
          onChange={(m) => run(() => app.setSyncMode(m))}
          options={[
            { value: "auto", label: "AUTO" },
            { value: "manual", label: "MANUAL" },
          ]}
        />
        <Text style={ui.sectionTitle}>Direction</Text>
        <Segmented<SyncDirection>
          label="Direction"
          value={settings.syncDirection}
          onChange={(d) => run(() => app.setSyncDirection(d))}
          options={[
            { value: "upload-only", label: "To cloud" },
            { value: "download-only", label: "To device" },
            { value: "two-way", label: "Both" },
          ]}
        />
        <Text style={ui.sectionTitle}>Connectivity</Text>
        <Segmented<ConnectivityPolicy>
          label="Connectivity"
          value={settings.connectivityPolicy}
          onChange={(p) => run(() => app.setConnectivityPolicy(p))}
          options={[
            { value: "wifi-only", label: connectivityLabel["wifi-only"] },
            { value: "wifi-and-cellular", label: "Wi-Fi + mobile" },
          ]}
        />
        <Text style={[ui.muted, { fontSize: 12 }]}>
          {settings.syncMode === "auto" && settings.syncDirection !== "download-only" ? "New files upload automatically." : "Tap Upload on a file to send it."}{" "}
          {settings.syncDirection !== "upload-only" &&
            (settings.syncMode === "auto" ? "Cloud files download automatically. " : "Tap Download on cloud files to get them. ")}
          {app.executor?.runsInBackground ? "Uploads continue in the background (see Settings for limits)." : "Uploads run while the app is open."}
        </Text>
      </Card>

      <Card>
        <Text style={ui.sectionTitle}>Files</Text>
        <View style={styles.counts}>
          <Count label="Synced" value={counts.synced} />
          <Count label="Uploading" value={counts.uploading} />
          <Count label="Waiting" value={counts.waiting} />
          <Count label="Failed" value={counts.failed} />
          {counts.missing > 0 && <Count label="Missing" value={counts.missing} />}
        </View>
        {uploadable.length > 1 && (
          <Button title={`Upload all (${uploadable.length})`} onPress={() => run(() => app.uploadFiles(uploadable))} />
        )}
        <View style={styles.actions}>
          <View style={{ flex: 1 }}>
            <Button title="Generate test file" variant="secondary" disabled={!!app.generating} onPress={() => setShowGenerator((v) => !v)} />
          </View>
          <View style={{ flex: 1 }}>
            <Button title="Import" variant="secondary" disabled={!!app.generating} onPress={() => run(app.importFromDevice)} />
          </View>
        </View>
        {app.generating && (
          <View style={styles.generating}>
            <ActivityIndicator />
            <Text>
              Generating {app.generating.name}… {Math.round(app.generating.progress * 100)}%
            </Text>
          </View>
        )}
        {showGenerator && !app.generating && (
          <View style={{ gap: 6 }}>
            {TEST_FILE_KINDS.map((kind) => (
              <Pressable
                key={kind.key}
                accessibilityRole="button"
                style={styles.kind}
                onPress={() => {
                  setShowGenerator(false);
                  void run(() => app.generate(kind));
                }}
              >
                <Text style={{ fontWeight: "600" }}>
                  {kind.label} · {formatBytes(kind.sizeBytes)}
                </Text>
                <Text style={ui.muted}>
                  {kind.stem}-NN.{kind.extension} — {kind.purpose}
                </Text>
              </Pressable>
            ))}
          </View>
        )}
      </Card>
    </View>
  );

  return (
    <FlatList
      style={{ backgroundColor: colors.background }}
      contentContainerStyle={{ padding: 14, paddingBottom: 14 + insets.bottom, gap: 10 }}
      data={rows}
      keyExtractor={(r) => r.file.id}
      ListHeaderComponent={header}
      ListFooterComponent={
        app.cloudOnly.length > 0 ? (
          <View style={{ gap: 10, marginTop: 10 }}>
            <Text style={ui.sectionTitle}>Only in the cloud ({app.cloudOnly.length})</Text>
            {app.cloudOnly.length > 1 && app.downloading.size === 0 && (
              <Button title={`Download all (${app.cloudOnly.length})`} onPress={() => void download(app.cloudOnly.map((f) => f.id))} />
            )}
            {app.cloudOnly.map((f) => (
              <Card key={f.id} style={{ gap: 4 }}>
                <Text style={styles.filename}>{f.filename ?? f.id}</Text>
                <Text style={ui.muted}>{formatBytes(f.sizeBytes)}</Text>
                <Text style={{ color: colors.primary, fontWeight: "600" }}>
                  {app.downloading.has(f.id) ? "↓ Downloading…" : "☁ Cloud only"}
                </Text>
                {!app.downloading.has(f.id) && (
                  <View style={styles.rowActions}>
                    <Button title="Download" onPress={() => void download([f.id])} />
                    <Button title="Delete from cloud" variant="secondary" onPress={() => confirmDeleteCloudOnly(f.id, f.filename ?? f.id)} />
                  </View>
                )}
              </Card>
            ))}
          </View>
        ) : null
      }
      ListEmptyComponent={<Text style={[ui.muted, { textAlign: "center", marginTop: 16 }]}>No files yet. Generate a test file or import one.</Text>}
      refreshControl={<RefreshControl refreshing={refreshing} onRefresh={pullToRefresh} />}
      renderItem={({ item: { file, view } }) => (
        <Card style={{ gap: 4 }}>
          <Text style={styles.filename}>{file.filename}</Text>
          <Text style={ui.muted}>
            {formatBytes(file.sizeBytes)} · {file.relativePath}
          </Text>
          <Text style={{ color: statusColor[view.status], fontWeight: "600" }}>{view.label}</Text>
          {view.progress !== undefined && (
            <View style={styles.progressTrack}>
              <View style={[styles.progressFill, { width: `${Math.round(view.progress * 100)}%` }]} />
            </View>
          )}
          <View style={styles.rowActions}>
            {view.conflict && <Button title="Resolve…" onPress={() => confirmResolve(file)} />}
            {(view.status === "uploading" || view.status === "downloading") && (
              <Button title="Cancel" variant="secondary" onPress={() => confirmCancel(file, view.status === "downloading")} />
            )}
            {view.canUpload && (
              <Button
                title={file.localStatus === "failed" ? "Retry" : view.progress !== undefined ? "Resume" : "Upload"}
                onPress={() => run(() => app.uploadFiles([file.id]))}
              />
            )}
            <Button title="Delete" variant="secondary" onPress={() => confirmDelete(file)} />
          </View>
        </Card>
      )}
    />
  );
}

function Count({ label, value }: { label: string; value: number }) {
  return (
    <View style={{ alignItems: "center" }}>
      <Text style={styles.countValue}>{value}</Text>
      <Text style={[ui.muted, { fontSize: 12 }]}>{label}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  deviceName: { fontSize: 20, fontWeight: "700", color: colors.text },
  counts: { flexDirection: "row", justifyContent: "space-around" },
  countValue: { fontSize: 20, fontWeight: "700", color: colors.text },
  actions: { flexDirection: "row", gap: 10 },
  generating: { flexDirection: "row", gap: 8, alignItems: "center" },
  kind: { borderWidth: 1, borderColor: colors.border, borderRadius: 8, padding: 10 },
  filename: { fontSize: 16, fontWeight: "600", color: colors.text },
  progressTrack: { height: 6, backgroundColor: "#dbeafe", borderRadius: 3, overflow: "hidden" },
  progressFill: { height: "100%", backgroundColor: colors.primary },
  rowActions: { flexDirection: "row", gap: 8, justifyContent: "flex-end", marginTop: 4 },
});
