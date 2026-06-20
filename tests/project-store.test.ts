import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ProjectStore } from "../src/main/services/projectStore";
import type { ClaudeSession, TranscriptItem } from "../src/shared/types";

let root: string;
let storePath: string;

describe("ProjectStore", () => {
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "ccw-store-"));
    storePath = join(root, "store.json");
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("persists Claude sessions and transcripts across store instances", async () => {
    const firstStore = new ProjectStore({ filePath: storePath });
    const session: ClaudeSession = {
      id: "session-1",
      providerSessionId: "provider-session-1",
      projectPath: root,
      title: "Daily work",
      adapter: "cli",
      status: "idle",
      createdAt: 10,
      updatedAt: 20
    };
    const transcriptItem: TranscriptItem = {
      id: "message-1",
      type: "message",
      sessionId: session.id,
      role: "assistant",
      text: "ready",
      at: 30
    };

    await firstStore.upsertClaudeSession(session);
    await firstStore.appendTranscriptItem(transcriptItem);

    const secondStore = new ProjectStore({ filePath: storePath });
    await expect(secondStore.listClaudeSessions(root)).resolves.toEqual([session]);
    await expect(secondStore.getClaudeSession(session.id)).resolves.toEqual(session);
    await expect(secondStore.listTranscript(session.id)).resolves.toEqual([transcriptItem]);
  });

  it("renames Claude sessions without changing transcript bindings", async () => {
    const store = new ProjectStore({ filePath: storePath });
    const session: ClaudeSession = {
      id: "session-rename",
      providerSessionId: "provider-session-rename",
      projectPath: root,
      title: "Original thread",
      adapter: "cli",
      status: "idle",
      createdAt: 10,
      updatedAt: 20
    };
    const transcriptItem: TranscriptItem = {
      id: "message-rename",
      type: "message",
      sessionId: session.id,
      role: "assistant",
      text: "still here",
      at: 30
    };

    await store.upsertClaudeSession(session);
    await store.appendTranscriptItem(transcriptItem);

    const renamed = await store.renameClaudeSession(session.id, "  Renamed thread  ");

    expect(renamed).toMatchObject({
      ...session,
      title: "Renamed thread",
      updatedAt: expect.any(Number)
    });
    expect(renamed.id).toBe(session.id);
    expect(renamed.updatedAt).toBeGreaterThanOrEqual(session.updatedAt);

    const secondStore = new ProjectStore({ filePath: storePath });
    await expect(secondStore.getClaudeSession(session.id)).resolves.toEqual(renamed);
    await expect(secondStore.listClaudeSessions(root)).resolves.toEqual([renamed]);
    await expect(secondStore.listTranscript(session.id)).resolves.toEqual([transcriptItem]);
  });

  it("rejects blank Claude session titles", async () => {
    const store = new ProjectStore({ filePath: storePath });
    await store.upsertClaudeSession({
      id: "session-blank",
      projectPath: root,
      title: "Keep me",
      adapter: "cli",
      status: "idle",
      createdAt: 10,
      updatedAt: 20
    });

    await expect(store.renameClaudeSession("session-blank", "   ")).rejects.toThrow(
      "Claude session title is required."
    );
    await expect(store.getClaudeSession("session-blank")).resolves.toMatchObject({
      id: "session-blank",
      title: "Keep me"
    });
  });

  it("reports CLI as the resolved mode when CLI mode is selected", async () => {
    const fakeClaude = join(root, "claude");
    await writeFile(fakeClaude, "#!/bin/sh\necho claude-test 1.2.3\n", "utf8");
    await chmod(fakeClaude, 0o755);

    const store = new ProjectStore({ filePath: storePath });
    await store.updateSettings({
      claudePath: fakeClaude,
      claudeMode: "cli"
    });

    const health = await store.diagnoseSettings();
    expect(health.resolvedMode).toBe("cli");
    expect(health.claudeVersion).toBe("claude-test 1.2.3");
  });

  it("redacts token-shaped strings before persisting transcripts", async () => {
    const store = new ProjectStore({ filePath: storePath });
    const transcriptItem: TranscriptItem = {
      id: "message-secret",
      type: "message",
      sessionId: "session-secret",
      role: "user",
      text: "please use ANTHROPIC_AUTH_TOKEN=sk-ant-secrettranscriptvalue",
      at: 42
    };

    await store.appendTranscriptItem(transcriptItem);

    await expect(store.listTranscript("session-secret")).resolves.toEqual([
      {
        ...transcriptItem,
        text: "please use ANTHROPIC_AUTH_TOKEN=[redacted-token]"
      }
    ]);
  });
});
