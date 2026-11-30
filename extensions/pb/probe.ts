/**
 * Probes: a reviewer's claim that a test is missing, checked by a program before anyone acts on it. pb (never
 * the reviewer) applies the probe, an exact-text change to a line the change itself added or modified in a
 * source file, builds and runs the tests, and restores the file whatever happens. A tests-still-green run
 * confirms the gap; a failing test disproves it; a broken build or a timeout proves nothing.
 *
 * A probe runs in the gate's private copy, never in the working tree: a reviewer-written shell command cannot
 * persist its side effects or rewrite pb's state. The copy is disposable, so no recovery record is needed;
 * a file edited meanwhile is still never overwritten. Callers that apply a probe to the real tree keep the
 * recovery record so a killed Pi can put the original back at the next session start.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { type Lock, type Probe, STATE_DIR, isLiveSession, processAlive, sha256, writeJson } from "./change.ts";
import { type CommandInput, argvCommand, commandText, runCommand, shellCommand } from "./command.ts";
import type { Config } from "./config.ts";
import { isTestPath } from "./diff-checks.ts";
import { type GateRepo, runTests } from "./gate.ts";
import { gateWorkspace, persistentGateWorkspace } from "./gate-workspace.ts";
import { stackCommands } from "./stack.ts";
import { lockedTestCommand } from "./test-spec.ts";
import { testsFailed } from "./test-reports.ts";
import { type Located, absolutePath, changedLines, diffText, modelPath, parseShownPath, relOfShown, repoOfShown, shownPath, snapshot } from "./workspace.ts";

/** A probe never runs where a reviewer-written command could touch the real tree or pb's state. */
const CONFINED = { recover: false };

export type ProbeOutcome = "confirmed" | "disproved" | "inconclusive";

export interface PreparedProbe {
  at: Located;
  file: string;
  original: string;
  probed: string;
}

/** One record per target: a concurrent probe must never overwrite or delete another probe's only copy. */
export const recoveryFile = (cwd: string, target: string): string => path.join(cwd, STATE_DIR, "probe-pending", `${sha256(target)}.json`);

/** Write through a temp file in the same directory then rename: a killed Pi never leaves a half-written file. */
function writeAtomic(file: string, text: string): void {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, file);
}

/**
 * A probe's size limits. Its new text runs inside the project's tests, so it carries the same trust as the
 * builder's own code; a mutation is small, and anything larger is not a probe.
 */
const MAX_PROBE_OLD = 2000;
const MAX_PROBE_NEW = 500;

/** A probe checked against the rules: in a source file of the change, its old text once, on a line the change added. */
export function prepareProbe(cwd: string, repos: GateRepo[], probe: Probe, locked = new Set<string>()): PreparedProbe | { invalid: string } {
  if (typeof probe?.old !== "string" || typeof probe.new !== "string" || !probe.old || probe.old === probe.new) return { invalid: "a probe needs an old text and a different new one" };
  if (probe.old.length > MAX_PROBE_OLD || probe.new.length > MAX_PROBE_NEW) return { invalid: `old is at most ${MAX_PROBE_OLD} characters and new at most ${MAX_PROBE_NEW}: a probe is a small mutation` };
  const at = modelPath(cwd, probe.file);
  if (!at) return { invalid: "not a path in the project or a repository beside it (links are not probe targets)" };
  const file = shownPath(at.repo.name, at.rel);
  if (isTestPath(at.rel)) return { invalid: `${file} is a test file: a probe breaks the code, never the tests` };
  if (locked.has(file)) return { invalid: `${file} is a locked test or fixture: a probe never breaks the contract` };
  const change = repos.find((r) => r.repo.name === at.repo.name);
  if (!change) return { invalid: `${file} is not in a repository of the change` };
  let original: string;
  try {
    original = fs.readFileSync(absolutePath(at), "utf8");
  } catch {
    return { invalid: `${file} doesn't exist` };
  }
  const first = original.indexOf(probe.old);
  if (first < 0) return { invalid: `the old text isn't in ${file}` };
  if (original.indexOf(probe.old, first + 1) >= 0) return { invalid: `the old text occurs more than once in ${file}` };
  const current = snapshot(change.repo, "pb: probe");
  if (!current) return { invalid: `pb could not snapshot ${change.repo.name}` };
  const added = new Set((changedLines(diffText(change.repo, change.base, current, { unified: 0, paths: [at.rel] })).get(at.rel)?.added ?? []).map((l) => l.line));
  const startLine = original.slice(0, first).split("\n").length;
  const endLine = startLine + probe.old.split("\n").length - 1;
  for (let l = startLine; l <= endLine; l++) if (!added.has(l)) return { invalid: `the old text is not on a line this change added in ${file}` };
  return { at, file, original, probed: `${original.slice(0, first)}${probe.new}${original.slice(first + probe.old.length)}` };
}

