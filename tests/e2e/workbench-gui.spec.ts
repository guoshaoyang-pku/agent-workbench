import { chromium, expect, test, type Browser, type Page, type TestInfo } from "@playwright/test";
import {
  execFile as execFileCallback,
  spawn,
  type ChildProcessByStdio
} from "node:child_process";
import { once } from "node:events";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import type { Readable } from "node:stream";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

const execFile = promisify(execFileCallback);
const nodeRequire = createRequire(import.meta.url);
const specDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(specDir, "../..");
const traceDir = path.join(repoRoot, "outputs", "gui-trace", "latest");
const sampleProjectRoot = path.join(traceDir, "sample-project");
const storePath = path.join(traceDir, "store.json");
const checkpointStorePath = path.join(traceDir, "checkpoints.json");
const logPath = path.join(traceDir, "workbench.log");
const mockClaudePath = path.join(traceDir, "mock-claude.mjs");
const mockClaudeLogPath = path.join(traceDir, "mock-claude.log");
type ElectronChildProcess = ChildProcessByStdio<null, Readable, Readable>;

type ScreenshotStep = {
  name: string;
  path: string;
};

const traceStepDescriptions: Record<string, { action: string; assertion: string }> = {
  "app-loaded": {
    action: "Launched the production Electron build over CDP with an isolated HOME and app store.",
    assertion: "The BrowserWindow loaded with the Claude Code Workbench title and exposed the secure preload API."
  },
  "project-added": {
    action: "Created a temporary Git-backed sample project, added it through the project registry API, and reloaded the app.",
    assertion: "The project list and workspace header both show the sample project."
  },
  "project-switch-isolated": {
    action: "Created a second project and switched to it after creating a Claude thread in the first project.",
    assertion: "The thread list is scoped to the active project and does not leak the first project's session."
  },
  "session-switch-terminal": {
    action: "Selected the Project terminal session from the project sidebar.",
    assertion: "The terminal session becomes active and opens the terminal workspace drawer for the current project."
  },
  "session-switch-claude": {
    action: "Selected the Claude thread from the same project sidebar session list.",
    assertion: "The Claude thread becomes active again without losing its project-scoped transcript binding."
  },
  "claude-paused": {
    action: "Sent a prompt to the mock Claude CLI and clicked Pause while the process stayed alive after SIGTERM.",
    assertion: "The UI reports the same Claude thread as paused and exposes Continue after the bridge escalates the child process kill."
  },
  "claude-continued": {
    action: "Entered a new prompt and clicked Continue on the paused Claude thread.",
    assertion: "The mock Claude CLI receives `--resume mock-provider-session`, and the resumed response lands in the original transcript."
  },
  "thread-renamed": {
    action: "Renamed a Claude thread from the Threads pane and reloaded the app with the same store.",
    assertion: "The renamed title persists, blank names are rejected, and the thread remains scoped to its original project."
  },
  "file-folder-created": {
    action: "Used the Files pane toolbar and in-app path dialog to create a `notes` folder through the secure preload API.",
    assertion: "The file tree refreshes with the new folder without requiring shell access from the renderer."
  },
  "file-created": {
    action: "Used the Files pane toolbar path dialog to create `notes/plan.ts`.",
    assertion: "The new TypeScript file appears in the tree and opens immediately in the editable Monaco workbench."
  },
  "file-renamed": {
    action: "Renamed the active file from `notes/plan.ts` to `notes/plan-renamed.ts` through the Files toolbar path dialog.",
    assertion: "The active editor tab, toolbar path, and file tree all point at the renamed file."
  },
  "file-deleted": {
    action: "Confirmed deletion of the active `notes/plan-renamed.ts` file from the Files toolbar.",
    assertion: "The open tab closes, the tree no longer lists the file, and the file is gone from disk."
  },
  "file-search-filtered": {
    action: "Typed `readme` into the Files pane search field.",
    assertion: "The file tree narrows to matching workspace paths while preserving the editable sidebar layout."
  },
  "quick-open-palette": {
    action: "Pressed the workbench quick-open shortcut and searched for `package`.",
    assertion: "The quick-open palette lists matching files in a keyboard-focused modal."
  },
  "quick-open-opened": {
    action: "Pressed Enter in the quick-open palette to open `package.json`.",
    assertion: "The selected quick-open result opens into the Monaco editor."
  },
  "file-open": {
    action: "Opened `src/index.ts` from the file tree.",
    assertion: "The right file workbench shows the selected tab, toolbar, and a mounted Monaco editor."
  },
  "markdown-preview": {
    action: "Opened `README.md` from the file tree.",
    assertion: "The Markdown preview renders the document instead of showing raw Markdown text."
  },
  "binary-fallback": {
    action: "Opened `asset.bin` from the file tree.",
    assertion: "The file workbench shows a binary-file fallback with a safe external-open affordance instead of trying to edit raw bytes."
  },
  "editor-dirty": {
    action: "Selected the editor content, replaced it with new TypeScript, and left the file unsaved.",
    assertion: "The tab dirty indicator appears and the save control is enabled."
  },
  "external-change-warning": {
    action: "Changed the same file on disk while the editor still had unsaved edits.",
    assertion: "The workbench keeps the unsaved draft and shows a reload control for the external change."
  },
  "save-conflict-protected": {
    action: "Tried to save a dirty editor after the file changed externally.",
    assertion: "The save is blocked with a recoverable error while the reload control remains available."
  },
  "external-change-reloaded": {
    action: "Clicked the reload control after an external file change.",
    assertion: "The editor reloads the external file content and returns to a clean save state."
  },
  "keyboard-save": {
    action: "Saved the active editor with the workbench save shortcut.",
    assertion: "The active file is written to disk and the save control returns to disabled."
  },
  "diff-drawer": {
    action: "Saved the edited file and opened the bottom diff drawer.",
    assertion: "Git diff shows the `guiAcceptanceSaved` change with pending-file controls."
  },
  "diff-open-file": {
    action: "Opened a changed file directly from its diff row.",
    assertion: "The diff row file action focuses the matching editor tab without leaving the review drawer."
  },
  "reject-reverted": {
    action: "Confirmed `Reject Git` for a tracked edit plus an opened untracked file.",
    assertion: "The workbench discards changes sequentially through Git, removes deleted tabs, and returns to no pending reviews."
  },
  "checkpoint-drawer": {
    action: "Created a manual checkpoint through the secure preload API, edited `src/index.ts` on disk, finalized the checkpoint, and refreshed the drawer.",
    assertion: "The diff drawer shows a separate Claude checkpoints section with the checkpoint label, changed file, and patch content."
  },
  "checkpoint-rejected": {
    action: "Rejected the checkpoint file from the drawer and confirmed the destructive action.",
    assertion: "The checkpoint reject path restores `src/index.ts` to the checkpoint snapshot and clears pending reviews."
  },
  "checkpoint-accept-drawer": {
    action: "Created a second manual checkpoint, edited `src/index.ts`, finalized it, and reopened the diff drawer.",
    assertion: "The drawer shows the new checkpoint as the owner of that pending review instead of duplicating it under Git changes."
  },
  "checkpoint-accepted": {
    action: "Accepted the checkpoint file from the drawer.",
    assertion: "The edited file remains on disk while the checkpoint/Git duplicate review is marked complete."
  },
  "settings-modal": {
    action: "Opened settings with the workbench shortcut, switched bridge mode to CLI, and inspected diagnostics.",
    assertion: "Settings modal exposes Claude executable, bridge mode, permission mode, redacted auth/proxy diagnostics, and app log controls."
  },
  "diagnostics-copied": {
    action: "Clicked the copy-diagnostics control in Settings.",
    assertion: "The settings panel confirms a diagnostics snapshot was copied without including transcript or prompt content."
  },
  "logs-cleared": {
    action: "Clicked the clear-log control in Settings.",
    assertion: "The app log panel refreshes through the logs IPC surface and shows the clear operation without exposing arbitrary file access."
  },
  "terminal-command": {
    action: "Opened the terminal drawer, focused xterm, typed `echo CCW_TERMINAL_OK`, and pressed Enter.",
    assertion: "The integrated terminal prints `CCW_TERMINAL_OK`, proving input, IPC write, shell execution, and output streaming."
  },
  "terminal-expanded": {
    action: "Expanded the bottom drawer while the terminal was active.",
    assertion: "The terminal keeps its session and refits into the taller drawer."
  },
  "terminal-cleared": {
    action: "Cleared the active terminal surface from the drawer controls.",
    assertion: "The terminal output area clears without destroying the backend terminal."
  },
  "terminal-collapsed": {
    action: "Collapsed the bottom drawer and restored it through the workbench terminal shortcut.",
    assertion: "The drawer can hide to its tab strip and return with the terminal still usable."
  },
  "terminal-restarted": {
    action: "Restarted the active project terminal from the drawer controls.",
    assertion: "A fresh terminal process accepts input and streams output after restart."
  },
  "terminal-project-switch": {
    action: "Switched to the second project while the terminal drawer was open and ran `pwd`.",
    assertion: "A new terminal is created for the active project and reports the second project's working directory."
  }
};

