import { execFile } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { appendFile, mkdir, readdir, readFile, stat, unlink } from "node:fs/promises";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";

/**
 * Notices when a child reads through a repository itself instead of handing the
 * search to a subagent, and says so.
 *
 * What a session prints stays in its context and is read again on every later
 * turn, so a survey done inline is paid for until the session ends. The rule
 * against it is in the children's prompt; this is what makes it noticed. It
 * only ever adds a note to the tool result — a child about to edit the files it
 * is reading is doing the right thing, and only the child knows that.
 *
 * Counted: distinct repository files whose content was printed in the main
 * session since the last note or the last subagent. Not counted: files outside
 * any repository (instruction files, rules, drafts), the instruction files a
 * repository carries, files the branch changes, and output that went to a file
 * or through a filter such as `grep`.
 */

export interface HookInput {
  session_id?: string;
  cwd?: string;
  agent_id?: string;
  tool_name?: string;
  tool_input?: Record<string, unknown>;
}

// ─── Reading a shell command ────────────────────────────────────────

/** `null` stands for text that only the shell could have produced. */
type Part = { text: string | null } | { variable: string };
type Token =
  | { kind: "word"; parts: Part[] }
  | { kind: "operator"; value: string }
  | { kind: "redirect"; stdout: boolean; input: boolean };

const NAME = /^[A-Za-z_][A-Za-z0-9_]*/;

/** The index just past the bracket that closes the one opened before `start`. */
function skipBalanced(source: string, start: number, open: string, close: string): number {
  let depth = 1;
  let i = start;
  while (i < source.length && depth > 0) {
    const c = source[i];
    if (c === "\\") i++;
    else if (c === "'") i = closing(source, i + 1, "'") - 1;
    else if (c === open) depth++;
    else if (c === close) depth--;
    i++;
  }
  return i;
}

/** The index just past the next `quote`. */
function closing(source: string, start: number, quote: string): number {
  const end = source.indexOf(quote, start);
  return end === -1 ? source.length : end + 1;
}

