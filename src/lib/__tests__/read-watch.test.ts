import { execFile, execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, realpath, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { readWatchHook } from "../child-settings.js";
import { countsAsRepositoryFile, filesShownByCommand, watchRead, type HookInput } from "../read-watch.js";

let dir: string;
let repo: string;

const git = (...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: repo, stdio: "pipe" });

async function createRepository(): Promise<void> {
  dir = await realpath(await mkdtemp(join(tmpdir(), "read-watch-")));
  repo = join(dir, "repo");
  await mkdir(join(repo, "src"), { recursive: true });
  for (const name of ["a", "b", "c", "d"]) await writeFile(join(repo, "src", `${name}.ts`), `${name}\n`);
  await writeFile(join(repo, "CLAUDE.md"), "rules\n");
  git("init", "-q", "-b", "main");
  git("add", ".");
  git("commit", "-qm", "init");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
}
const removeRepository = () => rm(dir, { recursive: true, force: true });

describe("filesShownByCommand", () => {
  beforeAll(createRepository);
  afterAll(removeRepository);

  const shown = (command: string, env: NodeJS.ProcessEnv = {}) =>
    filesShownByCommand(command, repo, env).map((path) => path.replace(`${repo}/`, ""));

  it.each<[string, string[]]>([
    ["cat src/a.ts src/b.ts", ["src/a.ts", "src/b.ts"]],
    ["sed -n '1,20p' src/a.ts; sed -n 5p \"src/b.ts\"", ["src/a.ts", "src/b.ts"]],
    ["sed -n -e 1p -e 3p src/a.ts", ["src/a.ts"]],
    ["sed -ne1p src/a.ts", ["src/a.ts"]],
    ["head -n 20 src/a.ts && tail -5 src/b.ts", ["src/a.ts", "src/b.ts"]],
    ["cat src/a.ts | head -40", ["src/a.ts"]],
    ["cat src/a.ts 2>/dev/null", ["src/a.ts"]],
    ["cd src && sed -n 1,9p a.ts", ["src/a.ts"]],
    ["F=src/a.ts; sed -n 1,9p $F", ["src/a.ts"]],
    ['D=src\nfor f in a b; do echo "== $f"; cat "$D/${f}.ts"; done', ["src/a.ts", "src/b.ts"]],
    ["git show origin/main:src/a.ts | sed -n 1,40p", ["src/a.ts"]],
    ["(cat src/a.ts) # cat src/b.ts", ["src/a.ts"]],
    ["cat < src/a.ts; sed -n 1,5p <src/b.ts", ["src/a.ts", "src/b.ts"]],
    ["head --lines 10 src/a.ts", ["src/a.ts"]],
  ])("sees the files in: %s", (command, expected) => {
    expect(shown(command)).toEqual(expected);
  });

  it.each([
    "grep -n foo src/a.ts",
    "cat src/a.ts | grep foo",
    "cat src/a.ts > /tmp/copy",
    "sed -i 's/a/b/' src/a.ts",
    "cat > src/a.ts <<'EOF'\ncat src/b.ts\nEOF",
    "git log --oneline | head -5",
    "git diff origin/main:src/a.ts src/b.ts",
    "echo 'cat src/a.ts'",
    "cat $(git ls-files)",
    "cat src/*.ts",
    "cat src/[ab].ts",
    "cat src/missing.ts src",
    "cat <<< src/a.ts",
    "cat <&3 src/missing.ts",
    "grep foo < src/a.ts",
    "cat $UNSET",
  ])("sees none in: %s", (command) => {
    expect(shown(command)).toEqual([]);
  });

  it("takes directories from the environment, and nothing else it holds", () => {
    expect(shown("cat ~/src/a.ts $JOB/b.ts", { HOME: repo, JOB: join(repo, "src") })).toEqual(["src/a.ts", "src/b.ts"]);
    const secrets = { TOKEN: "s3cret", SLASHED: "/s3cret" };
    for (const command of ["cat $TOKEN", "git show HEAD:$TOKEN", "git show HEAD:src/$SLASHED", "git show HEAD:$SLASHED"]) {
      expect(shown(command, secrets)).toEqual([]);
    }
  });

  it("survives commands it cannot make sense of", () => {
    for (const command of ["cat 'unclosed", 'cat "$(', "cat ${x", "<<", "|||", "for", "a=$((1+(2)))"]) {
      expect(() => shown(command)).not.toThrow();
    }
  });
});

describe("countsAsRepositoryFile", () => {
  beforeAll(createRepository);
  afterAll(removeRepository);

  it("counts a repository's files, not its instructions and not files outside one", async () => {
    expect(countsAsRepositoryFile(join(repo, "src", "a.ts"))).toBe(true);
    for (const name of ["CLAUDE.md", "AGENTS.md", ".claude/commands/x.md", "docs/agents/x.md", ".github/PULL_REQUEST_TEMPLATE.md"]) {
      expect(countsAsRepositoryFile(join(repo, name))).toBe(false);
    }
    expect(countsAsRepositoryFile(join(dir, "instructions.md"))).toBe(false);
  });
});

