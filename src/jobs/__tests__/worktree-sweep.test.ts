import { execFileSync, spawn } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { PULL_REQUEST_LIMIT, type PullRequestState } from "../../lib/container-sweep.js";
import {
  inspectWorktree,
  listProcessUsers,
  listWorktrees,
  measureReclaimable,
  removeWorktree,
  type WorktreeEntry,
} from "../../lib/worktree-sweep.js";
import { parseWorktreeSweepArgs, runWorktreeSweep, type WorktreeSweepDeps } from "../worktree-sweep.js";

const NOW = new Date("2026-08-25T12:00:00Z");
const OLD = "2026-05-01T00:00:00Z";

function entry(branch: string, over: Partial<WorktreeEntry> = {}): WorktreeEntry {
  return { path: `/w/${branch}`, branch, isMain: false, locked: false, missing: false, ...over };
}

function merged(at = OLD): PullRequestState[] {
  return [{ number: 7, state: "MERGED", url: "", mergedAt: at, closedAt: at }];
}

/** Answers with `first` once, then with `later`. */
function once<T>(first: T, later: T): () => Promise<T> {
  let asked = false;
  return async () => {
    if (asked) return later;
    asked = true;
    return first;
  };
}

function setup(over: Partial<WorktreeSweepDeps> & { entries?: WorktreeEntry[] } = {}) {
  const removed: string[] = [];
  const lines: string[] = [];
  const { entries = [entry("main", { path: "/r/a", isMain: true }), entry("feat")], ...rest } = over;
  const deps: WorktreeSweepDeps = {
    group: "work",
    loadRepositories: async () => [
      { label: "repo-a", path: "/r/a", baseBranch: "main", group: "work" },
      { label: "repo-b", path: "/r/b", baseBranch: "main", group: "private" },
    ],
    listWorktrees: async (path) => {
      if (path !== "/r/a") throw new Error(`別のグループのリポジトリを読んだ: ${path}`);
      return entries;
    },
    findPullRequests: async () => merged(),
    listUsers: async () => [],
    inspect: async () => ({ obstacle: null, dependents: [] }),
    removeWorktree: async (_, path) => {
      removed.push(path);
    },
    measureReclaimable: async (paths) => paths.length * 1024 ** 3,
    log: (line) => lines.push(line),
    ...rest,
  };
  const run = (dryRun = false) => runWorktreeSweep({ dryRun, retentionDays: 60 }, NOW, deps);
  return { run, removed, log: () => lines.join("\n") };
}

describe("parseWorktreeSweepArgs", () => {
  it("reads the flags, and stops at a typo", () => {
    expect(parseWorktreeSweepArgs([])).toEqual({ dryRun: false, retentionDays: 60 });
    expect(parseWorktreeSweepArgs(["--dry-run", "--days=90"])).toEqual({ dryRun: true, retentionDays: 90 });
    expect(() => parseWorktreeSweepArgs(["--dryrun"])).toThrow();
    expect(() => parseWorktreeSweepArgs(["--days=0"])).toThrow();
  });
});

