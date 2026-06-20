import { app, dialog, ipcMain as defaultIpcMain, type IpcMain } from "electron";
import { execFile } from "node:child_process";
import { mkdir, readFile, realpath, rename, stat, writeFile } from "node:fs/promises";
import { constants as fsConstants } from "node:fs";
import { access } from "node:fs/promises";
import crypto from "node:crypto";
import os from "node:os";
import path from "node:path";
import { ipcChannels } from "../../shared/ipc";
import { redactText } from "./claude/redaction";
import type {
  BridgeHealth,
  ClaudeSession,
  ProjectRecord,
  TranscriptItem,
  WorkbenchSettings
} from "../../shared/types";

const STORE_VERSION = 1;

const DEFAULT_SETTINGS: WorkbenchSettings = {
  claudePath: "claude",
  claudeMode: "auto",
  permissionMode: "default",
  theme: "dark"
};

type StoreData = {
  version: number;
  projects: ProjectRecord[];
  settings: WorkbenchSettings;
  claudeSessions: ClaudeSession[];
  transcripts: Record<string, TranscriptItem[]>;
};

export type ProjectStoreOptions = {
  filePath?: string;
};

export class ProjectStore {
  readonly claudePath?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly mode?: WorkbenchSettings["claudeMode"];
  private readonly filePath: string;
  private writeQueue: Promise<void> = Promise.resolve();

  constructor(options: ProjectStoreOptions = {}) {
    this.filePath = options.filePath ?? defaultStorePath();
  }

  async listProjects(): Promise<ProjectRecord[]> {
    const data = await this.readStore();
    return [...data.projects].sort((left, right) => right.lastOpenedAt - left.lastOpenedAt);
  }

  async addProjectPath(projectPath: string): Promise<ProjectRecord> {
    const canonicalPath = await canonicalDirectory(projectPath);
    const project: ProjectRecord = {
      id: projectIdForPath(canonicalPath),
      name: path.basename(canonicalPath) || canonicalPath,
      path: canonicalPath,
      lastOpenedAt: Date.now()
    };

    await this.updateStore((data) => {
      data.projects = [project, ...data.projects.filter((existing) => existing.id !== project.id && existing.path !== canonicalPath)];
    });

    return project;
  }

  async addProject(projectPath: string): Promise<ProjectRecord> {
    return this.addProjectPath(projectPath);
  }

  async removeProject(projectId: string): Promise<ProjectRecord[]> {
    await this.updateStore((data) => {
      data.projects = data.projects.filter((project) => project.id !== projectId);
    });
    return this.listProjects();
  }

  async getSettings(): Promise<WorkbenchSettings> {
    const data = await this.readStore();
    return { ...data.settings };
  }

  async updateSettings(patch: Partial<WorkbenchSettings>): Promise<WorkbenchSettings> {
    await this.updateStore((data) => {
      data.settings = sanitizeSettings({
        ...data.settings,
        ...patch
      });
    });
    return this.getSettings();
  }

  async listClaudeSessions(projectPath: string): Promise<ClaudeSession[]> {
    const canonicalProjectPath = path.resolve(projectPath);
    const data = await this.readStore();
    return data.claudeSessions
      .filter((session) => path.resolve(session.projectPath) === canonicalProjectPath)
      .sort((left, right) => right.updatedAt - left.updatedAt);
  }

  async getClaudeSession(sessionId: string): Promise<ClaudeSession | undefined> {
    const data = await this.readStore();
    return data.claudeSessions.find((session) => session.id === sessionId);
  }

  async renameClaudeSession(sessionId: string, title: string): Promise<ClaudeSession> {
    const cleanTitle = requireClaudeSessionTitle(title);
    let renamedSession: ClaudeSession | undefined;

    await this.updateStore((data) => {
      const existing = data.claudeSessions.find((session) => session.id === sessionId);
      if (!existing) {
        throw new Error(`Unknown Claude session: ${sessionId}`);
      }

      renamedSession = normalizeClaudeSession({
        ...existing,
        title: cleanTitle,
        updatedAt: Date.now()
      });
      data.claudeSessions = [
        renamedSession,
        ...data.claudeSessions.filter((session) => session.id !== sessionId)
      ];
    });

    if (!renamedSession) {
      throw new Error(`Unknown Claude session: ${sessionId}`);
    }

    return renamedSession;
  }

  async upsertClaudeSession(session: ClaudeSession): Promise<void> {
    await this.updateStore((data) => {
      const normalized = normalizeClaudeSession(session);
      data.claudeSessions = [
        normalized,
        ...data.claudeSessions.filter((existing) => existing.id !== normalized.id)
      ];
    });
  }