function tokenize(source: string): Token[] {
  const tokens: Token[] = [];
  let parts: Part[] | null = null;
  let heredocs: { delimiter: string; indented: boolean }[] = [];
  let i = 0;

  const add = (part: Part) => {
    parts ??= [];
    const last = parts.at(-1);
    if (last && "text" in last && "text" in part && last.text !== null && part.text !== null) last.text += part.text;
    else parts.push({ ...part });
  };
  const flush = () => {
    if (parts) tokens.push({ kind: "word", parts });
    parts = null;
  };
  /** At a `$`: reads the expansion and returns the index past it. */
  const expansion = (at: number): number => {
    const next = source[at + 1];
    if (next === "(") {
      add({ text: null });
      return skipBalanced(source, at + 2, "(", ")");
    }
    if (next === "{") {
      const end = skipBalanced(source, at + 2, "{", "}");
      const inner = source.slice(at + 2, end - 1);
      add(NAME.exec(inner)?.[0] === inner ? { variable: inner } : { text: null });
      return end;
    }
    const name = NAME.exec(source.slice(at + 1, at + 80))?.[0];
    if (!name) {
      add({ text: null });
      return at + 2;
    }
    add({ variable: name });
    return at + 1 + name.length;
  };

  while (i < source.length) {
    const c = source[i]!;
    const two = source.slice(i, i + 2);
    if (c === "\n") {
      flush();
      tokens.push({ kind: "operator", value: ";" });
      i++;
      for (const { delimiter, indented } of heredocs) {
        while (i < source.length) {
          const end = closing(source, i, "\n");
          const line = source.slice(i, end).replace(/\n$/, "");
          i = end;
          if ((indented ? line.replace(/^\t+/, "") : line) === delimiter) break;
        }
      }
      heredocs = [];
    } else if (c === " " || c === "\t") {
      flush();
      i++;
    } else if (c === "#" && !parts) {
      const end = source.indexOf("\n", i);
      i = end === -1 ? source.length : end;
    } else if (c === "\\") {
      if (source[i + 1] !== "\n") add({ text: source[i + 1] ?? "" });
      i += 2;
    } else if (c === "'") {
      const end = closing(source, i + 1, "'");
      add({ text: source.slice(i + 1, end - 1) });
      i = end;
    } else if (c === '"') {
      add({ text: "" });
      i++;
      while (i < source.length && source[i] !== '"') {
        if (source[i] === "\\") {
          add({ text: source[i + 1] ?? "" });
          i += 2;
        } else if (source[i] === "$") i = expansion(i);
        else if (source[i] === "`") {
          add({ text: null });
          i = closing(source, i + 1, "`");
        } else add({ text: source[i++]! });
      }
      i++;
    } else if (c === "$") {
      i = expansion(i);
    } else if (c === "`") {
      add({ text: null });
      i = closing(source, i + 1, "`");
    } else if (two === "<<" && source[i + 2] !== "<") {
      flush();
      const match = /^<<(-?)\s*(['"\\]?)([A-Za-z0-9_]+)['"]?/.exec(source.slice(i));
      if (match) heredocs.push({ delimiter: match[3]!, indented: match[1] === "-" });
      i += match ? match[0].length : 2;
    } else if (two === "<(" || two === ">(") {
      add({ text: null });
      i = skipBalanced(source, i + 2, "(", ")");
    } else if (c === "<" || c === ">" || two === "&>") {
      const operator = /^(?:&>>?|<<<|<&|<>|<|>>|>&|>\||>)/.exec(source.slice(i))![0];
      const pending = parts as Part[] | null;
      const only: Part | undefined = pending?.length === 1 ? pending[0] : undefined;
      const descriptor = only && "text" in only && only.text !== null && /^\d$/.test(only.text) ? only.text : null;
      if (descriptor !== null) parts = null;
      else flush();
      tokens.push({
        kind: "redirect",
        stdout: operator.includes(">") && (descriptor === null || descriptor === "1"),
        input: operator === "<" && (descriptor === null || descriptor === "0"),
      });
      i += operator.length;
    } else if (two === "&&" || two === "||" || two === "|&" || two === ";;") {
      flush();
      tokens.push({ kind: "operator", value: two === "|&" ? "|" : ";" });
      i += 2;
    } else if (";|&()".includes(c)) {
      flush();
      tokens.push({ kind: "operator", value: c === "|" ? "|" : ";" });
      i++;
    } else if (c === "~" && !parts && /[/\s;|&)]|$/.test(source[i + 1] ?? "")) {
      add({ variable: "HOME" });
      i++;
    } else {
      // A glob or a brace list names files only the shell can enumerate.
      const enumerates = c === "*" || c === "?" || (c === "{" && /^\{[^\s}]*,/.test(source.slice(i)));
      add({ text: enumerates ? null : c });
      i++;
    }
  }
  flush();
  return tokens;
}

type Variables = Map<string, string[]>;

/** Everything a word can stand for; a loop variable stands for each of its items. */
function expand(parts: Part[], variables: Variables): string[] {
  let values = [""];
  for (const part of parts) {
    const options = "variable" in part ? (variables.get(part.variable) ?? []) : part.text === null ? [] : [part.text];
    values = values.flatMap((value) => options.map((option) => value + option)).slice(0, 100);
  }
  return values;
}

interface Command {
  words: Part[][];
  input: Part[] | null;
  toFile: boolean;
}

const emptyCommand = (): Command => ({ words: [], input: null, toFile: false });

const LEADING_KEYWORDS = new Set(["do", "then", "else", "elif", "if", "while", "until", "!", "{", "time", "command"]);
/** Commands that pass their input on to be seen; anything else keeps only what it looked for. */
const DISPLAYS = new Set(["cat", "sed", "head", "tail", "nl", "less", "bat", "cut"]);

function literal(parts: Part[] | undefined): string | null {
  const only = parts?.length === 1 ? parts[0] : undefined;
  return only && "text" in only ? only.text : null;
}

/** The file operands of a command that prints files, or none. */
function printedFiles(name: string, args: string[]): string[] {
  const files: string[] = [];
  if (name === "sed") {
    if (args.some((a) => /^-[A-Za-z]*i/.test(a) || a.startsWith("--in-place"))) return [];
    let scripted = false;
    for (let i = 0; i < args.length; i++) {
      const arg = args[i]!;
      const script = /^-[nErsuz]*[ef](.*)$/.exec(arg);
      if (script) {
        scripted = true;
        if (!script[1]) i++;
      } else if (/^--(?:expression|file)=/.test(arg)) scripted = true;
      else if (!arg.startsWith("-")) files.push(arg);
    }
    return scripted ? files : files.slice(1);
  }
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if ((name === "head" || name === "tail") && /^(?:-[nc]|--lines|--bytes)$/.test(arg)) i++;
    else if (!/^[-+]/.test(arg)) files.push(arg);
  }
  return files;
}

