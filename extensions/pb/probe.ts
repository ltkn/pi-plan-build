/**
 * Probes: a reviewer's claim that a test is missing, checked by a program before anyone acts on it. pb (never
 * the reviewer) applies the probe, an exact-text change to a line the change itself added or modified in a
 * source file, builds and runs the tests, and restores the file whatever happens. A tests-still-green run
 * confirms the gap; a failing test disproves it; a broken build or a timeout proves nothing.
 *
 * The probe touches the working tree for the length of one run, so the original is kept in a recovery record
 * while it is applied: a Pi killed mid-probe gets its file back at the next session start. A file edited
 * meanwhile (by the human) is never overwritten: pb names it instead.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { type Probe, STATE_DIR, sha256 } from "./change.ts";
import { runCommand } from "./command.ts";
import type { Config } from "./config.ts";
import { isTestPath } from "./diff-checks.ts";
import { type GateRepo, runTests } from "./gate.ts";
import { stackCommands } from "./stack.ts";
import { type Located, absolutePath, changedLines, diffText, parseShownPath, shownPath, snapshot } from "./workspace.ts";

export type ProbeOutcome = "confirmed" | "disproved" | "inconclusive";

export interface PreparedProbe {
  at: Located;
  file: string;
  original: string;
  probed: string;
}

const recoveryFile = (cwd: string) => path.join(cwd, STATE_DIR, "probe-pending.json");

/**
 * A probe's size limits. Its new text runs inside the project's tests, so it carries the same trust as the
 * builder's own code; a mutation is small, and anything larger is not a probe.
 */
const MAX_PROBE_OLD = 2000;
const MAX_PROBE_NEW = 500;

/** A probe checked against the rules: in a source file of the change, its old text once, on a line the change added. */
export function prepareProbe(cwd: string, repos: GateRepo[], probe: Probe): PreparedProbe | { invalid: string } {
  if (typeof probe?.old !== "string" || typeof probe.new !== "string" || !probe.old || probe.old === probe.new) return { invalid: "a probe needs an old text and a different new one" };
  if (probe.old.length > MAX_PROBE_OLD || probe.new.length > MAX_PROBE_NEW) return { invalid: `old is at most ${MAX_PROBE_OLD} characters and new at most ${MAX_PROBE_NEW}: a probe is a small mutation` };
  const at = parseShownPath(cwd, probe.file);
  if (!at) return { invalid: "not a path in the project or a repository beside it" };
  const file = shownPath(at.repo.name, at.rel);
  if (isTestPath(at.rel)) return { invalid: `${file} is a test file: a probe breaks the code, never the tests` };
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
  let touches = false;
  for (let l = startLine; l <= endLine && !touches; l++) touches = added.has(l);
  if (!touches) return { invalid: `the old text is not on a line this change added or modified in ${file}` };
  return { at, file, original, probed: `${original.slice(0, first)}${probe.new}${original.slice(first + probe.old.length)}` };
}

/** Run `fn` with the probe applied; the file is restored afterwards unless someone edited it meanwhile. */
export async function withProbe<T>(cwd: string, p: PreparedProbe, fn: () => Promise<T>): Promise<{ value: T; editedMeanwhile: boolean }> {
  const target = absolutePath(p.at);
  const probedHash = sha256(p.probed);
  fs.mkdirSync(path.dirname(recoveryFile(cwd)), { recursive: true });
  fs.writeFileSync(recoveryFile(cwd), JSON.stringify({ file: target, original: p.original, probedHash }));
  fs.writeFileSync(target, p.probed);
  let restored = false;
  let value: T;
  try {
    value = await fn();
  } finally {
    restored = restoreProbe(target, p.original, probedHash);
    fs.rmSync(recoveryFile(cwd), { force: true });
  }
  return { value, editedMeanwhile: !restored };
}

/** Put the original back if the file still holds the probed text; false when it was edited meanwhile. */
function restoreProbe(target: string, original: string, probedHash: string): boolean {
  let now: string;
  try {
    now = fs.readFileSync(target, "utf8");
  } catch {
    return false;
  }
  if (sha256(now) !== probedHash) return false;
  fs.writeFileSync(target, original);
  return true;
}

/** At session start: a probe a killed Pi left applied is undone; a file edited since is named, never overwritten. */
export function recoverPendingProbe(cwd: string): string | undefined {
  const file = recoveryFile(cwd);
  if (!fs.existsSync(file)) return undefined;
  let record: { file?: unknown; original?: unknown; probedHash?: unknown };
  try {
    record = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    fs.rmSync(file, { force: true });
    return undefined;
  }
  fs.rmSync(file, { force: true });
  if (typeof record.file !== "string" || typeof record.original !== "string" || typeof record.probedHash !== "string") return undefined;
  const located = parseShownPath(cwd, path.relative(fs.realpathSync(cwd), record.file).split(path.sep).join("/"));
  if (!located || absolutePath(located) !== record.file) return undefined;
  return restoreProbe(record.file, record.original, record.probedHash)
    ? `pb put back ${record.file}: a review's probe was still applied when Pi stopped.`
    : `pb found a review's probe interrupted in ${record.file}, but the file changed since: check it by hand.`;
}

/**
 * The probe's verdict: the build must pass with it applied (else nothing is proven); then the scoped tests
 * (the change's locked tests) and, if they stay green, the repository's whole suite.
 */
export async function runProbe(o: { cwd: string; config: Config; repos: GateRepo[]; probe: PreparedProbe; lockCommand?: string; signal?: AbortSignal }): Promise<{ outcome: ProbeOutcome; detail: string; editedMeanwhile: boolean }> {
  const repo = o.probe.at.repo;
  const stack = stackCommands(repo.root, repo.name, o.config);
  const timeoutSec = o.config.gateTimeoutSec;
  const { value, editedMeanwhile } = await withProbe(o.cwd, o.probe, async (): Promise<{ outcome: ProbeOutcome; detail: string }> => {
    if (stack.build) {
      const b = await runCommand(stack.build, repo.root, { timeoutSec, signal: o.signal });
      if (!b.ok) return { outcome: "inconclusive", detail: "the build failed with the probe applied, so it proves nothing" };
    }
    const commands = [o.lockCommand, stack.test].filter((c, i, all): c is string => !!c && all.indexOf(c) === i);
    if (!commands.length) return { outcome: "inconclusive", detail: "the repository has no test command" };
    for (const command of commands) {
      const r = await runTests(command, repo, timeoutSec, o.signal);
      if (r.result.timedOut || r.result.aborted) return { outcome: "inconclusive", detail: `\`${command}\` ${r.result.timedOut ? "timed out" : "was stopped"}` };
      if (!r.result.ok) return { outcome: "disproved", detail: `\`${command}\` failed with the probe applied: the tests do check this${r.failures?.[0] ? ` (${r.failures[0].name})` : ""}` };
    }
    return { outcome: "confirmed", detail: `every test stayed green with the probe applied (${commands.map((c) => `\`${c}\``).join(", ")})` };
  });
  return { ...value, editedMeanwhile };
}
