/**
 * The fix round: P0/P1 bugs and confirmed test gaps after the review (or the findings /pb:fix names), fixed
 * once, each proven. A bug's proof is a regression test pb saw fail before the fix; a gap's is a test pb saw
 * catch the reviewer's probe. When the round's pb_done gate is green, pb reruns every proof (each must pass
 * now): a finding without a passing proof or a reason no test can cover it stays open in the report. There is
 * no second review.
 */
import type { AgentToolResult, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { type Finding, type ReviewState, appendLog, readActive, readReview, writeActive, writeReview } from "./change.ts";
import { runCommand } from "./command.ts";
import { type Config, readConfig } from "./config.ts";
import { type GateRepo, repoOfShown, runTests } from "./gate.ts";
import { safeLine } from "./markdown.ts";
import { prepareProbe, withProbe } from "./probe.ts";
import { fixPrompt } from "./prompts.ts";
import { finalReport } from "./report.ts";
import { Type } from "./schema.ts";
import { activeChange, changeRepos, cmd, post, sessionOf } from "./session.ts";
import { suspiciousCommand } from "./shell-rules.ts";
import { repoByName } from "./workspace.ts";

const reply = (t: string, terminate = false): AgentToolResult<undefined> => ({ content: [{ type: "text", text: t }], details: undefined, ...(terminate ? { terminate: true } : {}) });

/** What the auto-fix round takes on: P0/P1 bugs and confirmed gaps of any severity. */
export const autoFixItems = (findings: Finding[]): number[] =>
  findings.filter((f) => f.status === "open" && (f.kind === "gap" ? f.probeOutcome === "confirmed" : f.priority !== "P2")).map((f) => f.id);

export function startFixRound(cwd: string, name: string, review: ReviewState, items: number[], direction?: string): string {
  const next: ReviewState = { ...review, fixRound: { status: "running", attempts: 0, items, ...(direction ? { direction } : {}) } };
  for (const f of next.findings) if (items.includes(f.id)) delete f.proof;
  writeReview(cwd, name, next);
  appendLog(cwd, { type: "fix-round", change: name, items });
  return fixPrompt({ name, items: next.findings.filter((f) => items.includes(f.id)), direction });
}

/** A proof command, as the fixer wrote it: one plain command, run in the repository of the finding's file. */
function proofCommand(command: string): string {
  const c = command.trim();
  if (!c || c.length > 2000 || /[\u0000-\u001F]/.test(c)) throw new Error("command: one line of at most 2000 characters");
  if (suspiciousCommand(c)) throw new Error(`\`${c}\` chains shells or reaches the network: give one plain command that runs the test.`);
  return c;
}

/** The fix round's state, for the build session; and the finding a proof tool names, if it is one of the round's. */
function roundFinding(ctx: ExtensionContext, id: number, kind: Finding["kind"]) {
  const change = activeChange(ctx.cwd);
  if (!change || change.active.build !== sessionOf(ctx)) throw new Error("pb's fix tools record only into the fix round this session owns.");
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
    parameters: Type.Object({ finding: Type.Number(), command: Type.String({ description: "runs the regression test" }) }),
    async execute(_id, params, signal, _onUpdate, ctx) {
      const { change, review, finding } = roundFinding(ctx, params.finding, "bug");
      const command = proofCommand(params.command);
      const repo = proofRepo(ctx.cwd, finding);
      const r = await runCommand(command, repo.root, { timeoutSec: readConfig(ctx.cwd).config.gateTimeoutSec, signal });
      if (r.timedOut || r.aborted) throw new Error(`\`${command}\` ${r.timedOut ? "timed out" : "was stopped"}: that proves nothing. Make it fail quickly for the bug.`);
      if (r.ok) return reply(`\`${command}\` passes, so it doesn't show the bug. Make the test fail for the bug first (before fixing it), then call pb_red again.`);
      finding.proof = command;
      writeReview(ctx.cwd, change.name, review);
      return reply(`Seen failing: \`${command}\`. Check it fails for the bug, not a typo; then fix the code.`);
    },
  });

  pi.registerTool({
    name: "pb_probe_check",
    label: "Prove a test catches the gap",
    description: "In a pb fix round, after writing the missing test for a gap: pb applies the reviewer's probe, your test must fail; pb restores the code, it must pass.",
    parameters: Type.Object({ finding: Type.Number(), command: Type.String({ description: "runs the new test" }) }),
    async execute(_id, params, signal, _onUpdate, ctx) {
      const { change, review, finding } = roundFinding(ctx, params.finding, "gap");
      if (!finding.probe) throw new Error(`Finding ${finding.id} has no probe: if no test can cover it, say why in pb_done's untested.`);
      const command = proofCommand(params.command);
      const repos: GateRepo[] = changeRepos(ctx.cwd, change.lock);
      const prepared = prepareProbe(ctx.cwd, repos, finding.probe);
      if ("invalid" in prepared) throw new Error(`The probe no longer applies: ${prepared.invalid}. Say why in pb_done's untested if the gap can't be tested.`);
      const repo = prepared.at.repo;
      const timeoutSec = readConfig(ctx.cwd).config.gateTimeoutSec;
      const { value: caught, editedMeanwhile } = await withProbe(ctx.cwd, prepared, () => runTests(command, repo, timeoutSec, signal));
      if (editedMeanwhile) throw new Error(`${prepared.file} changed while the probe was applied: pb left it alone. Check it, then try again.`);
      if (caught.result.timedOut || caught.result.aborted) throw new Error(`\`${command}\` didn't finish with the probe applied: that proves nothing.`);
      if (caught.result.ok) return reply(`\`${command}\` still passes with the probe applied, so it doesn't catch the gap. Make the test check that behaviour, then call pb_probe_check again.`);
      const clean = await runTests(command, repo, timeoutSec, signal);
      if (!clean.result.ok) return reply(`\`${command}\` caught the probe, but it also fails without it. Make it pass on the real code, then call pb_probe_check again.`);
      finding.proof = command;
      writeReview(ctx.cwd, change.name, review);
      return reply(`Proven: \`${command}\` fails with the probe and passes without it.`);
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
      if (active && session) writeActive(ctx.cwd, { ...active, build: session, pid: process.pid });
      pi.sendUserMessage(startFixRound(ctx.cwd, change.name, review, items, direction ? safeLine(direction) : undefined));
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
    if (f.proof) {
      const r = await runCommand(f.proof, proofRepo(ctx.cwd, f).root, { timeoutSec: o.config.gateTimeoutSec, signal: o.signal });
      if (r.ok) {
        f.status = "fixed";
        continue;
      }
      missing.push(`${f.id}: its proof \`${f.proof}\` still fails`);
    } else if (f.reason) {
      f.status = "untested";
      continue;
    } else missing.push(`${f.id}: no proof yet (pb_red for a bug, pb_probe_check for a gap) and no untested reason`);
  }
  round.attempts += 1;
  if (missing.length && round.attempts < o.config.maxAttempts) {
    writeReview(ctx.cwd, o.name, review);
    return reply(`The gate is green, but these findings aren't done:\n${missing.map((m) => `- ${m}`).join("\n")}\n\nFinish them, then call pb_done again.`);
  }
  for (const f of review.findings) if (round.items.includes(f.id) && f.status === "open") f.status = "left";
  round.status = "done";
  writeReview(ctx.cwd, o.name, review);
  appendLog(ctx.cwd, { type: "fix-done", change: o.name, fixed: review.findings.filter((f) => f.status === "fixed").length, left: review.findings.filter((f) => f.status === "left").length });
  post(pi, finalReport(ctx.cwd, o.name));
  return reply("The fix round is done: pb posted the report. Stop here.", true);
}
