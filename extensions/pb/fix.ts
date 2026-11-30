/**
 * The fix round: P0/P1 bugs and confirmed test gaps after the review (or the findings /pb:fix names), fixed
 * once, each proven. A bug's proof is a regression test pb saw fail before the fix; a gap's is a test pb saw
 * catch the reviewer's probe. When the round's pb_done gate is green, pb reruns every proof (each must pass
 * now): a finding without a passing proof or a reason no test can cover it stays open in the report. There is
 * no second review.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import type { AgentToolResult, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { type Authority, type Finding, type LockedFile, type ReviewState, appendLog, buildAuthority, fixAuthority, humanAuthority, liveElsewhere, markLiveSession, readActive, readLock, readReview, sha256, writeActive, writeLock, writeReview } from "./change.ts";
import { type CommandInput, argvCommand, commandText, runCommand, shellCommand } from "./command.ts";
import { type Config, readConfig } from "./config.ts";
import { isTestPath } from "./diff-checks.ts";
import { type GateRepo, runTests } from "./gate.ts";
import { safeLine } from "./markdown.ts";
import { prepareProbe, withProbe } from "./probe.ts";
import { fixPrompt } from "./prompts.ts";
import { finalReport } from "./report.ts";
import { Type } from "./schema.ts";
import { activeChange, changeRepos, cmd, post, requireRole, sessionOf } from "./session.ts";
import { decodeTestSpec, renderTestCommand } from "./test-spec.ts";
import { stackCommands } from "./stack.ts";
import { testsFailed } from "./test-reports.ts";
import { absolutePath, changedFiles, isRepoName, isShownPath, parseShownPath, relOfShown, repoByName, repoOfShown, shownPath, snapshot } from "./workspace.ts";

const reply = (t: string, terminate = false): AgentToolResult<undefined> => ({ content: [{ type: "text", text: t }], details: undefined, ...(terminate ? { terminate: true } : {}) });

/** What the auto-fix round takes on: P0/P1 bugs and confirmed gaps of any severity. */
export const autoFixItems = (findings: Finding[]): number[] =>
  findings.filter((f) => f.status === "open" && (f.kind === "gap" ? f.probeOutcome === "confirmed" : f.priority !== "P2")).map((f) => f.id);

export function startFixRound(cwd: string, name: string, review: ReviewState, items: number[], authority: Authority, direction?: string): string {
  const next: ReviewState = { ...review, fixRound: { status: "running", attempts: 0, items, ...(direction ? { direction } : {}) } };
  for (const f of next.findings) if (items.includes(f.id)) delete f.proof;
  writeReview(cwd, name, next, authority);
  appendLog(cwd, { type: "fix-round", change: name, items });
  return fixPrompt({ name, items: next.findings.filter((f) => items.includes(f.id)), direction });
}

/** A proof: the fixer names a runner and test files; pb renders the argv from fixed templates. */
function proofCommand(raw: unknown): { command: CommandInput; proof: NonNullable<Finding["proof"]>; repo?: string } {
  const proof = decodeTestSpec(raw);
  const rendered = proof ? renderTestCommand(proof) : undefined;
  if (!proof || !rendered) throw new Error("command: one known runner and its repository-relative test files; pb builds the argv itself");
  const named = (raw as { repo?: unknown })?.repo;
  if (named !== undefined && !isRepoName(named)) throw new Error("repo: \".\" for the project, ../<name> for a sibling repository");
  return { command: argvCommand(rendered.command, rendered.argv), proof, repo: isRepoName(named) ? named : undefined };
}

/**
 * A proof is only meaningful while the test it proved stays as pb saw it. Lock every test file the fix round
 * changed, not just the ones named in the command: a suite-level command like `npm test` still binds its tests.
 */
