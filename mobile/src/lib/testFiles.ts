const MiB = 1024 * 1024;

export interface TestFileKind {
  key: string;
  label: string;
  /** Filename stem, numbered as `<stem>-01.<ext>`. */
  stem: string;
  extension: string;
  sizeBytes: number;
  purpose: string;
}

/** The suggested test set from section 18 of the design spec. Contents are random bytes, not real media. */
export const TEST_FILE_KINDS: TestFileKind[] = [
  { key: "image-small", label: "Small image", stem: "image-small", extension: "jpg", sizeBytes: 1.5 * MiB, purpose: "Small upload" },
  { key: "image-large", label: "Large image", stem: "image-large", extension: "jpg", sizeBytes: 12 * MiB, purpose: "Larger image" },
  { key: "clip-short", label: "Short clip", stem: "clip-short", extension: "mp4", sizeBytes: 20 * MiB, purpose: "Short video" },
  { key: "clip-medium", label: "Medium clip", stem: "clip-medium", extension: "mp4", sizeBytes: 64 * MiB, purpose: "Multipart upload" },
  { key: "clip-large", label: "Large clip", stem: "clip-large", extension: "mp4", sizeBytes: 200 * MiB, purpose: "Background upload stress test" },
  { key: "binary-large", label: "Binary file", stem: "binary-large", extension: "bin", sizeBytes: 32 * MiB, purpose: "Arbitrary binary data" },
];

/** First free name `<stem>-NN.<ext>` that is not in `existing`. */
export function nextTestFileName(kind: Pick<TestFileKind, "stem" | "extension">, existing: Iterable<string>): string {
  const taken = new Set(existing);
  for (let n = 1; ; n++) {
    const name = `${kind.stem}-${String(n).padStart(2, "0")}.${kind.extension}`;
    if (!taken.has(name)) return name;
  }
}

/**
 * Fills `buffer` with pseudo-random bytes (xorshift32). Fast enough to generate hundreds of MB in JS;
 * cryptographic randomness is unnecessary for test data. Returns the next state.
 */
export function fillPseudoRandom(buffer: Uint8Array, seed: number): number {
  let x = seed | 0 || 0x9e3779b9;
  const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  const words = buffer.byteLength >>> 2;
  for (let i = 0; i < words; i++) {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    view.setUint32(i * 4, x >>> 0, true);
  }
  for (let i = words * 4; i < buffer.byteLength; i++) {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    buffer[i] = x & 0xff;
  }
  return x;
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${value.toFixed(value < 10 ? 1 : 0)} ${units[unit]}`;
}