type LaunchResult = {
  page: Page;
  close: () => Promise<void>;
  logs: string[];
  mode: "cdp";
  port: number;
  homeDir: string;
};

test("desktop workbench core workflow with screenshot trace", async ({}, testInfo) => {
  test.skip(!(await commandSucceeds("git", ["--version"])), "git is required for diff drawer coverage");

  await resetTraceDir();
  await assertBuiltAppExists();

  const screenshots: ScreenshotStep[] = [];
  let projectRoot = "";
  let secondProjectRoot = "";
  let launch: LaunchResult | null = null;

  const capture = async (page: Page, name: string): Promise<void> => {
    const fileName = `${String(screenshots.length).padStart(2, "0")}-${name}.png`;
    const absolutePath = path.join(traceDir, fileName);
    await page.screenshot({ path: absolutePath, fullPage: true });
    screenshots.push({
      name,
      path: path.relative(repoRoot, absolutePath)
    });
  };

  try {
    await writeMockClaudeCli(mockClaudePath, mockClaudeLogPath);
    projectRoot = await createTemporaryProject();
    secondProjectRoot = await createTemporaryProject(
      path.join(traceDir, "sample-project-alt"),
      "gui-fixture-alt"
    );
    launch = await launchBuiltAppOverCdp(testInfo);
    const { page } = launch;

    await page.waitForLoadState("domcontentloaded");
    await expect(page).toHaveTitle("Claude Code Workbench");
    await capture(page, "app-loaded");
    await assertWorkbenchApiAvailable(page, launch.logs, capture);

    const projectName = path.basename(projectRoot);
    await page.evaluate(async (fixturePath) => {
      await window.workbench.projects.addPath(fixturePath);
    }, projectRoot);
    await page.reload({ waitUntil: "domcontentloaded" });
    await assertWorkbenchApiAvailable(page, launch.logs, capture);

    await expect(page.locator(".project-list .project-item").filter({ hasText: projectName }).first()).toBeVisible();
    await expect(page.locator(".workspace-header")).toContainText(projectName);
    await capture(page, "project-added");

    await page.evaluate(
      async ({ fixturePath, title }) => {
        await window.workbench.claude.startSession(fixturePath, title);
      },
      { fixturePath: projectRoot, title: "First project thread" }
    );
    await page.reload({ waitUntil: "domcontentloaded" });
    await assertWorkbenchApiAvailable(page, launch.logs, capture);
    await expect(page.getByTestId("session-list")).toContainText("First project thread");
    await page.evaluate(async (fixturePath) => {
      await window.workbench.projects.addPath(fixturePath);
    }, secondProjectRoot);
    await page.reload({ waitUntil: "domcontentloaded" });
    await assertWorkbenchApiAvailable(page, launch.logs, capture);
    const secondProjectName = path.basename(secondProjectRoot);
    await expect(page.locator(".workspace-header")).toContainText(secondProjectName);
    await expect(page.getByTestId("session-list")).not.toContainText("First project thread");
    await capture(page, "project-switch-isolated");
    await page.locator(".project-list .project-item").nth(1).click({ timeout: 5_000 });
    await expect(page.locator(".workspace-header")).toContainText(projectName);
    await expect(page.getByTestId("session-list")).toContainText("First project thread");

    await page
      .getByTestId("session-item")
      .filter({ hasText: "First project thread" })
      .getByTestId("session-rename")
      .click();
    await expect(page.getByTestId("session-rename-modal")).toBeVisible();
    await page.getByLabel("Thread name").fill("   ");
    await page.getByRole("button", { name: /Apply/ }).click();
    await expect(page.getByTestId("session-rename-modal")).toBeVisible();
    await expect(page.locator(".error-banner")).toContainText("Thread name is required.");
    await page.getByLabel("Thread name").fill("Renamed first thread");
    await page.getByRole("button", { name: /Apply/ }).click();
    await expect(page.getByTestId("session-rename-modal")).toHaveCount(0);
    await expect(page.getByTestId("session-list")).toContainText("Renamed first thread");
    await expect(page.getByTestId("session-list")).not.toContainText("First project thread");

    await page.getByTestId(`project-item-${secondProjectName}`).click();
    await expect(page.locator(".workspace-header")).toContainText(secondProjectName);
    await expect(page.getByTestId("session-list")).not.toContainText("Renamed first thread");
    await page.getByTestId(`project-item-${projectName}`).click();
    await expect(page.locator(".workspace-header")).toContainText(projectName);
    await expect(page.getByTestId("session-list")).toContainText("Renamed first thread");
    await page.reload({ waitUntil: "domcontentloaded" });
    await assertWorkbenchApiAvailable(page, launch.logs, capture);
    await page.getByTestId(`project-item-${projectName}`).click();
    await expect(page.getByTestId("session-list")).toContainText("Renamed first thread");
    await capture(page, "thread-renamed");

    await page.evaluate(async (claudePath) => {
      await window.workbench.settings.update({
        claudePath,
        claudeMode: "cli"
      });
    }, mockClaudePath);
    await expect(page.getByTestId("terminal-session-item")).toBeVisible();
    await page.getByTestId("terminal-session-item").click();
    await expect(page.getByTestId("terminal-tab")).toHaveClass(/active/);
    await capture(page, "session-switch-terminal");
    await page
      .getByTestId("session-item")
      .filter({ hasText: "Renamed first thread" })
      .first()
      .locator(".session-select")
      .click();
    await capture(page, "session-switch-claude");
    await page.getByTestId("composer-input").fill("pause fixture");
    await page.getByTestId("send-button").click();
    await expect(page.getByTestId("pause-button")).toBeVisible({ timeout: 5_000 });
    await expect(page.getByTestId("transcript")).toContainText("started pause fixture", { timeout: 5_000 });
    await page.getByTestId("pause-button").click();
    await expect(page.getByTestId("continue-button")).toBeVisible({ timeout: 10_000 });
    await expect(page.getByTestId("session-list")).toContainText("paused");
    await capture(page, "claude-paused");
    await page.getByTestId("composer-input").fill("resume fixture");
    await expect(page.getByTestId("continue-button")).toBeEnabled();
    await page.getByTestId("continue-button").click();
    await expect(page.getByTestId("transcript")).toContainText("resumed resume fixture", { timeout: 10_000 });
    await expect.poll(() => readFile(mockClaudeLogPath, "utf8")).toContain('"resume":"mock-provider-session"');
    await capture(page, "claude-continued");

    await page.getByTitle("New folder").click();
    await expect(page.getByTestId("file-action-modal")).toContainText("New folder");
    await page.getByLabel("Folder path").fill("notes");
    await page.getByRole("button", { name: /Apply/ }).click();
    await expect(page.locator('.tree-item.directory[title="notes"]')).toBeVisible();
    await capture(page, "file-folder-created");

    await page.getByTitle("New file").click();
    await expect(page.getByTestId("file-action-modal")).toContainText("New file");
    await page.getByLabel("File path").fill("notes/plan.ts");
    await page.getByRole("button", { name: /Apply/ }).click();
    await expect(page.locator('.tree-item.file[title="notes/plan.ts"]')).toBeVisible();
    await expect(page.locator(".editor-toolbar")).toContainText("notes/plan.ts");
    await expect.poll(() => readFile(path.join(projectRoot, "notes", "plan.ts"), "utf8")).toBe("");
    await waitForEditorReady(page, launch.logs, capture);
    await capture(page, "file-created");

    await page.getByTitle("Rename active file").click();
    await expect(page.getByTestId("file-action-modal")).toContainText("Rename file");
    await page.getByLabel("New path").fill("notes/plan-renamed.ts");
    await page.getByRole("button", { name: /Apply/ }).click();
    await expect(page.locator(".editor-toolbar")).toContainText("notes/plan-renamed.ts");
    await expect(page.locator('.tree-item.file[title="notes/plan-renamed.ts"]')).toBeVisible();
    await expect(page.locator('.tree-item.file[title="notes/plan.ts"]')).toHaveCount(0);
    await expect.poll(() => pathExists(path.join(projectRoot, "notes", "plan-renamed.ts"))).toBe(true);
    await capture(page, "file-renamed");

    page.once("dialog", async (dialog) => {
      expect(dialog.type()).toBe("confirm");
      expect(dialog.message()).toContain("Delete notes/plan-renamed.ts");
      await dialog.accept();
    });
    await page.getByTitle("Delete active file").click();
    await expect(page.locator('.tree-item.file[title="notes/plan-renamed.ts"]')).toHaveCount(0);
    await expect(page.locator(".file-tab").filter({ hasText: "plan-renamed.ts" })).toHaveCount(0);
    await expect.poll(() => pathExists(path.join(projectRoot, "notes", "plan-renamed.ts"))).toBe(false);
    await capture(page, "file-deleted");

    await page.getByPlaceholder("Search files").fill("readme");
    await expect(page.locator('.tree-item.file[title="README.md"]')).toBeVisible();
    await expect(page.locator('.tree-item.file[title="asset.bin"]')).toHaveCount(0);
    await capture(page, "file-search-filtered");
    await page.getByPlaceholder("Search files").fill("");

    await page.keyboard.press("ControlOrMeta+P");
    await expect(page.getByTestId("quick-open-modal")).toBeVisible();
    await page.getByPlaceholder("Open file").fill("package");
    await expect(page.locator(".quick-open-item").filter({ hasText: "package.json" })).toBeVisible();
    await capture(page, "quick-open-palette");
    await page.keyboard.press("Enter");
    await expect(page.locator(".editor-toolbar")).toContainText("package.json");
    await waitForEditorReady(page, launch.logs, capture);
    await capture(page, "quick-open-opened");

    await page.locator('.tree-item.file[title="README.md"]').click();
    await expect(page.locator(".markdown-preview")).toContainText("GUI Fixture");
    await capture(page, "markdown-preview");

    await page.locator('.tree-item.file[title="asset.bin"]').click();
    await expect(page.locator(".file-state-panel")).toContainText("Binary file");
    await expect(page.locator(".file-state-panel").getByRole("button", { name: /Open externally/ })).toBeVisible();
    await capture(page, "binary-fallback");

    await page.locator('.tree-item.file[title="src/index.ts"]').click();
    await expect(page.locator(".editor-toolbar")).toContainText("src/index.ts");
    const updatedSource = [
      'export const greeting = "hello from Playwright";',
      "",
      "export const guiAcceptanceSaved = true;",
      ""
    ].join("\n");

    await waitForEditorReady(page, launch.logs, capture);
    await capture(page, "file-open");
    await page.getByRole("textbox", { name: "Editor content" }).first().click({
      force: true,
      timeout: 5_000
    });
    await page.keyboard.press("ControlOrMeta+A");
    await page.keyboard.insertText("export const unsavedDraft = true;\n");

    const saveButton = page.getByTitle("Save");
    await expect(saveButton).toBeEnabled();
    await capture(page, "editor-dirty");
    const externalSource = [
      'export const greeting = "hello from external edit";',
      "",
      "export const externalReloaded = true;",
      ""
    ].join("\n");
    await writeFile(path.join(projectRoot, "src", "index.ts"), externalSource, "utf8");
    const reloadButton = page.getByTitle("Reload changed file from disk");
    await expect(reloadButton).toBeVisible({ timeout: 10_000 });
    await capture(page, "external-change-warning");
    await saveButton.click();
    await expect(page.locator(".error-banner")).toContainText("changed on disk");
    await expect(reloadButton).toBeVisible();
    await capture(page, "save-conflict-protected");
    await reloadButton.click();
    await expect(saveButton).toBeDisabled();
    await expect(page.locator(".monaco-editor")).toContainText("externalReloaded");
    await capture(page, "external-change-reloaded");

    await page.getByRole("textbox", { name: "Editor content" }).first().click({
      force: true,
      timeout: 5_000
    });
    await page.keyboard.press("ControlOrMeta+A");
    await page.keyboard.insertText(updatedSource);
    await expect(saveButton).toBeEnabled();
    await page.keyboard.press("ControlOrMeta+S");
    await expect(saveButton).toBeDisabled();
    await expect
      .poll(() => readFile(path.join(projectRoot, "src", "index.ts"), "utf8"))
      .toBe(updatedSource);
    await capture(page, "keyboard-save");

    await expect
      .poll(() => readFile(path.join(projectRoot, "src", "index.ts"), "utf8"))
      .toBe(updatedSource);

    const scratchPath = path.join(projectRoot, "scratch.txt");
    await writeFile(scratchPath, "scratch file to discard\n", "utf8");
    await page.locator(".file-browser").getByTitle("Refresh").click();
    await page.locator('.tree-item.file[title="scratch.txt"]').click();
    await expect(page.locator(".editor-toolbar")).toContainText("scratch.txt");

    await page.getByRole("button", { name: /Diff/ }).click();
    const diffEntry = page.locator("details").filter({ hasText: "src/index.ts" });
    await expect(diffEntry).toContainText("guiAcceptanceSaved");
    await expect(page.locator("details").filter({ hasText: "scratch.txt" })).toBeVisible();
    await capture(page, "diff-drawer");
    await diffEntry.getByTitle("Open diff file").click();
    await expect(page.locator(".editor-toolbar")).toContainText("src/index.ts");
    await capture(page, "diff-open-file");
    page.once("dialog", async (dialog) => {
      expect(dialog.message()).toContain("Discard all visible file changes");
      await dialog.accept();
    });
    await page.getByRole("button", { name: /Reject Git/ }).click();
    await expect(page.getByTestId("diff-list")).toContainText("No pending reviews.");
    await expect
      .poll(() => readFile(path.join(projectRoot, "src", "index.ts"), "utf8"))
      .toBe(['export const greeting = "hello from fixture";', ""].join("\n"));
    await expect.poll(() => pathExists(scratchPath)).toBe(false);
    await expect(page.locator(".file-tab").filter({ hasText: "scratch.txt" })).toHaveCount(0);
    await capture(page, "reject-reverted");

    const checkpointBeforeSource = ['export const greeting = "hello from fixture";', ""].join("\n");
    const checkpointAfterSource = [
      'export const greeting = "hello from fixture";',
      "",
      "export const checkpointEdited = true;",
      ""
    ].join("\n");
    const checkpoint = await page.evaluate(async (fixturePath) => {
      return window.workbench.checkpoints.create(fixturePath, "Manual checkpoint fixture");
    }, projectRoot);
    await writeFile(path.join(projectRoot, "src", "index.ts"), checkpointAfterSource, "utf8");
    await page.evaluate(async (checkpointId) => {
      await window.workbench.checkpoints.finalize(checkpointId);
    }, checkpoint.id);
    await page.locator(".file-browser").getByTitle("Refresh").click();
    await page.getByRole("button", { name: /Diff/ }).click();
    await expect(page.getByTestId("checkpoint-review-section")).toContainText("Manual checkpoint fixture");
    await expect(page.getByTestId("checkpoint-review-section")).toContainText("src/index.ts");
    await expect(page.getByTestId("checkpoint-review-section")).toContainText("checkpointEdited");
    await capture(page, "checkpoint-drawer");
    page.once("dialog", async (dialog) => {
      expect(dialog.message()).toContain("Reject checkpoint changes in src/index.ts");
      await dialog.accept();
    });
    await page.getByTitle("Reject checkpoint file").click();
    await expect(page.getByTestId("diff-list")).toContainText("No pending reviews.");
    await expect.poll(() => readFile(path.join(projectRoot, "src", "index.ts"), "utf8")).toBe(checkpointBeforeSource);
    await capture(page, "checkpoint-rejected");

    const acceptedCheckpointAfterSource = [
      'export const greeting = "hello from fixture";',
      "",
      "export const checkpointAccepted = true;",
      ""
    ].join("\n");
    const acceptedCheckpoint = await page.evaluate(async (fixturePath) => {
      return window.workbench.checkpoints.create(fixturePath, "Accept checkpoint fixture");
    }, projectRoot);
    await writeFile(path.join(projectRoot, "src", "index.ts"), acceptedCheckpointAfterSource, "utf8");
    await page.evaluate(async (checkpointId) => {
      await window.workbench.checkpoints.finalize(checkpointId);
    }, acceptedCheckpoint.id);
    await page.locator(".file-browser").getByTitle("Refresh").click();
    await page.getByRole("button", { name: /Diff/ }).click();
    await expect(page.getByTestId("checkpoint-review-section")).toContainText("Accept checkpoint fixture");
    await expect(page.getByTestId("checkpoint-review-section")).toContainText("checkpointAccepted");
    await expect(page.getByTestId("diff-list")).not.toContainText("Git working tree");
    await capture(page, "checkpoint-accept-drawer");
    await page.getByTitle("Accept checkpoint file").click();
    await expect(page.getByTestId("diff-list")).toContainText("No pending reviews.");
    await expect.poll(() => readFile(path.join(projectRoot, "src", "index.ts"), "utf8")).toBe(acceptedCheckpointAfterSource);
    await capture(page, "checkpoint-accepted");

    await page.keyboard.press("ControlOrMeta+,");
    await expect(page.getByRole("heading", { name: "Settings" })).toBeVisible();
    await page.getByLabel("Bridge mode").selectOption("cli");
    await expect(page.getByLabel("Bridge mode")).toHaveValue("cli");
    await expect(page.locator(".health-card strong")).toContainText("cli");
    await expect(page.getByTestId("app-log-card")).toContainText("App logs");
    await expect(page.getByTestId("app-log-card")).toContainText(logPath);
    await capture(page, "settings-modal");
    await page.getByTitle("Copy diagnostics").click();
    await expect(page.getByTestId("app-log-card")).toContainText("Diagnostics copied");
    await capture(page, "diagnostics-copied");
    await page.getByTitle("Clear logs").click();
    await expect(page.getByTestId("app-log-card")).toContainText("Application log cleared");
    await capture(page, "logs-cleared");
    await page
      .getByTestId("settings-modal")
      .getByRole("button", { name: /Done/ })
      .click({ timeout: 5_000 });
    await expect(page.getByRole("heading", { name: "Settings" })).toBeHidden();

    await exerciseTerminalIfPossible(page, capture, testInfo, secondProjectRoot);

  } finally {
    await writeTraceSummary({
      launch,
      projectRoot,
      screenshots
    });
    await launch?.close();
  }
});

