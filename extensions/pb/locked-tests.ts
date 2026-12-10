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
import { type CommandInput, argvCommand, commandText, shellCommand } from "./command.ts";
import { countTestCases, hasSkippedCase } from "./diff-checks.ts";
import { packageScript, readJsonManifest, readManifest } from "./manifest.ts";
import { type ReportedCase, type TestFailure, type TestReport, type TestRunner, failureLines, runnerOf, testScriptName } from "./test-reports.ts";
import { type Repo, tryGit } from "./workspace.ts";

/** The runner a native locked test is proven under: the one runner decision (`runnerOf`, test-reports.ts), named for the lock. */
export type NativeRunner = TestRunner;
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

/** The runner a repository's test command uses, when pb can prove a locked test from its report: the gate's own decision, so lock and gate can never disagree about which runner a suite is. */
export function nativeRunnerOf(testCommand: string | null, root: string): NativeRunner | undefined {
  return testCommand ? runnerOf(shellCommand(testCommand), root) : undefined;
}

/** The globs a `node --test` command names, as written (through the package script it resolves to): Node runs only the files they match. */
const nodeTestGlobs = (root: string, testCommand: string): string[] => {
  const name = testScriptName(testCommand);
  const script = name ? (packageScript(root, name) ?? "") : testCommand;
  const after = /\bnode\b[^&|;]*?\s--test\b([^&|;]*)/.exec(script)?.[1] ?? "";
  return [...after.matchAll(/"([^"]+)"|'([^']+)'|(\S+)/g)].map((m) => m[1] ?? m[2] ?? m[3]).filter((w) => !w.startsWith("-"));
};

/**
 * The runner-config inputs a suite's runner is decided by, beside its test script: the files and subtrees
 * that can deselect pre-existing tests without touching a test file (a vitest `exclude`, a surefire
 * `<excludes>`, pytest `addopts`, cargo `autotests`). Locked at lock like the script — an absent candidate
 * hashes as empty, so creating one mid-build is a change too — and settled by the human like the script.
 * Where a whole manifest would false-positive on a legitimate dependency edit, only the relevant subtree
 * or section is hashed; the extraction is textual and admits it can be evaded by indirection, which the
 * suite-count baseline (deferred) would close.
 */
export interface RunnerConfigInput {
  /** repository-relative path of the candidate file */
  rel: string;
  /** "file" whole file, a package.json key ("jest"/"vitest"), an ini section header, or a named extraction ("cargo-test", "maven-test", "vite-test") */
  part?: string;
  /** the text the hash holds: "" when the candidate is absent */
  text: string;
}

const CONFIG_EXTS = ["ts", "mts", "cts", "js", "mjs", "cjs", "json"] as const;

