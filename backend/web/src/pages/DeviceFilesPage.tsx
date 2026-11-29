import { useState } from "react";
import { api, type DeviceFile, type SyncStatus } from "../api";
import { uploadToCloud } from "../cloudUpload";
import { CloudUploadPanel } from "../components/CloudUploadPanel";
import { DeleteFileDialog } from "../components/DeleteFileDialog";
import { FileCountsView } from "../components/FileCountsView";
import { StatusBadge } from "../components/StatusBadge";
import { connectivityLabel, directionLabel, formatBytes, formatDateTime, formatRelative, platformLabel, syncModeLabel } from "../format";
import { usePolling } from "../hooks";

const REFRESH_MS = 5_000;
const FILTERS: Array<{ value: SyncStatus | "all"; label: string }> = [
  { value: "all", label: "All" },
  { value: "waiting", label: "Waiting" },
  { value: "uploading", label: "Uploading" },
  { value: "synced", label: "Synced" },
  { value: "failed", label: "Failed" },
];

export function DeviceFilesPage({ deviceId }: { deviceId: string }) {
  const [filter, setFilter] = useState<SyncStatus | "all">("all");
  const [deleting, setDeleting] = useState<DeviceFile | null>(null);
  const { data, error, refresh } = usePolling(
    async () => {
      const [device, files] = await Promise.all([api.device(deviceId), api.deviceFiles(deviceId)]);
      return { device, files };
    },
    REFRESH_MS,
  );

  if (!data) return <p>{error ? `Error: ${error}` : "Loading…"}</p>;
  const { device, files } = data;
  const visible = filter === "all" ? files : files.filter((f) => f.syncStatus === filter);

  async function replace(f: DeviceFile, file: File) {
    if (!window.confirm(`Replace the cloud copy of ${f.filename} with ${file.name}? The device downloads the new version (or reports a conflict if it changed there too).`)) return;
    try {
      await uploadToCloud(device.id, file, () => {}, undefined, f.id);
    } catch (e) {
      window.alert(e instanceof Error ? e.message : String(e));
    }
    await refresh();
  }

  async function verify(f: DeviceFile) {
    const result = await api.verifyFile(device.id, f.id);
    if (!result.sizeMatches) {
      window.alert(result.exists ? `${f.filename}: the S3 object has the wrong size.` : `${f.filename}: the S3 object is missing.`);
    }
    await refresh();
  }

  async function revoke() {
    if (!window.confirm(`Revoke "${device.name}"? The app will be signed out and must log in again with the password.`)) return;
    await api.revokeDevice(device.id);
    await refresh();
  }

  return (
    <>
      <p>
        <a href="#/">← All devices</a>
      </p>
      {error && <p className="error">Refresh failed: {error}</p>}
      <section className="card">
        <div className="device-header">
          <h2>{device.name}</h2>
          {device.isStale && <span className="tag tag-stale">⚠ Stale</span>}
          {device.isRevoked && <span className="tag tag-revoked">Revoked</span>}
        </div>
        <p className="muted">
          {platformLabel(device.platform)}
          {device.appVersion && ` · v${device.appVersion}`} · {syncModeLabel(device.syncMode)} · {directionLabel(device.syncDirection)} ·{" "}
          {connectivityLabel(device.connectivityPolicy)}
        </p>
        <p>
          Last seen: {formatRelative(device.lastSeenAt)} · Last inventory report: {formatRelative(device.lastManifestAt)}
        </p>
        {device.isStale && (
          <p className="warning" role="status">
            This device has not been seen recently. Its file inventory may be out of date.
          </p>
        )}
        <FileCountsView counts={device.files} />
        {!device.isRevoked && (
          <button type="button" className="secondary" onClick={revoke}>
            Revoke device
          </button>
        )}
      </section>

      {!device.isRevoked && <CloudUploadPanel deviceId={device.id} deviceName={device.name} onUploaded={() => void refresh()} />}

      <div className="filters" role="group" aria-label="Filter by status">
        {FILTERS.map((f) => (
          <button
            key={f.value}
            type="button"
            className={filter === f.value ? "active" : "secondary"}
            aria-pressed={filter === f.value}
            onClick={() => setFilter(f.value)}
          >
            {f.label}
          </button>
        ))}
      </div>

      {visible.length === 0 ? (
        <p className="muted">No files{filter === "all" ? " reported yet" : ` with status "${filter}"`}.</p>
      ) : (
        <div className="table-scroll">
          <table className="files">
            <thead>
              <tr>
                <th>File</th>
                <th>Size</th>
                <th>On device</th>
                <th>In cloud</th>
                <th>Status</th>
                <th>Last update</th>
                <th>
                  <span className="visually-hidden">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {visible.map((f) => (
                <FileRow key={f.id} file={f} onDelete={() => setDeleting(f)} onVerify={() => verify(f)} onReplace={(file) => replace(f, file)} />
              ))}
            </tbody>
          </table>
        </div>
      )}
      {deleting && (
        <DeleteFileDialog
          deviceId={device.id}
          deviceName={device.name}
          file={deleting}
          onClose={() => setDeleting(null)}
          onDeleted={() => {
            setDeleting(null);
            void refresh();
          }}
        />
      )}
    </>
  );
}

