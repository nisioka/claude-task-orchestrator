import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Renders the prompt sources into the files the sessions actually read.
 *
 * Two things in a prompt cannot be written down once and be right everywhere:
 *
 *   - **Absolute paths.** The prompts tell the session where to `cd` and which
 *     CLI to run. Writing one machine's home directory into a file that is meant
 *     to be published puts an individual's paths in a public repository, and it
 *     is wrong for everyone else regardless.
 *   - **Status names.** The prompts name statuses in running prose — 「`In
 *     Review` のままAIに振る」 — about a hundred times. A different task source
 *     spells them differently: ClickUp calls the same two statuses `to do` and
 *     `deploy & test`.
 *
 * So the sources are written in one fixed vocabulary and rendered against the
 * configured one. Rendering happens on every supervisor run rather than by hand,
 * because a step someone has to remember is a step that stops happening — and
 * the failure is silent, since a stale rendered prompt still reads perfectly.
 */

/** Where the core's own CLIs live. Derived, so no config can be wrong. */
export const CORE_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

export interface RenderContext {
  /** Renames from the vocabulary the sources use to the configured one. */
  names: Record<string, string>;
  /** Absolute path of the directory the rendered prompts are written to. */
  promptDir: string;
  /**
   * Absolute path of the repository that embeds the core.
   *
   * Distinct from `coreDir` because the two stop being the same the moment the
   * core is consumed as a submodule: a prompt shipped by the embedding
   * repository points at that repository's own scripts, while the core's own
   * prompts point at the core's CLIs. One placeholder for both would send one
   * of them to a path that does not exist. Defaults to `coreDir`, which is
   * correct when the core runs on its own.
   */
  repoDir?: string;
  /** Absolute path of the core itself. */
  coreDir?: string;
  /** The child rule table, already rendered. */
  childRules?: string;
  /** Sections contributed by the embedding repositories, already concatenated. */
  extraSections?: string;
  /** Settings of the running instance that the prompts quote. */
  instance?: InstancePlaceholders;
}

/**
 * What differs between two orchestrators on the same machine.
 *
 * A prompt that spells out `~/.claude` or the default repository list is right
 * for exactly one instance. With one orchestrator per Claude account, the
 * session has to be told which config dir its job state is under and which
 * binary starts its children — reading the other account's files finds nothing,
 * and nothing looks the same as "the child is gone". The defaults name the
 * same places the prompts used to spell out literally.
 *
 * The prompts quote these inside double quotes, so a path with a space in it
 * stays one argument. That is why the defaults say `$HOME` rather than `~`: a
 * tilde is not expanded inside quotes.
 */
export interface InstancePlaceholders {
  /** `{{repositoriesPath}}` */
  repositoriesPath?: string;
  /** `{{claudeBin}}` */
  claudeBin?: string;
  /** `{{claudeConfigDir}}` */
  claudeConfigDir?: string;
  /**
   * `{{childSettingsFlag}}`: the `--settings` argument a child is started with,
   * or nothing.
   *
   * A child starts inside its worktree, so the project settings it picks up are
   * the target repository's, not those of the repository the orchestrator runs
   * in. Passing the orchestrator's local settings keeps the permission rules a
   * child has always been given — the push rules in particular, without which a
   * force push falls to the auto mode classifier.
   */
  childSettingsFlag?: string;
  /**
   * `{{judgeSettingsFlag}}`: the same for a judgement child, which also leaves
   * out the repository's `CLAUDE.md` (see `child-settings.ts`).
   */
  judgeSettingsFlag?: string;
  /**
   * `{{implementModelFlags}}`, `{{judgementModelFlags}}`, `{{mechanicalModelFlags}}`:
   * the `--model` / `--effort` arguments each kind of child is started with.
   *
   * The launch commands in the prompt used to spell `--model opus --effort xhigh`
   * literally, while the bootstrap prompt told the session the configured model.
   * Two sources for one answer drift apart silently: changing the setting
   * changed a sentence the session read, not the command it copied.
   */
  implementModelFlags?: string;
  judgementModelFlags?: string;
  mechanicalModelFlags?: string;
}

