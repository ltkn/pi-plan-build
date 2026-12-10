/**
 * The gate's checks on the change itself, no tool and no model needed: tests weakened in existing test files,
 * and hygiene on the lines the change adds. A secret is reported by file and line, never echoed.
 */
import { dependenciesIn, isDependencyManifest, isLockfile } from "./manifest.ts";
import { safeLine } from "./markdown.ts";
import { type Repo, changedLines, diffText, fileAt, shownPath } from "./workspace.ts";

export const TEST_FILE =
  /(^|\/)(tests?|__tests__|specs?)\/|(^|\/)test_[^/]*\.py$|[^/]*_test\.py$|[._-](test|spec)\.[cm]?[jt]sx?$|_test\.(go|py|rb|exs?)$/i;

/**
 * A JVM-style test class by its capital: `Audit`/`Commit` merely end in the letters "it", and a secret there is
 * production code, not a fixture — the case-insensitive rule above would have downgraded it to a note.
 */
const JVM_TEST_FILE = /[^/]*(?:Test|Tests|TestCase|IT|ITCase|Spec)\.(?:java|kt|kts|scala|cs|groovy|swift)$/;

export const isTestPath = (rel: string): boolean => TEST_FILE.test(rel) || JVM_TEST_FILE.test(rel);

const TEST_CASE =
  /@Test\b|@ParameterizedTest\b|@RepeatedTest\b|@TestFactory\b|^\s*(?:async\s+)?def\s+test_|#\[test\]|#\[(?:tokio::)?test\]|^func\s+Test\w*\s*\(|^\s*(?:it|test)(?:\.(?:each\([^)]*\)|skip|only|todo))?\s*\(/gm;
