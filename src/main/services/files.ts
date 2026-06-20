import type { IpcMain } from "electron";
import {
  access,
  mkdir,
  open,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  stat,
  writeFile
} from "node:fs/promises";
import { constants as fsConstants } from "node:fs";
import path from "node:path";
import { ipcChannels } from "../../shared/ipc";
import type { FileNode, FileOperationResult, FileReadResult, FileTreeOptions, FileWriteResult } from "../../shared/types";

const DEFAULT_MAX_TREE_DEPTH = 4;
const DEFAULT_MAX_TREE_ENTRIES = 1_200;
const DEFAULT_MAX_READ_BYTES = 5 * 1024 * 1024;
const DEFAULT_MAX_WRITE_BYTES = 10 * 1024 * 1024;
const BINARY_SAMPLE_BYTES = 8 * 1024;

const IGNORED_DIRECTORY_NAMES = new Set([
  ".git",
  ".hg",
  ".svn",
  "node_modules",
  "dist",
  "build",
  "out",
  ".next",
  ".vite",
  ".cache",
  ".parcel-cache",
  ".pytest_cache",
  ".mypy_cache",
  ".ruff_cache",
  ".tox",
  ".turbo",
  ".venv",
  "venv",
  "env",
  "__pycache__",
  "coverage",
  "target",
  "tmp",
  "temp",
  "models",
  "checkpoints"
]);

const PROTECTED_MUTATION_ROOTS = new Set([".git", ".hg", ".svn", ".ccw"]);

const LIKELY_BINARY_EXTENSIONS = new Set([
  ".7z",
  ".bin",
  ".bmp",
  ".ckpt",
  ".dmg",
  ".doc",
  ".docx",
  ".gif",
  ".gz",
  ".heic",
  ".ico",
  ".jpeg",
  ".jpg",
  ".onnx",
  ".parquet",
  ".pdf",
  ".png",
  ".ppt",
  ".pptx",
  ".psd",
  ".pt",
  ".safetensors",
  ".sqlite",
  ".tar",
  ".tiff",
  ".webp",
  ".xls",
  ".xlsx",
  ".zip"
]);

const LANGUAGE_BY_EXTENSION: Record<string, string> = {
  ".c": "c",
  ".cc": "cpp",
  ".cpp": "cpp",
  ".cs": "csharp",
  ".css": "css",
  ".go": "go",
  ".h": "c",
  ".hpp": "cpp",
  ".html": "html",
  ".java": "java",
  ".js": "javascript",
  ".jsx": "javascript",
  ".json": "json",
  ".md": "markdown",
  ".mjs": "javascript",
  ".mts": "typescript",
  ".py": "python",
  ".rs": "rust",
  ".scss": "scss",
  ".sh": "shell",
  ".sql": "sql",
  ".svelte": "svelte",
  ".toml": "toml",
  ".ts": "typescript",
  ".tsx": "typescript",
  ".vue": "vue",
  ".xml": "xml",
  ".yaml": "yaml",
  ".yml": "yaml"
};

export type WorkspacePath = {
  root: string;
  absolutePath: string;
  relativePath: string;
};

export type FileReadOptions = {
  relativePath?: string;
  path?: string;
  maxBytes?: number;
};

export type FileWriteOptions = {
  relativePath?: string;
  path?: string;
  content: string;
  maxBytes?: number;
  expectedMtimeMs?: number;
};

export type FileCreateOptions = {
  relativePath?: string;
  path?: string;
  content?: string;
  maxBytes?: number;
};

export type FileRenameOptions = {
  relativePath?: string;
  path?: string;
  newRelativePath?: string;
  newPath?: string;
};

export type FileDeleteOptions = {
  relativePath?: string;
  path?: string;
};

type ExternalOpener = (absolutePath: string) => Promise<string>;

export class WorkspacePathError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WorkspacePathError";
  }
}

export class FileService {
  tree(projectPath: string, options: Omit<FileTreeOptions, "path" | "relativePath"> = {}): Promise<FileNode[]> {
    return listFileTree(projectPath, options);
  }

  read(projectPath: string, relativePath: string): Promise<FileReadResult> {
    return readWorkspaceFile(projectPath, relativePath);
  }