describe("watchRead", () => {
  beforeEach(createRepository);
  afterEach(removeRepository);

  const call = (tool_name: string, tool_input: Record<string, unknown>, more: Partial<HookInput> = {}): HookInput => ({
    session_id: "session-1",
    cwd: repo,
    tool_name,
    tool_input,
    ...more,
  });
  const watch = (input: HookInput) => watchRead(input, { dir: join(dir, "state"), limit: 3 });
  const read = (name: string, more?: Partial<HookInput>) => watch(call("Bash", { command: `cat src/${name}.ts` }, more));

  it("speaks up once at the limit, names the files, and starts over", async () => {
    expect(await read("a")).toBeNull();
    expect(await read("a")).toBeNull();
    expect(await watch(call("Read", { file_path: join(repo, "src", "b.ts") }))).toBeNull();
    const note = await read("c");
    expect(note).toContain("3 本");
    expect(note).toContain("src/a.ts、src/b.ts、src/c.ts");
    expect(await read("d")).toBeNull();
  });

  it("does not count files the branch or the working tree changes", async () => {
    await writeFile(join(repo, "src", "a.ts"), "changed\n");
    git("commit", "-qam", "change a");
    await writeFile(join(repo, "src", "a.ts"), "a\n");
    await writeFile(join(repo, "src", "b.ts"), "changed\n");
    await writeFile(join(repo, "src", "new.ts"), "new\n");

    for (const name of ["a", "b", "new", "c"]) expect(await read(name)).toBeNull();
    expect(await read("d")).toBeNull();
  });

  it("asks git about a changed file once", async () => {
    const asked: string[][] = [];
    const options = {
      dir: join(dir, "state"),
      limit: 2,
      changed: async (_root: string, files: string[]) => {
        asked.push(files.map((file) => file.replace(`${repo}/src/`, "")));
        return new Set(files.filter((file) => /[ab]\.ts$/.test(file)));
      },
    };
    const again = (name: string) => watchRead(call("Bash", { command: `cat src/${name}.ts` }), options);

    for (const name of ["a", "b", "a", "b", "c"]) expect(await again(name)).toBeNull();
    expect(asked).toEqual([["a.ts", "b.ts"]]);
    expect(await again("d")).toContain("src/c.ts、src/d.ts");
  });

  it("stays quiet when there is no base to compare with", async () => {
    git("update-ref", "-d", "refs/remotes/origin/main");
    for (const name of ["a", "b", "c", "d"]) expect(await read(name)).toBeNull();
  });

  it("leaves subagents alone, and starts over when one was sent", async () => {
    for (const name of ["a", "b", "c"]) expect(await read(name, { agent_id: "x" })).toBeNull();
    await read("a");
    await read("b");
    expect(await watch(call("Agent", { prompt: "look" }))).toBeNull();
    expect(await read("c")).toBeNull();
  });

  it("keeps a read that a parallel call logs while the note is being made", async () => {
    await read("a");
    await read("b");
    const note = await watchRead(call("Bash", { command: "cat src/c.ts" }), {
      dir: join(dir, "state"),
      limit: 3,
      changed: async () => {
        expect(await watchRead(call("Bash", { command: "cat src/d.ts" }), { dir: join(dir, "state"), limit: 9 })).toBeNull();
        return new Set();
      },
    });
    expect(note).toContain("3 本");
    expect(await read("a")).toBeNull();
    expect(await read("b")).toContain("src/d.ts、src/a.ts、src/b.ts");
  });

  it("counts each session apart, and forgets old ones", async () => {
    await read("a");
    await read("b");
    expect(await read("c", { session_id: "session-2" })).toBeNull();
    const old = new Date(Date.now() - 8 * 86_400_000);
    await utimes(join(dir, "state", "session-1.log"), old, old);
    await read("a", { session_id: "session-3" });
    expect((await readdir(join(dir, "state"))).sort()).toEqual(["session-2.log", "session-3.log"]);
  });

  it("runs as the hook the children are given", async () => {
    const settings = readWatchHook(dir) as { hooks: { PostToolUse: { hooks: { command: string }[] }[] } };
    const command = settings.hooks.PostToolUse[0]!.hooks[0]!.command;
    const run = (input: HookInput) =>
      new Promise<string>((resolve, reject) => {
        const child = execFile("sh", ["-c", command], { cwd: repo }, (error, stdout) => (error ? reject(error) : resolve(stdout)));
        child.stdin!.end(JSON.stringify(input));
      });
    await writeFile(join(repo, "src", "e.ts"), "e\n");
    git("add", ".");
    git("commit", "-qm", "e");
    git("update-ref", "refs/remotes/origin/main", "HEAD");

    expect(await run(call("Bash", { command: "cat src/a.ts src/b.ts src/c.ts src/d.ts" }))).toBe("");
    const output = JSON.parse(await run(call("Bash", { command: "cat src/e.ts" }))) as {
      hookSpecificOutput: { hookEventName: string; additionalContext: string };
    };
    expect(output.hookSpecificOutput.hookEventName).toBe("PostToolUse");
    expect(output.hookSpecificOutput.additionalContext).toContain("5 本");
  }, 20_000);
});