function lockProofTests(ctx: ExtensionContext, name: string, spec?: { repo: string; files: string[] }): LockedFile[] {
  const lock = readLock(ctx.cwd, name);
  if (!lock) return [];
  const added: LockedFile[] = [];
  for (const { repo, base } of changeRepos(ctx.cwd, lock)) {
    // A repository with no acceptance command cannot hold locked tests (decodeLock enforces it). A proof there
    // is still bound by proofArtifacts on the finding itself; adding it to lock.tests would make the write throw.
    if (!lock.commands.some((c) => c.repo === repo.name)) continue;
    const current = snapshot(repo, "pb: proof tests");
    if (!current) continue;
    const rels = new Set(changedFiles(repo, base, current).filter(isTestPath));
    // Every file the proof names is bound too, even when it isn't named like a test (`node check.mjs`).
    if (spec && spec.repo === repo.name) for (const file of spec.files) rels.add(file);
    for (const rel of rels) {
      const shown = shownPath(repo.name, rel);
      // Only a path the lock's own decoder accepts may be stored: otherwise one odd test filename makes
      // readLock/readReview reject the whole state document and bricks the change.
      if (!isShownPath(shown)) continue;
      if (lock.tests.some((t) => t.path === shown)) continue;
      try {
        added.push({ path: shown, sha256: sha256(fs.readFileSync(absolutePath({ repo, rel }))) });
      } catch {
        // a file deleted meanwhile can't join the lock; the gate's lock check names it instead
      }
    }
  }
  if (added.length) {
    // A proof's tests join the same list the gate runs: lock.tests is the source, and the command's file list
    // mirrors it so the lock's read-back equality check still holds.
    const commands = lock.commands.map((c) => {
      const files = [...new Set([...c.files, ...added.filter((t) => repoOfShown(t.path) === c.repo).map((t) => relOfShown(t.path))])];
      const rendered = renderTestCommand({ runner: c.runner, files })!;
      return { ...c, files, argv: rendered.argv, command: rendered.command };
    });
    writeLock(ctx.cwd, { ...lock, tests: [...lock.tests, ...added], commands }, buildAuthority(readActive(ctx.cwd), sessionOf(ctx)));
  }
  return added;
}

/**
 * Bind a proof's files wherever they live, even in a repository that is not part of the change. `lockProofTests`
 * only sweeps `lock.repos`; a proof in another repository would otherwise have no hashes, so an edit after the
 * proof would go unnoticed and a test changed to pass could close the finding.
 */
function proofArtifacts(cwd: string, spec: { repo: string; files: string[] }): LockedFile[] {
  const repo = repoByName(cwd, spec.repo);
  if (!repo) return [];
  return spec.files.flatMap((file) => {
    const shown = shownPath(repo.name, file);
    if (!isShownPath(shown)) return [];
    try {
      return [{ path: shown, sha256: sha256(fs.readFileSync(path.join(repo.root, ...file.split("/")))) }];
    } catch {
      return [];
    }
  });
}

/** The proof's files must still be the bytes pb saw fail; otherwise the rerun proves nothing. */
function proofChanged(cwd: string, artifacts: LockedFile[] | undefined): boolean {
  return (artifacts ?? []).some((a) => {
    const at = parseShownPath(cwd, a.path);
    try {
      return !at || sha256(fs.readFileSync(absolutePath(at))) !== a.sha256;
    } catch {
      return true;
    }
  });
}

/** The fix round's state, for the build session; and the finding a proof tool names, if it is one of the round's. */
function roundFinding(ctx: ExtensionContext, id: number, kind: Finding["kind"]) {
  const change = activeChange(ctx.cwd);
  if (!change) throw new Error("No active change: start one with /pb:plan and /pb:build.");
  requireRole(change.active, sessionOf(ctx), "build");
  const review = readReview(ctx.cwd, change.name);
  if (review?.fixRound?.status !== "running") throw new Error("No fix round is running.");
  const finding = review.findings.find((f) => f.id === id);
  if (!finding || !review.fixRound.items.includes(id)) throw new Error(`Finding ${id} is not one of this round's (${review.fixRound.items.join(", ")}).`);
  if (finding.kind !== kind) throw new Error(`Finding ${id} is a ${finding.kind === "bug" ? "bug: prove it with pb_red" : "test gap: prove it with pb_probe_check"}.`);
  return { change, review, finding };
}