/** The nearest directory above `path` that holds a `.git`, a worktree's or a submodule's included. */
export function repositoryRoot(path: string): string | null {
  for (let dir = path; ; dir = dirname(dir)) {
    if (existsSync(join(dir, ".git"))) return dir;
    if (dirname(dir) === dir) return null;
  }
}

/**
 * The files whose content a shell command put on the screen, by absolute path.
 *
 * Only what the text of the command says: names that come out of a glob, a
 * command substitution or `read` are left out, so the count errs low. So are
 * names no file answers to, which are misread arguments. The environment is
 * used only for the directories it names: what comes out of here is written
 * down and shown, and an environment holds secrets.
 */
export function filesShownByCommand(source: string, cwd: string, env: NodeJS.ProcessEnv = process.env): string[] {
  const variables: Variables = new Map();
  for (const [name, value] of Object.entries(env)) {
    if (value?.startsWith("/") && existsSync(value)) variables.set(name, [value]);
  }
  const shown = new Set<string>();
  let directory = cwd;
  let pipeline: Command[] = [];
  let command = emptyCommand();

  const locate = (path: string): string => {
    const here = resolve(directory, path);
    // The hook may be told the directory the command ended in, not the one it began in.
    return existsSync(here) ? here : resolve(cwd, path);
  };

  const runCommand = ({ words, input, toFile }: Command, downstream: Command[]) => {
    let rest = words;
    while (rest.length > 0 && LEADING_KEYWORDS.has(literal(rest[0]) ?? "")) rest = rest.slice(1);
    if (["export", "local", "declare"].includes(literal(rest[0]) ?? "")) rest = rest.slice(1);
    if (literal(rest[0]) === "for") {
      const variable = literal(rest[1]);
      if (variable) variables.set(variable, rest.slice(3).flatMap((word) => expand(word, variables)));
      return;
    }
    while (rest.length > 0) {
      const first = rest[0]![0]!;
      const assignment = "text" in first && first.text !== null ? /^([A-Za-z_][A-Za-z0-9_]*)=/.exec(first.text) : null;
      if (!assignment || !("text" in first) || first.text === null) break;
      const value: Part[] = [{ text: first.text.slice(assignment[0].length) }, ...rest[0]!.slice(1)];
      variables.set(assignment[1]!, expand(value, variables));
      rest = rest.slice(1);
    }
    if (rest.length === 0) return;

    const name = basename(expand(rest[0]!, variables)[0] ?? "");
    const args = rest.slice(1).flatMap((word) => expand(word, variables));
    if (name === "cd") {
      if (args[0]) directory = resolve(directory, args[0]);
      return;
    }
    const visible =
      !toFile &&
      downstream.every((next) => !next.toFile && DISPLAYS.has(basename(literal(next.words[0]) ?? "")));
    if (!visible) return;

    if (name === "git") {
      const at = args.indexOf("show");
      if (at === -1) return;
      const place = args.indexOf("-C");
      const root = repositoryRoot(place !== -1 && place < at ? locate(args[place + 1] ?? ".") : directory);
      if (!root) return;
      for (const arg of args.slice(at + 1)) {
        const object = /^[^-:][^:]*:(.+)$/.exec(arg);
        if (object && !object[1]!.startsWith("/")) shown.add(resolve(root, object[1]!));
      }
    } else if (DISPLAYS.has(name) && name !== "cut") {
      const operands = printedFiles(name, args);
      for (const file of operands.length > 0 || !input ? operands : expand(input, variables)) {
        const path = locate(file);
        if (statSync(path, { throwIfNoEntry: false })?.isFile()) shown.add(path);
      }
    }
  };

  const endPipeline = () => {
    pipeline.push(command);
    pipeline.forEach((each, index) => runCommand(each, pipeline.slice(index + 1)));
    pipeline = [];
    command = emptyCommand();
  };

  const tokens = tokenize(source);
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;
    if (token.kind === "word") command.words.push(token.parts);
    else if (token.kind === "redirect") {
      if (token.stdout) command.toFile = true;
      const target = tokens[i + 1];
      if (target?.kind === "word") {
        if (token.input) command.input = target.parts;
        i++;
      }
    } else if (token.value === "|") {
      pipeline.push(command);
      command = emptyCommand();
    } else endPipeline();
  }
  endPipeline();
  return [...shown];
}

