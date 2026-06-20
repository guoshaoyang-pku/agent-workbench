import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from "react";
import Editor from "@monaco-editor/react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import {
  Bot,
  Check,
  ChevronRight,
  Columns3,
  Copy,
  Eraser,
  FilePlus2,
  FileCode2,
  FolderOpen,
  FolderPlus,
  GitBranch,
  Loader2,
  Maximize2,
  Minimize2,
  PanelBottom,
  Pause,
  Pencil,
  Play,
  Plus,
  RefreshCcw,
  RotateCcw,
  Save,
  Search,
  Settings,
  TerminalSquare,
  Trash2,
  X
} from "lucide-react";
import type {
  AppLogSnapshot,
  BridgeHealth,
  CheckpointFile,
  CheckpointRecord,
  ClaudeEvent,
  ClaudeSession,
  DiffFile,
  FileNode,
  FileReadResult,
  FileTreeOptions,
  FileWatchEvent,
  GitStatus,
  ProjectRecord,
  TerminalEvent,
  TranscriptItem,
  WorkbenchSettings
} from "../../shared/types";

type OpenFile = FileReadResult & {
  binary?: boolean;
  draft: string;
  dirty: boolean;
  error?: string;
  externalChange?: boolean;
};

type FileActionMode = "new-file" | "new-folder" | "rename-file";

type FileActionState = {
  mode: FileActionMode;
  title: string;
  label: string;
  value: string;
};

type SessionRenameState = {
  sessionId: string;
  value: string;
};

type DrawerSize = "collapsed" | "normal" | "tall";
type WorkspaceMode = "claude" | "terminal";

const FAST_FILE_TREE_OPTIONS: FileTreeOptions = {
  maxDepth: 4,
  maxEntries: 1_200,
  detectBinary: false
};

const emptyStatus: GitStatus = {
  branch: null,
  ahead: 0,
  behind: 0,
  files: [],
  isRepo: false
};

const languageFromPath = (path: string): string => {
  const ext = path.split(".").pop()?.toLowerCase();
  if (!ext) return "plaintext";
  const map: Record<string, string> = {
    cjs: "javascript",
    css: "css",
    html: "html",
    js: "javascript",
    json: "json",
    jsx: "javascript",
    md: "markdown",
    mjs: "javascript",
    py: "python",
    rs: "rust",
    toml: "toml",
    ts: "typescript",
    tsx: "typescript",
    yaml: "yaml",
    yml: "yaml"
  };
  return map[ext] ?? "plaintext";
};

