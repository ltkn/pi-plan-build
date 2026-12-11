import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentToolResult, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { askConfirm, askSelect } from "./ask.ts";
import { STATE_DIR, readActive } from "./change.ts";
import { readConfig } from "./config.ts";
import { EXPLORER_SYSTEM, explorerBrief, trierFinalTurn, trierSystem, tryBrief } from "./prompts.ts";
import { copyPointers, pointersIn } from "./pointers.ts";
import { type Dialog, type RunResult, recordFreshRun, runFresh } from "./runner.ts";
import { Type } from "./schema.ts";
import { workingSandbox } from "./sandbox.ts";
import { TRY_GUARD_ENV, TRY_GUARD_EXTENSION, type TryGuardSettings, trySandboxRoots } from "./try-guard.ts";
import { type Repo, git, linkInstalls, projectRepo, split0, tryGit } from "./workspace.ts";
import { pbToolRenderers, workspaceSiblings } from "./session.ts";

/** No streamed token, no event and no command running for this long: the model server is hung, not slow. */
const HUNG_MS = 10 * 60 * 1000;
const PAINT_MS = 500;
const ABORTED = "The experiment was stopped before its scratch copy was ready.";
/** How often a long measurement loop looks at the stop signal, so a stopped experiment doesn't measure to the end. */
const ABORT_EVERY = 500;

/** More than this is an archive, not a workspace: copying it would fill the disk before the experiment starts. */
export const MAX_COPY_BYTES = 2 * 1024 * 1024 * 1024;

/** How deep a copy follows submodules. Working trees nested deeper than this are not workspaces to experiment in. */
const MAX_SUBMODULE_DEPTH = 3;

/** The bytes one copy may take: a bound, and what of it is still unspent over a repository and its submodules. */
export interface CopyBudget {
  /** The whole bound for one copy, which is what a refusal names however much has been spent. */
  limit: number;
  /** What the bound still allows, spent by a repository and the submodules inside it together. */
  left: number;
}

/** The bound for one copy, nothing spent against it yet. */
export const copyBudget = (limit = MAX_COPY_BYTES): CopyBudget => ({ limit, left: limit });

const fileSize = (bytes: number): string =>
  bytes >= 1024 ** 3 ? `${(bytes / 1024 ** 3).toFixed(1)} GB` : bytes >= 1024 ** 2 ? `${Math.round(bytes / 1024 ** 2)} MB` : bytes >= 1024 ? `${Math.round(bytes / 1024)} KB` : `${bytes} bytes`;

const answer = (text: string): AgentToolResult<undefined> => ({ content: [{ type: "text", text }], details: undefined });

/**
 * How one path git listed travels into the copy: a file's bytes, or a link to a folder inside the repository,
 * recreated as a link so a relative one still resolves in the copy.
 *
 * `.git` never travels: a pointer or a verbatim config with `core.worktree` or `core.hooksPath` would let the
 * trier's git read and write the real workspace, and each copy gets a fresh repository instead. An install never:
 * it is linked, not copied, so an experiment stays cheap to start. A link that leaves the repository
 * (credentials, a whole directory), a broken link, and anything that is not a file or an in-repo folder are
 * skipped: a copy is a working tree, not a container for everything a path could point at. A FIFO, a socket or a
 * device is not a file.
 */
type CopyEntry = { rel: string; kind: "file"; mode: number; size: number } | { rel: string; kind: "link"; to: string };

/** A listed or recorded name that can name a path inside a repository: relative, cleaned, and never empty. */
const listedInside = (rel: string): boolean => !!rel && !path.isAbsolute(rel) && !rel.split("/").some((p) => p === "" || p === "..");

/**
 * Where a resolved path belongs inside a repository: its name there, or undefined when it is the repository
 * itself or lies outside it. The repository is measured by its real path, so a path is judged by where it lands;
 * a copy of the repository inside itself would never end.
 */
function insideRepository(root: string, target: string): string | undefined {
  const where = path.relative(fs.realpathSync(root), target);
  return where === "" || where.startsWith("..") || path.isAbsolute(where) ? undefined : where;
}

