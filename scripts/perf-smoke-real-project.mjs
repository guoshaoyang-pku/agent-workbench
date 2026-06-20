import { spawn } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import { chromium } from "playwright";

const repoRoot = process.cwd();
const usePackagedApp = process.argv.includes("--packaged");
const projectPath = process.argv.find((argument, index) => index > 1 && argument !== "--packaged");

if (!projectPath) {
  throw new Error("Usage: node scripts/perf-smoke-real-project.mjs [--packaged] /absolute/project/path");
}

const outputDir = path.join(repoRoot, "outputs", "perf-smoke", "latest");
await rm(outputDir, { recursive: true, force: true });
await mkdir(outputDir, { recursive: true });

const port = await reserveLocalPort();
const homeDir = await mkdtemp(path.join(os.tmpdir(), "ccw-perf-home-"));
const electronPath = resolveElectronExecutable();
const launchArguments = [
  "--remote-debugging-address=127.0.0.1",
  `--remote-debugging-port=${port}`,
  `--user-data-dir=${path.join(homeDir, "profile")}`
];
if (!usePackagedApp) {
  launchArguments.push(repoRoot);
}
const logs = [];
const timings = {};
const startedAt = Date.now();

const child = spawn(
  electronPath,
  launchArguments,
  {
    cwd: repoRoot,
    env: {
      ...process.env,
      CCW_STORE_PATH: path.join(outputDir, "store.json"),
      CCW_CHECKPOINT_STORE_PATH: path.join(outputDir, "checkpoints.json"),
      CCW_LOG_PATH: path.join(outputDir, "workbench.log"),
      CI: "1",
      ELECTRON_ENABLE_LOGGING: "1",
      HOME: homeDir,
      SHELL: "/bin/sh"
    },
    stdio: ["ignore", "pipe", "pipe"]
  }
);

child.stdout.on("data", (chunk) => logs.push(String(chunk)));
child.stderr.on("data", (chunk) => logs.push(String(chunk)));

let browser;
try {
  await waitForCdpEndpoint(port);
  timings.cdpReadyMs = Date.now() - startedAt;
  browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
  const context = browser.contexts()[0] ?? (await browser.newContext());
  const page = context.pages()[0] ?? (await context.waitForEvent("page"));
  await page.waitForLoadState("domcontentloaded", { timeout: 20_000 });
  timings.domContentLoadedMs = Date.now() - startedAt;

  await page.evaluate(async (fixturePath) => {
    await window.workbench.projects.addPath(fixturePath);
  }, projectPath);
  await page.reload({ waitUntil: "domcontentloaded" });
  timings.projectReloadedMs = Date.now() - startedAt;

  await page.locator(".file-browser").waitFor({ state: "visible", timeout: 20_000 });
  await page.waitForFunction(() => {
    return document.querySelectorAll(".tree-item").length > 0;
  }, { timeout: 20_000 });
  timings.fileTreeVisibleMs = Date.now() - startedAt;

  const treeItemCount = await page.locator(".tree-item").count();
  await page.screenshot({ path: path.join(outputDir, "real-project-loaded.png"), fullPage: true });

  const report = [
    "# Real Project Perf Smoke",
    "",
    `Mode: ${usePackagedApp ? "packaged app" : "built Electron root"}`,
    `Project: ${projectPath}`,
    `Result: passed`,
    `CDP ready: ${timings.cdpReadyMs} ms`,
    `DOM content loaded: ${timings.domContentLoadedMs} ms`,
    `Project reloaded: ${timings.projectReloadedMs} ms`,
    `File tree visible: ${timings.fileTreeVisibleMs} ms`,
    `Rendered tree items: ${treeItemCount}`,
    "Screenshot: real-project-loaded.png",
    ""
  ].join("\n");
  await writeFile(path.join(outputDir, "REPORT.md"), report, "utf8");
  await writeFile(path.join(outputDir, "electron.log"), logs.join(""), "utf8");
  console.log(report);
} catch (error) {
  const page = browser?.contexts()[0]?.pages()[0];
  if (page) {
    await page.screenshot({ path: path.join(outputDir, "failure.png"), fullPage: true }).catch(() => undefined);
    const bodyText = await page.locator("body").innerText().catch(() => "");
    await writeFile(path.join(outputDir, "failure.txt"), bodyText, "utf8").catch(() => undefined);
  }
  await writeFile(path.join(outputDir, "electron.log"), logs.join(""), "utf8").catch(() => undefined);
  throw error;
} finally {
  await browser?.close().catch(() => undefined);
  child.kill("SIGTERM");
  await new Promise((resolve) => setTimeout(resolve, 500));
  if (child.exitCode === null) child.kill("SIGKILL");
  await rm(homeDir, { recursive: true, force: true }).catch(() => undefined);
}

function resolveElectronExecutable() {
  if (usePackagedApp) {
    return path.join(
      repoRoot,
      "dist",
      "mac-arm64",
      "Claude Code Workbench.app",
      "Contents",
      "MacOS",
      "Claude Code Workbench"
    );
  }

  if (process.platform === "darwin") {
    return path.join(repoRoot, "node_modules", "electron", "dist", "Electron.app", "Contents", "MacOS", "Electron");
  }

  if (process.platform === "win32") {
    return path.join(repoRoot, "node_modules", "electron", "dist", "electron.exe");
  }

  return path.join(repoRoot, "node_modules", "electron", "dist", "electron");
}

async function reserveLocalPort() {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() => resolve(address.port));
    });
    server.on("error", reject);
  });
}

async function waitForCdpEndpoint(cdpPort) {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`Electron exited early with code ${child.exitCode}\n${logs.join("")}`);
    }

    try {
      const response = await fetch(`http://127.0.0.1:${cdpPort}/json/version`);
      if (response.ok) return;
    } catch {
      // Keep polling until Electron starts the debugging endpoint.
    }

    await new Promise((resolve) => setTimeout(resolve, 250));
  }

  throw new Error(`Timed out waiting for CDP endpoint\n${logs.join("")}`);
}
