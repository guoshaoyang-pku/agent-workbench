import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CheckpointService } from "../src/main/services/checkpoints";

let root: string;
let storePath: string;

describe("CheckpointService", () => {
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "ccw-checkpoints-"));
    storePath = join(root, ".ccw", "checkpoints.json");
    await mkdir(join(root, "src"), { recursive: true });
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("captures text changes and rejects pending files back to the checkpoint snapshot", async () => {
    await writeFile(join(root, "src", "index.ts"), "export const before = true;\n", "utf8");
    await writeFile(join(root, "deleted.md"), "remove me later\n", "utf8");
    await writeFile(join(root, "asset.bin"), Buffer.from([0, 1, 2, 3, 255]));

    const service = new CheckpointService({ filePath: storePath });
    const created = await service.create(root, "Manual checkpoint", "session-1");

    await writeFile(join(root, "src", "index.ts"), "export const after = true;\n", "utf8");
    await writeFile(join(root, "added.txt"), "new file\n", "utf8");
    await rm(join(root, "deleted.md"));
    await writeFile(join(root, "asset.bin"), Buffer.from([0, 1, 2, 9, 255]));

    const finalized = await service.finalize(created.id);

    expect(finalized.label).toBe("Manual checkpoint");
    expect(finalized.sessionId).toBe("session-1");
    expect(finalized.status).toBe("pending");
    expect(finalized.files.map((file) => file.path).sort()).toEqual([
      "added.txt",
      "deleted.md",
      "src/index.ts"
    ]);
    expect(finalized.files.find((file) => file.path === "src/index.ts")?.diff).toContain(
      "export const after"
    );
    expect(finalized.files[0]).not.toHaveProperty("beforeContent");

    const afterSingleReject = await service.reject(created.id, "src/index.ts");
    expect(afterSingleReject.status).toBe("pending");
    await expect(readFile(join(root, "src", "index.ts"), "utf8")).resolves.toBe(
      "export const before = true;\n"
    );

    const afterRejectAll = await service.reject(created.id);
    expect(afterRejectAll.status).toBe("rejected");
    await expect(readFile(join(root, "deleted.md"), "utf8")).resolves.toBe("remove me later\n");
    await expect(pathExists(join(root, "added.txt"))).resolves.toBe(false);
  });

  it("accepts checkpoint files without changing the workspace", async () => {
    await writeFile(join(root, "note.md"), "before\n", "utf8");
    const service = new CheckpointService({ filePath: storePath });
    const created = await service.create(root, "Accept fixture");

    await writeFile(join(root, "note.md"), "after\n", "utf8");
    await service.finalize(created.id);
    const accepted = await service.accept(created.id);

    expect(accepted.status).toBe("accepted");
    await expect(readFile(join(root, "note.md"), "utf8")).resolves.toBe("after\n");
  });

  it("does not reject over newer edits made after checkpoint finalization", async () => {
    await writeFile(join(root, "note.md"), "before\n", "utf8");
    const service = new CheckpointService({ filePath: storePath });
    const created = await service.create(root, "Conflict fixture");

    await writeFile(join(root, "note.md"), "after\n", "utf8");
    await service.finalize(created.id);
    await writeFile(join(root, "note.md"), "newer user edit\n", "utf8");

    await expect(service.reject(created.id, "note.md")).rejects.toThrow(
      "changed after the checkpoint was finalized"
    );
    await expect(readFile(join(root, "note.md"), "utf8")).resolves.toBe("newer user edit\n");
  });

  it("throws when accepting or rejecting a file outside the checkpoint", async () => {
    await writeFile(join(root, "note.md"), "before\n", "utf8");
    const service = new CheckpointService({ filePath: storePath });
    const created = await service.create(root, "Missing path fixture");

    await writeFile(join(root, "note.md"), "after\n", "utf8");
    await service.finalize(created.id);

    await expect(service.accept(created.id, "missing.ts")).rejects.toThrow(
      "Checkpoint does not contain missing.ts"
    );
    await expect(service.reject(created.id, "missing.ts")).rejects.toThrow(
      "Checkpoint does not contain missing.ts"
    );
  });

  it("marks unchanged finalized checkpoints as empty", async () => {
    await writeFile(join(root, "note.md"), "same\n", "utf8");
    const service = new CheckpointService({ filePath: storePath });
    const created = await service.create(root, "No-op fixture");
    const finalized = await service.finalize(created.id);

    expect(finalized.status).toBe("empty");
    expect(finalized.files).toEqual([]);
  });

  it("does not persist dotfiles or secret-looking files in checkpoint snapshots", async () => {
    await writeFile(join(root, ".env"), "ANTHROPIC_AUTH_TOKEN=sk-ant-beforesecretvalue\n", "utf8");
    await writeFile(join(root, "secret-token.txt"), "sk-ant-filebeforesecretvalue\n", "utf8");
    await writeFile(join(root, "src", "index.ts"), "export const before = true;\n", "utf8");

    const service = new CheckpointService({ filePath: storePath });
    const created = await service.create(
      root,
      "Token label sk-ant-labelsecretvalue",
      "session-secret"
    );

    await writeFile(join(root, ".env"), "ANTHROPIC_AUTH_TOKEN=sk-ant-aftersecretvalue\n", "utf8");
    await writeFile(join(root, "secret-token.txt"), "sk-ant-fileaftersecretvalue\n", "utf8");
    await writeFile(join(root, "src", "index.ts"), "export const after = true;\n", "utf8");

    const finalized = await service.finalize(created.id);
    expect(finalized.label).toBe("Token label [redacted-token]");
    expect(finalized.files.map((file) => file.path)).toEqual(["src/index.ts"]);

    const rawStore = await readFile(storePath, "utf8");
    expect(rawStore).not.toContain("sk-ant-beforesecretvalue");
    expect(rawStore).not.toContain("sk-ant-aftersecretvalue");
    expect(rawStore).not.toContain("sk-ant-filebeforesecretvalue");
    expect(rawStore).not.toContain("sk-ant-fileaftersecretvalue");
    expect(rawStore).not.toContain("sk-ant-labelsecretvalue");
  });
});

async function pathExists(filePath: string): Promise<boolean> {
  try {
    await stat(filePath);
    return true;
  } catch {
    return false;
  }
}
