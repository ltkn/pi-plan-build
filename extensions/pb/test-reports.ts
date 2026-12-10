/**
 * Test results read from the runner's own report instead of its console: JUnit XML (Surefire, Failsafe,
 * Gradle, pytest's --junitxml) and vitest's JSON reporter. The gate hands the builder each failing test's
 * name, assertion message and first stack frame in the project's code: one compact message, so one turn can
 * fix every failure. A runner pb can't read falls back to the console output.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { type CommandInput, argvCommand, commandText, shellCommand } from "./command.ts";
import { packageScript } from "./manifest.ts";
import { safeLine, scrubSecrets } from "./markdown.ts";
import { shellQuote } from "./shell-rules.ts";

export interface TestFailure {
  name: string;
  message: string;
  at?: string;
}

export type CaseStatus = "passed" | "failed" | "skipped";

/**
 * One test case as the runner reported it, with what the runner itself recorded about where it came from — never a
 * name the test chose for itself. That record is what proves a locked test ran (`casesOfLocked`, locked-tests.ts).
 */
export interface ReportedCase {
  name: string;
  status: CaseStatus;
  /** the class a JUnit-writing runner records (Surefire, Gradle: fully qualified, `$` for a nested class) */
  classname?: string;
  /** the file the runner loaded, repository-relative (node:test, pytest, vitest, Jest; cargo: the test target it ran) */
  file?: string;
  /**
   * the build module whose report folder held the case (`<module>/target/surefire-reports`, `<module>/build/
   * test-results`), repository-relative, "" for the root: two modules can hold classes of the same name
   */
  module?: string;
}

export interface TestReport {
  passed: string[];
  failures: TestFailure[];
  cases: ReportedCase[];
}

/** A path with its links resolved where it exists: a runner may record `/var/…` for a root pb knows as `/private/var/…`. */
const real = (p: string): string => {
  try {
    return fs.realpathSync(p);
  } catch {
    return p;
  }
};

