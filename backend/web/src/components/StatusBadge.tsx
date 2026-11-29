import type { DeviceFile } from "../api";

/** Status is always shown with an icon and text, never colour alone. */
export function StatusBadge({ file }: { file: Pick<DeviceFile, "syncStatus" | "progress"> }) {
  switch (file.syncStatus) {
    case "synced":
      return <span className="badge badge-synced">✓ Synced</span>;
    case "uploading": {
      const percent = Math.round(file.progress * 100);
      return (
        <span className="badge badge-uploading">
          ↑ Uploading {percent}%
          <span className="progress" role="progressbar" aria-valuenow={percent} aria-valuemin={0} aria-valuemax={100}>
            <span className="progress-fill" style={{ width: `${percent}%` }} />
          </span>
        </span>
      );
    }
    case "failed":
      return <span className="badge badge-failed">! Failed</span>;
    default:
      return <span className="badge badge-waiting">… Waiting</span>;
  }
}
