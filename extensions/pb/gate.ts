/**
 * The gate: pb's own check of a change, run by pb and never judged by the model. Each repository of the
 * change runs its own checks: lock integrity, contract fixtures, formatting, build, the locked tests, the
 * suite, lint and analyzers; then the change itself is checked for weakened tests and hygiene. If the build
 * fails a repository's other commands are skipped (nothing else can run); otherwise every failure is
 * collected, so one report — and one turn — covers them all.
 */
import * as fs from "node:fs";
import { type Lock, sha256, now } from "./change.ts";
import { type CommandResult, outcomeOf, outputSummary, runCommand } from "./command.ts";
import type { Config } from "./config.ts";
import { type Hygiene, hygiene, weakening } from "./diff-checks.ts";
import { stackCommands } from "./stack.ts";
import { type TestFailure, failureLines, withReport } from "./test-reports.ts";
import { type Repo, absolutePath, changedFiles, parseShownPath, repoByName, shownPath, snapshot, treeId } from "./workspace.ts";

export type CheckName = "lock" | "contract fixtures" | "format" | "build" | "locked tests" | "tests" | "lint" | "analyzer";

export interface CheckOutcome {
  repo: string;
  check: CheckName;
  command?: string;
  status: "passed" | "failed" | "not configured" | "skipped";
  detail?: string;
  failures?: TestFailure[];
}