async function resetTraceDir(): Promise<void> {
  await rm(traceDir, { recursive: true, force: true });
  await mkdir(traceDir, { recursive: true });
}

async function assertBuiltAppExists(): Promise<void> {
  const mainPath = path.join(repoRoot, "out", "main", "index.js");
  const rendererPath = path.join(repoRoot, "out", "renderer", "index.html");
  const missing = [];
  if (!(await pathExists(mainPath))) missing.push(path.relative(repoRoot, mainPath));
  if (!(await pathExists(rendererPath))) missing.push(path.relative(repoRoot, rendererPath));
  expect(missing, `Run npm run build before launching the built Electron app. Missing: ${missing.join(", ")}`).toEqual([]);
}

async function assertWorkbenchApiAvailable(
  page: Page,
  logs: string[],
  capture: (page: Page, name: string) => Promise<void>
): Promise<void> {
  const apiState = await page.evaluate(() => ({
    workbenchType: typeof window.workbench,
    hasProjectsAddPath: Boolean(window.workbench?.projects?.addPath),
    hasCheckpointApi: Boolean(
      typeof window.workbench?.checkpoints?.list === "function" &&
        typeof window.workbench.checkpoints.create === "function" &&
        typeof window.workbench.checkpoints.finalize === "function" &&
        typeof window.workbench.checkpoints.accept === "function" &&
        typeof window.workbench.checkpoints.reject === "function"
    ),
    hasLogsApi: Boolean(
      typeof window.workbench?.logs?.read === "function" &&
        typeof window.workbench.logs.reveal === "function" &&
        typeof window.workbench.logs.clear === "function"
    ),
    hasExternalOpenApi: typeof window.workbench?.files?.openExternal === "function",
    hasClaudeRenameApi: typeof window.workbench?.claude?.renameSession === "function",
    hasFileMutationApi: Boolean(
      typeof window.workbench?.files?.createFile === "function" &&
        typeof window.workbench.files.createDirectory === "function" &&
        typeof window.workbench.files.rename === "function" &&
        typeof window.workbench.files.delete === "function"
    ),
    topLevelKeys: window.workbench ? Object.keys(window.workbench) : []
  }));

  if (
    apiState.hasProjectsAddPath &&
    apiState.hasCheckpointApi &&
    apiState.hasLogsApi &&
    apiState.hasExternalOpenApi &&
    apiState.hasClaudeRenameApi &&
    apiState.hasFileMutationApi
  ) {
    return;
  }

  await capture(page, "missing-workbench-api");
  const expectedPreload = path.join(repoRoot, "out", "preload", "index.js");
  const alternatePreload = path.join(repoRoot, "out", "preload", "index.mjs");
  const expectedExists = await pathExists(expectedPreload);
  const alternateExists = await pathExists(alternatePreload);
  throw new Error(
    [
      "window.workbench.projects.addPath is not available in the built renderer.",
      `Detected window.workbench type: ${apiState.workbenchType}.`,
      `Projects API available: ${apiState.hasProjectsAddPath}.`,
      `Checkpoint API available: ${apiState.hasCheckpointApi}.`,
      `Logs API available: ${apiState.hasLogsApi}.`,
      `External open API available: ${apiState.hasExternalOpenApi}.`,
      `File mutation API available: ${apiState.hasFileMutationApi}.`,
      `Expected preload path exists: ${expectedExists} (${path.relative(repoRoot, expectedPreload)}).`,
      `Alternate preload path exists: ${alternateExists} (${path.relative(repoRoot, alternatePreload)}).`,
      "The acceptance flow cannot add a temporary project until the preload exposes window.workbench.",
      "Recent Electron logs:",
      ...logs.slice(-12)
    ].join("\n")
  );
}