  async appendTranscriptItem(item: TranscriptItem): Promise<void> {
    await this.updateStore((data) => {
      const cleanItem = normalizeTranscriptItem(item);
      const existing = data.transcripts[cleanItem.sessionId] ?? [];
      data.transcripts[cleanItem.sessionId] = [...existing, cleanItem].slice(-1_000);
    });
  }

  async listTranscript(sessionId: string): Promise<TranscriptItem[]> {
    const data = await this.readStore();
    return [...(data.transcripts[sessionId] ?? [])].sort((left, right) => left.at - right.at);
  }

  async diagnoseSettings(): Promise<BridgeHealth> {
    const settings = await this.getSettings();
    const executableFound = await commandLooksAvailable(settings.claudePath);
    const sdkAvailable = await optionalPackageLooksAvailable("@anthropic-ai/claude-agent-sdk");
    const claudeSettings = await readClaudeSettingsHints();
    const resolvedMode = resolveHealthMode(settings.claudeMode, sdkAvailable, executableFound);
    const claudeVersion = executableFound ? await getCommandVersion(settings.claudePath) : undefined;

    return {
      mode: settings.claudeMode,
      resolvedMode,
      claudePath: settings.claudePath,
      claudeVersion,
      sdkAvailable,
      settingsDetected: claudeSettings.settingsDetected,
      baseUrlDetected: Boolean(
        process.env.ANTHROPIC_BASE_URL ||
          process.env.CLAUDE_CODE_BASE_URL ||
          claudeSettings.baseUrlDetected
      ),
      tokenDetected: Boolean(
        process.env.ANTHROPIC_API_KEY ||
          process.env.ANTHROPIC_AUTH_TOKEN ||
          process.env.CLAUDE_CODE_OAUTH_TOKEN ||
          claudeSettings.tokenDetected
      ),
      notes: [
        ...(claudeSettings.settingsDetected ? ["Claude settings file detected."] : []),
        ...(settings.claudeMode === "cli" && sdkAvailable ? ["CLI mode selected; SDK availability is ignored."] : []),
        ...(settings.claudeMode === "sdk" && !sdkAvailable && executableFound ? ["Claude Agent SDK unavailable; CLI fallback is available."] : []),
        ...(sdkAvailable ? [] : ["Claude Agent SDK package was not resolved from the main process."]),
        ...(executableFound ? [] : [`Claude CLI was not found at "${settings.claudePath}".`])
      ]
    };
  }

  private async readStore(): Promise<StoreData> {
    try {
      const raw = await readFile(this.filePath, "utf8");
      return normalizeStore(JSON.parse(raw));
    } catch (error) {
      if (isNotFoundError(error)) {
        const data = createDefaultStore();
        await this.writeStore(data);
        return data;
      }
      throw error;
    }
  }

  private async updateStore(mutator: (data: StoreData) => void): Promise<void> {
    this.writeQueue = this.writeQueue.catch(() => undefined).then(async () => {
      const data = await this.readStore();
      mutator(data);
      await this.writeStore(data);
    });
    return this.writeQueue;
  }

  private async writeStore(data: StoreData): Promise<void> {
    await mkdir(path.dirname(this.filePath), { recursive: true });
    const temporaryPath = `${this.filePath}.${process.pid}.${Date.now()}.${crypto.randomUUID()}.tmp`;
    await writeFile(temporaryPath, `${JSON.stringify(normalizeStore(data), null, 2)}\n`, "utf8");
    await rename(temporaryPath, this.filePath);
  }
}

export function createProjectStore(options: ProjectStoreOptions = {}): ProjectStore {
  return new ProjectStore(options);
}

export function registerProjectStoreHandlers(
  ipcMain: IpcMain = defaultIpcMain,
  store = createProjectStore()
): void {
  ipcMain.handle(ipcChannels.projectsList, () => store.listProjects());

  ipcMain.handle(ipcChannels.projectsAddPath, (_event, args: { path: string; projectPath?: string }) =>
    store.addProjectPath(args.projectPath ?? args.path)
  );

  ipcMain.handle(ipcChannels.projectsRemove, (_event, args: { id: string }) => store.removeProject(args.id));

  ipcMain.handle(ipcChannels.projectsOpenDialog, async () => {
    const result = await dialog.showOpenDialog({
      properties: ["openDirectory", "createDirectory"],
      title: "Open Project"
    });

    if (result.canceled || !result.filePaths[0]) {
      return null;
    }

    return store.addProjectPath(result.filePaths[0]);
  });

  ipcMain.handle(ipcChannels.settingsGet, () => store.getSettings());
  ipcMain.handle(ipcChannels.settingsUpdate, (_event, args: Partial<WorkbenchSettings>) => store.updateSettings(args));
  ipcMain.handle(ipcChannels.settingsDiagnose, () => store.diagnoseSettings());
  ipcMain.handle(ipcChannels.claudeRenameSession, (_event, sessionId: string, title: string) =>
    store.renameClaudeSession(sessionId, title)
  );
}

