/**
 * pb_explore and pb_try: questions answered from a separate, fresh context, so the session that asked stays
 * lean. pb_explore reads the code with read, grep, find and ls, and has no shell. pb_try runs code through its
 * guard (try-guard.ts): no credentials, no writes to systems outside this machine, a limit on every command.
 * Whatever an experiment changes in the project or the repositories beside it is put back: the workspace's
 * state when the first of the running experiments started is what the last one restores.
 *
 * Both are bounded by work, not time: a local model is slow, and a clock would cut off a run that is working.
 * A run ends after maxResearchSteps tool calls (it answers with what it has), or when it shows no sign of
 * life at all for HUNG_MS (a hung model server); an overall time limit is opt-in.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import type { AgentToolResult, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { STATE_DIR, readActive } from "./change.ts";
import { readConfig } from "./config.ts";
import { EXPLORER_SYSTEM, TRY_SYSTEM, explorerBrief, tryBrief } from "./prompts.ts";
import { type RunResult, runFresh } from "./runner.ts";
import { Type } from "./schema.ts";
import { TRY_GUARD_ENV, TRY_GUARD_EXTENSION, type TryGuardSettings } from "./try-guard.ts";
import { type Repo, projectRepo, restoreTo, shownPath, siblingRepos, treeId } from "./workspace.ts";

/** No streamed token, no event and no command running for this long: the model server is hung, not slow. */
const HUNG_MS = 10 * 60 * 1000;
const PAINT_MS = 500;

const answer = (text: string): AgentToolResult<undefined> => ({ content: [{ type: "text", text }], details: undefined });

/** The workspace's state before the first running experiment, restored when the last one ends. */
const experiments = { running: 0, baseline: new Map<string, { repo: Repo; tree: string }>() };

function beginExperiment(cwd: string) {
  if (experiments.running++ > 0) return;
  experiments.baseline.clear();
  for (const repo of [projectRepo(cwd), ...siblingRepos(cwd)]) {
    const tree = treeId(repo);
    if (tree) experiments.baseline.set(repo.name, { repo, tree });
  }
}

/** The files put back, once no experiment is running any more; empty while others still run. */
function endExperiment(): string[] {
  if (--experiments.running > 0) return [];
  const restored: string[] = [];
  for (const { repo, tree } of experiments.baseline.values()) {
    const now = treeId(repo);
    if (!now || now === tree) continue;
    restored.push(...restoreTo(repo, now, tree).map((f) => shownPath(repo.name, f)));
  }
  experiments.baseline.clear();
  return restored;
}

/** What the session is working on, for the fresh run's brief. */
const context = (cwd: string) => readActive(cwd)?.name;

/** Live progress: the fresh run's last step, repainted at most every PAINT_MS. */
function painter(onUpdate: ((r: AgentToolResult<undefined>) => void) | undefined) {
  let last = 0;
  return (line: string) => {
    if (!onUpdate || Date.now() - last < PAINT_MS) return;
    last = Date.now();
    onUpdate(answer(`↳ ${line}`));
  };
}

const modelOf = (ctx: ExtensionContext, configured?: string) => configured ?? (ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined);

/** The files a run read, for a caller that continues where it stopped. */
const filesRead = (r: RunResult) => [...new Set(r.toolCalls.filter((c) => c.name === "read" && typeof c.arguments.path === "string").map((c) => String(c.arguments.path)))];

/**
 * A run's outcome for the session that asked: its answer; what it had when it used up its steps (an answer,
 * not an error, so the session can follow up narrowly); or why it has nothing to give.
 */
function outcome(who: string, r: RunResult, steps: number, timeLimit: string): { text: string } | { error: string } {
  const sofar = r.text.trim();
  const read = filesRead(r);
  if (r.stoppedBy === "steps")
    return { text: `${who} used its ${steps} tool calls before finishing (maxResearchSteps). Ask a narrower question for what's missing.${read.length ? `\n\nIt read: ${read.join(", ")}` : ""}${sofar ? `\n\nWhat it had so far:\n${sofar}` : ""}` };
  if (r.stoppedBy === "idle") return { error: `${who} showed no sign of life for ${HUNG_MS / 60000} minutes: the model server may be hung.` };
  if (r.stoppedBy === "time") return { error: `${who} stopped at ${timeLimit}. Split the question into narrower ones.${sofar ? `\n\nWhat it had so far:\n${sofar}` : ""}` };
  if (r.aborted) return { error: `${who} was stopped.` };
  if (!sofar) return { error: `${who} produced no answer${r.error ? `: ${r.error}` : ""}.` };
  return { text: sofar };
}

