import * as SQLite from "expo-sqlite";
import type { InventoryChanges } from "./inventory";
import { parseSettings, serializeSetting, type SettingsKey } from "./settings";
import type { LocalFile, LocalStatus, Settings } from "./types";

export type Db = SQLite.SQLiteDatabase;

/** Append-only schema migrations; the index + 1 is stored in PRAGMA user_version. */
const MIGRATIONS = [
  `
  CREATE TABLE settings (
    key TEXT PRIMARY KEY NOT NULL,
    value TEXT NOT NULL
  );
  CREATE TABLE local_files (
    id TEXT PRIMARY KEY NOT NULL,
    relative_path TEXT NOT NULL,
    filename TEXT NOT NULL,
    size_bytes INTEGER NOT NULL,
    mime_type TEXT NOT NULL,
    modified_at INTEGER,
    checksum_sha256 TEXT,
    is_present_locally INTEGER NOT NULL,
    local_status TEXT NOT NULL,
    uploaded_bytes INTEGER NOT NULL DEFAULT 0,
    upload_job_id TEXT,
    last_error TEXT,
    exclude_from_auto_upload INTEGER NOT NULL DEFAULT 0,
    deleted_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE UNIQUE INDEX ix_local_files_live_path ON local_files (relative_path) WHERE deleted_at IS NULL;
  CREATE TABLE transfer_tasks (
    id TEXT PRIMARY KEY NOT NULL,
    local_file_id TEXT NOT NULL REFERENCES local_files (id),
    direction TEXT NOT NULL,
    job_id TEXT,
    state TEXT NOT NULL,
    retry_count INTEGER NOT NULL DEFAULT 0,
    native_task_id TEXT,
    last_error TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX ix_transfer_tasks_file ON transfer_tasks (local_file_id);
  `,
  `
  ALTER TABLE local_files ADD COLUMN upload_requested INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE local_files ADD COLUMN deletion_reported INTEGER NOT NULL DEFAULT 1;
  `,
  `
  ALTER TABLE local_files ADD COLUMN download_pending INTEGER NOT NULL DEFAULT 0;
  `,
];

export async function openDb(name = "sync.db"): Promise<Db> {
  const db = await SQLite.openDatabaseAsync(name);
  await db.execAsync("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");
  const row = await db.getFirstAsync<{ user_version: number }>("PRAGMA user_version");
  for (let v = row?.user_version ?? 0; v < MIGRATIONS.length; v++) {
    await db.withExclusiveTransactionAsync(async (txn) => {
      await txn.execAsync(MIGRATIONS[v]);
      await txn.execAsync(`PRAGMA user_version = ${v + 1}`);
    });
  }
  return db;
}

export class SettingsRepo {
  constructor(private readonly db: Db) {}

  async load(defaults: Pick<Settings, "deviceId" | "deviceName" | "apiBaseUrl">): Promise<Settings> {
    const rows = await this.db.getAllAsync<{ key: string; value: string }>("SELECT key, value FROM settings");
    const settings = parseSettings(rows, defaults);
    // Persist generated defaults (notably the device ID) so they stay stable across launches.
    if (!rows.some((r) => r.key === "deviceId")) await this.set("deviceId", settings.deviceId);
    if (!rows.some((r) => r.key === "deviceName")) await this.set("deviceName", settings.deviceName);
    return settings;
  }

  async set<K extends SettingsKey>(key: K, value: Settings[K]): Promise<void> {
    await this.db.runAsync(
      "INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
      key,
      serializeSetting(key, value),
    );
  }
}

interface FileRow {
  id: string;
  relative_path: string;
  filename: string;
  size_bytes: number;
  mime_type: string;
  modified_at: number | null;
  checksum_sha256: string | null;
  is_present_locally: number;
  local_status: string;
  uploaded_bytes: number;
  upload_job_id: string | null;
  last_error: string | null;
  exclude_from_auto_upload: number;
  upload_requested: number;
  deleted_at: number | null;
  deletion_reported: number;
  download_pending: number;
  created_at: number;
  updated_at: number;
}

/** LocalFile property -> column, for partial updates. */
const COLUMNS: Record<Exclude<keyof LocalFile, "id">, keyof FileRow> = {
  relativePath: "relative_path",
  filename: "filename",
  sizeBytes: "size_bytes",
  mimeType: "mime_type",
  modifiedAt: "modified_at",
  checksumSha256: "checksum_sha256",
  isPresentLocally: "is_present_locally",
  localStatus: "local_status",
  uploadedBytes: "uploaded_bytes",
  uploadJobId: "upload_job_id",
  lastError: "last_error",
  excludeFromAutoUpload: "exclude_from_auto_upload",
  uploadRequested: "upload_requested",
  deletedAt: "deleted_at",
  deletionReported: "deletion_reported",
  downloadPending: "download_pending",
  createdAt: "created_at",
  updatedAt: "updated_at",
};

const toDb = (value: unknown) => (typeof value === "boolean" ? (value ? 1 : 0) : (value as string | number | null));

