import { execFile } from "node:child_process";
import { rm, stat } from "node:fs/promises";
import path from "node:path";
import { ipcMain as defaultIpcMain, type IpcMain } from "electron";
import { ipcChannels } from "../../shared/ipc";
import type { DiffFile, GitStatus, GitStatusFile } from "../../shared/types";
import { resolveWorkspacePath, resolveWorkspaceRoot, WorkspacePathError } from "./files";

const GIT_MAX_BUFFER = 24 * 1024 * 1024;
const MAX_DIFF_FILES = 80;
const MAX_DIFF_TEXT_LENGTH = 120_000;

type GitRunOptions = {
  allowExitCodes?: number[];
};

type GitDiffOptions = {
  relativePath?: string;
  path?: string;
};

export class GitService {
  status(projectPath: string): Promise<GitStatus> {
    return getGitStatus(projectPath);
  }

  diff(projectPath: string, relativePath?: string): Promise<DiffFile[]> {
    return getGitDiff(projectPath, relativePath ? { relativePath } : {});
  }

  discardFile(projectPath: string, relativePath: string): Promise<GitStatus> {
    return discardGitFile(projectPath, relativePath);
  }
}

export async function getGitStatus(projectPath: string): Promise<GitStatus> {
  if (!(await isGitRepository(projectPath))) {
    return {
      branch: null,
      ahead: 0,
      behind: 0,
      files: [],
      isRepo: false
    };
  }

  const output = await runGit(projectPath, ["status", "--porcelain=v1", "-z", "-b", "--untracked-files=normal", "--", "."]);
  const parsed = parsePorcelainStatus(output.stdout);
  return {
    ...parsed,
    isRepo: true
  };
}

export async function getGitFileDiff(projectPath: string, options: GitDiffOptions | string): Promise<DiffFile> {
  const diffOptions = typeof options === "string" ? { relativePath: options } : options;
  const scopedPath = await resolveWorkspacePath(projectPath, diffOptions.relativePath ?? diffOptions.path ?? ".", {
    mustExist: false
  });
  if (scopedPath.relativePath === "") {
    throw new WorkspacePathError("A file path is required for a file diff.");
  }

  await assertGitRepository(projectPath);

  const status = await getGitPathStatus(projectPath, scopedPath.relativePath);
  const diff = status?.index === "?" && status.workingTree === "?"
    ? await diffUntrackedFile(projectPath, scopedPath.relativePath)
    : await diffTrackedFile(projectPath, scopedPath.relativePath);

  const visibleDiff = truncateDiff(diff);
  const counts = countDiffLines(visibleDiff);
  return {
    path: scopedPath.relativePath,
    diff: visibleDiff,
    additions: counts.additions,
    deletions: counts.deletions
  };
}

export async function getGitDiff(projectPath: string, options: GitDiffOptions = {}): Promise<DiffFile[]> {
  if (options.relativePath || options.path) {
    return [await getGitFileDiff(projectPath, options)];
  }

  const status = await getGitStatus(projectPath);
  if (!status.isRepo) {
    return [];
  }

  const diffs: DiffFile[] = [];
  for (const file of status.files.slice(0, MAX_DIFF_FILES)) {
    try {
      diffs.push(await getGitFileDiff(projectPath, file.path));
    } catch (error) {
      diffs.push({
        path: file.path,
        diff: `Diff omitted: ${error instanceof Error ? error.message : String(error)}`,
        additions: 0,
        deletions: 0
      });
    }
  }
  return diffs;
}

export async function discardGitFile(projectPath: string, options: GitDiffOptions | string): Promise<GitStatus> {
  const diffOptions = typeof options === "string" ? { relativePath: options } : options;
  const scopedPath = await resolveWorkspacePath(projectPath, diffOptions.relativePath ?? diffOptions.path ?? ".", {
    mustExist: false
  });
  if (scopedPath.relativePath === "") {
    throw new WorkspacePathError("A file path is required to discard changes.");
  }

  await assertGitRepository(projectPath);

  const status = await getGitPathStatus(projectPath, scopedPath.relativePath);
  if (!status) {
    return getGitStatus(projectPath);
  }

  if (status.index === "?" && status.workingTree === "?") {
    const targetStats = await stat(scopedPath.absolutePath).catch(() => null);
    if (targetStats?.isDirectory()) {
      await runGit(projectPath, ["clean", "-fd", "--", scopedPath.relativePath]);
    } else {
      await rm(scopedPath.absolutePath, { force: true });
    }
  } else {
    await runGit(projectPath, ["restore", "--staged", "--worktree", "--", scopedPath.relativePath]);
  }

  return getGitStatus(projectPath);
}

export function registerGitHandlers(ipcMain: IpcMain = defaultIpcMain): void {
  ipcMain.handle(ipcChannels.gitStatus, (_event, args: { projectPath: string }) => getGitStatus(args.projectPath));

  ipcMain.handle(ipcChannels.gitDiff, (_event, args: { projectPath: string } & GitDiffOptions) => getGitDiff(args.projectPath, args));

  ipcMain.handle(ipcChannels.gitDiscardFile, (_event, args: { projectPath: string } & GitDiffOptions) =>
    discardGitFile(args.projectPath, args)
  );
}