/** Run `fn` with the probe applied; the file is restored afterwards unless someone edited it meanwhile. */
export async function withProbe<T>(cwd: string, p: PreparedProbe, fn: () => Promise<T>, owner?: string, options: { recover?: boolean } = {}): Promise<{ value: T | undefined; editedMeanwhile: boolean }> {
  const target = absolutePath(p.at);
  let current: Buffer;
  try {
    current = fs.readFileSync(target);
  } catch {
    return { value: undefined, editedMeanwhile: true };
  }
  const originalHash = sha256(current);
  if (originalHash !== sha256(p.original)) return { value: undefined, editedMeanwhile: true };
  const probedHash = sha256(p.probed);
  const record = options.recover === false ? undefined : recoveryFile(cwd, target);
  if (record) writeJson(record, { file: target, original: p.original, originalHash, probedHash, pid: process.pid, session: owner });
  writeAtomic(target, p.probed);
  let restored = false;
  let value: T | undefined;
  try {
    value = await fn();
  } finally {
    restored = restoreProbe(target, p.original, probedHash, originalHash);
    // Keep the record when restoration failed: it holds the only copy of the original.
    if (restored && record) fs.rmSync(record, { force: true });
  }
  return { value, editedMeanwhile: !restored };
}

/** Put the original back only from a known state; false when the file was edited meanwhile. */
function restoreProbe(target: string, original: string, probedHash: string, originalHash: string): boolean {
  try {
    const bytes = fs.readFileSync(target);
    const hash = sha256(bytes);
    if (hash === originalHash) return true;
    if (hash !== probedHash) return false;
  } catch {
    return false;
  }
  // Write to a temp file, recheck the state we are restoring from, then rename: a crash mid-restore leaves the
  // probed file and its recovery record intact, and a concurrent edit is never overwritten.
  const tmp = `${target}.${process.pid}.restore.tmp`;
  try {
    fs.writeFileSync(tmp, original);
    if (sha256(fs.readFileSync(target)) !== probedHash) {
      fs.rmSync(tmp, { force: true });
      return false;
    }
    fs.renameSync(tmp, target);
    return sha256(fs.readFileSync(target)) === originalHash;
  } catch {
    fs.rmSync(tmp, { force: true });
    return false;
  }
}

/** At session start: a probe a killed Pi left applied is undone; a file edited since is named, never overwritten. */
export function recoverPendingProbe(cwd: string, session?: string): string | undefined {
  const dir = path.join(cwd, STATE_DIR, "probe-pending");
  let records: string[];
  try {
    records = fs.readdirSync(dir).filter((f) => f.endsWith(".json")).map((f) => path.join(dir, f));
  } catch {
    return undefined;
  }
  const notes: string[] = [];
  for (const file of records) {
    let record: { file?: unknown; original?: unknown; originalHash?: unknown; probedHash?: unknown; pid?: unknown; session?: unknown };
    try {
      record = JSON.parse(fs.readFileSync(file, "utf8"));
    } catch {
      fs.rmSync(file, { force: true });
      continue;
    }
    if (typeof record.pid === "number" && record.pid !== process.pid && processAlive(record.pid)) continue;
    // A sibling tab in the same process shares the pid: leave records whose owning session is still live.
    if (session !== record.session && isLiveSession(record.session)) continue;
    if (typeof record.file !== "string" || typeof record.original !== "string" || typeof record.probedHash !== "string" || recoveryFile(cwd, record.file) !== file) {
      fs.rmSync(file, { force: true });
      continue;
    }
    const located = parseShownPath(cwd, path.relative(fs.realpathSync(cwd), record.file).split(path.sep).join("/"));
    if (!located || absolutePath(located) !== record.file) {
      fs.rmSync(file, { force: true });
      continue;
    }
    // Restore before deleting the record: if the write fails, the next session still knows what to put back.
    const originalHash = typeof record.originalHash === "string" ? record.originalHash : sha256(record.original);
    const restored = restoreProbe(record.file, record.original, record.probedHash, originalHash);
    if (restored) fs.rmSync(file, { force: true });
    notes.push(
      restored
        ? `pb put back ${record.file}: a review's probe was still applied when Pi stopped.`
        : `pb found a review's probe interrupted in ${record.file}, but the file changed since: check it by hand; pb kept the recovery record.`,
    );
  }
  return notes.length ? notes.join("\n") : undefined;
}

/**
 * The probe's verdict: the build must pass with it applied (else nothing is proven); then the scoped tests
 * (the change's locked tests) and, if they stay green, the repository's whole suite.
 */