/** `--model <m>` plus `--effort <e>` when an effort is set. */
export function modelFlags(model: string, effort: string | null): string {
  return effort ? `--model ${model} --effort ${effort}` : `--model ${model}`;
}

const DEFAULT_INSTANCE: Required<InstancePlaceholders> = {
  repositoriesPath: "$HOME/.config/ai-orchestrator/repositories.json",
  claudeBin: "claude",
  claudeConfigDir: "$HOME/.claude",
  childSettingsFlag: "",
  judgeSettingsFlag: "",
  implementModelFlags: "--model opus --effort xhigh",
  judgementModelFlags: "--model opus",
  mechanicalModelFlags: "--model sonnet --effort high",
};

/**
 * One kind of child agent, and the rule file that describes it.
 *
 * Declared by whoever ships the rule file, in a `child/rules.json` next to it.
 * The core's own prompt must not name the kinds a private integration adds —
 * `company-mirror-triage` and `sentry-common` were written into the core
 * prompt's table, which made the core carry the vocabulary of one employer's
 * tooling and was the last thing standing between here and a clean extraction.
 */
export interface ChildRule {
  /** Path of the rule file, relative to the prompt root (`child/impl.md`). */
  file: string;
  /** What the kind is for, as one line of the table. */
  purpose: string;
}

/**
 * A status name is replaced only inside backticks or double quotes.
 *
 * The prompts are disciplined about this — every status name appears either as
 * `` `Test` `` in prose or as `--status="Test"` in a command — and the
 * restriction is what makes the substitution safe: `Test`, `Wait` and `Done` are
 * ordinary English words that would otherwise be rewritten wherever they occur.
 */
