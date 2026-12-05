import fs from "node:fs";
import path from "node:path";
import { defineConfig } from "vitest/config";

const canonicalRoot = fs.realpathSync.native(__dirname);

export default defineConfig({
  root: canonicalRoot,
  test: {
    environment: "node",
    include: ["../tests/backend/**/*.test.ts"],
    coverage: {
      provider: "v8",
      reportsDirectory: "./coverage",
      reporter: ["text", "json-summary", "html"],
      include: ["src/**/*.ts"],
      exclude: ["src/types/**/*.ts"],
      thresholds: {
        lines: 70,
        functions: 70,
        branches: 70,
        statements: 70,
      },
    },
  },
  resolve: {
    alias: {
      "@backend": path.resolve(canonicalRoot, "src"),
      zod: path.resolve(canonicalRoot, "node_modules/zod"),
    },
  },
});