async function waitForEditorReady(
  page: Page,
  logs: string[],
  capture: (page: Page, name: string) => Promise<void>
): Promise<void> {
  try {
    await expect(page.locator(".monaco-editor")).toBeVisible({ timeout: 60_000 });
  } catch (error) {
    await capture(page, "editor-unavailable");
    const editorSurfaceText = await page.locator(".editor-surface").innerText().catch(() => "");
    throw new Error(
      [
        "The file opened, but the built editor did not mount a Monaco editor.",
        `Editor surface text: ${editorSurfaceText || "[empty]"}.`,
        "The GUI save/diff workflow cannot be completed until the built editor leaves its loading state.",
        "Recent Electron logs:",
        ...logs.slice(-20),
        `Original error: ${String(error)}`
      ].join("\n")
    );
  }
}

async function writeMockClaudeCli(scriptPath: string, cliLogPath: string): Promise<void> {
  const source = `#!/usr/bin/env node
import { appendFileSync } from "node:fs";

const logPath = ${JSON.stringify(cliLogPath)};
const args = process.argv.slice(2);
const resumeIndex = args.indexOf("--resume");
const resume = resumeIndex >= 0 ? args[resumeIndex + 1] : null;
let prompt = "";

const appendLog = (payload) => {
  appendFileSync(logPath, JSON.stringify({ ...payload, at: Date.now() }) + "\\n");
};

process.on("SIGTERM", () => {
  appendLog({ event: "signal", signal: "SIGTERM" });
});

process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  prompt += chunk;
});
process.stdin.on("end", () => {
  appendLog({ event: "start", args, resume, prompt });
  const providerSessionId = resume || "mock-provider-session";
  const text = resume ? \`resumed \${prompt.trim()}\` : \`started \${prompt.trim()}\`;
  console.log(JSON.stringify({
    type: "assistant",
    session_id: providerSessionId,
    message: {
      role: "assistant",
      content: [{ type: "text", text }]
    }
  }));
  if (prompt.includes("pause fixture")) {
    setInterval(() => undefined, 1_000);
    return;
  }
  appendLog({ event: "exit", resume });
});
`;

  await writeFile(scriptPath, source, "utf8");
  await chmod(scriptPath, 0o755);
}

