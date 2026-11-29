import { defineConfig, devices } from "@playwright/test";

/**
 * Dashboard E2E (design spec 21.3): runs the real backend with a throwaway SQLite database on a separate port and
 * serves the built dashboard from it. Tests seed data through the device API (no S3 needed: no file uploads).
 * Run: npm run build && npm run e2e
 */
const PORT = 5099;

export default defineConfig({
  testDir: "./e2e",
  fullyParallel: false,
  workers: 1,
  reporter: "list",
  use: {
    baseURL: `http://localhost:${PORT}`,
    trace: "retain-on-failure",
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
  webServer: {
    command: "rm -f /tmp/filesync-e2e.db* && dotnet run --project FileSync.Api --no-launch-profile",
    cwd: "..",
    url: `http://localhost:${PORT}/api/health`,
    timeout: 120_000,
    reuseExistingServer: false,
    env: {
      ASPNETCORE_URLS: `http://localhost:${PORT}`,
      ASPNETCORE_ENVIRONMENT: "Development",
      DATABASE_PATH: "/tmp/filesync-e2e.db",
      APP_PASSWORD: "e2e-test-password-123",
      RECONCILE_INTERVAL_SECONDS: "0",
    },
  },
});