const SKIP = /@Disabled\b|@Ignore\b|\.skip\s*\(|\b(?:xit|xdescribe|xtest)\s*\(|pytest\.mark\.skip(?:if)?|@unittest\.skip|\bt\.Skip(?:Now|f)?\(|#\[ignore\]|\.todo\s*\(/g;
/** How many test cases a file declares, by the one rule the weakening check counts them with. */
export const countTestCases = (content: string): number => content.match(TEST_CASE)?.length ?? 0;

/** Whether a file skips or disables one of its own cases. */
export const hasSkippedCase = (content: string): boolean => (content.match(SKIP)?.length ?? 0) > 0;

/** How many assertions a file holds, by the same rule. */
export const countAssertions = (content: string): number => content.match(ASSERT)?.length ?? 0;

const ONLY = /\b(?:it|test|describe)\.only\s*\(|\bf(?:it|describe)\s*\(/g;
const ASSERT = /\bassert\w*\s*[(.\s]|\bexpect\s*\(|\.should\b|\bverify\s*\(|\bassertThat\s*\(/g;

/**
 * A statement that only brings another module in, where a line starts with one: its words name what the file can
 * use, they check nothing, so counting them as assertions would let an added import hide a removed assertion and
 * an unused one's deletion look like weakening. What follows the statement on the same line stays counted.
 */
const IMPORT_STATEMENT =
  /^[ \t]*(?:import\b(?!\s*\()[^;]*|export\b[^;]*\bfrom\b[^;]*|(?:const|let|var)\b[^=\n]*=\s*(?:await\s+)?(?:require|import)\s*\([^)\n]*\))\s*;?/;

const count = (s: string, re: RegExp) => (s.match(re) ?? []).length;

/** A line-counting rule over a source with its import statements gone. */
const countWithoutImports = (re: RegExp) => (source: string): number => count(source.split("\n").map((line) => line.replace(IMPORT_STATEMENT, "")).join("\n"), re);

/** Existing test files the change weakened: deleted, fewer test cases or assertions, new skip or focus markers. */
export function weakening(repo: Repo, base: string, current: string, files: string[]): string[] {
  const out: string[] = [];
  for (const f of files.filter(isTestPath)) {
    const before = fileAt(repo, base, f);
    if (before === undefined) continue;
    const shown = safeLine(shownPath(repo.name, f));
    const after = fileAt(repo, current, f);
    if (after === undefined) {
      out.push(`${shown}: deleted`);
      continue;
    }
    const pairs: [string, (source: string) => number, "fewer" | "more"][] = [
      ["test cases", (source) => count(source, TEST_CASE), "fewer"],
      ["assertions", countWithoutImports(ASSERT), "fewer"],
      ["skip markers", (source) => count(source, SKIP), "more"],
      ["focus markers (only)", (source) => count(source, ONLY), "more"],
    ];
    for (const [what, seen, bad] of pairs) {
      const [b, a] = [seen(before), seen(after)];
      if (bad === "fewer" ? a < b : a > b) out.push(`${shown}: ${b} → ${a} ${what}`);
    }
  }
  return out;
}

const SECRETS: { kind: string; re: RegExp }[] = [
  { kind: "a private key", re: /-----BEGIN (?:[A-Z]+ )*PRIVATE KEY-----/ },
  { kind: "an AWS access key id", re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/ },
  { kind: "a GitHub token", re: /\bgh[pousr]_[A-Za-z0-9]{36,}\b|\bgithub_pat_[A-Za-z0-9_]{60,}\b/ },
  { kind: "a Slack token", re: /\bxox[abposr]-[A-Za-z0-9-]{10,}\b/ },
];

const CONFLICT = /^(?:<{7}|>{7})(?: |$)/;

const DEBUG: { files: RegExp; re: RegExp }[] = [
  { files: /\.(?:[cm]?[jt]sx?|vue)$/, re: /\bconsole\.(?:log|debug)\s*\(|\bdebugger\b/ },
  { files: /\.(?:java|kt)$/, re: /\bSystem\.(?:out|err)\.print|\.printStackTrace\(\s*\)/ },
  { files: /\.py$/, re: /^\s*print\(|\bbreakpoint\(\)|\bpdb\.set_trace\(/ },
  { files: /\.rs$/, re: /\bdbg!\(/ },
];

export interface Hygiene {
  blocking: string[];
  notes: string[];
}

/** Hygiene on the change's added lines, and its dependency changes; a name the brief mentions is expected. */
export function hygiene(repo: Repo, base: string, current: string, files: string[], brief = ""): Hygiene {
  const result: Hygiene = { blocking: [], notes: [] };
  if (!files.length) return result;
  const lines = changedLines(diffText(repo, base, current, { unified: 0, paths: files }));
  for (const [file, { added }] of lines) {
    const shown = safeLine(shownPath(repo.name, file));
    const test = isTestPath(file);
    for (const { line, text } of added) {
      let secret = false;
      for (const s of SECRETS) {
        if (!s.re.test(text)) continue;
        secret = true;
        if (test) result.notes.push(`${shown}:${line}: ${s.kind} in a test file (a throwaway fixture?)`);
        else result.blocking.push(`${shown}:${line}: ${s.kind}. Remove it and keep secrets out of the code`);
      }
      if (CONFLICT.test(text)) result.blocking.push(`${shown}:${line}: a merge-conflict marker`);
      // A secret is reported by file and line only: never echo the line that carried it, even as a debug note.
      if (!secret && !test && DEBUG.some((d) => d.files.test(file) && d.re.test(text))) result.notes.push(`${shown}:${line}: a debug statement: ${safeLine(text).slice(0, 120)}`);
    }
  }
  const mentioned = (name: string) => brief.toLowerCase().includes(name.toLowerCase());
  for (const file of files) {
    const shown = safeLine(shownPath(repo.name, file));
    if (isLockfile(file)) {
      result.notes.push(`${shown}: the lockfile changed`);
      continue;
    }
    if (!isDependencyManifest(file)) continue;
    const before = new Set(dependenciesIn(file, fileAt(repo, base, file) ?? ""));
    const after = new Set(dependenciesIn(file, fileAt(repo, current, file) ?? ""));
    const added = [...after].filter((n) => !before.has(n));
    const removed = [...before].filter((n) => !after.has(n));
    const label = (n: string) => `${n}${mentioned(n) ? " (expected: the brief names it)" : ""}`;
    if (added.length) result.notes.push(`${shown}: dependency added: ${added.map(label).join(", ")}`);
    if (removed.length) result.notes.push(`${shown}: dependency removed: ${removed.map(label).join(", ")}`);
    if (!added.length && !removed.length) result.notes.push(`${shown}: changed (dependency versions or settings)`);
  }
  return result;
}
