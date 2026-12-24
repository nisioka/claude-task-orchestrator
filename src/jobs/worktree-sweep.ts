import { realpath } from "node:fs/promises";
import { loadCoreConfig } from "../lib/core-config.js";
import { listDaemonJobs, tryListAgents } from "../lib/agent-runtime.js";
import { findPullRequests, listContainers, type PullRequestState } from "../lib/container-sweep.js";
import { mapLimit } from "../lib/merge-readiness.js";
import { loadOrchestratorConfig } from "../lib/orchestrator-config.js";
import { loadRepositoryConfig, type RepositoryMapping } from "../lib/repositories.js";
import {
  agentUsers,
  containerUsers,
  decideByPullRequests,
  DEFAULT_RETENTION_DAYS,
  findUser,
  inspectWorktree,
  isInside,
  listMountUsers,
  listProcessUsers,
  listWorktrees,
  measureReclaimable,
  removeWorktree,
  resolveUsers,
  screenWorktree,
  selectRepositories,
  summarizeError,
  type PathUser,
  type WorktreeDecision,
  type WorktreeEntry,
  type WorktreeInspection,
} from "../lib/worktree-sweep.js";
import type { TaskGroup } from "../lib/tasks/types.js";

export interface WorktreeSweepArgs {
  dryRun: boolean;
  retentionDays: number;
}

export function parseWorktreeSweepArgs(argv: string[]): WorktreeSweepArgs {
  const args: WorktreeSweepArgs = { dryRun: false, retentionDays: DEFAULT_RETENTION_DAYS };
  for (const arg of argv) {
    const days = arg.match(/^--days=([1-9]\d*)$/);
    if (arg === "--dry-run") args.dryRun = true;
    else if (days) args.retentionDays = Number(days[1]);
    else throw new Error(`不明な引数: ${arg}`);
  }
  return args;
}

export interface WorktreeSweepDeps {
  group: TaskGroup | null;
  loadRepositories(): Promise<RepositoryMapping[]>;
  listWorktrees(repositoryPath: string): Promise<WorktreeEntry[]>;
  findPullRequests(cwd: string, branch: string): Promise<PullRequestState[]>;
  /** Read once: listing sessions is slow, and a new one also shows up as a process. */
  listAgentUsers(): Promise<PathUser[]>;
  /** Read again before every removal. */
  listLiveUsers(): Promise<PathUser[]>;
  inspect(path: string): Promise<WorktreeInspection>;
  removeWorktree(repositoryPath: string, path: string): Promise<void>;
  measureReclaimable(paths: string[]): Promise<number>;
  log(line: string): void;
}

function defaultDeps(): WorktreeSweepDeps {
  const orchestrator = loadOrchestratorConfig();
  const { repositoriesPath } = loadCoreConfig();
  return {
    group: orchestrator.group,
    loadRepositories: async () => (await loadRepositoryConfig(repositoriesPath)).repositories,
    listWorktrees,
    findPullRequests,
    listAgentUsers: async () => {
      const agents = await tryListAgents(orchestrator.claudeExecutable);
      if (agents === null) throw new Error("セッションの一覧を読めないため、使用中かを確かめられません");
      return resolveUsers(agentUsers(agents, await listDaemonJobs()));
    },
    listLiveUsers: async () => {
      const [processes, mounts, containers] = await Promise.all([
        listProcessUsers(),
        listMountUsers(),
        listContainers(),
      ]);
      return [...processes, ...mounts, ...(await resolveUsers(containerUsers(containers)))];
    },
    inspect: inspectWorktree,
    removeWorktree,
    measureReclaimable,
    log: (line) => console.log(line),
  };
}

const LOOKUP_CONCURRENCY = 8;
const WALK_CONCURRENCY = 8;
const MAX_FAILURE_LINES = 10;

interface RepositoryResult {
  label: string;
  total: number;
  removed: string[];
  inUse: number;
  failed: number;
  kept: Map<string, number>;
  bytes: number;
}

