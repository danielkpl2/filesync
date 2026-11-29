import { useState } from "react";
import { api, type DeviceFile } from "../api";

export type DeleteTarget = "device" | "cloud" | "both";

const OPTIONS: Array<{ value: DeleteTarget; label: string; describe: (deviceName: string) => string }> = [
  {
    value: "device",
    label: "Delete from device",
    describe: (d) => `Asks "${d}" to delete its local copy. It happens the next time the device syncs; the cloud copy is kept.`,
  },
  {
    value: "cloud",
    label: "Delete from cloud",
    describe: (d) => `Permanently deletes the S3 copy now. The file stays on "${d}" and is not re-uploaded automatically.`,
  },
  {
    value: "both",
    label: "Delete everywhere",
    describe: (d) => `Deletes the S3 copy now and asks "${d}" to delete its local copy when it next syncs.`,
  },
];

/** Confirmation dialog that states exactly what will be deleted (design spec section 17). */
export function DeleteFileDialog({
  deviceId,
  deviceName,
  file,
  onClose,
  onDeleted,
}: {
  deviceId: string;
  deviceName: string;
  file: DeviceFile;
  onClose: () => void;
  onDeleted: () => void;
}) {
  const inCloud = file.cloudVerifiedAt !== null;
  const onDevice = file.isPresentOnDevice && !file.deleteOnDeviceRequestedAt;
  const available = OPTIONS.filter((o) => (o.value === "device" ? onDevice : o.value === "cloud" ? inCloud : onDevice && inCloud));
  const [target, setTarget] = useState<DeleteTarget | null>(available[0]?.value ?? null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function confirm() {
    if (!target) return;
    setBusy(true);
    setError(null);
    try {
      if (target !== "device") await api.deleteFromCloud(deviceId, file.id);
      if (target !== "cloud") await api.deleteOnDevice(deviceId, file.id);
      onDeleted();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="dialog-backdrop" onClick={onClose}>
      <div className="dialog card" role="dialog" aria-modal="true" aria-labelledby="delete-title" onClick={(e) => e.stopPropagation()}>
        <h3 id="delete-title">Delete {file.filename}?</h3>
        {available.length === 0 ? (
          <p className="muted">Nothing to delete: the file is neither on the device nor in the cloud.</p>
        ) : (
          <fieldset>
            <legend className="muted small">Where to delete it from</legend>
            {available.map((o) => (
              <label key={o.value} className="option">
                <input type="radio" name="target" value={o.value} checked={target === o.value} onChange={() => setTarget(o.value)} />
                <span>
                  <strong>{o.label}</strong>
                  <br />
                  <span className="muted small">{o.describe(deviceName)}</span>
                </span>
              </label>
            ))}
          </fieldset>
        )}
        {error && <p className="error">{error}</p>}
        <div className="dialog-actions">
          <button type="button" className="secondary" onClick={onClose} disabled={busy}>
            Cancel
          </button>
          {available.length > 0 && (
            <button type="button" className="danger" onClick={confirm} disabled={busy || !target}>
              {busy ? "Deleting…" : "Delete"}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
