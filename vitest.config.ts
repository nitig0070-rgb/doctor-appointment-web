import fs from "node:fs";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

const canonicalRoot = fs.realpathSync.native(__dirname);

export default defineConfig({
  plugins: [react()],
  root: canonicalRoot,
  test: {
    environment: "./tests/web/jsdomEnvironment.ts",
    include: ["tests/web/**/*.test.tsx"],
    setupFiles: ["./tests/web/setup.ts"],
    clearMocks: true,
    restoreMocks: true,
  },
  resolve: {
    alias: {
      "@": canonicalRoot,
    },
  },
});
