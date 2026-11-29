import { render, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { device, mockFetch } from "../test/mockApi";
import { DevicesPage } from "./DevicesPage";

const summary = {
  deviceCount: 2,
  staleDeviceCount: 1,
  files: { waiting: 23, uploading: 2, synced: 37, failed: 1, total: 63 },
  activeUploads: 2,
  serverTime: new Date().toISOString(),
};

describe("DevicesPage", () => {
  it("lists devices with their metadata, counts and stale state", async () => {
    mockFetch({
      "GET /api/dashboard/summary": { body: summary },
      "GET /api/devices": {
        body: [
          device(),
          device({
            id: "iphone",
            name: "iPhone",
            platform: "ios",
            syncMode: "manual",
            connectivityPolicy: "wifi-and-cellular",
            isStale: true,
            lastSeenAt: new Date(Date.now() - 2 * 3600_000).toISOString(),
          }),
        ],
      },
    });
    render(<DevicesPage />);

    const galaxy = (await screen.findByRole("heading", { name: "Samsung Galaxy A52" })).closest("a")!;
    expect(galaxy).toHaveAttribute("href", "#/devices/device-1");
    expect(within(galaxy).getByText("Mode: Auto")).toBeInTheDocument();
    expect(within(galaxy).getByText("Connectivity: Wi-Fi only")).toBeInTheDocument();
    expect(within(galaxy).queryByText(/Stale/)).not.toBeInTheDocument();

    const iphone = screen.getByRole("heading", { name: "iPhone" }).closest("a")!;
    expect(within(iphone).getByText(/Stale/)).toBeInTheDocument();
    expect(within(iphone).getByText("Mode: Manual")).toBeInTheDocument();
    expect(within(iphone).getByText("Connectivity: Wi-Fi and mobile data")).toBeInTheDocument();
    expect(within(iphone).getByText("Last seen: 2 hours ago")).toBeInTheDocument();

    expect(screen.getByLabelText("Summary")).toHaveTextContent("2 devices (1 stale)");
  });

  it("shows an empty state", async () => {
    mockFetch({
      "GET /api/dashboard/summary": { body: { ...summary, deviceCount: 0, staleDeviceCount: 0 } },
      "GET /api/devices": { body: [] },
    });
    render(<DevicesPage />);
    expect(await screen.findByText(/No devices have registered yet/)).toBeInTheDocument();
  });
});
