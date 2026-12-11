/**
 * The test writer: a fresh run that writes the locked acceptance tests from the brief and the planner's list of
 * behaviours, so the planning conversation spends its context on the plan rather than on test code. It works like
 * pb_try — a scratch copy of the workspace, its shell behind the same guard and OS sandbox — writes each test there,
 * runs it the way pb's red check will until it fails on the missing behaviour rather than on its own setup, and
 * reports only the paths. pb reads the files back from the copy, and everything after that is pb_lock as before:
 * the same path rules, the same red check in the real tree, the same evidence for the planner.
 *
 * A writer that works from the brief alone is also a check of the brief: the builder will know only the brief and
 * the tests, so a behaviour the writer can't test from it is one the brief doesn't say.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentToolResult, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { TEXT_LIMITS } from "./change.ts";
import type { Config } from "./config.ts";
import { nativeRunnerOf } from "./locked-tests.ts";
import { copyPointers, pointersIn } from "./pointers.ts";
import { safeLine } from "./markdown.ts";
import { WRITER_PROMPT, testWriterSystem, writerBrief, writerFinalTurn } from "./prompts.ts";
import { askHuman, painter, privateWorkspace } from "./research.ts";
import { WRITER_TOOL } from "./review-tools.ts";
import { type RunResult, recordFreshRun, runFresh } from "./runner.ts";
import { workingSandbox } from "./sandbox.ts";
import { workspaceSiblings } from "./session.ts";
import { stackCommands } from "./stack.ts";
import { TRY_GUARD_ENV, TRY_GUARD_EXTENSION, type TryGuardSettings, trySandboxRoots } from "./try-guard.ts";
import { type Repo, parseShownPath, projectRepo } from "./workspace.ts";

const REVIEW_TOOLS = fileURLToPath(new URL("./review-tools.ts", import.meta.url));
/** Steps for writing `behaviours` tests, compiling and running each until it fails for the right reason: one behaviour needs a fraction of the room eight do, so the budget scales instead of always granting the most. */
export const writerSteps = (behaviours: number): number => Math.min(80, Math.max(40, 30 + 8 * behaviours));
const WRITER_GRACE = 2;
const WRITER_IDLE_MS = 10 * 60 * 1000;

/** A file the writer wrote, read back from its copy: content only, never a link, never outside the repository. */
export interface WrittenTest {
  path: string;
  content: string;
  behaviour?: number;
}

export interface WriterResult {
  tests: WrittenTest[];
  /** what the writer says the planner should know: a behaviour it could not test as asked, and why */
  note?: string;
  /** why there is nothing to lock, when there isn't */
  problem?: string;
}

/** Where a repository of the workspace lives inside the scratch copy (`privateWorkspace` lays it out). */
const copyRootOf = (copy: { root: string; project: string }, repoName: string) => (repoName === "." ? copy.project : path.join(copy.root, `sibling-${repoName.slice(3)}`));

/** One reported file, read from the copy as a regular file inside its repository, or a reason it can't be. */
function readBack(cwd: string, copy: { root: string; project: string }, shown: string): { content: string } | { problem: string } {
  const at = parseShownPath(cwd, shown);
  // The path rules are pb_lock's: an unusable path is refused there, with its own reason.
  if (!at) return { content: "" };
  const root = copyRootOf(copy, at.repo.name);
  const file = path.join(root, at.rel);
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile()) return { problem: `${shown}: the writer left something other than a file there` };
    const real = fs.realpathSync(file);
    if (!real.startsWith(`${fs.realpathSync(root)}${path.sep}`)) return { problem: `${shown}: not inside its repository` };
    if (stat.size > TEXT_LIMITS.lockedFile * 4) return { problem: `${shown}: more than ${TEXT_LIMITS.lockedFile} characters` };
    return { content: fs.readFileSync(real, "utf8") };
  } catch {
    return { problem: `${shown}: the writer reported it but wrote no such file` };
  }
}

const isRecord = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null && !Array.isArray(x);

/** Why a run gave pb nothing to read, in the planner's terms. */
function silence(r: RunResult): string {
  if (r.aborted) return "the test writer was stopped";
  if (r.stoppedBy === "idle") return "the test writer showed no sign of life for ten minutes: the model server may be hung";
  if (r.stoppedBy === "time") return "the test writer ran out of time (tryTimeoutSec)";
  return `the test writer never reported its tests${r.error ? `: ${safeLine(r.error).slice(0, 300)}` : ""}`;
}

/**
 * Has a fresh writer write the acceptance tests in a scratch copy and reads them back. The fixtures, a contract the
 * planner wrote itself, are in the copy before it starts, so a test can read them as it will in the real tree.
 */