  write(
    projectPath: string,
    relativePath: string,
    content: string,
    expectedMtimeMs?: number
  ): Promise<FileWriteResult> {
    return writeWorkspaceFile(projectPath, {
      relativePath,
      content,
      expectedMtimeMs
    });
  }

  createFile(projectPath: string, relativePath: string, content = ""): Promise<FileOperationResult> {
    return createWorkspaceFile(projectPath, { relativePath, content });
  }

  createDirectory(projectPath: string, relativePath: string): Promise<FileOperationResult> {
    return createWorkspaceDirectory(projectPath, { relativePath });
  }

  rename(projectPath: string, relativePath: string, newRelativePath: string): Promise<FileOperationResult> {
    return renameWorkspacePath(projectPath, { relativePath, newRelativePath });
  }

  delete(projectPath: string, relativePath: string): Promise<FileOperationResult> {
    return deleteWorkspacePath(projectPath, { relativePath });
  }

  reveal(projectPath: string, relativePath: string): Promise<WorkspacePath> {
    return revealWorkspacePath(projectPath, relativePath);
  }

  async revealAbsolute(absolutePath: string): Promise<void> {
    if (!absolutePath || absolutePath.includes("\0")) {
      throw new WorkspacePathError("A valid path is required.");
    }
    await showItemInFolder(path.resolve(absolutePath));
  }

  openExternal(projectPath: string, relativePath: string): Promise<WorkspacePath> {
    return openWorkspacePathExternally(projectPath, relativePath);
  }
}

export async function resolveWorkspaceRoot(workspacePath: string): Promise<string> {
  if (!workspacePath || workspacePath.includes("\0")) {
    throw new WorkspacePathError("Workspace path is required.");
  }

  const root = await realpath(path.resolve(workspacePath));
  const rootStats = await stat(root);
  if (!rootStats.isDirectory()) {
    throw new WorkspacePathError("Workspace path must be a directory.");
  }

  return root;
}

export async function resolveWorkspacePath(
  workspacePath: string,
  requestedPath = ".",
  options: { mustExist?: boolean } = {}
): Promise<WorkspacePath> {
  if (requestedPath.includes("\0")) {
    throw new WorkspacePathError("Path contains an invalid null byte.");
  }

  const root = await resolveWorkspaceRoot(workspacePath);
  const absolutePath = path.isAbsolute(requestedPath)
    ? path.resolve(requestedPath)
    : path.resolve(root, requestedPath || ".");

  assertInsideWorkspace(root, absolutePath);

  if (options.mustExist) {
    const canonicalPath = await realpath(absolutePath);
    assertInsideWorkspace(root, canonicalPath);
    return {
      root,
      absolutePath: canonicalPath,
      relativePath: toWorkspaceRelative(root, canonicalPath)
    };
  }

  return {
    root,
    absolutePath,
    relativePath: toWorkspaceRelative(root, absolutePath)
  };
}

export async function listFileTree(workspacePath: string, options: FileTreeOptions = {}): Promise<FileNode[]> {
  const target = await resolveWorkspacePath(workspacePath, options.relativePath ?? options.path ?? ".", {
    mustExist: true
  });
  const targetStats = await stat(target.absolutePath);
  if (!targetStats.isDirectory()) {
    throw new WorkspacePathError("File tree target must be a directory.");
  }

  const maxDepth = clampInteger(options.maxDepth, 1, 25, DEFAULT_MAX_TREE_DEPTH);
  const maxEntries = clampInteger(options.maxEntries, 1, 20_000, DEFAULT_MAX_TREE_ENTRIES);
  const budget = { remaining: maxEntries };

  return readDirectoryChildren(target.root, target.absolutePath, {
    includeHidden: options.includeHidden ?? false,
    detectBinary: options.detectBinary ?? false,
    maxDepth,
    depth: 0,
    budget
  });
}