function defaultStorePath(): string {
  if (process.env.CCW_STORE_PATH) {
    return path.resolve(process.env.CCW_STORE_PATH);
  }

  const basePath = app?.isReady?.() ? app.getPath("userData") : path.join(os.homedir(), ".claude-code-workbench");
  return path.join(basePath, "store.json");
}

async function canonicalDirectory(directoryPath: string): Promise<string> {
  if (!directoryPath || directoryPath.includes("\0")) {
    throw new Error("Project path is required.");
  }

  const canonicalPath = await realpath(path.resolve(directoryPath));
  const directoryStats = await stat(canonicalPath);
  if (!directoryStats.isDirectory()) {
    throw new Error("Project path must be a directory.");
  }
  return canonicalPath;
}

function createDefaultStore(): StoreData {
  return {
    version: STORE_VERSION,
    projects: [],
    settings: { ...DEFAULT_SETTINGS },
    claudeSessions: [],
    transcripts: {}
  };
}

function normalizeStore(value: unknown): StoreData {
  if (!isPlainObject(value)) {
    return createDefaultStore();
  }

  const projects = Array.isArray(value.projects) ? value.projects.map(normalizeProject).filter(isProjectRecord) : [];
  return {
    version: STORE_VERSION,
    projects,
    settings: sanitizeSettings(isPlainObject(value.settings) ? value.settings : {}),
    claudeSessions: Array.isArray(value.claudeSessions)
      ? value.claudeSessions.map(normalizeClaudeSession).filter(isClaudeSession)
      : [],
    transcripts: normalizeTranscripts(value.transcripts)
  };
}

function normalizeProject(value: unknown): ProjectRecord | null {
  if (!isPlainObject(value)) {
    return null;
  }

  const projectPath = typeof value.path === "string" ? value.path : "";
  if (!projectPath) {
    return null;
  }

  return {
    id: typeof value.id === "string" && value.id ? value.id : projectIdForPath(projectPath),
    name: typeof value.name === "string" && value.name ? value.name : path.basename(projectPath),
    path: projectPath,
    lastOpenedAt: typeof value.lastOpenedAt === "number" ? value.lastOpenedAt : 0
  };
}

function isProjectRecord(value: ProjectRecord | null): value is ProjectRecord {
  return value !== null;
}

function normalizeClaudeSession(value: unknown): ClaudeSession {
  const record = isPlainObject(value) ? value : {};
  const now = Date.now();
  const id =
    typeof record.id === "string" && record.id
      ? record.id
      : `session:${crypto.randomUUID()}`;
  const projectPath = typeof record.projectPath === "string" ? path.resolve(record.projectPath) : "";

  return {
    id,
    providerSessionId:
      typeof record.providerSessionId === "string" && record.providerSessionId
        ? record.providerSessionId
        : undefined,
    projectPath,
    title: cleanClaudeSessionTitle(record.title),
    adapter: oneOf(record.adapter, ["sdk", "cli"], "cli"),
    status: oneOf(record.status, ["idle", "running", "paused", "error"], "idle"),
    createdAt: typeof record.createdAt === "number" ? record.createdAt : now,
    updatedAt: typeof record.updatedAt === "number" ? record.updatedAt : now
  };
}

function isClaudeSession(value: ClaudeSession): boolean {
  return Boolean(value.id && value.projectPath);
}

function cleanClaudeSessionTitle(value: unknown, fallback = "Claude session"): string {
  return typeof value === "string" && value.trim() ? value.trim() : fallback;
}

function requireClaudeSessionTitle(value: string): string {
  const title = cleanClaudeSessionTitle(value, "");
  if (!title) {
    throw new Error("Claude session title is required.");
  }
  return title;
}

function normalizeTranscripts(value: unknown): Record<string, TranscriptItem[]> {
  if (!isPlainObject(value)) {
    return {};
  }

  return Object.fromEntries(
    Object.entries(value)
      .filter(([sessionId, items]) => typeof sessionId === "string" && Array.isArray(items))
      .map(([sessionId, items]) => [
        sessionId,
        (items as unknown[]).map(normalizeTranscriptItem).filter((item) => item.sessionId === sessionId)
      ])
  );
}