async function createTemporaryProject(
  projectRoot = sampleProjectRoot,
  packageName = "gui-fixture"
): Promise<string> {
  await mkdir(path.join(projectRoot, "src"), { recursive: true });
  await writeFile(
    path.join(projectRoot, "README.md"),
    ["# GUI Fixture", "", `Project package: ${packageName}.`, ""].join("\n"),
    "utf8"
  );
  await writeFile(path.join(projectRoot, "asset.bin"), Buffer.from([0, 1, 2, 3, 0, 255]));
  await writeFile(
    path.join(projectRoot, "src", "index.ts"),
    ['export const greeting = "hello from fixture";', ""].join("\n"),
    "utf8"
  );
  await writeFile(
    path.join(projectRoot, "package.json"),
    `${JSON.stringify({ name: packageName, version: "0.0.0", type: "module" }, null, 2)}\n`,
    "utf8"
  );

  await execFile("git", ["init"], { cwd: projectRoot });
  await execFile("git", ["checkout", "-B", "main"], { cwd: projectRoot });
  await execFile("git", ["config", "user.email", "gui-acceptance@example.test"], {
    cwd: projectRoot
  });
  await execFile("git", ["config", "user.name", "GUI Acceptance"], { cwd: projectRoot });
  await execFile("git", ["add", "."], { cwd: projectRoot });
  await execFile("git", ["commit", "-m", "Initial GUI fixture"], { cwd: projectRoot });

  return projectRoot;
}

