import { app } from "electron";
import { createTwoFilesPatch } from "diff";
import crypto from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { access, mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { CheckpointFile, CheckpointRecord } from "../../shared/types";
import { redactText } from "./claude/redaction";
import { resolveWorkspacePath, resolveWorkspaceRoot, WorkspacePathError } from "./files";

const MAX_CHECKPOINTS = 100;
const MAX_FILE_BYTES = 1024 * 1024;
const MAX_TOTAL_BYTES = 12 * 1024 * 1024;
const MAX_FILES = 2_000;
const MAX_DEPTH = 16;

const IGNORED_DIRECTORY_NAMES = new Set([
  ".git",
  ".hg",
  ".svn",
  ".ccw",
  "node_modules",
  "dist",
  "dist-final",
  "build",
  "out",
  ".next",
  ".vite"
]);

const SNAPSHOT_TEXT_EXTENSIONS = new Set([
  ".c",
  ".cc",
  ".cfg",
  ".conf",
  ".cpp",
  ".cs",
  ".css",
  ".csv",
  ".cts",
  ".go",
  ".h",
  ".hpp",
  ".html",
  ".ini",
  ".java",
  ".js",
  ".json",
  ".jsonc",
  ".jsx",
  ".lock",
  ".lua",
  ".md",
  ".mdx",
  ".mjs",
  ".mts",
  ".py",
  ".rb",
  ".rs",
  ".scss",
  ".sh",
  ".sql",
  ".svelte",
  ".toml",
  ".ts",
  ".tsx",
  ".txt",
  ".vue",
  ".xml",
  ".yaml",
  ".yml"
]);

const SNAPSHOT_TEXT_FILE_NAMES = new Set([
  "dockerfile",
  "license",
  "makefile",
  "readme",
  "readme.md",
  "tsconfig.json",
  "vite.config.ts"
]);

const SECRET_FILE_NAMES = new Set([
  ".env",
  ".npmrc",
  ".pypirc",
  ".netrc",
  "_netrc",
  "credentials",
  "credentials.json",
  "id_dsa",
  "id_ecdsa",
  "id_ed25519",
  "id_rsa",
  "kubeconfig",
  "known_hosts",
  "secrets.json"
]);

const SECRET_FILE_PATTERN =
  /(^|[./_-])(secret|secrets|token|tokens|credential|credentials|password|passwd|private[_-]?key)([./_-]|$)|\.(pem|key|p12|pfx)$/i;

type Snapshot = Record<string, string>;

type StoredCheckpointFile = CheckpointFile & {
  beforeContent?: string;
  afterContent?: string;
};

type StoredCheckpointRecord = Omit<CheckpointRecord, "files"> & {
  beforeSnapshot: Snapshot;
  files: StoredCheckpointFile[];
};

type CheckpointStoreData = {
  version: number;
  checkpoints: StoredCheckpointRecord[];
};

export type CheckpointServiceOptions = {
  filePath?: string;
};

export class CheckpointService {
  private readonly filePath: string;
  private writeQueue: Promise<void> = Promise.resolve();

  constructor(options: CheckpointServiceOptions = {}) {
    this.filePath = options.filePath ?? defaultCheckpointStorePath();
  }

  async create(projectPath: string, label = "Claude turn", sessionId?: string): Promise<CheckpointRecord> {
    const root = await resolveWorkspaceRoot(projectPath);
    const now = Date.now();
    const record: StoredCheckpointRecord = {
      id: crypto.randomUUID(),
      projectPath: root,
      sessionId,
      label: sanitizeCheckpointLabel(label),
      status: "pending",
      createdAt: now,
      files: [],
      beforeSnapshot: await captureWorkspaceSnapshot(root)
    };

    await this.updateStore((data) => {
      data.checkpoints = [record, ...data.checkpoints.filter((item) => item.id !== record.id)].slice(0, MAX_CHECKPOINTS);
    });

    return toPublicCheckpoint(record);
  }

  async finalize(checkpointId: string): Promise<CheckpointRecord> {
    const checkpoint = await this.requireCheckpoint(checkpointId);
    const afterSnapshot = await captureWorkspaceSnapshot(checkpoint.projectPath);
    const files = diffSnapshots(checkpoint.beforeSnapshot, afterSnapshot);
    const finalized: StoredCheckpointRecord = {
      ...checkpoint,
      status: files.length === 0 ? "empty" : "pending",
      finalizedAt: Date.now(),
      files
    };

    await this.replaceCheckpoint(finalized);
    return toPublicCheckpoint(finalized);
  }

  async list(projectPath: string): Promise<CheckpointRecord[]> {
    const root = await resolveWorkspaceRoot(projectPath);
    const data = await this.readStore();
    return data.checkpoints
      .filter((checkpoint) => checkpoint.projectPath === root)
      .sort((left, right) => right.createdAt - left.createdAt)
      .map(toPublicCheckpoint);
  }

  async accept(checkpointId: string, relativePath?: string): Promise<CheckpointRecord> {
    const checkpoint = await this.requireCheckpoint(checkpointId);
    filesForPath(checkpoint, relativePath);
    const next = updateCheckpointFiles(checkpoint, relativePath, (file) => ({
      ...file,
      accepted: true,
      rejected: false
    }));
    await this.replaceCheckpoint(next);
    return toPublicCheckpoint(next);
  }

  async reject(checkpointId: string, relativePath?: string): Promise<CheckpointRecord> {
    const checkpoint = await this.requireCheckpoint(checkpointId);
    const files = filesForPath(checkpoint, relativePath);

    for (const file of files) {
      await restoreCheckpointFile(checkpoint.projectPath, file);
    }

    const next = updateCheckpointFiles(checkpoint, relativePath, (file) => ({
      ...file,
      accepted: false,
      rejected: true
    }));
    await this.replaceCheckpoint(next);
    return toPublicCheckpoint(next);
  }

  private async requireCheckpoint(checkpointId: string): Promise<StoredCheckpointRecord> {
    const data = await this.readStore();
    const checkpoint = data.checkpoints.find((item) => item.id === checkpointId);
    if (!checkpoint) {
      throw new Error(`Unknown checkpoint: ${checkpointId}`);
    }
    return checkpoint;
  }

  private async replaceCheckpoint(checkpoint: StoredCheckpointRecord): Promise<void> {
    await this.updateStore((data) => {
      data.checkpoints = [
        checkpoint,
        ...data.checkpoints.filter((item) => item.id !== checkpoint.id)
      ].slice(0, MAX_CHECKPOINTS);
    });
  }

  private async readStore(): Promise<CheckpointStoreData> {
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

  private async updateStore(mutator: (data: CheckpointStoreData) => void): Promise<void> {
    this.writeQueue = this.writeQueue.catch(() => undefined).then(async () => {
      const data = await this.readStore();
      mutator(data);
      await this.writeStore(data);
    });
    return this.writeQueue;
  }

  private async writeStore(data: CheckpointStoreData): Promise<void> {
    await mkdir(path.dirname(this.filePath), { recursive: true });
    const temporaryPath = `${this.filePath}.${process.pid}.${Date.now()}.${crypto.randomUUID()}.tmp`;
    await writeFile(temporaryPath, `${JSON.stringify(normalizeStore(data), null, 2)}\n`, "utf8");
    await rename(temporaryPath, this.filePath);
  }
}

async function captureWorkspaceSnapshot(projectPath: string): Promise<Snapshot> {
  const root = await resolveWorkspaceRoot(projectPath);
  const snapshot: Snapshot = {};
  const budget = { files: 0, bytes: 0 };

  await walkSnapshot(root, root, snapshot, budget, 0);
  return snapshot;
}

async function walkSnapshot(
  root: string,
  directory: string,
  snapshot: Snapshot,
  budget: { files: number; bytes: number },
  depth: number
): Promise<void> {
  if (depth > MAX_DEPTH || budget.files >= MAX_FILES || budget.bytes >= MAX_TOTAL_BYTES) {
    return;
  }

  const entries = await readdir(directory, { withFileTypes: true }).catch(() => []);
  entries.sort((left, right) => left.name.localeCompare(right.name));

  for (const entry of entries) {
    if (entry.name.startsWith(".")) {
      continue;
    }

    const absolutePath = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      if (IGNORED_DIRECTORY_NAMES.has(entry.name)) {
        continue;
      }
      await walkSnapshot(root, absolutePath, snapshot, budget, depth + 1);
      continue;
    }

    const relativePath = toWorkspaceRelative(root, absolutePath);
    if (
      !entry.isFile() ||
      !shouldSnapshotTextFile(relativePath) ||
      budget.files >= MAX_FILES ||
      budget.bytes >= MAX_TOTAL_BYTES
    ) {
      continue;
    }

    const fileStats = await stat(absolutePath).catch(() => null);
    if (!fileStats?.isFile() || fileStats.size > MAX_FILE_BYTES) {
      continue;
    }

    const content = await readFile(absolutePath).catch(() => null);
    if (!content || isBinaryBuffer(content)) {
      continue;
    }

    budget.files += 1;
    budget.bytes += content.byteLength;
    snapshot[relativePath] = stripUtf8Bom(content.toString("utf8"));
  }
}

function shouldSnapshotTextFile(relativePath: string): boolean {
  const normalizedPath = relativePath.split(path.sep).join("/");
  const segments = normalizedPath.split("/");
  if (segments.some((segment) => segment.startsWith("."))) {
    return false;
  }

  const fileName = segments.at(-1)?.toLowerCase() ?? "";
  if (!fileName || SECRET_FILE_NAMES.has(fileName) || SECRET_FILE_PATTERN.test(fileName)) {
    return false;
  }

  const extension = path.extname(fileName).toLowerCase();
  return SNAPSHOT_TEXT_EXTENSIONS.has(extension) || SNAPSHOT_TEXT_FILE_NAMES.has(fileName);
}

function diffSnapshots(before: Snapshot, after: Snapshot): StoredCheckpointFile[] {
  const paths = [...new Set([...Object.keys(before), ...Object.keys(after)])].sort();
  const files: StoredCheckpointFile[] = [];

  for (const relativePath of paths) {
    const beforeContent = before[relativePath];
    const afterContent = after[relativePath];
    if (beforeContent === afterContent) {
      continue;
    }

    const status = beforeContent === undefined ? "added" : afterContent === undefined ? "deleted" : "modified";
    const diff = createTwoFilesPatch(
      `before/${relativePath}`,
      `after/${relativePath}`,
      beforeContent ?? "",
      afterContent ?? "",
      "",
      "",
      { context: 3 }
    );
    const counts = countDiffLines(diff);

    files.push({
      path: relativePath,
      status,
      diff,
      additions: counts.additions,
      deletions: counts.deletions,
      accepted: false,
      rejected: false,
      beforeContent,
      afterContent
    });
  }

  return files;
}

async function restoreCheckpointFile(projectPath: string, file: StoredCheckpointFile): Promise<void> {
  const target = await assertCheckpointFileStillMatchesAfterState(projectPath, file);
  if (file.status === "added") {
    await rm(target.absolutePath, { force: true });
    return;
  }

  if (file.beforeContent === undefined) {
    throw new WorkspacePathError(`Checkpoint does not contain previous content for ${file.path}.`);
  }

  await mkdir(path.dirname(target.absolutePath), { recursive: true });
  await writeFile(target.absolutePath, file.beforeContent, "utf8");
}

async function assertCheckpointFileStillMatchesAfterState(
  projectPath: string,
  file: StoredCheckpointFile
): Promise<{ absolutePath: string }> {
  const target = await resolveWorkspacePath(projectPath, file.path, { mustExist: false });
  const current = await readTextFileIfPresent(target.absolutePath);

  if (file.status === "deleted") {
    if (current.exists) {
      throw new WorkspacePathError(
        `${file.path} changed after the checkpoint was finalized; reload or review it before rejecting.`
      );
    }
    return target;
  }

  if (file.afterContent === undefined) {
    throw new WorkspacePathError(`Checkpoint does not contain finalized content for ${file.path}.`);
  }

  if (!current.exists) {
    if (file.status === "added") {
      return target;
    }
    throw new WorkspacePathError(
      `${file.path} changed after the checkpoint was finalized; reload or review it before rejecting.`
    );
  }

  if (current.content !== file.afterContent) {
    throw new WorkspacePathError(
      `${file.path} changed after the checkpoint was finalized; reload or review it before rejecting.`
    );
  }

  return target;
}

async function readTextFileIfPresent(
  absolutePath: string
): Promise<{ exists: false } | { exists: true; content: string }> {
  const currentStats = await stat(absolutePath).catch((error: unknown) => {
    if (isNotFoundError(error)) {
      return null;
    }
    throw error;
  });
  if (!currentStats) {
    return { exists: false };
  }
  if (!currentStats.isFile()) {
    throw new WorkspacePathError("Checkpoint target is no longer a regular text file.");
  }

  const content = await readFile(absolutePath);
  if (isBinaryBuffer(content)) {
    throw new WorkspacePathError("Checkpoint target changed to a binary file.");
  }

  return { exists: true, content: stripUtf8Bom(content.toString("utf8")) };
}

function updateCheckpointFiles(
  checkpoint: StoredCheckpointRecord,
  relativePath: string | undefined,
  updater: (file: StoredCheckpointFile) => StoredCheckpointFile
): StoredCheckpointRecord {
  const nextFiles = checkpoint.files.map((file) =>
    (!relativePath && !file.accepted && !file.rejected) || file.path === relativePath
      ? updater(file)
      : file
  );
  const status = checkpointStatus(nextFiles, checkpoint.status);
  return {
    ...checkpoint,
    status,
    files: nextFiles
  };
}

function filesForPath(checkpoint: StoredCheckpointRecord, relativePath?: string): StoredCheckpointFile[] {
  if (!relativePath) {
    return checkpoint.files.filter((file) => !file.accepted && !file.rejected);
  }
  const file = checkpoint.files.find((candidate) => candidate.path === relativePath);
  if (!file) {
    throw new WorkspacePathError(`Checkpoint does not contain ${relativePath}.`);
  }
  if (file.accepted || file.rejected) {
    throw new WorkspacePathError(`Checkpoint file has already been reviewed: ${relativePath}.`);
  }
  return [file];
}

function checkpointStatus(files: StoredCheckpointFile[], fallback: CheckpointRecord["status"]): CheckpointRecord["status"] {
  if (files.length === 0) {
    return "empty";
  }
  const pending = files.some((file) => !file.accepted && !file.rejected);
  if (pending) {
    return "pending";
  }
  const rejected = files.some((file) => file.rejected);
  if (rejected) {
    return "rejected";
  }
  const accepted = files.some((file) => file.accepted);
  return accepted ? "accepted" : fallback;
}

function toPublicCheckpoint(checkpoint: StoredCheckpointRecord): CheckpointRecord {
  return {
    id: checkpoint.id,
    projectPath: checkpoint.projectPath,
    sessionId: checkpoint.sessionId,
    label: checkpoint.label,
    status: checkpoint.status,
    createdAt: checkpoint.createdAt,
    finalizedAt: checkpoint.finalizedAt,
    files: checkpoint.files.map((file) => ({
      path: file.path,
      status: file.status,
      diff: file.diff,
      additions: file.additions,
      deletions: file.deletions,
      accepted: file.accepted,
      rejected: file.rejected
    }))
  };
}

function normalizeStore(value: unknown): CheckpointStoreData {
  if (!isPlainObject(value)) {
    return createDefaultStore();
  }

  return {
    version: 1,
    checkpoints: Array.isArray(value.checkpoints)
      ? value.checkpoints.map(normalizeCheckpoint).filter(isStoredCheckpointRecord).slice(0, MAX_CHECKPOINTS)
      : []
  };
}

function normalizeCheckpoint(value: unknown): StoredCheckpointRecord | null {
  if (!isPlainObject(value)) {
    return null;
  }

  const projectPath = typeof value.projectPath === "string" ? path.resolve(value.projectPath) : "";
  if (!projectPath) {
    return null;
  }

  return {
    id: typeof value.id === "string" && value.id ? value.id : crypto.randomUUID(),
    projectPath,
    sessionId: typeof value.sessionId === "string" && value.sessionId ? value.sessionId : undefined,
    label: sanitizeCheckpointLabel(typeof value.label === "string" ? value.label : "Claude turn"),
    status: oneOf(value.status, ["pending", "accepted", "rejected", "empty"], "pending"),
    createdAt: typeof value.createdAt === "number" ? value.createdAt : Date.now(),
    finalizedAt: typeof value.finalizedAt === "number" ? value.finalizedAt : undefined,
    beforeSnapshot: isSnapshot(value.beforeSnapshot) ? value.beforeSnapshot : {},
    files: Array.isArray(value.files) ? value.files.map(normalizeCheckpointFile).filter(isStoredCheckpointFile) : []
  };
}

function sanitizeCheckpointLabel(label: string): string {
  const sanitized = redactText(label).replace(/\s+/g, " ").trim();
  return sanitized || "Claude turn";
}

function normalizeCheckpointFile(value: unknown): StoredCheckpointFile | null {
  if (!isPlainObject(value) || typeof value.path !== "string" || !value.path) {
    return null;
  }

  return {
    path: value.path,
    status: oneOf(value.status, ["added", "deleted", "modified"], "modified"),
    diff: typeof value.diff === "string" ? value.diff : "",
    additions: typeof value.additions === "number" ? value.additions : 0,
    deletions: typeof value.deletions === "number" ? value.deletions : 0,
    accepted: Boolean(value.accepted),
    rejected: Boolean(value.rejected),
    beforeContent: typeof value.beforeContent === "string" ? value.beforeContent : undefined,
    afterContent: typeof value.afterContent === "string" ? value.afterContent : undefined
  };
}

function isStoredCheckpointRecord(value: StoredCheckpointRecord | null): value is StoredCheckpointRecord {
  return Boolean(value?.id && value.projectPath);
}

function isStoredCheckpointFile(value: StoredCheckpointFile | null): value is StoredCheckpointFile {
  return Boolean(value?.path);
}

function isSnapshot(value: unknown): value is Snapshot {
  return isPlainObject(value) && Object.values(value).every((item) => typeof item === "string");
}

function createDefaultStore(): CheckpointStoreData {
  return {
    version: 1,
    checkpoints: []
  };
}

function defaultCheckpointStorePath(): string {
  if (process.env.CCW_CHECKPOINT_STORE_PATH) {
    return path.resolve(process.env.CCW_CHECKPOINT_STORE_PATH);
  }
  if (process.env.CCW_STORE_PATH) {
    return path.join(path.dirname(path.resolve(process.env.CCW_STORE_PATH)), "checkpoints.json");
  }

  const basePath = app?.isReady?.() ? app.getPath("userData") : path.join(os.homedir(), ".claude-code-workbench");
  return path.join(basePath, "checkpoints.json");
}

function countDiffLines(diff: string): { additions: number; deletions: number } {
  let additions = 0;
  let deletions = 0;

  for (const line of diff.split("\n")) {
    if (line.startsWith("+") && !line.startsWith("+++")) {
      additions += 1;
    } else if (line.startsWith("-") && !line.startsWith("---")) {
      deletions += 1;
    }
  }

  return { additions, deletions };
}

function isBinaryBuffer(buffer: Buffer): boolean {
  const length = Math.min(buffer.length, 8 * 1024);
  for (let index = 0; index < length; index += 1) {
    const value = buffer[index];
    if (value === 0 || (value < 7 && value !== 9 && value !== 10 && value !== 13)) {
      return true;
    }
  }
  return false;
}

function stripUtf8Bom(content: string): string {
  return content.charCodeAt(0) === 0xfeff ? content.slice(1) : content;
}

function toWorkspaceRelative(root: string, absolutePath: string): string {
  return path.relative(root, absolutePath).split(path.sep).join("/");
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
  return typeof value === "string" && allowed.includes(value as T) ? (value as T) : fallback;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNotFoundError(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}

export async function checkpointStoreLooksWritable(filePath: string): Promise<boolean> {
  try {
    await mkdir(path.dirname(filePath), { recursive: true });
    await access(path.dirname(filePath), fsConstants.W_OK);
    return true;
  } catch {
    return false;
  }
}
