import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentToolResult, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { STATE_DIR, readActive } from "./change.ts";
import { readConfig } from "./config.ts";
import { EXPLORER_SYSTEM, TRY_SYSTEM, explorerBrief, tryBrief } from "./prompts.ts";
import { type RunResult, runFresh } from "./runner.ts";
import { Type } from "./schema.ts";
import { TRY_GUARD_ENV, TRY_GUARD_EXTENSION, type TryGuardSettings } from "./try-guard.ts";
import { git, projectRepo, siblingRepos } from "./workspace.ts";

/** No streamed token, no event and no command running for this long: the model server is hung, not slow. */
const HUNG_MS = 10 * 60 * 1000;
const PAINT_MS = 500;

const answer = (text: string): AgentToolResult<undefined> => ({ content: [{ type: "text", text }], details: undefined });

const inside = (root: string, target: string) => {
  const rel = path.relative(root, target);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
};

/** A copy entry must be a regular file or directory, or a link that stays inside the repository. */
function copyable(root: string, source: string): boolean {
  try {
    const entry = fs.lstatSync(source);
    // No git metadata is copied: a `.git` pointer or a verbatim config with `core.worktree`/`core.hooksPath`
    // would let the trier's git read and write the real workspace. Each copy gets a fresh repository instead.
    if (path.basename(source) === ".git") return false;
    if (entry.isSymbolicLink()) {
      const target = fs.realpathSync(source);
      if (!inside(root, target)) return false;
      // A link to this directory (or an ancestor) makes a recursive copy loop forever.
      if (target === root || root.startsWith(`${target}${path.sep}`)) return false;
      const real = fs.statSync(target);
      return real.isFile() || real.isDirectory();
    }
    return entry.isFile() || entry.isDirectory();
  } catch {
    return false;
  }
}

/** Initialize a fresh repository in a scratch copy: only local, safe config, and one commit so git has a HEAD. */
function scratchRepo(copy: string): void {
  git(copy, ["init", "-q"]);
  // Written from scratch: a global template or config cannot slip a hook, helper or worktree override in.
  fs.writeFileSync(path.join(copy, ".git/config"), "[core]\n\trepositoryformatversion = 0\n\tbare = false\n\tlogallrefupdates = true\n\thooksPath = /dev/null\n[credential]\n\thelper =\n");
  // An explicit local worktree also wins over a `core.worktree` in the user's global config.
  git(copy, ["config", "--local", "core.worktree", copy]);
  git(copy, ["add", "-A"]);
  git(copy, ["-c", "user.name=pb", "-c", "user.email=pb@localhost", "commit", "--allow-empty", "-qm", "scratch copy"]);
}

/**
 * A scratch copy of the project and the repositories beside it. A trier gets no write or edit tool: all its
 * changes come through the shell, whose targets pb cannot know. Running in a copy keeps an experiment's writes
 * out of the workspace, but it is not a sandbox: absolute paths still reach the real files, so the promise is a
 * scratch copy, never isolation.
 */
export async function privateWorkspace(cwd: string): Promise<{ root: string; project: string }> {
  const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), "pb-try-"));
  const repos = [projectRepo(cwd), ...siblingRepos(cwd)];
  try {
    await Promise.all(
      repos.map(async (repo) => {
        const real = fs.realpathSync(repo.root);
        // Links are dereferenced so a write through one can't reach the real workspace; a link that leaves the
        // repository (credentials, a whole directory, a device) and anything not a file or directory is skipped.
        // Distinct destinations: a sibling may legitimately be named `app`, like the project's own folder.
        const copy = path.join(root, repo.name === "." ? "project" : `sibling-${repo.name.slice(3)}`);
        await fs.promises.cp(repo.root, copy, { recursive: true, dereference: true, filter: (source) => copyable(real, source) });
        scratchRepo(copy);
      }),
    );
  } catch (e) {
    await fs.promises.rm(root, { recursive: true, force: true });
    throw e;
  }
  return { root, project: path.join(root, "project") };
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
      "When a decision needs something only running code shows (library behaviour or limits, performance, a read-only query), call pb_try with the question to settle: back come Commands, Result and Conclusion. Its shell runs in a scratch copy of the workspace, not a sandbox: commands still run as you, with your environment and filesystem access, so keep secrets out of the experiment. pb refuses its writes to systems outside this machine and stops a command at its limit. Bound the goal: a run gets maxResearchSteps tool calls (40 by default). Several calls can run in parallel.",
    parameters: Type.Object({ goal: Type.String({ description: "the question to settle by running code, specific enough to settle in one go" }) }),
    executionMode: "parallel",
    async execute(_id, params, signal, onUpdate, ctx) {
      const { config } = readConfig(ctx.cwd);
      const settings: TryGuardSettings = { commandSec: config.commandTimeoutSec, runSec: config.tryTimeoutSec };
      const limits = `Limits: a command stops after ${settings.commandSec ? `${settings.commandSec}s` : "no limit"}${settings.runSec ? `; the run ends after ${settings.runSec}s` : ""}.`;
      const copy = await privateWorkspace(ctx.cwd);
      let r: RunResult;
      try {
        r = await runFresh({
          cwd: copy.project,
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
        await fs.promises.rm(copy.root, { recursive: true, force: true });
      }
      const note = "\n\npb ran this in a scratch copy of the workspace. It is not a sandbox: the experiment still ran as you, with your environment and filesystem access.";
      const result = outcome("The experiment", r, config.maxResearchSteps, `tryTimeoutSec (${settings.runSec}s)`);
      if ("error" in result) throw new Error(`${result.error}${note}`);
      return answer(`${result.text}${note}`);
    },
  });
}
