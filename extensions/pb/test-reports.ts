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

const usesVitest = (command: CommandInput, root: string): boolean => {
  const text = commandText(command);
  const argv = "argv" in command ? command.argv.join(" ") : "";
  return /\bvitest\b/.test(`${text} ${argv}`) || (/^npm (?:run )?test\b/.test(text.trim()) && /\bvitest\b/.test(packageScript(root, "test") ?? ""));
};

/** The command as it really runs: a package script's own text where the command is `npm test`. */
const effectiveText = (command: CommandInput, root: string): string => {
  const text = commandText(command);
  return /^npm (?:run )?test\b/.test(text.trim()) ? `${text} ${packageScript(root, "test") ?? ""}` : text;
};

const usesJest = (command: CommandInput, root: string): boolean => /\bjest\b/.test(effectiveText(command, root));

/** Node's own runner, `node --test`, directly or through the package's test script. */
const usesNodeTest = (command: CommandInput, root: string): boolean => /\bnode\b[^&|;]*\s--test\b/.test(effectiveText(command, root));

/** `cargo test` with its case names printed: `-q` prints none, so it reports nothing pb could attribute. */
const usesCargoTest = (command: CommandInput): boolean => {
  const text = commandText(command);
  return /\bcargo\s+(?:\+\S+\s+)?test\b/.test(text) && !/\s(?:-q|--quiet)(?=\s|$)/.test(text);
};

/** For these runners pb reads a report (a private file, the runner's report folders, or cargo's own lines): none means the tests never ran. */
export const expectsReport = (command: CommandInput, root: string): boolean => {
  const text = commandText(command);
  return usesVitest(command, root) || usesJest(command, root) || usesNodeTest(command, root) || usesCargoTest(command) || /\bpytest\b/.test(text) || (/\b(?:mvn|mvnw|gradle|gradlew)\b/.test(text) && /\btest\b/.test(text));
};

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
export function withReport(command: CommandInput, root: string, reportDir?: string): { command: CommandInput; read: (sinceMs: number, output: string) => TestReport | undefined; cleanup: () => void } {
  const dir = fs.mkdtempSync(path.join(reportDir ?? os.tmpdir(), "pb-report-"));
  const file = path.join(dir, "report");
  const cleanup = () => fs.rmSync(dir, { recursive: true, force: true });
  const text = commandText(command);
  const argv = "argv" in command ? command.argv : undefined;
  /** Append reporter flags as data for argv, as one quoted suffix for a project's own shell command. */
  const withFlags = (flags: string[], separate: boolean): CommandInput => {
    if (!argv) return shellCommand(`${text}${separate ? " --" : ""} ${flags.map(shellQuote).join(" ")}`);
    return argvCommand(text, [...argv, ...(separate ? ["--"] : []), ...flags]);
  };
  if (usesVitest(command, root)) {
    const flags = ["--reporter=default", "--reporter=json", `--outputFile.json=${file}.json`];
    // A package script needs `--` before the runner's flags; a direct runner does not.
    const wrapped = withFlags(flags, !/\bvitest\b/.test(text));
    return { command: wrapped, read: () => (fs.existsSync(`${file}.json`) ? parseVitestJson(readCapped(`${file}.json`), root) : undefined), cleanup };
  }
  if (/\bpytest\b/.test(text)) {
    // `xunit1` is the JUnit family in which pytest records each case's file, which is what attributes it.
    return { command: withFlags([`--junitxml=${file}.xml`, "-o", "junit_family=xunit1"], false), read: () => (fs.existsSync(`${file}.xml`) ? parseJUnitXml(readCapped(`${file}.xml`), root) : undefined), cleanup };
  }
  if (usesCargoTest(command)) return { command, read: (_sinceMs, output) => parseCargoTest(output), cleanup };
  if (usesJest(command, root)) {
    const wrapped = withFlags(["--json", `--outputFile=${file}.json`], !/\bjest\b/.test(text));
    return { command: wrapped, read: () => (fs.existsSync(`${file}.json`) ? parseVitestJson(readCapped(`${file}.json`), root) : undefined), cleanup };
  }
  if (usesNodeTest(command, root)) {
    // Node reads reporter flags only before the files it runs, which a package script has already named: they go
    // in through NODE_OPTIONS, which reaches `node --test` however the script is written, and plain `node` ignores.
    const options = [process.env.NODE_OPTIONS, "--test-reporter=spec", "--test-reporter-destination=stdout", "--test-reporter=junit", `--test-reporter-destination=${file}.xml`].filter(Boolean).join(" ");
    const env = { NODE_OPTIONS: options };
    const wrapped = "argv" in command ? argvCommand(command.display, command.argv, { ...command.env, ...env }) : shellCommand(command.shell, { ...command.env, ...env });
    return { command: wrapped, read: () => (fs.existsSync(`${file}.xml`) ? parseJUnitXml(readCapped(`${file}.xml`), root) : undefined), cleanup };
  }
  return {
    command,
    read: (sinceMs) => {
      const files = junitFilesSince(root, sinceMs);
      return files.length ? mergeReports(files.map((f) => inModule(parseJUnitXml(readCapped(f), root), moduleOfReport(root, f)))) : undefined;
    },
    cleanup,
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