// ─── Which of them count ────────────────────────────────────────────

/** What a repository carries for agents to read whole: instructions, commands, templates. */
const INSTRUCTIONS = /(?:^|\/)(?:CLAUDE(?:\.local)?\.md|AGENTS\.md|\.claude\/.*|docs\/agents\/.*|pull_request_template[^/]*)$/i;

/** Whether reading `path` is reading a repository, as opposed to instructions or a scratch file. */
export function countsAsRepositoryFile(path: string): boolean {
  const root = repositoryRoot(dirname(path));
  return root !== null && !INSTRUCTIONS.test(relative(root, path).split(sep).join("/"));
}

/** The files a tool call showed that count. */
export function filesRead(input: HookInput, env: NodeJS.ProcessEnv = process.env): string[] {
  const cwd = input.cwd ?? process.cwd();
  const value = (key: string) => {
    const raw = input.tool_input?.[key];
    return typeof raw === "string" ? raw : "";
  };
  const paths =
    input.tool_name === "Read"
      ? [resolve(cwd, value("file_path"))]
      : input.tool_name === "Bash"
        ? filesShownByCommand(value("command"), cwd, env)
        : [];
  return paths.filter(countsAsRepositoryFile);
}

const execGit = promisify(execFile);

async function git(root: string, args: string[]): Promise<string> {
  const { stdout } = await execGit("git", ["-C", root, ...args], { timeout: 5000, maxBuffer: 64 * 1024 * 1024 });
  return stdout;
}

/**
 * The ones among `files` that the branch or the working tree changes.
 *
 * Whatever cannot be told counts as changed, which only silences the note: a
 * base that goes by another name makes the branch look longer than it is, and
 * with none of these names at all there is nothing to compare with.
 */
export async function changedAmong(root: string, files: string[]): Promise<Set<string>> {
  let nearest: { base: string; distance: number } | null = null;
  for (const ref of ["origin/HEAD", "origin/develop", "origin/main", "origin/master"]) {
    try {
      const base = (await git(root, ["merge-base", "HEAD", ref])).trim();
      const distance = Number(await git(root, ["rev-list", "--count", `${base}..HEAD`]));
      if (!nearest || distance < nearest.distance) nearest = { base, distance };
    } catch {
      // Not every repository has every name.
    }
  }
  if (!nearest) return new Set(files);
  const paths = files.map((file) => `:(top,literal)${relative(root, file)}`);
  const changes = await Promise.all([
    git(root, ["diff", "--name-only", "-z", nearest.base, "HEAD", "--", ...paths]),
    git(root, ["diff", "--name-only", "-z", "HEAD", "--", ...paths]),
    git(root, ["ls-files", "--others", "--exclude-standard", "-z", "--full-name", "--", ...paths]),
  ]);
  return new Set(changes.join("").split("\0").filter(Boolean).map((path) => join(root, path)));
}

// ─── The count, kept per session ────────────────────────────────────

