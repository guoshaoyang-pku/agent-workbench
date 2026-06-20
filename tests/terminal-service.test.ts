import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { TerminalService } from "../src/main/services/terminal";
import type { TerminalEvent } from "../src/shared/types";

let root: string;

describe("TerminalService", () => {
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "ccw-terminal-"));
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("translates xterm carriage returns for pipe fallback shells", async () => {
    const service = new TerminalService();
    const events: TerminalEvent[] = [];
    service.onEvent((event) => events.push(event));

    const terminal = await service.createTerminal({
      projectPath: root,
      shell: "/bin/sh"
    });

    try {
      service.write(terminal.terminalId, "echo CCW_PIPE_OK\r");
      await expect
        .poll(() => events.filter((event) => event.type === "data").map((event) => event.data).join(""))
        .toContain("CCW_PIPE_OK");
    } finally {
      service.destroy(terminal.terminalId);
    }
  });
});