export async function readWorkspaceFile(
  workspacePath: string,
  options: FileReadOptions | string
): Promise<FileReadResult> {
  const readOptions = typeof options === "string" ? { relativePath: options } : options;
  const target = await resolveWorkspacePath(workspacePath, readOptions.relativePath ?? readOptions.path ?? ".", {
    mustExist: true
  });
  const fileStats = await stat(target.absolutePath);
  if (!fileStats.isFile()) {
    throw new WorkspacePathError("Only regular files can be read.");
  }

  const maxBytes = clampInteger(readOptions.maxBytes, 1, 100 * 1024 * 1024, DEFAULT_MAX_READ_BYTES);
  if (fileStats.size > maxBytes) {
    throw new WorkspacePathError(`File is too large to read safely (${fileStats.size} bytes).`);
  }

  const content = await readFile(target.absolutePath);
  if (isBinaryBuffer(content)) {
    throw new WorkspacePathError("Binary files cannot be opened as text.");
  }

  return {
    path: target.absolutePath,
    relativePath: target.relativePath,
    content: stripUtf8Bom(content.toString("utf8")),
    language: languageForPath(target.absolutePath),
    mtimeMs: fileStats.mtimeMs,
    size: fileStats.size,
    readonly: !(await canWrite(target.absolutePath))
  };
}

export async function writeWorkspaceFile(
  workspacePath: string,
  options: FileWriteOptions
): Promise<FileWriteResult> {
  if (typeof options.content !== "string") {
    throw new WorkspacePathError("File content must be a string.");
  }

  const maxBytes = clampInteger(options.maxBytes, 1, 100 * 1024 * 1024, DEFAULT_MAX_WRITE_BYTES);
  const contentBytes = Buffer.byteLength(options.content, "utf8");
  if (contentBytes > maxBytes) {
    throw new WorkspacePathError(`File is too large to write safely (${contentBytes} bytes).`);
  }

  const target = await resolveWritableTarget(workspacePath, options.relativePath ?? options.path ?? ".");
  if (Number.isFinite(options.expectedMtimeMs)) {
    const currentStats = await stat(target.absolutePath).catch((error: unknown) => {
      if (isNotFoundError(error)) {
        return null;
      }
      throw error;
    });

    if (!currentStats) {
      throw new WorkspacePathError("File was removed before it could be saved.");
    }

    if (Math.abs(currentStats.mtimeMs - (options.expectedMtimeMs as number)) > 1) {
      throw new WorkspacePathError("File changed on disk before it could be saved.");
    }
  }

  await mkdir(path.dirname(target.absolutePath), { recursive: true });
  await writeFile(target.absolutePath, options.content, "utf8");

  const fileStats = await stat(target.absolutePath);
  if (!fileStats.isFile()) {
    throw new WorkspacePathError("Write target is not a regular file.");
  }

  return {
    path: target.absolutePath,
    relativePath: target.relativePath,
    mtimeMs: fileStats.mtimeMs,
    size: fileStats.size
  };
}

export async function revealWorkspacePath(
  workspacePath: string,
  requestedPath: string
): Promise<WorkspacePath> {
  const target = await resolveWorkspacePath(workspacePath, requestedPath, { mustExist: true });
  await showItemInFolder(target.absolutePath);
  return target;
}

export async function openWorkspacePathExternally(
  workspacePath: string,
  requestedPath: string,
  opener: ExternalOpener = openPathWithSystem
): Promise<WorkspacePath> {
  const target = await resolveWorkspacePath(workspacePath, requestedPath, { mustExist: true });
  const targetStats = await stat(target.absolutePath);
  if (!targetStats.isFile()) {
    throw new WorkspacePathError("Only regular files can be opened externally.");
  }

  const errorMessage = await opener(target.absolutePath);
  if (errorMessage) {
    throw new WorkspacePathError(errorMessage);
  }

  return target;
}

export async function createWorkspaceFile(
  workspacePath: string,
  options: FileCreateOptions
): Promise<FileOperationResult> {
  const content = options.content ?? "";
  if (typeof content !== "string") {
    throw new WorkspacePathError("File content must be a string.");
  }

  const maxBytes = clampInteger(options.maxBytes, 1, 100 * 1024 * 1024, DEFAULT_MAX_WRITE_BYTES);
  const contentBytes = Buffer.byteLength(content, "utf8");
  if (contentBytes > maxBytes) {
    throw new WorkspacePathError(`File is too large to write safely (${contentBytes} bytes).`);
  }

  const target = await resolveCreatableTarget(workspacePath, options.relativePath ?? options.path ?? ".");
  await mkdir(path.dirname(target.absolutePath), { recursive: true });
  await writeFile(target.absolutePath, content, { encoding: "utf8", flag: "wx" });

  return describeWorkspacePath(target);
}