export async function runProbe(o: { cwd: string; config: Config; repos: GateRepo[]; probe: PreparedProbe; lock?: Lock; signal?: AbortSignal; owner?: string }): Promise<{ outcome: ProbeOutcome; detail: string; editedMeanwhile: boolean }> {
  const repo = o.probe.at.repo;
  const stack = stackCommands(repo.root, repo.name, o.config);
  const timeoutSec = o.config.gateTimeoutSec;
  const inconclusive = (detail: string) => ({ outcome: "inconclusive" as const, detail, editedMeanwhile: false });
  const locked = [...(o.lock?.tests ?? []), ...(o.lock?.fixtureFiles ?? [])];
  if (locked.some((f) => f.path === o.probe.file)) return inconclusive(`${o.probe.file} is a locked test or fixture: a probe never breaks the contract`);
  const lockedBytes = new Map<string, string>();
  const snapshots: Record<string, string> = {};
  for (const { repo: r } of o.repos) {
    const at = snapshot(r, "pb: probe");
    if (!at) return inconclusive(`pb could not snapshot ${r.name}`);
    snapshots[r.name] = at;
  }
  for (const f of locked) {
    const at = parseShownPath(o.cwd, f.path);
    let bytes: Buffer | undefined;
    try {
      bytes = at ? fs.readFileSync(absolutePath(at)) : undefined;
    } catch {
      // a locked file the gate will refuse: the probe proves nothing
    }
    if (!bytes) return inconclusive(`pb cannot validate ${f.path} before the probe runs`);
    lockedBytes.set(f.path, bytes.toString());
  }
  // A probe carries reviewer-written text with the trust of the builder's code. Run it where the gate runs, in
  // the change's own warm copy: a project command can then rewrite anything in the copy, but never the working
  // tree or pb's state, and the probe starts from the same build output the gate left. The reset before the next
  // use is what undoes the probe, and the copy is released as soon as this one is done — probes run one at a time.
  const workspace = o.lock ? persistentGateWorkspace(o.cwd, o.lock.name, o.repos, snapshots, locked, lockedBytes) : gateWorkspace(o.repos, snapshots, locked, lockedBytes);
  try {
    const copy = workspace.repos.find((r) => r.repo.name === repo.name);
    if (!copy) return inconclusive(`${repo.name} is not part of the probe workspace`);
    const at = { ...o.probe.at, repo: { ...repo, root: copy.repo.root } };
    const { value, editedMeanwhile } = await withProbe(o.cwd, { ...o.probe, at }, async (): Promise<{ outcome: ProbeOutcome; detail: string }> => {
      if (stack.build) {
        const b = await runCommand(shellCommand(stack.build), copy.repo.root, { timeoutSec, signal: o.signal });
        if (!b.ok) return { outcome: "inconclusive", detail: "the build failed with the probe applied, so it proves nothing" };
      }
      // Every locked test of the repository, each as the gate runs it, then the project's own suite.
      const commands: CommandInput[] = (o.lock?.tests ?? []).filter((t) => repoOfShown(t.path) === repo.name).flatMap((t) => {
        const c = lockedTestCommand(relOfShown(t.path));
        return c ? [argvCommand(c.command, c.argv)] : [];
      });
      if (stack.test) commands.push(shellCommand(stack.test));
      if (!commands.length) return { outcome: "inconclusive", detail: "the repository has no test command" };
      for (const command of commands) {
        const text = commandText(command);
        // pb-owned report directory and marker: a report planted by the builder in the real tree is not here.
        const r = await runTests(command, copy.repo, timeoutSec, o.signal, { reportDir: workspace.reportDir, markerMs: Date.now() });
        if (r.result.timedOut || r.result.aborted) return { outcome: "inconclusive", detail: `\`${text}\` ${r.result.timedOut ? "timed out" : "was stopped"}` };
        if (r.noTests) return { outcome: "inconclusive", detail: `\`${text}\` ran no tests: that proves nothing` };
        if (testsFailed(r.result, r.failures)) return { outcome: "disproved", detail: `\`${text}\` failed with the probe applied: the tests do check this${r.failures?.[0] ? ` (${r.failures[0].name})` : ""}` };
      }
      return { outcome: "confirmed", detail: `every test stayed green with the probe applied (${commands.map((c) => `\`${commandText(c)}\``).join(", ")})` };
    }, o.owner, CONFINED);
    if (!value) return { outcome: "inconclusive", detail: "the file changed before pb could apply the probe; pb left it alone", editedMeanwhile };
    const tampered = workspace.verifyLocked();
    if (tampered.length) return { outcome: "inconclusive", detail: `a probe command changed a locked file: ${tampered.join(", ")}`, editedMeanwhile };
    return { ...value, editedMeanwhile };
  } finally {
    workspace.cleanup();
  }
}