const markdownToHtml = (markdown: string): string => {
  const escaped = markdown
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
  return escaped
    .replace(/^### (.*)$/gm, "<h3>$1</h3>")
    .replace(/^## (.*)$/gm, "<h2>$1</h2>")
    .replace(/^# (.*)$/gm, "<h1>$1</h1>")
    .replace(/\*\*(.*?)\*\*/g, "<strong>$1</strong>")
    .replace(/`([^`]+)`/g, "<code>$1</code>")
    .replace(/\n\n/g, "</p><p>")
    .replace(/\n/g, "<br />");
};

const wait = (ms: number): Promise<void> => new Promise((resolve) => window.setTimeout(resolve, ms));

async function readTranscriptEventually(
  sessionId: string,
  isReady: (items: TranscriptItem[]) => boolean
): Promise<TranscriptItem[]> {
  let latest: TranscriptItem[] = [];
  for (let attempt = 0; attempt < 12; attempt += 1) {
    latest = await window.workbench.claude.transcript(sessionId);
    if (isReady(latest)) {
      return latest;
    }
    await wait(80);
  }
  return latest;
}

export function App(): ReactElement {
  const [projects, setProjects] = useState<ProjectRecord[]>([]);
  const [activeProject, setActiveProject] = useState<ProjectRecord | null>(null);
  const [settings, setSettings] = useState<WorkbenchSettings | null>(null);
  const [health, setHealth] = useState<BridgeHealth | null>(null);
  const [appLogs, setAppLogs] = useState<AppLogSnapshot | null>(null);
  const [logsBusy, setLogsBusy] = useState(false);
  const [fileTree, setFileTree] = useState<FileNode[]>([]);
  const [openFiles, setOpenFiles] = useState<OpenFile[]>([]);
  const [activeFilePath, setActiveFilePath] = useState<string | null>(null);
  const [sessions, setSessions] = useState<ClaudeSession[]>([]);
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null);
  const [transcript, setTranscript] = useState<TranscriptItem[]>([]);
  const [prompt, setPrompt] = useState("");
  const [gitStatus, setGitStatus] = useState<GitStatus>(emptyStatus);
  const [diffs, setDiffs] = useState<DiffFile[]>([]);
  const [diffsStale, setDiffsStale] = useState(true);
  const [diffsLoading, setDiffsLoading] = useState(false);
  const [checkpoints, setCheckpoints] = useState<CheckpointRecord[]>([]);
  const [acceptedDiffKeys, setAcceptedDiffKeys] = useState<Set<string>>(() => new Set());
  const [bottomTab, setBottomTab] = useState<"diff" | "terminal">("diff");
  const [workspaceMode, setWorkspaceMode] = useState<WorkspaceMode>("claude");
  const [drawerSize, setDrawerSize] = useState<DrawerSize>("normal");
  const [fileSearchQuery, setFileSearchQuery] = useState("");
  const [quickOpen, setQuickOpen] = useState(false);
  const [quickOpenQuery, setQuickOpenQuery] = useState("");
  const [markdownPreview, setMarkdownPreview] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [fileAction, setFileAction] = useState<FileActionState | null>(null);
  const [sessionRename, setSessionRename] = useState<SessionRenameState | null>(null);
  const [diagnosticsStatus, setDiagnosticsStatus] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [terminalId, setTerminalId] = useState<string | null>(null);
  const [terminalProjectPath, setTerminalProjectPath] = useState<string | null>(null);

  const terminalHostRef = useRef<HTMLDivElement | null>(null);
  const terminalRef = useRef<Terminal | null>(null);
  const terminalIdRef = useRef<string | null>(null);
  const terminalProjectPathRef = useRef<string | null>(null);
  const terminalCreateRequestRef = useRef(0);
  const fitRef = useRef<FitAddon | null>(null);
  const activeProjectRef = useRef<ProjectRecord | null>(null);
  const activeSessionIdRef = useRef<string | null>(null);
  const sessionProjectPathRef = useRef<Map<string, string>>(new Map());
  const sendingRef = useRef(false);
  const refreshRequestRef = useRef(0);
  const diffRequestRef = useRef(0);
  const refreshTimerRef = useRef<number | null>(null);

  const disposeTerminal = useCallback((destroyBackend = true): void => {
    terminalCreateRequestRef.current += 1;
    const currentTerminalId = terminalIdRef.current;
    if (destroyBackend && currentTerminalId) {
      void window.workbench.terminal.destroy(currentTerminalId).catch(() => undefined);
    }
    terminalRef.current?.dispose();
    terminalRef.current = null;
    fitRef.current = null;
    terminalIdRef.current = null;
    terminalProjectPathRef.current = null;
    setTerminalId(null);
    setTerminalProjectPath(null);
  }, []);

  const activeFile = useMemo(
    () => openFiles.find((file) => file.relativePath === activeFilePath) ?? null,
    [activeFilePath, openFiles]
  );

  const activeSession = useMemo(
    () => sessions.find((session) => session.id === activeSessionId) ?? null,
    [activeSessionId, sessions]
  );
  const activeSessionRunning = activeSession?.status === "running";
  const activeSessionPaused = activeSession?.status === "paused";
  const activeSessionCanContinue = activeSessionPaused && Boolean(activeSession?.providerSessionId);

  const pendingCheckpoints = useMemo(
    () => checkpoints.filter((checkpoint) => pendingCheckpointFiles(checkpoint).length > 0),
    [checkpoints]
  );

  const pendingCheckpointPaths = useMemo(
    () =>
      new Set(
        pendingCheckpoints.flatMap((checkpoint) =>
          pendingCheckpointFiles(checkpoint).map((file) => file.path)
        )
      ),
    [pendingCheckpoints]
  );

  const visibleDiffs = useMemo(
    () =>
      diffsStale
        ? []
        : diffs.filter(
            (file) => !acceptedDiffKeys.has(diffKey(file)) && !pendingCheckpointPaths.has(file.path)
          ),
    [acceptedDiffKeys, diffs, diffsStale, pendingCheckpointPaths]
  );

  const pendingCheckpointFileCount = useMemo(
    () =>
      pendingCheckpoints.reduce(
        (total, checkpoint) => total + pendingCheckpointFiles(checkpoint).length,
        0
      ),
    [pendingCheckpoints]
  );

  const visibleFileTree = useMemo(
    () => filterFileTree(fileTree, fileSearchQuery),
    [fileSearchQuery, fileTree]
  );

  const quickOpenResults = useMemo(() => {
    const normalizedQuery = quickOpenQuery.trim().toLowerCase();
    const files = flattenFileNodes(fileTree).filter((node) => node.kind === "file");
    const matched = normalizedQuery
      ? files.filter((node) => `${node.relativePath} ${node.name}`.toLowerCase().includes(normalizedQuery))
      : files;

    return matched
      .sort((left, right) => left.relativePath.localeCompare(right.relativePath, undefined, { sensitivity: "base" }))
      .slice(0, 80);
  }, [fileTree, quickOpenQuery]);

  useEffect(() => {
    activeProjectRef.current = activeProject;
  }, [activeProject]);

  useEffect(() => {
    const next = new Map(sessionProjectPathRef.current);
    for (const session of sessions) {
      next.set(session.id, session.projectPath);
    }
    sessionProjectPathRef.current = next;
  }, [sessions]);

  useEffect(() => {
    activeSessionIdRef.current = activeSessionId;
  }, [activeSessionId]);

  const refreshAppLogs = useCallback(async (): Promise<void> => {
    setLogsBusy(true);
    try {
      setAppLogs(await window.workbench.logs.read(160));
    } catch (logError) {
      setError(logError instanceof Error ? logError.message : String(logError));
    } finally {
      setLogsBusy(false);
    }
  }, []);

  const refreshProject = useCallback(async (project: ProjectRecord) => {
    const requestId = ++refreshRequestRef.current;
    const isCurrentProject = (): boolean =>
      requestId === refreshRequestRef.current && activeProjectRef.current?.path === project.path;

    const reportRefreshError = (refreshError: unknown): void => {
      if (!isCurrentProject()) return;
      setError(refreshError instanceof Error ? refreshError.message : String(refreshError));
    };

    const treeTask = window.workbench.files
      .tree(project.path, FAST_FILE_TREE_OPTIONS)
      .then((tree) => {
        if (isCurrentProject()) setFileTree(tree);
      })
      .catch(reportRefreshError);

    const gitTask = window.workbench.git
      .status(project.path)
      .then((status) => {
        if (!isCurrentProject()) return;
        setGitStatus(status);
      })
      .catch(reportRefreshError);

    const sessionsTask = window.workbench.claude
      .listSessions(project.path)
      .then((projectSessions) => {
        if (!isCurrentProject()) return;
        setSessions(projectSessions);
        setActiveSessionId((current) =>
          current && projectSessions.some((session) => session.id === current)
            ? current
            : projectSessions[0]?.id ?? null
        );
      })
      .catch(reportRefreshError);

    const checkpointsTask = window.workbench.checkpoints
      .list(project.path)
      .then((projectCheckpoints) => {
        if (isCurrentProject()) setCheckpoints(projectCheckpoints);
      })
      .catch(reportRefreshError);

    await Promise.allSettled([treeTask, gitTask, sessionsTask, checkpointsTask]);
  }, []);

  const loadGitDiffs = useCallback(async (
    project = activeProjectRef.current,
    reviewedPaths: string[] = []
  ): Promise<void> => {
    if (!project) return;
    const requestId = ++diffRequestRef.current;
    const isCurrentProject = (): boolean =>
      requestId === diffRequestRef.current && activeProjectRef.current?.path === project.path;
    const reviewedPathSet = new Set(reviewedPaths);

    setDiffsLoading(true);
    try {
      const [status, projectDiffs] = await Promise.all([
        window.workbench.git.status(project.path),
        window.workbench.git.diff(project.path)
      ]);
      if (!isCurrentProject()) return;
      setGitStatus(status);
      setDiffs(projectDiffs);
      setAcceptedDiffKeys((current) => {
        const next = new Set<string>();
        const activeKeys = new Set(projectDiffs.map(diffKey));
        for (const key of current) {
          if (activeKeys.has(key)) next.add(key);
        }
        for (const file of projectDiffs) {
          if (reviewedPathSet.has(file.path)) next.add(diffKey(file));
        }
        return next;
      });
      setDiffsStale(false);
      setError(null);
    } catch (diffError) {
      if (isCurrentProject()) {
        setError(diffError instanceof Error ? diffError.message : String(diffError));
      }
    } finally {
      if (isCurrentProject()) setDiffsLoading(false);
    }
  }, []);

  const scheduleProjectRefresh = useCallback((project: ProjectRecord): void => {
    if (refreshTimerRef.current) {
      window.clearTimeout(refreshTimerRef.current);
    }

    refreshTimerRef.current = window.setTimeout(() => {
      refreshTimerRef.current = null;
      void refreshProject(project);
    }, 400);
  }, [refreshProject]);

  useEffect(() => {
    void Promise.all([
      window.workbench.projects.list(),
      window.workbench.settings.get(),
      window.workbench.settings.diagnose()
    ]).then(([projectList, appSettings, bridgeHealth]) => {
      setProjects(projectList);
      setSettings(appSettings);
      setHealth(bridgeHealth);
      if (projectList[0]) {
        activeProjectRef.current = projectList[0];
        setActiveProject(projectList[0]);
        void refreshProject(projectList[0]);
      }
    });
  }, [refreshProject]);

  useEffect(() => {
    return () => {
      if (refreshTimerRef.current) {
        window.clearTimeout(refreshTimerRef.current);
        refreshTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if (settingsOpen) {
      void refreshAppLogs();
    }
  }, [refreshAppLogs, settingsOpen]);

  useEffect(() => {
    return window.workbench.claude.onEvent((event: ClaudeEvent) => {
      if (event.type === "session") {
        if (!activeProject || event.session.projectPath !== activeProject.path) {
          return;
        }
        sessionProjectPathRef.current.set(event.session.id, event.session.projectPath);
        setSessions((current) => {
          const next = current.filter((session) => session.id !== event.session.id);
          return [event.session, ...next];
        });
        setActiveSessionId((current) => current ?? event.session.id);
        return;
      }
      if (event.type === "message") {
        const sessionProjectPath = sessionProjectPathRef.current.get(event.sessionId);
        if (
          sessionProjectPath
            ? sessionProjectPath !== activeProjectRef.current?.path
            : event.sessionId !== activeSessionIdRef.current
        ) {
          return;
        }
        setTranscript((current) => [
          ...current,
          { ...event, id: `${event.sessionId}-${event.at}-${current.length}` }
        ]);
        return;
      }
      if (event.type === "status") {
        const sessionProjectPath = sessionProjectPathRef.current.get(event.sessionId);
        if (
          sessionProjectPath
            ? sessionProjectPath !== activeProjectRef.current?.path
            : event.sessionId !== activeSessionIdRef.current
        ) {
          return;
        }
        setSessions((current) =>
          current.map((session) =>
            session.id === event.sessionId
              ? { ...session, status: event.status, updatedAt: event.at }
              : session
          )
        );
        setBusy(event.status === "running");
        if (event.status !== "running" && activeProject) {
          setDiffsStale(true);
          void refreshProject(activeProject);
        }
        return;
      }
      if (event.type === "error") {
        const sessionProjectPath = sessionProjectPathRef.current.get(event.sessionId);
        if (
          sessionProjectPath
            ? sessionProjectPath !== activeProjectRef.current?.path
            : event.sessionId !== activeSessionIdRef.current
        ) {
          return;
        }
        setError(event.message);
        setBusy(false);
      }
    });
  }, [activeProject, activeSessionId, refreshProject]);

  useEffect(() => {
    if (!activeSessionId) {
      setTranscript([]);
      return;
    }

    void window.workbench.claude.transcript(activeSessionId).then((items) => {
      if (activeSessionIdRef.current !== activeSessionId) return;
      setTranscript((current) => {
        if (sendingRef.current && items.length === 0) {
          return current;
        }
        return items;
      });
    });
  }, [activeSessionId]);

  useEffect(() => {
    terminalIdRef.current = terminalId;
  }, [terminalId]);

  useEffect(() => {
    terminalProjectPathRef.current = terminalProjectPath;
  }, [terminalProjectPath]);

  useEffect(() => {
    return window.workbench.terminal.onEvent((event: TerminalEvent) => {
      if (event.terminalId !== terminalIdRef.current) return;

      if (event.type === "data") {
        terminalRef.current?.write(event.data);
      }
      if (event.type === "exit") {
        terminalRef.current?.writeln(`\r\n[process exited: ${event.code ?? "signal"}]`);
        disposeTerminal(false);
      }
    });
  }, [disposeTerminal]);

  useEffect(() => {
    if (!activeProject) return undefined;
    let watchId: string | null = null;
    let disposed = false;

    void window.workbench.files.watch(activeProject.path).then((id) => {
      if (disposed) {
        void window.workbench.files.unwatch(id);
        return;
      }
      watchId = id;
    });

    return () => {
      disposed = true;
      if (watchId) void window.workbench.files.unwatch(watchId);
    };
  }, [activeProject]);

  useEffect(() => {
    return window.workbench.files.onEvent((event: FileWatchEvent) => {
      if (!activeProject || event.projectPath !== activeProject.path) return;

      scheduleProjectRefresh(activeProject);
      setOpenFiles((current) =>
        current.map((file) => {
          if (file.relativePath !== event.relativePath) return file;
          if (event.kind === "unlink") {
            return { ...file, externalChange: true };
          }
          if (file.dirty) {
            return { ...file, externalChange: true };
          }
          void window.workbench.files
            .read(activeProject.path, file.relativePath)
            .then((fresh) => {
              setOpenFiles((latest) =>
                latest.map((candidate) =>
                  candidate.relativePath === fresh.relativePath && !candidate.dirty
                    ? {
                        ...candidate,
                        ...fresh,
                        content: fresh.content,
                        draft: fresh.content,
                        externalChange: false
                      }
                    : candidate
                )
              );
            })
            .catch((readError: unknown) => {
              setError(readError instanceof Error ? readError.message : String(readError));
            });
          return file;
        })
      );
    });
  }, [activeProject, scheduleProjectRefresh]);

  useEffect(() => {
    if (!terminalId || !terminalHostRef.current || terminalRef.current) return;
    const terminal = new Terminal({
      cursorBlink: true,
      fontFamily: "SFMono-Regular, Menlo, Monaco, Consolas, monospace",
      fontSize: 12,
      theme: {
        background: "#111318",
        foreground: "#d8dde8",
        cursor: "#f2d46b",
        selectionBackground: "#34425a"
      }
    });
    const fit = new FitAddon();
    terminal.loadAddon(fit);
    terminal.open(terminalHostRef.current);
    fit.fit();
    terminal.focus();
    terminalRef.current = terminal;
    fitRef.current = fit;
    terminal.onData((data) => {
      if (terminalIdRef.current) void window.workbench.terminal.write(terminalIdRef.current, data);
    });
  }, [terminalId]);

  const openProject = async (): Promise<void> => {
    const project = await window.workbench.projects.openDialog();
    if (!project) return;
    const projectList = await window.workbench.projects.list();
    setProjects(projectList);
    if (activeProject?.path !== project.path) {
      disposeTerminal();
    }
    activeProjectRef.current = project;
    setActiveProject(project);
    setOpenFiles([]);
    setActiveFilePath(null);
    setCheckpoints([]);
    setDiffs([]);
    setDiffsStale(true);
    setDiffsLoading(false);
    setAcceptedDiffKeys(new Set());
    diffRequestRef.current += 1;
    setActiveSessionId(null);
    setWorkspaceMode("claude");
    setTranscript([]);
    setBusy(false);
    setError(null);
    await refreshProject(project);
  };

  const selectProject = async (project: ProjectRecord): Promise<void> => {
    if (activeProject?.path !== project.path) {
      disposeTerminal();
    }
    activeProjectRef.current = project;
    setActiveProject(project);
    setOpenFiles([]);
    setActiveFilePath(null);
    setCheckpoints([]);
    setDiffs([]);
    setDiffsStale(true);
    setDiffsLoading(false);
    setAcceptedDiffKeys(new Set());
    diffRequestRef.current += 1;
    setActiveSessionId(null);
    setWorkspaceMode("claude");
    setTranscript([]);
    setBusy(false);
    setError(null);
    await refreshProject(project);
  };

  const showReadOnlyFile = useCallback((
    node: Pick<FileNode, "path" | "relativePath" | "mtimeMs" | "size">,
    options: { binary?: boolean; error?: string } = {}
  ): void => {
    const readOnlyFile: OpenFile = {
      path: node.path,
      relativePath: node.relativePath,
      content: "",
      draft: "",
      language: "plaintext",
      mtimeMs: node.mtimeMs ?? 0,
      size: node.size ?? 0,
      readonly: true,
      binary: options.binary ?? false,
      dirty: false,
      error: options.error
    };

    setOpenFiles((current) => {
      const existing = current.find((item) => item.relativePath === readOnlyFile.relativePath);
      if (existing) {
        return current.map((item) => (item.relativePath === readOnlyFile.relativePath ? readOnlyFile : item));
      }
      return [...current, readOnlyFile];
    });
    setActiveFilePath(readOnlyFile.relativePath);
    setMarkdownPreview(false);
    if (options.error && !options.binary) {
      setError(options.error);
    }
  }, []);

  const openFile = async (node: FileNode): Promise<void> => {
    if (!activeProject || node.kind !== "file") return;

    if (node.binary) {
      showReadOnlyFile(node, { binary: true });
      return;
    }

    try {
      const file = await window.workbench.files.read(activeProject.path, node.relativePath);
      setOpenFiles((current) => {
        const existing = current.find((item) => item.relativePath === file.relativePath);
        if (existing) return current;
        return [...current, { ...file, draft: file.content, dirty: false }];
      });
      setActiveFilePath(file.relativePath);
      setMarkdownPreview(file.language === "markdown");
    } catch (openError) {
      const message = openError instanceof Error ? openError.message : String(openError);
      showReadOnlyFile(node, {
        binary: message.includes("Binary files cannot be opened as text"),
        error: message
      });
    }
  };

  const openFileByRelativePath = async (relativePath: string): Promise<void> => {
    if (!activeProject) return;
    const node = findFileNodeByRelativePath(fileTree, relativePath);
    if (node?.kind === "file") {
      await openFile(node);
      return;
    }

    try {
      const file = await window.workbench.files.read(activeProject.path, relativePath);
      setOpenFiles((current) => {
        const existing = current.find((item) => item.relativePath === file.relativePath);
        if (existing) return current;
        return [...current, { ...file, draft: file.content, dirty: false }];
      });
      setActiveFilePath(file.relativePath);
      setMarkdownPreview(file.language === "markdown");
      setError(null);
    } catch (openError) {
      const message = openError instanceof Error ? openError.message : String(openError);
      showReadOnlyFile(
        {
          path: `${activeProject.path.replace(/\/$/, "")}/${relativePath}`,
          relativePath
        },
        {
          binary: message.includes("Binary files cannot be opened as text"),
          error: message
        }
      );
    }
  };

  const openQuickOpen = (): void => {
    if (!activeProject) return;
    setQuickOpenQuery("");
    setQuickOpen(true);
  };

  const chooseQuickOpenFile = async (node: FileNode): Promise<void> => {
    setQuickOpen(false);
    setQuickOpenQuery("");
    await openFile(node);
  };

  const saveActiveFile = async (): Promise<void> => {
    if (!activeProject || !activeFile || activeFile.readonly || activeFile.binary || activeFile.error) return;
    try {
      const saved = await window.workbench.files.write(
        activeProject.path,
        activeFile.relativePath,
        activeFile.draft,
        activeFile.mtimeMs
      );
      setOpenFiles((current) =>
        current.map((file) =>
          file.relativePath === activeFile.relativePath
            ? { ...file, ...saved, content: file.draft, dirty: false, externalChange: false }
            : file
        )
      );
      setError(null);
      setDiffsStale(true);
      await refreshProject(activeProject);
    } catch (saveError) {
      const message = saveError instanceof Error ? saveError.message : String(saveError);
      setError(message);
      setOpenFiles((current) =>
        current.map((file) =>
          file.relativePath === activeFile.relativePath
            ? { ...file, externalChange: true }
            : file
        )
      );
    }
  };

  const reloadActiveFile = async (): Promise<void> => {
    if (!activeProject || !activeFile) return;
    try {
      const fresh = await window.workbench.files.read(activeProject.path, activeFile.relativePath);
      setOpenFiles((current) =>
        current.map((file) =>
          file.relativePath === fresh.relativePath
            ? { ...fresh, draft: fresh.content, dirty: false, externalChange: false }
            : file
        )
      );
      setError(null);
    } catch (reloadError) {
      const message = reloadError instanceof Error ? reloadError.message : String(reloadError);
      setError(message);
      closeFile(activeFile.relativePath);
    }
  };

  const openActiveFileExternally = async (): Promise<void> => {
    if (!activeProject || !activeFile) return;
    try {
      await window.workbench.files.openExternal(activeProject.path, activeFile.relativePath);
      setError(null);
    } catch (openError) {
      setError(openError instanceof Error ? openError.message : String(openError));
    }
  };

  const createFileAtPath = async (relativePath: string): Promise<void> => {
    if (!activeProject) return;
    if (!relativePath) return;

    try {
      await window.workbench.files.createFile(activeProject.path, relativePath, "");
      const file = await window.workbench.files.read(activeProject.path, relativePath);
      setOpenFiles((current) => {
        const existing = current.find((item) => item.relativePath === file.relativePath);
        if (existing) {
          return current.map((item) =>
            item.relativePath === file.relativePath
              ? { ...item, ...file, content: file.content, draft: file.content, dirty: false }
              : item
          );
        }
        return [...current, { ...file, draft: file.content, dirty: false }];
      });
      setActiveFilePath(file.relativePath);
      setMarkdownPreview(file.language === "markdown");
      setDiffsStale(true);
      await refreshProject(activeProject);
      setError(null);
    } catch (createError) {
      setError(createError instanceof Error ? createError.message : String(createError));
    }
  };

  const createDirectoryAtPath = async (relativePath: string): Promise<void> => {
    if (!activeProject) return;
    if (!relativePath) return;

    try {
      await window.workbench.files.createDirectory(activeProject.path, relativePath);
      setDiffsStale(true);
      await refreshProject(activeProject);
      setError(null);
    } catch (createError) {
      setError(createError instanceof Error ? createError.message : String(createError));
    }
  };

  const renameActiveFileTo = async (nextPath: string): Promise<void> => {
    if (!activeProject || !activeFile) return;
    if (!nextPath || nextPath === activeFile.relativePath) return;

    try {
      const renamed = await window.workbench.files.rename(
        activeProject.path,
        activeFile.relativePath,
        nextPath
      );
      setOpenFiles((current) =>
        current.map((file) =>
          file.relativePath === activeFile.relativePath
            ? {
                ...file,
                path: renamed.path,
                relativePath: renamed.relativePath,
                language: languageFromPath(renamed.relativePath),
                mtimeMs: renamed.mtimeMs ?? file.mtimeMs,
                size: renamed.size ?? file.size
              }
            : file
        )
      );
      setActiveFilePath(renamed.relativePath);
      setMarkdownPreview(languageFromPath(renamed.relativePath) === "markdown");
      setDiffsStale(true);
      await refreshProject(activeProject);
      setError(null);
    } catch (renameError) {
      setError(renameError instanceof Error ? renameError.message : String(renameError));
    }
  };

  const startCreateFile = (): void => {
    setFileAction({
      mode: "new-file",
      title: "New file",
      label: "File path",
      value: suggestedNewFilePath(activeFile)
    });
  };

  const startCreateDirectory = (): void => {
    setFileAction({
      mode: "new-folder",
      title: "New folder",
      label: "Folder path",
      value: suggestedNewDirectoryPath(activeFile)
    });
  };

  const startRenameActiveFile = (): void => {
    if (!activeFile) return;
    if (activeFile.dirty) {
      setError("Save or reload this file before renaming it.");
      return;
    }

    setFileAction({
      mode: "rename-file",
      title: "Rename file",
      label: "New path",
      value: activeFile.relativePath
    });
  };

  const submitFileAction = async (): Promise<void> => {
    if (!fileAction) return;
    const relativePath = normalizePromptPath(fileAction.value);
    if (!relativePath) {
      setError("A workspace-relative path is required.");
      return;
    }

    if (fileAction.mode === "new-file") {
      await createFileAtPath(relativePath);
    } else if (fileAction.mode === "new-folder") {
      await createDirectoryAtPath(relativePath);
    } else {
      await renameActiveFileTo(relativePath);
    }

    setFileAction(null);
  };

  const deleteActiveFile = async (): Promise<void> => {
    if (!activeProject || !activeFile) return;
    const message = activeFile.dirty
      ? `Delete ${activeFile.relativePath}? Unsaved editor changes will be lost.`
      : `Delete ${activeFile.relativePath}?`;
    if (!window.confirm(message)) return;

    try {
      const deletedPath = activeFile.relativePath;
      await window.workbench.files.delete(activeProject.path, deletedPath);
      setOpenFiles((current) => current.filter((file) => file.relativePath !== deletedPath));
      setActiveFilePath((current) => (current === deletedPath ? null : current));
      setDiffsStale(true);
      await refreshProject(activeProject);
      setError(null);
    } catch (deleteError) {
      setError(deleteError instanceof Error ? deleteError.message : String(deleteError));
    }
  };

  const reloadOpenFiles = async (project: ProjectRecord, relativePaths: string[]): Promise<void> => {
    const uniquePaths = [...new Set(relativePaths)];
    const freshResults = await Promise.all(
      uniquePaths.map((relativePath) =>
        window.workbench.files
          .read(project.path, relativePath)
          .then((fresh) => ({ relativePath, fresh }))
          .catch(() => ({ relativePath, fresh: null }))
      )
    );
    if (activeProjectRef.current?.path !== project.path) {
      return;
    }
    const freshByPath = new Map(
      freshResults
        .filter((result): result is { relativePath: string; fresh: FileReadResult } => Boolean(result.fresh))
        .map((result) => [result.fresh.relativePath, result.fresh])
    );
    const missingPaths = new Set(
      freshResults
        .filter((result) => !result.fresh)
        .map((result) => result.relativePath)
    );
    setOpenFiles((current) => {
      if (activeProjectRef.current?.path !== project.path) {
        return current;
      }
      const next = current
        .filter((file) => !missingPaths.has(file.relativePath))
        .map((file) => {
          const fresh = freshByPath.get(file.relativePath);
          if (!fresh) return file;
          return {
            ...file,
            ...fresh,
            binary: false,
            content: fresh.content,
            draft: fresh.content,
            dirty: false,
            error: undefined,
            externalChange: false
          };
        });

      if (activeFilePath && missingPaths.has(activeFilePath)) {
        window.setTimeout(() => setActiveFilePath(next[0]?.relativePath ?? null), 0);
      }

      return next;
    });
  };

  const closeFile = (relativePath: string): void => {
    setOpenFiles((current) => current.filter((file) => file.relativePath !== relativePath));
    if (activeFilePath === relativePath) {
      const next = openFiles.find((file) => file.relativePath !== relativePath);
      setActiveFilePath(next?.relativePath ?? null);
    }
  };

  const startSession = async (): Promise<void> => {
    if (!activeProject) return;
    const session = await window.workbench.claude.startSession(activeProject.path);
    sessionProjectPathRef.current.set(session.id, session.projectPath);
    setSessions((current) => [session, ...current.filter((item) => item.id !== session.id)]);
    activeSessionIdRef.current = session.id;
    setActiveSessionId(session.id);
    setWorkspaceMode("claude");
  };

  const startRenameSession = (session: ClaudeSession): void => {
    setSessionRename({
      sessionId: session.id,
      value: session.title
    });
  };

  const submitSessionRename = async (): Promise<void> => {
    if (!sessionRename) return;
    const title = sessionRename.value.trim();
    if (!title) {
      setError("Thread name is required.");
      return;
    }

    try {
      const renamed = await window.workbench.claude.renameSession(sessionRename.sessionId, title);
      sessionProjectPathRef.current.set(renamed.id, renamed.projectPath);
      setSessions((current) => [
        renamed,
        ...current.filter((session) => session.id !== renamed.id)
      ]);
      setSessionRename(null);
      setError(null);
    } catch (renameError) {
      setError(renameError instanceof Error ? renameError.message : String(renameError));
    }
  };

  const sendPrompt = async (): Promise<void> => {
    const project = activeProjectRef.current ?? activeProject;
    const text = prompt.trim();
    if (sendingRef.current || !text) return;
    if (!project) {
      setError("Open a project before sending a message.");
      return;
    }

    sendingRef.current = true;
    let sessionId =
      activeSession && activeSession.projectPath === project.path ? activeSession.id : null;
    const shouldContinue =
      Boolean(sessionId) &&
      activeSession?.id === sessionId &&
      activeSession.status === "paused" &&
      Boolean(activeSession.providerSessionId);

    setPrompt("");
    setWorkspaceMode("claude");
    setBusy(true);
    setError(null);
    try {
      if (!sessionId) {
        const session = await window.workbench.claude.startSession(project.path);
        sessionId = session.id;
        sessionProjectPathRef.current.set(session.id, session.projectPath);
        setSessions((current) => [session, ...current.filter((item) => item.id !== session.id)]);
        activeSessionIdRef.current = session.id;
        setActiveSessionId(session.id);
      }
      if (shouldContinue) {
        await window.workbench.claude.continueSession(sessionId, text);
      } else {
        await window.workbench.claude.sendMessage(sessionId, text);
      }
      setDiffsStale(true);
      await refreshProject(project);
      const latestTranscript = await readTranscriptEventually(
        sessionId,
        (items) => items.some((item) => item.role === "user" && item.text === text)
      );
      if (activeProjectRef.current?.path === project.path) {
        setTranscript(latestTranscript);
      }
    } catch (sendError) {
      setError(sendError instanceof Error ? sendError.message : String(sendError));
      setPrompt((current) => current || text);
      setBusy(false);
      await refreshProject(project).catch(() => undefined);
    } finally {
      sendingRef.current = false;
    }
  };

  const pauseActiveSession = async (): Promise<void> => {
    const sessionId = activeSessionIdRef.current;
    if (!sessionId) return;
    try {
      setError(null);
      await window.workbench.claude.pause(sessionId);
    } catch (pauseError) {
      setError(pauseError instanceof Error ? pauseError.message : String(pauseError));
      setBusy(false);
    }
  };

  const ensureTerminal = async (): Promise<void> => {
    if (!activeProject) return;
    if (terminalIdRef.current && terminalProjectPathRef.current === activeProject.path) return;
    if (terminalIdRef.current && terminalProjectPathRef.current !== activeProject.path) {
      disposeTerminal();
    }
    const projectPath = activeProject.path;
    const requestId = terminalCreateRequestRef.current + 1;
    terminalCreateRequestRef.current = requestId;
    const id = await window.workbench.terminal.create(projectPath);
    if (
      terminalCreateRequestRef.current !== requestId ||
      activeProjectRef.current?.path !== projectPath
    ) {
      await window.workbench.terminal.destroy(id).catch(() => undefined);
      return;
    }
    setTerminalId(id);
    setTerminalProjectPath(projectPath);
  };

  const showTerminal = async (): Promise<void> => {
    setWorkspaceMode("terminal");
    setBottomTab("terminal");
    setDrawerSize((current) => (current === "collapsed" ? "normal" : current));
    await ensureTerminal();
    window.setTimeout(() => fitRef.current?.fit(), 80);
  };

  const clearTerminal = (): void => {
    terminalRef.current?.clear();
    terminalRef.current?.focus();
  };

  const restartTerminal = async (): Promise<void> => {
    disposeTerminal();
    setWorkspaceMode("terminal");
    setBottomTab("terminal");
    setDrawerSize("normal");
    await ensureTerminal();
  };

  const showDiff = async (): Promise<void> => {
    setBottomTab("diff");
    setDrawerSize((current) => (current === "collapsed" ? "normal" : current));
    if (!diffsLoading && diffsStale) {
      await loadGitDiffs();
    }
  };

  const toggleDrawerSize = (): void => {
    setDrawerSize((current) => {
      if (current === "collapsed") return "normal";
      if (current === "normal") return "tall";
      return "normal";
    });
  };

  const discardDiffFiles = async (files: DiffFile[]): Promise<void> => {
    if (!activeProject || files.length === 0) return;
    const discardedPaths = files.map((file) => file.path);
    try {
      for (const file of files) {
        await window.workbench.git.discardFile(activeProject.path, file.path);
      }
      await reloadOpenFiles(activeProject, discardedPaths);
      await refreshProject(activeProject);
      await loadGitDiffs(activeProject);
      setError(null);
    } catch (discardError) {
      setError(discardError instanceof Error ? discardError.message : String(discardError));
    }
  };

  const markGitDiffsReviewedForPaths = (relativePaths: string[]): void => {
    const pathSet = new Set(relativePaths);
    setAcceptedDiffKeys((current) => {
      const next = new Set(current);
      for (const file of diffs) {
        if (pathSet.has(file.path)) {
          next.add(diffKey(file));
        }
      }
      return next;
    });
  };

  const acceptCheckpointReview = async (
    checkpoint: CheckpointRecord,
    relativePath?: string
  ): Promise<void> => {
    const acceptedPaths = relativePath
      ? [relativePath]
      : pendingCheckpointFiles(checkpoint).map((file) => file.path);
    try {
      await window.workbench.checkpoints.accept(checkpoint.id, relativePath);
      markGitDiffsReviewedForPaths(acceptedPaths);
      if (activeProject) {
        await refreshProject(activeProject);
        await loadGitDiffs(activeProject, acceptedPaths);
      }
      setError(null);
    } catch (checkpointError) {
      setError(checkpointError instanceof Error ? checkpointError.message : String(checkpointError));
    }
  };

  const rejectCheckpointReview = async (
    checkpoint: CheckpointRecord,
    relativePath?: string
  ): Promise<void> => {
    if (!activeProject) return;
    const affectedPaths = relativePath
      ? [relativePath]
      : pendingCheckpointFiles(checkpoint).map((file) => file.path);
    try {
      await window.workbench.checkpoints.reject(checkpoint.id, relativePath);
      await reloadOpenFiles(activeProject, affectedPaths);
      await refreshProject(activeProject);
      await loadGitDiffs(activeProject);
      setError(null);
    } catch (checkpointError) {
      setError(checkpointError instanceof Error ? checkpointError.message : String(checkpointError));
    }
  };

  const acceptAllCheckpoints = async (): Promise<void> => {
    if (!activeProject || pendingCheckpoints.length === 0) return;
    const acceptedPaths = pendingCheckpoints.flatMap((checkpoint) =>
      pendingCheckpointFiles(checkpoint).map((file) => file.path)
    );
    try {
      for (const checkpoint of pendingCheckpoints) {
        await window.workbench.checkpoints.accept(checkpoint.id);
      }
      markGitDiffsReviewedForPaths(acceptedPaths);
      await refreshProject(activeProject);
      await loadGitDiffs(activeProject, acceptedPaths);
      setError(null);
    } catch (checkpointError) {
      setError(checkpointError instanceof Error ? checkpointError.message : String(checkpointError));
    }
  };

  const rejectAllCheckpoints = async (): Promise<void> => {
    if (!activeProject || pendingCheckpoints.length === 0) return;
    const affectedPaths = pendingCheckpoints.flatMap((checkpoint) =>
      pendingCheckpointFiles(checkpoint).map((file) => file.path)
    );
    try {
      for (const checkpoint of pendingCheckpoints) {
        await window.workbench.checkpoints.reject(checkpoint.id);
      }
      await reloadOpenFiles(activeProject, affectedPaths);
      await refreshProject(activeProject);
      await loadGitDiffs(activeProject);
      setError(null);
    } catch (checkpointError) {
      setError(checkpointError instanceof Error ? checkpointError.message : String(checkpointError));
    }
  };

  const updateSettings = async (patch: Partial<WorkbenchSettings>): Promise<void> => {
    const next = await window.workbench.settings.update(patch);
    setSettings(next);
    setHealth(await window.workbench.settings.diagnose());
    await refreshAppLogs();
  };

  useEffect(() => {
    if (!settingsOpen) return;
    let canceled = false;

    void Promise.all([
      window.workbench.settings.get(),
      window.workbench.settings.diagnose()
    ])
      .then(([latestSettings, latestHealth]) => {
        if (canceled) return;
        setSettings(latestSettings);
        setHealth(latestHealth);
      })
      .catch((settingsError: unknown) => {
        if (!canceled) {
          setError(settingsError instanceof Error ? settingsError.message : String(settingsError));
        }
      });

    return () => {
      canceled = true;
    };
  }, [settingsOpen]);

  const clearAppLogs = async (): Promise<void> => {
    setLogsBusy(true);
    try {
      setAppLogs(await window.workbench.logs.clear());
      setError(null);
    } catch (logError) {
      setError(logError instanceof Error ? logError.message : String(logError));
    } finally {
      setLogsBusy(false);
    }
  };

  const revealAppLogs = async (): Promise<void> => {
    try {
      await window.workbench.logs.reveal();
      await refreshAppLogs();
    } catch (logError) {
      setError(logError instanceof Error ? logError.message : String(logError));
    }
  };

  const copyDiagnostics = async (): Promise<void> => {
    try {
      const logs = appLogs ?? (await window.workbench.logs.read(80));
      setAppLogs(logs);
      await copyTextToClipboard(
        buildDiagnosticsText({
          activeProject,
          settings,
          health,
          gitStatus,
          logs
        })
      );
      setDiagnosticsStatus("Diagnostics copied");
      setError(null);
    } catch (copyError) {
      const message = copyError instanceof Error ? copyError.message : String(copyError);
      setDiagnosticsStatus("Copy failed");
      setError(message);
    }
  };

  useEffect(() => {
    if (bottomTab === "terminal" && drawerSize !== "collapsed") {
      window.setTimeout(() => fitRef.current?.fit(), 80);
    }
  }, [bottomTab, drawerSize]);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent): void => {
      const key = event.key.toLowerCase();
      const command = event.metaKey || event.ctrlKey;
      if (event.defaultPrevented || !command) return;

      if (key === "s") {
        event.preventDefault();
        void saveActiveFile();
        return;
      }

      if (key === "p") {
        event.preventDefault();
        openQuickOpen();
        return;
      }

      if (key === "j") {
        event.preventDefault();
        if (bottomTab === "terminal" && drawerSize !== "collapsed") {
          setDrawerSize("collapsed");
        } else {
          void showTerminal();
        }
        return;
      }

      if (event.key === ",") {
        event.preventDefault();
        setSettingsOpen(true);
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [activeProject, activeFile, bottomTab, drawerSize, openFiles]);

  return (
    <main className={`app-shell drawer-${drawerSize}`} data-testid="app-shell">
      <aside className="project-rail">
        <div className="traffic-space" />
        <button className="icon-button primary" onClick={openProject} title="Open project">
          <FolderOpen size={18} />
        </button>
        <button className="icon-button" onClick={startSession} title="New Claude session">
          <Plus size={18} />
        </button>
        <button
          className="icon-button"
          onClick={() => setSettingsOpen(true)}
          title="Settings"
        >
          <Settings size={18} />
        </button>
      </aside>

      <aside className="sidebar">
        <section className="pane project-pane">
          <div className="pane-header">
            <span>Projects</span>
            <button className="tool-button" onClick={openProject} title="Open project">
              <Plus size={15} />
            </button>
          </div>
          <div className="project-list" data-testid="project-list">
            {projects.map((project) => (
              <button
                key={project.id}
                data-testid={`project-item-${project.name}`}
                className={`project-item ${activeProject?.id === project.id ? "active" : ""}`}
                onClick={() => void selectProject(project)}
              >
                <span>{project.name}</span>
                <small>{project.path}</small>
              </button>
            ))}
            {projects.length === 0 && (
              <button className="empty-action" onClick={openProject}>
                <FolderOpen size={18} />
                Open a folder
              </button>
            )}
          </div>
        </section>

        <section className="pane sessions-pane">
          <div className="pane-header">
            <span>Sessions</span>
            <button className="tool-button" onClick={startSession} title="New session">
              <Plus size={15} />
            </button>
          </div>
          <div className="session-list" data-testid="session-list">
            <button
              className={`session-item terminal-session-item ${workspaceMode === "terminal" ? "active" : ""}`}
              data-testid="terminal-session-item"
              onClick={() => void showTerminal()}
              title="Project terminal"
            >
              <TerminalSquare size={14} />
              <span>Project terminal</span>
              {terminalId && terminalProjectPath === activeProject?.path ? <small>running</small> : null}
            </button>
            <div className="session-divider">Claude</div>
            {sessions.map((session) => (
              <div
                key={session.id}
                data-testid="session-item"
                className={`session-item ${
                  workspaceMode === "claude" && activeSessionId === session.id ? "active" : ""
                }`}
              >
                <button
                  className="session-select"
                  onClick={() => {
                    activeSessionIdRef.current = session.id;
                    setActiveSessionId(session.id);
                    setWorkspaceMode("claude");
                  }}
                  title={session.title}
                >
                  <Bot size={14} />
                  <span>{session.title}</span>
                  {session.status === "running" && <Loader2 className="spin" size={14} />}
                  {session.status === "paused" && <small>paused</small>}
                </button>
                <button
                  className="tool-button session-rename-button"
                  data-testid="session-rename"
                  onClick={() => startRenameSession(session)}
                  title="Rename thread"
                >
                  <Pencil size={13} />
                </button>
              </div>
            ))}
          </div>
        </section>
      </aside>

      <section className="conversation">
        <header className="workspace-header">
          <div>
            <strong>{activeProject?.name ?? "No project selected"}</strong>
            <span>{activeProject?.path ?? "Open a folder to begin"}</span>
          </div>
          <div className="status-line">
            <GitBranch size={14} />
            <span>{gitStatus.isRepo ? gitStatus.branch ?? "detached" : "no git"}</span>
            <span>{health?.resolvedMode ?? "checking"}</span>
          </div>
        </header>

        <div className="transcript" data-testid="transcript">
          {transcript
            .filter((item) => !activeSessionId || item.sessionId === activeSessionId)
            .map((item) => (
              <article key={item.id} className={`message ${item.role}`}>
                <div className="message-role">{item.role}</div>
                <pre>{item.text}</pre>
              </article>
            ))}
          {error && <div className="error-banner">{error}</div>}
          {transcript.length === 0 && (
            <div className="welcome-panel">
              <Bot size={24} />
              <h1>Claude Code Workbench</h1>
              <p>Open a project, edit files directly, and ask local Claude Code to work with you.</p>
            </div>
          )}
        </div>

        <footer className="composer">
          <textarea
            data-testid="composer-input"
            value={prompt}
            onChange={(event) => setPrompt(event.target.value)}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing || event.key !== "Enter" || event.shiftKey) {
                return;
              }

              if (!event.altKey) {
                event.preventDefault();
                void sendPrompt();
              }
            }}
            placeholder="Ask Claude Code to inspect, edit, explain, or test this project"
          />
          <div className="composer-actions">
            {busy || activeSessionRunning ? (
              <button
                className="command-button danger"
                data-testid="pause-button"
                onClick={() => void pauseActiveSession()}
              >
                <Pause size={15} />
                Pause
              </button>
            ) : activeSessionPaused ? (
              <button
                className="command-button primary"
                data-testid="continue-button"
                disabled={!activeSessionCanContinue || prompt.trim().length === 0}
                onClick={() => void sendPrompt()}
                title={
                  activeSessionCanContinue
                    ? "Continue Claude session"
                    : "Waiting for Claude session id"
                }
              >
                <Play size={15} />
                Continue
              </button>
            ) : (
              <button className="command-button primary" data-testid="send-button" onClick={() => void sendPrompt()}>
                <Play size={15} />
                Send
              </button>
            )}
          </div>
        </footer>
      </section>

      <aside className="editor-column">
        <section className="file-browser" data-testid="file-browser">
          <div className="pane-header">
            <span>Files</span>
            <div className="pane-header-actions">
              <button
                className="tool-button"
                disabled={!activeProject}
                onClick={openQuickOpen}
                title="Quick open"
              >
                <Search size={15} />
              </button>
              <button
                className="tool-button"
                disabled={!activeProject}
                onClick={startCreateFile}
                title="New file"
              >
                <FilePlus2 size={15} />
              </button>
              <button
                className="tool-button"
                disabled={!activeProject}
                onClick={startCreateDirectory}
                title="New folder"
              >
                <FolderPlus size={15} />
              </button>
              <button
                className="tool-button"
                disabled={!activeFile}
                onClick={startRenameActiveFile}
                title="Rename active file"
              >
                <Pencil size={14} />
              </button>
              <button
                className="tool-button"
                disabled={!activeFile}
                onClick={() => void deleteActiveFile()}
                title="Delete active file"
              >
                <Trash2 size={15} />
              </button>
              <button
                className="tool-button"
                onClick={() => {
                  if (!activeProject) return;
                  setDiffsStale(true);
                  void refreshProject(activeProject);
                }}
                title="Refresh"
              >
                <RefreshCcw size={15} />
              </button>
            </div>
          </div>
          <label className="file-search">
            <Search size={13} />
            <input
              value={fileSearchQuery}
              placeholder="Search files"
              onChange={(event) => setFileSearchQuery(event.target.value)}
            />
          </label>
          <FileTree nodes={visibleFileTree} onOpen={openFile} />
        </section>

        <section className="editor-pane" data-testid="editor-pane">
          <div className="tab-row">
            {openFiles.map((file) => (
              <button
                key={file.relativePath}
                data-testid="file-tab"
                className={`file-tab ${file.relativePath === activeFilePath ? "active" : ""}`}
                onClick={() => setActiveFilePath(file.relativePath)}
                title={file.relativePath}
              >
                <FileCode2 size={14} />
                <span>{file.relativePath.split("/").pop()}</span>
                {file.dirty && <i />}
                <X
                  size={13}
                  onClick={(event) => {
                    event.stopPropagation();
                    closeFile(file.relativePath);
                  }}
                />
              </button>
            ))}
          </div>

          <div className="editor-toolbar">
            <div>
              <Columns3 size={14} />
              <span>{activeFile?.relativePath ?? "No file open"}</span>
            </div>
            <div className="toolbar-actions">
              {activeFile?.externalChange && (
                <button
                  className="tool-button warning"
                  onClick={() => void reloadActiveFile()}
                  title="Reload changed file from disk"
                >
                  <RefreshCcw size={15} />
                </button>
              )}
              {activeFile?.language === "markdown" && (
                <button
                  className={`tool-button ${markdownPreview ? "active" : ""}`}
                  onClick={() => setMarkdownPreview((value) => !value)}
                  title="Toggle Markdown preview"
                >
                  <PanelBottom size={15} />
                </button>
              )}
              {activeFile && (
                <button
                  className="tool-button"
                  onClick={() => void openActiveFileExternally()}
                  title="Open externally"
                >
                  <FolderOpen size={15} />
                </button>
              )}
              <button
                className="tool-button"
                disabled={!activeFile?.dirty || activeFile.readonly || activeFile.binary || Boolean(activeFile.error)}
                onClick={() => void saveActiveFile()}
                title="Save"
              >
                <Save size={15} />
              </button>
            </div>
          </div>

          <div className="editor-surface">
            {activeFile ? (
              activeFile.error ? (
                <div className="file-state-panel">
                  <FileCode2 size={18} />
                  <strong>Could not open file</strong>
                  <span>{activeFile.error}</span>
                </div>
              ) : activeFile.binary ? (
                <div className="file-state-panel">
                  <FileCode2 size={18} />
                  <strong>Binary file</strong>
                  <span>{activeFile.relativePath} cannot be edited as text.</span>
                  <button
                    className="command-button"
                    onClick={() => void openActiveFileExternally()}
                  >
                    <FolderOpen size={15} />
                    Open externally
                  </button>
                </div>
              ) : markdownPreview && activeFile.language === "markdown" ? (
                <div
                  className="markdown-preview"
                  dangerouslySetInnerHTML={{ __html: `<p>${markdownToHtml(activeFile.draft)}</p>` }}
                />
              ) : (
                <>
                  {activeFile.readonly && (
                    <div className="readonly-banner">Read-only file. Editing is disabled.</div>
                  )}
                  <Editor
                    theme="vs-dark"
                    language={languageFromPath(activeFile.relativePath)}
                    value={activeFile.draft}
                    path={activeFile.relativePath}
                    options={{
                      minimap: { enabled: false },
                      fontSize: 13,
                      fontLigatures: true,
                      lineNumbersMinChars: 3,
                      readOnly: activeFile.readonly,
                      scrollBeyondLastLine: false,
                      wordWrap: "on",
                      padding: { top: 14, bottom: 18 }
                    }}
                    onChange={(value) => {
                      if (activeFile.readonly) return;
                      setOpenFiles((current) =>
                        current.map((file) =>
                          file.relativePath === activeFile.relativePath
                            ? {
                                ...file,
                                draft: value ?? "",
                                dirty: (value ?? "") !== file.content
                              }
                            : file
                        )
                      );
                    }}
                  />
                </>
              )
            ) : (
              <div className="empty-editor">Select a text, code, or Markdown file.</div>
            )}
          </div>
        </section>
      </aside>

      <section className="bottom-drawer">
        <div className="drawer-tabs">
          <div className="drawer-tab-group">
            <button
              className={bottomTab === "diff" ? "active" : ""}
              data-testid="diff-tab"
              onClick={() => void showDiff()}
            >
              <GitBranch size={14} />
              Diff
            </button>
            <button
              className={bottomTab === "terminal" ? "active" : ""}
              data-testid="terminal-tab"
              onClick={() => void showTerminal()}
            >
              <TerminalSquare size={14} />
              Terminal
            </button>
          </div>
          <div className="drawer-controls">
            {bottomTab === "terminal" ? (
              <>
                <button className="tool-button" onClick={clearTerminal} title="Clear terminal">
                  <Eraser size={14} />
                </button>
                <button className="tool-button" onClick={() => void restartTerminal()} title="Restart terminal">
                  <RotateCcw size={14} />
                </button>
              </>
            ) : null}
            <button
              className="tool-button"
              onClick={toggleDrawerSize}
              title={drawerSize === "tall" ? "Restore drawer" : "Expand drawer"}
            >
              {drawerSize === "tall" ? <Minimize2 size={14} /> : <Maximize2 size={14} />}
            </button>
            <button
              className="tool-button"
              onClick={() => setDrawerSize((current) => (current === "collapsed" ? "normal" : "collapsed"))}
              title={drawerSize === "collapsed" ? "Show drawer" : "Hide drawer"}
            >
              <PanelBottom size={14} />
            </button>
          </div>
        </div>
        {drawerSize === "collapsed" ? null : bottomTab === "diff" ? (
          <div className="diff-list" data-testid="diff-list">
            <div className="diff-actions">
              <span className="muted">
                {diffsLoading
                  ? "Loading Git diff..."
                  : diffsStale
                    ? pendingCheckpointFileCount === 0
                      ? "Git diff not loaded."
                      : `${pendingCheckpointFileCount} Claude checkpoint files, Git diff not loaded`
                    : pendingCheckpointFileCount === 0 && visibleDiffs.length === 0
                      ? "No pending reviews."
                      : `${pendingCheckpointFileCount} Claude checkpoint files, ${visibleDiffs.length} Git files pending`}
              </span>
              <div>
                <button
                  className="mini-button"
                  disabled={!activeProject || diffsLoading}
                  onClick={() => void loadGitDiffs()}
                >
                  {diffsLoading ? <Loader2 className="spin" size={13} /> : <RefreshCcw size={13} />}
                  {diffsStale ? "Load Git" : "Refresh Git"}
                </button>
                <button
                  className="mini-button"
                  disabled={pendingCheckpointFileCount === 0}
                  onClick={() => void acceptAllCheckpoints()}
                >
                  <Check size={13} />
                  Accept Claude
                </button>
                <button
                  className="mini-button danger"
                  disabled={!activeProject || pendingCheckpointFileCount === 0}
                  onClick={() => {
                    if (!window.confirm("Reject all pending Claude checkpoint changes?")) return;
                    void rejectAllCheckpoints();
                  }}
                >
                  <Trash2 size={13} />
                  Reject Claude
                </button>
                <button
                  className="mini-button"
                  disabled={visibleDiffs.length === 0}
                  onClick={() =>
                    setAcceptedDiffKeys((current) => {
                      const next = new Set(current);
                      for (const file of visibleDiffs) next.add(diffKey(file));
                      return next;
                    })
                  }
                >
                  <Check size={13} />
                  Mark Git reviewed
                </button>
                <button
                  className="mini-button danger"
                  disabled={!activeProject || visibleDiffs.length === 0}
                  onClick={() => {
                    if (!activeProject) return;
                    if (!window.confirm("Discard all visible file changes?")) return;
                    void discardDiffFiles(visibleDiffs);
                  }}
                >
                  <Trash2 size={13} />
                  Reject Git
                </button>
              </div>
            </div>
            {pendingCheckpoints.length > 0 && (
              <section className="diff-section" data-testid="checkpoint-review-section">
                <div className="diff-section-title">Claude checkpoints</div>
                {pendingCheckpoints.map((checkpoint) =>
                  pendingCheckpointFiles(checkpoint).map((file) => (
                    <details key={`${checkpoint.id}:${file.path}`} className="checkpoint-detail" open>
                      <summary>
                        <span>
                          {checkpoint.label} · {file.path}
                        </span>
                        <b>+{file.additions} / -{file.deletions}</b>
                        <button
                          className="tool-button"
                          onClick={(event) => {
                            event.preventDefault();
                            void openFileByRelativePath(file.path);
                          }}
                          title="Open checkpoint file"
                        >
                          <FolderOpen size={14} />
                        </button>
                        <button
                          className="tool-button"
                          onClick={(event) => {
                            event.preventDefault();
                            void acceptCheckpointReview(checkpoint, file.path);
                          }}
                          title="Accept checkpoint file"
                        >
                          <Check size={14} />
                        </button>
                        <button
                          className="tool-button"
                          onClick={(event) => {
                            event.preventDefault();
                            if (!window.confirm(`Reject checkpoint changes in ${file.path}?`)) return;
                            void rejectCheckpointReview(checkpoint, file.path);
                          }}
                          title="Reject checkpoint file"
                        >
                          <RotateCcw size={14} />
                        </button>
                      </summary>
                      <pre>{file.diff}</pre>
                    </details>
                  ))
                )}
              </section>
            )}
            {visibleDiffs.length > 0 && (
              <div className="diff-section-title">Git working tree</div>
            )}
            {visibleDiffs.map((file) => (
              <details key={file.path} open>
                <summary>
                  <span>{file.path}</span>
                  <b>+{file.additions} / -{file.deletions}</b>
                  <button
                    className="tool-button"
                    onClick={(event) => {
                      event.preventDefault();
                      void openFileByRelativePath(file.path);
                    }}
                    title="Open diff file"
                  >
                    <FolderOpen size={14} />
                  </button>
                  <button
                    className="tool-button"
                    onClick={(event) => {
                      event.preventDefault();
                      setAcceptedDiffKeys((current) => new Set(current).add(diffKey(file)));
                    }}
                    title="Mark file reviewed"
                  >
                    <Check size={14} />
                  </button>
                  <button
                    className="tool-button"
                    onClick={(event) => {
                      event.preventDefault();
                      if (activeProject) {
                        if (!window.confirm(`Discard changes in ${file.path}?`)) return;
                        void discardDiffFiles([file]);
                      }
                    }}
                    title="Discard file changes"
                  >
                    <RotateCcw size={14} />
                  </button>
                </summary>
                <pre>{file.diff}</pre>
              </details>
            ))}
          </div>
        ) : (
          <div
            className="terminal-host"
            data-testid="terminal-host"
            onClick={() => terminalRef.current?.focus()}
            ref={terminalHostRef}
          />
        )}
      </section>

      {settingsOpen && settings && (
        <div className="modal-backdrop" onClick={() => setSettingsOpen(false)}>
          <section className="settings-modal" data-testid="settings-modal" onClick={(event) => event.stopPropagation()}>
            <header>
              <h2>Settings</h2>
              <button className="tool-button" onClick={() => setSettingsOpen(false)} title="Close">
                <X size={16} />
              </button>
            </header>
            <label>
              <span>Claude executable</span>
              <input
                value={settings.claudePath}
                onChange={(event) => void updateSettings({ claudePath: event.target.value })}
              />
            </label>
            <label>
              <span>Bridge mode</span>
              <select
                value={settings.claudeMode}
                onChange={(event) =>
                  void updateSettings({ claudeMode: event.target.value as WorkbenchSettings["claudeMode"] })
                }
              >
                <option value="auto">Auto</option>
                <option value="sdk">SDK</option>
                <option value="cli">CLI</option>
              </select>
            </label>
            <label>
              <span>Permission mode</span>
              <select
                value={settings.permissionMode}
                onChange={(event) =>
                  void updateSettings({
                    permissionMode: event.target
                      .value as WorkbenchSettings["permissionMode"]
                  })
                }
              >
                <option value="default">Default</option>
                <option value="acceptEdits">Accept edits</option>
                <option value="plan">Plan</option>
                <option value="auto">Auto</option>
                <option value="dontAsk">Don't ask</option>
              </select>
            </label>
            <div className="health-card">
              <strong>
                {settings.claudeMode === "auto"
                  ? health?.resolvedMode ?? "unavailable"
                  : settings.claudeMode}
              </strong>
              <span>
                {health?.claudeVersion ??
                  (health?.resolvedMode === "unavailable" ? "Claude not detected" : "Claude executable found")}
              </span>
              <span>{health?.baseUrlDetected ? "Proxy base URL detected" : "No proxy base URL"}</span>
              <span>{health?.tokenDetected ? "Auth token detected" : "No auth token detected"}</span>
            </div>
            <div className="log-card" data-testid="app-log-card">
              <div className="log-card-header">
                <strong>App logs</strong>
                <div>
                  <button
                    className="tool-button"
                    disabled={logsBusy}
                    onClick={() => void copyDiagnostics()}
                    title="Copy diagnostics"
                  >
                    <Copy size={15} />
                  </button>
                  <button
                    className="tool-button"
                    disabled={logsBusy}
                    onClick={() => void refreshAppLogs()}
                    title="Refresh logs"
                  >
                    <RefreshCcw size={15} />
                  </button>
                  <button
                    className="tool-button"
                    disabled={logsBusy}
                    onClick={() => void revealAppLogs()}
                    title="Reveal logs"
                  >
                    <FolderOpen size={15} />
                  </button>
                  <button
                    className="tool-button"
                    disabled={logsBusy}
                    onClick={() => void clearAppLogs()}
                    title="Clear logs"
                  >
                    <Trash2 size={15} />
                  </button>
                </div>
              </div>
              <span className="log-path">{appLogs?.path ?? "Loading log path"}</span>
              <span>
                {appLogs
                  ? `${formatBytes(appLogs.size)} · ${appLogs.updatedAt ? new Date(appLogs.updatedAt).toLocaleString() : "no writes yet"}`
                  : "Loading logs"}
              </span>
              {diagnosticsStatus ? <span className="log-status">{diagnosticsStatus}</span> : null}
              <pre>{appLogs?.lines.length ? appLogs.lines.join("\n") : "No log entries yet."}</pre>
            </div>
            <button className="command-button" onClick={() => setSettingsOpen(false)}>
              <Check size={15} />
              Done
            </button>
          </section>
        </div>
      )}

      {fileAction && (
        <div className="modal-backdrop" onClick={() => setFileAction(null)}>
          <form
            className="file-action-modal"
            data-testid="file-action-modal"
            onClick={(event) => event.stopPropagation()}
            onSubmit={(event) => {
              event.preventDefault();
              void submitFileAction();
            }}
          >
            <header>
              <h2>{fileAction.title}</h2>
              <button
                className="tool-button"
                type="button"
                onClick={() => setFileAction(null)}
                title="Close"
              >
                <X size={16} />
              </button>
            </header>
            <label>
              <span>{fileAction.label}</span>
              <input
                autoFocus
                value={fileAction.value}
                onChange={(event) =>
                  setFileAction((current) =>
                    current ? { ...current, value: event.target.value } : current
                  )
                }
              />
            </label>
            <div className="file-action-buttons">
              <button className="command-button" type="button" onClick={() => setFileAction(null)}>
                Cancel
              </button>
              <button className="command-button primary" type="submit">
                <Check size={15} />
                Apply
              </button>
            </div>
          </form>
        </div>
      )}

      {sessionRename && (
        <div className="modal-backdrop" onClick={() => setSessionRename(null)}>
          <form
            className="session-rename-modal"
            data-testid="session-rename-modal"
            onClick={(event) => event.stopPropagation()}
            onSubmit={(event) => {
              event.preventDefault();
              void submitSessionRename();
            }}
          >
            <header>
              <h2>Rename thread</h2>
              <button
                className="tool-button"
                type="button"
                onClick={() => setSessionRename(null)}
                title="Close"
              >
                <X size={16} />
              </button>
            </header>
            <label>
              <span>Thread name</span>
              <input
                autoFocus
                value={sessionRename.value}
                onChange={(event) =>
                  setSessionRename((current) =>
                    current ? { ...current, value: event.target.value } : current
                  )
                }
              />
            </label>
            <div className="file-action-buttons">
              <button
                className="command-button"
                type="button"
                onClick={() => setSessionRename(null)}
              >
                Cancel
              </button>
              <button className="command-button primary" type="submit">
                <Check size={15} />
                Apply
              </button>
            </div>
          </form>
        </div>
      )}

      {quickOpen && (
        <div className="modal-backdrop" onClick={() => setQuickOpen(false)}>
          <section
            className="quick-open-modal"
            data-testid="quick-open-modal"
            onClick={(event) => event.stopPropagation()}
          >
            <label className="quick-open-input">
              <Search size={15} />
              <input
                autoFocus
                value={quickOpenQuery}
                placeholder="Open file"
                onChange={(event) => setQuickOpenQuery(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Escape") {
                    event.preventDefault();
                    setQuickOpen(false);
                  }
                  if (event.key === "Enter" && quickOpenResults[0]) {
                    event.preventDefault();
                    void chooseQuickOpenFile(quickOpenResults[0]);
                  }
                }}
              />
            </label>
            <div className="quick-open-results">
              {quickOpenResults.length > 0 ? (
                quickOpenResults.map((node, index) => (
                  <button
                    key={node.relativePath}
                    className={`quick-open-item ${index === 0 ? "is-first" : ""}`.trim()}
                    onClick={() => void chooseQuickOpenFile(node)}
                    title={node.relativePath}
                  >
                    <FileCode2 size={14} />
                    <span>{node.relativePath}</span>
                    {node.binary ? <b>BIN</b> : null}
                  </button>
                ))
              ) : (
                <div className="quick-open-empty">No files found</div>
              )}
            </div>
          </section>
        </div>
      )}
    </main>
  );
}

function FileTree({
  nodes,
  onOpen,
  level = 0
}: {
  nodes: FileNode[];
  onOpen: (node: FileNode) => void;
  level?: number;
}): ReactElement {
  return (
    <div className={level === 0 ? "tree" : "tree-children"}>
      {nodes.map((node) => (
        <div key={node.relativePath || node.path}>
          <button
            className={`tree-item ${node.kind}`}
            data-testid={`file-tree-${node.relativePath || node.name}`}
            style={{ paddingLeft: 10 + level * 14 }}
            onClick={() => onOpen(node)}
            title={node.relativePath}
          >
            {node.kind === "directory" ? <ChevronRight size={13} /> : <FileCode2 size={13} />}
            <span>{node.name}</span>
          </button>
          {node.kind === "directory" && node.children && (
            <FileTree nodes={node.children} onOpen={onOpen} level={level + 1} />
          )}
        </div>
      ))}
    </div>
  );
}

function diffKey(file: DiffFile): string {
  return `${file.path}:${stableHash(file.diff)}`;
}

function pendingCheckpointFiles(checkpoint: CheckpointRecord): CheckpointFile[] {
  return checkpoint.files.filter((file) => !file.accepted && !file.rejected);
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function flattenFileNodes(nodes: FileNode[]): FileNode[] {
  const flattened: FileNode[] = [];
  for (const node of nodes) {
    flattened.push(node);
    if (node.children?.length) {
      flattened.push(...flattenFileNodes(node.children));
    }
  }
  return flattened;
}

function filterFileTree(nodes: FileNode[], query: string): FileNode[] {
  const normalizedQuery = query.trim().toLowerCase();
  if (!normalizedQuery) {
    return nodes;
  }

  return nodes.flatMap((node) => {
    const children = node.children ? filterFileTree(node.children, normalizedQuery) : [];
    const matches = `${node.name} ${node.relativePath}`.toLowerCase().includes(normalizedQuery);
    if (!matches && children.length === 0) {
      return [];
    }
    return [{ ...node, children: children.length > 0 ? children : node.children }];
  });
}

function findFileNodeByRelativePath(nodes: FileNode[], relativePath: string): FileNode | null {
  for (const node of nodes) {
    if (node.relativePath === relativePath) {
      return node;
    }
    if (node.children?.length) {
      const child = findFileNodeByRelativePath(node.children, relativePath);
      if (child) return child;
    }
  }
  return null;
}

function buildDiagnosticsText({
  activeProject,
  settings,
  health,
  gitStatus,
  logs
}: {
  activeProject: ProjectRecord | null;
  settings: WorkbenchSettings | null;
  health: BridgeHealth | null;
  gitStatus: GitStatus;
  logs: AppLogSnapshot;
}): string {
  return [
    "Claude Code Workbench diagnostics",
    `Generated: ${new Date().toISOString()}`,
    "",
    "Project",
    `Name: ${activeProject?.name ?? "none"}`,
    `Path: ${activeProject?.path ?? "none"}`,
    "",
    "Claude bridge",
    `Mode: ${settings?.claudeMode ?? "unknown"}`,
    `Resolved mode: ${health?.resolvedMode ?? "unknown"}`,
    `Claude path: ${settings?.claudePath ?? "unknown"}`,
    `Claude version: ${health?.claudeVersion ?? "unknown"}`,
    `Proxy configured: ${health?.baseUrlDetected ? "yes" : "no"}`,
    `Auth detected: ${health?.tokenDetected ? "yes" : "no"}`,
    "",
    "Git",
    `Repository: ${gitStatus.isRepo ? "yes" : "no"}`,
    `Branch: ${gitStatus.branch ?? "unknown"}`,
    `Ahead/behind: ${gitStatus.ahead}/${gitStatus.behind}`,
    `Changed files: ${gitStatus.files.length}`,
    "",
    "App log",
    `Path: ${logs.path}`,
    `Size: ${formatBytes(logs.size)}`,
    `Updated: ${logs.updatedAt ? new Date(logs.updatedAt).toISOString() : "never"}`,
    ...logs.lines.slice(-40)
  ].join("\n");
}

async function copyTextToClipboard(text: string): Promise<void> {
  if (navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(text);
    return;
  }

  const textarea = document.createElement("textarea");
  textarea.value = text;
  textarea.setAttribute("readonly", "true");
  textarea.style.position = "fixed";
  textarea.style.left = "-9999px";
  document.body.appendChild(textarea);
  textarea.select();
  const copied = document.execCommand("copy");
  textarea.remove();
  if (!copied) {
    throw new Error("Clipboard is unavailable.");
  }
}

function normalizePromptPath(value: string | null): string {
  return (value ?? "").trim().replaceAll("\\", "/").replace(/^\/+/, "");
}

function parentDirectory(relativePath: string): string {
  const index = relativePath.lastIndexOf("/");
  return index > 0 ? relativePath.slice(0, index) : "";
}

function suggestedNewFilePath(activeFile: OpenFile | null): string {
  const parent = activeFile ? parentDirectory(activeFile.relativePath) : "";
  return parent ? `${parent}/untitled.md` : "untitled.md";
}

function suggestedNewDirectoryPath(activeFile: OpenFile | null): string {
  const parent = activeFile ? parentDirectory(activeFile.relativePath) : "";
  return parent ? `${parent}/new-folder` : "new-folder";
}

function stableHash(value: string): string {
  let hash = 2166136261;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36);
}
