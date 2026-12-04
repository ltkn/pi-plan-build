/**
 * Locked tests in the project's own framework: which form a locked test takes, the command pb renders to run it
 * at lock, and what in the project runner's report proves it ran at the gate. A locked test is native when the
 * repository's test command leaves a report pb reads and attributes cases by what the runner recorded (a class,
 * a loaded file, a cargo test target); otherwise it is a standalone `node <file>` script (test-spec.ts).
 *
 * The proof: the project's own suite, run by the gate, reports at least as many passed cases for the locked file
 * as the file declares (counted once, at lock, by `TEST_CASE`), and none failed or skipped. A deselected,
 * excluded, disabled or filtered case is missing or skipped, so the gate is red. Code under test runs in the same
 * process as the test, so a builder set on forging evidence could; that is AGENTS.md's known gap, as for `node`.
 */
import * as path from "node:path";
import { type CommandInput, argvCommand, commandText } from "./command.ts";
import { countTestCases, hasSkippedCase } from "./diff-checks.ts";
import { packageScript } from "./manifest.ts";
import { type ReportedCase, type TestFailure, type TestReport, failureLines } from "./test-reports.ts";
import { type Repo, tryGit } from "./workspace.ts";

export type NativeRunner = "maven" | "gradle" | "vitest" | "jest" | "node-test" | "cargo" | "pytest";
export const NATIVE_RUNNERS: readonly NativeRunner[] = ["maven", "gradle", "vitest", "jest", "node-test", "cargo", "pytest"];

/** What the lock records about a native locked test, beside its path and hash. */
export interface NativeLock {
  runner: NativeRunner;
  /** the cases the file declares, counted at lock: the report must show at least this many passed */
  cases: number;
  /** the JUnit class (`a.b.C`) or the cargo test target (`order_cancel`) the runner attributes cases to */
  target?: string;
}

/** A JVM class name and a cargo target: the only shapes a rendered command or an attribution accepts. */
export const JVM_CLASS = /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*$/;
export const CARGO_TARGET = /^[A-Za-z_][A-Za-z0-9_-]*$/;
/** A repository-relative path pb puts in an argv: plain characters, never an option. */
const PLAIN_PATH = /^(?!-)[A-Za-z0-9_@+./-]+$/;

const JUNIT_FILE = /(?:^|\/)src\/test\/(?:java|kotlin)\/(?:[^/]+\/)*((?:Test\w*|\w*(?:Test|Tests|TestCase)))\.(java|kt)$/;
const CARGO_FILE = /(?:^|\/)tests\/([A-Za-z_][A-Za-z0-9_-]*)\.rs$/;
const JS_TEST_FILE = /[._-](?:test|spec)\.[cm]?[jt]sx?$/;
const PYTEST_FILE = /(?:^|\/)(?:test_[^/]*|[^/]*_test)\.py$/;

/** The runner a repository's test command uses, when pb can prove a locked test from its report. */
export function nativeRunnerOf(testCommand: string | null, root: string): NativeRunner | undefined {
  if (!testCommand) return undefined;
  const text = /^npm (?:run )?test\b/.test(testCommand.trim()) ? `${testCommand} ${packageScript(root, "test") ?? ""}` : testCommand;
  if (/\b(?:mvn|mvnw)\b/.test(text) && /\btest\b/.test(text)) return "maven";
  if (/\b(?:gradle|gradlew)\b/.test(text) && /\btest\b/.test(text)) return "gradle";
  if (/\bvitest\b/.test(text)) return "vitest";
  if (/\bjest\b/.test(text)) return "jest";
  if (/\bnode\b[^&|;]*\s--test\b/.test(text)) return "node-test";
  if (/\bcargo\s+(?:\+\S+\s+)?test\b/.test(text) && !/\s(?:-q|--quiet)(?=\s|$)/.test(text)) return "cargo";
  if (/^\s*pytest\b/.test(text)) return "pytest";
  return undefined;
}

/** The globs a package's `node --test` script names, as written: Node runs only the files they match. */
const nodeTestGlobs = (root: string): string[] => {
  const script = packageScript(root, "test") ?? "";
  const after = /\bnode\b[^&|;]*?\s--test\b([^&|;]*)/.exec(script)?.[1] ?? "";
  return [...after.matchAll(/"([^"]+)"|'([^']+)'|(\S+)/g)].map((m) => m[1] ?? m[2] ?? m[3]).filter((w) => !w.startsWith("-"));
};