export async function createWorkspaceDirectory(
  workspacePath: string,
  options: FileCreateOptions
): Promise<FileOperationResult> {
  const target = await resolveCreatableTarget(workspacePath, options.relativePath ?? options.path ?? ".");
  await mkdir(target.absolutePath, { recursive: false });

  return describeWorkspacePath(target);
}

export async function renameWorkspacePath(
  workspacePath: string,
  options: FileRenameOptions
): Promise<FileOperationResult> {
  const fromPath = options.relativePath ?? options.path ?? ".";
  const toPath = options.newRelativePath ?? options.newPath;
  if (!toPath) {
    throw new WorkspacePathError("A destination path is required.");
  }

  const source = await resolveWorkspacePath(workspacePath, fromPath, { mustExist: true });
  assertMutableWorkspacePath(source.relativePath);
  const sourceStats = await stat(source.absolutePath);
  const target = await resolveCreatableTarget(workspacePath, toPath);

  if (sourceStats.isDirectory() && isInsideWorkspace(source.absolutePath, target.absolutePath)) {
    throw new WorkspacePathError("Cannot move a directory into itself.");
  }

  await mkdir(path.dirname(target.absolutePath), { recursive: true });
  await rename(source.absolutePath, target.absolutePath);

  return describeWorkspacePath(target);
}

export async function deleteWorkspacePath(
  workspacePath: string,
  options: FileDeleteOptions
): Promise<FileOperationResult> {
  const target = await resolveWorkspacePath(workspacePath, options.relativePath ?? options.path ?? ".", {
    mustExist: true
  });
  assertMutableWorkspacePath(target.relativePath);
  const result = await describeWorkspacePath(target);
  await rm(target.absolutePath, { recursive: result.kind === "directory", force: false });

  return result;
}

export function registerFileHandlers(ipcMain: IpcMain): void {
  ipcMain.handle(ipcChannels.filesTree, (_event, args: { projectPath: string } & FileTreeOptions) =>
    listFileTree(args.projectPath, args)
  );

  ipcMain.handle(ipcChannels.filesRead, (_event, args: { projectPath: string } & FileReadOptions) =>
    readWorkspaceFile(args.projectPath, args)
  );

  ipcMain.handle(ipcChannels.filesWrite, (_event, args: { projectPath: string } & FileWriteOptions) =>
    writeWorkspaceFile(args.projectPath, args)
  );

  ipcMain.handle(
    ipcChannels.filesCreateFile,
    (_event, args: { projectPath: string } & FileCreateOptions) => createWorkspaceFile(args.projectPath, args)
  );

  ipcMain.handle(
    ipcChannels.filesCreateDirectory,
    (_event, args: { projectPath: string } & FileCreateOptions) =>
      createWorkspaceDirectory(args.projectPath, args)
  );

  ipcMain.handle(
    ipcChannels.filesRename,
    (_event, args: { projectPath: string } & FileRenameOptions) => renameWorkspacePath(args.projectPath, args)
  );

  ipcMain.handle(ipcChannels.filesDelete, (_event, args: { projectPath: string } & FileDeleteOptions) =>
    deleteWorkspacePath(args.projectPath, args)
  );

  ipcMain.handle(ipcChannels.filesReveal, (_event, args: { projectPath: string; relativePath?: string; path?: string }) =>
    revealWorkspacePath(args.projectPath, args.relativePath ?? args.path ?? ".")
  );

  ipcMain.handle(
    ipcChannels.filesOpenExternal,
    (_event, args: { projectPath: string; relativePath?: string; path?: string }) =>
      openWorkspacePathExternally(args.projectPath, args.relativePath ?? args.path ?? ".")
  );
}

