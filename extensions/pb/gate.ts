/**
 * The gate: pb's own check of a change, run by pb and never judged by the model. Each repository of the
 * change runs its own checks: lock integrity, contract fixtures, formatting, build, the locked tests, the
 * suite, lint and analyzers; then the change itself is checked for weakened tests and hygiene. If the build
 * fails a repository's other commands are skipped (nothing else can run); otherwise every failure is
 * collected, so one report — and one turn — covers them all.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { type GateProgress, type Lock, appendLog, sha256, now } from "./change.ts";
import { type CommandInput, type CommandResult, argvCommand, commandText, outcomeOf, outputSummary, runCommand, shellCommand } from "./command.ts";
import type { Config } from "./config.ts";
import { type Hygiene, hygiene, weakening } from "./diff-checks.ts";
import { gateWorkspace, persistentGateWorkspace } from "./gate-workspace.ts";
import { packageScript } from "./manifest.ts";
import { safeBlock, safeLine } from "./markdown.ts";
import { lockedTestCommand } from "./test-spec.ts";
import { type Sandbox, sandboxCommand, shellQuote } from "./shell-rules.ts";
import { stackCommands } from "./stack.ts";
import { type ProofKind, commandInputText, proveLocked } from "./locked-tests.ts";
import { type ReportedCase, type TestFailure, type TestReport, type TestRunner, expectsReport, failureLines, testsFailed, withReport } from "./test-reports.ts";
import { type Repo, absolutePath, changedFiles, parseShownPath, relOfShown, repoByName, repoOfShown, shownPath, snapshot, submoduleProblems, treesUnchanged, treeId } from "./workspace.ts";

export type CheckName = "lock" | "contract fixtures" | "format" | "build" | "locked tests" | "tests" | "lint" | "analyzer";

export interface CheckOutcome {
  repo: string;
  check: CheckName;
  command?: string;
  status: "passed" | "failed" | "not configured" | "skipped";
  detail?: string;
  failures?: TestFailure[];
  /** a locked test's proof failure kind, when it is one: what routes it to the builder or to the human */
  kind?: ProofKind;
}

export interface GateResult {
  at: string;
  ok: boolean;
  /** what this gate was judged under (lock + commands + formatting): a recorded gate is reused only under the same key */
  key?: string;
  checks: CheckOutcome[];
  weakening: string[];
  blocking: string[];
  notes: string[];
  /** other repositories beside the project that changed while the change was built, without pb seeing an edit */
  unattributed: string[];
  /** the snapshot each repository was judged at */
  snapshots: Record<string, string>;
}

export interface GateRepo {
  repo: Repo;
  base: string;
}

export interface GateInput {
  cwd: string;
  config: Config;
  repos: GateRepo[];
  lock?: Lock;
  brief?: string;
  /** format the changed files first (a build; never a bare /pb:check of your own work) */
  format: boolean;
  signal?: AbortSignal;
  onProgress?: (text: string) => void;
}

const STATE_PATH = /^\.pi\//;

/** The locked files of one repository, with the hash each must still have. */
const lockedIn = (lock: Lock | undefined, repo: string) => [...(lock?.tests ?? []), ...(lock?.fixtureFiles ?? [])].filter((f) => repoOfShown(f.path) === repo);

/** The one list of acceptance tests: the gate runs these, never a second list stored in the command. */
const lockedTestsIn = (lock: Lock | undefined, repo: string) => (lock?.tests ?? []).filter((f) => repoOfShown(f.path) === repo);

const readFile = (file: string) => {
  try {
    return fs.readFileSync(file);
  } catch {
    return undefined;
  }
};

/** A shell prefix that scrubs the environment, and the OS boundary around it when the machine has one: how untrusted code runs without pb's logins. */
export interface Containment {
  prefix: string;
  sandbox?: Sandbox;
}

/**
 * A command contained: its environment assignments and argv become shell text behind the scrub prefix,
 * inside the sandbox where there is one. For code pb has never seen run — the lock's red check, whose
 * tests a fresh writer wrote from possibly injected repo content — this is the difference between the
 * writer's containment ending at harvest and it ending nowhere.
 */
