import { spawn as nodeSpawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { access, stat } from "node:fs/promises";
import { basename, delimiter, isAbsolute, join, resolve, sep } from "node:path";
import type { BridgeHealth, ClaudeEvent, ClaudeSession, WorkbenchSettings } from "../../../shared/types";
import {
  extractErrorMessage,
  extractProviderSessionId,
  isResultPayload,
  JsonLineDecoder,
  normalizeClaudeMessages,
  type JsonLineItem
} from "./normalizer";
import { redactSensitive, redactText, safeErrorMessage } from "./redaction";

export type ClaudeBridgeEventCallback = (event: ClaudeEvent) => void;

type Logger = Pick<Console, "debug" | "info" | "warn" | "error">;
type SpawnFn = typeof nodeSpawn;
type ClaudeAdapterKind = ClaudeSession["adapter"];

export type ClaudeBridgeOptions = {
  claudePath?: string;
  env?: NodeJS.ProcessEnv;
  logger?: Logger;
  mode?: WorkbenchSettings["claudeMode"];
  onEvent?: ClaudeBridgeEventCallback;
  sdkPackageName?: string;
  settingsProvider?: ClaudeSettingsProvider;
  spawn?: SpawnFn;
};

type ClaudeSettingsProvider = {
  diagnoseSettings?: () => BridgeHealth | Promise<BridgeHealth>;
  getSettings?: () => WorkbenchSettings | Promise<WorkbenchSettings>;
};

type RuntimeSettings = Pick<WorkbenchSettings, "claudeMode" | "claudePath" | "permissionMode">;

type ManagedSession = {
  activeRun?: ActiveRun;
  claudePath: string;
  permissionMode: WorkbenchSettings["permissionMode"];
  providerSessionId?: string;
  record: ClaudeSession;
  sdkClient?: unknown;
};

type ActiveRun = {
  abortController: AbortController;
  adapter: ClaudeAdapterKind;
  canceled: boolean;
  cancelDetail?: string;
  cancelFinalStatus?: Extract<ClaudeSession["status"], "idle" | "paused">;
  child?: ChildProcessWithoutNullStreams;
  closed: boolean;
  killTimer?: NodeJS.Timeout;
};

type SdkRuntime = {
  clientConstructor?: new (options?: unknown) => unknown;
  query?: (input: unknown) => unknown;
};

const DEFAULT_CLAUDE_PATH = "claude";
const DEFAULT_SDK_PACKAGE = "@anthropic-ai/claude-agent-sdk";
const MAX_STDERR_LENGTH = 12_000;

export class ClaudeBridge {
  private readonly claudePathOverride?: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly logger?: Logger;
  private readonly modeOverride?: WorkbenchSettings["claudeMode"];
  private readonly sdkPackageName: string;
  private readonly settingsProvider?: ClaudeSettingsProvider;
  private readonly sessions = new Map<string, ManagedSession>();
  private readonly spawn: SpawnFn;
  private eventCallback?: ClaudeBridgeEventCallback;
  private sdkLoadPromise?: Promise<SdkRuntime | null>;

  constructor(optionsOrSettingsProvider: ClaudeBridgeOptions | ClaudeSettingsProvider = {}) {
    const settingsProviderArgument = isSettingsProvider(optionsOrSettingsProvider)
      ? optionsOrSettingsProvider
      : undefined;
    const options: ClaudeBridgeOptions = settingsProviderArgument
      ? {}
      : (optionsOrSettingsProvider as ClaudeBridgeOptions);

    this.claudePathOverride = options.claudePath;
    this.env = options.env ?? {};
    this.eventCallback = options.onEvent;
    this.logger = options.logger;
    this.modeOverride = options.mode;
    this.sdkPackageName = options.sdkPackageName ?? DEFAULT_SDK_PACKAGE;
    this.settingsProvider = options.settingsProvider ?? settingsProviderArgument;
    this.spawn = options.spawn ?? nodeSpawn;
  }

  onEvent(callback: ClaudeBridgeEventCallback): () => void {
    this.eventCallback = callback;

    return () => {
      if (this.eventCallback === callback) {
        this.eventCallback = undefined;
      }
    };
  }

  setEventCallback(callback: ClaudeBridgeEventCallback | undefined): void {
    this.eventCallback = callback;
  }

  async startSession(projectPath: string, title?: string): Promise<ClaudeSession> {
    const resolvedProjectPath = await this.resolveExistingDirectory(projectPath);
    const settings = await this.resolveRuntimeSettings();
    const adapter = await this.resolveInitialAdapter(settings.claudeMode);
    const now = Date.now();
    const record: ClaudeSession = {
      id: randomUUID(),
      projectPath: resolvedProjectPath,
      title: title?.trim() || basename(resolvedProjectPath) || resolvedProjectPath,
      adapter,
      status: "idle",
      createdAt: now,
      updatedAt: now
    };

    this.sessions.set(record.id, {
      claudePath: settings.claudePath,
      permissionMode: settings.permissionMode,
      providerSessionId: record.providerSessionId,
      record
    });
    this.emit({ type: "session", session: this.copySession(record) });

    return this.copySession(record);
  }

  listSessions(projectPath: string): ClaudeSession[] {
    const resolvedProjectPath = resolve(projectPath);

    return Array.from(this.sessions.values())
      .filter((session) => session.record.projectPath === resolvedProjectPath)
      .map((session) => this.copySession(session.record));
  }

  async hydrateSession(session: ClaudeSession): Promise<ClaudeSession> {
    const existing = this.sessions.get(session.id);
    if (existing) {
      return this.copySession(existing.record);
    }

    const settings = await this.resolveRuntimeSettings();
    const record: ClaudeSession = {
      ...session,
      projectPath: resolve(session.projectPath),
      status: session.status === "running" ? "idle" : session.status
    };

    this.sessions.set(record.id, {
      claudePath: settings.claudePath,
      permissionMode: settings.permissionMode,
      providerSessionId: record.providerSessionId,
      record
    });

    this.emit({ type: "session", session: this.copySession(record) });
    return this.copySession(record);
  }

  renameSession(sessionId: string, title: string): ClaudeSession | undefined {
    const session = this.sessions.get(sessionId);
    const cleanTitle = title.trim();
    if (!cleanTitle) {
      throw new Error("Claude session title is required.");
    }
    if (!session) {
      return undefined;
    }

    session.record = {
      ...session.record,
      title: cleanTitle,
      updatedAt: Date.now()
    };
    this.emit({ type: "session", session: this.copySession(session.record) });
    return this.copySession(session.record);
  }

  async continueSession(sessionId: string, prompt: string): Promise<void> {
    const session = this.requireSession(sessionId);

    if (!session.providerSessionId) {
      const message = "Claude session cannot continue before Claude returns a provider session id";
      this.emitError(session, message);
      throw new Error(message);
    }

    await this.sendMessage(sessionId, prompt);
  }

  async sendMessage(sessionId: string, prompt: string): Promise<void> {
    const session = this.requireSession(sessionId);

    if (session.activeRun) {
      const message = "Claude is already processing a message for this session";
      this.emitError(session, message);
      throw new Error(message);
    }

    if (prompt.trim().length === 0) {
      const message = "Claude prompt cannot be empty";
      this.emitError(session, message);
      throw new Error(message);
    }

    await this.refreshSessionRuntime(session);

    this.emit({
      type: "message",
      sessionId: session.record.id,
      role: "user",
      text: redactText(prompt),
      at: Date.now()
    });
    this.updateStatus(session, "running");

    try {
      await this.sendUsingSessionAdapter(session, prompt);
      this.updateStatus(session, "idle");
    } catch (error) {
      if (error instanceof ClaudeCanceledError) {
        this.updateStatus(session, error.finalStatus, error.detail);
        return;
      }

      const message = safeErrorMessage(error);
      this.updateStatus(session, "error", message);
      this.emitError(session, message);
      throw new Error(message);
    }
  }

  async cancel(sessionId: string): Promise<void> {
    const session = this.requireSession(sessionId);
    await this.stopRun(session, {
      finalStatus: "idle",
      finalDetail: "Canceled",
      progressDetail: "Canceling"
    });
  }

  async pause(sessionId: string): Promise<void> {
    const session = this.requireSession(sessionId);
    await this.stopRun(session, {
      finalStatus: "paused",
      finalDetail: "Paused",
      progressDetail: "Pausing"
    });
  }

  private async stopRun(
    session: ManagedSession,
    options: {
      finalDetail: string;
      finalStatus: Extract<ClaudeSession["status"], "idle" | "paused">;
      progressDetail: string;
    }
  ): Promise<void> {
    const run = session.activeRun;

    if (!run) {
      return;
    }

    run.canceled = true;
    run.cancelDetail = options.finalDetail;
    run.cancelFinalStatus = options.finalStatus;
    run.abortController.abort();
    this.updateStatus(session, "running", options.progressDetail);

    if (run.child && !run.closed) {
      run.child.kill("SIGTERM");
      const killTimer = setTimeout(() => {
        if (run.child && !run.closed) {
          run.child.kill("SIGKILL");
        }
      }, 1_500);
      run.killTimer = killTimer;
      unrefTimer(killTimer);
    }

    await this.tryCancelSdkClient(session.sdkClient);
  }

  cancelAll(): void {
    for (const sessionId of this.sessions.keys()) {
      void this.cancel(sessionId).catch((error) => {
        this.logger?.debug(`Claude cancelAll ignored failure: ${safeErrorMessage(error)}`);
      });
    }
  }

  async diagnose(): Promise<BridgeHealth> {
    if (this.settingsProvider?.diagnoseSettings) {
      return this.settingsProvider.diagnoseSettings();
    }

    const settings = await this.resolveRuntimeSettings();
    const sdkAvailable = Boolean(await this.loadSdkRuntime());
    const cliAvailable = await commandLooksAvailable(settings.claudePath);
    const resolvedMode = resolveHealthMode(settings.claudeMode, sdkAvailable, cliAvailable);

    return {
      mode: settings.claudeMode,
      resolvedMode,
      claudePath: settings.claudePath,
      sdkAvailable,
      settingsDetected: Boolean(this.settingsProvider),
      baseUrlDetected: Boolean(process.env.ANTHROPIC_BASE_URL || process.env.CLAUDE_CODE_BASE_URL),
      tokenDetected: Boolean(
        process.env.ANTHROPIC_API_KEY ||
          process.env.ANTHROPIC_AUTH_TOKEN ||
          process.env.CLAUDE_CODE_OAUTH_TOKEN
      ),
      notes: [
        ...(settings.claudeMode === "cli" && sdkAvailable ? ["CLI mode selected; SDK availability is ignored."] : []),
        ...(settings.claudeMode === "sdk" && !sdkAvailable && cliAvailable ? ["Claude Agent SDK unavailable; CLI fallback is available."] : []),
        ...(sdkAvailable ? [] : ["Claude Agent SDK package was not resolved from the main process."]),
        ...(cliAvailable ? [] : [`Claude CLI was not found at "${settings.claudePath}".`])
      ]
    };
  }

  private async sendUsingSessionAdapter(session: ManagedSession, prompt: string): Promise<void> {
    if (session.record.adapter === "sdk") {
      try {
        await this.runWithAdapter(session, prompt, "sdk");
        return;
      } catch (error) {
        if (error instanceof ClaudeCanceledError) {
          throw error;
        }

        if (!(error instanceof SdkUnavailableError) && !isSdkRuntimeFailure(error)) {
          throw error;
        }

        const message = `Claude Agent SDK unavailable; falling back to CLI: ${safeErrorMessage(error)}`;
        this.logger?.warn(redactText(message));
        this.switchAdapter(session, "cli");
        this.updateStatus(session, "running", "Using Claude CLI fallback");
      }
    }

    await this.runWithAdapter(session, prompt, "cli");
  }

  private async runWithAdapter(session: ManagedSession, prompt: string, adapter: ClaudeAdapterKind): Promise<void> {
    const run: ActiveRun = {
      abortController: new AbortController(),
      adapter,
      canceled: false,
      closed: false
    };

    session.activeRun = run;

    try {
      if (adapter === "sdk") {
        await this.runSdk(session, prompt, run);
      } else {
        await this.runCli(session, prompt, run);
      }

      if (run.canceled) {
        throw new ClaudeCanceledError(run.cancelFinalStatus, run.cancelDetail);
      }
    } catch (error) {
      if (run.canceled || isAbortLikeError(error)) {
        throw new ClaudeCanceledError(run.cancelFinalStatus, run.cancelDetail);
      }

      throw error;
    } finally {
      if (session.activeRun === run) {
        session.activeRun = undefined;
      }
    }
  }

  private async runSdk(session: ManagedSession, prompt: string, run: ActiveRun): Promise<void> {
    const sdk = await this.loadSdkRuntime();

    if (!sdk) {
      throw new SdkUnavailableError("package could not be loaded");
    }

    if (sdk.query) {
      await this.runSdkQuery(session, prompt, run, sdk.query);
      return;
    }

    if (sdk.clientConstructor) {
      await this.runSdkClient(session, prompt, run, sdk.clientConstructor);
      return;
    }

    throw new SdkUnavailableError("package did not expose query or client APIs");
  }

  private async runSdkQuery(
    session: ManagedSession,
    prompt: string,
    run: ActiveRun,
    query: (input: unknown) => unknown
  ): Promise<void> {
    const options = {
      ...this.buildSdkOptions(session),
      abortController: run.abortController,
      signal: run.abortController.signal
    };
    const output = await query({
      prompt,
      options,
      abortController: run.abortController,
      signal: run.abortController.signal
    });

    await this.consumeSdkOutput(session, output, run);
  }

  private async runSdkClient(
    session: ManagedSession,
    prompt: string,
    run: ActiveRun,
    ClientConstructor: new (options?: unknown) => unknown
  ): Promise<void> {
    const client = session.sdkClient ?? new ClientConstructor({ options: this.buildSdkOptions(session) });
    session.sdkClient = client;

    await this.callOptionalMethod(client, ["connect", "start"], run);

    const query = getMethod(client, ["query", "sendMessage", "send"]);

    if (!query) {
      throw new SdkUnavailableError("client did not expose a send method");
    }

    const queryResult = query.call(client, prompt, {
      abortController: run.abortController,
      signal: run.abortController.signal
    }) as unknown;
    const receiver = getMethod(client, ["receiveMessages", "receiveResponse", "messages", "stream"]);
    const receiverResult = receiver?.call(client) as unknown;

    await this.consumeSdkOutput(session, queryResult, run);

    if (receiverResult) {
      await this.consumeSdkOutput(session, receiverResult, run);
    }
  }

  private async consumeSdkOutput(session: ManagedSession, output: unknown, run: ActiveRun): Promise<void> {
    const resolvedOutput = await output;

    if (isAsyncIterable(resolvedOutput)) {
      for await (const raw of resolvedOutput) {
        if (run.abortController.signal.aborted) {
          throw new ClaudeCanceledError();
        }

        this.handleRawClaudePayload(session, raw);
      }
      return;
    }

    if (isIterable(resolvedOutput)) {
      for (const raw of resolvedOutput) {
        this.handleRawClaudePayload(session, raw);
      }
      return;
    }

    if (resolvedOutput !== undefined) {
      this.handleRawClaudePayload(session, resolvedOutput);
    }
  }

  private runCli(session: ManagedSession, prompt: string, run: ActiveRun): Promise<void> {
    const args = [
      "--print",
      "--verbose",
      "--output-format",
      "stream-json",
      "--permission-mode",
      session.permissionMode
    ];

    if (session.providerSessionId) {
      args.push("--resume", session.providerSessionId);
    }

    return new Promise((resolvePromise, reject) => {
      const child = this.spawn(session.claudePath, args, {
        cwd: session.record.projectPath,
        env: { ...process.env, ...this.env },
        stdio: ["pipe", "pipe", "pipe"]
      }) as ChildProcessWithoutNullStreams;
      const decoder = new JsonLineDecoder();
      let stderr = "";
      let settled = false;

      run.child = child;

      const settle = (error?: unknown): void => {
        if (settled) {
          return;
        }

        settled = true;

        if (error) {
          reject(error);
        } else {
          resolvePromise();
        }
      };

      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        for (const item of decoder.push(chunk)) {
          this.handleCliLine(session, item);
        }
      });

      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (chunk: string) => {
        stderr = appendLimited(stderr, chunk, MAX_STDERR_LENGTH);
      });

      child.on("error", (error) => {
        settle(new Error(`Failed to start Claude CLI '${session.claudePath}': ${safeErrorMessage(error)}`));
      });

      child.on("close", (code, signal) => {
        run.closed = true;
        if (run.killTimer) {
          clearTimeout(run.killTimer);
          run.killTimer = undefined;
        }

        for (const item of decoder.flush()) {
          this.handleCliLine(session, item);
        }

        if (run.canceled) {
          settle(new ClaudeCanceledError(run.cancelFinalStatus, run.cancelDetail));
          return;
        }

        if (code === 0) {
          settle();
          return;
        }

        const detail = stderr.trim() ? `: ${redactText(stderr.trim())}` : "";
        settle(new Error(`Claude CLI exited with code ${code ?? "unknown"}${signal ? ` (${signal})` : ""}${detail}`));
      });

      child.stdin.on("error", (error: NodeJS.ErrnoException) => {
        if (error.code !== "EPIPE" && !run.canceled) {
          this.logger?.debug(redactSensitive(error));
        }
      });
      child.stdin.end(prompt);
    });
  }

  private handleCliLine(session: ManagedSession, item: JsonLineItem): void {
    if (item.kind === "json") {
      this.handleRawClaudePayload(session, item.value);
      return;
    }

    this.emit({
      type: "message",
      sessionId: session.record.id,
      role: "system",
      text: item.value,
      at: Date.now()
    });
  }

  private handleRawClaudePayload(session: ManagedSession, raw: unknown): void {
    const providerSessionId = extractProviderSessionId(raw);

    if (providerSessionId) {
      session.providerSessionId = providerSessionId;
      if (session.record.providerSessionId !== providerSessionId) {
        session.record = {
          ...session.record,
          providerSessionId,
          updatedAt: Date.now()
        };
        this.emit({ type: "session", session: this.copySession(session.record) });
      }
    }

    const errorMessage = extractErrorMessage(raw);

    if (errorMessage) {
      this.emitError(session, errorMessage);
      return;
    }

    if (isResultPayload(raw)) {
      return;
    }

    for (const event of normalizeClaudeMessages(session.record.id, raw, Date.now())) {
      if (event.type === "message" && event.role === "user") {
        continue;
      }

      this.emit(event);
    }
  }

  private async loadSdkRuntime(): Promise<SdkRuntime | null> {
    if (!this.sdkLoadPromise) {
      this.sdkLoadPromise = this.importSdkRuntime();
    }

    return this.sdkLoadPromise;
  }

  private async importSdkRuntime(): Promise<SdkRuntime | null> {
    try {
      const module = (await import(/* @vite-ignore */ this.sdkPackageName)) as Record<string, unknown>;
      const defaultExport = isRecord(module.default) ? module.default : undefined;
      const candidates = [module, defaultExport].filter(isRecord);
      const query = candidates.map((candidate) => candidate.query).find(isFunction);
      const clientConstructor = candidates
        .map((candidate) => candidate.ClaudeSDKClient ?? candidate.ClaudeAgentClient)
        .find(isConstructor);

      if (!query && !clientConstructor) {
        return null;
      }

      return { query, clientConstructor };
    } catch (error) {
      this.logger?.debug(`Claude Agent SDK unavailable: ${safeErrorMessage(error)}`);
      return null;
    }
  }

  private async resolveInitialAdapter(mode: WorkbenchSettings["claudeMode"]): Promise<ClaudeAdapterKind> {
    if (mode === "cli") {
      return "cli";
    }

    const sdk = await this.loadSdkRuntime();

    if (sdk) {
      return "sdk";
    }

    if (mode === "sdk") {
      this.logger?.warn("Claude Agent SDK requested but unavailable; using CLI fallback");
    }

    return "cli";
  }

  private buildSdkOptions(session: ManagedSession): Record<string, unknown> {
    const options: Record<string, unknown> = {
      cwd: session.record.projectPath
    };

    if (session.claudePath !== DEFAULT_CLAUDE_PATH) {
      options.pathToClaudeCodeExecutable = session.claudePath;
    }

    options.permissionMode = session.permissionMode;

    if (session.providerSessionId) {
      options.resume = session.providerSessionId;
    }

    return options;
  }

  private async resolveRuntimeSettings(): Promise<RuntimeSettings> {
    const settings = this.settingsProvider?.getSettings ? await this.settingsProvider.getSettings() : undefined;

    return {
      claudePath: this.claudePathOverride || settings?.claudePath || DEFAULT_CLAUDE_PATH,
      claudeMode: this.modeOverride || settings?.claudeMode || "auto",
      permissionMode: settings?.permissionMode || "default"
    };
  }

  private async refreshSessionRuntime(session: ManagedSession): Promise<void> {
    const settings = await this.resolveRuntimeSettings();
    const adapter = await this.resolveInitialAdapter(settings.claudeMode);
    const adapterChanged = session.record.adapter !== adapter;

    session.claudePath = settings.claudePath;
    session.permissionMode = settings.permissionMode;

    if (!adapterChanged) {
      return;
    }

    session.sdkClient = undefined;
    session.record = {
      ...session.record,
      adapter,
      updatedAt: Date.now()
    };
    this.emit({ type: "session", session: this.copySession(session.record) });
  }

  private async resolveExistingDirectory(projectPath: string): Promise<string> {
    const resolvedProjectPath = resolve(projectPath);
    const projectStat = await stat(resolvedProjectPath);

    if (!projectStat.isDirectory()) {
      throw new Error(`Claude project path is not a directory: ${resolvedProjectPath}`);
    }

    return resolvedProjectPath;
  }

  private requireSession(sessionId: string): ManagedSession {
    const session = this.sessions.get(sessionId);

    if (!session) {
      throw new Error(`Unknown Claude session: ${sessionId}`);
    }

    return session;
  }

  private switchAdapter(session: ManagedSession, adapter: ClaudeAdapterKind): void {
    session.record = {
      ...session.record,
      adapter,
      updatedAt: Date.now()
    };
    this.emit({ type: "session", session: this.copySession(session.record) });
  }

  private updateStatus(session: ManagedSession, status: ClaudeSession["status"], detail?: string): void {
    const now = Date.now();
    session.record = {
      ...session.record,
      status,
      updatedAt: now
    };
    this.emit({ type: "session", session: this.copySession(session.record) });
    this.emit({
      type: "status",
      sessionId: session.record.id,
      status,
      detail: detail ? redactText(detail) : undefined,
      at: now
    });
  }

  private emitError(session: ManagedSession, message: string): void {
    this.emit({
      type: "error",
      sessionId: session.record.id,
      message: redactText(message),
      at: Date.now()
    });
  }

  private emit(event: ClaudeEvent): void {
    this.eventCallback?.(event);
  }

  private copySession(session: ClaudeSession): ClaudeSession {
    return { ...session };
  }

  private async callOptionalMethod(client: unknown, methodNames: string[], run: ActiveRun): Promise<void> {
    const method = getMethod(client, methodNames);

    if (!method) {
      return;
    }

    await method.call(client, {
      abortController: run.abortController,
      signal: run.abortController.signal
    });
  }

  private async tryCancelSdkClient(client: unknown): Promise<void> {
    const method = getMethod(client, ["interrupt", "cancel", "abort", "stop"]);

    if (!method) {
      return;
    }

    try {
      await method.call(client);
    } catch (error) {
      this.logger?.debug(`Claude SDK cancellation failed: ${safeErrorMessage(error)}`);
    }
  }
}

class SdkUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SdkUnavailableError";
  }
}

class ClaudeCanceledError extends Error {
  readonly detail: string;
  readonly finalStatus: Extract<ClaudeSession["status"], "idle" | "paused">;

  constructor(
    finalStatus: Extract<ClaudeSession["status"], "idle" | "paused"> = "idle",
    detail = finalStatus === "paused" ? "Paused" : "Canceled"
  ) {
    super("Claude request canceled");
    this.name = "ClaudeCanceledError";
    this.detail = detail;
    this.finalStatus = finalStatus;
  }
}

function unrefTimer(timer: NodeJS.Timeout): void {
  if (typeof timer.unref === "function") {
    timer.unref();
  }
}

function appendLimited(current: string, chunk: string, maxLength: number): string {
  const next = current + chunk;
  return next.length > maxLength ? next.slice(next.length - maxLength) : next;
}

function isSdkRuntimeFailure(error: unknown): boolean {
  const message = safeErrorMessage(error);
  return (
    message.includes("spawn ENOTDIR") ||
    message.includes("spawn ENOENT") ||
    message.includes("app.asar") ||
    message.includes("pathToClaudeCodeExecutable") ||
    message.includes("Cannot find module")
  );
}

function getMethod(value: unknown, methodNames: string[]): ((...args: unknown[]) => unknown) | undefined {
  if (!isRecord(value)) {
    return undefined;
  }

  return methodNames.map((methodName) => value[methodName]).find(isFunction);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object";
}

