import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, expect } from "vitest";
import {
  classifyRebase,
  findHandedPullRequests,
  mentionsCommit,
  REAL_HANDED_IO,
  renderRebaseCandidates,
  parseNumstatZ,
  parsePorcelainZ,
  type HandedIO,
  type HandedPullRequest,
  type UncommittedChange,
} from "../handed-pull-requests.js";
import type { GitLocation } from "../container-sweep.js";
import type { OpenPullRequest } from "../open-pull-requests.js";
import type { RepositoryMapping } from "../repositories.js";
import type { Task } from "../tasks/types.js";
import { upkeepAgentName } from "../orchestrator-config.js";

const NOW = new Date("2026-11-12T12:00:00.000Z");
const HOUR = 3600;
const HEAD = "0123456789abcdef0123456789abcdef01234567";

function task(id: string, header: Record<string, string>): Task {
  const block = Object.entries(header).map(([k, v]) => `${k}: ${v}`);
  return {
    id,
    title: `title of ${id}`,
    status: "In Review",
    group: "work",
    labels: [],
    assignee: { id: "u1", name: "human" },
    url: `https://tasks.example/${id}`,
    updatedAt: "2026-11-12T00:00:00.000Z",
    dueDate: null,
    priority: null,
    description: ["orchestrator:begin", ...block, "orchestrator:end", "", "body"].join("\n"),
  };
}

function pr(overrides: Partial<OpenPullRequest> = {}): OpenPullRequest {
  return {
    repository: "Owner/Repo",
    number: 12,
    url: "https://github.com/Owner/Repo/pull/12",
    headRefName: "feat/abc-1-thing",
    headRefOid: HEAD,
    mergeable: "CONFLICTING",
    lastForcePushAt: null,
    ...overrides,
  };
}

const REPOS: RepositoryMapping[] = [
  { label: "repo", path: "/src/repo", baseBranch: "main" },
  { label: "other", path: "/src/other", baseBranch: "main" },
];

function io(
  locations: Record<string, GitLocation & { remote?: string; changes?: UncommittedChange[] }>,
  patches: Record<string, string[]> = {},
): HandedIO {
  return {
    inspectGitLocation: async (dir) => locations[dir] ?? null,
    remoteRepository: async (dir) =>
      Object.values(locations).find((l) => l.toplevel === dir)?.remote ?? null,
    uncommittedChanges: async (dir) => Object.values(locations).find((l) => l.toplevel === dir)?.changes ?? [],
    patchedPaths: async (patch) => patches[patch] ?? null,
  };
}

const WORKTREE: GitLocation & { remote: string } = {
  toplevel: "/wt/repo/abc-1",
  mainCheckout: "/src/repo",
  isWorktree: true,
  branch: "feat/abc-1-thing",
  remote: "owner/repo",
};

