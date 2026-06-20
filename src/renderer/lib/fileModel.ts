import type { FileNode, FileReadResult, FileWriteResult } from "../../shared/types";

export type FileOpenStatus = "ready" | "loading" | "error";

export type FileEditorDocument = {
  path: string;
  relativePath: string;
  name: string;
  content: string;
  savedContent: string;
  language: string;
  mtimeMs?: number;
  size?: number;
  readonly: boolean;
  binary: boolean;
  status: FileOpenStatus;
  error?: string;
  preview?: boolean;
};

export type FileDirtyState = "clean" | "dirty" | "readonly" | "binary" | "loading" | "error";

const languageByExtension: Record<string, string> = {
  bash: "shell",
  cjs: "javascript",
  css: "css",
  csv: "csv",
  cts: "typescript",
  diff: "diff",
  env: "dotenv",
  go: "go",
  graphql: "graphql",
  h: "c",
  html: "html",
  java: "java",
  js: "javascript",
  json: "json",
  jsonc: "json",
  jsx: "javascript",
  lock: "json",
  log: "plaintext",
  lua: "lua",
  md: "markdown",
  mdx: "mdx",
  mjs: "javascript",
  mts: "typescript",
  plist: "xml",
  py: "python",
  rb: "ruby",
  rs: "rust",
  scss: "scss",
  sh: "shell",
  sql: "sql",
  svg: "xml",
  toml: "toml",
  ts: "typescript",
  tsx: "typescript",
  txt: "plaintext",
  xml: "xml",
  yaml: "yaml",
  yml: "yaml"
};

const languageByFileName: Record<string, string> = {
  dockerfile: "dockerfile",
  makefile: "makefile",
  "package-lock.json": "json",
  "pnpm-lock.yaml": "yaml",
  "tsconfig.json": "json",
  "vite.config.ts": "typescript"
};

const binaryExtensions = new Set([
  "7z",
  "avif",
  "bin",
  "bmp",
  "dmg",
  "exe",
  "gif",
  "gz",
  "ico",
  "jpeg",
  "jpg",
  "mov",
  "mp3",
  "mp4",
  "otf",
  "pdf",
  "png",
  "psd",
  "rar",
  "sqlite",
  "tar",
  "ttf",
  "webm",
  "webp",
  "woff",
  "woff2",
  "zip"
]);

export function normalizeFilePath(path: string): string {
  return path.replaceAll("\\", "/");
}

export function getFileName(path: string): string {
  const normalizedPath = normalizeFilePath(path);
  const parts = normalizedPath.split("/").filter(Boolean);
  return parts.at(-1) ?? normalizedPath;
}

export function getFileExtension(path: string): string {
  const name = getFileName(path);
  const lastDot = name.lastIndexOf(".");

  if (lastDot <= 0 || lastDot === name.length - 1) {
    return "";
  }

  return name.slice(lastDot + 1).toLowerCase();
}

export function inferLanguageFromPath(path: string, fallback = "plaintext"): string {
  const name = getFileName(path).toLowerCase();
  const extension = getFileExtension(path);

  return languageByFileName[name] ?? languageByExtension[extension] ?? fallback;
}

export function isLikelyBinaryPath(path: string): boolean {
  return binaryExtensions.has(getFileExtension(path));
}

export function isMarkdownPath(path: string): boolean {
  const extension = getFileExtension(path);
  return extension === "md" || extension === "mdx" || extension === "markdown";
}

export function isMarkdownDocument(document: FileEditorDocument): boolean {
  return document.language === "markdown" || document.language === "mdx" || isMarkdownPath(document.path);
}

export function createEditorDocument(
  result: FileReadResult,
  overrides: Partial<FileEditorDocument> = {}
): FileEditorDocument {
  return {
    path: result.path,
    relativePath: result.relativePath,
    name: getFileName(result.relativePath || result.path),
    content: result.content,
    savedContent: result.content,
    language: result.language || inferLanguageFromPath(result.relativePath || result.path),
    mtimeMs: result.mtimeMs,
    size: result.size,
    readonly: result.readonly,
    binary: false,
    status: "ready",
    ...overrides
  };
}

export function createBinaryEditorDocument(
  node: Pick<FileNode, "path" | "relativePath" | "name" | "size" | "mtimeMs" | "binary">,
  overrides: Partial<FileEditorDocument> = {}
): FileEditorDocument {
  return {
    path: node.path,
    relativePath: node.relativePath,
    name: node.name || getFileName(node.relativePath || node.path),
    content: "",
    savedContent: "",
    language: inferLanguageFromPath(node.relativePath || node.path),
    mtimeMs: node.mtimeMs,
    size: node.size,
    readonly: true,
    binary: node.binary ?? isLikelyBinaryPath(node.relativePath || node.path),
    status: "ready",
    ...overrides
  };
}

