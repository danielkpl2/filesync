import { api, type StorageStatus } from "../api";
import { formatDateTime, formatRelative } from "../format";
import { usePolling } from "../hooks";

const REFRESH_MS = 15_000;

function LifecycleCard({ status }: { status: StorageStatus }) {
  const { readable, abortIncompleteMultipartAfterDays: days } = status.lifecycle;
  return (
    <section className="card">
      <h2>Cleanup of abandoned uploads</h2>
      {!readable ? (
        <p className="warning" role="status">
          Can't check: the backend's AWS key isn't allowed to read the bucket's lifecycle rules (s3:GetLifecycleConfiguration).
          Check in the S3 console that a rule aborts incomplete multipart uploads after a few days.
        </p>
      ) : days ? (
        <p>✓ S3 aborts incomplete multipart uploads under {status.prefix} after {days} day{days === 1 ? "" : "s"}.</p>
      ) : (
        <p className="warning" role="status">
          No lifecycle rule aborts incomplete multipart uploads. Abandoned uploads keep costing storage until aborted.
        </p>
      )}
      <p className="muted small">
        Bucket {status.bucket}, prefix {status.prefix}
      </p>
    </section>
  );
}

/** S3 state not visible from device inventories: incomplete multipart uploads and lifecycle cleanup (spec 10–11). */
export function StoragePage() {
  const { data, error, refresh } = usePolling(() => api.storage(), REFRESH_MS);
  if (!data) return <p>{error ? `Error: ${error}` : "Loading…"}</p>;

  async function abort(key: string, uploadId: string) {
    if (!window.confirm(`Abort the incomplete upload of ${key}? Its uploaded parts are deleted.`)) return;
    await api.abortOrphanUpload(key, uploadId);
    await refresh();
  }

  const orphans = data.multipartUploads.filter((u) => !u.jobId || (u.jobStatus !== "uploading" && u.jobStatus !== "queued"));

  return (
    <>
      {error && <p className="error">Refresh failed: {error}</p>}
      <LifecycleCard status={data} />
      <section className="card">
        <h2>Incomplete multipart uploads ({data.multipartUploads.length})</h2>
        {orphans.length > 0 && (
          <p className="warning" role="status">
            {orphans.length} upload{orphans.length === 1 ? " is" : "s are"} not tracked by an active job and can be aborted.
          </p>
        )}
        {data.multipartUploads.length === 0 ? (
          <p className="muted">None. Every upload has either completed or been cleaned up.</p>
        ) : (
          <div className="table-scroll">
            <table className="files">
              <thead>
                <tr>
                  <th>Object key</th>
                  <th>Started</th>
                  <th>Tracked by</th>
                  <th>
                    <span className="visually-hidden">Actions</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {data.multipartUploads.map((u) => {
                  const orphan = orphans.includes(u);
                  return (
                    <tr key={u.uploadId}>
                      <td>
                        <div>{u.filename ?? u.key.split("/").pop()}</div>
                        <div className="muted small">{u.key}</div>
                      </td>
                      <td title={formatDateTime(u.initiatedAt)}>{formatRelative(u.initiatedAt)}</td>
                      <td>
                        {u.jobId ? (
                          <>
                            {u.deviceId ? <a href={`#/devices/${encodeURIComponent(u.deviceId)}`}>Job {u.jobId.slice(0, 12)}</a> : u.jobId}
                            <div className="muted small">{u.jobStatus}</div>
                          </>
                        ) : (
                          <span className="error">Untracked</span>
                        )}
                      </td>
                      <td>
                        {orphan && (
                          <button type="button" className="secondary small" onClick={() => abort(u.key, u.uploadId)} aria-label={`Abort ${u.key}`}>
                            Abort
                          </button>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </>
  );
}
