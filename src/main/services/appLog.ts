import { app } from "electron";
import { appendFile, mkdir, readFile, rename, stat, truncate } from "node:fs/promises";
import { appendFileSync, mkdirSync, renameSync, statSync, truncateSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AppLogSnapshot } from "../../shared/types";
import { redactSensitive, redactText } from "./claude/redaction";

const DEFAULT_MAX_LOG_BYTES = 2 * 1024 * 1024;
const DEFAULT_TAIL_LINES = 240;

type LogLevel = "debug" | "info" | "warn" | "error";

type AppLogOptions = {
  filePath?: string;
  maxBytes?: number;
};

type LogMeta = Record<string, unknown>;

export class AppLogService {
  private readonly explicitFilePath?: string;
  private readonly maxBytes: number;
  private writeQueue: Promise<void> = Promise.resolve();

  constructor(options: AppLogOptions = {}) {
    this.explicitFilePath = options.filePath ?? process.env.CCW_LOG_PATH;
    this.maxBytes = options.maxBytes ?? DEFAULT_MAX_LOG_BYTES;
  }

  get path(): string {
    return this.explicitFilePath ? path.resolve(this.explicitFilePath) : defaultLogPath();
  }

  debug(message: string, meta?: LogMeta): void {
    this.enqueue("debug", "app", message, meta);
  }

  info(message: string, meta?: LogMeta): void {
    this.enqueue("info", "app", message, meta);
  }

  warn(message: string, meta?: LogMeta): void {
    this.enqueue("warn", "app", message, meta);
  }

  error(message: string, meta?: LogMeta): void {
    this.enqueue("error", "app", message, meta);
  }

  logger(scope: string): Pick<Console, "debug" | "info" | "warn" | "error"> {
    return {
      debug: (...items: unknown[]) => this.enqueue("debug", scope, joinLogItems(items)),
      info: (...items: unknown[]) => this.enqueue("info", scope, joinLogItems(items)),
      warn: (...items: unknown[]) => this.enqueue("warn", scope, joinLogItems(items)),
      error: (...items: unknown[]) => this.enqueue("error", scope, joinLogItems(items))
    };
  }

  fatal(message: string, meta?: LogMeta): void {
    const line = formatLine("error", "fatal", message, meta);
    const filePath = this.path;
    try {
      mkdirSync(path.dirname(filePath), { recursive: true });
      rotateIfNeededSync(filePath, this.maxBytes);
      appendFileSync(filePath, line, "utf8");
    } catch {
      // Fatal logging must never make the original crash path worse.
    }
  }

  async readSnapshot(lines = DEFAULT_TAIL_LINES): Promise<AppLogSnapshot> {
    await this.writeQueue.catch(() => undefined);
    const filePath = this.path;
    const fileStats = await stat(filePath).catch((error: unknown) => {
      if (isNotFoundError(error)) {
        return null;
      }
      throw error;
    });

    if (!fileStats?.isFile()) {
      return {
        path: filePath,
        size: 0,
        updatedAt: null,
        lines: []
      };
    }

    const content = redactText(await readFile(filePath, "utf8"));
    return {
      path: filePath,
      size: fileStats.size,
      updatedAt: fileStats.mtimeMs,
      lines: tailLines(content, lines)
    };
  }

  async clear(): Promise<AppLogSnapshot> {
    await this.writeQueue.catch(() => undefined);
    await mkdir(path.dirname(this.path), { recursive: true });
    await truncate(this.path, 0).catch((error: unknown) => {
      if (!isNotFoundError(error)) {
        throw error;
      }
    });
    this.info("Application log cleared");
    return this.readSnapshot();
  }

  async reveal(): Promise<void> {
    await mkdir(path.dirname(this.path), { recursive: true });
    await appendFile(this.path, "", "utf8");
    const { shell } = await import("electron");
    shell.showItemInFolder(this.path);
  }

  private enqueue(level: LogLevel, scope: string, message: string, meta?: LogMeta): void {
    const line = formatLine(level, scope, message, meta);
    this.writeQueue = this.writeQueue.catch(() => undefined).then(async () => {
      const filePath = this.path;
      await mkdir(path.dirname(filePath), { recursive: true });
      await rotateIfNeeded(filePath, this.maxBytes);
      await appendFile(filePath, line, "utf8");
    });
  }
}

function formatLine(level: LogLevel, scope: string, message: string, meta?: LogMeta): string {
  const cleanScope = scope.replace(/[^a-z0-9_.-]/gi, "_").slice(0, 40) || "app";
  const cleanMessage = redactText(String(message)).replace(/\s+/g, " ").trim();
  const cleanMeta = meta && Object.keys(meta).length > 0 ? ` ${redactSensitive(meta)}` : "";
  return `[${new Date().toISOString()}] ${level.toUpperCase()} ${cleanScope} ${cleanMessage}${cleanMeta}\n`;
}

function joinLogItems(items: unknown[]): string {
  return items.map((item) => redactSensitive(item)).join(" ");
}

async function rotateIfNeeded(filePath: string, maxBytes: number): Promise<void> {
  const fileStats = await stat(filePath).catch((error: unknown) => {
    if (isNotFoundError(error)) {
      return null;
    }
    throw error;
  });

  if (!fileStats || fileStats.size <= maxBytes) {
    return;
  }

  await rename(filePath, `${filePath}.1`).catch((error: unknown) => {
    if (!isNotFoundError(error)) {
      throw error;
    }
  });
}

function rotateIfNeededSync(filePath: string, maxBytes: number): void {
  try {
    const fileStats = statSync(filePath);
    if (fileStats.size > maxBytes) {
      renameSync(filePath, `${filePath}.1`);
    }
  } catch (error) {
    if (!isNotFoundError(error)) {
      try {
        truncateSync(filePath, 0);
      } catch {
        // Best-effort fatal logging.
      }
    }
  }
}

function tailLines(content: string, lines: number): string[] {
  const normalized = content.trimEnd();
  if (!normalized) {
    return [];
  }
  return normalized.split(/\r?\n/).slice(-Math.max(1, Math.min(lines, 2_000)));
}

function defaultLogPath(): string {
  if (app?.isReady?.()) {
    return path.join(app.getPath("logs"), "workbench.log");
  }
  return path.join(os.homedir(), ".claude-code-workbench", "logs", "workbench.log");
}

function isNotFoundError(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}