const fromRow = (r: FileRow): LocalFile => ({
  id: r.id,
  relativePath: r.relative_path,
  filename: r.filename,
  sizeBytes: r.size_bytes,
  mimeType: r.mime_type,
  modifiedAt: r.modified_at,
  checksumSha256: r.checksum_sha256,
  isPresentLocally: r.is_present_locally === 1,
  localStatus: r.local_status as LocalStatus,
  uploadedBytes: r.uploaded_bytes,
  uploadJobId: r.upload_job_id,
  lastError: r.last_error,
  excludeFromAutoUpload: r.exclude_from_auto_upload === 1,
  uploadRequested: r.upload_requested === 1,
  deletedAt: r.deleted_at,
  deletionReported: r.deletion_reported === 1,
  downloadPending: r.download_pending === 1,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

const toParams = (f: LocalFile) => [
  f.id,
  f.relativePath,
  f.filename,
  f.sizeBytes,
  f.mimeType,
  f.modifiedAt,
  f.checksumSha256,
  f.isPresentLocally ? 1 : 0,
  f.localStatus,
  f.uploadedBytes,
  f.uploadJobId,
  f.lastError,
  f.excludeFromAutoUpload ? 1 : 0,
  f.uploadRequested ? 1 : 0,
  f.deletedAt,
  f.deletionReported ? 1 : 0,
  f.downloadPending ? 1 : 0,
  f.createdAt,
  f.updatedAt,
];

const UPSERT = `
  INSERT INTO local_files (id, relative_path, filename, size_bytes, mime_type, modified_at, checksum_sha256,
    is_present_locally, local_status, uploaded_bytes, upload_job_id, last_error, exclude_from_auto_upload,
    upload_requested, deleted_at, deletion_reported, download_pending, created_at, updated_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT (id) DO UPDATE SET
    relative_path = excluded.relative_path, filename = excluded.filename, size_bytes = excluded.size_bytes,
    mime_type = excluded.mime_type, modified_at = excluded.modified_at, checksum_sha256 = excluded.checksum_sha256,
    is_present_locally = excluded.is_present_locally, local_status = excluded.local_status,
    uploaded_bytes = excluded.uploaded_bytes, upload_job_id = excluded.upload_job_id, last_error = excluded.last_error,
    exclude_from_auto_upload = excluded.exclude_from_auto_upload, upload_requested = excluded.upload_requested,
    deleted_at = excluded.deleted_at, deletion_reported = excluded.deletion_reported, download_pending = excluded.download_pending,
    updated_at = excluded.updated_at`;

export class FileRepo {
  constructor(private readonly db: Db) {}

  async all(): Promise<LocalFile[]> {
    const rows = await this.db.getAllAsync<FileRow>("SELECT * FROM local_files ORDER BY relative_path");
    return rows.map(fromRow);
  }

  /** Live (non-tombstoned) files, for display and manifests. */
  async live(): Promise<LocalFile[]> {
    return (await this.all()).filter((f) => f.deletedAt === null);
  }

  /** Inserts or replaces a whole row (e.g. a file just downloaded from the cloud). */
  async save(file: LocalFile): Promise<void> {
    await this.db.runAsync(UPSERT, ...toParams(file));
  }

  async remove(id: string): Promise<void> {
    await this.db.runAsync("DELETE FROM local_files WHERE id = ?", id);
  }

  async get(id: string): Promise<LocalFile | null> {
    const row = await this.db.getFirstAsync<FileRow>("SELECT * FROM local_files WHERE id = ?", id);
    return row ? fromRow(row) : null;
  }

  /** Updates only the given fields, so concurrent writers (scanner, uploader) don't overwrite each other. */
  async update(id: string, patch: Partial<Omit<LocalFile, "id">>): Promise<void> {
    const entries = Object.entries({ ...patch, updatedAt: patch.updatedAt ?? Date.now() }) as [keyof typeof COLUMNS, unknown][];
    const sets = entries.map(([key]) => `${COLUMNS[key]} = ?`).join(", ");
    await this.db.runAsync(`UPDATE local_files SET ${sets} WHERE id = ?`, ...entries.map(([, v]) => toDb(v)), id);
  }

  async applyInventory(changes: InventoryChanges): Promise<void> {
    const upserts = [...changes.inserted, ...changes.changed];
    const presence = [...changes.restored, ...changes.missing];
    if (upserts.length + presence.length === 0) return;
    await this.db.withExclusiveTransactionAsync(async (txn) => {
      const stmt = await txn.prepareAsync(UPSERT);
      try {
        for (const f of upserts) await stmt.executeAsync(toParams(f));
      } finally {
        await stmt.finalizeAsync();
      }
      // Only touch presence for restored/missing files, so concurrent upload progress isn't overwritten.
      for (const f of presence) {
        await txn.runAsync(
          "UPDATE local_files SET is_present_locally = ?, updated_at = ? WHERE id = ?",
          f.isPresentLocally ? 1 : 0,
          f.updatedAt,
          f.id,
        );
      }
    });
  }
}
