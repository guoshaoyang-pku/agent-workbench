import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AppLogService } from "../src/main/services/appLog";

let root: string;
let logPath: string;

describe("AppLogService", () => {
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "ccw-logs-"));
    logPath = join(root, "workbench.log");
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("writes redacted tail snapshots", async () => {
    const logs = new AppLogService({ filePath: logPath });

    logs.info("boot ANTHROPIC_AUTH_TOKEN=sk-ant-abcdefghijklmnop", {
      authToken: "sk-ant-secretsecretsecret",
      nested: { ok: true }
    });
    logs.logger("claude").warn("Bearer abcdefghijklmnop");

    const snapshot = await logs.readSnapshot();
    const text = snapshot.lines.join("\n");

    expect(snapshot.path).toBe(logPath);
    expect(text).toContain("[redacted-token]");
    expect(text).toContain("claude");
    expect(text).not.toContain("sk-ant-abcdefghijklmnop");
    expect(text).not.toContain("secretsecretsecret");
    expect(text).not.toContain("abcdefghijklmnop");
  });

  it("clears and then records the clear operation", async () => {
    const logs = new AppLogService({ filePath: logPath });
    logs.info("before clear");

    const cleared = await logs.clear();

    expect(cleared.lines.join("\n")).toContain("Application log cleared");
    expect(cleared.lines.join("\n")).not.toContain("before clear");
  });

  it("supports synchronous fatal logging", async () => {
    const logs = new AppLogService({ filePath: logPath });

    logs.fatal("fatal path", { password: "super-secret-value" });

    const raw = await readFile(logPath, "utf8");
    expect(raw).toContain("fatal path");
    expect(raw).toContain("[redacted-token]");
    expect(raw).not.toContain("super-secret-value");
  });

  it("rotates bounded append logs", async () => {
    const logs = new AppLogService({ filePath: logPath, maxBytes: 80 });
    logs.info("first line with enough content to exceed the tiny test rotation budget");
    await logs.readSnapshot();
    logs.info("second line after rotation");

    const snapshot = await logs.readSnapshot();

    await expect(stat(`${logPath}.1`)).resolves.toBeTruthy();
    expect(snapshot.lines.join("\n")).toContain("second line after rotation");
  });
});
