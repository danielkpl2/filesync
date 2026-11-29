import { expect, request, test } from "@playwright/test";

const PASSWORD = "e2e-test-password-123";
const DEVICE_ID = "e2e-device-0001";

/** Seeds a device and its inventory through the device API, as the mobile app would. */
test.beforeAll(async ({ baseURL }) => {
  const api = await request.newContext({ baseURL });
  const login = await api.post("/api/auth/device-login", {
    data: { password: PASSWORD, deviceId: DEVICE_ID, deviceName: "E2E Pixel", platform: "android", appVersion: "1.0.0" },
  });
  expect(login.ok()).toBeTruthy();
  const { accessToken } = await login.json();
  const manifest = await api.put(`/api/devices/${DEVICE_ID}/manifest`, {
    headers: { Authorization: `Bearer ${accessToken}` },
    data: {
      scanId: "scan-1",
      isFinalBatch: true,
      syncMode: "manual",
      connectivityPolicy: "wifi-only",
      files: [
        { id: "f-video", filename: "holiday-video.mp4", relativePath: "test-files/holiday-video.mp4", sizeBytes: 64 * 1024 * 1024, mimeType: "video/mp4", status: "queued" },
        { id: "f-photo", filename: "beach.jpg", relativePath: "test-files/beach.jpg", sizeBytes: 1_500_000, mimeType: "image/jpeg", status: "queued" },
      ],
    },
  });
  expect(manifest.ok()).toBeTruthy();
  await api.dispose();
});

async function signIn(page: import("@playwright/test").Page, password = PASSWORD) {
  await page.goto("/");
  await page.getByLabel("Password").fill(password);
  await page.getByRole("button", { name: "Sign in" }).click();
}

test("rejects a wrong password", async ({ page }) => {
  await signIn(page, "not-the-password");
  await expect(page.getByText("Invalid password")).toBeVisible();
  await expect(page.getByRole("link", { name: "Storage" })).toHaveCount(0);
});

test("signs in and lists the device with its file counts", async ({ page }) => {
  await signIn(page);
  const card = page.getByRole("link", { name: /E2E Pixel/ });
  await expect(card).toBeVisible();
  await expect(card).toContainText("Manual");
});

test("shows the device's files, filters them and offers deletion", async ({ page }) => {
  await signIn(page);
  await page.getByRole("link", { name: /E2E Pixel/ }).click();

  const video = page.getByRole("row", { name: /holiday-video\.mp4/ });
  await expect(video).toContainText("64 MB");
  await expect(video).toContainText("Waiting");
  await expect(page.getByRole("row", { name: /beach\.jpg/ })).toBeVisible();

  await page.getByRole("button", { name: "Synced", exact: true }).click();
  await expect(page.getByText(/No files with status "synced"/)).toBeVisible();
  await page.getByRole("button", { name: "All", exact: true }).click();

  // Not in the cloud yet, so only device deletion is offered; cancel leaves everything as is.
  await page.getByRole("button", { name: "Delete beach.jpg" }).click();
  const dialog = page.getByRole("dialog", { name: "Delete beach.jpg?" });
  await expect(dialog.getByRole("radio")).toHaveCount(1);
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(dialog).toHaveCount(0);

  // Device deletion becomes a pending request until the device acts on it.
  await page.getByRole("button", { name: "Delete holiday-video.mp4" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Delete" }).click();
  await expect(page.getByRole("row", { name: /holiday-video\.mp4/ })).toContainText("Deletion pending");
});

test("shows the storage page", async ({ page }) => {
  await signIn(page);
  await page.getByRole("link", { name: "Storage" }).click();
  await expect(page.getByRole("heading", { name: "Cleanup of abandoned uploads" })).toBeVisible();
  await expect(page.getByRole("heading", { name: /Incomplete multipart uploads/ })).toBeVisible();
});
