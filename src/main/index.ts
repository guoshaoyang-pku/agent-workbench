import { app, BrowserWindow, dialog, ipcMain } from "electron";
import { join } from "node:path";
import { ipcChannels } from "../shared/ipc";
import type { ClaudeEvent, TranscriptItem, WorkbenchSettings } from "../shared/types";
import { AppLogService } from "./services/appLog";
import { CheckpointService } from "./services/checkpoints";
import { ClaudeBridge } from "./services/claude/ClaudeBridge";
import { FileService } from "./services/files";
import { FileWatcherService } from "./services/fileWatcher";
import { GitService } from "./services/git";
import { ProjectStore } from "./services/projectStore";
import { TerminalService } from "./services/terminal";

const isDev = Boolean(process.env.ELECTRON_RENDERER_URL);

let mainWindow: BrowserWindow | null = null;

const projectStore = new ProjectStore();
const fileService = new FileService();
const fileWatcher = new FileWatcherService();
const gitService = new GitService();
const checkpointService = new CheckpointService();
const appLog = new AppLogService();
const claudeBridge = new ClaudeBridge({ settingsProvider: projectStore, logger: appLog.logger("claude") });
const terminalService = new TerminalService();

const sendToRenderer = (channel: string, payload: unknown): void => {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  mainWindow.webContents.send(channel, payload);
};

claudeBridge.onEvent((event) => {
  void persistClaudeEvent(event);
  if (event.type === "status") {
    appLog.info("Claude status changed", {
      sessionId: event.sessionId,
      status: event.status,
      detail: event.detail
    });
  }
  if (event.type === "error") {
    appLog.error("Claude event error", {
      sessionId: event.sessionId,
      message: event.message
    });
  }
  sendToRenderer(ipcChannels.claudeEvents, event);
});
terminalService.onEvent((event) => {
  if (event.type === "exit") {
    appLog.info("Terminal exited", { terminalId: event.terminalId, code: event.code });
  }
  sendToRenderer(ipcChannels.terminalEvents, event);
});
fileWatcher.onEvent((event) => sendToRenderer(ipcChannels.filesEvents, event));

process.on("uncaughtExceptionMonitor", (error) => {
  appLog.fatal("Uncaught exception", { error });
});

process.on("unhandledRejection", (reason) => {
  appLog.error("Unhandled rejection", { reason });
});

async function persistClaudeEvent(event: ClaudeEvent): Promise<void> {
  if (event.type === "session") {
    await projectStore.upsertClaudeSession(event.session);
    return;
  }

  if (event.type === "message") {
    await projectStore.appendTranscriptItem(toTranscriptItem(event));
  }
}

function toTranscriptItem(event: Extract<ClaudeEvent, { type: "message" }>): TranscriptItem {
  return {
    id: `${event.sessionId}-${event.at}-${Math.random().toString(16).slice(2)}`,
    type: "message",
    sessionId: event.sessionId,
    role: event.role,
    text: event.text,
    at: event.at
  };
}

async function runClaudeTurn(
  sessionId: string,
  prompt: string,
  mode: "send" | "continue"
): Promise<void> {
  const session = await projectStore.getClaudeSession(sessionId);
  appLog.info(mode === "continue" ? "Claude continue requested" : "Claude message requested", {
    sessionId,
    promptLength: prompt.length,
    projectPath: session?.projectPath
  });
  if (session) {
    await claudeBridge.hydrateSession(session);
  }
  const checkpoint = session
    ? await checkpointService.create(session.projectPath, "Claude turn", session.id)
    : null;
  try {
    if (mode === "continue") {
      await claudeBridge.continueSession(sessionId, prompt);
    } else {
      await claudeBridge.sendMessage(sessionId, prompt);
    }
  } finally {
    if (checkpoint) {
      await checkpointService.finalize(checkpoint.id);
    }
  }
}