export type Classified = { kind: "node" } | { kind: "native"; lock: NativeLock } | { kind: "refused"; reason: string };

/**
 * Which form a new locked test takes. A file named like the project's own tests is native when its repository's
 * test command is one pb reads a report from and the runner would collect it; one it can't prove is refused with
 * what to write instead. Anything else is a standalone Node script.
 */
export function classifyLockedTest(o: { repo: Repo; rel: string; content: string; testCommand: string | null; isTestPath: boolean }): Classified {
  if (!o.isTestPath) return { kind: "node" };
  const instead = "write it as a standalone Node script instead, acceptance/<behaviour>.mjs";
  const runner = nativeRunnerOf(o.testCommand, o.repo.root);
  if (!runner) return { kind: "refused", reason: `named like the project's own tests, but its test command (${o.testCommand ?? "none detected"}) leaves no report pb can prove a test ran from: ${instead}` };
  if (!PLAIN_PATH.test(o.rel)) return { kind: "refused", reason: "a native locked test's path holds only letters, digits and _ @ + . / -" };
  const cases = countTestCases(o.content);
  if (!cases) return { kind: "refused", reason: "declares no test case pb can count (@Test, #[test], test(…), it(…), def test_…)" };
  if (hasSkippedCase(o.content)) return { kind: "refused", reason: "skips or disables one of its own cases: a locked case must run" };
  const refuse = (why: string): Classified => ({ kind: "refused", reason: `${why}; or ${instead}` });
  if (runner === "maven" || runner === "gradle") {
    const file = JUNIT_FILE.exec(o.rel);
    if (!file) return refuse(`${runner === "maven" ? "Maven" : "Gradle"} runs a test class under src/test/java or src/test/kotlin named *Test, *Tests, Test* or *TestCase (an *IT class runs only in the integration phase)`);
    const stem = file[1];
    if (!new RegExp(`\\bclass\\s+${stem}\\b`).test(o.content)) return refuse(`the file must declare the class ${stem}, which the runner reports its cases under`);
    const pkg = /^\s*package\s+([A-Za-z_][\w.]*)\s*;?\s*$/m.exec(o.content)?.[1];
    const target = pkg ? `${pkg}.${stem}` : stem;
    return JVM_CLASS.test(target) ? { kind: "native", lock: { runner, cases, target } } : refuse(`${target} is not a class name pb can attribute`);
  }
  if (runner === "cargo") {
    const file = CARGO_FILE.exec(o.rel);
    if (!file) return refuse("cargo runs an integration test as a file directly in a crate's tests/ folder, tests/<name>.rs");
    const target = file[1];
    // Cargo names a test target after its file alone: two crates' tests/<name>.rs read alike in its output.
    const listed = (tryGit(o.repo.root, ["ls-files", "--cached", "--others", "--exclude-standard", "-z"]) ?? "").split("\0");
    if (listed.some((f) => f !== o.rel && new RegExp(`(?:^|/)tests/${target}\\.rs$`).test(f))) return refuse(`another tests/${target}.rs exists in this repository, and cargo's output can't tell them apart: name it uniquely`);
    return { kind: "native", lock: { runner, cases, target } };
  }
  if (runner === "pytest") return PYTEST_FILE.test(o.rel) ? { kind: "native", lock: { runner, cases } } : refuse("pytest collects test_*.py or *_test.py");
  if (!JS_TEST_FILE.test(o.rel)) return refuse(`${runner} collects *.test.* and *.spec.* files`);
  if (runner === "node-test") {
    const globs = nodeTestGlobs(o.repo.root);
    if (!globs.some((g) => path.matchesGlob(o.rel, g))) return refuse(`the package's test script runs node --test on ${globs.length ? globs.join(", ") : "no file pattern pb can read"}, which doesn't match it`);
  }
  return { kind: "native", lock: { runner, cases } };
}

/**
 * The command that runs these native locked tests of one repository and runner at lock, rendered from validated
 * class names, targets and paths only — never model text — and run without a shell. The runner's own filter decides
 * what runs; what proves anything is still the report's attribution.
 */