describe("findHandedPullRequests", () => {
  it("links a task to the pull request on its worktree's branch", async () => {
    const found = await findHandedPullRequests(
      [task("T1", { worktree: "/wt/repo/abc-1" })],
      [pr(), pr({ number: 13, headRefName: "feat/other" })],
      REPOS,
      io({ "/wt/repo/abc-1": WORKTREE }),
    );
    expect(found).toEqual([
      {
        task: { id: "T1", title: "title of T1", url: "https://tasks.example/T1" },
        repositoryLabel: "repo",
        worktree: "/wt/repo/abc-1",
        branch: "feat/abc-1-thing",
        dirty: false,
        localChanges: [],
        pullRequest: pr(),
      },
    ]);
  });

  it("does not link a branch of the same name in another repository", async () => {
    const found = await findHandedPullRequests(
      [task("T1", { worktree: "/wt/repo/abc-1" })],
      [pr({ repository: "owner/elsewhere" })],
      REPOS,
      io({ "/wt/repo/abc-1": WORKTREE }),
    );
    expect(found).toEqual([]);
  });

  it("reads each worktree of a task that spans repositories", async () => {
    const found = await findHandedPullRequests(
      [task("T1", { "worktree-repo": "/wt/repo/abc-1", "worktree-other": "/wt/other/abc-1" })],
      [pr(), pr({ repository: "owner/other", number: 3 })],
      REPOS,
      io({
        "/wt/repo/abc-1": WORKTREE,
        "/wt/other/abc-1": { ...WORKTREE, toplevel: "/wt/other/abc-1", mainCheckout: "/src/other", remote: "owner/other" },
      }),
    );
    expect(found.map((f) => [f.repositoryLabel, f.pullRequest.number])).toEqual([
      ["repo", 12],
      ["other", 3],
    ]);
  });

  it("reads a worktree whose name and path ClickUp escaped", async () => {
    // ClickUp stores `_` as `\\_`. Unread, the path names no directory and the
    // label in the name matches no repository.
    const escaped: Task = {
      ...task("T1", {}),
      description: "orchestrator:begin\nworktree-repo\\_x: /wt/repo\\_x/abc-1\norchestrator:end\n\nbody",
    };
    const found = await findHandedPullRequests(
      [escaped],
      [pr({ repository: "owner/repo_x" })],
      [{ label: "repo_x", path: "/src/elsewhere", baseBranch: "main" }],
      io({ "/wt/repo_x/abc-1": { ...WORKTREE, toplevel: "/wt/repo_x/abc-1", remote: "owner/repo_x" } }),
    );
    expect(found.map((f) => [f.repositoryLabel, f.worktree])).toEqual([["repo_x", "/wt/repo_x/abc-1"]]);
  });

  it("links nothing for a worktree that is gone or on a detached head", async () => {
    const found = await findHandedPullRequests(
      [task("T1", { worktree: "/wt/gone" }), task("T2", { worktree: "/wt/detached" })],
      [pr()],
      REPOS,
      io({ "/wt/detached": { ...WORKTREE, toplevel: "/wt/detached", branch: null } }),
    );
    expect(found).toEqual([]);
  });

  it("leaves the label empty for a repository the config does not know", async () => {
    const found = await findHandedPullRequests(
      [task("T1", { worktree: "/wt/repo/abc-1" })],
      [pr()],
      [],
      io({ "/wt/repo/abc-1": WORKTREE }),
    );
    expect(found[0].repositoryLabel).toBeNull();
  });

  describe("with a local patch", () => {
    const PATCHED_REPOS: RepositoryMapping[] = [{ ...REPOS[0], localPatch: "/patches/local.patch" }];
    const PATCHES = { "/patches/local.patch": ["build.conf", "Makefile", "docs/new-file.md"] };

    async function linked(changes: UncommittedChange[], repos = PATCHED_REPOS, patches: Record<string, string[]> = PATCHES) {
      const found = await findHandedPullRequests(
        [task("T1", { worktree: "/wt/repo/abc-1" })],
        [pr()],
        repos,
        io({ "/wt/repo/abc-1": { ...WORKTREE, changes } }, patches),
      );
      return found[0];
    }

    it("does not count the patch's changes as someone working there", async () => {
      const found = await linked([
        { path: "Makefile", staged: false },
        { path: "build.conf", staged: false },
      ]);
      expect(found.dirty).toBe(false);
      expect(found.localChanges).toEqual(["Makefile", "build.conf"]);
    });

    it("counts a change to any other file", async () => {
      const found = await linked([
        { path: "Makefile", staged: false },
        { path: "src/main.kt", staged: false },
      ]);
      expect(found.dirty).toBe(true);
      expect(found.localChanges).toEqual(["Makefile"]);
    });

    it("counts a staged change to a patched file: the patch is never staged", async () => {
      const found = await linked([{ path: "Makefile", staged: true }]);
      expect(found.dirty).toBe(true);
      expect(found.localChanges).toEqual([]);
    });

    it("counts every change when the repository has no local patch", async () => {
      const found = await linked([{ path: "Makefile", staged: false }], REPOS);
      expect(found.dirty).toBe(true);
      expect(found.unreadableLocalPatch).toBeUndefined();
    });

    it("counts every change, and says why, when the patch cannot be read", async () => {
      const found = await linked([{ path: "Makefile", staged: false }], PATCHED_REPOS, {});
      expect(found.dirty).toBe(true);
      expect(found.unreadableLocalPatch).toBe("/patches/local.patch");
    });

    it("reads the patch once for every worktree of the repository, from the top of a worktree", async () => {
      const dirs: string[] = [];
      const base = io(
        {
          "/wt/repo/abc-1": WORKTREE,
          "/wt/repo/abc-2": { ...WORKTREE, toplevel: "/wt/repo/abc-2", branch: "feat/abc-2" },
        },
        PATCHES,
      );
      await findHandedPullRequests(
        [task("T1", { worktree: "/wt/repo/abc-1" }), task("T2", { worktree: "/wt/repo/abc-2" })],
        [pr(), pr({ number: 13, headRefName: "feat/abc-2" })],
        PATCHED_REPOS,
        { ...base, patchedPaths: async (patch, dir) => (dirs.push(dir), base.patchedPaths(patch, dir)) },
      );
      expect(dirs).toEqual(["/wt/repo/abc-1"]);
    });

    it("reads a relative patch in each worktree, since each may hold a different one", async () => {
      const changes = [{ path: "Makefile", staged: false }];
      const found = await findHandedPullRequests(
        [task("T1", { worktree: "/wt/repo/abc-1" }), task("T2", { worktree: "/wt/repo/abc-2" })],
        [pr(), pr({ number: 13, headRefName: "feat/abc-2" })],
        [{ ...REPOS[0], localPatch: "local.patch" }],
        {
          ...io({
            "/wt/repo/abc-1": { ...WORKTREE, changes },
            "/wt/repo/abc-2": { ...WORKTREE, toplevel: "/wt/repo/abc-2", branch: "feat/abc-2", changes },
          }),
          patchedPaths: async (_patch, dir) => (dir === "/wt/repo/abc-1" ? ["Makefile", "build.conf"] : ["build.conf"]),
        },
      );
      expect(found.map((handed) => handed.dirty)).toEqual([false, true]);
    });
  });
});