/** The repository a finding's proof runs in: its file's, else the project. */
const proofRepo = (cwd: string, finding: Finding) => repoByName(cwd, finding.file ? repoOfShown(finding.file) : ".") ?? repoByName(cwd, ".")!;

export function registerFix(pi: ExtensionAPI) {
  pi.registerTool({
    name: "pb_red",
    label: "Prove a bug with a failing test",
    description: "In a pb fix round, before fixing a bug: pb runs the command that runs your regression test and must see it fail.",
    parameters: Type.Object({ finding: Type.Number(), command: Type.Object({ runner: Type.String({ description: "a runner from the fix rules" }), files: Type.Array(Type.String({ description: "repository-relative paths of the regression test" })), repo: Type.Optional(Type.String({ description: 'the repository that holds the test: "." or ../<name>; defaults to the finding\'s repository' })) }) }),
    async execute(_id, params, signal, _onUpdate, ctx) {
      const { change, review, finding } = roundFinding(ctx, params.finding, "bug");
      const { command, proof, repo: named } = proofCommand(params.command);
      const text = commandText(command);
      const repo = (named === undefined ? undefined : repoByName(ctx.cwd, named)) ?? proofRepo(ctx.cwd, finding);
      const r = await runTests(command, repo, readConfig(ctx.cwd).config.gateTimeoutSec, signal);
      if (r.result.timedOut || r.result.aborted) throw new Error(`\`${text}\` ${r.result.timedOut ? "timed out" : "was stopped"}: that proves nothing. Make it fail quickly for the bug.`);
      if (r.noTests) return reply(`\`${text}\` ran no tests: that proves nothing. Point it at the regression test.`);
      if (!testsFailed(r.result, r.failures)) return reply(`\`${text}\` passes, so it doesn't show the bug. Make the test fail for the bug first (before fixing it), then call pb_red again.`);
      finding.proof = proof;
      finding.proofRepo = repo.name;
      finding.proofFiles = proofArtifacts(ctx.cwd, { repo: repo.name, files: proof.files });
      lockProofTests(ctx, change.name, { repo: repo.name, files: proof.files });
      writeReview(ctx.cwd, change.name, review, fixAuthority(readActive(ctx.cwd), sessionOf(ctx)));
      return reply(`Seen failing: \`${text}\`. Check it fails for the bug, not a typo; then fix the code.`);
    },
  });

  pi.registerTool({
    name: "pb_probe_check",
    label: "Prove a test catches the gap",
    description: "In a pb fix round, after writing the missing test for a gap: pb applies the reviewer's probe, your test must fail; pb restores the code, it must pass.",
    parameters: Type.Object({ finding: Type.Number(), command: Type.Object({ runner: Type.String({ description: "a runner from the fix rules" }), files: Type.Array(Type.String({ description: "repository-relative paths of the new test" })), repo: Type.Optional(Type.String({ description: 'the repository that holds the test: "." or ../<name>; defaults to the probe\'s repository' })) }) }),
    async execute(_id, params, signal, _onUpdate, ctx) {
      const { change, review, finding } = roundFinding(ctx, params.finding, "gap");
      if (!finding.probe) throw new Error(`Finding ${finding.id} has no probe: leave it open and say why in your final message; pb keeps it open.`);
      const { command, proof, repo: named } = proofCommand(params.command);
      const text = commandText(command);
      const repos: GateRepo[] = changeRepos(ctx.cwd, change.lock);
      const prepared = prepareProbe(ctx.cwd, repos, finding.probe);
      if ("invalid" in prepared) throw new Error(`The probe no longer applies: ${prepared.invalid}. Leave the finding open and say why in your final message; pb keeps it open.`);
      const probeRepo = prepared.at.repo;
      const testRepo = (named === undefined ? undefined : repoByName(ctx.cwd, named)) ?? probeRepo;
      const repo = probeRepo;
      const { config } = readConfig(ctx.cwd);
      const timeoutSec = config.gateTimeoutSec;
      const stack = stackCommands(repo.root, repo.name, config);
      // A probe that breaks the build makes any test fail for the wrong reason: prove the build first, with the
      // probe still applied, just as the reviewer's probe verdict does.
      const { value: checked, editedMeanwhile } = await withProbe(ctx.cwd, prepared, async () => {
        if (stack.build) {
          const built = await runCommand(shellCommand(stack.build), repo.root, { timeoutSec, signal });
          if (built.timedOut || built.aborted) return { stopped: built.timedOut ? "timed out" : "was stopped" } as const;
          if (!built.ok) return { buildFailed: true } as const;
        }
        return { ran: await runTests(command, testRepo, timeoutSec, signal) } as const;
      }, sessionOf(ctx));
      if (!checked) throw new Error(`${prepared.file} changed before pb could apply the probe: pb left it alone. Check it, then try again.`);
      if (editedMeanwhile) throw new Error(`${prepared.file} changed while the probe was applied: pb left it alone. Check it, then try again.`);
      if ("stopped" in checked) throw new Error(`The build ${checked.stopped} with the probe applied: that proves nothing.`);
      if ("buildFailed" in checked) return reply(`The build fails with the probe applied, so a failing test doesn't show the gap: fix the probe's edit or make the test check the behaviour, then call pb_probe_check again.`);
      const caught = checked.ran;
      if (caught.result.timedOut || caught.result.aborted) throw new Error(`\`${text}\` didn't finish with the probe applied: that proves nothing.`);
      if (caught.noTests) return reply(`\`${text}\` ran no tests with the probe applied: that proves nothing. Point it at the new test.`);
      if (!testsFailed(caught.result, caught.failures)) return reply(`\`${text}\` still passes with the probe applied, so it doesn't catch the gap. Make the test check that behaviour, then call pb_probe_check again.`);
      const clean = await runTests(command, testRepo, timeoutSec, signal);
      if (clean.noTests) return reply(`\`${text}\` ran no tests without the probe either: that proves nothing.`);
      if (testsFailed(clean.result, clean.failures)) return reply(`\`${text}\` caught the probe, but it also fails without it. Make it pass on the real code, then call pb_probe_check again.`);
      finding.proof = proof;
      finding.proofRepo = testRepo.name;
      finding.proofFiles = proofArtifacts(ctx.cwd, { repo: testRepo.name, files: proof.files });
      lockProofTests(ctx, change.name, { repo: testRepo.name, files: proof.files });
      writeReview(ctx.cwd, change.name, review, fixAuthority(readActive(ctx.cwd), sessionOf(ctx)));
      return reply(`Proven: \`${text}\` fails with the probe and passes without it.`);
    },
  });

  pi.registerCommand(cmd("fix"), {
    description: "Fix review findings in this session: by number (e.g. 2 4), else every open one; text after the numbers directs the fixes.",
    handler: async (args, ctx) => {
      const change = activeChange(ctx.cwd);
      if (!change) return ctx.ui.notify(`No active change: /${cmd("plan")} <what> starts one.`, "warning");
      const review = readReview(ctx.cwd, change.name);
      if (!review) return ctx.ui.notify(`${change.name} has no review yet: /${cmd("review")}.`, "warning");
      if (!ctx.isIdle()) return ctx.ui.notify("Pi is busy: wait for the current turn to finish.", "warning");
      const tokens = args.trim().split(/\s+/).filter(Boolean);
      const ids: number[] = [];
      while (tokens.length && /^\d+(,\d+)*,?$/.test(tokens[0])) ids.push(...tokens.shift()!.split(",").filter(Boolean).map(Number));
      const direction = tokens.join(" ");
      const fixable = (f: Finding) => !["fixed", "disproved", "untested"].includes(f.status);
      const items = ids.length ? review.findings.filter((f) => ids.includes(f.id) && fixable(f)).map((f) => f.id) : review.findings.filter((f) => f.status === "open").map((f) => f.id);
      const unknown = ids.filter((id) => !items.includes(id));
      if (unknown.length) ctx.ui.notify(`Not fixable here (already fixed, disproved, or no such finding): ${unknown.join(", ")}.`, "warning");
      if (!items.length) return ctx.ui.notify("No open finding to fix.", "info");
      const session = sessionOf(ctx);
      const active = readActive(ctx.cwd);
      if (!session) return ctx.ui.notify("pb needs a saved session to fix findings in it.", "warning");
      if (!active) return ctx.ui.notify("No active change.", "warning");
      if (liveElsewhere(active, session)) return ctx.ui.notify(`${change.name} is being worked on in another session.`, "warning");
      markLiveSession(session);
      writeActive(ctx.cwd, { ...active, build: session, pid: process.pid }, humanAuthority(session));
      pi.sendUserMessage(startFixRound(ctx.cwd, change.name, review, items, humanAuthority(session, true), direction ? safeLine(direction) : undefined));
    },
  });
}