async function createWindow(): Promise<void> {
  appLog.info("Creating main window");
  mainWindow = new BrowserWindow({
    width: 1480,
    height: 960,
    minWidth: 1120,
    minHeight: 720,
    title: "Claude Code Workbench",
    backgroundColor: "#111318",
    trafficLightPosition: { x: 16, y: 14 },
    titleBarStyle: "hiddenInset",
    webPreferences: {
      preload: join(__dirname, "../preload/index.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      v8CacheOptions: "none"
    }
  });

  if (!isDev) {
    await mainWindow.webContents.session.clearCodeCaches({}).catch((error: unknown) => {
      appLog.warn("Failed to clear renderer code cache", { error });
    });
  }

  if (isDev && process.env.ELECTRON_RENDERER_URL) {
    void mainWindow.loadURL(process.env.ELECTRON_RENDERER_URL);
    mainWindow.webContents.openDevTools({ mode: "detach" });
  } else {
    void mainWindow.loadFile(join(__dirname, "../renderer/index.html"));
  }

  mainWindow.webContents.on("render-process-gone", (_event, details) => {
    appLog.error("Renderer process gone", {
      reason: details.reason,
      exitCode: details.exitCode
    });
  });

  mainWindow.webContents.on("did-fail-load", (_event, errorCode, errorDescription, validatedURL) => {
    appLog.error("Renderer failed to load", {
      errorCode,
      errorDescription,
      validatedURL
    });
  });
}

function registerIpc(): void {
  ipcMain.handle(ipcChannels.projectsList, () => projectStore.listProjects());

  ipcMain.handle(ipcChannels.projectsOpenDialog, async () => {
    const result = mainWindow
      ? await dialog.showOpenDialog(mainWindow, {
          title: "Open project folder",
          properties: ["openDirectory", "createDirectory"]
        })
      : await dialog.showOpenDialog({
          title: "Open project folder",
          properties: ["openDirectory", "createDirectory"]
        });
    if (result.canceled || !result.filePaths[0]) return null;
    appLog.info("Project selected from open dialog", { projectPath: result.filePaths[0] });
    return projectStore.addProject(result.filePaths[0]);
  });

  ipcMain.handle(ipcChannels.projectsAddPath, (_event, projectPath: string) => {
    appLog.info("Project added by path", { projectPath });
    return projectStore.addProject(projectPath);
  });

  ipcMain.handle(ipcChannels.projectsRemove, (_event, projectId: string) => {
    return projectStore.removeProject(projectId);
  });

  ipcMain.handle(ipcChannels.settingsGet, () => projectStore.getSettings());
  ipcMain.handle(ipcChannels.settingsUpdate, (_event, settings: Partial<WorkbenchSettings>) => {
    appLog.info("Settings updated", {
      claudePathChanged: typeof settings.claudePath === "string",
      claudeMode: settings.claudeMode,
      permissionMode: settings.permissionMode,
      theme: settings.theme
    });
    return projectStore.updateSettings(settings);
  });
  ipcMain.handle(ipcChannels.settingsDiagnose, () => claudeBridge.diagnose());
  ipcMain.handle(ipcChannels.logsRead, (_event, lines?: number) => appLog.readSnapshot(lines));
  ipcMain.handle(ipcChannels.logsReveal, () => appLog.reveal());
  ipcMain.handle(ipcChannels.logsClear, () => appLog.clear());

  ipcMain.handle(ipcChannels.filesTree, (_event, projectPath: string, options = {}) => {
    return fileService.tree(projectPath, options);
  });
  ipcMain.handle(
    ipcChannels.filesRead,
    (_event, projectPath: string, relativePath: string) => {
      return fileService.read(projectPath, relativePath);
    }
  );
  ipcMain.handle(
    ipcChannels.filesWrite,
    (
      _event,
      projectPath: string,
      relativePath: string,
      content: string,
      expectedMtimeMs?: number
    ) => {
      return fileService.write(projectPath, relativePath, content, expectedMtimeMs);
    }
  );
  ipcMain.handle(
    ipcChannels.filesCreateFile,
    (_event, projectPath: string, relativePath: string, content?: string) => {
      appLog.info("Creating workspace file", { projectPath, relativePath });
      return fileService.createFile(projectPath, relativePath, content);
    }
  );
  ipcMain.handle(
    ipcChannels.filesCreateDirectory,
    (_event, projectPath: string, relativePath: string) => {
      appLog.info("Creating workspace directory", { projectPath, relativePath });
      return fileService.createDirectory(projectPath, relativePath);
    }
  );
  ipcMain.handle(
    ipcChannels.filesRename,
    (_event, projectPath: string, relativePath: string, newRelativePath: string) => {
      appLog.info("Renaming workspace path", { projectPath, relativePath, newRelativePath });
      return fileService.rename(projectPath, relativePath, newRelativePath);
    }
  );
  ipcMain.handle(ipcChannels.filesDelete, (_event, projectPath: string, relativePath: string) => {
    appLog.info("Deleting workspace path", { projectPath, relativePath });
    return fileService.delete(projectPath, relativePath);
  });
  ipcMain.handle(
    ipcChannels.filesReveal,
    (_event, projectPathOrAbsolutePath: string, relativePath?: string) => {
      if (relativePath) {
        return fileService.reveal(projectPathOrAbsolutePath, relativePath);
      }
      return fileService.revealAbsolute(projectPathOrAbsolutePath);
    }
  );
  ipcMain.handle(
    ipcChannels.filesOpenExternal,
    (_event, projectPath: string, relativePath: string) => {
      appLog.info("Opening file externally", { projectPath, relativePath });
      return fileService.openExternal(projectPath, relativePath);
    }
  );
  ipcMain.handle(ipcChannels.filesWatch, (_event, projectPath: string) => {
    return fileWatcher.watch(projectPath);
  });
  ipcMain.handle(ipcChannels.filesUnwatch, (_event, watchId: string) => {
    return fileWatcher.unwatch(watchId);
  });

  ipcMain.handle(ipcChannels.gitStatus, (_event, projectPath: string) => {
    return gitService.status(projectPath);
  });
  ipcMain.handle(ipcChannels.gitDiff, (_event, projectPath: string) => {
    return gitService.diff(projectPath);
  });
  ipcMain.handle(ipcChannels.gitDiscardFile, (_event, projectPath: string, relativePath: string) => {
    return gitService.discardFile(projectPath, relativePath);
  });

  ipcMain.handle(ipcChannels.checkpointsList, (_event, projectPath: string) => {
    return checkpointService.list(projectPath);
  });
  ipcMain.handle(
    ipcChannels.checkpointsCreate,
    (_event, projectPath: string, label?: string, sessionId?: string) => {
      return checkpointService.create(projectPath, label, sessionId);
    }
  );
  ipcMain.handle(ipcChannels.checkpointsFinalize, (_event, checkpointId: string) => {
    return checkpointService.finalize(checkpointId);
  });
  ipcMain.handle(
    ipcChannels.checkpointsAccept,
    (_event, checkpointId: string, relativePath?: string) => {
      return checkpointService.accept(checkpointId, relativePath);
    }
  );
  ipcMain.handle(
    ipcChannels.checkpointsReject,
    (_event, checkpointId: string, relativePath?: string) => {
      return checkpointService.reject(checkpointId, relativePath);
    }
  );

  ipcMain.handle(ipcChannels.claudeListSessions, (_event, projectPath: string) => {
    return projectStore.listClaudeSessions(projectPath);
  });
  ipcMain.handle(ipcChannels.claudeTranscript, (_event, sessionId: string) => {
    return projectStore.listTranscript(sessionId);
  });
  ipcMain.handle(ipcChannels.claudeStartSession, async (_event, projectPath: string, title?: string) => {
    const session = await claudeBridge.startSession(projectPath, title);
    appLog.info("Claude session started", {
      sessionId: session.id,
      projectPath: session.projectPath,
      adapter: session.adapter
    });
    await projectStore.upsertClaudeSession(session);
    return session;
  });
  ipcMain.handle(ipcChannels.claudeRenameSession, async (_event, sessionId: string, title: string) => {
    const session = await projectStore.renameClaudeSession(sessionId, title);
    const bridgeSession = claudeBridge.renameSession(session.id, session.title);
    appLog.info("Claude session renamed", {
      sessionId: session.id,
      projectPath: session.projectPath
    });
    return bridgeSession ?? session;
  });
  ipcMain.handle(ipcChannels.claudeSendMessage, (_event, sessionId: string, prompt: string) =>
    runClaudeTurn(sessionId, prompt, "send")
  );
  ipcMain.handle(ipcChannels.claudeContinueSession, (_event, sessionId: string, prompt: string) =>
    runClaudeTurn(sessionId, prompt, "continue")
  );
  ipcMain.handle(ipcChannels.claudePause, async (_event, sessionId: string) => {
    const session = await projectStore.getClaudeSession(sessionId);
    appLog.info("Claude pause requested", {
      sessionId,
      projectPath: session?.projectPath
    });
    if (session) {
      await claudeBridge.hydrateSession(session);
    }
    return claudeBridge.pause(sessionId);
  });
  ipcMain.handle(ipcChannels.claudeCancel, (_event, sessionId: string) => {
    return claudeBridge.cancel(sessionId);
  });

  ipcMain.handle(ipcChannels.terminalCreate, (_event, projectPath: string) => {
    return terminalService.create(projectPath).then((terminal) => terminal.terminalId);
  });
  ipcMain.handle(ipcChannels.terminalWrite, (_event, terminalId: string, data: string) => {
    return terminalService.write(terminalId, data);
  });
  ipcMain.handle(
    ipcChannels.terminalResize,
    (_event, terminalId: string, cols: number, rows: number) => {
      return terminalService.resize(terminalId, cols, rows);
    }
  );
  ipcMain.handle(ipcChannels.terminalDestroy, (_event, terminalId: string) => {
    return terminalService.destroy(terminalId);
  });
}

app.whenReady().then(() => {
  appLog.info("App ready", { version: app.getVersion(), isDev });
  registerIpc();
  void createWindow();

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) void createWindow();
  });
});

app.on("window-all-closed", () => {
  appLog.info("All windows closed");
  terminalService.destroyAll();
  claudeBridge.cancelAll();
  void fileWatcher.unwatchAll();
  if (process.platform !== "darwin") app.quit();
});