export function registerResearch(pi: ExtensionAPI) {
  const sessionDir = (cwd: string) => {
    const dir = path.join(cwd, STATE_DIR, "research");
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  };

  pi.registerTool({
    name: "pb_explore",
    label: "Explore",
    description:
      "Answer a question about the code from a separate, read-only context and get back only the answer: where things live, how a similar feature is built, the conventions, what calls what. Use it for broad or multi-file questions when you need the conclusion; when you know the 1-3 files, read them yourself. Several calls can run in parallel.",
    parameters: Type.Object({ question: Type.String({ description: "what to find out, specific enough to answer in a short report" }) }),
    executionMode: "parallel",
    async execute(_id, params, signal, onUpdate, ctx) {
      const { config } = readConfig(ctx.cwd);
      const paint = painter(onUpdate);
      const r = await runFresh({
        cwd: ctx.cwd,
        role: "explorer",
        systemPrompt: EXPLORER_SYSTEM,
        brief: explorerBrief(params.question, config.maxResearchSteps, context(ctx.cwd)),
        prompt: "Answer the question in the attached file.",
        tools: ["read", "grep", "find", "ls"],
        model: modelOf(ctx, config.explorer.model),
        thinking: config.explorer.thinking ?? pi.getThinkingLevel(),
        timeoutMs: config.exploreTimeoutSec * 1000,
        idleMs: HUNG_MS,
        maxToolCalls: config.maxResearchSteps,
        signal,
        sessionDir: sessionDir(ctx.cwd),
        onActivity: paint,
      });
      const result = outcome("The explorer", r, config.maxResearchSteps, `exploreTimeoutSec (${config.exploreTimeoutSec}s)`);
      if ("error" in result) throw new Error(result.error);
      return answer(result.text);
    },
  });

  pi.registerTool({
    name: "pb_try",
    label: "Try",
    description:
      "When a decision needs something only running code shows (library behaviour or limits, performance, a read-only query), call pb_try with the question to settle: back come Commands, Result and Conclusion. Its shell runs without database, cloud and cluster credentials, pb refuses its writes to systems outside this machine, and anything it changes in the project is put back. Bound the goal: a run gets maxResearchSteps tool calls (40 by default). Several calls can run in parallel.",
    parameters: Type.Object({ goal: Type.String({ description: "the question to settle by running code, specific enough to settle in one go" }) }),
    executionMode: "parallel",
    async execute(_id, params, signal, onUpdate, ctx) {
      const { config } = readConfig(ctx.cwd);
      const settings: TryGuardSettings = { commandSec: config.commandTimeoutSec, runSec: config.tryTimeoutSec };
      const limits = `Limits: a command stops after ${settings.commandSec ? `${settings.commandSec}s` : "no limit"}${settings.runSec ? `; the run ends after ${settings.runSec}s` : ""}.`;
      beginExperiment(ctx.cwd);
      let r: RunResult;
      let restored: string[] = [];
      try {
        r = await runFresh({
          cwd: ctx.cwd,
          role: "trier",
          systemPrompt: TRY_SYSTEM,
          brief: tryBrief(params.goal, limits, config.maxResearchSteps, context(ctx.cwd)),
          prompt: "Settle the goal in the attached file. Scratch files go to a temporary directory outside the project.",
          tools: ["read", "grep", "find", "ls", "bash"],
          extensions: [TRY_GUARD_EXTENSION],
          env: { [TRY_GUARD_ENV]: JSON.stringify(settings) },
          model: modelOf(ctx, config.explorer.model),
          thinking: config.explorer.thinking ?? pi.getThinkingLevel(),
          timeoutMs: settings.runSec * 1000,
          idleMs: HUNG_MS,
          maxToolCalls: config.maxResearchSteps,
          signal,
          sessionDir: sessionDir(ctx.cwd),
          onActivity: painter(onUpdate),
        });
      } finally {
        restored = endExperiment();
      }
      const putBack = restored.length ? `\n\npb put back what the experiment changed in the workspace: ${restored.join(", ")}.` : "";
      if (restored.length) ctx.ui.notify(`pb put back files an experiment changed: ${restored.join(", ")}`, "warning");
      const result = outcome("The experiment", r, config.maxResearchSteps, `tryTimeoutSec (${settings.runSec}s)`);
      if ("error" in result) throw new Error(`${result.error}${putBack}`);
      return answer(`${result.text}${putBack}`);
    },
  });
}
