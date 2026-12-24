/**
 * Remove worktrees whose pull request finished long ago.
 *
 * The same shape as the container sweep: nothing remembers who made a
 * worktree, the state of the world is read on a timer, and whatever cannot be
 * proven finished is left alone. Uncommitted changes and unpushed commits are
 * deliberately not part of the decision; the branch itself always survives.
 */

import { execFile, spawn } from "node:child_process";
import { constants } from "node:fs";
import { access, readdir, readFile, readlink, realpath, stat } from "node:fs/promises";
import { dirname, join, resolve as resolvePath } from "node:path";
import { promisify } from "node:util";
import { isRunningAgent, type AgentSummary } from "./agent-runtime.js";
import {
  pathExists,
  pickLatestFinished,
  PULL_REQUEST_LIMIT,
  type ContainerRow,
  type PullRequestState,
} from "./container-sweep.js";
import { mapLimit } from "./merge-readiness.js";
import type { RepositoryMapping } from "./repositories.js";
import type { TaskGroup } from "./tasks/types.js";

const execFileAsync = promisify(execFile);
const DAY_MS = 24 * 60 * 60 * 1000;

export const DEFAULT_RETENTION_DAYS = 60;

/** Never removed, whatever their pull requests say. The configured base branches are added to these. */
export const PROTECTED_BRANCHES: readonly string[] = [
  "main",
  "master",
  "develop",
  "staging",
  "production",
];

// ─── Repositories ───────────────────────────────────────────────────

/**
 * The repositories this instance may delete from.
 *
 * Stricter than the reading jobs: a repository that names no group is left out
 * of a grouped run, and an ungrouped run refuses a list that uses groups.
 */
export function selectRepositories(
  repositories: RepositoryMapping[],
  group: TaskGroup | null,
): RepositoryMapping[] {
  if (group === null) {
    if (repositories.some((r) => r.group !== undefined)) {
      throw new Error(
        "リポジトリの一覧がグループに分かれています。ORCHESTRATOR_GROUP を指定して実行してください",
      );
    }
    return repositories;
  }
  return repositories.filter((r) => r.group === group);
}

// ─── Worktrees ──────────────────────────────────────────────────────

export interface WorktreeEntry {
  path: string;
  /** `null` on a detached HEAD, which includes a rebase in progress. */
  branch: string | null;
  /** The checkout the worktrees hang off. git always lists it first. */
  isMain: boolean;
  locked: boolean;
  /** Registered, but the directory is gone. */
  missing: boolean;
}

export function parseWorktreeList(stdout: string): WorktreeEntry[] {
  return stdout
    .split(/\n\n+/)
    .map((block) => block.split("\n").filter(Boolean))
    .filter((lines) => lines[0]?.startsWith("worktree "))
    .map((lines, index) => {
      const has = (key: string) => lines.some((l) => l === key || l.startsWith(`${key} `));
      const branch = lines.find((l) => l.startsWith("branch refs/heads/"));
      return {
        path: lines[0].slice("worktree ".length),
        branch: branch ? branch.slice("branch refs/heads/".length) : null,
        isMain: index === 0,
        locked: has("locked"),
        missing: has("prunable"),
      };
    });
}

export async function listWorktrees(repositoryPath: string): Promise<WorktreeEntry[]> {
  const { stdout } = await execFileAsync(
    "git",
    ["-C", repositoryPath, "worktree", "list", "--porcelain"],
    { maxBuffer: 10 * 1024 * 1024 },
  );
  return parseWorktreeList(stdout);
}

// ─── Decision ───────────────────────────────────────────────────────

export interface WorktreeDecision {
  entry: WorktreeEntry;
  action: "remove" | "keep";
  /** Japanese, for the log. Kept worktrees are counted by this text, so it carries no per-worktree detail. */
  reason: string;
  pr?: PullRequestState;
  /** Absent when the worktree was ruled out before asking. */
  lookup?: "answered" | "failed";
  lookupError?: string;
}

/** What rules a worktree out before its pull requests are worth asking for. */
export function screenWorktree(entry: WorktreeEntry, baseBranches: readonly string[]): string | null {
  if (entry.isMain) return "リポジトリの本体";
  if (entry.missing) return "ディレクトリが無く登録だけが残っている";
  if (entry.locked) return "git worktree lock がかかっている";
  if (entry.branch === null) return "detached HEAD でブランチが分からない";
  if ([...PROTECTED_BRANCHES, ...baseBranches].includes(entry.branch)) return "保護ブランチ";
  return null;
}

