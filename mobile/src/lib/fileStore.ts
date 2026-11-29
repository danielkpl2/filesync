import * as Crypto from "expo-crypto";
import * as DocumentPicker from "expo-document-picker";
import { Directory, File, Paths } from "expo-file-system";
import type { ScannedFile } from "./inventory";
import { fillPseudoRandom, nextTestFileName, type TestFileKind } from "./testFiles";

/**
 * The app-managed directory. Only files in here are synchronised; the rest of the device is never scanned.
 *   sync-files/test-files/  generated test data
 *   sync-files/imported/    files imported via the document picker
 */
export const managedRoot = () => new Directory(Paths.document, "sync-files");
const testFilesDir = () => new Directory(managedRoot(), "test-files");
const importedDir = () => new Directory(managedRoot(), "imported");
/** Generation writes here first, so a half-written file never appears in the managed directory. */
const stagingDir = () => new Directory(Paths.cache, "staging");

function ensureDir(dir: Directory) {
  if (!dir.exists) dir.create({ intermediates: true, idempotent: true });
}

/** Recursively lists every file in the managed directory. */
export function scanManagedFiles(): ScannedFile[] {
  const root = managedRoot();
  ensureDir(root);
  const results: ScannedFile[] = [];
  const walk = (dir: Directory, prefix: string) => {
    for (const entry of dir.list()) {
      if (entry.name.startsWith(".")) continue;
      if (entry instanceof Directory) walk(entry, `${prefix}${entry.name}/`);
      else results.push({ relativePath: `${prefix}${entry.name}`, filename: entry.name, sizeBytes: entry.size, modifiedAt: entry.modificationTime ?? null });
    }
  };
  walk(root, "");
  return results;
}

const CHUNK = 1024 * 1024;
const yieldToUi = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

/** Writes a file of random bytes for the given test kind and returns its name. */
export async function generateTestFile(kind: TestFileKind, onProgress?: (fraction: number) => void): Promise<string> {
  const dir = testFilesDir();
  ensureDir(dir);
  // Leftovers from an interrupted generation are never moved into the managed directory; discard them.
  if (stagingDir().exists) stagingDir().delete();
  ensureDir(stagingDir());
  const name = nextTestFileName(kind, dir.list().map((e) => e.name));

  const staged = new File(stagingDir(), `${Crypto.randomUUID()}.tmp`);
  staged.create();
  const handle = staged.open();
  try {
    const buffer = new Uint8Array(CHUNK);
    let state = (Math.random() * 0xffffffff) >>> 0;
    for (let written = 0; written < kind.sizeBytes; ) {
      const length = Math.min(CHUNK, kind.sizeBytes - written);
      state = fillPseudoRandom(buffer, state);
      handle.writeBytes(length === CHUNK ? buffer : buffer.subarray(0, length));
      written += length;
      onProgress?.(written / kind.sizeBytes);
      await yieldToUi();
    }
  } finally {
    handle.close();
  }
  staged.move(new File(dir, name));
  return name;
}

/** Lets the user pick files with the system picker and copies them into the managed directory. */
export async function importFiles(): Promise<string[]> {
  const result = await DocumentPicker.getDocumentAsync({ multiple: true, copyToCacheDirectory: true });
  if (result.canceled) return [];
  const dir = importedDir();
  ensureDir(dir);
  const imported: string[] = [];
  for (const asset of result.assets) {
    const name = uniqueName(dir, sanitize(asset.name));
    new File(asset.uri).move(new File(dir, name));
    imported.push(name);
  }
  return imported;
}

function sanitize(name: string): string {
  const cleaned = name.replace(/[/\\:*?"<>|\u0000-\u001f]/g, "_").trim();
  return cleaned && !cleaned.startsWith(".") ? cleaned : `file-${Date.now()}`;
}

function uniqueName(dir: Directory, name: string): string {
  const taken = new Set(dir.list().map((e) => e.name));
  if (!taken.has(name)) return name;
  const dot = name.lastIndexOf(".");
  const [stem, ext] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ""];
  for (let n = 2; ; n++) if (!taken.has(`${stem} (${n})${ext}`)) return `${stem} (${n})${ext}`;
}

export const availableDiskSpace = () => Paths.availableDiskSpace;

/** URI of a file in the managed directory, from its relative path. */
export function managedFileUri(relativePath: string): string {
  return new File(managedRoot(), ...relativePath.split("/")).uri;
}

export function deleteManagedFile(relativePath: string) {
  const file = new File(managedRoot(), ...relativePath.split("/"));
  if (file.exists) file.delete();
}

/** Reads a byte range of a file (used by the stand-in transfer executor to upload one part). */
export function readFileRange(fileUri: string, offset: number, length: number): Uint8Array {
  const handle = new File(fileUri).open();
  try {
    handle.offset = offset;
    return handle.readBytes(length);
  } finally {
    handle.close();
  }
}

/** JS download fallback (tests/Expo Go): fetches to staging, then moves to `destUri` once complete. */
export async function downloadUriToFile(url: string, destUri: string): Promise<{ sizeBytes: number }> {
  const staging = new Directory(Paths.cache, "downloads");
  if (!staging.exists) staging.create({ intermediates: true });
  const tmp = new File(staging, `${Date.now()}-${Math.random().toString(36).slice(2)}.download`);
  await File.downloadFileAsync(url, tmp);
  const dest = new File(destUri);
  if (!dest.parentDirectory.exists) dest.parentDirectory.create({ intermediates: true });
  if (dest.exists) dest.delete();
  tmp.move(dest);
  return { sizeBytes: dest.size };
}

/**
 * Downloads a URL into the managed directory at `relativePath` (phase 2b, foreground JS transfer). The file is
 * fetched to a staging file first and only moved into place once complete, so a partial download never appears
 * as a real file. Native background downloads replace this in phase 2c.
 */
export async function downloadToManaged(url: string, relativePath: string): Promise<{ sizeBytes: number; modifiedAt: number | null }> {
  const segments = relativePath.split("/").filter(Boolean);
  const staging = new Directory(Paths.cache, "downloads");
  if (!staging.exists) staging.create({ intermediates: true });
  const tmp = new File(staging, `${segments.join("_")}.download`);
  if (tmp.exists) tmp.delete();
  await File.downloadFileAsync(url, tmp);

  const dest = new File(managedRoot(), ...segments);
  const parent = new Directory(managedRoot(), ...segments.slice(0, -1));
  if (!parent.exists) parent.create({ intermediates: true });
  if (dest.exists) dest.delete();
  tmp.move(dest);
  return { sizeBytes: dest.size, modifiedAt: dest.modificationTime ?? null };
}
