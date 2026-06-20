import { defineConfig } from "@playwright/test";
import path from "node:path";
import { fileURLToPath } from "node:url";

const configDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(configDir, "../..");

export default defineConfig({
  testDir: configDir,
  testMatch: "workbench-gui.spec.ts",
  timeout: 90_000,
  expect: {
    timeout: 10_000
  },
  fullyParallel: false,
  workers: 1,
  reporter: [["list"]],
  outputDir: path.join(repoRoot, "test-results", "playwright-artifacts"),
  use: {
    screenshot: "only-on-failure",
    trace: "retain-on-failure"
  }
});