function isSettingsProvider(value: unknown): value is ClaudeSettingsProvider {
  return isRecord(value) && ("getSettings" in value || "diagnoseSettings" in value);
}

function isFunction(value: unknown): value is (...args: unknown[]) => unknown {
  return typeof value === "function";
}

function isConstructor(value: unknown): value is new (options?: unknown) => unknown {
  return typeof value === "function";
}

function isAsyncIterable(value: unknown): value is AsyncIterable<unknown> {
  return isRecord(value) && Symbol.asyncIterator in value;
}

function isIterable(value: unknown): value is Iterable<unknown> {
  return isRecord(value) && Symbol.iterator in value;
}

function isAbortLikeError(error: unknown): boolean {
  if (!(error instanceof Error)) {
    return false;
  }

  return error.name === "AbortError" || /aborted|cancell?ed/i.test(error.message);
}

async function commandLooksAvailable(commandPath: string): Promise<boolean> {
  if (!commandPath) {
    return false;
  }

  if (isAbsolute(commandPath) || commandPath.includes(sep)) {
    return canExecute(commandPath);
  }

  const pathEntries = (process.env.PATH ?? "").split(delimiter).filter(Boolean);

  for (const pathEntry of pathEntries) {
    if (await canExecute(join(pathEntry, commandPath))) {
      return true;
    }
  }

  return false;
}

function resolveHealthMode(
  mode: WorkbenchSettings["claudeMode"],
  sdkAvailable: boolean,
  cliAvailable: boolean
): BridgeHealth["resolvedMode"] {
  if (mode === "cli") {
    return cliAvailable ? "cli" : "unavailable";
  }

  if (mode === "sdk") {
    return sdkAvailable ? "sdk" : cliAvailable ? "cli" : "unavailable";
  }

  return sdkAvailable ? "sdk" : cliAvailable ? "cli" : "unavailable";
}

async function canExecute(filePath: string): Promise<boolean> {
  try {
    await access(filePath, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}
