import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentToolResult, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { STATE_DIR, readActive } from "./change.ts";
import { readConfig } from "./config.ts";
import { EXPLORER_SYSTEM, TRY_SYSTEM, explorerBrief, tryBrief } from "./prompts.ts";
import { type Dialog, type RunResult, runFresh } from "./runner.ts";
import { Type } from "./schema.ts";
import { TRY_GUARD_ENV, TRY_GUARD_EXTENSION, type TryGuardSettings } from "./try-guard.ts";
import { git, linkInstalls, projectRepo, siblingRepos } from "./workspace.ts";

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
    // Installed dependencies are linked, not copied (privateWorkspace): an experiment stays cheap to start.
    if (path.basename(source) === ".git" || path.basename(source) === "node_modules") return false;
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
 * A scratch copy of the project and the repositories beside it, each with its installed dependencies linked in
 * from the real repository, so an experiment can import and run what the project runs. Running in a copy keeps
 * an experiment's writes out of the workspace, but it is not a sandbox: the guard asks before a change outside
 * the copy (the linked install included), and absolute paths still reach the real files.
 */
export async function privateWorkspace(cwd: string, signal?: AbortSignal): Promise<{ root: string; project: string }> {
  const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), "pb-try-"));
  const repos = [projectRepo(cwd), ...siblingRepos(cwd)];
  try {
    for (const repo of repos) {
      if (signal?.aborted) throw new Error("The experiment was stopped before its scratch copy was ready.");
      const real = fs.realpathSync(repo.root);
      // Links are dereferenced so a write through one can't reach the real workspace; a link that leaves the
      // repository (credentials, a whole directory, a device) and anything not a file or directory is skipped.
      // Distinct destinations: a sibling may legitimately be named `app`, like the project's own folder.
      const copy = path.join(root, repo.name === "." ? "project" : `sibling-${repo.name.slice(3)}`);
      await fs.promises.cp(repo.root, copy, { recursive: true, dereference: true, filter: (source) => copyable(real, source) });
      if (signal?.aborted) throw new Error("The experiment was stopped before its scratch copy was ready.");
      scratchRepo(copy);
      // Linked after the scratch commit, so the install is neither copied nor committed into the scratch repo.
      linkInstalls(real, copy);
    }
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

/** One dialog at a time: parallel experiments must not stack questions over each other in the human's UI. */
let dialogs: Promise<unknown> = Promise.resolve();

/** An experiment's question, put to the human in the session that asked; with no UI there, nobody approves it. */
function askHuman(ctx: ExtensionContext, dialog: Dialog): Promise<string | boolean | undefined> {
  if (!ctx.hasUI) return Promise.resolve(undefined);
  const next = dialogs.then(async (): Promise<string | boolean | undefined> => (dialog.method === "select" ? ctx.ui.select(dialog.title, dialog.options) : ctx.ui.confirm(dialog.title, dialog.message)));
  dialogs = next.catch(() => undefined);
  return next;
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
      "Answer a question about the code from a separate, read-only context and get back only the answer: where things live, how a similar feature is built, the conventions, what calls what. Use it for broad or multi-file questions when you need the conclusion; when you know the 1-3 files, read them yourself. It sees only the question, not this conversation: say what you already know (paths, names) and what the answer will decide. One question per call; several calls run in parallel.",
    parameters: Type.Object({ question: Type.String({ description: "what to find out, self-contained: what you already know and what the answer decides, specific enough to answer in a short report" }) }),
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
      "Settle a question by running code in a fresh context: library behaviour or limits, performance, how the project's own code or tests behave, a query. The trier writes and runs scripts in a scratch copy of the workspace with the installed dependencies linked in, and back come Commands, Result and Conclusion. It asks the human before a write to a system outside this machine, a command using their logins (a database, cloud or cluster), or a change outside the copy. It sees only the goal, not this conversation: say what you already know (paths, the hypothesis, the commands that matter) and what the result will decide. Bound the goal: a run gets maxResearchSteps tool calls (40 by default) and one wall clock (tryTimeoutSec, 1 hour by default). One question per call; several calls run in parallel.",
    parameters: Type.Object({ goal: Type.String({ description: "the question to settle by running code, self-contained: what you already know and what the result decides, specific enough to settle in one go" }) }),
    executionMode: "parallel",
    async execute(_id, params, signal, onUpdate, ctx) {
      const { config } = readConfig(ctx.cwd);
      const settings: TryGuardSettings = { commandSec: config.commandTimeoutSec, runSec: config.tryTimeoutSec, protect: [projectRepo(ctx.cwd), ...siblingRepos(ctx.cwd)].map((r) => r.root) };
      const limits = `Limits: a command stops after ${settings.commandSec ? `${settings.commandSec}s` : "no limit"}${settings.runSec ? `; the run ends after ${settings.runSec}s` : ""}.`;
      // One wall clock for the copy and the run: a deadline that starts only when the model starts lets a
      // large copy stall unnoticed. The copy is abortable between repositories; the run keeps its own timer.
      const deadline = settings.runSec > 0 ? Date.now() + settings.runSec * 1000 : undefined;
      const copying = new AbortController();
      const onAbort = () => copying.abort();
      if (signal) {
        if (signal.aborted) copying.abort();
        else signal.addEventListener("abort", onAbort, { once: true });
      }
      const copyTimer = deadline ? setTimeout(() => copying.abort(), Math.max(1, deadline - Date.now())) : undefined;
      let copy: Awaited<ReturnType<typeof privateWorkspace>>;
      try {
        copy = await privateWorkspace(ctx.cwd, copying.signal);
      } catch (e) {
        if (copying.signal.aborted && !signal?.aborted) throw new Error(`The experiment's wall clock ran out (tryTimeoutSec ${settings.runSec}s) before its scratch copy was ready.`);
        throw e;
      } finally {
        if (copyTimer) clearTimeout(copyTimer);
        signal?.removeEventListener("abort", onAbort);
      }
      let r: RunResult;
      try {
        r = await runFresh({
          cwd: copy.project,
          role: "trier",
          systemPrompt: TRY_SYSTEM,
          brief: tryBrief(params.goal, limits, config.maxResearchSteps, context(ctx.cwd)),
          prompt: "Settle the goal below.",
          tools: ["read", "grep", "find", "ls", "write", "edit", "bash"],
          extensions: [TRY_GUARD_EXTENSION],
          env: { [TRY_GUARD_ENV]: JSON.stringify(settings) },
          model: modelOf(ctx, config.explorer.model),
          thinking: config.explorer.thinking ?? pi.getThinkingLevel(),
          timeoutMs: deadline ? Math.max(1, deadline - Date.now()) : 0,
          idleMs: HUNG_MS,
          maxToolCalls: config.maxResearchSteps,
          signal,
          sessionDir: sessionDir(ctx.cwd),
          onActivity: painter(onUpdate),
          ask: (dialog) => askHuman(ctx, dialog),
        });
      } finally {
        await fs.promises.rm(copy.root, { recursive: true, force: true });
      }
      const note = "\n\npb ran this in a scratch copy of the workspace. It is not a sandbox: what the human approved ran as them.";
      const result = outcome("The experiment", r, config.maxResearchSteps, `tryTimeoutSec (${settings.runSec}s)`);
      if ("error" in result) throw new Error(`${result.error}${note}`);
      return answer(`${result.text}${note}`);
    },
  });
}
