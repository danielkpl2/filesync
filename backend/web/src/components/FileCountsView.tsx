import type { FileCounts } from "../api";

export function FileCountsView({ counts }: { counts: FileCounts }) {
  return (
    <dl className="counts">
      <div>
        <dt>Synced</dt>
        <dd>{counts.synced}</dd>
      </div>
      <div>
        <dt>Uploading</dt>
        <dd>{counts.uploading}</dd>
      </div>
      <div>
        <dt>Waiting</dt>
        <dd>{counts.waiting}</dd>
      </div>
      <div>
        <dt>Failed</dt>
        <dd>{counts.failed}</dd>
      </div>
    </dl>
  );
}