async function launchBuiltAppOverCdp(testInfo: TestInfo): Promise<LaunchResult> {
  const port = await reserveLocalPort();
  const homeDir = await mkdtemp(path.join(os.tmpdir(), "ccw-gui-home-"));
  const userDataDir = path.join(homeDir, "chromium-profile");
  const electronPath = resolveElectronExecutable();
  const logs: string[] = [];
  const child = spawn(
    electronPath,
    [
      "--remote-debugging-address=127.0.0.1",
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${userDataDir}`,
      repoRoot
    ],
    {
      cwd: repoRoot,
      env: {
        ...process.env,
        CCW_STORE_PATH: storePath,
        CCW_CHECKPOINT_STORE_PATH: checkpointStorePath,
        CCW_LOG_PATH: logPath,
        CI: "1",
        ELECTRON_ENABLE_LOGGING: "1",
        HOME: homeDir,
        SHELL: "/bin/sh"
      },
      stdio: ["ignore", "pipe", "pipe"]
    }
  );

  collectProcessOutput(child, logs);

  let browser: Browser | null = null;
  try {
    await waitForCdpEndpoint(port, child, logs);
    browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
    const context = browser.contexts()[0] ?? (await browser.newContext());
    const page = context.pages()[0] ?? (await context.waitForEvent("page"));

    return {
      page,
      close: async () => {
        await Promise.race([browser?.close().catch(() => undefined), delay(2_000)]);
        await terminateProcess(child);
        await rm(homeDir, { recursive: true, force: true });
      },
      logs,
      mode: "cdp",
      port,
      homeDir
    };
  } catch (error) {
    await browser?.close().catch(() => undefined);
    await terminateProcess(child);
    await rm(homeDir, { recursive: true, force: true });
    testInfo.attach("electron-launch.log", {
      body: logs.join("\n"),
      contentType: "text/plain"
    });
    throw error;
  }
}

async function exerciseTerminalIfPossible(
  page: Page,
  capture: (page: Page, name: string) => Promise<void>,
  testInfo: TestInfo,
  secondProjectRoot?: string
): Promise<void> {
  try {
    const terminalHost = page.getByTestId("terminal-host");
    await page.getByTestId("terminal-tab").click({ timeout: 5_000 });
    await expect(terminalHost).toBeVisible({ timeout: 5_000 });
    await expect(page.locator(".xterm")).toBeVisible({ timeout: 10_000 });
    await page.getByRole("textbox", { name: "Terminal input" }).focus();
    await page.keyboard.type("echo CCW_TERMINAL_OK");
    await page.keyboard.press("Enter");
    await expect(terminalHost).toContainText("CCW_TERMINAL_OK", { timeout: 10_000 });
    await capture(page, "terminal-command");
    await page.getByTitle("Expand drawer").click();
    await expect(page.getByTestId("app-shell")).toHaveClass(/drawer-tall/);
    await expect(terminalHost).toContainText("CCW_TERMINAL_OK", { timeout: 5_000 });
    await capture(page, "terminal-expanded");
    await page.getByTitle("Clear terminal").click();
    await expect(terminalHost).not.toContainText("CCW_TERMINAL_OK", { timeout: 5_000 });
    await capture(page, "terminal-cleared");
    await page.getByTitle("Hide drawer").click();
    await expect(page.getByTestId("app-shell")).toHaveClass(/drawer-collapsed/);
    await capture(page, "terminal-collapsed");
    await page.keyboard.press("ControlOrMeta+J");
    await expect(page.getByTestId("app-shell")).not.toHaveClass(/drawer-collapsed/);
    await expect(terminalHost).toBeVisible({ timeout: 5_000 });
    await page.getByTitle("Restart terminal").click();
    await expect(page.locator(".xterm")).toBeVisible({ timeout: 10_000 });
    await page.getByRole("textbox", { name: "Terminal input" }).focus();
    await page.keyboard.type("echo CCW_TERMINAL_RESTARTED");
    await page.keyboard.press("Enter");
    await expect(terminalHost).toContainText("CCW_TERMINAL_RESTARTED", { timeout: 10_000 });
    await capture(page, "terminal-restarted");
    if (secondProjectRoot) {
      const secondProjectName = path.basename(secondProjectRoot);
      await page.locator(".project-list .project-item").nth(0).click({ timeout: 5_000 });
      await expect(page.locator(".workspace-header")).toContainText(secondProjectName);
      await page.getByTestId("terminal-tab").click();
      await expect(terminalHost).toBeVisible({ timeout: 5_000 });
      await expect(page.locator(".xterm")).toBeVisible({ timeout: 10_000 });
      await page.getByRole("textbox", { name: "Terminal input" }).focus();
      await page.keyboard.type("pwd");
      await page.keyboard.press("Enter");
      await expect(terminalHost).toContainText(secondProjectRoot, { timeout: 10_000 });
      await capture(page, "terminal-project-switch");
    }
  } catch (error) {
    testInfo.annotations.push({
      type: "terminal",
      description: `Terminal tab was not exercised: ${String(error)}`
    });
    await capture(page, "terminal-unavailable");
    throw error;
  }
}

async function writeTraceSummary(data: {
  launch: LaunchResult | null;
  projectRoot: string;
  screenshots: ScreenshotStep[];
}): Promise<void> {
  await mkdir(traceDir, { recursive: true });
  await writeFile(
    path.join(traceDir, "trace-summary.json"),
    `${JSON.stringify(
      {
        appRoot: repoRoot,
        launchMode: data.launch?.mode ?? null,
        cdpPort: data.launch?.port ?? null,
        isolatedHomeDir: data.launch?.homeDir ?? null,
        sampleProjectPreservedForInspection: true,
        traceDir,
        storePath,
        checkpointStorePath,
        logPath,
        projectRoot: data.projectRoot || null,
        screenshots: data.screenshots
      },
      null,
      2
    )}\n`,
    "utf8"
  );

  const markdown = [
    "# GUI Trace",
    "",
    `Generated: ${new Date().toISOString()}`,
    `App root: ${repoRoot}`,
    `Sample project: ${data.projectRoot || "not created"}`,
    `Store path: ${storePath}`,
    `Checkpoint store path: ${checkpointStorePath}`,
    `Log path: ${logPath}`,
    "",
    ...data.screenshots.flatMap((screenshot, index) => [
      `## ${index + 1}. ${screenshot.name}`,
      "",
      `Action: ${traceStepDescriptions[screenshot.name]?.action ?? "Captured GUI state."}`,
      "",
      `Assertion: ${traceStepDescriptions[screenshot.name]?.assertion ?? "Screenshot captured for manual inspection."}`,
      "",
      `Screenshot: ${screenshot.path}`,
      ""
    ])
  ];
  await writeFile(path.join(traceDir, "TRACE.md"), `${markdown.join("\n")}\n`, "utf8");
}