function deviceCell(f: DeviceFile) {
  if (f.deleteOnDeviceRequestedAt) return "Deletion pending";
  if (f.location === "cloud") return "No (cloud only)";
  return f.isPresentOnDevice ? "Yes" : "No";
}

function cloudCell(f: DeviceFile) {
  if (f.cloudVerifiedAt) return "Yes (verified)";
  return f.cloudDeletedAt ? "Deleted" : "No";
}

function FileRow({
  file: f,
  onDelete,
  onVerify,
  onReplace,
}: {
  file: DeviceFile;
  onDelete: () => void;
  onVerify: () => void;
  onReplace: (file: File) => void;
}) {
  return (
    <tr>
      <td>
        <div>{f.filename}</div>
        <div className="muted small">{f.relativePath}</div>
        {f.lastError && <div className="error small">{f.lastError}</div>}
        {f.conflict ? (
          <div className="warning-text small">⚠ Conflict: changed on the device and in the cloud</div>
        ) : f.cloudChanged ? (
          <div className="muted small">Cloud copy changed; the device will download it</div>
        ) : null}
      </td>
      <td>{formatBytes(f.sizeBytes)}</td>
      <td title={f.deleteOnDeviceRequestedAt ? `Requested ${formatDateTime(f.deleteOnDeviceRequestedAt)}; the device deletes it when it next syncs` : undefined}>
        {deviceCell(f)}
      </td>
      <td title={f.cloudObjectKey ?? undefined}>{cloudCell(f)}</td>
      <td>
        <StatusBadge file={f} />
      </td>
      <td title={formatDateTime(f.lastReportedAt)}>{formatRelative(f.lastReportedAt)}</td>
      <td className="row-actions">
        {f.cloudObjectKey && (
          <button type="button" className="secondary small" onClick={onVerify} aria-label={`Verify ${f.filename} in S3`}
            title={f.cloudVerifiedAt ? `Last verified ${formatDateTime(f.cloudVerifiedAt)}` : undefined}>
            Verify
          </button>
        )}
        {f.cloudObjectKey && (
          <label className="button-like secondary small" aria-label={`Replace ${f.filename} in the cloud`}>
            Replace…
            <input
              type="file"
              hidden
              onChange={(e) => {
                const picked = e.target.files?.[0];
                e.target.value = "";
                if (picked) onReplace(picked);
              }}
            />
          </label>
        )}
        <button type="button" className="secondary small" onClick={onDelete} aria-label={`Delete ${f.filename}`}>
          Delete…
        </button>
      </td>
    </tr>
  );
}
