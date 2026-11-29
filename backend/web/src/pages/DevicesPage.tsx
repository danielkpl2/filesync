import { api, type DashboardSummary, type DeviceSummary } from "../api";
import { FileCountsView } from "../components/FileCountsView";
import { connectivityLabel, directionLabel, formatRelative, platformLabel, syncModeLabel } from "../format";
import { usePolling } from "../hooks";

const REFRESH_MS = 10_000;

export function DevicesPage() {
  const { data, error } = usePolling(
    async () => {
      const [summary, devices] = await Promise.all([api.summary(), api.devices()]);
      return { summary, devices };
    },
    REFRESH_MS,
  );

  if (!data) return <p>{error ? `Error: ${error}` : "Loading…"}</p>;

  return (
    <>
      {error && <p className="error">Refresh failed: {error}</p>}
      <SummaryBar summary={data.summary} />
      <h2>Devices</h2>
      {data.devices.length === 0 ? (
        <p className="muted">No devices have registered yet. Log in from the mobile app to register one.</p>
      ) : (
        <ul className="device-list">
          {data.devices.map((d) => (
            <DeviceCard key={d.id} device={d} />
          ))}
        </ul>
      )}
    </>
  );
}

function SummaryBar({ summary }: { summary: DashboardSummary }) {
  return (
    <section className="summary card" aria-label="Summary">
      <div>
        <strong>{summary.deviceCount}</strong> devices
        {summary.staleDeviceCount > 0 && <span className="muted"> ({summary.staleDeviceCount} stale)</span>}
      </div>
      <div>
        <strong>{summary.activeUploads}</strong> active uploads
      </div>
      <FileCountsView counts={summary.files} />
    </section>
  );
}

function DeviceCard({ device: d }: { device: DeviceSummary }) {
  return (
    <li>
      <a className="card device-card" href={`#/devices/${encodeURIComponent(d.id)}`}>
        <div className="device-header">
          <h3>{d.name}</h3>
          {d.isStale && <span className="tag tag-stale">⚠ Stale</span>}
          {d.isRevoked && <span className="tag tag-revoked">Revoked</span>}
        </div>
        <p className="muted">
          {platformLabel(d.platform)}
          {d.appVersion && ` · v${d.appVersion}`}
        </p>
        <p>Last seen: {formatRelative(d.lastSeenAt)}</p>
        <p>Mode: {syncModeLabel(d.syncMode)}</p>
        <p>Connectivity: {connectivityLabel(d.connectivityPolicy)}</p>
        <p>Direction: {directionLabel(d.syncDirection)}</p>
        <FileCountsView counts={d.files} />
      </a>
    </li>
  );
}