export function containCommand(command: CommandInput, contain: Containment): CommandInput {
  const assign = Object.entries(command.env ?? {}).map(([k, v]) => `${k}=${shellQuote(v)}`).join(" ");
  const inner = "argv" in command ? command.argv.map(shellQuote).join(" ") : command.shell;
  const body = `${assign ? `${assign} ` : ""}${inner}`;
  return shellCommand(contain.sandbox ? sandboxCommand(`${contain.prefix}${body}`, contain.sandbox) : `${contain.prefix}${body}`);
}

/** `evidence` binds a report to this run: pb-owned output for vitest/pytest, a strict marker for JUnit. */
export async function runTests(command: CommandInput, repo: Repo, timeoutSec: number, signal?: AbortSignal, evidence?: { reportDir: string; markerMs: number }, contain?: Containment): Promise<{ result: CommandResult; failures?: TestFailure[]; passed?: string[]; cases?: ReportedCase[]; reported: boolean; noTests: boolean; runner?: TestRunner; unrecognised: boolean }> {
  const report = withReport(command, repo.root, evidence?.reportDir);
  const started = evidence?.markerMs ?? Date.now() - 1000;
  try {
    const result = await runCommand(contain ? containCommand(report.command, contain) : report.command, repo.root, { timeoutSec, signal });
    let parsed: TestReport | undefined;
    try {
      parsed = report.read(started, result.output);
    } catch {
      // A broken report can't fail the gate on its own: the runner's own result still decides.
    }
    const total = (parsed?.passed?.length ?? 0) + (parsed?.failures?.length ?? 0);
    return {
      result: { ...result, command: commandText(command) },
      failures: parsed?.failures,
      passed: parsed?.passed,
      cases: parsed?.cases,
      reported: parsed !== undefined,
      noTests: (parsed !== undefined && total === 0) || (expectsReport(command, repo.root) && parsed === undefined),
      runner: report.runner,
      unrecognised: report.unrecognised,
    };
  } finally {
    report.cleanup();
  }
}

/**
 * The command inputs (a package's test script, a runner's deselection config) that no longer hold what was
 * locked, with their bytes' hash now. A script that vanished has no hash to accept — settling skips it and
 * the lock check stays red — while a config part always hashes, empty when its file is gone.
 */
export function changedCommandInputs(cwd: string, lock: Lock, repoName?: string): { path: string; sha256?: string; script?: string; part?: string }[] {
  return lock.commandInputs.filter((f) => repoName === undefined || repoOfShown(f.path) === repoName).flatMap((f): { path: string; sha256?: string; script?: string; part?: string }[] => {
    const repo = repoByName(cwd, repoOfShown(f.path));
    if (f.part) {
      if (!repo) return [{ path: f.path, part: f.part }];
      const hash = sha256(commandInputText(repo.root, relOfShown(f.path), f.part));
      return hash === f.sha256 ? [] : [{ path: f.path, sha256: hash, part: f.part }];
    }
    const script = repo && path.basename(f.path) === "package.json" ? packageScript(repo.root, f.script ?? "test") : undefined;
    if (script !== undefined && sha256(script) === f.sha256) return [];
    return [{ path: f.path, ...(script === undefined ? {} : { sha256: sha256(script) }), ...(f.script ? { script: f.script } : {}) }];
  });
}

/**
 * What only the human can settle in a red gate: a repository outside the change that changed, a locked file or
 * command input that no longer holds what was agreed, or contract fixtures that drifted. The builder may not touch
 * any of them, so a retry would only spend an attempt; each line says what is wrong.
 */
