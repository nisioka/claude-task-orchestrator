import { text } from "node:stream/consumers";
import { watchRead, type HookInput } from "../lib/read-watch.js";

/**
 * The `PostToolUse` hook a child runs with; see `lib/read-watch.ts`.
 *
 * Usage: tsx src/cli/read-watch.ts --dir=<where counts are kept> --limit=<files>
 *
 * Exit codes: 0 with or without a note, 1 when it could not tell. Never 2,
 * which would turn the note into a refusal.
 */

function argument(name: string): string {
  const value = process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
  if (!value) throw new Error(`--${name} がありません`);
  return value;
}

async function main(): Promise<void> {
  const limit = Number(argument("limit"));
  if (!Number.isInteger(limit) || limit < 1) throw new Error("--limit は1以上の整数で渡してください");
  const note = await watchRead(JSON.parse(await text(process.stdin)) as HookInput, { dir: argument("dir"), limit });
  if (note === null) return;
  console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: note } }));
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