/** A path the runner recorded, as a repository-relative path, or undefined when it lies outside the repository. */
const relativeTo = (root: string, recorded: string): string | undefined => {
  const plain = recorded.replace(/^file:\/\//, "").replace(/\\/g, "/");
  const rel = path.relative(real(root), real(path.resolve(root, plain))).split(path.sep).join("/");
  return rel && !rel.startsWith("..") && !path.isAbsolute(rel) ? rel : undefined;
};

/** A parsed report can show failures even when the runner exits 0 (e.g. maven.test.failure.ignore). */
export const testsFailed = (result: { ok: boolean }, failures?: readonly unknown[]): boolean => !result.ok || (failures?.length ?? 0) > 0;

/** Node errors that mean a file could not be loaded at all, wherever they arise: no run of it can ever pass. */
const LOAD_ERRORS = /\b(?:ERR_UNKNOWN_FILE_EXTENSION|ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING|ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX|ERR_INVALID_TYPESCRIPT_SYNTAX)\b/;

/**
 * Why `node <file>` never got to run the test, from its output, or undefined when it ran (and failed for what
 * it asserts). A failure to parse the test file itself, or TypeScript Node can't strip, is not "red": it can never
 * go green. A missing module or export is red on purpose: the code the test imports doesn't exist yet.
 */
export function cannotLoad(output: string, file: string): string | undefined {
  const lines = output.split("\n");
  const coded = lines.find((l) => LOAD_ERRORS.test(l));
  if (coded) return safeLine(coded).slice(0, 300);
  const at = lines.findIndex((l) => /^SyntaxError(?: \[\w+\])?: /.test(l));
  if (at < 0 || /does not provide an export named/.test(lines[at])) return undefined;
  // Node prints the failing source location first; a parse error has only Node's own frames below it.
  const location = new RegExp(`(?:^|/)${file.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}:\\d+$`);
  const inTestFile = lines.slice(0, at).some((l) => location.test(l.trim()));
  const frame = lines.slice(at + 1).find((l) => /^\s+at /.test(l));
  return inTestFile && (!frame || /\(node:internal\/|^\s+at node:internal\//.test(frame)) ? safeLine(lines[at]).slice(0, 300) : undefined;
}

/**
 * Which runner a test command runs, decided from the executable position alone: the basename of argv[0]
 * (or a shell segment's first word), package-manager script resolution recursed once, `node` only when
 * `--test` stands among its leading options. A keyword in a path or argument (`tests/vitest/…`,
 * `acceptance/vitest-compat.mjs`) decides nothing: guessing it put reporter flags on a plain `node <file>`
 * run, left no report, and turned a passing gate red forever. Unrecognised ⇒ undefined: the runner's exit
 * status decides, and no flags are injected into a command pb did not positively identify.
 */
export type TestRunner = "maven" | "gradle" | "vitest" | "jest" | "node-test" | "cargo" | "pytest";

const DIRECT_RUNNERS: Record<string, TestRunner> = { vitest: "vitest", jest: "jest", pytest: "pytest" };
const PACKAGE_MANAGERS = new Set(["npm", "pnpm", "yarn", "bun"]);

/** An executable's name: the last path part, a `.cmd`/`.ps1`/`.bat` suffix gone. */
const baseExe = (word: string): string => word.split("/").pop()?.replace(/\.(?:cmd|ps1|bat)$/i, "") ?? "";

const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;
/** A segment's words with its leading `VAR=value` assignments dropped. */
const withoutAssignments = (words: string[]): string[] => {
  let i = 0;
  while (i < words.length && ASSIGNMENT.test(words[i])) i++;
  return words.slice(i);
};

/** Where each shell segment stands, split on `&&`/`||`/`;`/`|` outside quotes; `dynamic` when the shell would substitute or read a heredoc, so no word in it can be trusted. */
const segmentRanges = (text: string): { ranges: [number, number][]; dynamic: boolean } => {
  const ranges: [number, number][] = [];
  let quote: "'" | '"' | undefined;
  let dynamic = false;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quote === "'") {
      if (c === "'") quote = undefined;
      continue;
    }
    if (quote === '"') {
      if (c === "\\") i++;
      else if (c === '"') quote = undefined;
      else if (c === "`" || (c === "$" && text[i + 1] === "(")) dynamic = true;
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      continue;
    }
    if (c === "\\") {
      i++;
      continue;
    }
    if (c === "`" || (c === "$" && text[i + 1] === "(") || (c === "<" && text[i + 1] === "<")) dynamic = true;
    const sep = c === "&" && text[i + 1] === "&" ? 2 : c === "|" && text[i + 1] === "|" ? 2 : c === ";" || c === "|" || c === "\n" ? 1 : c === "&" && text[i + 1] !== ">" && text[i - 1] !== ">" ? 1 : 0;
    if (sep) {
      ranges.push([start, i]);
      i += sep - 1;
      start = i + 1;
    }
  }
  ranges.push([start, text.length]);
  return { ranges, dynamic: dynamic || quote !== undefined };
};

/** A shell segment's words, quotes removed and redirects with their targets dropped. */
const wordsOf = (segment: string): string[] => {
  const out: string[] = [];
  let word = "";
  let has = false;
  let quote: "'" | '"' | undefined;
  const flush = () => {
    if (has) out.push(word);
    word = "";
    has = false;
  };
  for (let i = 0; i < segment.length; i++) {
    const c = segment[i];
    if (quote === "'") {
      if (c === "'") quote = undefined;
      else {
        word += c;
        has = true;
      }
      continue;
    }
    if (c === "\\" && i + 1 < segment.length) {
      word += segment[++i];
      has = true;
      continue;
    }
    if (quote === '"') {
      if (c === '"') quote = undefined;
      else {
        word += c;
        has = true;
      }
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      has = true;
      continue;
    }
    if (/\s/.test(c)) flush();
    else {
      word += c;
      has = true;
    }
  }
  flush();
  const kept: string[] = [];
  for (let i = 0; i < out.length; i++) {
    const w = out[i];
    if (w === "&") break;
    if (/^\d*>&\d+$/.test(w)) continue;
    if (/^(\d*)(>>?|<)(.+)$/.test(w)) continue;
    if (/^(\d*)(>>?|<)$/.test(w)) {
      i++; // the redirect's target word goes with it
      continue;
    }
    kept.push(w);
  }
  return kept;
};

/** The subcommand a package-manager invocation names, skipping its leading flags: `npm --silent run test:unit` → "run" at its place. */
const pmSubcommand = (words: string[]): { sub?: string; after: string[] } => {
  const args = words.slice(1);
  let i = 0;
  while (args[i]?.startsWith("-") && args[i] !== "--") i++;
  return { sub: args[i], after: args.slice(i + 1) };
};

interface WordsHit {
  runner: TestRunner;
  /** the runner sits inside a package script: reporter flags travel after a `--` the manager forwards */
  viaScript: boolean;
}

interface ShellHit extends WordsHit {
  /** where in the command text the runner's segment ends: flags splice there, never appended blind to the whole command */
  insertAt: number;
  /** the runner's segment is the command's last: a package script's forwarded flags land on it */
  last: boolean;
}

/** The runner one word list runs, from its executable word; a package script resolves (recursively, shallowly) to the runner of its own text. */
const hitOfWords = (rawWords: string[], scriptRoot: string, depth: number): WordsHit | undefined => {
  const words = withoutAssignments(rawWords);
  if (!words.length || words[0].includes("$")) return undefined;
  const exe = baseExe(words[0]);
  const direct: WordsHit | undefined = DIRECT_RUNNERS[exe] ? { runner: DIRECT_RUNNERS[exe], viaScript: false } : undefined;
  if (direct) return direct;
  const binRunner = (word: string): TestRunner | undefined => (word.includes("$") ? undefined : DIRECT_RUNNERS[baseExe(word).split("@")[0]]);
  switch (exe) {
    case "node": {
      // `--test` counts only among the leading options: after the file it is the script's own argv.
      for (const w of words.slice(1)) {
        if (w === "--" || !w.startsWith("-")) break;
        if (w === "--test") return { runner: "node-test", viaScript: false };
      }
      return undefined;
    }
    case "cargo": {
      let i = 1;
      if (words[i]?.startsWith("+")) i++; // cargo +nightly test
      while (words[i]?.startsWith("-")) i++;
      if (words[i] !== "test") return undefined;
      // `-q` prints no case names, so a quiet cargo reports nothing pb could attribute.
      return words.slice(1).some((w) => w === "-q" || w === "--quiet") ? undefined : { runner: "cargo", viaScript: false };
    }
    case "mvn":
    case "mvnw":
      return words.slice(1).some((w) => w === "test" || w.endsWith(":test")) ? { runner: "maven", viaScript: false } : undefined;
    case "gradle":
    case "gradlew":
      return words.slice(1).some((w) => w === "test" || w.endsWith(":test") || w.replace(/^:/, "") === "test") ? { runner: "gradle", viaScript: false } : undefined;
    case "python":
    case "python3":
      return words[1] === "-m" && words[2] === "pytest" ? { runner: "pytest", viaScript: false } : undefined;
    case "uv":
      return words[1] === "run" && words.length > 2 ? hitOfWords(words.slice(2), scriptRoot, depth) : undefined;
    case "npx":
    case "bunx": {
      const bin = words.slice(1).find((w) => !w.startsWith("-"));
      const runner = bin ? binRunner(bin) : undefined;
      return runner ? { runner, viaScript: false } : undefined;
    }
  }
  if (!PACKAGE_MANAGERS.has(exe)) return undefined;
  const { sub, after } = pmSubcommand(words);
  if (!sub || sub.includes("$")) return undefined;
  const script = (name: string | undefined): WordsHit | undefined => {
    if (!name || name.includes("$") || name.startsWith("-") || depth >= 3) return undefined;
    const text = packageScript(scriptRoot, name);
    const hit = text === undefined ? undefined : hitOfShell(text, scriptRoot, depth + 1);
    // The manager forwards appended flags to the script's tail, so they reach the runner only when the runner ends the script.
    return hit?.last ? { runner: hit.runner, viaScript: true } : undefined;
  };
  const binary = (from: string[]): WordsHit | undefined => {
    const bin = from.find((w) => !w.startsWith("-"));
    const runner = bin ? binRunner(bin) : undefined;
    return runner ? { runner, viaScript: false } : undefined;
  };
  switch (exe) {
    case "npm":
    case "pnpm":
      if (sub === "test") return script("test");
      if (sub === "run") return script(after.find((w) => !w.startsWith("-")));
      if (sub === "exec" || (exe === "pnpm" && sub === "dlx")) return binary(after);
      return undefined;
    case "yarn":
      if (sub === "test") return script("test");
      if (sub === "run") return script(after.find((w) => !w.startsWith("-")));
      return binary([sub, ...after]);
    case "bun":
      if (sub === "run") return script(after.find((w) => !w.startsWith("-")));
      if (sub === "x") return binary(after);
      return undefined; // bare `bun test` is bun's own runner, which leaves no report pb reads
  }
  return undefined;
};

/** The runner a shell command runs: exactly one segment may resolve to one (a leading literal `cd <dir> &&` moves the script lookup, nothing else is peeled). */
const hitOfShell = (text: string, root: string, depth: number): ShellHit | undefined => {
  const { ranges, dynamic } = segmentRanges(text);
  if (dynamic) return undefined;
  const segments = ranges.map(([start, end]) => ({ start, end, words: wordsOf(text.slice(start, end)) }));
  let scriptRoot = root;
  let from = 0;
  const first = segments[0] ? withoutAssignments(segments[0].words) : [];
  if (first[0] === "cd") {
    const dir = first[1];
    if (segments.length < 2 || first.length !== 2 || !dir || dir.includes("$") || dir.startsWith("~") || dir === "-" || /[*?[!]/.test(dir)) return undefined;
    scriptRoot = path.resolve(root, dir);
    from = 1;
  }
  const hits: { seg: (typeof segments)[number]; hit: WordsHit }[] = [];
  for (const seg of segments.slice(from)) {
    if (!withoutAssignments(seg.words).length) continue;
    const hit = hitOfWords(seg.words, scriptRoot, depth);
    if (hit) hits.push({ seg, hit });
  }
  if (hits.length !== 1) return undefined;
  const { seg, hit } = hits[0];
  return { runner: hit.runner, viaScript: hit.viaScript, insertAt: seg.end, last: seg === segments[segments.length - 1] };
};

export interface RunnerHit {
  runner?: TestRunner;
  /** no runner recognised, and the command is not a plain `node <file>` either: it runs exit-code-only, which the gate logs once rather than asking about */
  unrecognised: boolean;
  viaScript?: boolean;
  /** shell only: the offset where reporter flags splice in */
  insertAt?: number;
}

/** The one runner decision every caller shares: the gate's report expectation and flag injection, the lock's classification, the script hash. */
export function runnerHitOf(command: CommandInput, root: string): RunnerHit {
  if ("argv" in command) {
    const hit = hitOfWords(command.argv, root, 0);
    return hit ? { runner: hit.runner, viaScript: hit.viaScript, unrecognised: false } : { unrecognised: baseExe(command.argv[0] ?? "") !== "node" };
  }
  const hit = hitOfShell(command.shell, root, 0);
  if (hit) return { runner: hit.runner, viaScript: hit.viaScript, insertAt: hit.insertAt, unrecognised: false };
  const { ranges } = segmentRanges(command.shell);
  const plainNode = ranges.some(([start, end]) => baseExe(withoutAssignments(wordsOf(command.shell.slice(start, end)))[0] ?? "") === "node");
  return { unrecognised: !plainNode };
}

export const runnerOf = (command: CommandInput, root: string): TestRunner | undefined => runnerHitOf(command, root).runner;

/** For these runners pb reads a report (a private file, the runner's report folders, or cargo's own lines): none means the tests never ran. */
export const expectsReport = (command: CommandInput, root: string): boolean => runnerOf(command, root) !== undefined;

/** The package script a command runs (`npm test` → "test", `pnpm run test:unit` → "test:unit"), when the command is that shape at all. */
export function testScriptName(command: string): string | undefined {
  const { ranges, dynamic } = segmentRanges(command);
  if (dynamic) return undefined;
  for (const [start, end] of ranges) {
    const words = withoutAssignments(wordsOf(command.slice(start, end)));
    if (!words.length || words[0] === "cd") continue;
    const exe = baseExe(words[0]);
    if (!PACKAGE_MANAGERS.has(exe)) return undefined;
    const { sub, after } = pmSubcommand(words);
    if (exe === "bun") return sub === "run" ? after.find((w) => !w.startsWith("-") && !w.includes("$")) : undefined;
    if (sub === "test") return "test";
    if (sub === "run") return after.find((w) => !w.startsWith("-") && !w.includes("$"));
    return undefined;
  }
  return undefined;
}

const ENTITIES: Record<string, string> = { lt: "<", gt: ">", amp: "&", quot: '"', apos: "'" };
const decode = (s: string) =>
  s.replace(/&(lt|gt|amp|quot|apos|#\d+|#x[0-9a-f]+);/gi, (m, e: string) => {
    if (e[0] !== "#") return ENTITIES[e.toLowerCase()] ?? m;
    const point = e[1] === "x" || e[1] === "X" ? Number.parseInt(e.slice(2), 16) : Number.parseInt(e.slice(1), 10);
    return Number.isInteger(point) && point >= 0 && point <= 0x10ffff && !(point >= 0xd800 && point <= 0xdfff) ? String.fromCodePoint(point) : m;
  });
const attributes = (s: string) => Object.fromEntries([...s.matchAll(/([\w:-]+)="([^"]*)"/g)].map((m) => [m[1], decode(m[2])]));

/** Stack frames of test frameworks and runtimes: never the place a failure is in the project's code. */
const FRAMEWORK_FRAME = /\bat (?:java\.|javax\.|jdk\.|sun\.|org\.junit|org\.opentest4j|org\.assertj|org\.hamcrest|org\.mockito|org\.springframework|org\.apache|kotlin\.|scala\.|worker\.org\.gradle|org\.gradle)/;

const firstLine = (s: string) => s.split("\n").map((l) => l.trim()).find(Boolean) ?? "";

/**
 * A JUnit XML report: every testcase, with a failure or error as its message and first project frame, and the class
 * and file the runner recorded for it. Surefire and Gradle record the class; node:test and pytest (`xunit1`) the file.
 */
export function parseJUnitXml(xml: string, root: string): TestReport {
  const report: TestReport = { passed: [], failures: [], cases: [] };
  for (const m of xml.matchAll(/<testcase\b([^>]*?)(?:\/>|>([\s\S]*?)<\/testcase>)/g)) {
    const a = attributes(m[1]);
    const name = [a.classname, a.name].filter(Boolean).join(".");
    const recorded = { ...(a.classname ? { classname: a.classname } : {}), ...(a.file && relativeTo(root, a.file) ? { file: relativeTo(root, a.file) } : {}) };
    const body = m[2] ?? "";
    if (/<skipped\b/.test(body)) {
      report.cases.push({ name: a.name ?? "", status: "skipped", ...recorded });
      continue;
    }
    const failure = body.match(/<(failure|error)\b([^>]*?)(?:\/>|>([\s\S]*?)<\/\1>)/);
    if (!failure) {
      report.passed.push(name);
      report.cases.push({ name: a.name ?? "", status: "passed", ...recorded });
      continue;
    }
    const fa = attributes(failure[2]);
    const text = decode(failure[3] ?? "");
    const frame = text.split("\n").find((l) => /^\s*at\s/.test(l) && !FRAMEWORK_FRAME.test(l));
    report.failures.push({ name, message: firstLine(fa.message ?? "") || firstLine(text) || fa.type || failure[1], ...(frame ? { at: frame.trim().replace(/^at\s+/, "") } : {}) });
    report.cases.push({ name: a.name ?? "", status: "failed", ...recorded });
  }
  return report;
}

/** vitest's JSON reporter output, which follows Jest's `--json` shape: Jest's report reads the same way. */
export function parseVitestJson(json: string, root: string): TestReport {
  const report: TestReport = { passed: [], failures: [], cases: [] };
  let data: unknown;
  try {
    data = JSON.parse(json);
  } catch {
    return report;
  }
  const files = (data as { testResults?: unknown }).testResults;
  if (!Array.isArray(files)) return report;
  for (const file of files) {
    // `name` is the path the runner actually loaded: unlike the test title, the model cannot forge it by
    // naming a test after a locked file.
    const loaded = typeof (file as { name?: unknown }).name === "string" ? relativeTo(root, (file as { name: string }).name) : undefined;
    const results = (file as { assertionResults?: unknown }).assertionResults;
    if (!Array.isArray(results)) continue;
    for (const r of results as { fullName?: string; title?: string; status?: string; failureMessages?: string[] }[]) {
      const name = r.fullName ?? r.title ?? "";
      const recorded = loaded ? { file: loaded } : {};
      if (r.status === "passed") {
        report.passed.push(name);
        report.cases.push({ name, status: "passed", ...recorded });
      } else if (r.status === "failed") {
        const text = (r.failureMessages ?? []).join("\n");
        const frame = text.split("\n").find((l) => l.includes(root) && !l.includes("node_modules"));
        report.failures.push({ name, message: firstLine(text), ...(frame ? { at: frame.trim().replace(/^at\s+/, "").split(`${root}${path.sep}`).join("") } : {}) });
        report.cases.push({ name, status: "failed", ...recorded });
      } else report.cases.push({ name, status: "skipped", ...recorded });
    }
  }
  return report;
}

/**
 * `cargo test`'s own output, which stable Rust writes instead of a report file: each test binary is announced by a
 * `Running <target> (…)` line, then one `test <name> ... ok|FAILED|ignored` line per case. A binary's cases count
 * only when they add up to its own `running N tests` and `test result:` lines, and nothing after its list (the
 * captured output a failing test printed under `failures:`) is read as a case: a test that prints
 * `test x ... ok` cannot add a case. `-q` prints no names, so it reports nothing.
 */
export function parseCargoTest(output: string): TestReport {
  // Colour (`CARGO_TERM_COLOR=always`, a `.cargo/config`) prefixes its lines with escapes the anchored
  // patterns below would never match, leaving a passing suite with no attribution at all.
  output = output.replace(/\u001b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\([A-Za-z])/g, "");
  const report: TestReport = { passed: [], failures: [], cases: [] };
  let target: string | undefined;
  let expected: number | undefined;
  let listing = false;
  let batch: ReportedCase[] = [];
  const messages = new Map<string, { message: string; at?: string }>();
  let failing: string | undefined;
  for (const line of output.split(/\r?\n/)) {
    const running = /^\s*Running (?:unittests )?(\S+) \(/.exec(line);
    if (running || /^\s*Doc-tests /.test(line)) {
      target = running?.[1];
      expected = undefined;
      listing = false;
      batch = [];
      continue;
    }
    const count = /^running (\d+) tests?$/.exec(line);
    if (count) {
      expected = Number(count[1]);
      listing = true;
      continue;
    }
    if (listing) {
      const item = /^test (\S+) \.\.\. (ok|FAILED|ignored)(?:, .*)?$/.exec(line);
      if (item) {
        batch.push({ name: item[1], status: item[2] === "ok" ? "passed" : item[2] === "FAILED" ? "failed" : "skipped", ...(target ? { file: target } : {}) });
        continue;
      }
      if (line === "failures:" || line === "successes:" || line.startsWith("test result:")) listing = false;
    }
    const header = /^---- (\S+) stdout ----$/.exec(line);
    if (header) {
      failing = header[1];
      continue;
    }
    const panic = failing ? /panicked at ([^:]+:\d+:\d+):$/.exec(line) : null;
    if (panic && failing) messages.set(failing, { message: "", at: panic[1] });
    else if (failing && messages.get(failing)?.message === "" && line.trim()) messages.get(failing)!.message = line.trim();
    // A failing test's captured output is printed under its `---- name stdout ----` header: nothing there is a
    // result line, whatever it says. The block ends at the next header or at the `failures:` list of names.
    if (failing && (line === "failures:" || /^---- \S+ std(?:out|err) ----$/.test(line))) failing = line === "failures:" ? undefined : failing;
    const result = failing ? null : /^test result: \w+\. (\d+) passed; (\d+) failed; (\d+) ignored/.exec(line);
    if (result) {
      const total = Number(result[1]) + Number(result[2]) + Number(result[3]);
      if (expected === total && batch.length === total) {
        for (const c of batch) {
          report.cases.push(c);
          if (c.status === "passed") report.passed.push(c.name);
          if (c.status === "failed") report.failures.push({ name: c.name, message: messages.get(c.name)?.message || "failed", ...(messages.get(c.name)?.at ? { at: messages.get(c.name)!.at } : {}) });
        }
      }
      batch = [];
      expected = undefined;
      failing = undefined;
    }
  }
  return report;
}

export const mergeReports = (reports: TestReport[]): TestReport => ({ passed: reports.flatMap((r) => r.passed), failures: reports.flatMap((r) => r.failures), cases: reports.flatMap((r) => r.cases) });

/** Where JUnit-writing build tools put their reports, below a repository root (bounded depth). */
const REPORT_DIRS = new Set(["surefire-reports", "failsafe-reports", "test-results"]);
const SKIP_DIRS = new Set(["node_modules", ".git", ".pi", "src"]);

function junitFilesSince(root: string, sinceMs: number, depth = 5): string[] {
  const out: string[] = [];
  const walk = (dir: string, left: number, inReports: boolean) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (SKIP_DIRS.has(e.name) || left <= 0) continue;
        walk(p, left - 1, inReports || REPORT_DIRS.has(e.name));
      } else if (inReports && e.isFile() && e.name.endsWith(".xml")) {
        try {
          if (fs.statSync(p).mtimeMs >= sinceMs) out.push(p);
        } catch {
          // gone meanwhile
        }
      }
    }
  };
  walk(root, depth, false);
  return out.slice(0, 500);
}

const readCapped = (file: string) => {
  try {
    const stat = fs.statSync(file);
    return stat.isFile() && stat.size <= 20 * 1024 * 1024 ? fs.readFileSync(file, "utf8") : "";
  } catch {
    return "";
  }
};

/** The build module a JUnit report file belongs to: the folder holding its `target/` or `build/` output. */
export function moduleOfReport(root: string, file: string): string | undefined {
  const rel = relativeTo(root, file);
  const at = rel ? /(?:^|\/)(?:target\/(?:surefire|failsafe)-reports|build\/test-results)\//.exec(rel) : null;
  return rel && at ? rel.slice(0, at.index).replace(/\/$/, "") : undefined;
}

const inModule = (report: TestReport, module: string | undefined): TestReport => (module === undefined ? report : { ...report, cases: report.cases.map((c) => ({ ...c, module })) });

/**
 * A test command set up to leave a report pb can read: vitest and pytest get a reporter flag pointing at a
 * private file; JUnit-writing build tools (Maven, Gradle) are read from their report folders afterwards.
 */
export function withReport(command: CommandInput, root: string, reportDir?: string): { command: CommandInput; read: (sinceMs: number, output: string) => TestReport | undefined; cleanup: () => void; runner?: TestRunner; unrecognised: boolean } {
  const dir = fs.mkdtempSync(path.join(reportDir ?? os.tmpdir(), "pb-report-"));
  const file = path.join(dir, "report");
  const cleanup = () => fs.rmSync(dir, { recursive: true, force: true });
  const text = commandText(command);
  const hit = runnerHitOf(command, root);
  const { runner, unrecognised } = hit;
  /** Reporter flags as argv data, spliced at the runner segment's end: a package-manager form takes them after the `--` it forwards, a direct runner takes them plain. */
  const withFlags = (flags: string[]): CommandInput => {
    if ("argv" in command) return argvCommand(text, [...command.argv, ...(hit.viaScript ? ["--"] : []), ...flags]);
    const at = hit.insertAt ?? text.length;
    return shellCommand(`${text.slice(0, at)}${hit.viaScript ? " -- " : " "}${flags.map(shellQuote).join(" ")}${text.slice(at)}`);
  };
  if (runner === "vitest") {
    const wrapped = withFlags(["--reporter=default", "--reporter=json", `--outputFile.json=${file}.json`]);
    return { command: wrapped, read: () => (fs.existsSync(`${file}.json`) ? parseVitestJson(readCapped(`${file}.json`), root) : undefined), cleanup, runner, unrecognised };
  }
  if (runner === "pytest") {
    // `xunit1` is the JUnit family in which pytest records each case's file, which is what attributes it.
    return { command: withFlags([`--junitxml=${file}.xml`, "-o", "junit_family=xunit1"]), read: () => (fs.existsSync(`${file}.xml`) ? parseJUnitXml(readCapped(`${file}.xml`), root) : undefined), cleanup, runner, unrecognised };
  }
  if (runner === "cargo") return { command, read: (_sinceMs, output) => parseCargoTest(output), cleanup, runner, unrecognised };
  if (runner === "jest") {
    const wrapped = withFlags(["--json", `--outputFile=${file}.json`]);
    return { command: wrapped, read: () => (fs.existsSync(`${file}.json`) ? parseVitestJson(readCapped(`${file}.json`), root) : undefined), cleanup, runner, unrecognised };
  }
  if (runner === "node-test") {
    // Node reads reporter flags only before the files it runs, which a package script has already named: they go
    // in through NODE_OPTIONS, which reaches `node --test` however the script is written, and plain `node` ignores.
    const options = [process.env.NODE_OPTIONS, "--test-reporter=spec", "--test-reporter-destination=stdout", "--test-reporter=junit", `--test-reporter-destination=${file}.xml`].filter(Boolean).join(" ");
    const env = { NODE_OPTIONS: options };
    const wrapped = "argv" in command ? argvCommand(command.display, command.argv, { ...command.env, ...env }) : shellCommand(command.shell, { ...command.env, ...env });
    return { command: wrapped, read: () => (fs.existsSync(`${file}.xml`) ? parseJUnitXml(readCapped(`${file}.xml`), root) : undefined), cleanup, runner, unrecognised };
  }
  // Maven and Gradle leave their reports in their own folders; an unrecognised command is read the same
  // way if it happens to leave JUnit XML there, and its exit status decides either way.
  return {
    command,
    read: (sinceMs) => {
      const files = junitFilesSince(root, sinceMs);
      return files.length ? mergeReports(files.map((f) => inModule(parseJUnitXml(readCapped(f), root), moduleOfReport(root, f)))) : undefined;
    },
    cleanup,
    runner,
    unrecognised,
  };
}

/** Failures as the builder reads them: one line each, capped. */
export function failureLines(failures: TestFailure[], limit = 30): string[] {
  const lines = failures.slice(0, limit).map((f) => {
    const name = scrubSecrets(safeLine(f.name)).slice(0, 200);
    const message = scrubSecrets(safeLine(f.message)).slice(0, 300);
    const at = f.at ? ` (at ${scrubSecrets(safeLine(f.at)).slice(0, 200)})` : "";
    return `  - ${name}: ${message}${at}`;
  });
  return failures.length > limit ? [...lines, `  - … and ${failures.length - limit} more`] : lines;
}