export function humanOnly(r: GateResult): string[] {
  return [
    ...r.unattributed.map((name) => `${name} changed during the build, outside the change`),
    ...r.checks.filter((c) => c.status === "failed" && (c.check === "lock" || c.check === "contract fixtures")).map((c) => `${repoLabel(c.repo)}${c.check}: ${c.detail ?? "failed"}`),
    // A locked test that was skipped or never ran under a readable report is not the builder's to fix: it may
    // not edit the test or the runner config that deselected it, so retrying would only spend its attempts.
    ...r.checks
      .filter((c) => c.status === "failed" && c.check === "locked tests" && (c.kind === "skipped" || c.kind === "not-run"))
      .map((c) => `${repoLabel(c.repo)}${c.check}: ${c.detail ?? "failed"}`),
  ];
}

/**
 * Whether a recorded gate is the gate for the trees in front of pb now: it passed, and every repository of the
 * change still holds the snapshot it judged. pb runs a suite once per tree, so an interrupted review costs the
 * review again and nothing else, and replaying `pb_done` cannot spend a build twice.
 */
export const gateJudgesTree = (repos: { repo: Repo }[], gate: GateResult | undefined): boolean => !!gate?.ok && treesUnchanged(repos.map(({ repo }) => repo), gate.snapshots);

/**
 * What a gate result was judged under: the lock it proved, the commands it ran and whether it formatted the
 * tree first. A recorded gate (green or red) speaks for the tree in front of pb only under the same key —
 * a lock edited, a command reconfigured or a formatting pass owed since makes it a different gate.
 */
export const gateReuseKey = (lock: Lock | undefined, config: Config, formatted: boolean): string => sha256(JSON.stringify({ lock: lock ?? null, commands: config.commands, formatted }));

const failedDetail = (r: CommandResult, failures?: TestFailure[]) =>
  failures?.length ? [`${failures.length} failing:`, ...failureLines(failures)].join("\n") : `${outcomeOf(r)}\n${outputSummary(r.output)}`;