export function decideByPullRequests(
  entry: WorktreeEntry,
  found: PullRequestState[],
  now: Date,
  retentionDays: number,
): WorktreeDecision {
  const open = found.find((pr) => pr.state === "OPEN");
  if (open) return { entry, action: "keep", reason: "PR が開いている", pr: open };
  if (found.length >= PULL_REQUEST_LIMIT) {
    return { entry, action: "keep", reason: "PR が多く、すべては確かめられない" };
  }

  // A fork's pull request shares only the branch name, which proves nothing about this branch.
  const prs = found.filter((pr) => !pr.isCrossRepository);
  if (prs.length === 0) return { entry, action: "keep", reason: "PR が無い" };

  const finished = pickLatestFinished(prs);
  const finishedAt = Date.parse(finished?.mergedAt ?? finished?.closedAt ?? "");
  if (!finished || Number.isNaN(finishedAt)) {
    return { entry, action: "keep", reason: "PR が完了した時刻が分からない" };
  }

  const age = now.getTime() - finishedAt;
  if (age <= retentionDays * DAY_MS) {
    return { entry, action: "keep", reason: `PR の完了から ${retentionDays} 日以内`, pr: finished };
  }
  const verb = finished.state === "MERGED" ? "マージ" : "未マージのままクローズ";
  return {
    entry,
    action: "remove",
    reason: `PR #${finished.number} の${verb}から ${Math.floor(age / DAY_MS)} 日`,
    pr: finished,
  };
}

export function isInside(path: string, directory: string): boolean {
  return path === directory || path.startsWith(`${directory.replace(/\/+$/, "")}/`);
}

// ─── In use ─────────────────────────────────────────────────────────

/** Something that would break if the directory under it vanished. */
export interface PathUser {
  path: string;
  /** Japanese, shown in the log. */
  description: string;
}

export async function findUser(
  worktree: string,
  users: readonly PathUser[],
): Promise<PathUser | null> {
  // /proc reports resolved paths, git and compose report them as registered.
  const resolved = await realpath(worktree).catch(() => worktree);
  return users.find((u) => isInside(u.path, worktree) || isInside(u.path, resolved)) ?? null;
}

/** Compose labels and session records keep the path as typed, symlinks included. */
export async function resolveUsers(users: PathUser[]): Promise<PathUser[]> {
  return Promise.all(
    users.map(async (u) => ({ ...u, path: await realpath(u.path).catch(() => u.path) })),
  );
}

/**
 * Where every process of this user works from, and where its executable lives.
 *
 * Another user's process cannot be read and is passed over. Reading nothing at
 * all, not even this very process, means the question was not answered.
 */
export async function listProcessUsers(procRoot = "/proc"): Promise<PathUser[]> {
  const pids = (await readdir(procRoot)).filter((name) => /^\d+$/.test(name));
  const users = await Promise.all(
    pids.map(async (pid) => {
      const paths = await Promise.all(
        ["cwd", "exe"].map((link) => readlink(join(procRoot, pid, link)).catch(() => null)),
      );
      const found = paths.filter((p): p is string => p !== null);
      if (found.length === 0) return [];
      const name = (await readFile(join(procRoot, pid, "comm"), "utf-8").catch(() => "")).trim();
      return found.map((path) => ({ path, description: `プロセス ${pid} ${name}`.trim() }));
    }),
  );
  const flat = users.flat();
  if (flat.length === 0) throw new Error(`動いているプロセスの作業場所を読めません: ${procRoot}`);
  return flat;
}

export function agentUsers(agents: AgentSummary[], heldByDaemon: Set<string> | null): PathUser[] {
  return agents
    .filter((agent) => agent.cwd !== "" && isRunningAgent(agent, heldByDaemon))
    .map((agent) => ({ path: agent.cwd, description: `セッション ${agent.name}` }));
}

/** Stopped containers count too: starting one again needs the files it was built from. */
export function containerUsers(rows: ContainerRow[]): PathUser[] {
  return rows
    .filter((row) => row.workingDir !== "")
    .map((row) => ({ path: row.workingDir, description: `コンテナ ${row.name}` }));
}

/**
 * Every mount point, read as something in use: deleting would reach through it
 * into files that live elsewhere.
 */
export async function listMountUsers(path = "/proc/self/mountinfo"): Promise<PathUser[]> {
  return parseMountInfo(await readFile(path, "utf-8"));
}

export function parseMountInfo(raw: string): PathUser[] {
  return raw
    .split("\n")
    .map((line) => line.split(" ")[4])
    .filter((point): point is string => Boolean(point))
    .map((point) => {
      const path = point.replace(/\\([0-7]{3})/g, (_, octal: string) => String.fromCharCode(parseInt(octal, 8)));
      return { path, description: `マウント ${path}` };
    });
}

// ─── Removal ────────────────────────────────────────────────────────

export interface WorktreeInspection {
  /** Something this user cannot delete, or could not look into. */
  obstacle: string | null;
  /** Worktrees of any repository that would be broken along with this one. */
  dependents: string[];
}

/**
 * Look for what makes a worktree unsafe to remove.
 *
 * Asked before removing because git drops the registration even when deleting
 * the files fails halfway, and a directory without one is never found again.
 * An empty directory is no obstacle: only its parent has to be writable.
 */
