import react from "@vitejs/plugin-react";
import { loadEnv } from "vite";
import { defineConfig } from "vitest/config";

export default defineConfig(({ mode }) => {
  const apiTarget = loadEnv(mode, ".", "").API_URL || "http://localhost:5080";

  return {
    plugins: [react()],
    build: {
      // Served by the ASP.NET Core backend from the same origin as the API.
      outDir: "../FileSync.Api/wwwroot",
      emptyOutDir: true,
    },
    server: {
      port: 5173,
      proxy: { "/api": { target: apiTarget, changeOrigin: false } },
    },
    test: {
      environment: "jsdom",
      globals: true,
      setupFiles: ["./src/test/setup.ts"],
      // e2e/ holds Playwright specs (npm run e2e), not Vitest tests.
      include: ["src/**/*.test.{ts,tsx}"],
    },
  };
});
