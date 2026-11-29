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
