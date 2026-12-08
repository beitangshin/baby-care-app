import { defineConfig } from "vitest/config";

export default defineConfig({
  base: "./",
  build: { target: "es2022", outDir: "dist", emptyOutDir: true },
  server: {
    allowedHosts: [".trycloudflare.com"],
    proxy: { "/api": "http://127.0.0.1:8787" },
  },
  preview: {
    allowedHosts: [".trycloudflare.com"],
    proxy: { "/api": "http://127.0.0.1:8787" },
  },
  test: {
    include: ["src/**/*.test.ts", "src/**/*.test.tsx", "scripts/**/*.test.mjs"],
    environment: "node",
    restoreMocks: true,
    clearMocks: true,
  },
});