export interface GateResult {
  at: string;
  ok: boolean;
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

/** The repository part of a shown path: "." or `../<name>`. */
export const repoOfShown = (shown: string): string => (shown.startsWith("../") ? shown.split("/").slice(0, 2).join("/") : ".");

const readFile = (file: string) => {
  try {
    return fs.readFileSync(file);
  } catch {
    return undefined;
  }
};

export async function runTests(command: string, repo: Repo, timeoutSec: number, signal?: AbortSignal): Promise<{ result: CommandResult; failures?: TestFailure[]; passed?: string[] }> {
  const report = withReport(command, repo.root);
  const started = Date.now() - 1000;
  try {
    const result = await runCommand(report.command, repo.root, { timeoutSec, signal });
    const parsed = report.read(started);
    return { result: { ...result, command }, failures: parsed?.failures, passed: parsed?.passed };
  } finally {
    report.cleanup();
  }
}

const failedDetail = (r: CommandResult, failures?: TestFailure[]) =>
  failures?.length ? [`${failures.length} failing:`, ...failureLines(failures)].join("\n") : `${outcomeOf(r)}\n${outputSummary(r.output)}`;

export async function runGate(input: GateInput): Promise<GateResult> {
  const { cwd, config, lock, signal } = input;
  const checks: CheckOutcome[] = [];
  const result: GateResult = { at: now(), ok: false, checks, weakening: [], blocking: [], notes: [], unattributed: [], snapshots: {} };
  const timeoutSec = config.gateTimeoutSec;
  const locked = new Set([...(lock?.tests ?? []), ...(lock?.fixtureFiles ?? [])].map((f) => f.path));

  for (const { repo, base } of input.repos) {
    const progress = (what: string) => input.onProgress?.(`${repo.name === "." ? "" : `${repo.name} · `}${what}`);
    const stack = stackCommands(repo.root, repo.name, config);
    const first = snapshot(repo, "pb: gate");
    if (!first) throw new Error(`pb could not snapshot ${repo.name === "." ? "the project" : repo.name}: is it a git repository with a commit?`);
    const changed = changedFiles(repo, base, first).filter((f) => !STATE_PATH.test(f));

    if (input.format) {
      const formattable = changed.filter((f) => !locked.has(shownPath(repo.name, f)) && fs.existsSync(`${repo.root}/${f}`));
      const commands = stack.formatFor(formattable);
      if (!commands.length) checks.push({ repo: repo.name, check: "format", status: "not configured" });
      for (const command of commands) {
        progress("formatting");
        // A formatter's own complaint isn't the change's failure: lint judges what's left.
        await runCommand(command, repo.root, { timeoutSec, signal });
        checks.push({ repo: repo.name, check: "format", command, status: "passed" });
      }
    }

    const files = lockedIn(lock, repo.name);
    if (files.length) {
      const broken = files.filter((f) => {
        const at = parseShownPath(cwd, f.path);
        const content = at ? readFile(absolutePath(at)) : undefined;
        return !content || sha256(content) !== f.sha256;
      });
      checks.push({ repo: repo.name, check: "lock", status: broken.length ? "failed" : "passed", ...(broken.length ? { detail: `changed or missing: ${broken.map((f) => f.path).join(", ")}. Locked files can't change; pb_lock_change asks the human.` } : {}) });
    }

    const run = async (check: CheckName, command: string | null, tests = false): Promise<boolean> => {
      if (!command) {
        checks.push({ repo: repo.name, check, status: "not configured" });
        return true;
      }
      progress(`${check}: ${command}`);
      const { result: r, failures } = tests ? await runTests(command, repo, timeoutSec, signal) : { result: await runCommand(command, repo.root, { timeoutSec, signal }), failures: undefined };
      checks.push({ repo: repo.name, check, command, status: r.ok ? "passed" : "failed", ...(r.ok ? {} : { detail: failedDetail(r, failures), ...(failures?.length ? { failures } : {}) }) });
      return r.ok;
    };

    const built = await run("build", stack.build);
    if (!built) {
      for (const check of ["locked tests", "tests", "lint"] as const) checks.push({ repo: repo.name, check, status: "skipped", detail: "the build failed" });
    } else {
      const lockCommand = lock?.commands.find((c) => c.repo === repo.name)?.command;
      if (lockCommand) await run("locked tests", lockCommand, true);
      if (stack.test !== lockCommand) await run("tests", stack.test, true);
      await run("lint", stack.lint);
    }

    const current = snapshot(repo, "pb: gate");
    if (!current) throw new Error(`pb could not snapshot ${repo.name}`);
    result.snapshots[repo.name] = current;
    const final = changedFiles(repo, base, current).filter((f) => !STATE_PATH.test(f));
    const analyzable = final.filter((f) => fs.existsSync(`${repo.root}/${f}`));
    for (const a of stack.analyzersFor(analyzable)) {
      progress(a.name);
      const r = await runCommand(a.command, repo.root, { timeoutSec, signal });
      checks.push({ repo: repo.name, check: "analyzer", command: a.command, status: r.ok ? "passed" : "failed", ...(r.ok ? {} : { detail: `${a.name} ${outcomeOf(r)}\n${outputSummary(r.output)}` }) });
    }
    result.weakening.push(...weakening(repo, base, current, final));
    const h: Hygiene = hygiene(repo, base, current, final, input.brief);
    result.blocking.push(...h.blocking);
    result.notes.push(...h.notes);
  }

  for (const fixture of lock?.fixtures ?? []) {
    const read = (shown: string) => {
      const at = parseShownPath(cwd, shown);
      return at ? readFile(absolutePath(at)) : undefined;
    };
    const source = read(fixture.source);
    const differ = fixture.copies.filter((c) => {
      const copy = read(c);
      return !source || !copy || !copy.equals(source);
    });
    if (differ.length) checks.push({ repo: repoOfShown(fixture.source), check: "contract fixtures", status: "failed", detail: `${differ.join(", ")} differ from ${fixture.source}: both sides of the contract must use the same fixture` });
    else checks.push({ repo: repoOfShown(fixture.source), check: "contract fixtures", status: "passed" });
  }

  for (const other of lock?.others ?? []) {
    const repo = repoByName(cwd, other.name);
    if (repo && treeId(repo) !== other.tree) result.unattributed.push(other.name);
  }

  result.ok = !checks.some((c) => c.status === "failed") && !result.weakening.length && !result.blocking.length;
  return result;
}

const repoLabel = (name: string) => (name === "." ? "" : `[${name}] `);

/** The gate as the builder and the human read it: every failure at once, then the notes. */
export function gateReport(r: GateResult, o: { attempt?: number; maxAttempts?: number } = {}): string {
  const failed = r.checks.filter((c) => c.status === "failed");
  const problems = failed.length + r.weakening.length + r.blocking.length;
  const attempt = o.attempt && o.maxAttempts ? ` (attempt ${o.attempt} of ${o.maxAttempts})` : "";
  const lines = [r.ok ? "Gate: GREEN" : `Gate: RED — ${problems} problem${problems === 1 ? "" : "s"}${attempt}`];
  for (const c of failed) lines.push(`- ${repoLabel(c.repo)}${c.check}${c.command ? ` \`${c.command}\`` : ""}: ${c.detail ?? "failed"}`);
  for (const w of r.weakening) lines.push(`- weakened test: ${w}`);
  for (const b of r.blocking) lines.push(`- ${b}`);
  const ran = r.checks.filter((c) => c.status === "passed").map((c) => `${repoLabel(c.repo)}${c.check}`);
  const missing = [...new Set(r.checks.filter((c) => c.status === "not configured").map((c) => `${repoLabel(c.repo)}${c.check}`))];
  if (ran.length) lines.push(`Passed: ${[...new Set(ran)].join(", ")}.`);
  if (missing.length) lines.push(`Not configured: ${missing.join(", ")}.`);
  if (r.notes.length) lines.push("Notes (not blocking):", ...r.notes.map((n) => `- ${n}`));
  if (r.unattributed.length) lines.push(`Changed during the build without pb seeing an edit (not part of the change): ${r.unattributed.join(", ")}.`);
  return lines.join("\n");
}
