import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createWorkspaceDirectory,
  createWorkspaceFile,
  deleteWorkspacePath,
  listFileTree,
  openWorkspacePathExternally,
  readWorkspaceFile,
  renameWorkspacePath,
  writeWorkspaceFile,
  WorkspacePathError
} from "../src/main/services/files";

let root: string;

describe("workspace file service", () => {
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "ccw-files-"));
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("reads and writes text files inside the workspace", async () => {
    await writeFile(join(root, "note.md"), "# Hello\n", "utf8");

    const read = await readWorkspaceFile(root, "note.md");
    expect(read.language).toBe("markdown");
    expect(read.content).toBe("# Hello\n");

    const written = await writeWorkspaceFile(root, {
      relativePath: "note.md",
      content: "# Changed\n",
      expectedMtimeMs: read.mtimeMs
    });

    expect(written.relativePath).toBe("note.md");
    await expect(readFile(join(root, "note.md"), "utf8")).resolves.toBe("# Changed\n");
  });

  it("blocks path traversal outside the workspace", async () => {
    await expect(readWorkspaceFile(root, "../outside.txt")).rejects.toBeInstanceOf(
      WorkspacePathError
    );
  });

  it("does not open binary files as editable text", async () => {
    await writeFile(join(root, "asset.bin"), Buffer.from([0, 1, 2, 3, 0, 255]));

    await expect(readWorkspaceFile(root, "asset.bin")).rejects.toThrow(
      "Binary files cannot be opened as text"
    );
  });

  it("builds a lightweight tree without descending into heavy ignored folders", async () => {
    await mkdir(join(root, "src"), { recursive: true });
    await mkdir(join(root, "node_modules", "pkg"), { recursive: true });
    await mkdir(join(root, ".venv", "lib"), { recursive: true });
    await mkdir(join(root, "models", "weights"), { recursive: true });
    await writeFile(join(root, "src", "index.ts"), "export const ok = true;\n", "utf8");
    await writeFile(join(root, "asset.bin"), Buffer.from([0, 1, 2, 3, 0, 255]));
    await writeFile(join(root, "node_modules", "pkg", "ignored.js"), "ignored\n", "utf8");
    await writeFile(join(root, ".venv", "lib", "ignored.py"), "ignored\n", "utf8");
    await writeFile(join(root, "models", "weights", "ignored.bin"), Buffer.from([0, 1, 2]));

    const tree = await listFileTree(root);
    const paths = flattenTree(tree).map((node) => node.relativePath);

    expect(paths).toContain("src");
    expect(paths).toContain("src/index.ts");
    expect(paths).toContain("asset.bin");
    expect(paths).not.toContain("node_modules");
    expect(paths).not.toContain(".venv");
    expect(paths).not.toContain("models");
    expect(flattenTree(tree).find((node) => node.relativePath === "asset.bin")?.binary).toBe(true);
  });

  it("opens existing workspace files externally through an injected opener", async () => {
    await writeFile(join(root, "report.pdf"), "not really a pdf\n", "utf8");
    const opened: string[] = [];

    const result = await openWorkspacePathExternally(root, "report.pdf", async (absolutePath) => {
      opened.push(absolutePath);
      return "";
    });

    expect(result.relativePath).toBe("report.pdf");
    expect(opened).toEqual([result.absolutePath]);
  });

  it("blocks external-open path traversal", async () => {
    await expect(openWorkspacePathExternally(root, "../outside.pdf", async () => "")).rejects.toBeInstanceOf(
      WorkspacePathError
    );
  });

  it("creates, renames, and deletes workspace files safely", async () => {
    const created = await createWorkspaceFile(root, {
      relativePath: "notes/draft.md",
      content: "# Draft\n"
    });
    expect(created).toMatchObject({
      relativePath: "notes/draft.md",
      kind: "file",
      size: 8
    });
    await expect(readFile(join(root, "notes", "draft.md"), "utf8")).resolves.toBe("# Draft\n");

    const renamed = await renameWorkspacePath(root, {
      relativePath: "notes/draft.md",
      newRelativePath: "notes/final.md"
    });
    expect(renamed).toMatchObject({
      relativePath: "notes/final.md",
      kind: "file",
      size: 8
    });
    await expect(readFile(join(root, "notes", "final.md"), "utf8")).resolves.toBe("# Draft\n");

    const deleted = await deleteWorkspacePath(root, { relativePath: "notes/final.md" });
    expect(deleted).toMatchObject({
      relativePath: "notes/final.md",
      kind: "file"
    });
    await expect(stat(join(root, "notes", "final.md"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("creates and deletes workspace directories", async () => {
    const created = await createWorkspaceDirectory(root, { relativePath: "notes" });
    expect(created).toMatchObject({
      relativePath: "notes",
      kind: "directory"
    });

    await writeFile(join(root, "notes", "inside.txt"), "inside\n", "utf8");
    const deleted = await deleteWorkspacePath(root, { relativePath: "notes" });
    expect(deleted).toMatchObject({
      relativePath: "notes",
      kind: "directory"
    });
    await expect(stat(join(root, "notes"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("does not overwrite existing paths during create or rename", async () => {
    await writeFile(join(root, "one.md"), "one\n", "utf8");
    await writeFile(join(root, "two.md"), "two\n", "utf8");

    await expect(createWorkspaceFile(root, { relativePath: "one.md" })).rejects.toThrow(
      "Path already exists"
    );
    await expect(
      renameWorkspacePath(root, { relativePath: "one.md", newRelativePath: "two.md" })
    ).rejects.toThrow("Path already exists");
  });

  it("blocks metadata mutation and directory self-moves", async () => {
    await mkdir(join(root, "docs"), { recursive: true });
    await expect(createWorkspaceFile(root, { relativePath: ".git/config" })).rejects.toThrow(
      "protected workspace metadata"
    );
    await expect(deleteWorkspacePath(root, { relativePath: "." })).rejects.toThrow(
      "workspace root"
    );
    await expect(
      renameWorkspacePath(root, { relativePath: "docs", newRelativePath: "docs/nested/docs" })
    ).rejects.toThrow("Cannot move a directory into itself");
  });
});

function flattenTree(nodes: Awaited<ReturnType<typeof listFileTree>>): Awaited<ReturnType<typeof listFileTree>> {
  return nodes.flatMap((node) => [node, ...(node.children ? flattenTree(node.children) : [])]);
}
