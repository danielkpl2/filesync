import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { mockFetch } from "../test/mockApi";
import { StoragePage } from "./StoragePage";

const now = new Date().toISOString();
const status = (overrides: object = {}) => ({
  bucket: "bucket",
  prefix: "device-sync/",
  lifecycle: { readable: true, abortIncompleteMultipartAfterDays: 2 },
  multipartUploads: [
    { key: "device-sync/d1/f1/clip.mp4", uploadId: "u1", initiatedAt: now, jobId: "job_123456789012345", jobStatus: "uploading", deviceId: "d1", filename: "clip.mp4" },
    { key: "device-sync/old/f2/lost.bin", uploadId: "u2", initiatedAt: now, jobId: null, jobStatus: null, deviceId: null, filename: null },
  ],
  ...overrides,
});

describe("StoragePage", () => {
  it("shows the lifecycle rule and flags untracked uploads", async () => {
    mockFetch({ "GET /api/storage": { body: status() } });
    render(<StoragePage />);
    expect(await screen.findByText(/aborts incomplete multipart uploads under device-sync\/ after 2 days/)).toBeInTheDocument();
    expect(screen.getByText(/1 upload is not tracked/)).toBeInTheDocument();
    const tracked = screen.getByText("clip.mp4").closest("tr")!;
    expect(within(tracked).queryByRole("button", { name: /Abort/ })).not.toBeInTheDocument();
    expect(within(screen.getByText("lost.bin").closest("tr")!).getByText("Untracked")).toBeInTheDocument();
  });

  it("aborts an untracked upload after confirmation", async () => {
    const calls = mockFetch({ "GET /api/storage": { body: status() }, "POST /api/storage/multipart-uploads/abort": { status: 204 } });
    vi.spyOn(window, "confirm").mockReturnValue(true);
    render(<StoragePage />);
    await userEvent.click(await screen.findByRole("button", { name: "Abort device-sync/old/f2/lost.bin" }));
    await vi.waitFor(() =>
      expect(calls.find((c) => c.method === "POST")?.body).toEqual({ key: "device-sync/old/f2/lost.bin", uploadId: "u2" }),
    );
  });

  it("warns when the lifecycle rule can't be read", async () => {
    mockFetch({ "GET /api/storage": { body: status({ lifecycle: { readable: false, abortIncompleteMultipartAfterDays: null }, multipartUploads: [] }) } });
    render(<StoragePage />);
    expect(await screen.findByText(/Can't check/)).toBeInTheDocument();
    expect(screen.getByText(/None\./)).toBeInTheDocument();
  });
});