/**
 * The round's pb_done saw a green gate: rerun each proof (it must pass now); a finding still without a passing
 * proof or a reason goes back to the fixer until its attempts run out, then stays open in the report.
 */
export async function finishFixRound(pi: ExtensionAPI, ctx: ExtensionContext, o: { name: string; config: Config; report: string; signal?: AbortSignal }): Promise<AgentToolResult<undefined>> {
  const review = readReview(ctx.cwd, o.name)!;
  const round = review.fixRound!;
  const missing: string[] = [];
  for (const f of review.findings.filter((x) => round.items.includes(x.id))) {
    if (f.proof && !proofChanged(ctx.cwd, f.proofFiles)) {
      const { command } = proofCommand(f.proof);
      const repo = repoByName(ctx.cwd, f.proofRepo ?? ".") ?? proofRepo(ctx.cwd, f);
      const r = await runTests(command, repo, o.config.gateTimeoutSec, o.signal);
      if (!r.noTests && !testsFailed(r.result, r.failures)) {
        f.status = "fixed";
        continue;
      }
      missing.push(`${f.id}: its proof \`${commandText(command)}\` ${r.noTests ? "ran no tests" : "still fails"}`);
    } else if (f.proof) missing.push(`${f.id}: the files its proof ran against changed after pb saw them`);
    else missing.push(`${f.id}: no proof yet (pb_red for a bug, pb_probe_check for a gap)`);
  }
  round.attempts += 1;
  if (missing.length && round.attempts < o.config.maxAttempts) {
    // An unproven round item stays blocking, whatever status the reviewer gave it.
    for (const f of review.findings) if (round.items.includes(f.id) && f.status !== "fixed") f.status = "open";
    writeReview(ctx.cwd, o.name, review, fixAuthority(readActive(ctx.cwd), sessionOf(ctx)));
    return reply(`The gate is green, but these findings aren't done:\n${missing.map((m) => `- ${m}`).join("\n")}\n\nFinish them, then call pb_done again.`);
  }
  for (const f of review.findings) if (round.items.includes(f.id) && f.status !== "fixed") f.status = "left";
  round.status = "done";
  writeReview(ctx.cwd, o.name, review, fixAuthority(readActive(ctx.cwd), sessionOf(ctx)));
  appendLog(ctx.cwd, { type: "fix-done", change: o.name, fixed: review.findings.filter((f) => f.status === "fixed").length, left: review.findings.filter((f) => f.status === "left").length });
  post(pi, finalReport(ctx.cwd, o.name));
  return reply("The fix round is done: pb posted the report. Stop here.", true);
}