describe("REAL_HANDED_IO.patchedPaths", () => {
  it("names every file a patch touches, the old name of a rename included", async () => {
    const dir = await mkdtemp(join(tmpdir(), "handed-patch-"));
    try {
      const git = (...args: string[]) =>
        execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], {
          cwd: dir,
          encoding: "utf8",
        });
      git("init", "-q");
      await mkdir(join(dir, "sub"));
      await writeFile(join(dir, "build.conf"), "a\n");
      await writeFile(join(dir, "sub", "old.txt"), "b\n");
      git("add", ".");
      git("commit", "-qm", "init");
      await writeFile(join(dir, "build.conf"), "a-local\n");
      git("mv", "sub/old.txt", "sub/new.txt");
      await writeFile(join(dir, "local.patch"), git("diff", "-M", "HEAD"));

      const paths = await REAL_HANDED_IO.patchedPaths(join(dir, "local.patch"), dir);
      expect(paths?.sort()).toEqual(["build.conf", "sub/new.txt", "sub/old.txt"]);
      expect(await REAL_HANDED_IO.patchedPaths(join(dir, "missing.patch"), dir)).toBeNull();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("parsePorcelainZ", () => {
  it("reads worktree and index changes, and both paths of a rename", () => {
    const stdout = [
      " M Makefile",
      "M  staged.txt",
      "MM both.txt",
      "R  new name.txt",
      "old name.txt",
      " R moved.txt",
      "unmoved.txt",
      " D gone.txt",
      "",
    ].join("\0");
    expect(parsePorcelainZ(stdout)).toEqual([
      { path: "Makefile", staged: false },
      { path: "staged.txt", staged: true },
      { path: "both.txt", staged: true },
      { path: "new name.txt", staged: true },
      { path: "old name.txt", staged: true },
      { path: "moved.txt", staged: false },
      { path: "unmoved.txt", staged: false },
      { path: "gone.txt", staged: false },
    ]);
  });

  it("reads nothing from a clean worktree", () => {
    expect(parsePorcelainZ("")).toEqual([]);
  });
});

describe("parseNumstatZ", () => {
  it("reads every path a patch touches, binary files and a line break in a name included", () => {
    const stdout = ["9\t0\t.gitattributes", "1\t1\tMakefile", "-\t-\tlogo.png", "1\t0\tx\ny.txt", ""].join("\0");
    expect(parseNumstatZ(stdout)).toEqual([".gitattributes", "Makefile", "logo.png", "x\ny.txt"]);
  });
});

function handed(overrides: Partial<HandedPullRequest> = {}): HandedPullRequest {
  return {
    task: { id: "T1", title: "t", url: "u" },
    repositoryLabel: "repo",
    worktree: "/wt/repo/abc-1",
    branch: "feat/abc-1-thing",
    dirty: false,
    localChanges: [],
    pullRequest: pr(),
    ...overrides,
  };
}

function classify(h: HandedPullRequest, extra: { running?: Map<string, string>; comments?: string[] } = {}) {
  return classifyRebase({
    handed: h,
    runningChildren: extra.running ?? new Map(),
    comments: (extra.comments ?? []).map((body) => ({ author: "ai", body, createdAt: NOW.toISOString() })),
    now: NOW,
    minIntervalSeconds: 12 * HOUR,
  });
}

describe("classifyRebase", () => {
  it("rebases a conflicting pull request nobody is touching", () => {
    expect(classify(handed())).toEqual({ kind: "rebase" });
  });

  it("waits out the interval since the last force push", () => {
    const verdict = classify(handed({ pullRequest: pr({ lastForcePushAt: "2026-11-12T08:00:00.000Z" }) }));
    expect(verdict).toEqual({ kind: "too-soon", until: new Date("2026-11-12T20:00:00.000Z") });
  });

  it("rebases again once the interval has passed", () => {
    expect(classify(handed({ pullRequest: pr({ lastForcePushAt: "2026-11-11T23:00:00.000Z" }) }))).toEqual({
      kind: "rebase",
    });
  });

  it("stays out while any child works on the task", () => {
    const running = new Map([["T1", "ai-impl-T1--repo"]]);
    expect(classify(handed(), { running })).toEqual({ kind: "child-running", agent: "ai-impl-T1--repo" });
  });

  it("stays out of a worktree with uncommitted changes", () => {
    expect(classify(handed({ dirty: true }))).toEqual({ kind: "dirty" });
  });

  it("rebases a worktree whose only uncommitted changes are the local patch's", () => {
    expect(classify(handed({ localChanges: ["Makefile"] }))).toEqual({ kind: "rebase" });
  });

  it("names the local patch it could not read", () => {
    expect(classify(handed({ dirty: true, unreadableLocalPatch: "/patches/local.patch" }))).toEqual({
      kind: "dirty",
      unreadableLocalPatch: "/patches/local.patch",
    });
  });

  it("does not rebase in a repository the config does not know", () => {
    expect(classify(handed({ repositoryLabel: null }))).toEqual({ kind: "unregistered" });
  });

  it("does not try again on a head already handed to the human", () => {
    const comments = [`rebase を人間へ渡す。force push 前のリモート先端: ${HEAD.slice(0, 10)}`];
    expect(classify(handed(), { comments })).toEqual({ kind: "handed-back" });
  });

  it("tries again once the head has moved", () => {
    const comments = ["rebase を人間へ渡す。force push 前のリモート先端: fedcba9876"];
    expect(classify(handed(), { comments })).toEqual({ kind: "rebase" });
  });
});

describe("mentionsCommit", () => {
  it("matches any abbreviation of seven or more characters", () => {
    const comments = [{ author: "ai", body: `先端 ${HEAD.slice(0, 7).toUpperCase()} のまま`, createdAt: "" }];
    expect(mentionsCommit(comments, HEAD)).toBe(true);
  });

  it("ignores shorter hex and other text", () => {
    const comments = [{ author: "ai", body: "0123 cafe PR #12 https://example.com/0123456z", createdAt: "" }];
    expect(mentionsCommit(comments, HEAD)).toBe(false);
  });
});

describe("renderRebaseCandidates", () => {
  it("gives a pull request to rebase everything its instruction file needs", () => {
    const lines = renderRebaseCandidates([{ ...handed(), verdict: { kind: "rebase" } }], upkeepAgentName);
    expect(lines).toContain("    子の名前: ai-upkeep-T1--repo");
    expect(lines).toContain(`    force push 前の先端: ${HEAD}`);
    expect(lines).toContain("    PR: https://github.com/Owner/Repo/pull/12");
    expect(lines).toContain("    worktree: /wt/repo/abc-1");
    expect(lines.some((line) => line.includes("ローカルパッチ"))).toBe(false);
  });

  it("names the local patch's changes the rebase must carry over", () => {
    const lines = renderRebaseCandidates(
      [{ ...handed({ localChanges: ["Makefile", "build.conf"] }), verdict: { kind: "rebase" } }],
      upkeepAgentName,
    );
    expect(lines).toContain("    ローカルパッチの変更: Makefile build.conf");
  });

  it("says why a worktree counts as in use when the local patch cannot be read", () => {
    const lines = renderRebaseCandidates(
      [{ ...handed({ dirty: true }), verdict: { kind: "dirty", unreadableLocalPatch: "/patches/local.patch" } }],
      upkeepAgentName,
    );
    expect(lines.some((line) => line.includes("localPatch を読めず") && line.endsWith("/patches/local.patch"))).toBe(true);
  });

  it("does not offer a child name for one that is not to be rebased", () => {
    const lines = renderRebaseCandidates([{ ...handed(), verdict: { kind: "dirty" } }], upkeepAgentName);
    expect(lines.some((line) => line.includes("子の名前"))).toBe(false);
  });

  it("says so when there is nothing", () => {
    expect(renderRebaseCandidates([], upkeepAgentName)).toEqual(["  なし"]);
  });
});