async function resolveWritableTarget(workspacePath: string, requestedPath: string): Promise<WorkspacePath> {
  const target = await resolveWorkspacePath(workspacePath, requestedPath);
  if (target.relativePath === "") {
    throw new WorkspacePathError("Cannot write over the workspace root.");
  }

  const existingPath = await safeRealpath(target.absolutePath);
  if (existingPath) {
    assertInsideWorkspace(target.root, existingPath);
    const existingStats = await stat(existingPath);
    if (existingStats.isDirectory()) {
      throw new WorkspacePathError("Cannot write file content to a directory.");
    }
    return {
      root: target.root,
      absolutePath: existingPath,
      relativePath: toWorkspaceRelative(target.root, existingPath)
    };
  }

  const nearestParent = await nearestExistingAncestor(path.dirname(target.absolutePath), target.root);
  assertInsideWorkspace(target.root, nearestParent);
  return target;
}

async function resolveCreatableTarget(workspacePath: string, requestedPath: string): Promise<WorkspacePath> {
  const target = await resolveWorkspacePath(workspacePath, requestedPath);
  assertMutableWorkspacePath(target.relativePath);

  const existingPath = await safeRealpath(target.absolutePath);
  if (existingPath) {
    throw new WorkspacePathError("Path already exists.");
  }

  const nearestParent = await nearestExistingAncestor(path.dirname(target.absolutePath), target.root);
  assertInsideWorkspace(target.root, nearestParent);
  const parentStats = await stat(nearestParent);
  if (!parentStats.isDirectory()) {
    throw new WorkspacePathError("Parent path is not a directory.");
  }

  return target;
}

async function describeWorkspacePath(target: WorkspacePath): Promise<FileOperationResult> {
  const pathStats = await stat(target.absolutePath);
  if (!pathStats.isFile() && !pathStats.isDirectory()) {
    throw new WorkspacePathError("Target is not a regular file or directory.");
  }

  return {
    path: target.absolutePath,
    relativePath: target.relativePath,
    kind: pathStats.isDirectory() ? "directory" : "file",
    mtimeMs: pathStats.mtimeMs,
    size: pathStats.isFile() ? pathStats.size : undefined
  };
}

function assertMutableWorkspacePath(relativePath: string): void {
  if (!relativePath) {
    throw new WorkspacePathError("Cannot modify the workspace root.");
  }

  const [firstSegment] = relativePath.split("/");
  if (PROTECTED_MUTATION_ROOTS.has(firstSegment)) {
    throw new WorkspacePathError(`Cannot modify protected workspace metadata (${firstSegment}).`);
  }
}

async function nearestExistingAncestor(startPath: string, root: string): Promise<string> {
  let current = startPath;
  while (true) {
    assertInsideWorkspace(root, current);
    const canonicalPath = await safeRealpath(current);
    if (canonicalPath) {
      return canonicalPath;
    }

    const next = path.dirname(current);
    if (next === current) {
      throw new WorkspacePathError("No existing parent directory was found.");
    }
    current = next;
  }
}

async function readDirectoryChildren(
  root: string,
  directoryPath: string,
  context: {
    includeHidden: boolean;
    detectBinary: boolean;
    maxDepth: number;
    depth: number;
    budget: { remaining: number };
  }
): Promise<FileNode[]> {
  if (context.budget.remaining <= 0) {
    return [];
  }

  const entries = await readdir(directoryPath, { withFileTypes: true });
  const visibleEntries = entries
    .filter((entry) => !entry.isSymbolicLink())
    .filter((entry) => context.includeHidden || !entry.name.startsWith("."))
    .filter((entry) => !entry.isDirectory() || !IGNORED_DIRECTORY_NAMES.has(entry.name))
    .sort((left, right) => {
      if (left.isDirectory() !== right.isDirectory()) {
        return left.isDirectory() ? -1 : 1;
      }
      return left.name.localeCompare(right.name, undefined, { sensitivity: "base" });
    });

  const nodes: FileNode[] = [];
  for (const entry of visibleEntries) {
    if (context.budget.remaining <= 0) {
      break;
    }

    const absolutePath = path.join(directoryPath, entry.name);
    const canonicalPath = await safeRealpath(absolutePath);
    if (!canonicalPath || !isInsideWorkspace(root, canonicalPath)) {
      continue;
    }

    const entryStats = await stat(canonicalPath);
    const isDirectory = entryStats.isDirectory();
    const isFile = entryStats.isFile();
    if (!isDirectory && !isFile) {
      continue;
    }

    context.budget.remaining -= 1;
    const node: FileNode = {
      name: entry.name,
      path: canonicalPath,
      relativePath: toWorkspaceRelative(root, canonicalPath),
      kind: isDirectory ? "directory" : "file",
      size: isFile ? entryStats.size : undefined,
      mtimeMs: entryStats.mtimeMs
    };

    if (isFile) {
      node.binary = isLikelyBinaryPath(canonicalPath) || (context.detectBinary && await isBinaryFile(canonicalPath, entryStats.size));
    } else if (context.depth + 1 < context.maxDepth) {
      node.children = await readDirectoryChildren(root, canonicalPath, {
        ...context,
        depth: context.depth + 1
      });
    } else {
      node.children = [];
    }

    nodes.push(node);
  }

  return nodes;
}