export async function writeTests(o: {
  pi: ExtensionAPI;
  ctx: ExtensionContext;
  config: Config;
  model?: string;
  thinking: string;
  brief: string;
  behaviours: string[];
  notes?: string;
  fixtures: { path: string; content: string }[];
  /** The previous attempt's tests, seeded into the copy so a retry revises the broken ones instead of rewriting every test from zero. */
  seed?: { path: string; content: string }[];
  /** Repositories the lock names that `workspace` config doesn't: copied and listed like the configured siblings, so a test written in one runs against its real source. */
  repos?: Repo[];
  signal?: AbortSignal;
  sessionDir: string;
  onUpdate?: (r: AgentToolResult<undefined>) => void;
}): Promise<WriterResult> {
  const { ctx, config } = o;
  const known = new Set([projectRepo(ctx.cwd), ...workspaceSiblings(ctx.cwd)].map((r) => r.name));
  const repos = [projectRepo(ctx.cwd), ...workspaceSiblings(ctx.cwd), ...(o.repos ?? []).filter((r) => !known.has(r.name))];
  const settings: TryGuardSettings = { commandSec: config.commandTimeoutSec, runSec: config.tryTimeoutSec, protect: repos.map((r) => r.root) };
  const copy = await privateWorkspace(ctx.cwd, o.signal, repos);
  try {
    for (const f of [...o.fixtures, ...(o.seed ?? [])]) {
      const at = parseShownPath(ctx.cwd, f.path);
      if (!at) continue;
      const file = path.join(copyRootOf(copy, at.repo.name), at.rel);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, f.content);
    }
    const steps = writerSteps(o.behaviours.length);
    const runners = repos.map((repo) => {
      const test = stackCommands(repo.root, repo.name, config).test;
      return { name: repo.name, test, native: nativeRunnerOf(test, repo.root) };
    });
    fs.mkdirSync(o.sessionDir, { recursive: true });
    const run = await runFresh({
      cwd: copy.project,
      role: "test-writer",
      systemPrompt: testWriterSystem(os.tmpdir(), workingSandbox(trySandboxRoots(copy.project), settings.protect) !== undefined),
      brief: writerBrief({ brief: o.brief, behaviours: o.behaviours, notes: o.notes, fixtures: o.fixtures.map((f) => f.path), ...(o.seed?.length ? { seed: o.seed.map((f) => f.path) } : {}), repos: runners, steps, pointers: copyPointers(pointersIn(ctx.cwd, [o.brief, ...o.behaviours, o.notes ?? ""])) }),
      prompt: WRITER_PROMPT,
      tools: ["read", "grep", "find", "ls", "write", "edit", "bash", WRITER_TOOL],
      extensions: [TRY_GUARD_EXTENSION, REVIEW_TOOLS],
      env: { [TRY_GUARD_ENV]: JSON.stringify(settings) },
      model: o.model,
      thinking: o.thinking,
      timeoutMs: settings.runSec > 0 ? settings.runSec * 1000 : 0,
      idleMs: WRITER_IDLE_MS,
      maxToolCalls: steps,
      finalTurn: { message: writerFinalTurn, grace: WRITER_GRACE },
      signal: o.signal,
      sessionDir: o.sessionDir,
      onActivity: painter(o.onUpdate),
      ask: (dialog) => askHuman(ctx, dialog),
    });
    recordFreshRun(o.pi, ctx.cwd, "test-writer", run);
    const call = [...run.toolCalls].reverse().find((c) => c.name === WRITER_TOOL);
    const args = call?.arguments;
    if (!isRecord(args) || !Array.isArray(args.tests)) return { tests: [], problem: silence(run) };
    const note = typeof args.note === "string" ? safeLine(args.note).slice(0, TEXT_LIMITS.requestReason) || undefined : undefined;
    const problems: string[] = [];
    const tests: WrittenTest[] = [];
    const seen = new Set<string>();
    for (const t of args.tests) {
      if (!isRecord(t) || typeof t.path !== "string" || seen.has(t.path)) continue;
      seen.add(t.path);
      const read = readBack(ctx.cwd, copy, t.path);
      if ("problem" in read) problems.push(read.problem);
      else tests.push({ path: t.path, content: read.content, ...(typeof t.behaviour === "number" && Number.isInteger(t.behaviour) ? { behaviour: t.behaviour } : {}) });
    }
    if (problems.length) return { tests: [], ...(note ? { note } : {}), problem: problems.join("; ") };
    if (!tests.length) return { tests: [], ...(note ? { note } : {}), problem: "the test writer reported no test" };
    return { tests, ...(note ? { note } : {}) };
  } finally {
    await fs.promises.rm(copy.root, { recursive: true, force: true });
  }
}
