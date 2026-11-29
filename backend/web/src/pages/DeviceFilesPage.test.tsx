import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { device, file, mockFetch } from "../test/mockApi";
import { DeviceFilesPage } from "./DeviceFilesPage";

const files = [
  file({ id: "a", filename: "holiday.jpg", syncStatus: "synced", cloudVerifiedAt: new Date().toISOString(), progress: 1 }),
  file({ id: "b", filename: "video-01.mp4", sizeBytes: 200 * 1024 * 1024, syncStatus: "uploading", progress: 0.65 }),
  file({ id: "c", filename: "video-02.mp4", syncStatus: "waiting" }),
  file({ id: "d", filename: "broken.bin", syncStatus: "failed", lastError: "Multipart upload expired" }),
];

function row(name: string) {
  return screen.getByText(name).closest("tr")!;
}

describe("DeviceFilesPage", () => {
  it("shows each file's status with icon and text", async () => {
    mockFetch({ "GET /api/devices/device-1": { body: device() }, "GET /api/devices/device-1/files": { body: files } });
    render(<DeviceFilesPage deviceId="device-1" />);

    await screen.findByText("holiday.jpg");
    expect(within(row("holiday.jpg")).getByText("✓ Synced")).toBeInTheDocument();
    expect(within(row("holiday.jpg")).getByText("Yes (verified)")).toBeInTheDocument();
    expect(within(row("video-01.mp4")).getByText(/↑ Uploading 65%/)).toBeInTheDocument();
    expect(within(row("video-01.mp4")).getByRole("progressbar")).toHaveAttribute("aria-valuenow", "65");
    expect(within(row("video-01.mp4")).getByText("200 MB")).toBeInTheDocument();
    expect(within(row("video-02.mp4")).getByText("… Waiting")).toBeInTheDocument();
    expect(within(row("broken.bin")).getByText("! Failed")).toBeInTheDocument();
    expect(within(row("broken.bin")).getByText("Multipart upload expired")).toBeInTheDocument();
  });

  it("filters by status", async () => {
    mockFetch({ "GET /api/devices/device-1": { body: device() }, "GET /api/devices/device-1/files": { body: files } });
    render(<DeviceFilesPage deviceId="device-1" />);

    await screen.findByText("holiday.jpg");
    await userEvent.click(screen.getByRole("button", { name: "Waiting" }));
    expect(screen.getByText("video-02.mp4")).toBeInTheDocument();
    expect(screen.queryByText("holiday.jpg")).not.toBeInTheDocument();
  });

  it("warns when the device inventory is stale", async () => {
    mockFetch({
      "GET /api/devices/device-1": { body: device({ isStale: true }) },
      "GET /api/devices/device-1/files": { body: [] },
    });
    render(<DeviceFilesPage deviceId="device-1" />);
    expect(await screen.findByRole("status")).toHaveTextContent("may be out of date");
  });

  it("deletes a file everywhere after choosing in the dialog", async () => {
    const calls = mockFetch({
      "GET /api/devices/device-1": { body: device() },
      "GET /api/devices/device-1/files": { body: files },
      "DELETE /api/devices/device-1/files/a/cloud": { status: 204 },
      "POST /api/devices/device-1/files/a/delete-on-device": { status: 204 },
    });
    render(<DeviceFilesPage deviceId="device-1" />);

    await userEvent.click(await screen.findByRole("button", { name: "Delete holiday.jpg" }));
    const dialog = screen.getByRole("dialog", { name: "Delete holiday.jpg?" });
    expect(within(dialog).getAllByRole("radio")).toHaveLength(3);
    await userEvent.click(within(dialog).getByRole("radio", { name: /Delete everywhere/ }));
    await userEvent.click(within(dialog).getByRole("button", { name: "Delete" }));

    await vi.waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(calls.filter((c) => c.method !== "GET").map((c) => `${c.method} ${c.url}`)).toEqual([
      "DELETE /api/devices/device-1/files/a/cloud",
      "POST /api/devices/device-1/files/a/delete-on-device",
    ]);
  });

  it("only offers device deletion for files that are not in the cloud, and cancel does nothing", async () => {
    const calls = mockFetch({ "GET /api/devices/device-1": { body: device() }, "GET /api/devices/device-1/files": { body: files } });
    render(<DeviceFilesPage deviceId="device-1" />);

    await userEvent.click(await screen.findByRole("button", { name: "Delete video-02.mp4" }));
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getAllByRole("radio").map((r) => r.closest("label")!.textContent)).toEqual([
      expect.stringMatching(/^Delete from device/),
    ]);
    await userEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(calls.every((c) => c.method === "GET")).toBe(true);
  });

  it("verifies a synced file against S3 and reports a missing object", async () => {
    const calls = mockFetch({
      "GET /api/devices/device-1": { body: device() },
      "GET /api/devices/device-1/files": { body: [{ ...files[0], cloudObjectKey: "device-sync/device-1/a/holiday.jpg" }] },
      "POST /api/devices/device-1/files/a/verify": { body: { fileId: "a", exists: false, sizeMatches: false, cloudVerifiedAt: null } },
    });
    const alert = vi.spyOn(window, "alert").mockImplementation(() => {});
    render(<DeviceFilesPage deviceId="device-1" />);
    await userEvent.click(await screen.findByRole("button", { name: "Verify holiday.jpg in S3" }));
    await vi.waitFor(() => expect(alert).toHaveBeenCalledWith("holiday.jpg: the S3 object is missing."));
    expect(calls.some((c) => c.method === "POST" && c.url.endsWith("/verify"))).toBe(true);
  });

  it("shows the sync direction and cloud-only files", async () => {
    mockFetch({
      "GET /api/devices/device-1": { body: device({ syncDirection: "two-way" }) },
      "GET /api/devices/device-1/files": {
        body: [file({ id: "c1", filename: "notes.pdf", isPresentOnDevice: false, location: "cloud", syncStatus: "synced", cloudVerifiedAt: new Date().toISOString() })],
      },
    });
    render(<DeviceFilesPage deviceId="device-1" />);
    expect(await screen.findByText(/· Two-way ·/)).toBeInTheDocument();
    expect(within(screen.getByText("notes.pdf").closest("tr")!).getByText("No (cloud only)")).toBeInTheDocument();
  });

  it("flags conflicts and changed cloud copies, and offers Replace for files in the cloud", async () => {
    mockFetch({
      "GET /api/devices/device-1": { body: device() },
      "GET /api/devices/device-1/files": {
        body: [
          file({ id: "x", filename: "both.doc", cloudObjectKey: "k1", conflict: true, cloudChanged: true, localChanged: true }),
          file({ id: "y", filename: "cloud.doc", cloudObjectKey: "k2", cloudChanged: true }),
        ],
      },
    });
    render(<DeviceFilesPage deviceId="device-1" />);
    expect(await screen.findByText(/Conflict: changed on the device and in the cloud/)).toBeInTheDocument();
    expect(within(screen.getByText("cloud.doc").closest("tr")!).getByText(/the device will download it/)).toBeInTheDocument();
    expect(screen.getByLabelText("Replace both.doc in the cloud")).toBeInTheDocument();
  });

  it("shows pending device deletions", async () => {
    mockFetch({
      "GET /api/devices/device-1": { body: device() },
      "GET /api/devices/device-1/files": { body: [file({ id: "p", filename: "old.mov", deleteOnDeviceRequestedAt: new Date().toISOString() })] },
    });
    render(<DeviceFilesPage deviceId="device-1" />);
    expect(within(await screen.findByText("old.mov").then((e) => e.closest("tr")!)).getByText("Deletion pending")).toBeInTheDocument();
  });

  it("revokes a device after confirmation", async () => {
    const calls = mockFetch({
      "GET /api/devices/device-1": { body: device() },
      "GET /api/devices/device-1/files": { body: [] },
      "POST /api/devices/device-1/revoke": { status: 204 },
    });
    vi.spyOn(window, "confirm").mockReturnValue(true);
    render(<DeviceFilesPage deviceId="device-1" />);

    await userEvent.click(await screen.findByRole("button", { name: "Revoke device" }));
    await vi.waitFor(() => expect(calls.some((c) => c.method === "POST" && c.url.endsWith("/revoke"))).toBe(true));
  });
});