async function isGitRepository(projectPath: string): Promise<boolean> {
  try {
    await runGit(projectPath, ["rev-parse", "--is-inside-work-tree"]);
    return true;
  } catch {
    return false;
  }
}

async function assertGitRepository(projectPath: string): Promise<void> {
  if (!(await isGitRepository(projectPath))) {
    throw new Error("Project is not inside a Git repository.");
  }
}

async function getGitPathStatus(projectPath: string, relativePath: string): Promise<GitStatusFile | null> {
  const output = await runGit(projectPath, ["status", "--porcelain=v1", "-z", "--untracked-files=normal", "--", relativePath]);
  return parsePorcelainStatus(output.stdout).files[0] ?? null;
}

async function diffTrackedFile(projectPath: string, relativePath: string): Promise<string> {
  const unstaged = await runGit(projectPath, ["diff", "--", relativePath], { allowExitCodes: [0] });
  const staged = await runGit(projectPath, ["diff", "--cached", "--", relativePath], { allowExitCodes: [0] });
  return [staged.stdout, unstaged.stdout].filter(Boolean).join("\n");
}

async function diffUntrackedFile(projectPath: string, relativePath: string): Promise<string> {
  const scopedPath = await resolveWorkspacePath(projectPath, relativePath, { mustExist: true });
  const fileStats = await stat(scopedPath.absolutePath);
  if (!fileStats.isFile()) {
    return "";
  }

  const output = await runGit(projectPath, ["diff", "--no-index", "--", emptyFilePath(), scopedPath.relativePath], {
    allowExitCodes: [0, 1]
  });
  return output.stdout;
}

function parsePorcelainStatus(output: string): Omit<GitStatus, "isRepo"> {
  const records = output.split("\0").filter(Boolean);
  let branch: string | null = null;
  let ahead = 0;
  let behind = 0;
  const files: GitStatusFile[] = [];

  for (let index = 0; index < records.length; index += 1) {
    const record = records[index];
    if (record.startsWith("## ")) {
      const parsedBranch = parseBranchRecord(record.slice(3));
      branch = parsedBranch.branch;
      ahead = parsedBranch.ahead;
      behind = parsedBranch.behind;
      continue;
    }

    if (record.length < 4) {
      continue;
    }

    const indexStatus = record[0];
    const workingTreeStatus = record[1];
    const filePath = record.slice(3);
    if (!filePath) {
      continue;
    }

    files.push({
      path: normalizeGitPath(filePath),
      index: indexStatus,
      workingTree: workingTreeStatus
    });

    if (indexStatus === "R" || indexStatus === "C") {
      index += 1;
    }
  }

  return { branch, ahead, behind, files };
}

function parseBranchRecord(record: string): { branch: string | null; ahead: number; behind: number } {
  const aheadMatch = /\bahead (\d+)/.exec(record);
  const behindMatch = /\bbehind (\d+)/.exec(record);
  const branchName = record.split("...")[0]?.split(" [")[0]?.trim() ?? "";

  return {
    branch: branchName && !branchName.startsWith("HEAD") ? branchName : null,
    ahead: aheadMatch ? Number.parseInt(aheadMatch[1], 10) : 0,
    behind: behindMatch ? Number.parseInt(behindMatch[1], 10) : 0
  };
}

function countDiffLines(diff: string): { additions: number; deletions: number } {
  let additions = 0;
  let deletions = 0;

  for (const line of diff.split("\n")) {
    if (line.startsWith("+") && !line.startsWith("+++")) {
      additions += 1;
    } else if (line.startsWith("-") && !line.startsWith("---")) {
      deletions += 1;
    }
  }

  return { additions, deletions };
}

function truncateDiff(diff: string): string {
  if (diff.length <= MAX_DIFF_TEXT_LENGTH) {
    return diff;
  }

  return `${diff.slice(0, MAX_DIFF_TEXT_LENGTH)}\n\n[diff truncated at ${MAX_DIFF_TEXT_LENGTH} characters for responsiveness]`;
}

function runGit(projectPath: string, args: string[], options: GitRunOptions = {}): Promise<{ stdout: string; stderr: string }> {
  return resolveWorkspaceRoot(projectPath).then(
    (cwd) =>
      new Promise((resolve, reject) => {
        execFile("git", args, { cwd, encoding: "utf8", maxBuffer: GIT_MAX_BUFFER }, (error, stdout, stderr) => {
          const code = typeof error === "object" && error !== null && "code" in error ? Number(error.code) : 0;
          if (error && !options.allowExitCodes?.includes(code)) {
            reject(new Error(stderr || error.message));
            return;
          }

          resolve({ stdout, stderr });
        });
      })
  );
}

function emptyFilePath(): string {
  return process.platform === "win32" ? "NUL" : "/dev/null";
}

function normalizeGitPath(filePath: string): string {
  return filePath.split(path.sep).join("/");
}