function normalizeTranscriptItem(value: unknown): TranscriptItem {
  const record = isPlainObject(value) ? value : {};
  const sessionId = typeof record.sessionId === "string" ? record.sessionId : "";
  const at = typeof record.at === "number" ? record.at : Date.now();
  const role = oneOf(record.role, ["user", "assistant", "system", "tool"], "system");
  return {
    id:
      typeof record.id === "string" && record.id
        ? record.id
        : `${sessionId || "session"}-${at}-${crypto.randomUUID()}`,
    type: "message",
    sessionId,
    role,
    text: typeof record.text === "string" ? redactText(record.text) : "",
    at
  };
}

function sanitizeSettings(value: Partial<WorkbenchSettings> | Record<string, unknown>): WorkbenchSettings {
  return {
    claudePath: typeof value.claudePath === "string" && value.claudePath.trim() ? value.claudePath.trim() : DEFAULT_SETTINGS.claudePath,
    claudeMode: oneOf(value.claudeMode, ["auto", "sdk", "cli"], DEFAULT_SETTINGS.claudeMode),
    permissionMode: oneOf(
      value.permissionMode,
      ["default", "acceptEdits", "plan", "auto", "dontAsk"],
      DEFAULT_SETTINGS.permissionMode
    ),
    theme: oneOf(value.theme, ["dark", "light"], DEFAULT_SETTINGS.theme)
  };
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
  return typeof value === "string" && allowed.includes(value as T) ? (value as T) : fallback;
}

function projectIdForPath(projectPath: string): string {
  return `project:${crypto.createHash("sha256").update(projectPath).digest("hex").slice(0, 16)}`;
}

async function commandLooksAvailable(commandPath: string): Promise<boolean> {
  if (!commandPath) {
    return false;
  }

  if (path.isAbsolute(commandPath) || commandPath.includes(path.sep)) {
    return canExecute(commandPath);
  }

  const pathEntries = (process.env.PATH ?? "").split(path.delimiter).filter(Boolean);
  for (const entry of pathEntries) {
    if (await canExecute(path.join(entry, commandPath))) {
      return true;
    }
  }

  return false;
}

function resolveHealthMode(
  mode: WorkbenchSettings["claudeMode"],
  sdkAvailable: boolean,
  cliAvailable: boolean
): BridgeHealth["resolvedMode"] {
  if (mode === "cli") {
    return cliAvailable ? "cli" : "unavailable";
  }

  if (mode === "sdk") {
    return sdkAvailable ? "sdk" : cliAvailable ? "cli" : "unavailable";
  }

  return sdkAvailable ? "sdk" : cliAvailable ? "cli" : "unavailable";
}

async function getCommandVersion(commandPath: string): Promise<string | undefined> {
  return new Promise((resolve) => {
    execFile(commandPath, ["--version"], { encoding: "utf8", timeout: 2_000 }, (error, stdout, stderr) => {
      if (error) {
        resolve(undefined);
        return;
      }

      const text = `${stdout || stderr}`.trim().split(/\r?\n/)[0]?.trim();
      resolve(text || undefined);
    });
  });
}

async function canExecute(filePath: string): Promise<boolean> {
  try {
    await access(filePath, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

async function optionalPackageLooksAvailable(packageName: string): Promise<boolean> {
  try {
    await import(/* @vite-ignore */ packageName);
    return true;
  } catch {
    return false;
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNotFoundError(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}

async function readClaudeSettingsHints(): Promise<{
  settingsDetected: boolean;
  baseUrlDetected: boolean;
  tokenDetected: boolean;
}> {
  const settingsPath = path.join(os.homedir(), ".claude", "settings.json");

  try {
    const raw = await readFile(settingsPath, "utf8");
    const parsed = JSON.parse(raw) as unknown;
    return {
      settingsDetected: true,
      baseUrlDetected: containsKeyHint(parsed, /BASE_URL|ANTHROPIC_URL|ANTHROPIC_BASE_URL/i),
      tokenDetected: containsKeyHint(parsed, /TOKEN|API_KEY|AUTH/i)
    };
  } catch (error) {
    if (isNotFoundError(error)) {
      return { settingsDetected: false, baseUrlDetected: false, tokenDetected: false };
    }
    return { settingsDetected: true, baseUrlDetected: false, tokenDetected: false };
  }
}

function containsKeyHint(value: unknown, pattern: RegExp, depth = 0): boolean {
  if (depth > 8 || value === null || typeof value !== "object") {
    return false;
  }

  if (Array.isArray(value)) {
    return value.some((item) => containsKeyHint(item, pattern, depth + 1));
  }

  return Object.entries(value as Record<string, unknown>).some(([key, nestedValue]) => {
    return pattern.test(key) || containsKeyHint(nestedValue, pattern, depth + 1);
  });
}
