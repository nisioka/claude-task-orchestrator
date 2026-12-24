import { execFileSync } from "node:child_process";
import { chmod, link, mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { existsSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AgentSummary } from "../agent-runtime.js";
import type { PullRequestState } from "../container-sweep.js";
import type { RepositoryMapping } from "../repositories.js";
import {
  agentUsers,
  containerUsers,
  decideByPullRequests,
  findUser,
  inspectWorktree,
  listProcessUsers,
  listWorktrees,
  measureReclaimable,
  parseMountInfo,
  parseWorktreeList,
  removeWorktree,
  resolveUsers,
  screenWorktree,
  selectRepositories,
  type WorktreeEntry,
} from "../worktree-sweep.js";

const NOW = new Date("2026-08-25T12:00:00Z");
const DAY_MS = 24 * 60 * 60 * 1000;
const daysAgo = (days: number) => new Date(NOW.getTime() - days * DAY_MS).toISOString();

function entry(over: Partial<WorktreeEntry> = {}): WorktreeEntry {
  return { path: "/w/feat-x", branch: "feat/x", isMain: false, locked: false, missing: false, ...over };
}

function pr(over: Partial<PullRequestState> = {}): PullRequestState {
  const at = daysAgo(90);
  return { number: 1, state: "MERGED", url: "", mergedAt: at, closedAt: at, ...over };
}

function repository(label: string, group?: "work" | "private"): RepositoryMapping {
  return { label, path: `/r/${label}`, baseBranch: "main", group };
}

describe("selectRepositories", () => {
  it("takes only the repositories that name this group", () => {
    const all = [repository("a", "work"), repository("b", "private"), repository("c")];
    expect(selectRepositories(all, "work").map((r) => r.label)).toEqual(["a"]);
  });

  it("refuses an ungrouped run when the list is split into groups", () => {
    expect(() => selectRepositories([repository("a", "work"), repository("c")], null)).toThrow(
      "ORCHESTRATOR_GROUP",
    );
  });

  it("takes everything when groups are not used at all", () => {
    expect(selectRepositories([repository("a"), repository("b")], null)).toHaveLength(2);
  });
});

describe("parseWorktreeList", () => {
  it("reads the main checkout, branches, detached heads, locks and lost directories", () => {
    const stdout = [
      "worktree /r/main\nHEAD aaa\nbranch refs/heads/main",
      "worktree /w/feat x\nHEAD bbb\nbranch refs/heads/feat/x",
      "worktree /w/detached\nHEAD ccc\ndetached",
      "worktree /w/locked\nHEAD ddd\nbranch refs/heads/l\nlocked in use",
      "worktree /w/lost\nHEAD eee\nbranch refs/heads/g\nprunable gitdir file points to non-existent location",
      "",
    ].join("\n\n");
    expect(parseWorktreeList(stdout)).toEqual([
      entry({ path: "/r/main", branch: "main", isMain: true }),
      entry({ path: "/w/feat x" }),
      entry({ path: "/w/detached", branch: null }),
      entry({ path: "/w/locked", branch: "l", locked: true }),
      entry({ path: "/w/lost", branch: "g", missing: true }),
    ]);
  });
});

describe("screenWorktree", () => {
  it.each([
    ["the main checkout", entry({ isMain: true })],
    ["a detached head", entry({ branch: null })],
    ["a locked worktree", entry({ locked: true })],
    ["a lost directory", entry({ missing: true })],
    ["a protected branch", entry({ branch: "develop" })],
    ["the repository's own base branch", entry({ branch: "trunk" })],
  ])("rules out %s", (_, e) => {
    expect(screenWorktree(e, ["trunk"])).not.toBeNull();
  });

  it("lets an ordinary branch through", () => {
    expect(screenWorktree(entry(), ["trunk"])).toBeNull();
  });
});

describe("decideByPullRequests", () => {
  const decide = (prs: PullRequestState[]) => decideByPullRequests(entry(), prs, NOW, 60).action;

  it("removes after the retention period, merged or closed unmerged", () => {
    expect(decide([pr()])).toBe("remove");
    expect(decide([pr({ state: "CLOSED", mergedAt: null })])).toBe("remove");
  });

  it("keeps up to exactly the retention period", () => {
    expect(decide([pr({ mergedAt: daysAgo(60) })])).toBe("keep");
    expect(decide([pr({ mergedAt: daysAgo(60.001) })])).toBe("remove");
  });

  it("keeps while any pull request of the branch is open", () => {
    expect(decide([pr(), pr({ number: 2, state: "OPEN", mergedAt: null, closedAt: null })])).toBe("keep");
  });

  it("counts from the last pull request to finish", () => {
    expect(decide([pr(), pr({ number: 2, mergedAt: daysAgo(5) })])).toBe("keep");
  });

  it("does not take a fork's pull request as proof of finished work, but lets an open one keep the worktree", () => {
    expect(decide([pr({ isCrossRepository: true })])).toBe("keep");
    expect(decide([pr(), pr({ state: "OPEN", isCrossRepository: true })])).toBe("keep");
  });

  it("keeps without a pull request, or without a time it finished", () => {
    expect(decide([])).toBe("keep");
    expect(decide([pr({ mergedAt: null, closedAt: null })])).toBe("keep");
  });
});

describe("users of a worktree", () => {
  const agent = (over: Partial<AgentSummary>): AgentSummary => ({
    pid: null, id: "aaaa", cwd: "/w/a", kind: "background", startedAt: null,
    sessionId: "", name: "child", status: null, state: "working", ...over,
  });

  it("matches the worktree and anything below it", async () => {
    const at = (path: string) => findUser("/w/a", [{ path, description: "" }]);
    expect(await at("/w/a")).not.toBeNull();
    expect(await at("/w/a/deployments/local")).not.toBeNull();
    expect(await at("/w/a-b")).toBeNull();
    expect(await at("/w")).toBeNull();
  });

  it("counts running sessions only", () => {
    expect(agentUsers([agent({})], new Set(["aaaa"]))).toHaveLength(1);
    expect(agentUsers([agent({ state: "done" })], new Set(["aaaa"]))).toHaveLength(0);
    // 回収済みの記録は blocked のまま一覧に残る
    expect(agentUsers([agent({ state: "blocked" })], new Set())).toHaveLength(0);
    // デーモンに聞けなかったら、動いているとみなす
    expect(agentUsers([agent({ state: "blocked" })], null)).toHaveLength(1);
  });

  it("counts a stopped container, and skips one started outside compose", () => {
    const row = { name: "db", project: "p", workingDir: "/w/a", state: "exited", createdAt: null };
    expect(containerUsers([row, { ...row, workingDir: "" }])).toHaveLength(1);
  });

  it("counts a mount point inside, whose contents live elsewhere", async () => {
    const mounts = parseMountInfo("36 35 98:0 /data /w/a/my\\040data rw,noatime master:1 - ext3 /dev/root rw\n");
    expect(mounts.map((m) => m.path)).toEqual(["/w/a/my data"]);
    expect(await findUser("/w/a", mounts)).not.toBeNull();
  });

  it("sees this very process", async () => {
    expect(await findUser(process.cwd(), await listProcessUsers())).not.toBeNull();
  });

  it("refuses to call an unreadable process table empty", async () => {
    const empty = await mkdtemp(join(tmpdir(), "worktree-sweep-proc-"));
    await expect(listProcessUsers(empty)).rejects.toThrow();
    await rm(empty, { recursive: true });
  });
});

describe("against a real repository", () => {
  let root: string;
  let main: string;
  const git = (cwd: string, ...args: string[]) =>
    execFileSync(
      "git",
      ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "protocol.file.allow=always", ...args],
      { cwd, encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"] },
    );

  beforeEach(async () => {
    root = realpathSync(await mkdtemp(join(tmpdir(), "worktree-sweep-")));
    main = join(root, "main");
    await mkdir(main);
    git(main, "init", "-q", "-b", "main");
    await writeFile(join(main, ".gitignore"), "node_modules\n");
    await writeFile(join(main, "config.txt"), "base\n");
    git(main, "add", ".");
    git(main, "commit", "-q", "-m", "init");
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  async function addWorktree(name: string): Promise<string> {
    const path = join(root, name);
    git(main, "worktree", "add", "-q", "-b", name, path);
    return path;
  }

  it("removes a patched worktree with linked dependencies, and leaves the link's target and the branch", async () => {
    await mkdir(join(main, "node_modules", "dep"), { recursive: true });
    await writeFile(join(main, "node_modules", "dep", "index.js"), "kept\n");
    await writeFile(join(root, "shared.env"), "kept\n");

    const path = await addWorktree("feat");
    await symlink(join(main, "node_modules"), join(path, "node_modules"));
    await symlink(join(root, "shared.env"), join(path, ".env"));
    await mkdir(join(path, "packages"));
    await symlink("../../main/node_modules", join(path, "packages", "node_modules"));
    await writeFile(join(path, "config.txt"), "local patch\n");
    await writeFile(join(path, "untracked.txt"), "x\n");

    await removeWorktree(main, path);

    expect(existsSync(path)).toBe(false);
    expect(await readFile(join(main, "node_modules", "dep", "index.js"), "utf-8")).toBe("kept\n");
    expect(await readFile(join(root, "shared.env"), "utf-8")).toBe("kept\n");
    expect((await listWorktrees(main)).map((w) => w.path)).toEqual([main]);
    expect(git(main, "branch", "--list", "feat")).toContain("feat");
  });

  async function addWorktreeWithSubmodule(): Promise<string> {
    const sub = join(root, "sub");
    await mkdir(sub);
    git(sub, "init", "-q", "-b", "main");
    git(sub, "commit", "-q", "--allow-empty", "-m", "init");
    git(main, "submodule", "--quiet", "add", sub, "sub");
    git(main, "commit", "-q", "-m", "sub");
    const path = await addWorktree("feat");
    git(path, "submodule", "--quiet", "update", "--init");
    return path;
  }

  it("removes a worktree whose submodule is checked out", async () => {
    const path = await addWorktreeWithSubmodule();
    expect(existsSync(join(path, "sub", ".git"))).toBe(true);

    await removeWorktree(main, path);

    expect(existsSync(path)).toBe(false);
    expect(existsSync(join(main, "sub", ".git"))).toBe(true);
  });

  it.skipIf(process.getuid?.() === 0)("names what this user cannot delete, before anything is deleted", async () => {
    const path = await addWorktree("feat");
    await mkdir(join(path, "build", "empty"), { recursive: true });
    await chmod(join(path, "build", "empty"), 0o555);
    expect((await inspectWorktree(path)).obstacle).toBeNull();

    await writeFile(join(path, "build", "out"), "x");
    await chmod(join(path, "build"), 0o555);
    expect((await inspectWorktree(path)).obstacle).toBe(join(path, "build"));
    await chmod(join(path, "build"), 0o755);

    await chmod(root, 0o555);
    expect((await inspectWorktree(path)).obstacle).toBe(root);
    await chmod(root, 0o755);

    const objects = join(main, ".git", "worktrees", "feat", "modules");
    await mkdir(objects);
    await writeFile(join(objects, "pack"), "x");
    await chmod(objects, 0o555);
    expect((await inspectWorktree(path)).obstacle).toBe(objects);
    await chmod(objects, 0o755);

    const registrations = join(main, ".git", "worktrees");
    await chmod(registrations, 0o555);
    expect((await inspectWorktree(path)).obstacle).toBe(registrations);
    await chmod(registrations, 0o755);
  });

  it("finds a worktree of any repository inside, and forgets one whose directory is gone", async () => {
    const other = join(root, "other");
    await mkdir(other);
    git(other, "init", "-q", "-b", "main");
    git(other, "commit", "-q", "--allow-empty", "-m", "init");
    const path = await addWorktree("feat");
    const inner = join(path, "tmp", "inner");
    git(other, "worktree", "add", "-q", "-b", "inner", inner);
    expect((await inspectWorktree(path)).dependents).toEqual([inner]);

    await rm(inner, { recursive: true });
    expect((await inspectWorktree(path)).dependents).toEqual([]);
  });

  it("finds a worktree made from its submodule, but not the submodule itself", async () => {
    const path = await addWorktreeWithSubmodule();
    expect((await inspectWorktree(path)).dependents).toEqual([]);

    const elsewhere = join(root, "sub-fix");
    git(join(path, "sub"), "worktree", "add", "-q", "-b", "fix", elsewhere);
    expect((await inspectWorktree(path)).dependents).toEqual([elsewhere]);
  });

  it("finds a worktree inside whose .git is a symlink", async () => {
    const path = await addWorktree("feat");
    const inner = join(path, "inner");
    git(main, "worktree", "add", "-q", "-b", "inner", inner);
    await rename(join(inner, ".git"), join(root, "inner.git"));
    await symlink(join(root, "inner.git"), join(inner, ".git"));
    expect((await inspectWorktree(path)).dependents).toEqual([inner]);
  });

  it.skipIf(process.getuid?.() === 0)("does not take a dependent it cannot reach for one that is gone", async () => {
    const path = await addWorktreeWithSubmodule();
    const closed = join(root, "closed");
    await mkdir(closed);
    git(join(path, "sub"), "worktree", "add", "-q", "-b", "fix", join(closed, "fix"));
    await chmod(closed, 0o000);
    try {
      expect((await inspectWorktree(path)).obstacle).toContain("EACCES");
    } finally {
      await chmod(closed, 0o755);
    }
  });

  it("finds a worktree made from a clone inside", async () => {
    const path = await addWorktree("feat");
    const clone = join(path, "tmp", "clone");
    git(root, "clone", "-q", main, clone);
    expect((await inspectWorktree(path)).dependents).toEqual([]);

    const elsewhere = join(root, "clone-fix");
    git(clone, "worktree", "add", "-q", "-b", "fix", elsewhere);
    expect((await inspectWorktree(path)).dependents).toEqual([elsewhere]);
  });

  it("recognises a user that reached the worktree through a symlink", async () => {
    const path = await addWorktree("feat");
    await symlink(root, `${root}-link`);
    try {
      const users = [{ path: join(`${root}-link`, "feat"), description: "" }];
      expect(await findUser(path, users)).toBeNull();
      expect(await findUser(path, await resolveUsers(users))).not.toBeNull();
    } finally {
      await rm(`${root}-link`);
    }
  });

  it("counts a hard-linked file only when every link goes", async () => {
    const [a, b] = [await addWorktree("a"), await addWorktree("b")];
    const size = 1024 * 1024;
    const before = await measureReclaimable([a, b]);

    await writeFile(join(a, "between"), Buffer.alloc(size, 1));
    await link(join(a, "between"), join(b, "between"));
    expect(await measureReclaimable([a, b])).toBe(before + size);

    await writeFile(join(root, "store"), Buffer.alloc(size, 1));
    await link(join(root, "store"), join(a, "stored"));
    expect(await measureReclaimable([a, b])).toBe(before + size);
    expect(await measureReclaimable([a])).toBeLessThan(size);
  });
});
