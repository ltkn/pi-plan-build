/**
 * The test commands pb runs unattended. The model names a runner and test files; pb builds the argv from a
 * fixed template, so no flag, script path or shell text from the model can reach a runner. There is nothing to
 * validate at run time beyond the round trip stored in the lock: the command was never free-form text.
 */
import { isShownPath } from "./workspace.ts";

export const TEST_RUNNERS = [
  "node",
  "node-test",
  "npx-vitest",
  "npx-jest",
  "npx-tsc",
  "npm-test",
  "pytest",
  "go-test",
  "cargo-test",
  "mvn-test",
  "gradle-test",
] as const;

export type TestRunner = (typeof TEST_RUNNERS)[number];

export interface TestSpec {
  runner: TestRunner;
  /** repository-relative paths; pb places them into the template as data */
  files: string[];
}

export interface RenderedTestCommand {
  argv: string[];
  command: string;
}

const isString = (v: unknown): v is string => typeof v === "string";

export const isTestRunner = (v: unknown): v is TestRunner => isString(v) && (TEST_RUNNERS as readonly string[]).includes(v);

/** A file must be a lexical repository-relative path, never a flag, an absolute path or a sibling. */
const isTestFile = (v: unknown): v is string =>
  isShownPath(v) && !v.startsWith("..") && !v.startsWith("/") && !v.startsWith("-");

/** Suite runners cannot select files: the project's own test command runs the suite that contains them. */
const packageDirs = (files: string[]): string[] => [...new Set(files.map((f) => `./${f.includes("/") ? f.slice(0, f.lastIndexOf("/")) : ""}`))];

const TEMPLATES: Record<TestRunner, (files: string[]) => string[]> = {
  node: (f) => ["node", ...f],
  "node-test": (f) => ["node", "--test", ...f],
  "npx-vitest": (f) => ["npx", "vitest", "run", ...f],
  "npx-jest": (f) => ["npx", "jest", "--runInBand", ...f],
  "npx-tsc": () => ["npx", "tsc", "--noEmit"],
  "npm-test": () => ["npm", "test", "--silent"],
  pytest: (f) => ["pytest", "-q", ...f],
  "go-test": (f) => ["go", "test", ...packageDirs(f)],
  "cargo-test": () => ["cargo", "test", "-q"],
  "mvn-test": () => ["mvn", "-B", "-q", "test"],
  "gradle-test": () => ["gradle", "test", "-q"],
};

/** Display text only: argv is what pb runs, and it never passes through a shell. */
const shown = (word: string): string => (/^[A-Za-z0-9_./:@%=,-]+$/.test(word) ? word : `'${word.replace(/'/g, `'\\''`)}'`);

/** Decode a spec, or undefined for anything else. The result is the whole authority for a command. */
export function decodeTestSpec(raw: unknown): TestSpec | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const value = raw as { runner?: unknown; files?: unknown };
  if (!isTestRunner(value.runner) || !Array.isArray(value.files) || value.files.length < 1 || value.files.length > 64) return undefined;
  const files: string[] = [];
  for (const f of value.files) {
    if (!isTestFile(f)) return undefined;
    files.push(f);
  }
  return { runner: value.runner, files };
}

/** Render a validated spec to the exact argv pb will run and the text the human sees. */
export function renderTestCommand(spec: unknown): RenderedTestCommand | undefined {
  const decoded = decodeTestSpec(spec);
  if (!decoded) return undefined;
  const argv = TEMPLATES[decoded.runner](decoded.files);
  return { argv, command: argv.map(shown).join(" ") };
}

/**
 * One locked file at a time, with project config that can deselect it neutralised. A single command naming
 * many files does not prove they all ran (Node treats later names as argv; pytest can deselect via pytest.ini),
 * and a report is written by the test process itself, so neither can be the gate's proof. Exit status of a
 * command pb renders for exactly one file is.
 */
export function renderLockedFileCommand(spec: TestSpec, file: string): RenderedTestCommand | undefined {
  // `node <file>` executes that file and nothing else. Every other runner treats the file as a filter, so
  // project config can deselect it while the command still exits 0. New locks only accept `node`.
  if (spec.runner !== "node") return undefined;
  const decoded = decodeTestSpec({ ...spec, files: [file] });
  if (!decoded) return undefined;
  const argv = ["node", file];
  return { argv, command: argv.map(shown).join(" ") };
}