function renameStatuses(text: string, names: Record<string, string>): string {
  const keys = Object.keys(names);
  if (keys.length === 0) return text;

  // Longest first so a name that is a prefix of another cannot shadow it.
  const alternation = keys
    .slice()
    .sort((a, b) => b.length - a.length)
    .map((k) => k.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join("|");

  // One pass, so a renamed value is never renamed again by a later rule.
  return text.replace(new RegExp(`(["\`])(${alternation})\\1`, "g"), (_m, quote, name) => {
    return `${quote}${names[name]}${quote}`;
  });
}

/**
 * Fills in the placeholders, without touching status names.
 *
 * Separate from `renderPromptText` because an appended section has to be
 * substituted *before* it is inserted — a placeholder inside it would otherwise
 * arrive after every replacement has already run, and survive into the rendered
 * file. Statuses stay out of this pass so they are renamed exactly once, over
 * the finished document: a mapping whose target is another mapping's source
 * would otherwise be applied twice to the appended text.
 */
export function substitutePaths(text: string, context: RenderContext): string {
  const coreDir = context.coreDir ?? CORE_DIR;
  const instance = { ...DEFAULT_INSTANCE, ...definedOnly(context.instance) };
  return text
    .replaceAll("{{repositoriesPath}}", instance.repositoriesPath)
    .replaceAll("{{claudeBin}}", instance.claudeBin)
    .replaceAll("{{claudeConfigDir}}", instance.claudeConfigDir)
    .replaceAll("{{childSettingsFlag}}", instance.childSettingsFlag)
    .replaceAll("{{judgeSettingsFlag}}", instance.judgeSettingsFlag)
    .replaceAll("{{implementModelFlags}}", instance.implementModelFlags)
    .replaceAll("{{judgementModelFlags}}", instance.judgementModelFlags)
    .replaceAll("{{mechanicalModelFlags}}", instance.mechanicalModelFlags)
    .replaceAll("{{coreDir}}", coreDir)
    .replaceAll("{{repoDir}}", context.repoDir ?? coreDir)
    .replaceAll("{{promptDir}}", context.promptDir)
    .replaceAll("{{childRules}}", context.childRules ?? "")
    .replaceAll("{{extraSections}}", context.extraSections ?? "");
}

function definedOnly(instance: InstancePlaceholders = {}): InstancePlaceholders {
  return Object.fromEntries(Object.entries(instance).filter(([, value]) => value !== undefined));
}

/** `npx tsx <path>` を拾う。パスは空白まで。 */
const INVOCATION = /npx tsx (\S+)/g;

/**
 * Lines that would run a CLI from wherever the agent happens to be standing.
 *
 * The prompts are read by an agent whose working directory is a worktree, not
 * the repository the script lives in, so a bare `npx tsx src/cli/x.ts` resolves
 * to nothing and dies with `ERR_MODULE_NOT_FOUND`. The placeholders exist to
 * stop that, and forgetting one is invisible in review: the line reads exactly
 * like the correct ones.
 *
 * `cd` earlier on the same line makes a relative path fine, and that form is in
 * use, so it is allowed rather than rewritten.
 *
 * Run this on **rendered** text. Before rendering, every correct line still
 * starts with `{{`, and would be reported.
 */
export function relativeCliInvocations(text: string): string[] {
  const offenders: string[] = [];
  for (const line of text.split("\n")) {
    if (/(^|[\s(])cd\s/.test(line)) continue;
    for (const match of line.matchAll(INVOCATION)) {
      if (!match[1].startsWith("/")) offenders.push(line.trim());
    }
  }
  return offenders;
}

/** `` `x.md` の「節」`` — a rule file named by its bare name, and one section of it. */
const SECTION_POINTER = /`(?:child\/)?([\w-]+\.md)` の「([^」]+)」/g;

/**
 * Pointers to a rule file, or to a section of one, that the rendered tree does not have.
 *
 * A child reads a rule file section by section, and is sent from one file to a
 * named section of another when it reaches that scene. Renaming a heading or a
 * file leaves every pointer to it reading exactly like a correct one; the child
 * that follows it finds nothing, at the moment it needed the rule.
 *
 * `files` maps each rendered path, relative to `promptDir`, to its text. A bare
 * file name refers to the child rule directory, which is how the rule files
 * name each other.
 */
export function danglingRulePointers(files: Map<string, string>, promptDir: string): string[] {
  const absolute = new RegExp(
    `${promptDir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/(child/[\\w-]+\\.md)`,
    "g",
  );
  const offenders: string[] = [];

  for (const [rel, text] of files) {
    for (const match of text.matchAll(absolute)) {
      if (!files.has(match[1])) offenders.push(`${rel}: ${match[1]} が無い`);
    }
    for (const match of text.matchAll(SECTION_POINTER)) {
      const target = files.get(`child/${match[1]}`);
      if (target === undefined) {
        offenders.push(`${rel}: child/${match[1]} が無い`);
      } else if (!target.split("\n").includes(`## ${match[2]}`)) {
        offenders.push(`${rel}: child/${match[1]} に節「${match[2]}」が無い`);
      }
    }
  }
  return offenders;
}

/**
 * Lines inside a code fence that a child would take for a section heading.
 *
 * The children list a rule file's sections with `grep -n '^## '`. A template
 * in a fence that starts with `## ` shows up in that list as a section, and the
 * child reads the wrong range. Indent the fence to keep it out.
 */
export function headingsInsideFences(text: string): string[] {
  const offenders: string[] = [];
  let fenced = false;
  for (const line of text.split("\n")) {
    if (line.trimStart().startsWith("```")) fenced = !fenced;
    else if (fenced && line.startsWith("## ")) offenders.push(line);
  }
  return offenders;
}

export function renderPromptText(text: string, context: RenderContext): string {
  return renameStatuses(substitutePaths(text, context), context.names);
}

/** The registered child kinds as a markdown table, absolute paths and all. */
export function renderChildRules(rules: ChildRule[], promptDir: string): string {
  const rows = rules.map((r) => `| \`${promptDir}/${r.file}\` | ${r.purpose} |`);
  return ["| ファイル | 用途 |", "|---|---|", ...rows].join("\n");
}

const RULES_MANIFEST = "child/rules.json";

/**
 * A prompt source's own additions to the orchestrator's instructions.
 *
 * The core's instruction file is one document, so a repository that embeds the
 * core cannot overlay half of it — replacing the whole file would fork the very
 * thing it is consuming. Instead the core ends with `{{extraSections}}`, and
 * each source may append to it. The Slack intake rules moved out this way: they
 * name a CLI and a workspace the core has never heard of.
 */
const EXTRA_SECTIONS = "orchestrator-extra.md";

/** Reads one source's appended sections. Missing is normal. */
async function readExtraSections(sourceDir: string): Promise<string | null> {
  try {
    return await readFile(join(sourceDir, EXTRA_SECTIONS), "utf-8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

/** Reads one source's `child/rules.json`. Missing is normal: not every source adds a kind. */
async function readRules(sourceDir: string): Promise<ChildRule[]> {
  let text: string;
  try {
    text = await readFile(join(sourceDir, RULES_MANIFEST), "utf-8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }

  const parsed: unknown = JSON.parse(text);
  if (!Array.isArray(parsed)) {
    throw new Error(`${join(sourceDir, RULES_MANIFEST)} は配列である必要があります`);
  }
  return parsed.map((entry, index) => {
    const rule = entry as Partial<ChildRule>;
    if (typeof rule.file !== "string" || typeof rule.purpose !== "string") {
      throw new Error(
        `${join(sourceDir, RULES_MANIFEST)} の ${index} 番目に file / purpose がありません`,
      );
    }
    return { file: rule.file, purpose: rule.purpose };
  });
}

/** Every `.md` under a directory, relative to it, in a stable order. */
async function markdownFiles(dir: string, prefix = ""): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const out: string[] = [];

  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...(await markdownFiles(join(dir, entry.name), rel)));
    else if (entry.name.endsWith(".md")) out.push(rel);
  }
  return out;
}

/**
 * Renders every prompt under the source directories into `outDir`.
 *
 * Sources are layered: a later one overwrites a file of the same relative path
 * from an earlier one, and its registered child kinds are appended to the
 * table. That is how a private repository adds child kinds and overrides a
 * rule without the core having to know it exists.
 *
 * Returns the relative paths written, so the caller can report what it did.
 */
export async function renderPrompts(
  sourceDirs: string | string[],
  outDir: string,
  names: Record<string, string>,
  repoDir: string = CORE_DIR,
  coreDir: string = CORE_DIR,
  instance: InstancePlaceholders = {},
): Promise<string[]> {
  const sources = typeof sourceDirs === "string" ? [sourceDirs] : sourceDirs;

  const rules: ChildRule[] = [];
  const extras: string[] = [];
  for (const dir of sources) {
    rules.push(...(await readRules(dir)));
    const extra = await readExtraSections(dir);
    if (extra) extras.push(extra.trim());
  }

  const context: RenderContext = {
    names,
    promptDir: outDir,
    repoDir,
    coreDir,
    childRules: renderChildRules(rules, outDir),
    instance,
  };
  context.extraSections = extras.map((text) => substitutePaths(text, context)).join("\n\n");

  // 後の source が同じ相対パスを上書きする。書いた順ではなく、最終的な集合を返す
  const written = new Map<string, string>();
  for (const dir of sources) {
    // `orchestrator-extra.md` is a fragment of another file, not a prompt.
    for (const rel of await markdownFiles(dir)) {
      if (rel !== EXTRA_SECTIONS) written.set(rel, dir);
    }
  }

  for (const [rel, dir] of written) {
    const target = join(outDir, rel);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(
      target,
      renderPromptText(await readFile(join(dir, rel), "utf-8"), context),
      "utf-8",
    );
  }
  return [...written.keys()].sort();
}