describe("runWorktreeSweep", () => {
  it("removes the finished worktree and never the main checkout", async () => {
    const t = setup();
    await t.run();
    expect(t.removed).toEqual(["/w/feat"]);
  });

  it("deletes nothing in a dry run, and says how many and how much", async () => {
    const t = setup();
    await t.run(true);
    expect(t.removed).toEqual([]);
    expect(t.log()).toContain("消す /w/feat");
    expect(t.log()).toMatch(/repo-a: 全 2 \/ 消す 1 .*空く見込み 1\.0 GB/);
  });

  it("skips a worktree a session, a process or a container is using", async () => {
    const user = { path: "/w/feat/sub", description: "使用者" };
    const t = setup({ listUsers: async () => [user] });
    await t.run();
    expect(t.removed).toEqual([]);
    expect(t.log()).toContain("使用中: 使用者");
  });

  it("looks for users after the slow checks, right before removing", async () => {
    const order: string[] = [];
    const t = setup({
      inspect: async () => {
        order.push("inspect");
        return { obstacle: null, dependents: [] };
      },
      listUsers: async () => {
        order.push("users");
        return [];
      },
    });
    await t.run();
    expect(order).toEqual(["inspect", "users"]);
  });

  it("does not forgive a dependent that is there again after having been removed", async () => {
    const inner = "/w/outer/.claude/worktrees/inner";
    const t = setup({
      entries: [entry("outer"), entry("inner", { path: inner })],
      // 本番の inspect はディスクを見るので、返ってきた依存先は今そこにある
      inspect: async (path) => ({ obstacle: null, dependents: path === "/w/outer" ? [inner] : [] }),
    });
    await t.run();
    expect(t.removed).toEqual([inner]);
  });

  it("keeps a worktree whose pull requests fill the page, because an open one may lie beyond it", async () => {
    const t = setup({ findPullRequests: async () => Array.from({ length: PULL_REQUEST_LIMIT }, () => merged()[0]) });
    await t.run();
    expect(t.removed).toEqual([]);
  });

  it("looks for users again before each removal", async () => {
    let looks = 0;
    const t = setup({
      entries: [entry("one"), entry("two")],
      listUsers: async () => (++looks === 1 ? [] : [{ path: "/w/two", description: "" }]),
    });
    await t.run();
    expect(t.removed).toEqual(["/w/one"]);
  });

  it("decides again right before each removal", async () => {
    const changes: Array<Partial<WorktreeSweepDeps>> = [
      { listWorktrees: once([entry("feat")], [entry("new-work", { path: "/w/feat" })]) },
      { listWorktrees: once([entry("feat")], [entry("feat", { locked: true })]) },
      { listWorktrees: once([entry("feat")], []) },
      { findPullRequests: once(merged(), [{ ...merged()[0], state: "OPEN", mergedAt: null, closedAt: null }]) },
    ];
    for (const over of changes) {
      const t = setup({
        entries: [entry("feat")],
        findPullRequests: async (_, branch) => (branch === "feat" ? merged() : []),
        ...over,
      });
      await t.run();
      expect(t.removed).toEqual([]);
      expect(t.log()).toContain("残す /w/feat");
    }
  });

  it("stops before deleting anything when it cannot tell what is in use", async () => {
    const t = setup({ listUsers: () => Promise.reject(new Error("docker に繋がらない")) });
    await expect(t.run()).rejects.toThrow("docker");
    expect(t.removed).toEqual([]);
  });

  it("keeps a worktree another one depends on, and removes both once both are finished", async () => {
    const inner = "/w/outer/.claude/worktrees/inner";
    const entries = [entry("outer"), entry("inner", { path: inner })];
    const gone = new Set<string>();
    const inspect = async (path: string) => ({
      obstacle: null,
      dependents: path === "/w/outer" && !gone.has(inner) ? [inner] : [],
    });
    const kept = setup({
      entries,
      inspect,
      findPullRequests: async (_, branch) => merged(branch === "inner" ? "2026-08-20T00:00:00Z" : OLD),
    });
    await kept.run();
    expect(kept.removed).toEqual([]);

    const rehearsal = setup({ entries, inspect });
    await rehearsal.run(true);
    expect(rehearsal.log()).toMatch(/合計: 全 2 \/ 消す 2 /);

    const removed: string[] = [];
    const removeWorktree = async (_: string, path: string) => {
      gone.add(path);
      removed.push(path);
    };
    await setup({ entries, inspect, removeWorktree }).run();
    expect(removed).toEqual([inner, "/w/outer"]);
  });

  it("carries on past a worktree it cannot delete, and reports it at the end", async () => {
    const t = setup({
      entries: [entry("stuck"), entry("feat")],
      inspect: async (path) => ({ obstacle: path === "/w/stuck" ? "/w/stuck/build" : null, dependents: [] }),
    });
    await expect(t.run()).rejects.toThrow("/w/stuck/build");
    expect(t.removed).toEqual(["/w/feat"]);
  });

  it("marks a dry run's failure as already notified, so that nothing is sent", async () => {
    const inspect = async () => ({ obstacle: "/w/feat/build", dependents: [] });
    await expect(setup({ inspect }).run(true)).rejects.toMatchObject({ notified: true });
    await expect(setup({ inspect }).run()).rejects.not.toHaveProperty("notified");

    vi.stubEnv("ORCHESTRATOR_GROUP", "typo");
    try {
      await expect(runWorktreeSweep({ dryRun: true, retentionDays: 60 })).rejects.toMatchObject({ notified: true });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("reports what already failed when it later loses sight of what is in use, and stops deleting", async () => {
    let looks = 0;
    const t = setup({
      entries: [entry("stuck"), entry("one"), entry("two")],
      inspect: async (path) => ({ obstacle: path === "/w/stuck" ? "/w/stuck/build" : null, dependents: [] }),
      listUsers: async () => {
        if (++looks > 2) throw new Error("docker に繋がらない");
        return [];
      },
    });
    const failure = await t.run().catch((e: Error) => e.message);
    expect(failure).toContain("/w/stuck/build");
    expect(failure).toContain("docker に繋がらない");
    expect(t.removed).toEqual(["/w/one"]);
  });

  it("never removes a checkout the configuration points at", async () => {
    const t = setup({ entries: [entry("elsewhere", { path: "/r", isMain: true }), entry("feat", { path: "/r/a" })] });
    await t.run();
    expect(t.removed).toEqual([]);
  });

  it("protects the base branch of every configured repository", async () => {
    const t = setup({
      entries: [entry("release/v2")],
      loadRepositories: async () => [
        { label: "app", path: "/r/a", baseBranch: "main", group: "work" },
        { label: "app-v2", path: "/r/a", baseBranch: "release/v2", group: "work" },
      ],
    });
    await t.run();
    expect(t.removed).toEqual([]);
  });

  it("says why a command failed, not only which one", async () => {
    const error = Object.assign(new Error("Command failed: gh pr list\nHTTP 401"), { stderr: "\nHTTP 401: Bad credentials\n" });
    await expect(setup({ findPullRequests: () => Promise.reject(error) }).run()).rejects.toThrow("Bad credentials");
  });

  it("stays quiet about one failed lookup, and speaks up when every lookup failed", async () => {
    const entries = [entry("main", { isMain: true }), entry("one"), entry("two")];
    const one = setup({
      entries,
      findPullRequests: async (_, branch) => {
        if (branch === "one") throw new Error("timeout");
        return merged();
      },
    });
    await one.run();
    expect(one.removed).toEqual(["/w/two"]);
    expect(one.log()).toContain("残す /w/one");

    const all = setup({ entries, findPullRequests: () => Promise.reject(new Error("HTTP 401")) });
    await expect(all.run()).rejects.toThrow("HTTP 401");
    expect(all.removed).toEqual([]);
  });
});

describe("runWorktreeSweep on a real repository", () => {
  it("removes only the finished worktree nobody is in", async () => {
    const root = realpathSync(await mkdtemp(join(tmpdir(), "worktree-sweep-job-")));
    const main = join(root, "main");
    const git = (...args: string[]) =>
      execFileSync("git", ["-C", main, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], {
        encoding: "utf-8",
        stdio: ["ignore", "pipe", "ignore"],
      });
    await mkdir(join(main, "node_modules"), { recursive: true });
    await writeFile(join(main, "node_modules", "dep.js"), "kept");
    git("init", "-q", "-b", "main");
    git("commit", "-q", "--allow-empty", "-m", "init");
    for (const name of ["finished", "recent", "occupied", "no-pr"]) {
      git("worktree", "add", "-q", "-b", name, join(root, name));
      await symlink(join(main, "node_modules"), join(root, name, "node_modules"));
    }
    const occupant = spawn("sleep", ["60"], { cwd: join(root, "occupied"), stdio: "ignore" });

    try {
      const { run, log } = setup({
        loadRepositories: async () => [{ label: "repo-a", path: main, baseBranch: "main", group: "work" }],
        listWorktrees,
        findPullRequests: async (_, branch) =>
          branch === "no-pr" ? [] : merged(branch === "recent" ? "2026-08-01T00:00:00Z" : OLD),
        listUsers: listProcessUsers,
        inspect: inspectWorktree,
        removeWorktree,
        measureReclaimable,
      });
      const present = () => ["finished", "recent", "occupied", "no-pr"].filter((n) => existsSync(join(root, n)));

      await run(true);
      expect(present()).toHaveLength(4);
      await run();
      expect(present()).toEqual(["recent", "occupied", "no-pr"]);
      expect(log()).toContain(`使用中: プロセス ${occupant.pid}`);
      expect(existsSync(join(main, "node_modules", "dep.js"))).toBe(true);
      expect(git("branch", "--list", "finished")).toContain("finished");
    } finally {
      occupant.kill();
      await rm(root, { recursive: true, force: true });
    }
  });
});