function copyEntry(root: string, rel: string): CopyEntry | undefined {
  // A listed name is repository-relative by construction; anything else is not something pb was told to copy.
  const parts = rel.split("/");
  if (!listedInside(rel) || parts.some((p) => p === ".git" || p === "node_modules")) return undefined;
  const abs = path.join(root, ...parts);
  try {
    const listed = fs.lstatSync(abs);
    // The bytes and bits that matter are the ones that travel: a link carries what it points at.
    if (!listed.isSymbolicLink()) return listed.isFile() ? { rel, kind: "file", mode: listed.mode, size: listed.size } : undefined;
    // A link that leaves the repository, or that points at the repository itself, is not part of it.
    const where = insideRepository(root, fs.realpathSync(abs));
    if (where === undefined) return undefined;
    const real = fs.statSync(path.join(root, ...where.split("/")));
    return real.isDirectory() ? { rel, kind: "link", to: where } : real.isFile() ? { rel, kind: "file", mode: real.mode, size: real.size } : undefined;
  } catch {
    return undefined; // gone since git listed it, or a link that goes nowhere
  }
}

/** The paths git records as submodules (gitlinks). A file listing names one and never lists what is inside it. */
function submodulePaths(root: string): string[] {
  return split0(tryGit(root, ["ls-files", "-z", "--cached", "-s"]))
    .filter((record) => record.startsWith("160000 "))
    .map((record) => record.slice(record.indexOf("\t") + 1))
    .filter(listedInside)
    .sort();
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
 * One repository's own files into `copy`: tracked, plus untracked and not ignored, exactly as git lists them.
 * What `.gitignore` hides (build output, a virtualenv, data and model files) never travels, and neither does
 * anything a raw recursive copy would follow. The listing and the sizes are read before the first byte is
 * written, so an oversized repository is refused rather than half-copied. A recorded submodule comes as its own
 * working files, without its git metadata, spending what the repository's byte bound still allows.
 */
export async function copyRepositoryFiles(root: string, copy: string, name: string, signal?: AbortSignal, budget = copyBudget(), depth = 0): Promise<void> {
  const listed = split0(git(root, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"]));
  const files: { rel: string; mode: number; link?: string }[] = [];
  let total = 0;
  for (const [i, rel] of listed.entries()) {
    // Measuring a huge repository is itself the slow part the bound exists to avoid: the stop is felt here too.
    if (i % ABORT_EVERY === 0 && signal?.aborted) throw new Error(ABORTED);
    const entry = copyEntry(root, rel);
    if (!entry) continue;
    // A link to a folder carries no bytes of its own: the files it leads to are listed beside it.
    if (entry.kind === "link") files.push({ rel, mode: 0, link: entry.to });
    else {
      total += entry.size;
      files.push({ rel, mode: entry.mode });
    }
  }
  if (total > budget.left)
    throw new Error(`${name === "." ? "the project" : name} would copy ${files.length} files totalling ${fileSize(total)} into the experiment, over pb's ${fileSize(budget.limit)} bound for one copy${depth > 0 ? ` — ${name} is a submodule, and a repository and its submodules spend that bound together (${fileSize(budget.limit - budget.left)} of it spent above)` : ""}. Narrow \`workspace\` in .pi/pb/config.json to the repositories the question needs, or ignore what it doesn't.`);
  const made = new Set<string>();
  for (const f of files) {
    if (signal?.aborted) throw new Error(ABORTED);
    const dest = path.join(copy, ...f.rel.split("/"));
    if (!made.has(path.dirname(dest))) {
      await fs.promises.mkdir(path.dirname(dest), { recursive: true });
      made.add(path.dirname(dest));
    }
    if (f.link !== undefined) {
      // Relative, so a folder link inside the copy still leads inside the copy.
      await fs.promises.symlink(path.relative(path.dirname(dest), path.join(copy, ...f.link.split("/"))), dest);
      continue;
    }
    const source = path.join(root, ...f.rel.split("/"));
    await fs.promises.copyFile(source, dest);
    // The copy carries the source's permission bits whatever the platform's copy would have done: a script the
    // project runs stays runnable, and a file that was unreadable by others doesn't gain readers in the copy.
    await fs.promises.chmod(dest, f.mode & 0o777);
  }
  budget.left -= total;
  if (depth >= MAX_SUBMODULE_DEPTH) return;
  for (const rel of submodulePaths(root)) {
    if (signal?.aborted) throw new Error(ABORTED);
    const source = path.join(root, ...rel.split("/"));
    // A recorded submodule is followed only where one actually is: a folder of this repository, reached without
    // following a link. A link in its place, or a folder that resolves outside the repository, is somebody else's
    // tree — held to the rule every other link is — and its files would travel as though the project owned them.
    let checkout: string;
    try {
      if (fs.lstatSync(source).isSymbolicLink()) continue;
      checkout = fs.realpathSync(source);
    } catch {
      continue; // never checked out, or gone since git listed it
    }
    if (insideRepository(root, checkout) === undefined) continue;
    // A folder that lost its git metadata is only a folder: there is no repository there to follow.
    if (!fs.existsSync(path.join(checkout, ".git"))) continue;
    await copyRepositoryFiles(checkout, path.join(copy, ...rel.split("/")), `${name}/${rel}`, signal, budget, depth + 1);
  }
}

/**
 * A scratch copy of the project and the repositories `workspace` names, each with its installed dependencies
 * linked in from the real repository, so an experiment can import and run what the project runs. Running in a
 * copy keeps an experiment's writes out of the workspace, but it is not a sandbox: the guard asks before a change
 * outside the copy (the linked install included), and absolute paths still reach the real files.
 */
export async function privateWorkspace(cwd: string, signal?: AbortSignal, repos?: Repo[]): Promise<{ root: string; project: string }> {
  const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), "pb-try-"));
  // The repositories to copy, project first; the configured siblings by default. A caller that knows more
  // (a lock naming a sibling `workspace` doesn't) passes its own list rather than copying a tree it won't judge.
  const all = repos ?? [projectRepo(cwd), ...workspaceSiblings(cwd)];
  try {
    for (const repo of all) {
      if (signal?.aborted) throw new Error(ABORTED);
      const real = fs.realpathSync(repo.root);
      // Distinct destinations: a sibling may legitimately be named `app`, like the project's own folder.
      const copy = path.join(root, repo.name === "." ? "project" : `sibling-${repo.name.slice(3)}`);
      await copyRepositoryFiles(real, copy, repo.name, signal);
      if (signal?.aborted) throw new Error(ABORTED);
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
export function painter(onUpdate: ((r: AgentToolResult<undefined>) => void) | undefined) {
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

/** The dialog names the command; the ping carries only pb's reason from the first line. */
const questionReason = (title: string): string =>
  title
    .split("\n")[0]
    .replace(/^pb_try wants to run\s+/, "")
    .replace(/:\s*$/, "") || "a question";

/** One dialog at a time: parallel experiments must not stack questions over each other in the human's UI. */
let dialogs: Promise<unknown> = Promise.resolve();

/** An experiment's question, put to the human in the session that asked; with no UI there, nobody approves it. */
export function askHuman(ctx: ExtensionContext, dialog: Dialog): Promise<string | boolean | undefined> {
  if (!ctx.hasUI) return Promise.resolve(undefined);
  const next = dialogs.then(async (): Promise<string | boolean | undefined> => {
    // The guard is silent on the other side of RPC: this is where the question reaches the human, so this is
    // where it is pinged. Only pb's own title reaches the notification, never the command text in the dialog.
    const body = `asks you about ${questionReason(dialog.title)}`;
    return dialog.method === "select"
      ? askSelect(ctx, { title: dialog.title, options: dialog.options, body })
      : askConfirm(ctx, { title: dialog.title, message: dialog.message, body });
  });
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
    ...pbToolRenderers("pb_explore"),
    executionMode: "parallel",
    async execute(_id, params, signal, onUpdate, ctx) {
      const { config } = readConfig(ctx.cwd);
      const paint = painter(onUpdate);
      const r = await runFresh({
        cwd: ctx.cwd,
        role: "explorer",
        systemPrompt: EXPLORER_SYSTEM,
        brief: explorerBrief(params.question, config.maxResearchSteps, context(ctx.cwd), pointersIn(ctx.cwd, [params.question])),
        transport: "sdk",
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
      recordFreshRun(pi, ctx.cwd, "explorer", r);
      const result = outcome("The explorer", r, config.maxResearchSteps, `exploreTimeoutSec (${config.exploreTimeoutSec}s)`);
      if ("error" in result) throw new Error(result.error);
      return answer(result.text);
    },
  });

  pi.registerTool({
    name: "pb_try",
    label: "Try",
    description:
      "Settle a question by running code in a fresh context: library behaviour or limits, performance, how the project's own code or tests behave, a query. The trier writes and runs scripts in a scratch copy of the workspace with the installed dependencies linked in, and back come Commands, Result and Conclusion. It asks the human before a write to a system outside this machine or a command using their logins (a database, cloud or cluster); a write outside the copy is refused by the OS sandbox where the machine has one, and asked about where it doesn't. It sees only the goal, not this conversation: say what you already know (paths, the hypothesis, the commands that matter) and what the result will decide. Bound the goal: a run gets maxResearchSteps tool calls (40 by default) and one wall clock (tryTimeoutSec, 1 hour by default). One question per call; several calls run in parallel.",
    parameters: Type.Object({ goal: Type.String({ description: "the question to settle by running code, self-contained: what you already know and what the result decides, specific enough to settle in one go" }) }),
    ...pbToolRenderers("pb_try"),
    executionMode: "parallel",
    async execute(_id, params, signal, onUpdate, ctx) {
      const { config } = readConfig(ctx.cwd);
      const settings: TryGuardSettings = { commandSec: config.commandTimeoutSec, runSec: config.tryTimeoutSec, protect: [projectRepo(ctx.cwd), ...workspaceSiblings(ctx.cwd)].map((r) => r.root) };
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
          // The same sandbox the guard will find in the trier's process: the prompt says what its shell can write.
          systemPrompt: trierSystem(os.tmpdir(), workingSandbox(trySandboxRoots(copy.project), settings.protect) !== undefined),
          brief: tryBrief(params.goal, limits, config.maxResearchSteps, context(ctx.cwd), copyPointers(pointersIn(ctx.cwd, [params.goal]))),
          prompt: "Settle the goal below.",
          tools: ["read", "grep", "find", "ls", "write", "edit", "bash"],
          extensions: [TRY_GUARD_EXTENSION],
          env: { [TRY_GUARD_ENV]: JSON.stringify(settings) },
          model: modelOf(ctx, config.explorer.model),
          thinking: config.explorer.thinking ?? pi.getThinkingLevel(),
          timeoutMs: deadline ? Math.max(1, deadline - Date.now()) : 0,
          idleMs: HUNG_MS,
          maxToolCalls: config.maxResearchSteps,
          // The trier already runs over RPC (its dialogs reach the caller), so steering it at the budget to a
          // conclusion costs no mode switch — unlike the explorer's print run, which keeps its salvage path.
          finalTurn: { message: trierFinalTurn, grace: 2 },
          signal,
          sessionDir: sessionDir(ctx.cwd),
          onActivity: painter(onUpdate),
          ask: (dialog) => askHuman(ctx, dialog),
        });
      } finally {
        await fs.promises.rm(copy.root, { recursive: true, force: true });
      }
      recordFreshRun(pi, ctx.cwd, "trier", r);
      const note = "\n\npb ran this in a scratch copy of the workspace. It is not a sandbox: what the human approved ran as them.";
      const result = outcome("The experiment", r, config.maxResearchSteps, `tryTimeoutSec (${settings.runSec}s)`);
      if ("error" in result) throw new Error(`${result.error}${note}`);
      return answer(`${result.text}${note}`);
    },
  });
}
