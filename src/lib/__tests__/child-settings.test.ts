import { mkdtemp, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  composeChildSettings,
  mergeSettings,
  readSettingsFile,
  readWatchHook,
  writeChildSettings,
} from "../child-settings.js";

describe("mergeSettings", () => {
  it("lets a later layer win per key, merges objects and joins arrays", () => {
    expect(
      mergeSettings(
        { permissions: { allow: ["Bash(git push:*)"] }, model: "opus", enabledPlugins: { a: true } },
        { permissions: { allow: ["Bash(git push:*)", "Read"] }, enabledPlugins: { b: false }, model: "haiku" },
      ),
    ).toEqual({
      permissions: { allow: ["Bash(git push:*)", "Read"] },
      model: "haiku",
      enabledPlugins: { a: true, b: false },
    });
  });

  it("skips missing layers", () => {
    expect(mergeSettings(null, { a: 1 }, null)).toEqual({ a: 1 });
  });
});

describe("composeChildSettings", () => {
  const local = { permissions: { allow: ["Bash(git push:*)"] } };
  const overlay = { enabledPlugins: { "x@market": false } };
  const hook = readWatchHook("/state");

  it("gives an implementation child the local settings, the overlay and the hook, and keeps its CLAUDE.md", () => {
    const { impl } = composeChildSettings({ local, overlay, hook, repoDir: "/repo" });

    expect(impl).toEqual({ ...local, ...overlay, ...hook });
    expect(impl).not.toHaveProperty("claudeMdExcludes");
  });

  it("keeps the hooks the instance's own settings bring", () => {
    const own = { matcher: "Bash", hooks: [{ type: "command", command: "true" }] };
    const { impl } = composeChildSettings({
      local: { hooks: { PostToolUse: [own] } },
      overlay: null,
      hook,
      repoDir: "/repo",
    });

    expect(impl).toEqual({
      hooks: { PostToolUse: [own, ...(hook["hooks"] as { PostToolUse: unknown[] }).PostToolUse] },
    });
  });

  it("leaves the repository's CLAUDE.md out of a judgement child, by absolute path", () => {
    const { judge } = composeChildSettings({ local, overlay, hook, repoDir: "/repo" });

    expect(judge).toEqual({
      ...local,
      ...overlay,
      ...hook,
      claudeMdExcludes: ["/repo/CLAUDE.md", "/repo/CLAUDE.local.md"],
    });
  });

  it("gives the resident session only the exclusion — the overlay and the hook are for children", () => {
    expect(composeChildSettings({ local, overlay, hook, repoDir: "/repo" }).orchestrator).toEqual({
      claudeMdExcludes: ["/repo/CLAUDE.md", "/repo/CLAUDE.local.md"],
    });
  });
});

describe("readSettingsFile / writeChildSettings", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "child-settings-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("reads a missing file as nothing and a broken one as an error", async () => {
    expect(await readSettingsFile(join(dir, "none.json"))).toBeNull();
    expect(await readSettingsFile(null)).toBeNull();
    await writeFile(join(dir, "list.json"), "[]");
    await expect(readSettingsFile(join(dir, "list.json"))).rejects.toThrow("オブジェクトではありません");
  });

  it("writes the three files from the repository's local settings and the overlay", async () => {
    const repoDir = join(dir, "repo");
    await mkdir(join(repoDir, ".claude"), { recursive: true });
    await writeFile(join(repoDir, ".claude", "settings.local.json"), JSON.stringify({ permissions: { allow: ["Read"] } }));
    await writeFile(join(dir, "overlay.json"), JSON.stringify({ enabledPlugins: { "x@m": false } }));

    const paths = await writeChildSettings({ stateDir: join(dir, "state"), repoDir, overlayPath: join(dir, "overlay.json") });

    expect(JSON.parse(await readFile(paths.impl, "utf-8"))).toEqual({
      permissions: { allow: ["Read"] },
      enabledPlugins: { "x@m": false },
      ...readWatchHook(join(dir, "state")),
    });
    expect(JSON.parse(await readFile(paths.judge, "utf-8")).claudeMdExcludes).toEqual([
      join(repoDir, "CLAUDE.md"),
      join(repoDir, "CLAUDE.local.md"),
    ]);
    expect(paths.orchestrator).toBe(join(dir, "state", "child-settings", "orchestrator.json"));
  });

  it("drops settings whose source is gone, instead of leaving the old ones", async () => {
    const repoDir = join(dir, "repo");
    await writeFile(join(dir, "overlay.json"), JSON.stringify({ enabledPlugins: { "x@m": false } }));
    const first = await writeChildSettings({ stateDir: dir, repoDir, overlayPath: join(dir, "overlay.json") });
    await rm(join(dir, "overlay.json"));

    const second = await writeChildSettings({ stateDir: dir, repoDir, overlayPath: join(dir, "overlay.json") });

    expect(second.impl).toBe(first.impl);
    expect(JSON.parse(await readFile(second.impl, "utf-8"))).toEqual(readWatchHook(dir));
    expect((await readdir(join(dir, "child-settings"))).sort()).toEqual(["impl.json", "judge.json", "orchestrator.json"]);
  });
});
