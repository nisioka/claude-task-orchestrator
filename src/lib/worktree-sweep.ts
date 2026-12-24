/**
 * Remove worktrees whose pull request finished long ago.
 *
 * The same shape as the container sweep: nothing remembers who made a
 * worktree, the state of the world is read on a timer, and whatever cannot be
 * proven finished is left alone. Uncommitted changes and unpushed commits are
 * deliberately not part of the decision; the branch itself always survives.
 */

import { execFile, spawn } from "node:child_process";
import { readdir, readFile, readlink, realpath } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { isRunningAgent, type AgentSummary } from "./agent-runtime.js";
import {
  pathExists,
  pickLatestFinished,
  type ContainerRow,
  type PullRequestState,
} from "./container-sweep.js";
import { mapLimit } from "./merge-readiness.js";
import type { RepositoryMapping } from "./repositories.js";
import type { TaskGroup } from "./tasks/types.js";

const execFileAsync = promisify(execFile);
const DAY_MS = 24 * 60 * 60 * 1000;

export const DEFAULT_RETENTION_DAYS = 60;

/** Never removed, whatever their pull requests say. A repository's own base branch is added to these. */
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
  /** The pull request lookup failed, as opposed to finding nothing. */
  lookupError?: string;
}

/** What rules a worktree out before its pull requests are worth asking for. */
export function screenWorktree(entry: WorktreeEntry, baseBranch: string): string | null {
  if (entry.isMain) return "リポジトリの本体";
  if (entry.missing) return "ディレクトリが無く登録だけが残っている";
  if (entry.locked) return "git worktree lock がかかっている";
  if (entry.branch === null) return "detached HEAD でブランチが分からない";
  if (entry.branch === baseBranch || PROTECTED_BRANCHES.includes(entry.branch)) return "保護ブランチ";
  return null;
}

export function decideByPullRequests(
  entry: WorktreeEntry,
  prs: PullRequestState[],
  now: Date,
  retentionDays: number,
): WorktreeDecision {
  if (prs.length === 0) return { entry, action: "keep", reason: "PR が無い" };

  const open = prs.find((pr) => pr.state === "OPEN");
  if (open) return { entry, action: "keep", reason: "PR が開いている", pr: open };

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

/** A worktree living inside this one. Removing the outer directory would take it along. */
export function findNested(path: string, others: Iterable<string>): string | null {
  for (const other of others) {
    if (other !== path && isInside(other, path)) return other;
  }
  return null;
}

function isInside(path: string, directory: string): boolean {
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

// ─── Removal ────────────────────────────────────────────────────────

/**
 * A directory whose contents this user cannot delete, or `null`.
 *
 * Asked before removing because git drops the registration even when deleting
 * the files fails halfway, and a directory without one is never found again.
 * An empty directory is no obstacle: only its parent has to be writable.
 */
export async function findObstacle(path: string): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync("find", [
      path, "-xdev", "-type", "d", "!", "-writable", "!", "-empty", "-print", "-quit",
    ]);
    return stdout.trim() || null;
  } catch (error) {
    // An unreadable directory ends up here, and nothing is known about its contents.
    const { stdout, stderr } = error as { stdout?: string; stderr?: string };
    return stdout?.trim() || stderr?.trim().split("\n")[0] || (error as Error).message;
  }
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