export function redCheckCommand(runner: NativeRunner, tests: { rel: string; lock: NativeLock }[], testCommand: string): CommandInput | undefined {
  const targets = tests.map((t) => t.lock.target ?? "");
  const files = tests.map((t) => t.rel);
  if (["maven", "gradle", "cargo"].includes(runner) ? !targets.every((t) => (runner === "cargo" ? CARGO_TARGET : JVM_CLASS).test(t)) : !files.every((f) => PLAIN_PATH.test(f))) return undefined;
  const wrapper = (local: string, global: string) => (new RegExp(`(?:^|\\s)\\./${local}\\b`).test(testCommand) ? `./${local}` : global);
  const argv = (() => {
    switch (runner) {
      case "maven":
        return [wrapper("mvnw", "mvn"), "-B", "-q", "test", `-Dtest=${targets.join(",")}`, "-Dsurefire.failIfNoSpecifiedTests=false"];
      case "gradle":
        return [wrapper("gradlew", "gradle"), "test", "-q", ...targets.flatMap((t) => ["--tests", t])];
      case "cargo":
        return ["cargo", "test", "--no-fail-fast", ...targets.flatMap((t) => ["--test", t])];
      case "vitest":
        return ["npx", "vitest", "run", ...files];
      case "jest":
        return ["npx", "jest", ...files];
      case "node-test":
        return ["node", "--test", ...files];
      case "pytest":
        return ["pytest", "-q", ...files];
    }
  })();
  return argvCommand(argv.join(" "), argv);
}

/** The build module a JUnit test file belongs to: everything before its `src/test/` folder, "" at the root. */
const moduleOfTest = (rel: string): string => rel.slice(0, rel.indexOf("src/test/")).replace(/\/$/, "");

/**
 * The cases a runner's report attributes to one native locked test, by what the runner recorded. A JUnit class
 * counts only from its own module's reports: another module could hold a class of the same name.
 */
export function casesOfLocked(report: TestReport | undefined, rel: string, lock: NativeLock): ReportedCase[] {
  return (report?.cases ?? []).filter((c) =>
    lock.runner === "maven" || lock.runner === "gradle"
      ? (c.classname === lock.target || !!c.classname?.startsWith(`${lock.target}$`)) && c.module === moduleOfTest(rel)
      : lock.runner === "cargo"
        ? c.file === `tests/${lock.target}.rs`
        : c.file === rel,
  );
}

export interface LockedProof {
  /** every declared case passed, none failed or skipped */
  passed: boolean;
  /** why not, in the words the builder and the human read; absent when passed */
  problem?: string;
  failures: TestFailure[];
}

/**
 * Whether a report proves a native locked test passed. Cargo has no parameterized cases, so it must report exactly
 * what the file declares: a second test target of the same name would add cases and is refused, not counted.
 */
export function proveLocked(report: TestReport | undefined, rel: string, lock: NativeLock, label: string): LockedProof {
  const cases = casesOfLocked(report, rel, lock);
  const passed = cases.filter((c) => c.status === "passed").length;
  const failed = cases.filter((c) => c.status === "failed");
  const skipped = cases.filter((c) => c.status === "skipped");
  const failures = (report?.failures ?? []).filter((f) => failed.some((c) => f.name === c.name || f.name.endsWith(`.${c.name}`)));
  if (!report) return { passed: false, problem: `the project's test command left no report pb can read, so nothing proves ${label} ran`, failures };
  if (failed.length) return { passed: false, problem: `${failed.length} of its cases failed:\n${failureLines(failures.length ? failures : failed.map((c) => ({ name: c.name, message: "failed" }))).join("\n")}`, failures };
  if (skipped.length) return { passed: false, problem: `${skipped.length} of its cases were skipped (${skipped.map((c) => c.name).slice(0, 5).join(", ")}): a locked case must run`, failures };
  if (lock.runner === "cargo" ? passed !== lock.cases : passed < lock.cases)
    return { passed: false, problem: `the project's test command reported ${passed} passed case${passed === 1 ? "" : "s"} of the ${lock.cases} it declares${passed ? "" : ": it did not run it at all"} — a locked test must run whole in the project's own suite`, failures };
  return { passed: true, failures };
}

/** How the builder runs one native locked test the way pb does. */
export const nativeRunLine = (rel: string, lock: NativeLock, testCommand: string): string => commandText(redCheckCommand(lock.runner, [{ rel, lock }], testCommand) ?? { shell: testCommand });