export async function runGate(input: GateInput): Promise<GateResult> {
  const { cwd, config, lock, signal } = input;
  const checks: CheckOutcome[] = [];
  const result: GateResult = { at: now(), ok: false, key: gateReuseKey(lock, config, input.format), checks, weakening: [], blocking: [], notes: [], unattributed: [], snapshots: {} };
  const timeoutSec = config.gateTimeoutSec;
  const lockedFiles = [...(lock?.tests ?? []), ...(lock?.fixtureFiles ?? [])];
  const locked = new Set(lockedFiles.map((f) => f.path));
  const lockedBytes = new Map<string, string>();
  /** Everything validated before the first command: no later command can change what these describe. */
  const prepared: { repo: Repo; base: string; validated: string; changed: string[]; stack: ReturnType<typeof stackCommands> }[] = [];

  // Phase 1 — formatting is pb's own action, in the real tree. The snapshot used for validation and for
  // every gate command is taken after it, so what the gate proves is the tree /pb:commit will ship.
  for (const { repo, base } of input.repos) {
    const progress = (what: string) => input.onProgress?.(`${repo.name === "." ? "" : `${repo.name} · `}${what}`);
    const stack = stackCommands(repo.root, repo.name, config);
    // A submodule the snapshot would record at a commit its working tree has moved away from is refused by
    // name here, as at the lock: judging the recorded commit while the builder's submodule work sits
    // uncommitted would prove a tree nobody has.
    for (const problem of submoduleProblems(repo.root)) throw new Error(repo.name === "." ? problem : `${repo.name}: ${problem}`);
    // The first snapshot only selects the files to format; a formatter can change the tree afterwards.
    const first = snapshot(repo, "pb: gate: before formatting");
    if (!first) throw new Error(`pb could not snapshot ${repo.name === "." ? "the project" : repo.name}: is it a git repository with a commit?`);
    const changed = changedFiles(repo, base, first).filter((f) => !STATE_PATH.test(f));

    if (input.format) {
      const formattable = changed.filter((f) => !locked.has(shownPath(repo.name, f)) && fs.existsSync(`${repo.root}/${f}`));
      const commands = stack.formatFor(formattable);
      if (!commands.length) checks.push({ repo: repo.name, check: "format", status: "not configured" });
      for (const command of commands) {
        progress("formatting");
        const r = await runCommand(shellCommand(command), repo.root, { timeoutSec, signal });
        // A formatter's own complaint isn't the change's failure: lint judges what's left. But a formatter
        // that timed out or was stopped may have left the tree half-formatted with nothing downstream to
        // catch it, so that — not an exit code — is a failed check.
        if (r.timedOut || r.aborted) {
          checks.push({ repo: repo.name, check: "format", command, status: "failed", detail: `${outcomeOf(r)}: the files may be only partly formatted\n${outputSummary(r.output, 1000)}` });
        } else {
          checks.push({ repo: repo.name, check: "format", command, status: "passed" });
          if (!r.ok && r.output.trim()) result.notes.push(safeLine(`${repo.name === "." ? "" : `${repo.name}: `}formatter exit ${r.exitCode}: lint judges what it left. ${outputSummary(r.output, 400)}`));
        }
      }
    }

    const files = lockedIn(lock, repo.name);
    const inputs = (lock?.commandInputs ?? []).filter((f) => repoOfShown(f.path) === repo.name);
    if (files.length || inputs.length) {
      const broken = files.filter((f) => {
        const at = parseShownPath(cwd, f.path);
        const content = at ? readFile(absolutePath(at)) : undefined;
        if (!content || sha256(content) !== f.sha256) return true;
        lockedBytes.set(f.path, content.toString());
        return false;
      });
      const brokenInputs = lock ? changedCommandInputs(cwd, lock, repo.name).map((f) => f.path) : [];
      const bad = [...broken.map((f) => f.path), ...brokenInputs];
      checks.push({ repo: repo.name, check: "lock", status: bad.length ? "failed" : "passed", ...(bad.length ? { detail: `changed or missing: ${bad.join(", ")}. Locked files and command inputs can't change; pb_lock_change asks the human.` } : {}) });
    }
    const validated = input.format ? snapshot(repo, "pb: gate") : first;
    if (!validated) throw new Error(`pb could not snapshot ${repo.name === "." ? "the project" : repo.name} after formatting.`);
    result.snapshots[repo.name] = validated;
    prepared.push({ repo, base, validated, changed, stack });
  }

  for (const fixture of lock?.fixtures ?? []) {
    const source = lockedBytes.get(fixture.source);
    const differ = fixture.copies.filter((c) => {
      const copy = lockedBytes.get(c);
      return source === undefined || copy === undefined || copy !== source;
    });
    if (differ.length) checks.push({ repo: repoOfShown(fixture.source), check: "contract fixtures", status: "failed", detail: `${differ.join(", ")} differ from ${fixture.source}: both sides of the contract must use the same fixture` });
    else checks.push({ repo: repoOfShown(fixture.source), check: "contract fixtures", status: "passed" });
  }

  // A repository that differs from what pb recorded at the lock is not part of the change: the human must
  // decide to add it. Only the trees the lock wrote down are measured — the folder beside the project holds the
  // human's unrelated work, and a checkout there must never hold a build red.
  if (lock) {
    const inChange = new Set(lock.repos.map((r) => r.name));
    for (const other of lock.others) {
      if (inChange.has(other.name)) continue;
      const repo = repoByName(cwd, other.name);
      const tree = repo ? treeId(repo) : undefined;
      // A sibling that vanished (or stopped being a repository) changed too: skipping it would let the
      // gate go green over a tree it never measured.
      if (tree === undefined || tree !== other.tree) result.unattributed.push(other.name);
    }
  }

  // A lock that no longer holds is RED before any command runs: there is nothing sound to execute.
  if (checks.some((c) => c.status === "failed")) {
    result.ok = false;
    return result;
  }

  // Phase 2 — run every command in an immutable copy of exactly what was validated. A locked change keeps one
  // warm copy between runs, so a build's own output survives and the next build is incremental; a change-less
  // check gets a disposable one.
  const workspace = lock
    ? persistentGateWorkspace(cwd, lock.name, input.repos, result.snapshots, lockedFiles, lockedBytes)
    : gateWorkspace(input.repos, result.snapshots, lockedFiles, lockedBytes);
  try {
    for (const p of prepared) {
      const copy = workspace.repos[input.repos.findIndex((r) => r.repo.name === p.repo.name)];
      const { stack } = p;
      const progress = (what: string) => input.onProgress?.(`${p.repo.name === "." ? "" : `${p.repo.name} · `}${what}`);

      let suiteReport: TestReport | undefined;
      const run = async (check: CheckName, command: CommandInput | null, tests = false): Promise<boolean> => {
        if (!command) {
          checks.push({ repo: p.repo.name, check, status: "not configured" });
          return true;
        }
        const text = commandText(command);
        progress(`${check}: ${text}`);
        // The marker is written into pb's own directory after the copy was made: a report the builder planted
        // in the real tree cannot be there, and an old report in the copy was deleted.
        const markerMs = Date.now();
        const ran = tests
          ? await runTests(command, copy.repo, timeoutSec, signal, { reportDir: workspace.reportDir, markerMs })
          : { result: await runCommand(command, copy.repo.root, { timeoutSec, signal }), failures: undefined, noTests: false, passed: undefined, cases: undefined, reported: false, runner: undefined, unrecognised: false };
        // A suite whose runner pb cannot recognise runs on its exit status alone: logged once per gate run, in pb's own log, never asked about.
        if (check === "tests" && !ran.runner && ran.unrecognised) appendLog(cwd, { type: "runner", command: safeLine(text).slice(0, 160), decision: "exit-code-only" });
        const { result: r, failures, noTests } = ran;
        if (check === "tests") suiteReport = ran.reported ? { passed: ran.passed ?? [], failures: failures ?? [], cases: ran.cases ?? [] } : undefined;
        const bad = testsFailed(r, failures) || noTests;
        const detail = noTests && !failures?.length ? "the test command ran no tests" : failedDetail(r, failures);
        checks.push({ repo: p.repo.name, check, command: text, status: bad ? "failed" : "passed", ...(bad ? { detail, ...(failures?.length ? { failures } : {}) } : {}) });
        return !bad;
      };

      const built = await run("build", stack.build ? shellCommand(stack.build) : null);
      if (!built) {
        for (const check of ["locked tests", "tests", "lint"] as const) checks.push({ repo: p.repo.name, check, status: "skipped", detail: "the build failed" });
      } else {
        // One `node <file>` per locked test. The files come from lock.tests — the same hashed list the build guard
        // protects — so a name that is not a locked test can never be labelled a "locked tests" proof. Its exit
        // status, not argv text or a report the test process writes, is the proof that the contract ran.
        for (const file of lockedTestsIn(lock, p.repo.name).filter((t) => !t.native)) {
          const rendered = lockedTestCommand(relOfShown(file.path));
          if (!rendered) {
            checks.push({ repo: p.repo.name, check: "locked tests", status: "failed", detail: `pb cannot run ${safeLine(file.path)} on its own.` });
            continue;
          }
          await run("locked tests", argvCommand(rendered.command, rendered.argv), true);
        }
        if (stack.test) await run("tests", shellCommand(stack.test), true);
        // A locked test in the project's own framework is proven by the suite that just ran, never by a run of its
        // own: its cases must be in that report, all passed — so it also runs in the project's normal build.
        for (const file of lockedTestsIn(lock, p.repo.name).filter((t) => t.native)) {
          const proof = stack.test ? proveLocked(suiteReport, relOfShown(file.path), file.native!, file.path) : { passed: false, kind: "not-run" as const, problem: "this repository has no test command to run it", failures: [] };
          checks.push({ repo: p.repo.name, check: "locked tests", ...(stack.test ? { command: stack.test } : {}), status: proof.passed ? "passed" : "failed", ...(proof.passed ? {} : { detail: `${safeLine(file.path)}: ${proof.problem}`, ...(proof.kind ? { kind: proof.kind } : {}), ...(proof.failures.length ? { failures: proof.failures } : {}) }) });
        }
        await run("lint", stack.lint ? shellCommand(stack.lint) : null);
      }

      const tampered = workspace.verifyLocked();
      if (tampered.length) checks.push({ repo: p.repo.name, check: "lock", status: "failed", detail: `changed during the gate: ${tampered.join(", ")}. A gate command cannot change the agreed contract.` });

      const final = changedFiles(p.repo, p.base, p.validated).filter((f) => !STATE_PATH.test(f));
      const analyzable = final.filter((f) => fs.existsSync(`${copy.repo.root}/${f}`));
      for (const a of stack.analyzersFor(analyzable)) {
        progress(a.name);
        const r = await runCommand(shellCommand(a.command), copy.repo.root, { timeoutSec, signal });
        checks.push({ repo: p.repo.name, check: "analyzer", command: a.command, status: r.ok ? "passed" : "failed", ...(r.ok ? {} : { detail: `${a.name} ${outcomeOf(r)}\n${outputSummary(r.output)}` }) });
      }
      result.weakening.push(...weakening(p.repo, p.base, p.validated, final));
      const h: Hygiene = hygiene(p.repo, p.base, p.validated, final, input.brief);
      result.blocking.push(...h.blocking);
      result.notes.push(...h.notes);
    }
  } finally {
    workspace.cleanup();
  }

  result.ok = !checks.some((c) => c.status === "failed") && !result.weakening.length && !result.blocking.length && !result.unattributed.length;
  return result;
}