/**
 * Remove the worktrees whose pull request finished more than `retentionDays` ago.
 *
 * One worktree failing never strands the rest. Failures are collected and thrown
 * at the end, which is what turns them into a notification; a run that only
 * removed things, or found nothing to do, stays quiet.
 */
export async function runWorktreeSweep(
  args: WorktreeSweepArgs,
  now: Date = new Date(),
  deps: WorktreeSweepDeps = defaultDeps(),
): Promise<void> {
  try {
    await sweep(args, now, deps);
  } catch (error) {
    // The dispatcher notifies about anything not marked this way, and a rehearsal sends nothing.
    if (args.dryRun && error instanceof Error) Object.assign(error, { notified: true });
    throw error;
  }
}

async function sweep(args: WorktreeSweepArgs, now: Date, deps: WorktreeSweepDeps): Promise<void> {
  const prefix = args.dryRun ? "[dry-run] " : "";
  const configured = await deps.loadRepositories();
  const repositories = selectRepositories(configured, deps.group);
  if (repositories.length === 0) throw new Error("対象のリポジトリがありません");
  const baseBranches = configured.map((r) => r.baseBranch);
  const checkouts = await Promise.all(configured.map((r) => realpath(r.path).catch(() => r.path)));

  const sessions = await deps.listAgentUsers();
  const failures: string[] = [];
  const seen = new Set<string>();
  const surveyed: Array<{ repository: RepositoryMapping; decisions: WorktreeDecision[] }> = [];

  const decide = async (entry: WorktreeEntry, repository: RepositoryMapping): Promise<WorktreeDecision> => {
    const ruledOut = checkouts.some((checkout) => isInside(checkout, entry.path))
      ? "リポジトリの本体"
      : screenWorktree(entry, baseBranches);
    if (ruledOut !== null || entry.branch === null) return { entry, action: "keep", reason: ruledOut ?? "" };
    try {
      const prs = await deps.findPullRequests(repository.path, entry.branch);
      return { ...decideByPullRequests(entry, prs, now, args.retentionDays), lookup: "answered" };
    } catch (error) {
      return { entry, action: "keep", reason: "PR を引けなかった", lookup: "failed", lookupError: summarizeError(error) };
    }
  };

  /** Ask everything again about one worktree. `null` means it is still to be removed. */
  const whyKeepNow = async (entry: WorktreeEntry, repository: RepositoryMapping): Promise<string | null> => {
    const current = (await deps.listWorktrees(repository.path)).find((e) => e.path === entry.path);
    if (!current) return "調べた後に無くなった";
    const decision = await decide(current, repository);
    return decision.action === "remove" ? null : decision.reason;
  };

  for (const repository of repositories) {
    try {
      const entries = (await deps.listWorktrees(repository.path)).filter((e) => !seen.has(e.path));
      for (const entry of entries) seen.add(entry.path);
      const decisions = await mapLimit(entries, LOOKUP_CONCURRENCY, (entry) => decide(entry, repository));
      surveyed.push({ repository, decisions });

      const unanswered = decisions.filter((d) => d.lookup === "failed");
      for (const d of unanswered) {
        deps.log(`${prefix}残す ${d.entry.path}: PR を引けなかった: ${d.lookupError}`);
      }
      // A stray failure heals next run. Every lookup failing is an expired login or
      // a lost remote, and would otherwise look like a quiet run forever.
      if (unanswered.length > 0 && !decisions.some((d) => d.lookup === "answered")) {
        failures.push(`${repository.label}: PR を1つも引けませんでした: ${unanswered[0].lookupError}`);
      }
    } catch (error) {
      failures.push(`${repository.label}: worktree の一覧を読めませんでした: ${summarizeError(error)}`);
    }
  }

  let live: PathUser[] | null = null;
  let blind = false;
  const gone = new Set<string>();
  const results: RepositoryResult[] = [];

  for (const { repository, decisions } of surveyed) {
    const result: RepositoryResult = {
      label: repository.label,
      total: decisions.length,
      removed: [],
      inUse: 0,
      failed: 0,
      kept: new Map(),
      bytes: 0,
    };
    results.push(result);
    const keep = (reason: string) => result.kept.set(reason, (result.kept.get(reason) ?? 0) + 1);
    for (const d of decisions) if (d.action === "keep") keep(d.reason);

    // Deepest first, so an outer worktree is free to go once the ones inside it have gone.
    const targets = decisions
      .filter((d) => d.action === "remove")
      .sort((a, b) => b.entry.path.length - a.entry.path.length);
    // A rehearsal deletes nothing, so it can look at everything at once and look only once.
    const rehearsed = args.dryRun
      ? await mapLimit(targets, WALK_CONCURRENCY, (d) => deps.inspect(d.entry.path))
      : null;

    for (const [index, { entry, reason }] of targets.entries()) {
      if (!blind) {
        try {
          if (live === null || !args.dryRun) live = await deps.listLiveUsers();
        } catch (error) {
          blind = true;
          failures.push(`使用中かを確かめられないため、残りを消さずに止めました: ${summarizeError(error)}`);
        }
      }
      if (blind || live === null) {
        keep("使用中かを確かめられない");
        continue;
      }
      const user = await findUser(entry.path, [...sessions, ...live]);
      if (user) {
        result.inUse += 1;
        deps.log(`${prefix}飛ばす ${entry.path}: 使用中: ${user.description}`);
        continue;
      }
      try {
        // The first run removes for many minutes, long enough for the survey to go stale.
        const changed = args.dryRun ? null : await whyKeepNow(entry, repository);
        if (changed !== null) {
          keep(changed);
          deps.log(`${prefix}残す ${entry.path}: ${changed}`);
          continue;
        }
        const { obstacle, dependents } = rehearsed?.[index] ?? (await deps.inspect(entry.path));
        const dependent = dependents.find((path) => !gone.has(path));
        if (dependent) {
          keep("消すと壊れる worktree がある");
          deps.log(`${prefix}残す ${entry.path}: 消すと壊れる worktree がある: ${dependent}`);
          continue;
        }
        if (obstacle) throw new Error(`自分の権限では消せないものがあります: ${obstacle}`);
        if (!args.dryRun) await deps.removeWorktree(repository.path, entry.path);
        gone.add(entry.path);
        result.removed.push(entry.path);
        deps.log(`${prefix}消す ${entry.path}: ${reason}`);
      } catch (error) {
        result.failed += 1;
        failures.push(`${entry.path}: ${summarizeError(error)}`);
        deps.log(`${prefix}消せない ${entry.path}: ${summarizeError(error)}`);
      }
    }

    if (args.dryRun) result.bytes = await deps.measureReclaimable(result.removed);
  }

  for (const result of results) deps.log(`${prefix}${describeResult(result, args.dryRun)}`);
  const sum = (pick: (r: RepositoryResult) => number) => results.reduce((n, r) => n + pick(r), 0);
  deps.log(
    `${prefix}合計: 全 ${sum((r) => r.total)} / 消す ${sum((r) => r.removed.length)} / ` +
      `使用中 ${sum((r) => r.inUse)} / 消せない ${sum((r) => r.failed)}` +
      (args.dryRun ? ` / 空く見込み ${formatBytes(sum((r) => r.bytes))}` : ""),
  );

  if (failures.length > 0) {
    const shown = failures.slice(0, MAX_FAILURE_LINES);
    if (failures.length > shown.length) shown.push(`ほか ${failures.length - shown.length} 件`);
    throw new Error(`worktree の掃除で ${failures.length} 件の失敗がありました\n${shown.join("\n")}`);
  }
}

function describeResult(result: RepositoryResult, dryRun: boolean): string {
  const kept = [...result.kept]
    .sort((a, b) => b[1] - a[1])
    .map(([reason, count]) => `${reason} ${count}`)
    .join("、");
  return (
    `${result.label}: 全 ${result.total} / 消す ${result.removed.length} / 使用中 ${result.inUse} / ` +
    `消せない ${result.failed}` +
    (dryRun ? ` / 空く見込み ${formatBytes(result.bytes)}` : "") +
    ` / 残す: ${kept || "なし"}`
  );
}

export function formatBytes(bytes: number): string {
  return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
}
