/**
 * The one test command pb builds by itself. There is no runner to choose and nothing to validate at run time:
 * a locked acceptance test is `node <file>`, rendered from its own path, so no flag, wrapper, script path or
 * shell text can reach a runner, and its exit status is the proof that the contract ran. Every other command
 * pb runs comes from a manifest or the human's config and keeps its own shell.
 */

import { isShownPath } from "./workspace.ts";

export interface RenderedTestCommand {
  argv: string[];
  command: string;
}

/** A file must be a lexical repository-relative path, never a flag, an absolute path or a sibling. */
const isTestFile = (v: unknown): v is string => isShownPath(v) && !v.startsWith("..") && !v.startsWith("/") && !v.startsWith("-");

/** Display text only: argv is what pb runs, and it never passes through a shell. */
const shown = (word: string): string => (/^[A-Za-z0-9_./:@%=,-]+$/.test(word) ? word : `'${word.replace(/'/g, `'\\''`)}'`);

/**
 * The command that runs one locked acceptance test: `node <file>` executes that file and nothing else, so its
 * exit status proves the contract ran. Every framework runner treats a path as a filter that project config can
 * deselect, and a second file after `node <file>` is only an argument, so each locked file gets its own.
 */
export function lockedTestCommand(file: string): RenderedTestCommand | undefined {
  if (!isTestFile(file)) return undefined;
  const argv = ["node", file];
  return { argv, command: argv.map(shown).join(" ") };
}