const repoLabel = (name: string) => (name === "." ? "" : `[${name}] `);

/**
 * How far a red gate got, for the progress rule: the checks a failing build skipped (it hides every later check,
 * so it is not "fewer problems"), then the problems themselves — each failing test, not each failing check.
 */
export function gateProgress(r: GateResult): GateProgress {
  return {
    skipped: r.checks.filter((c) => c.status === "skipped").length,
    problems: r.checks.filter((c) => c.status === "failed").reduce((n, c) => n + Math.max(1, c.failures?.length ?? 0), 0) + r.weakening.length + r.blocking.length,
  };
}

/** Whether a red gate got further than the best before it: a builder that breaks the build to look better gets less far. */
export const gotFurther = (now: GateProgress, best: GateProgress | undefined): boolean =>
  !best || now.skipped < best.skipped || (now.skipped === best.skipped && now.problems < best.problems);

/**
 * Red gates in a row, progress or not, after which the build pauses whatever the counts say: progress is the rule,
 * this only bounds a count that falls by one a gate.
 */
export const RED_GATES_CAP = 15;

/** Whether the build pauses for the human: it stopped getting further, or it has been red too long in a row. */
export const gatePaused = (g: { attempts: number; reds?: number }, maxAttempts: number): boolean => g.attempts >= maxAttempts || (g.reds ?? 0) >= RED_GATES_CAP;

