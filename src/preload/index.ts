import { contextBridge, ipcRenderer } from "electron";
import { ipcChannels } from "../shared/ipc";
import type {
  AppLogSnapshot,
  BridgeHealth,
  CheckpointRecord,
  ClaudeEvent,
  ClaudeSession,
  DiffFile,
  FileNode,
  FileOperationResult,
  FileReadResult,
  FileTreeOptions,
  FileWatchEvent,
  FileWriteResult,
  GitStatus,
  ProjectRecord,
  TerminalEvent,
  TranscriptItem,
  WorkbenchSettings
} from "../shared/types";

type Unsubscribe = () => void;

const invoke = <T>(channel: string, ...args: unknown[]): Promise<T> => {
  return ipcRenderer.invoke(channel, ...args) as Promise<T>;
};

const subscribe = <T>(channel: string, callback: (payload: T) => void): Unsubscribe => {
  const listener = (_event: Electron.IpcRendererEvent, payload: T): void => callback(payload);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
};

const api = {
  projects: {
    list: (): Promise<ProjectRecord[]> => invoke(ipcChannels.projectsList),
    openDialog: (): Promise<ProjectRecord | null> => invoke(ipcChannels.projectsOpenDialog),
    addPath: (projectPath: string): Promise<ProjectRecord> =>
      invoke(ipcChannels.projectsAddPath, projectPath),
    remove: (projectId: string): Promise<ProjectRecord[]> =>
      invoke(ipcChannels.projectsRemove, projectId)
  },
  settings: {
    get: (): Promise<WorkbenchSettings> => invoke(ipcChannels.settingsGet),
    update: (settings: Partial<WorkbenchSettings>): Promise<WorkbenchSettings> =>
      invoke(ipcChannels.settingsUpdate, settings),
    diagnose: (): Promise<BridgeHealth> => invoke(ipcChannels.settingsDiagnose)
  },
  logs: {
    read: (lines?: number): Promise<AppLogSnapshot> => invoke(ipcChannels.logsRead, lines),
    reveal: (): Promise<void> => invoke(ipcChannels.logsReveal),
    clear: (): Promise<AppLogSnapshot> => invoke(ipcChannels.logsClear)
  },
  files: {
    tree: (projectPath: string, options?: FileTreeOptions): Promise<FileNode[]> =>
      invoke(ipcChannels.filesTree, projectPath, options),
    read: (projectPath: string, relativePath: string): Promise<FileReadResult> =>
      invoke(ipcChannels.filesRead, projectPath, relativePath),
    write: (
      projectPath: string,
      relativePath: string,
      content: string,
      expectedMtimeMs?: number
    ): Promise<FileWriteResult> =>
      invoke(ipcChannels.filesWrite, projectPath, relativePath, content, expectedMtimeMs),
    createFile: (
      projectPath: string,
      relativePath: string,
      content?: string
    ): Promise<FileOperationResult> =>
      invoke(ipcChannels.filesCreateFile, projectPath, relativePath, content),
    createDirectory: (projectPath: string, relativePath: string): Promise<FileOperationResult> =>
      invoke(ipcChannels.filesCreateDirectory, projectPath, relativePath),
    rename: (
      projectPath: string,
      relativePath: string,
      newRelativePath: string
    ): Promise<FileOperationResult> =>
      invoke(ipcChannels.filesRename, projectPath, relativePath, newRelativePath),
    delete: (projectPath: string, relativePath: string): Promise<FileOperationResult> =>
      invoke(ipcChannels.filesDelete, projectPath, relativePath),
    reveal: (absolutePath: string): Promise<void> => invoke(ipcChannels.filesReveal, absolutePath),
    openExternal: (projectPath: string, relativePath: string): Promise<void> =>
      invoke(ipcChannels.filesOpenExternal, projectPath, relativePath),
    watch: (projectPath: string): Promise<string> => invoke(ipcChannels.filesWatch, projectPath),
    unwatch: (watchId: string): Promise<void> => invoke(ipcChannels.filesUnwatch, watchId),
    onEvent: (callback: (event: FileWatchEvent) => void): Unsubscribe =>
      subscribe(ipcChannels.filesEvents, callback)
  },
  git: {
    status: (projectPath: string): Promise<GitStatus> => invoke(ipcChannels.gitStatus, projectPath),
    diff: (projectPath: string): Promise<DiffFile[]> => invoke(ipcChannels.gitDiff, projectPath),
    discardFile: (projectPath: string, relativePath: string): Promise<void> =>
      invoke(ipcChannels.gitDiscardFile, projectPath, relativePath)
  },
  checkpoints: {
    list: (projectPath: string): Promise<CheckpointRecord[]> =>
      invoke(ipcChannels.checkpointsList, projectPath),
    create: (projectPath: string, label?: string, sessionId?: string): Promise<CheckpointRecord> =>
      invoke(ipcChannels.checkpointsCreate, projectPath, label, sessionId),
    finalize: (checkpointId: string): Promise<CheckpointRecord> =>
      invoke(ipcChannels.checkpointsFinalize, checkpointId),
    accept: (checkpointId: string, relativePath?: string): Promise<CheckpointRecord> =>
      invoke(ipcChannels.checkpointsAccept, checkpointId, relativePath),
    reject: (checkpointId: string, relativePath?: string): Promise<CheckpointRecord> =>
      invoke(ipcChannels.checkpointsReject, checkpointId, relativePath)
  },
  claude: {
    listSessions: (projectPath: string): Promise<ClaudeSession[]> =>
      invoke(ipcChannels.claudeListSessions, projectPath),
    transcript: (sessionId: string): Promise<TranscriptItem[]> =>
      invoke(ipcChannels.claudeTranscript, sessionId),
    startSession: (projectPath: string, title?: string): Promise<ClaudeSession> =>
      invoke(ipcChannels.claudeStartSession, projectPath, title),
    renameSession: (sessionId: string, title: string): Promise<ClaudeSession> =>
      invoke(ipcChannels.claudeRenameSession, sessionId, title),
    sendMessage: (sessionId: string, prompt: string): Promise<void> =>
      invoke(ipcChannels.claudeSendMessage, sessionId, prompt),
    continueSession: (sessionId: string, prompt: string): Promise<void> =>
      invoke(ipcChannels.claudeContinueSession, sessionId, prompt),
    pause: (sessionId: string): Promise<void> => invoke(ipcChannels.claudePause, sessionId),
    cancel: (sessionId: string): Promise<void> => invoke(ipcChannels.claudeCancel, sessionId),
    onEvent: (callback: (event: ClaudeEvent) => void): Unsubscribe =>
      subscribe(ipcChannels.claudeEvents, callback)
  },
  terminal: {
    create: (projectPath: string): Promise<string> => invoke(ipcChannels.terminalCreate, projectPath),
    write: (terminalId: string, data: string): Promise<void> =>
      invoke(ipcChannels.terminalWrite, terminalId, data),
    resize: (terminalId: string, cols: number, rows: number): Promise<void> =>
      invoke(ipcChannels.terminalResize, terminalId, cols, rows),
    destroy: (terminalId: string): Promise<void> =>
      invoke(ipcChannels.terminalDestroy, terminalId),
    onEvent: (callback: (event: TerminalEvent) => void): Unsubscribe =>
      subscribe(ipcChannels.terminalEvents, callback)
  }
};

contextBridge.exposeInMainWorld("workbench", api);

export type WorkbenchApi = typeof api;