/** An ini-style section's lines, header to next header: pytest's config in pytest.ini, setup.cfg, pyproject.toml and tox.ini all read this way. */
const iniSection = (text: string, section: string): string => {
  const header = new RegExp(`^\\s*\\[${section.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\]\\s*(?:#.*|;.*)?$`);
  const lines: string[] = [];
  let inside = false;
  for (const line of text.split("\n")) {
    if (/^\s*\[/.test(line)) {
      if (inside) break;
      inside = header.test(line);
      continue;
    }
    if (inside) lines.push(line);
  }
  return lines.join("\n");
};

/** Cargo's test-target decisions: the `autotests`/`harness`/`test` keys of the package sections and every `[[test]]` block verbatim. */
const cargoTestText = (text: string): string => {
  const out: string[] = [];
  let section = "";
  for (const line of text.split("\n")) {
    const h = /^\s*\[{1,2}\s*([^\]]+?)\s*\]{1,2}\s*(?:#.*)?$/.exec(line);
    if (h) {
      section = h[1].trim();
      if (section === "test") out.push(line);
      continue;
    }
    if (section === "test") out.push(line);
    else if (["package", "workspace.package", "lib"].includes(section) && /^\s*(?:autotests|harness|test)\s*=/.test(line)) out.push(line);
  }
  return out.join("\n");
};

/** Maven's test decisions: the surefire/failsafe plugin blocks and the skip/failure-ignore properties, nothing about dependencies. */
const mavenTestText = (text: string): string => {
  const blocks = [...text.matchAll(/<plugin>[\s\S]*?<\/plugin>/g)].map((m) => m[0]).filter((b) => /maven-(?:surefire|failsafe)-plugin/.test(b));
  const props = [...text.matchAll(/<(maven\.test\.skip|skipTests|skipITs|testFailureIgnore|failIfNoTests)\s*>([^<]*)<\/\1>/g)].map((m) => `${m[1]}=${m[2]}`);
  return [...blocks, ...props].join("\n");
};

/** The `test: {…}` block of a vite.config, brace-balanced from its first `test:` key: the rest of the file is the dev server's business. */
const viteTestBlock = (text: string): string => {
  const start = /\btest\s*:\s*\{/.exec(text);
  if (!start) return "";
  let depth = 0;
  for (let i = start.index + start[0].length - 1; i < text.length; i++) {
    if (text[i] === "{") depth++;
    else if (text[i] === "}" && --depth === 0) return text.slice(start.index, i + 1);
  }
  return text.slice(start.index);
};

/** A package.json config key's JSON text, "" when the key (or manifest) is absent. */
const jsonKeyText = (root: string, rel: string, key: string): string => {
  const pkg = readJsonManifest(path.dirname(path.join(root, rel)), path.basename(rel)) as Record<string, unknown> | undefined;
  const value = pkg?.[key];
  return value === undefined ? "" : JSON.stringify(value);
};

/** The text of one runner-config input as it stands now: whole file, package.json subtree, or the section/block its `part` names. */
export function commandInputText(root: string, rel: string, part?: string): string {
  if (part === "jest" || part === "vitest") return jsonKeyText(root, rel, part);
  const text = readManifest(path.join(root, rel)) ?? "";
  if (!part || part === "file") return text;
  switch (part) {
    case "cargo-test":
      return cargoTestText(text);
    case "maven-test":
      return mavenTestText(text);
    case "vite-test":
      return viteTestBlock(text);
    default:
      return iniSection(text, part);
  }
}

/** Every file that could carry this runner's deselection config, locked whether it exists yet or not. Gradle has no subtree to hash, so its build file is hashed whole: a dependency edit there is one accept dialog, in exchange for no invisible filter. */
export function runnerConfigInputs(root: string, runner: TestRunner): RunnerConfigInput[] {
  const candidates: { rel: string; part?: string }[] = [];
  const add = (rel: string, part?: string) => candidates.push({ rel, part });
  switch (runner) {
    case "vitest":
      for (const e of CONFIG_EXTS) add(`vitest.config.${e}`, "file");
      for (const e of CONFIG_EXTS) if (e !== "json") add(`vite.config.${e}`, "vite-test");
      add("package.json", "vitest");
      break;
    case "jest":
      add("package.json", "jest");
      for (const e of CONFIG_EXTS) add(`jest.config.${e}`, "file");
      break;
    case "pytest":
      add("pytest.ini", "pytest");
      add("tox.ini", "pytest");
      add("setup.cfg", "tool:pytest");
      add("pyproject.toml", "tool.pytest.ini_options");
      break;
    case "cargo":
      add("Cargo.toml", "cargo-test");
      break;
    case "maven":
      add("pom.xml", "maven-test");
      break;
    case "gradle":
      add("build.gradle", "file");
      add("build.gradle.kts", "file");
      break;
    case "node-test":
      break; // the script hash already holds its globs
  }
  return candidates.map((c) => ({ ...c, text: commandInputText(root, c.rel, c.part) }));
}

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
    const globs = nodeTestGlobs(o.repo.root, o.testCommand ?? "");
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

/**
 * Why a locked test did not prove, as a routing decision: its cases failed (the builder's to fix), its cases
 * were skipped, or it did not run at all under a report pb can read (config, environment or report — the
 * human's, since the builder may not edit the locked test or the runner config that deselected it).
 */
export type ProofKind = "failed" | "skipped" | "not-run";

export interface LockedProof {
  /** every declared case passed, none failed or skipped */
  passed: boolean;
  /** why not, in the words the builder and the human read; absent when passed */
  problem?: string;
  /** the routing kind of the failure; absent when passed */
  kind?: ProofKind;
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
  if (!report) return { passed: false, kind: "not-run", problem: `the project's test command left no report pb can read, so nothing proves ${label} ran`, failures };
  if (failed.length) return { passed: false, kind: "failed", problem: `${failed.length} of its cases failed:\n${failureLines(failures.length ? failures : failed.map((c) => ({ name: c.name, message: "failed" }))).join("\n")}`, failures };
  if (skipped.length) return { passed: false, kind: "skipped", problem: `${skipped.length} of its cases were skipped (${skipped.map((c) => c.name).slice(0, 5).join(", ")}): a locked case must run`, failures };
  if (lock.runner === "cargo" ? passed !== lock.cases : passed < lock.cases)
    return { passed: false, kind: "not-run", problem: `the project's test command reported ${passed} passed case${passed === 1 ? "" : "s"} of the ${lock.cases} it declares${passed ? "" : ": it did not run it at all"} — a locked test must run whole in the project's own suite`, failures };
  return { passed: true, failures };
}

/** How the builder runs one native locked test the way pb does. */
export const nativeRunLine = (rel: string, lock: NativeLock, testCommand: string): string => commandText(redCheckCommand(lock.runner, [{ rel, lock }], testCommand) ?? { shell: testCommand });