export function createLoadingEditorDocument(
  node: Pick<FileNode, "path" | "relativePath" | "name" | "size" | "mtimeMs" | "binary">,
  overrides: Partial<FileEditorDocument> = {}
): FileEditorDocument {
  return {
    path: node.path,
    relativePath: node.relativePath,
    name: node.name || getFileName(node.relativePath || node.path),
    content: "",
    savedContent: "",
    language: inferLanguageFromPath(node.relativePath || node.path),
    mtimeMs: node.mtimeMs,
    size: node.size,
    readonly: true,
    binary: node.binary ?? isLikelyBinaryPath(node.relativePath || node.path),
    status: "loading",
    ...overrides
  };
}

export function getDirtyState(document: FileEditorDocument): FileDirtyState {
  if (document.status === "error") {
    return "error";
  }

  if (document.status === "loading") {
    return "loading";
  }

  if (document.binary) {
    return "binary";
  }

  if (document.content !== document.savedContent) {
    return "dirty";
  }

  if (document.readonly) {
    return "readonly";
  }

  return "clean";
}

export function isDirtyDocument(document: FileEditorDocument): boolean {
  return getDirtyState(document) === "dirty";
}

export function canSaveDocument(document: FileEditorDocument): boolean {
  return getDirtyState(document) === "dirty" && !document.readonly && !document.binary;
}

export function updateDocumentContent(
  document: FileEditorDocument,
  content: string,
  updates: Partial<FileEditorDocument> = {}
): FileEditorDocument {
  return {
    ...document,
    content,
    ...updates
  };
}

export function markDocumentSaved(
  document: FileEditorDocument,
  writeResult?: Partial<FileWriteResult>
): FileEditorDocument {
  return {
    ...document,
    savedContent: document.content,
    mtimeMs: writeResult?.mtimeMs ?? document.mtimeMs,
    size: writeResult?.size ?? new Blob([document.content]).size,
    readonly: false,
    binary: false,
    status: "ready",
    error: undefined
  };
}

export function sortFileTree(nodes: readonly FileNode[]): FileNode[] {
  return [...nodes]
    .sort((left, right) => {
      if (left.kind !== right.kind) {
        return left.kind === "directory" ? -1 : 1;
      }

      return left.name.localeCompare(right.name, undefined, {
        numeric: true,
        sensitivity: "base"
      });
    })
    .map((node) => ({
      ...node,
      children: node.children ? sortFileTree(node.children) : undefined
    }));
}

export function flattenFileTree(nodes: readonly FileNode[]): FileNode[] {
  const flattened: FileNode[] = [];

  for (const node of nodes) {
    flattened.push(node);

    if (node.children?.length) {
      flattened.push(...flattenFileTree(node.children));
    }
  }

  return flattened;
}

export function findFileNode(nodes: readonly FileNode[], path: string): FileNode | undefined {
  for (const node of nodes) {
    if (node.path === path) {
      return node;
    }

    if (node.children?.length) {
      const match = findFileNode(node.children, path);

      if (match) {
        return match;
      }
    }
  }

  return undefined;
}

export function collectDirectoryPaths(nodes: readonly FileNode[]): string[] {
  const paths: string[] = [];

  for (const node of nodes) {
    if (node.kind === "directory") {
      paths.push(node.path);
    }

    if (node.children?.length) {
      paths.push(...collectDirectoryPaths(node.children));
    }
  }

  return paths;
}

export function filterFileTree(nodes: readonly FileNode[], query: string): FileNode[] {
  const normalizedQuery = query.trim().toLowerCase();

  if (!normalizedQuery) {
    return [...nodes];
  }

  const matches = (node: FileNode) => {
    const searchable = `${node.name} ${node.relativePath}`.toLowerCase();
    return searchable.includes(normalizedQuery);
  };

  const filtered: FileNode[] = [];

  for (const node of nodes) {
    const filteredChildren = node.children ? filterFileTree(node.children, normalizedQuery) : [];

    if (matches(node) || filteredChildren.length > 0) {
      filtered.push({
        ...node,
        children: filteredChildren.length > 0 ? filteredChildren : node.children
      });
    }
  }

  return filtered;
}

export function getDirtyPaths(documents: readonly FileEditorDocument[]): string[] {
  return documents.filter(isDirtyDocument).map((document) => document.path);
}

export function formatFileSize(size?: number): string {
  if (size === undefined) {
    return "";
  }

  if (size < 1024) {
    return `${size} B`;
  }

  const units = ["KB", "MB", "GB"];
  let value = size / 1024;
  let unitIndex = 0;

  while (value >= 1024 && unitIndex < units.length - 1) {
    value /= 1024;
    unitIndex += 1;
  }

  return `${value >= 10 ? value.toFixed(0) : value.toFixed(1)} ${units[unitIndex]}`;
}