const KEEP_MS = 7 * 86_400_000;

/**
 * What one session has read since the count last started over.
 *
 * One line per file, `#<n>` for "the first n lines are dealt with", and
 * `-<file>` for one found to be changed, which is not asked about again. All are
 * only ever appended, and the number says what the writer had seen, so a read
 * logged by a parallel tool call in the meantime still counts.
 */
async function readLog(logPath: string): Promise<{ files: string[]; length: number }> {
  const raw = await readFile(logPath, "utf-8").catch(() => "");
  const lines = raw.split("\n").slice(0, -1);
  const reset = lines.filter((line) => line.startsWith("#")).at(-1);
  const changed = new Set(lines.filter((line) => line.startsWith("-")).map((line) => line.slice(1)));
  const rest = lines.slice(reset ? Number(reset.slice(1)) : 0);
  const files = new Set(rest.filter((line) => !/^[#-]/.test(line) && !changed.has(line)));
  return { files: [...files], length: lines.length };
}

const startOver = (logPath: string, length: number) => appendFile(logPath, `#${length}\n`);

async function openLog(dir: string, sessionId: string): Promise<string> {
  const logPath = join(dir, `${sessionId}.log`);
  if (existsSync(logPath)) return logPath;
  await mkdir(dir, { recursive: true });
  for (const name of await readdir(dir)) {
    const path = join(dir, name);
    const info = await stat(path).catch(() => null);
    if (info && Date.now() - info.mtimeMs > KEEP_MS) await unlink(path).catch(() => {});
  }
  return logPath;
}

export function warningText(files: string[], cwd: string): string {
  const names = files.map((file) => {
    const inside = relative(cwd, file);
    return inside.startsWith("..") ? file : inside;
  });
  return [
    `変更していないリポジトリのファイルを、メインのセッションで ${files.length} 本読みました: ${names.join("、")}`,
    "読んだ中身は、この先のすべてのターンで読み直されます。まだ調べることが残っているなら、続きは Explore のサブエージェントに任せてください。渡すのは「対象のファイル」「知りたいこと」「返す形は該当行番号つきの要約」の3つです。",
    "これから直すファイルと、サブエージェントの結論を確かめる箇所なら、このまま進めて構いません。",
  ].join("\n");
}

/**
 * Take one tool call into account and return the note to add to it, or `null`.
 *
 * A subagent starts the count over: checking what it reported is the reading
 * the rule asks for. So does the note, which would otherwise repeat on every
 * call after the first.
 */
export async function watchRead(
  input: HookInput,
  options: { dir: string; limit: number; changed?: typeof changedAmong; env?: NodeJS.ProcessEnv },
): Promise<string | null> {
  const { session_id: sessionId, agent_id: agentId, tool_name: tool } = input;
  if (agentId || !sessionId || !/^[\w-]+$/.test(sessionId)) return null;

  if (tool === "Agent" || tool === "Task") {
    const logPath = await openLog(options.dir, sessionId);
    await startOver(logPath, (await readLog(logPath)).length);
    return null;
  }

  const read = filesRead(input, options.env);
  if (read.length === 0) return null;
  const logPath = await openLog(options.dir, sessionId);
  await appendFile(logPath, read.map((path) => `${path}\n`).join(""));

  const { files, length } = await readLog(logPath);
  if (files.length < options.limit) return null;
  const byRoot = new Map<string, string[]>();
  for (const file of files) {
    const root = repositoryRoot(dirname(file));
    if (root) byRoot.set(root, [...(byRoot.get(root) ?? []), file]);
  }
  const changed = new Set<string>();
  for (const [root, inside] of byRoot) {
    for (const file of await (options.changed ?? changedAmong)(root, inside)) changed.add(file);
  }
  if (changed.size > 0) await appendFile(logPath, [...changed].map((file) => `-${file}\n`).join(""));
  const untouched = files.filter((file) => !changed.has(file));
  if (untouched.length < options.limit) return null;

  await startOver(logPath, length);
  return warningText(untouched, input.cwd ?? process.cwd());
}