async function commandSucceeds(command: string, args: string[]): Promise<boolean> {
  try {
    await execFile(command, args);
    return true;
  } catch {
    return false;
  }
}

async function pathExists(filePath: string): Promise<boolean> {
  try {
    await stat(filePath);
    return true;
  } catch {
    return false;
  }
}

function resolveElectronExecutable(): string {
  const electronPath = nodeRequire("electron") as unknown;
  if (typeof electronPath === "string" && electronPath.length > 0) {
    return electronPath;
  }
  throw new Error("Could not resolve the Electron executable from the electron package.");
}

async function reserveLocalPort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Could not reserve a local CDP port.");
  }
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
  return address.port;
}

async function waitForCdpEndpoint(
  port: number,
  child: ElectronChildProcess,
  logs: string[]
): Promise<void> {
  const startedAt = Date.now();
  while (Date.now() - startedAt < 15_000) {
    if (child.exitCode !== null) {
      throw new Error(`Electron exited before CDP became available.\n${logs.join("\n")}`);
    }
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json/version`);
      if (response.ok) {
        return;
      }
    } catch {
      // Retry until Electron opens the remote debugging endpoint.
    }
    await delay(100);
  }
  throw new Error(`Timed out waiting for Electron CDP on port ${port}.\n${logs.join("\n")}`);
}

function collectProcessOutput(child: ElectronChildProcess, logs: string[]): void {
  const collect = (source: "stdout" | "stderr", chunk: Buffer): void => {
    const text = chunk.toString("utf8").trim();
    if (!text) return;
    for (const line of text.split(/\r?\n/)) {
      logs.push(`[${source}] ${line}`);
    }
  };

  child.stdout.on("data", (chunk: Buffer) => collect("stdout", chunk));
  child.stderr.on("data", (chunk: Buffer) => collect("stderr", chunk));
}

async function terminateProcess(child: ElectronChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return;
  }
  child.kill();
  const exited = once(child, "exit").then(() => true);
  const timedOut = delay(2_000).then(() => false);
  if (!(await Promise.race([exited, timedOut]))) {
    child.kill("SIGKILL");
    await Promise.race([once(child, "exit"), delay(1_000)]);
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}
