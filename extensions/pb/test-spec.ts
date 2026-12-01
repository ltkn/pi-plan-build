/**
 * The one test command pb builds by itself. There is no runner to choose and nothing to validate at run time:
 * a locked acceptance test is `node <file>`, rendered from its own path, so no flag, wrapper, script path or
 * shell text can reach a runner, and its exit status is the proof that the contract ran. Every other command
 * pb runs comes from a manifest or the human's config and keeps its own shell.
 */

import * as fs from "node:fs";
import { safeLine } from "./markdown.ts";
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

/** A `test("…")` / `it("…")` call with its title: the words the file's author chose for what it asserts. */
const TEST_TITLE = /(?:^|[^A-Za-z0-9_$])(?:test|it)\s*\(\s*(?:"([^"\n]{1,200})"|'([^'\n]{1,200})'|`([^`\n]{1,200})`)/g;

/** What the human is shown: few enough to read at once, short enough to fit the line they are read on. */
const MAX_TITLES = 4;
const MAX_TITLE_CHARS = 80;
const MAX_TITLE_FILE_BYTES = 1024 * 1024;

/**
 * What a locked test says it asserts, from its own test titles: display only. A title never becomes a path or a
 * command, so nothing here is checked against or run; a template title (`${…}`) reads as its literal text.
 */
export function testTitles(content: string): string[] {
  const out: string[] = [];
  for (const m of content.matchAll(TEST_TITLE)) {
    const title = safeLine(m[1] ?? m[2] ?? m[3] ?? "").slice(0, MAX_TITLE_CHARS);
    if (title) out.push(title);
    if (out.length === MAX_TITLES) break;
  }
  return out;
}

/** A locked test file on disk, read for its titles: unreadable, absent or huge gives no titles, never a failure. */
export function testTitlesOf(file: string): string[] {
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size > MAX_TITLE_FILE_BYTES) return [];
    return testTitles(fs.readFileSync(file, "utf8"));
  } catch {
    return [];
  }
}

/** A locked test as the human reads it: its path, and what it says it asserts when the file says. */
export function describeLockedTest(shown: string, titles: string[]): string {
  return titles.length ? `${shown} (${titles.map((t) => `"${t}"`).join(", ")})` : shown;
}