/** The gate as the builder and the human read it: every failure at once, then the notes. */
export function gateReport(r: GateResult, o: { attempt?: number; maxAttempts?: number } = {}): string {
  const failed = r.checks.filter((c) => c.status === "failed");
  const problems = failed.length + r.weakening.length + r.blocking.length;
  const attempt = o.attempt && o.maxAttempts ? ` (${o.attempt} of ${o.maxAttempts} gates without progress)` : "";
  const lines = [r.ok ? "Gate: GREEN" : `Gate: RED — ${problems} problem${problems === 1 ? "" : "s"}${attempt}`];
  for (const c of failed) lines.push(`- ${safeLine(repoLabel(c.repo))}${safeLine(c.check)}${c.command ? ` \`${safeLine(c.command)}\`` : ""}: ${safeBlock(c.detail ?? "failed")}`);
  for (const w of r.weakening) lines.push(`- weakened test: ${safeLine(w)}`);
  for (const b of r.blocking) lines.push(`- ${safeLine(b)}`);
  const ran = r.checks.filter((c) => c.status === "passed").map((c) => safeLine(`${repoLabel(c.repo)}${c.check}`));
  const missing = [...new Set(r.checks.filter((c) => c.status === "not configured").map((c) => safeLine(`${repoLabel(c.repo)}${c.check}`)))];
  if (ran.length) lines.push(`Passed: ${[...new Set(ran)].join(", ")}.`);
  if (missing.length) lines.push(`Not configured: ${missing.join(", ")}.`);
  if (r.notes.length) lines.push("Notes (not blocking):", ...r.notes.map((n) => `- ${safeLine(n)}`));
  if (r.unattributed.length) lines.push(`Changed during the build without pb seeing an edit (not part of the change): ${r.unattributed.map(safeLine).join(", ")}.`);
  return lines.join("\n");
}

/** Detail lines one failing check shows in a digest before the rest are counted. */
const DIGEST_DETAIL_LINES = 5;
/** Characters of one failing check's shown detail in a digest. */
const DIGEST_DETAIL_CHARS = 500;
/** Failing checks a digest names before counting the rest. */
const DIGEST_CHECKS = 12;
/** Weakening/blocking lines a digest shows before counting the rest. */
const DIGEST_LIST_LINES = 10;

/**
 * The gate as the builder reads it while it works: every failing check named, its first detail lines shown and
 * the rest counted, the full report in gate.json one read away. Bounded where `gateReport` (for the human) is
 * whole — a red gate's detail runs to tens of thousands of characters, and a builder prompt or tool result is
 * re-billed on every later turn. No failure is silently cut: what is not shown is counted and pointed at.
 */
export function gateDigest(r: GateResult, name: string, o: { attempt?: number; maxAttempts?: number } = {}): string {
  const failed = r.checks.filter((c) => c.status === "failed");
  const problems = failed.length + r.weakening.length + r.blocking.length;
  const attempt = o.attempt && o.maxAttempts ? ` (${o.attempt} of ${o.maxAttempts} gates without progress)` : "";
  const lines = [r.ok ? "Gate: GREEN" : `Gate: RED — ${problems} problem${problems === 1 ? "" : "s"}${attempt}`];
  for (const c of failed.slice(0, DIGEST_CHECKS)) {
    const detail = safeBlock(c.detail ?? "failed").split("\n");
    const joined = detail.slice(0, DIGEST_DETAIL_LINES).join("\n");
    const shown = joined.length > DIGEST_DETAIL_CHARS ? `${joined.slice(0, DIGEST_DETAIL_CHARS)}…` : joined;
    lines.push(`- ${safeLine(repoLabel(c.repo))}${safeLine(c.check)}${c.command ? ` \`${safeLine(c.command)}\`` : ""}: ${shown.split("\n").join("\n  ")}`);
    if (detail.length > DIGEST_DETAIL_LINES) lines.push(`  …and ${detail.length - DIGEST_DETAIL_LINES} more detail lines`);
  }
  if (failed.length > DIGEST_CHECKS) lines.push(`- …and ${failed.length - DIGEST_CHECKS} more failing checks`);
  for (const w of r.weakening.slice(0, DIGEST_LIST_LINES)) lines.push(`- weakened test: ${safeLine(w)}`);
  if (r.weakening.length > DIGEST_LIST_LINES) lines.push(`- …and ${r.weakening.length - DIGEST_LIST_LINES} more weakened tests`);
  for (const b of r.blocking.slice(0, DIGEST_LIST_LINES)) lines.push(`- ${safeLine(b)}`);
  if (r.blocking.length > DIGEST_LIST_LINES) lines.push(`- …and ${r.blocking.length - DIGEST_LIST_LINES} more blocking problems`);
  if (r.unattributed.length) lines.push(`Changed during the build without pb seeing an edit (not part of the change): ${r.unattributed.map(safeLine).join(", ")}.`);
  lines.push(`Full gate report: .pi/pb/changes/${name}/gate.json — read it for the rest.`);
  return lines.join("\n");
}
