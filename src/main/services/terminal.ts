import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import os from "node:os";
import { ipcMain as defaultIpcMain, type IpcMain, type WebContents } from "electron";
import { ipcChannels } from "../../shared/ipc";
import type { TerminalEvent } from "../../shared/types";
import { resolveWorkspacePath, resolveWorkspaceRoot } from "./files";

type TerminalBackend = "pty" | "pipe";

type PtyProcess = {
  write(data: string): void;
  resize(cols: number, rows: number): void;
  kill(signal?: string): void;
  onData(callback: (data: string) => void): void;
  onExit(callback: (event: { exitCode: number | null }) => void): void;
};

type TerminalSession = {
  id: string;
  backend: TerminalBackend;
  cwd: string;
  shell: string;
  pty?: PtyProcess;
  child?: ChildProcessWithoutNullStreams;
  owner?: WebContents;
};

export type TerminalCreateOptions = {
  projectPath: string;
  cwd?: string;
  shell?: string;
  cols?: number;
  rows?: number;
  env?: Record<string, string | undefined>;
};

export type TerminalCreateResult = {
  terminalId: string;
  backend: TerminalBackend;
  cwd: string;
  shell: string;
};

export class TerminalService extends EventEmitter {
  private readonly sessions = new Map<string, TerminalSession>();

  onEvent(callback: (event: TerminalEvent) => void): void {
    this.on("event", callback);
  }

  create(projectPath: string): Promise<TerminalCreateResult> {
    return this.createTerminal({ projectPath });
  }

  async createTerminal(options: TerminalCreateOptions, owner?: WebContents): Promise<TerminalCreateResult> {
    const cwd = await resolveTerminalCwd(options);
    const shell = options.shell || defaultShell();
    const cols = clampInteger(options.cols, 20, 500, 100);
    const rows = clampInteger(options.rows, 5, 200, 30);
    const env = sanitizeEnv(options.env);
    const terminalId = randomUUID();

    const ptyModule = await loadNodePty();
    if (ptyModule) {
      const pty = ptyModule.spawn(shell, [], {
        name: "xterm-256color",
        cols,
        rows,
        cwd,
        env
      });

      const session: TerminalSession = {
        id: terminalId,
        backend: "pty",
        cwd,
        shell,
        pty,
        owner
      };
      this.sessions.set(terminalId, session);

      pty.onData((data) => this.emitTerminalEvent(session, { type: "data", terminalId, data }));
      pty.onExit((event) => {
        this.sessions.delete(terminalId);
        this.emitTerminalEvent(session, { type: "exit", terminalId, code: event.exitCode });
      });

      return { terminalId, backend: "pty", cwd, shell };
    }

    const child = spawn(shell, [], {
      cwd,
      env,
      stdio: "pipe"
    });

    const session: TerminalSession = {
      id: terminalId,
      backend: "pipe",
      cwd,
      shell,
      child,
      owner
    };
    this.sessions.set(terminalId, session);

    child.stdout.on("data", (data: Buffer) => this.emitTerminalEvent(session, { type: "data", terminalId, data: data.toString("utf8") }));
    child.stderr.on("data", (data: Buffer) => this.emitTerminalEvent(session, { type: "data", terminalId, data: data.toString("utf8") }));
    child.on("exit", (code) => {
      this.sessions.delete(terminalId);
      this.emitTerminalEvent(session, { type: "exit", terminalId, code });
    });
    child.on("error", (error) => {
      this.emitTerminalEvent(session, { type: "data", terminalId, data: `${error.message}\n` });
    });

    return { terminalId, backend: "pipe", cwd, shell };
  }

  write(terminalId: string, data: string): void {
    const session = this.requireSession(terminalId);
    if (session.pty) {
      session.pty.write(data);
      return;
    }

    session.child?.stdin.write(data.replace(/\r/g, "\n"));
  }

  resize(terminalId: string, cols: number, rows: number): void {
    const session = this.requireSession(terminalId);
    if (!session.pty) {
      return;
    }

    session.pty.resize(clampInteger(cols, 20, 500, 100), clampInteger(rows, 5, 200, 30));
  }

  destroy(terminalId: string): void {
    const session = this.requireSession(terminalId);
    this.sessions.delete(terminalId);

    if (session.pty) {
      session.pty.kill();
      return;
    }

    session.child?.kill();
  }

  destroyAll(): void {
    for (const terminalId of [...this.sessions.keys()]) {
      this.destroy(terminalId);
    }
  }

  private requireSession(terminalId: string): TerminalSession {
    const session = this.sessions.get(terminalId);
    if (!session) {
      throw new Error(`Unknown terminal: ${terminalId}`);
    }
    return session;
  }

  private emitTerminalEvent(session: TerminalSession, event: TerminalEvent): void {
    this.emit("event", event);
    if (!session.owner?.isDestroyed()) {
      session.owner?.send(ipcChannels.terminalEvents, event);
    }
  }
}

export function createTerminalService(): TerminalService {
  return new TerminalService();
}

export function registerTerminalHandlers(
  service = createTerminalService(),
  ipcMain: IpcMain = defaultIpcMain
): TerminalService {
  ipcMain.handle(ipcChannels.terminalCreate, (event, args: TerminalCreateOptions) => service.createTerminal(args, event.sender));
  ipcMain.handle(ipcChannels.terminalWrite, (_event, args: { terminalId: string; data: string }) => service.write(args.terminalId, args.data));
  ipcMain.handle(ipcChannels.terminalResize, (_event, args: { terminalId: string; cols: number; rows: number }) =>
    service.resize(args.terminalId, args.cols, args.rows)
  );
  ipcMain.handle(ipcChannels.terminalDestroy, (_event, args: { terminalId: string }) => service.destroy(args.terminalId));
  return service;
}

async function resolveTerminalCwd(options: TerminalCreateOptions): Promise<string> {
  const root = await resolveWorkspaceRoot(options.projectPath);
  if (!options.cwd) {
    return root;
  }

  const scoped = await resolveWorkspacePath(root, options.cwd, { mustExist: true });
  return scoped.absolutePath;
}

async function loadNodePty(): Promise<{ spawn: (...args: unknown[]) => PtyProcess } | null> {
  try {
    const packageName = "node-pty";
    const module = (await import(/* @vite-ignore */ packageName)) as { spawn?: (...args: unknown[]) => PtyProcess; default?: { spawn?: (...args: unknown[]) => PtyProcess } };
    const spawnPty = module.spawn ?? module.default?.spawn;
    return spawnPty ? { spawn: spawnPty } : null;
  } catch {
    return null;
  }
}

function defaultShell(): string {
  if (process.platform === "win32") {
    return process.env.ComSpec ?? "cmd.exe";
  }
  return process.env.SHELL ?? (os.platform() === "darwin" ? "/bin/zsh" : "/bin/sh");
}

function sanitizeEnv(env: TerminalCreateOptions["env"]): NodeJS.ProcessEnv {
  const cleanEnv: NodeJS.ProcessEnv = { ...process.env };
  if (!env) {
    return cleanEnv;
  }

  for (const [key, value] of Object.entries(env)) {
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) && typeof value === "string") {
      cleanEnv[key] = value;
    }
  }

  return cleanEnv;
}

function clampInteger(value: number | undefined, min: number, max: number, fallback: number): number {
  if (!Number.isFinite(value)) {
    return fallback;
  }

  return Math.min(max, Math.max(min, Math.floor(value as number)));
}
