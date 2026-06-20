import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ClaudeBridge } from "../src/main/services/claude/ClaudeBridge";
import type { ClaudeEvent, WorkbenchSettings } from "../src/shared/types";

let root: string;

describe("ClaudeBridge CLI adapter", () => {
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "ccw-bridge-"));
  });

  afterEach(async () => {
    vi.useRealTimers();
    await rm(root, { recursive: true, force: true });
  });

  it("streams CLI JSON into normalized events and captures provider session ids", async () => {
    const events: ClaudeEvent[] = [];
    let spawnArgs: string[] = [];
    let promptWritten = "";
    const spawn = (_command: string, args?: readonly string[]) => {
      spawnArgs = [...(args ?? [])];
      const child = new EventEmitter() as EventEmitter & {
        stdout: PassThrough;
        stderr: PassThrough;
        stdin: Writable;
        killed: boolean;
        kill: () => void;
      };
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.killed = false;
      child.kill = () => {
        child.killed = true;
      };
      child.stdin = new Writable({
        write(chunk, _encoding, callback) {
          promptWritten += chunk.toString();
          callback();
        },
        final(callback) {
          child.stdout.write(
            `${JSON.stringify({
              type: "assistant",
              session_id: "provider-session-1",
              message: {
                role: "assistant",
                content: [{ type: "text", text: "done from fixture" }]
              }
            })}\n`
          );
          child.stdout.end();
          queueMicrotask(() => child.emit("close", 0, null));
          callback();
        }
      });
      return child;
    };

    const bridge = new ClaudeBridge({
      claudePath: "claude",
      mode: "cli",
      spawn: spawn as never,
      onEvent: (event) => events.push(event)
    });

    const session = await bridge.startSession(root, "Fixture session");
    await bridge.sendMessage(session.id, "say done");

    expect(spawnArgs).toEqual(
      expect.arrayContaining(["--print", "--verbose", "--output-format", "stream-json"])
    );
    expect(promptWritten).toBe("say done");
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "message",
        role: "assistant",
        text: "done from fixture"
      })
    );
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "session",
        session: expect.objectContaining({
          id: session.id,
          providerSessionId: "provider-session-1"
        })
      })
    );
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "status",
        sessionId: session.id,
        status: "idle"
      })
    );
  });

  it("renames hydrated sessions without changing their ids", async () => {
    const events: ClaudeEvent[] = [];
    const bridge = new ClaudeBridge({
      claudePath: "claude",
      mode: "cli",
      onEvent: (event) => events.push(event)
    });

    const session = await bridge.startSession(root, "Original title");
    const renamed = bridge.renameSession(session.id, "  Renamed title  ");

    expect(renamed).toMatchObject({
      id: session.id,
      title: "Renamed title"
    });
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "session",
        session: expect.objectContaining({
          id: session.id,
          title: "Renamed title"
        })
      })
    );
    expect(() => bridge.renameSession(session.id, "   ")).toThrow(
      "Claude session title is required."
    );
  });

  it("continues CLI sessions with --resume and the original workbench session id", async () => {
    const events: ClaudeEvent[] = [];
    const spawnCalls: Array<{ args: string[]; prompt: string }> = [];
    let callIndex = 0;
    const spawn = (_command: string, args?: readonly string[]) => {
      callIndex += 1;
      const call = { args: [...(args ?? [])], prompt: "" };
      spawnCalls.push(call);
      const child = new EventEmitter() as EventEmitter & {
        stdout: PassThrough;
        stderr: PassThrough;
        stdin: Writable;
        killed: boolean;
        kill: () => boolean;
      };
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.killed = false;
      child.kill = () => {
        child.killed = true;
        return true;
      };
      child.stdin = new Writable({
        write(chunk, _encoding, callback) {
          call.prompt += chunk.toString();
          callback();
        },
        final(callback) {
          child.stdout.write(
            `${JSON.stringify({
              type: "assistant",
              session_id: "provider-session-1",
              message: {
                role: "assistant",
                content: [{ type: "text", text: `turn ${callIndex}` }]
              }
            })}\n`
          );
          child.stdout.end();
          queueMicrotask(() => child.emit("close", 0, null));
          callback();
        }
      });
      return child;
    };

    const bridge = new ClaudeBridge({
      claudePath: "claude",
      mode: "cli",
      spawn: spawn as never,
      onEvent: (event) => events.push(event)
    });

    const session = await bridge.startSession(root, "Resume fixture");
    await bridge.sendMessage(session.id, "first prompt");
    await bridge.continueSession(session.id, "second prompt");

    expect(spawnCalls).toHaveLength(2);
    expect(spawnCalls[0]?.args).not.toContain("--resume");
    expect(spawnCalls[1]?.args).toEqual(
      expect.arrayContaining(["--resume", "provider-session-1"])
    );
    expect(spawnCalls[1]?.prompt).toBe("second prompt");
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "message",
        sessionId: session.id,
        role: "assistant",
        text: "turn 2"
      })
    );
  });

  it("pauses an active CLI run with SIGTERM, escalates to SIGKILL, and keeps the session paused", async () => {
    vi.useFakeTimers();
    const events: ClaudeEvent[] = [];
    const killSignals: Array<NodeJS.Signals | undefined> = [];
    let resolveSpawned: (child: EventEmitter & { stdout: PassThrough }) => void = () => undefined;
    const spawned = new Promise<EventEmitter & { stdout: PassThrough }>((resolve) => {
      resolveSpawned = resolve;
    });
    const spawn = () => {
      const child = new EventEmitter() as EventEmitter & {
        stdout: PassThrough;
        stderr: PassThrough;
        stdin: Writable;
        killed: boolean;
        kill: (signal?: NodeJS.Signals) => boolean;
      };
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.killed = false;
      child.kill = (signal?: NodeJS.Signals) => {
        child.killed = true;
        killSignals.push(signal);
        return true;
      };
      child.stdin = new Writable({
        write(_chunk, _encoding, callback) {
          callback();
        },
        final(callback) {
          child.stdout.write(
            `${JSON.stringify({
              type: "assistant",
              session_id: "provider-session-paused",
              message: {
                role: "assistant",
                content: [{ type: "text", text: "started" }]
              }
            })}\n`
          );
          resolveSpawned(child);
          callback();
        }
      });
      return child;
    };

    const bridge = new ClaudeBridge({
      claudePath: "claude",
      mode: "cli",
      spawn: spawn as never,
      onEvent: (event) => events.push(event)
    });

    const session = await bridge.startSession(root, "Pause fixture");
    const sendPromise = bridge.sendMessage(session.id, "long task");
    const child = await spawned;

    await bridge.pause(session.id);
    expect(killSignals).toEqual(["SIGTERM"]);

    await vi.advanceTimersByTimeAsync(1_500);
    expect(killSignals).toEqual(["SIGTERM", "SIGKILL"]);

    child.stdout.end();
    child.emit("close", null, "SIGKILL");
    await sendPromise;

    expect(events).toContainEqual(
      expect.objectContaining({
        type: "session",
        session: expect.objectContaining({
          id: session.id,
          providerSessionId: "provider-session-paused",
          status: "paused"
        })
      })
    );
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "status",
        sessionId: session.id,
        status: "paused",
        detail: "Paused"
      })
    );
  });

  it("passes cancellation handles inside SDK query options", async () => {
    const events: ClaudeEvent[] = [];
    const sdkSource = [
      "export async function* query(input) {",
      "  if (!input.options?.abortController || !input.options?.signal) {",
      "    throw new Error('missing sdk abort options');",
      "  }",
      "  yield {",
      "    type: 'assistant',",
      "    message: {",
      "      role: 'assistant',",
      "      content: [{ type: 'text', text: 'sdk fixture ok' }]",
      "    }",
      "  };",
      "}"
    ].join("\n");

    const bridge = new ClaudeBridge({
      claudePath: "claude",
      mode: "sdk",
      sdkPackageName: `data:text/javascript;charset=utf-8,${encodeURIComponent(sdkSource)}`,
      onEvent: (event) => events.push(event)
    });

    await expect(bridge.diagnose()).resolves.toMatchObject({
      mode: "sdk",
      resolvedMode: "sdk",
      sdkAvailable: true
    });

    const session = await bridge.startSession(root, "SDK fixture session");
    await bridge.sendMessage(session.id, "say sdk");

    expect(events).toContainEqual(
      expect.objectContaining({
        type: "message",
        role: "assistant",
        text: "sdk fixture ok"
      })
    );
  });

  it("continues SDK sessions with the saved provider session id in resume options", async () => {
    const events: ClaudeEvent[] = [];
    const sdkSource = [
      "let call = 0;",
      "export async function* query(input) {",
      "  call += 1;",
      "  if (call === 2 && input.options?.resume !== 'sdk-provider-1') {",
      "    throw new Error(`missing sdk resume option: ${input.options?.resume}`);",
      "  }",
      "  yield {",
      "    type: 'assistant',",
      "    session_id: 'sdk-provider-1',",
      "    message: {",
      "      role: 'assistant',",
      "      content: [{ type: 'text', text: `sdk turn ${call}` }]",
      "    }",
      "  };",
      "}"
    ].join("\n");

    const bridge = new ClaudeBridge({
      claudePath: "claude",
      mode: "sdk",
      sdkPackageName: `data:text/javascript;charset=utf-8,${encodeURIComponent(sdkSource)}`,
      onEvent: (event) => events.push(event)
    });

    const session = await bridge.startSession(root, "SDK resume fixture");
    await bridge.sendMessage(session.id, "first sdk");
    await bridge.continueSession(session.id, "second sdk");

    expect(events).toContainEqual(
      expect.objectContaining({
        type: "message",
        sessionId: session.id,
        role: "assistant",
        text: "sdk turn 2"
      })
    );
  });

  it("pauses SDK clients through abort and the client cancellation method", async () => {
    const cancelKey = "__ccwSdkPauseCancelCalls";
    (globalThis as Record<string, unknown>)[cancelKey] = 0;
    const events: ClaudeEvent[] = [];
    let resolveProviderSeen: () => void = () => undefined;
    const providerSeen = new Promise<void>((resolve) => {
      resolveProviderSeen = resolve;
    });
    const sdkSource = [
      `const cancelKey = ${JSON.stringify(cancelKey)};`,
      "export class ClaudeSDKClient {",
      "  async start() {}",
      "  query(_prompt, options) {",
      "    return (async function* () {",
      "      yield {",
      "        type: 'assistant',",
      "        session_id: 'sdk-pause-provider',",
      "        message: {",
      "          role: 'assistant',",
      "          content: [{ type: 'text', text: 'sdk pause started' }]",
      "        }",
      "      };",
      "      await new Promise((_resolve, reject) => {",
      "        if (options.signal?.aborted) {",
      "          reject(new Error('aborted'));",
      "          return;",
      "        }",
      "        options.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });",
      "      });",
      "    })();",
      "  }",
      "  async cancel() {",
      "    globalThis[cancelKey] = (globalThis[cancelKey] ?? 0) + 1;",
      "  }",
      "}"
    ].join("\n");

    const bridge = new ClaudeBridge({
      claudePath: "claude",
      mode: "sdk",
      sdkPackageName: `data:text/javascript;charset=utf-8,${encodeURIComponent(sdkSource)}`,
      onEvent: (event) => {
        events.push(event);
        if (event.type === "session" && event.session.providerSessionId === "sdk-pause-provider") {
          resolveProviderSeen();
        }
      }
    });

    const session = await bridge.startSession(root, "SDK pause fixture");
    const sendPromise = bridge.sendMessage(session.id, "long sdk");
    await providerSeen;

    await bridge.pause(session.id);
    await sendPromise;

    expect((globalThis as Record<string, unknown>)[cancelKey]).toBe(1);
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "status",
        sessionId: session.id,
        status: "paused",
        detail: "Paused"
      })
    );
  });

  it("falls back to CLI when the packaged SDK fails to spawn from app.asar", async () => {
    const events: ClaudeEvent[] = [];
    const sdkSource = [
      "export async function* query() {",
      "  const error = new Error('spawn ENOTDIR');",
      "  error.code = 'ENOTDIR';",
      "  throw error;",
      "}"
    ].join("\n");
    let cliStarted = false;
    const spawn = () => {
      cliStarted = true;
      const child = new EventEmitter() as EventEmitter & {
        stdout: PassThrough;
        stderr: PassThrough;
        stdin: Writable;
        killed: boolean;
        kill: () => void;
      };
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.killed = false;
      child.kill = () => {
        child.killed = true;
      };
      child.stdin = new Writable({
        write(_chunk, _encoding, callback) {
          callback();
        },
        final(callback) {
          child.stdout.write(
            `${JSON.stringify({
              type: "assistant",
              message: {
                role: "assistant",
                content: [{ type: "text", text: "cli fallback ok" }]
              }
            })}\n`
          );
          child.stdout.end();
          queueMicrotask(() => child.emit("close", 0, null));
          callback();
        }
      });
      return child;
    };

    const bridge = new ClaudeBridge({
      claudePath: "claude",
      mode: "sdk",
      sdkPackageName: `data:text/javascript;charset=utf-8,${encodeURIComponent(sdkSource)}`,
      spawn: spawn as never,
      onEvent: (event) => events.push(event)
    });

    const session = await bridge.startSession(root, "SDK spawn fallback fixture");
    await bridge.sendMessage(session.id, "say fallback");

    expect(cliStarted).toBe(true);
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "session",
        session: expect.objectContaining({
          id: session.id,
          adapter: "cli"
        })
      })
    );
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "message",
        role: "assistant",
        text: "cli fallback ok"
      })
    );
  });

  it("refreshes runtime settings before sending on an existing session", async () => {
    let settings: WorkbenchSettings = {
      claudePath: "claude-before",
      claudeMode: "cli",
      permissionMode: "default",
      theme: "dark"
    };
    const spawnCalls: Array<{ command: string; args: string[] }> = [];
    const spawn = (command: string, args?: readonly string[]) => {
      spawnCalls.push({ command, args: [...(args ?? [])] });
      const child = new EventEmitter() as EventEmitter & {
        stdout: PassThrough;
        stderr: PassThrough;
        stdin: Writable;
        killed: boolean;
        kill: () => void;
      };
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.killed = false;
      child.kill = () => {
        child.killed = true;
      };
      child.stdin = new Writable({
        write(_chunk, _encoding, callback) {
          callback();
        },
        final(callback) {
          child.stdout.write(
            `${JSON.stringify({
              type: "assistant",
              message: {
                role: "assistant",
                content: [{ type: "text", text: "settings refreshed" }]
              }
            })}\n`
          );
          child.stdout.end();
          queueMicrotask(() => child.emit("close", 0, null));
          callback();
        }
      });
      return child;
    };

    const bridge = new ClaudeBridge({
      settingsProvider: {
        getSettings: () => settings
      },
      spawn: spawn as never
    });

    const session = await bridge.startSession(root, "Settings fixture");
    settings = {
      ...settings,
      claudePath: "claude-after",
      permissionMode: "plan"
    };

    await bridge.sendMessage(session.id, "use updated settings");

    expect(spawnCalls).toHaveLength(1);
    expect(spawnCalls[0]?.command).toBe("claude-after");
    expect(spawnCalls[0]?.args).toEqual(
      expect.arrayContaining(["--permission-mode", "plan"])
    );
  });
});
