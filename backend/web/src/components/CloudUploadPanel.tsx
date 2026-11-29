import { useState } from "react";
import { uploadToCloud } from "../cloudUpload";
import { formatBytes } from "../format";

interface Item {
  name: string;
  size: number;
  progress: number;
  state: "uploading" | "done" | "failed";
  error?: string;
}

/** Uploads files from the browser into a device's cloud area; the device downloads them per its sync direction. */
export function CloudUploadPanel({ deviceId, deviceName, onUploaded }: { deviceId: string; deviceName: string; onUploaded: () => void }) {
  const [items, setItems] = useState<Item[]>([]);
  const busy = items.some((i) => i.state === "uploading");

  async function upload(files: FileList | null) {
    if (!files?.length) return;
    const list = Array.from(files);
    setItems(list.map((f) => ({ name: f.name, size: f.size, progress: 0, state: "uploading" })));
    const update = (index: number, patch: Partial<Item>) => setItems((prev) => prev.map((it, i) => (i === index ? { ...it, ...patch } : it)));
    for (const [index, file] of list.entries()) {
      try {
        await uploadToCloud(deviceId, file, (progress) => update(index, { progress }));
        update(index, { state: "done", progress: 1 });
        onUploaded();
      } catch (e) {
        update(index, { state: "failed", error: e instanceof Error ? e.message : String(e) });
      }
    }
  }

  return (
    <section className="card">
      <h2>Upload to {deviceName}'s cloud area</h2>
      <p className="muted small">
        Files go straight to S3. The device downloads them when its direction is "To device" or "Two-way" (or when downloaded manually).
      </p>
      <label className="file-picker">
        <input type="file" multiple disabled={busy} onChange={(e) => void upload(e.target.files).finally(() => (e.target.value = ""))} />
      </label>
      {items.length > 0 && (
        <ul className="upload-list">
          {items.map((it) => (
            <li key={it.name}>
              <span>
                {it.name} · {formatBytes(it.size)}
              </span>{" "}
              {it.state === "uploading" && <span>↑ {Math.round(it.progress * 100)}%</span>}
              {it.state === "done" && <span className="success">✓ Uploaded</span>}
              {it.state === "failed" && <span className="error">! {it.error}</span>}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