function isLikelyBinaryPath(filePath: string): boolean {
  return LIKELY_BINARY_EXTENSIONS.has(path.extname(filePath).toLowerCase());
}

async function isBinaryFile(filePath: string, size: number): Promise<boolean> {
  if (size === 0) {
    return false;
  }

  const handle = await open(filePath, "r");
  try {
    const buffer = Buffer.alloc(Math.min(BINARY_SAMPLE_BYTES, size));
    const result = await handle.read(buffer, 0, buffer.length, 0);
    return isBinaryBuffer(buffer.subarray(0, result.bytesRead));
  } finally {
    await handle.close();
  }
}

export function isBinaryBuffer(buffer: Buffer): boolean {
  if (buffer.length === 0) {
    return false;
  }

  let suspiciousBytes = 0;
  for (const byte of buffer) {
    if (byte === 0) {
      return true;
    }

    const isCommonTextByte =
      byte === 7 ||
      byte === 8 ||
      byte === 9 ||
      byte === 10 ||
      byte === 12 ||
      byte === 13 ||
      byte === 27 ||
      byte >= 32;
    if (!isCommonTextByte) {
      suspiciousBytes += 1;
    }
  }

  return suspiciousBytes / buffer.length > 0.3;
}

function assertInsideWorkspace(root: string, targetPath: string): void {
  if (!isInsideWorkspace(root, targetPath)) {
    throw new WorkspacePathError("Path escapes the workspace.");
  }
}

function isInsideWorkspace(root: string, targetPath: string): boolean {
  const relative = path.relative(root, targetPath);
  return relative === "" || (!!relative && !relative.startsWith("..") && !path.isAbsolute(relative));
}

async function safeRealpath(targetPath: string): Promise<string | null> {
  try {
    return await realpath(targetPath);
  } catch (error) {
    if (isNotFoundError(error)) {
      return null;
    }
    throw error;
  }
}

function toWorkspaceRelative(root: string, absolutePath: string): string {
  return path.relative(root, absolutePath).split(path.sep).join("/");
}

function languageForPath(filePath: string): string {
  return LANGUAGE_BY_EXTENSION[path.extname(filePath).toLowerCase()] ?? "plaintext";
}

async function canWrite(filePath: string): Promise<boolean> {
  try {
    await access(filePath, fsConstants.W_OK);
    return true;
  } catch {
    return false;
  }
}

function clampInteger(value: number | undefined, min: number, max: number, fallback: number): number {
  if (!Number.isFinite(value)) {
    return fallback;
  }

  return Math.min(max, Math.max(min, Math.floor(value as number)));
}

function isNotFoundError(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}

function stripUtf8Bom(content: string): string {
  return content.charCodeAt(0) === 0xfeff ? content.slice(1) : content;
}

async function showItemInFolder(absolutePath: string): Promise<void> {
  const { shell } = await import("electron");
  shell.showItemInFolder(absolutePath);
}

async function openPathWithSystem(absolutePath: string): Promise<string> {
  const { shell } = await import("electron");
  return shell.openPath(absolutePath);
}
