import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import path from "node:path";
import chokidar, { type FSWatcher } from "chokidar";
import type { FileWatchEvent } from "../../shared/types";
import { resolveWorkspaceRoot } from "./files";

type WatchRecord = {
  id: string;
  projectPath: string;
  watcher: FSWatcher;
};

const IGNORED_SEGMENTS = new Set([
  ".cache",
  ".git",
  ".hg",
  ".idea",
  ".mypy_cache",
  ".next",
  ".parcel-cache",
  ".pytest_cache",
  ".ruff_cache",
  ".svn",
  ".tox",
  ".turbo",
  ".venv",
  ".vite",
  ".vscode",
  "__pycache__",
  "build",
  "checkpoints",
  "coverage",
  "dist",
  "env",
  "models",
  "node_modules",
  "out",
  "target",
  "temp",
  "tmp",
  "venv"
]);

function isIgnoredPath(candidatePath: string): boolean {
  const normalized = candidatePath.split(path.sep).join("/");
  return normalized.split("/").some((segment) => {
    if (!segment) return false;
    if (IGNORED_SEGMENTS.has(segment)) return true;
    return segment.startsWith(".");
  });
}

export class FileWatcherService extends EventEmitter {
  private readonly watchers = new Map<string, WatchRecord>();

  onEvent(callback: (event: FileWatchEvent) => void): void {
    this.on("event", callback);
  }

  async watch(projectPath: string): Promise<string> {
    const root = await resolveWorkspaceRoot(projectPath);
    const existing = [...this.watchers.values()].find((record) => record.projectPath === root);
    if (existing) {
      return existing.id;
    }

    const id = randomUUID();
    const watcher = chokidar.watch(root, {
      cwd: root,
      depth: 5,
      ignored: (candidatePath) => isIgnoredPath(candidatePath),
      ignoreInitial: true,
      awaitWriteFinish: {
        stabilityThreshold: 120,
        pollInterval: 40
      }
    });

    const emit = (kind: FileWatchEvent["kind"], changedPath: string): void => {
      const relativePath = changedPath.split(path.sep).join("/");
      if (!relativePath || isIgnoredPath(relativePath)) return;
      this.emit("event", {
        projectPath: root,
        relativePath,
        kind,
        at: Date.now()
      } satisfies FileWatchEvent);
    };

    watcher.on("add", (changedPath) => emit("add", changedPath));
    watcher.on("change", (changedPath) => emit("change", changedPath));
    watcher.on("unlink", (changedPath) => emit("unlink", changedPath));

    this.watchers.set(id, { id, projectPath: root, watcher });
    return id;
  }

  async unwatch(watchId: string): Promise<void> {
    const record = this.watchers.get(watchId);
    if (!record) return;
    this.watchers.delete(watchId);
    await record.watcher.close();
  }

  async unwatchAll(): Promise<void> {
    await Promise.all([...this.watchers.keys()].map((watchId) => this.unwatch(watchId)));
  }
}
