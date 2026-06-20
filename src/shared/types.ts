export type ProjectRecord = {
  id: string;
  name: string;
  path: string;
  lastOpenedAt: number;
};

export type WorkbenchSettings = {
  claudePath: string;
  claudeMode: "auto" | "sdk" | "cli";
  permissionMode: "default" | "acceptEdits" | "plan" | "auto" | "dontAsk";
  theme: "dark" | "light";
};

export type FileNode = {
  name: string;
  path: string;
  relativePath: string;
  kind: "file" | "directory";
  size?: number;
  mtimeMs?: number;
  binary?: boolean;
  children?: FileNode[];
};

export type FileTreeOptions = {
  relativePath?: string;
  path?: string;
  maxDepth?: number;
  maxEntries?: number;
  includeHidden?: boolean;
  detectBinary?: boolean;
};

export type FileReadResult = {
  path: string;
  relativePath: string;
  content: string;
  language: string;
  mtimeMs: number;
  size: number;
  readonly: boolean;
};

export type FileWriteResult = {
  path: string;
  relativePath: string;
  mtimeMs: number;
  size: number;
};

export type FileOperationResult = {
  path: string;
  relativePath: string;
  kind: "file" | "directory";
  mtimeMs?: number;
  size?: number;
};

export type FileWatchEvent = {
  projectPath: string;
  relativePath: string;
  kind: "add" | "change" | "unlink";
  at: number;
};

export type ClaudeSession = {
  id: string;
  providerSessionId?: string;
  projectPath: string;
  title: string;
  adapter: "sdk" | "cli";
  status: "idle" | "running" | "paused" | "error";
  createdAt: number;
  updatedAt: number;
};

export type ClaudeEvent =
  | {
      type: "session";
      session: ClaudeSession;
    }
  | {
      type: "message";
      sessionId: string;
      role: "user" | "assistant" | "system" | "tool";
      text: string;
      raw?: unknown;
      at: number;
    }
  | {
      type: "status";
      sessionId: string;
      status: ClaudeSession["status"];
      detail?: string;
      at: number;
    }
  | {
      type: "error";
      sessionId: string;
      message: string;
      at: number;
    };

export type TranscriptItem = Extract<ClaudeEvent, { type: "message" }> & {
  id: string;
};

export type GitStatusFile = {
  path: string;
  index: string;
  workingTree: string;
};

export type GitStatus = {
  branch: string | null;
  ahead: number;
  behind: number;
  files: GitStatusFile[];
  isRepo: boolean;
};

export type DiffFile = {
  path: string;
  diff: string;
  additions: number;
  deletions: number;
};

export type CheckpointFile = {
  path: string;
  status: "added" | "deleted" | "modified";
  diff: string;
  additions: number;
  deletions: number;
  accepted: boolean;
  rejected: boolean;
};

export type CheckpointRecord = {
  id: string;
  projectPath: string;
  sessionId?: string;
  label: string;
  status: "pending" | "accepted" | "rejected" | "empty";
  createdAt: number;
  finalizedAt?: number;
  files: CheckpointFile[];
};

export type TerminalEvent =
  | { type: "data"; terminalId: string; data: string }
  | { type: "exit"; terminalId: string; code: number | null };

export type BridgeHealth = {
  mode: WorkbenchSettings["claudeMode"];
  resolvedMode: "sdk" | "cli" | "unavailable";
  claudePath: string;
  claudeVersion?: string;
  sdkAvailable: boolean;
  settingsDetected: boolean;
  baseUrlDetected: boolean;
  tokenDetected: boolean;
  notes: string[];
};

export type AppLogSnapshot = {
  path: string;
  size: number;
  updatedAt: number | null;
  lines: string[];
};

export type SessionTranscript = {
  sessionId: string;
  items: TranscriptItem[];
};