export async function inspectWorktree(path: string): Promise<WorktreeInspection> {
  const gitDir = await gitDirOf(path);
  if (gitDir === null) return { obstacle: join(path, ".git"), dependents: [] };
  for (const parent of [dirname(path), dirname(gitDir)]) {
    if (!(await isWritable(parent))) return { obstacle: parent, dependents: [] };
  }

  try {
    const found = await findPaths([
      path, gitDir, "-xdev",
      "(", "-type", "d", "!", "-writable", "!", "-empty", "-printf", "D%p\\0", ")",
      "-o", "(", "-name", ".git", "-xtype", "f", "-printf", "G%p\\0", ")",
      "-o", "(", "-path", "*/worktrees/*/gitdir", "-xtype", "f", "-printf", "L%p\\0", ")",
    ]);
    const of = (kind: string) => found.filter((f) => f.startsWith(kind)).map((f) => f.slice(1));
    const obstacle = of("D")[0] ?? null;

    const dependents = new Set<string>();
    for (const file of of("G")) {
      if (dirname(file) === path) continue;
      // A submodule's `.git` file points at `modules/`, a worktree's at `worktrees/<id>`.
      const target = (await readFile(file, "utf-8")).trim();
      if (/\/worktrees\/[^/]+$/.test(target)) dependents.add(dirname(file));
    }
    // A repository that goes along — a clone inside, or a submodule, which git keeps
    // under the admin directory — takes the history of its own worktrees with it.
    for (const link of of("L")) {
      if (link === join(gitDir, "gitdir")) continue;
      const gitFile = resolvePath(dirname(link), (await readFile(link, "utf-8")).trim());
      if (await isPresent(gitFile)) dependents.add(dirname(gitFile));
    }
    return { obstacle, dependents: [...dependents] };
  } catch (error) {
    return { obstacle: summarizeError(error), dependents: [] };
  }
}

async function findPaths(args: string[]): Promise<string[]> {
  const { stdout } = await execFileAsync("find", args, { maxBuffer: 64 * 1024 * 1024 });
  return stdout.split("\0").filter(Boolean);
}

/** Unlike `pathExists`, a path that cannot be reached is an error, not an absence. */
async function isPresent(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code === "ENOENT" || code === "ENOTDIR") return false;
    throw error;
  }
}

async function isWritable(path: string): Promise<boolean> {
  try {
    await access(path, constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

/** One line saying why. A failed command's message only repeats the command; the cause is on stderr. */
export function summarizeError(error: unknown): string {
  const stderr = (error as { stderr?: unknown } | null)?.stderr;
  const message = error instanceof Error ? error.message : String(error);
  const lines = `${typeof stderr === "string" ? stderr : ""}\n${message}`.split("\n");
  return lines.map((line) => line.trim()).find(Boolean) ?? "原因不明";
}

/** Remove the worktree and its registration. The branch stays. */
export async function removeWorktree(repositoryPath: string, path: string): Promise<void> {
  await execFileAsync("git", ["-C", repositoryPath, "worktree", "remove", "--force", path]);
  if (await pathExists(path)) throw new Error("git は成功と答えたがディレクトリが残っている");
}

// ─── Size ───────────────────────────────────────────────────────────

const FIND_CONCURRENCY = 8;

/**
 * Bytes that come free when all of these worktrees go.
 *
 * Package managers hard-link the same file into many worktrees, so adding up
 * directory sizes counts it many times over. A shared file is counted once, and
 * only when every link to it is inside the set.
 */
export async function measureReclaimable(paths: string[]): Promise<number> {
  const shared = new Map<string, { remaining: number; blocks: number }>();
  let blocks = 0;

  const all = (
    await Promise.all(paths.map(async (path) => [path, await gitDirOf(path)]))
  ).flat().filter((p): p is string => p !== null);
  const roots = all.filter((p) => !all.some((other) => other !== p && isInside(p, other)));

  await mapLimit(roots, FIND_CONCURRENCY, (root) =>
    scanBlocks(root, (inode, links, size) => {
      if (inode === "-") {
        blocks += size;
        return;
      }
      const seen = shared.get(inode) ?? { remaining: links, blocks: size };
      seen.remaining -= 1;
      shared.set(inode, seen);
    }),
  );

  for (const file of shared.values()) if (file.remaining <= 0) blocks += file.blocks;
  return blocks * 512;
}

async function gitDirOf(worktree: string): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync("git", ["-C", worktree, "rev-parse", "--absolute-git-dir"]);
    return stdout.trim() || null;
  } catch {
    return null;
  }
}

function scanBlocks(
  root: string,
  onFile: (inode: string, links: number, blocks: number) => void,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      "find",
      [
        root, "-xdev",
        "(", "-type", "f", "-links", "+1", "-printf", "%D:%i %n %b\\n", ")",
        "-o", "-printf", "- 1 %b\\n",
      ],
      { stdio: ["ignore", "pipe", "ignore"] },
    );
    let rest = "";
    child.stdout.setEncoding("utf-8");
    child.stdout.on("data", (chunk: string) => {
      const lines = (rest + chunk).split("\n");
      rest = lines.pop() ?? "";
      for (const line of lines) {
        const [inode, links, size] = line.split(" ");
        onFile(inode, Number(links), Number(size));
      }
    });
    child.on("error", reject);
    // A non-zero exit means part of the tree was unreadable; this is an estimate either way.
    child.on("close", () => resolve());
  });
}
