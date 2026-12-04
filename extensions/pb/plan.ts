/**
 * Planning: /pb:plan, the planner's role on every planning turn, the guard that keeps
 * planning from changing the workspace, and pb_lock, which turns the agreed plan into a brief and locked,
 * red acceptance tests, then dispatches the build. The human's /pb:build is the approval: the planner can't lock
 * before it, however the conversation reads.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { askConfirm, askSelect } from "./ask.ts";
import { type Active, type LockedFile, STATE_DIR, TEXT_LIMITS, activeUnreadable, appendLog, changeDir, clearActive, humanAuthority, isLiveSession, liveElsewhere, markLiveSession, now, planningAuthority, processAlive, readActive, readLock, sha256, writeActive, writeBrief, writeJson, writeLock } from "./change.ts";
import { argvCommand, commandText, outcomeOf, outputSummary, runCommand, shellCommand } from "./command.ts";
import { type NativeLock, casesOfLocked, classifyLockedTest, proveLocked, redCheckCommand } from "./locked-tests.ts";
import { readConfig } from "./config.ts";
import { isTestPath } from "./diff-checks.ts";
import { runTests } from "./gate.ts";
import { removeGateWorkspace } from "./gate-workspace.ts";
import { packageScript } from "./manifest.ts";
import { safeBlock, safeLine } from "./markdown.ts";
import { KEBAB_NAME } from "./names.ts";
import { PLANNER_SECTION, planPrompt, plannerSection } from "./prompts.ts";
import { Type } from "./schema.ts";
import { cmd, dispatchAfterRun, forgetLockRequest, hasRole, lockRequested, post, requireRole, sessionOf, workspaceSiblings } from "./session.ts";
import { lockedTestCommand, describeLockedTest, testTitlesOf } from "./test-spec.ts";
import { cacheDirs, workingSandbox } from "./sandbox.ts";
import { type Sandbox, Decisions, EXECUTION_TOOLS, commandCap, commandRisk, sandboxCommand } from "./shell-rules.ts";
import { stackCommands } from "./stack.ts";
import { writeTests } from "./test-writer.ts";
import { cannotLoad, testsFailed } from "./test-reports.ts";
import { type Located, type Repo, PROJECT, absolutePath, changedFiles, locate, parseShownPath, projectRepo, repoByName, shownPath, siblingRepo, snapshot, tempRoots, treeId, writableIn } from "./workspace.ts";

const MAX_TEST_FILES = 12;
/** One behaviour the writer turns into a test: a line, not a specification. */
const MAX_BEHAVIOUR_CHARS = 1_000;
const MAX_FIXTURES = 6;
const MAX_BRIEF_CHARS = 40_000;
const MAX_RED_ROUNDS = 2;
const RUN_IT = "Run it";
const REFUSE_IT = "Refuse";
/** What `node <file>` runs without a loader flag: JavaScript, or TypeScript Node strips itself. */
const ACCEPTANCE_FILE = /\.(?:[cm]?js|[cm]?ts)$/;

/** Apply the configured planner model and thinking, when set and known to Pi. */
async function applyPlannerModel(pi: ExtensionAPI, ctx: ExtensionContext, planner: { model?: string; thinking?: string }) {
  if (planner.thinking) pi.setThinkingLevel(planner.thinking as Parameters<ExtensionAPI["setThinkingLevel"]>[0]);
  if (!planner.model) return;
  const [provider, ...rest] = planner.model.split("/");
  const model = rest.length ? ctx.modelRegistry.find(provider, rest.join("/")) : undefined;
  if (model) await pi.setModel(model);
  else ctx.ui.notify(`pb: planner.model "${planner.model}" is not a model Pi knows (provider/id).`, "warning");
}

/**
 * The files a lock writes, removed again when the lock doesn't go through, so planning leaves the tree as it
 * was. They are recorded on disk as they are written: a Pi killed halfway through a lock leaves a record the
 * next session start cleans up (recoverPendingLock), instead of test files that would block the next lock.
 */
/** The ancestors a recursive mkdir would create, deepest first: rollback removes only these. */
function createdDirs(dir: string): string[] {
  const out: string[] = [];
  let at = path.resolve(dir);
  while (!fs.existsSync(at) && path.dirname(at) !== at) {
    out.push(at);
    at = path.dirname(at);
  }
  return out;
}

class Written {
  private files: { file: string; sha256: string }[] = [];
  private dirs: string[] = [];
  /** pb's own state files, with the bytes they held before the lock, so a killed lock is all-or-nothing. */
  private states: { file: string; previous: string | null }[] = [];
  private readonly record: string;
  private readonly session?: string;

  constructor(record: string, session?: string) {
    this.record = record;
    this.session = session;
  }

  write(file: string, content: string) {
    const dir = path.dirname(file);
    this.dirs = [...new Set([...this.dirs, ...createdDirs(dir)])];
    fs.mkdirSync(dir, { recursive: true });
    this.files.push({ file, sha256: sha256(content) });
    this.save();
    fs.writeFileSync(file, content, { flag: "wx" });
  }

  /** Record a state file's previous bytes before overwriting it (the write itself is done by the caller). */
  track(file: string) {
    if (this.states.some((s) => s.file === file)) return;
    let previous: string | null = null;
    try {
      previous = fs.readFileSync(file).toString("base64");
    } catch {
      // absent before the lock: rollback removes it
    }
    this.states.push({ file, previous });
    this.save();
  }

  rollback() {
    let incomplete = false;
    for (const f of this.files) {
      try {
        if (sha256(fs.readFileSync(f.file)) === f.sha256) fs.rmSync(f.file, { force: true });
      } catch {
        // gone, or changed since pb wrote it: leave it alone
      }
    }
    for (const d of [...this.dirs].reverse()) {
      try {
        fs.rmdirSync(d);
      } catch {
        // not empty, or gone: left as it is
      }
    }
    for (const s of [...this.states].reverse()) {
      try {
        if (s.previous === null) fs.rmSync(s.file, { force: true });
        else {
          const tmp = `${s.file}.${process.pid}.pb.tmp`;
          fs.writeFileSync(tmp, Buffer.from(s.previous, "base64"));
          fs.renameSync(tmp, s.file);
        }
      } catch {
        // The original bytes could not be put back: keep the journal so the next session can retry.
        incomplete = true;
      }
    }
    if (incomplete) this.save();
    else this.done();
  }

  /** pb formatted what it wrote: re-read the files so rollback still recognises them as its own. */
  refresh() {
    this.files = this.files.map((f) => ({ file: f.file, sha256: sha256(fs.readFileSync(f.file)) }));
    this.save();
  }

  /** The files pb wrote whose bytes are no longer the ones it recorded (or that are gone). */
  changed(): string[] {
    return this.files.filter((f) => {
      try {
        return sha256(fs.readFileSync(f.file)) !== f.sha256;
      } catch {
        return true;
      }
    }).map((f) => f.file);
  }

  /** The lock went through: the files are the change's now. */
  done() {
    this.files = [];
    this.dirs = [];
    this.states = [];
    fs.rmSync(this.record, { force: true });
  }

  /** Persist that the lock committed: recovery then leaves the journal's files and state alone, forever. */
  committed() {
    writeJson(this.record, { files: this.files, dirs: this.dirs, states: this.states, pid: process.pid, session: this.session, committed: true });
  }

  private save() {
    writeJson(this.record, { files: this.files, dirs: this.dirs, states: this.states, pid: process.pid, session: this.session });
  }
}

const pendingLockRecord = (cwd: string) => path.join(cwd, STATE_DIR, "lock-pending.json");

/** At session start: files an interrupted lock wrote are removed, those changed since left alone and named. */
export function recoverPendingLock(cwd: string, session?: string): string | undefined {
  const record = pendingLockRecord(cwd);
  if (!fs.existsSync(record)) return undefined;
  let data: { files?: { file?: unknown; sha256?: unknown }[]; dirs?: unknown[]; states?: { file?: unknown; previous?: unknown }[]; pid?: unknown; session?: unknown; committed?: unknown };
  try {
    data = JSON.parse(fs.readFileSync(record, "utf8"));
  } catch {
    data = {};
  }
  if (typeof data.pid === "number" && data.pid !== process.pid && processAlive(data.pid)) return undefined;
  // A sibling tab in the same process shares the pid: only recover a live owner's record from that owner.
  if (session !== data.session && isLiveSession(data.session)) return undefined;
  // A committed lock owns its files and state permanently: the journal is stale, never a rollback source.
  if (data.committed === true) {
    fs.rmSync(record, { force: true });
    return undefined;
  }
  // A crash after the lock was committed but before the record was cleared: those files belong to the change.
  const active = readActive(cwd);
  const committed = active?.name ? readLock(cwd, active.name) : undefined;
  const owned = new Set([...(committed?.tests ?? []), ...(committed?.fixtureFiles ?? [])].map((f) => f.sha256));
  const kept: string[] = [];
  let removed = 0;
  let failed = 0;
  for (const f of Array.isArray(data.files) ? data.files : []) {
    if (!f || typeof f.file !== "string" || typeof f.sha256 !== "string" || !locate(cwd, f.file)) continue;
    let content: Buffer;
    try {
      content = fs.readFileSync(f.file);
    } catch {
      continue;
    }
    if (sha256(content) !== f.sha256 || owned.has(f.sha256)) {
      kept.push(f.file);
      continue;
    }
    try {
      fs.rmSync(f.file);
      removed++;
    } catch {
      kept.push(f.file);
      failed++;
    }
  }
  for (const d of [...(Array.isArray(data.dirs) ? data.dirs : [])].reverse()) {
    if (typeof d !== "string" || !locate(cwd, d)) continue;
    try {
      fs.rmdirSync(d);
    } catch {
      // A remaining directory is explained by an intentionally kept or owned file; both are already handled.
    }
  }
  // An incomplete lock must leave no half-committed state: active.json, lock.json and brief.md go back to what
  // they were. When the lock did commit, the state files belong to the change and stay.
  let restored = 0;
  if (!committed) {
    const stateRoot = path.join(fs.realpathSync(cwd), STATE_DIR);
    for (const s of [...(Array.isArray(data.states) ? data.states : [])].reverse()) {
      if (!s || typeof s.file !== "string" || (s.previous !== null && typeof s.previous !== "string")) continue;
      const abs = path.resolve(s.file);
      const rel = path.relative(stateRoot, abs);
      if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) continue;
      try {
        if (s.previous === null) fs.rmSync(abs, { force: true });
        else {
          const tmp = `${abs}.${process.pid}.pb.tmp`;
          fs.writeFileSync(tmp, Buffer.from(s.previous as string, "base64"));
          fs.renameSync(tmp, abs);
        }
        restored++;
      } catch {
        failed++; // the record holds the only copy of the previous bytes: keep it for the next start
      }
    }
  }
  // The journal is the only record of what to put back: delete it only when everything was put back.
  if (failed) return `pb could not finish undoing an interrupted lock${kept.length ? `: ${kept.join(", ")}` : ""}; the record is kept for the next session.`;
  fs.rmSync(record, { force: true });
  if (!removed && !kept.length && !restored) return undefined;
  return `pb removed ${removed} file${removed === 1 ? "" : "s"} a lock wrote before Pi stopped${kept.length ? `; changed since, so left alone: ${kept.join(", ")}` : ""}${restored ? `; put ${restored} state file${restored === 1 ? "" : "s"} back` : ""}.`;
}

interface LockFile {
  at: Located;
  shown: string;
  content: string;
  /** a test in the project's own framework, proven from its runner's report; absent for a `node <file>` script */
  native?: NativeLock;
}

/**
 * `/pb:plan off`: this session goes back to plain Pi before anything is locked, keeping the conversation. Only the
 * planning session, or any session once that one is gone, may end it; a locked change belongs to its build.
 */
function stopPlanning(ctx: ExtensionContext) {
  if (!ctx.isIdle()) return ctx.ui.notify("Pi is busy: wait for the current turn to finish.", "warning");
  if (activeUnreadable(ctx.cwd)) return ctx.ui.notify(`pb's state can't be read: fix or remove ${STATE_DIR}/active.json.`, "warning");
  const active = readActive(ctx.cwd);
  if (!active?.planning && !active?.name) return ctx.ui.notify("Not planning: there is nothing to turn off.", "info");
  if (active.name) return ctx.ui.notify(`${active.name} is locked, so its plan is over: /${cmd("build")} builds it, /${cmd("commit")} ends it, or /${cmd("plan")} <what> starts another.`, "warning");
  if (liveElsewhere(active, sessionOf(ctx))) return ctx.ui.notify("The plan is being worked on in another session: turn it off there.", "warning");
  discardStagedLock(active.planning);
  if (active.planning) forgetLockRequest(active.planning);
  clearActive(ctx.cwd);
  appendLog(ctx.cwd, { type: "plan-off" });
  ctx.ui.notify(`Planning is off: this is plain Pi, with the conversation as it is. /${cmd("plan")} plans again from here.`, "info");
}

/**
 * A lock pb has written and red-checked, waiting for the planner to read why each test fails: a test red because
 * its own setup is broken (a probe that doesn't compile, a wrong path, a server that never starts) can never go
 * green, and a build spent on it is wasted. One per planning session, kept in memory; the journal on disk still
 * owns the files, so a Pi that stops meanwhile leaves nothing behind (`recoverPendingLock`).
 */
interface StagedLock {
  written: Written;
  name: string;
  title: string;
  brief: string;
  tests: LockFile[];
  fixtures: { source: LockFile; copies: LockFile[] }[];
  repos: Map<string, Repo>;
  bases: { name: string; base: string }[];
  commandInputs: LockedFile[];
  passing: string[];
  /** each repository's working tree right after the red check: what is locked is exactly what was checked */
  trees: Map<string, string | undefined>;
}

const stagedLocks = new Map<string, StagedLock>();

/** Puts back what a staged lock wrote: a new pb_lock, a new plan or `/pb:plan off` replaces it. */
function discardStagedLock(session: string | undefined): void {
  const staged = session ? stagedLocks.get(session) : undefined;
  if (!staged) return;
  stagedLocks.delete(session!);
  staged.written.rollback();
}

/** How much of one failing test's output the red check shows: enough for its first error, for up to 12 tests. */
const RED_EVIDENCE_CHARS = 1_200;

/**
 * The OS boundary around planning's shell, or undefined where the machine has none: it may write the temp
 * directories, build tools' caches and the workspace's repositories, whose every change is measured and named,
 * but never a repository's git metadata (its history, refs, hooks and config) or pb's own state.
 */
function planningSandbox(cwd: string): Sandbox | undefined {
  const repos = [projectRepo(cwd), ...workspaceSiblings(cwd)];
  return workingSandbox([...tempRoots(), ...cacheDirs(), ...repos.map((r) => r.root)], [...repos.map((r) => path.join(r.root, ".git")), path.join(projectRepo(cwd).root, ".pi")]);
}

export function registerPlan(pi: ExtensionAPI) {
  pi.registerCommand(cmd("plan"), {
    description: `Plan a change with Pi. The project's files stay untouched; /pb:build locks its acceptance tests and starts the build when you are happy with it. "off" leaves planning; no argument plans on in this conversation.`,
    handler: async (args, ctx) => {
      const what = args.trim();
      if (what === "off") return stopPlanning(ctx);
      if (!ctx.isIdle()) return ctx.ui.notify("Pi is busy: wait for the current turn to finish.", "warning");
      const session = sessionOf(ctx);
      if (!session) return ctx.ui.notify("pb needs a saved session to plan in.", "warning");
      const active = readActive(ctx.cwd);
      if (active && liveElsewhere(active, session)) return ctx.ui.notify(`Another session is working on ${active.name ?? "a plan"} in this project.`, "warning");
      if (!what && hasRole(active, session, "planning")) return ctx.ui.notify(`This session is already planning: /${cmd("plan")} off leaves it.`, "info");
      if (active?.name) {
        if (!ctx.hasUI) return ctx.ui.notify(`${active.name} is still active: commit it with /${cmd("commit")} first.`, "warning");
        const ok = await askConfirm(ctx, { title: `Start a new plan?`, message: `${active.name} is still active. A new plan leaves its files as they are, and pb stops tracking it.`, body: "asks whether to start a new plan", change: active.name, requested: true });
        if (!ok) return;
        // The abandoned change keeps its files and its warm gate copy has no build left to speed up.
        removeGateWorkspace(ctx.cwd, active.name);
      }
      const { config, notes } = readConfig(ctx.cwd);
      if (notes.length) ctx.ui.notify(`pb config: ${notes.join("; ")}`, "warning");
      const project = projectRepo(ctx.cwd);
      const planningSnapshot = snapshot(project, "pb: planning begins");
      const planningTrees = Object.fromEntries(workspaceSiblings(ctx.cwd).flatMap((r) => {
        const tree = treeId(r);
        return tree ? [[r.name, tree]] : [];
      }));
      markLiveSession(session);
      discardStagedLock(active?.planning);
      forgetLockRequest(session);
      appendLog(ctx.cwd, { type: "plan", ...(what ? {} : { resumed: true }) });
      writeActive(ctx.cwd, { planning: session, pid: process.pid, since: now(), ...(planningSnapshot ? { planningSnapshot } : {}), planningTrees, lockRounds: 0 }, humanAuthority(session));
      await applyPlannerModel(pi, ctx, config.planner);
      // With no argument the conversation so far is the plan's start: the planner's role joins the next turn.
      if (what) pi.sendUserMessage(planPrompt(what));
      else ctx.ui.notify("Planning in this conversation: the project's files stay untouched until the plan is locked. Say what's next.", "info");
    },
  });

  // The planner's role is a system-prompt section on every planning turn, so it holds through a long
  // discussion; Pi patches only a changed section, so the cached prefix survives turn to turn.
  pi.on("before_agent_start", (e, ctx) => {
    const sections = e.systemPromptOptions.sections as Record<string, string>;
    if (hasRole(readActive(ctx.cwd), sessionOf(ctx), "planning")) sections[PLANNER_SECTION] = plannerSection(readConfig(ctx.cwd).config.extra.plan, os.tmpdir(), planningSandbox(ctx.cwd) !== undefined);
    else delete sections[PLANNER_SECTION];
  });

  /** The workspace's trees before each planning command, to name what the command changed. */
  const treesBefore = new Map<string, Map<string, string>>();
  const workspaceTrees = (cwd: string) => new Map([projectRepo(cwd), ...workspaceSiblings(cwd)].flatMap((r) => {
    const tree = treeId(r);
    return tree ? [[r.name, tree] as const] : [];
  }));

  const decisions = new Decisions();
  pi.on("tool_call", async (e, ctx) => {
    if (!hasRole(readActive(ctx.cwd), sessionOf(ctx), "planning")) return;
    const ev = e as { toolName: string; toolCallId?: string; input: Record<string, unknown> };
    // Planning has no write tool: not in a workspace repository, not outside it, not in pb's own state.
    if (ev.toolName === "write" || ev.toolName === "edit")
      return { block: true, reason: "Planning changes no file. pb_lock writes the acceptance tests once the human types /pb:build; everything else is the build's." };
    if (!EXECUTION_TOOLS.has(ev.toolName)) return undefined;
    if (ev.toolName !== "bash") return { block: true, reason: "Planning's shell is bash." };
    // The shell looks, measures and runs the project's builds and tests. Where the machine has an OS sandbox, what a
    // command writes is bounded by it, and only what no sandbox contains (a remote write, the user's logins, an
    // install, sudo) is put to the human; without one, a write outside the temp directory is asked about too, read
    // from the command's text. Either way every command is measured after, and what it changed is named.
    const command = String(ev.input.command ?? "");
    const sandbox = planningSandbox(ctx.cwd);
    const risk = commandRisk(command, { cwd: ctx.cwd, writable: sandbox ? "sandboxed" : writableIn(tempRoots(), [projectRepo(ctx.cwd), ...workspaceSiblings(ctx.cwd)].map((r) => r.root)), installs: true, credentials: false, env: process.env });
    if (risk) {
      const choice = ctx.hasUI ? await decisions.decide(sessionOf(ctx) ?? "", risk, command, () => askSelect(ctx, { title: `While planning, Pi wants to run ${risk.reason}:\n\n${JSON.stringify(command)}`, options: [RUN_IT, REFUSE_IT], body: `wants to run a command: ${risk.reason}` })) : undefined;
      if (choice !== RUN_IT) return { block: true, reason: `The human did not approve ${risk.reason}. Planning looks and measures; say what you would run and why, or put it in a pb_try experiment.` };
    } else if (sandbox) ev.input.command = sandboxCommand(command, sandbox);
    const { config } = readConfig(ctx.cwd);
    const cap = commandCap({ command, asked: ev.input.timeout as number | undefined, shellSec: config.commandTimeoutSec, gateSec: config.gateTimeoutSec, gateCommands: [] });
    if (cap !== undefined) ev.input.timeout = cap;
    if (ev.toolCallId) treesBefore.set(ev.toolCallId, workspaceTrees(ctx.cwd));
    return undefined;
  });

  // What a planning command changed in the workspace is named at once: the planner and the human see it, and the
  // lock keeps it out of the change (changedWhilePlanning) whatever happens to it next.
  pi.on("tool_result", (ev, ctx) => {
    const before = treesBefore.get(ev.toolCallId);
    if (!before) return undefined;
    treesBefore.delete(ev.toolCallId);
    const changed = [projectRepo(ctx.cwd), ...workspaceSiblings(ctx.cwd)].flatMap((repo) => {
      const was = before.get(repo.name);
      const now = treeId(repo);
      if (!was || !now || was === now) return [];
      return changedFiles(repo, was, now).filter((f) => !f.startsWith(".pi/")).map((f) => shownPath(repo.name, f));
    });
    if (!changed.length) return undefined;
    const note = `\n\n[pb] This command changed files in the workspace: ${changed.slice(0, 20).join(", ")}${changed.length > 20 ? ` and ${changed.length - 20} more` : ""}. Planning leaves the workspace as it is: say so to the human; pb keeps these out of the change.`;
    return { content: [...ev.content, { type: "text" as const, text: note }] };
  });

  pi.registerTool({
    name: "pb_lock",
    label: "Lock the plan",
    description: "Only when pb asks you to lock (the human typed /pb:build): lock the plan as a brief and red acceptance tests; pb starts the build after pb_lock_confirm. Follow the lock rules of the planning instructions.",
    parameters: Type.Object({
      name: Type.String({ description: "the change's name: lowercase letters, digits and hyphens" }),
      title: Type.String({ description: "one line" }),
      brief: Type.String({ description: "markdown: ## Goal, ## Decisions, ## Out of scope, ## Not covered by tests, ## Pointers, ## Facts" }),
      behaviours: Type.Array(Type.String({ minLength: 1, maxLength: MAX_BEHAVIOUR_CHARS, description: "one acceptance test: the behaviour it proves, through which entry point, the input and the expected outcome" }), { minItems: 1, maxItems: MAX_TEST_FILES, description: "a fresh test writer writes one test per line from the brief and these lines alone" }),
      notes: Type.Optional(Type.String({ maxLength: TEXT_LIMITS.requestReason, description: "on a second call: what the last red check showed and what the writer must change" })),
      fixtures: Type.Optional(Type.Array(Type.Object({ source: Type.String(), copies: Type.Array(Type.String()), content: Type.String() }))),
      repos: Type.Optional(Type.Array(Type.String({ description: "../<name>" }))),
    }),
    async execute(_id, params, signal, onUpdate, ctx) {
      const session = sessionOf(ctx);
      const active = readActive(ctx.cwd);
      if (!active) throw new Error(`No active plan: start one with /${cmd("plan")} <what>.`);
      requireRole(active, session, "planning");
      if (active.name && readLock(ctx.cwd, active.name)) throw new Error(`${active.name} is already locked: it is the build's now.`);
      // Only the human ends planning: agreeing in the conversation is not the go signal, their /pb:build is.
      if (!lockRequested(session!)) throw new Error(`Not yet: the human locks the plan by typing /${cmd("build")} when they are happy with it, and pb then asks you to lock. Until then answer and refine; when you think the plan is ready, say so and that /${cmd("build")} locks it.`);
      const { config } = readConfig(ctx.cwd);
      // A new call replaces the tests waiting to be confirmed: their files go first, or they'd block their own paths.
      discardStagedLock(session);

      const problems: string[] = [];
      const name = params.name.trim();
      if (!KEBAB_NAME.test(name)) problems.push(`name "${safeLine(name).slice(0, 60)}": use lowercase letters, digits and hyphens`);
      else if (fs.existsSync(changeDir(ctx.cwd, name))) problems.push(`name "${name}" is taken by an earlier change: choose another`);
      const title = safeLine(params.title);
      if (!title || title.length > 120) problems.push("title: one line of at most 120 characters");
      const brief = safeBlock(params.brief).trim();
      if (brief.length > MAX_BRIEF_CHARS) problems.push(`brief: at most ${MAX_BRIEF_CHARS} characters`);
      const goal = brief.match(/^##\s+Goal\s*\n([\s\S]*?)(?=^##\s|$(?![\s\S]))/m)?.[1]?.trim();
      if (!goal) problems.push("brief: a ## Goal section with the goal in a few lines");

      const seen = new Set<string>();
      const parseNew = (shown: unknown, what: string, content: string): LockFile | undefined => {
        const at = parseShownPath(ctx.cwd, shown);
        if (!at) return void problems.push(`${what} "${safeLine(String(shown)).slice(0, 100)}": not a path in the project or a repository beside it`);
        const s = shownPath(at.repo.name, at.rel);
        if (seen.has(s)) return void problems.push(`${what} ${s}: named twice`);
        seen.add(s);
        if (fs.existsSync(absolutePath(at))) return void problems.push(`${what} ${s}: exists already; acceptance tests and fixtures go in new files of their own`);
        if (!content || content.length > TEXT_LIMITS.lockedFile) return void problems.push(`${what} ${s}: content must be 1 to ${TEXT_LIMITS.lockedFile} characters`);
        return { at, shown: s, content };
      };
      const behaviours = params.behaviours.map((b) => safeLine(b)).filter(Boolean);
      if (!behaviours.length || behaviours.length > MAX_TEST_FILES || behaviours.some((b) => b.length > MAX_BEHAVIOUR_CHARS)) problems.push(`behaviours: 1 to ${MAX_TEST_FILES} lines of at most ${MAX_BEHAVIOUR_CHARS} characters`);
      if ((params.fixtures ?? []).length > MAX_FIXTURES) problems.push(`fixtures: at most ${MAX_FIXTURES}`);
      const fixtures = (params.fixtures ?? []).slice(0, MAX_FIXTURES).flatMap((x) => {
        if (!x.copies.length || x.copies.length > 4)
          return void problems.push(`fixture ${safeLine(x.source)}: a fixture is a contract shared across repositories — one file where it is provided and 1 to 4 identical copies where it is consumed. A helper the tests share is not a fixture: put it inside each test`), [];
        const source = parseNew(x.source, "fixture", x.content);
        const copies = x.copies.map((c) => parseNew(c, "fixture copy", x.content));
        return source && copies.every(Boolean) ? [{ source, copies: copies as LockFile[] }] : [];
      });
      const named = (params.repos ?? []).map((r) => {
        const repo = siblingRepo(ctx.cwd, r);
        if (!repo) problems.push(`repos "${safeLine(r).slice(0, 60)}": not a git repository beside the project (../<name>)`);
        return repo;
      });
      if (problems.length) throw new Error(`Not locked:\n${problems.map((p) => `- ${p}`).join("\n")}`);

      // The tests are written in a fresh context, from the brief and the behaviours: this conversation keeps its room
      // for the plan, and a behaviour the brief can't carry shows up now rather than in the build.
      const wrote = await writeTests({
        ctx,
        config,
        model: ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined,
        thinking: pi.getThinkingLevel(),
        brief,
        behaviours,
        ...(params.notes ? { notes: params.notes } : {}),
        fixtures: fixtures.flatMap((x) => [x.source, ...x.copies]).map((f) => ({ path: f.shown, content: f.content })),
        signal,
        sessionDir: path.join(ctx.cwd, STATE_DIR, "research"),
        onUpdate,
      });
      const writerNote = wrote.note ? `\nThe test writer's note: ${wrote.note}` : "";
      if (wrote.problem) throw new Error(`Not locked: ${wrote.problem}.${writerNote}\nCall pb_lock again, with notes for the writer if the behaviours or the brief need more.`);
      const behaviourOf = new Map(wrote.tests.map((t) => [t.path, t.behaviour]));
      if (wrote.tests.length > MAX_TEST_FILES) problems.push(`tests: the writer wrote ${wrote.tests.length} files; at most ${MAX_TEST_FILES}`);
      const tests = wrote.tests.slice(0, MAX_TEST_FILES).flatMap((t) => {
        const f = parseNew(t.path, "test", t.content);
        if (!f) return [];
        // A file named like the project's own tests is one of them, proven from its runner's report; anything else
        // is a standalone Node script, run as `node <file>`.
        const form = classifyLockedTest({ repo: f.at.repo, rel: f.at.rel, content: f.content, testCommand: stackCommands(f.at.repo.root, f.at.repo.name, config).test, isTestPath: isTestPath(f.at.rel) });
        if (form.kind === "refused") return void problems.push(`test ${f.shown}: ${form.reason}`), [];
        if (form.kind === "native") return [{ ...f, native: form.lock }];
        if (!ACCEPTANCE_FILE.test(f.at.rel) || !lockedTestCommand(f.at.rel)) return void problems.push(`test ${f.shown}: an acceptance test outside the project's own test folders is a Node script pb runs as \`node <file>\` (.mjs, .cjs, .js, .mts, .cts or .ts)`), [];
        return [f];
      });
      if (problems.length) throw new Error(`Not locked: the test writer's files can't be locked as they are:\n${problems.map((p) => `- ${p}`).join("\n")}${writerNote}\nCall pb_lock again with notes telling the writer what to change.`);

      // The change's repositories, each measured from a snapshot taken before pb writes anything.
      const repos = new Map<string, Repo>([[PROJECT, projectRepo(ctx.cwd)]]);
      for (const f of [...tests, ...fixtures.flatMap((x) => [x.source, ...x.copies])]) repos.set(f.at.repo.name, f.at.repo);
      for (const r of named) if (r) repos.set(r.name, r);
      const bases: { name: string; base: string }[] = [];
      for (const repo of repos.values()) {
        const base = snapshot(repo, `pb: base of ${name}`);
        if (!base) throw new Error(`Not locked: pb could not snapshot ${repo.name === PROJECT ? "the project" : repo.name} (a git repository with at least one commit?).`);
        bases.push({ name: repo.name, base });
      }
      // Whatever the locked runner is, the gate also runs the project's own suite command. When that command is
      // `npm test`, package.json decides what runs, so hash the script for every repository that has one.
      const commandInputs: LockedFile[] = [...repos.values()].flatMap((repo) => {
        const test = stackCommands(repo.root, repo.name, config).test;
        if (!test || !/^npm (?:test|run test)\b/.test(test)) return [];
        const script = packageScript(repo.root, "test");
        return script === undefined ? [] : [{ path: shownPath(repo.name, "package.json"), sha256: sha256(script) }];
      });

      const written = new Written(pendingLockRecord(ctx.cwd), session);
      try {
        for (const x of fixtures) for (const f of [x.source, ...x.copies]) written.write(absolutePath(f.at), f.content);
        for (const t of tests) written.write(absolutePath(t.at), t.content);
        for (const repo of new Set(tests.map((t) => t.at.repo))) {
          const mine = tests.filter((t) => t.at.repo === repo).map((t) => t.at.rel);
          for (const command of stackCommands(repo.root, repo.name, config).formatFor(mine)) await runCommand(shellCommand(command), repo.root, { timeoutSec: config.gateTimeoutSec, signal });
        }
        written.refresh();

        // Each acceptance test on its own, as the gate will run it: one that passes already tests nothing new, and
        // one that can't run is never red, whatever it would assert. Every test is run before any is refused, so one
        // call names every problem instead of one per resend.
        const passing: string[] = [];
        const unrunnable: string[] = [];
        const red: string[] = [];
        // Native tests run once per repository and runner, with the command pb renders, and are judged by what the
        // runner's report attributes to each: a test whose cases all pass already tests nothing new.
        const native = tests.filter((t) => t.native);
        for (const key of new Set(native.map((t) => `${t.at.repo.name}\0${t.native!.runner}`))) {
          const group = native.filter((t) => `${t.at.repo.name}\0${t.native!.runner}` === key);
          const { repo } = group[0].at;
          const testCommand = stackCommands(repo.root, repo.name, config).test ?? "";
          const command = redCheckCommand(group[0].native!.runner, group.map((t) => ({ rel: t.at.rel, lock: t.native! })), testCommand);
          if (!command) {
            unrunnable.push(`${group.map((t) => t.shown).join(", ")}: pb can't render a command that runs only these`);
            continue;
          }
          const r = await runTests(command, repo, config.gateTimeoutSec, signal);
          if (r.result.timedOut || r.result.aborted) {
            unrunnable.push(`${group.map((t) => t.shown).join(", ")}: \`${commandText(command)}\` ${r.result.timedOut ? "timed out" : "was stopped"}, which proves nothing about the tests; make them run quickly`);
            continue;
          }
          const report = r.reported ? { passed: r.passed ?? [], failures: r.failures ?? [], cases: r.cases ?? [] } : undefined;
          for (const t of group) {
            const proof = proveLocked(report, t.at.rel, t.native!, t.shown);
            if (proof.passed) passing.push(t.shown);
            // Without a case of its own, the run's output is the evidence: a compile error, a missing class.
            else red.push(`- ${t.shown} (\`${commandText(command)}\`): ${proof.problem}${casesOfLocked(report, t.at.rel, t.native!).length ? "" : `\n${outputSummary(r.result.output, RED_EVIDENCE_CHARS).replace(/^/gm, "    ")}`}`);
          }
        }
        for (const t of tests.filter((x) => !x.native)) {
          const command = lockedTestCommand(t.at.rel)!;
          const r = await runTests(argvCommand(command.command, command.argv), t.at.repo, config.gateTimeoutSec, signal);
          const where = t.at.repo.name === PROJECT ? "" : ` in ${t.at.repo.name}`;
          const broken = r.result.timedOut || r.result.aborted ? undefined : cannotLoad(r.result.output, t.at.rel);
          if (r.result.timedOut || r.result.aborted) unrunnable.push(`${t.shown}: \`${command.command}\`${where} ${r.result.timedOut ? "timed out" : "was stopped"}, which proves nothing about the test; make it run quickly`);
          else if (broken) unrunnable.push(`${t.shown} can't run under \`node ${t.at.rel}\`${where}: ${broken}`);
          else if (!testsFailed(r.result, r.failures)) passing.push(t.shown);
          else red.push(`- ${t.shown}: ${outcomeOf(r.result)}\n${outputSummary(r.result.output, RED_EVIDENCE_CHARS).replace(/^/gm, "    ")}`);
        }
        if (unrunnable.length)
          throw new Error(`Not locked:\n${unrunnable.map((u) => `- ${u}`).join("\n")}${writerNote}\nAn acceptance test must load, finish and fail on what it asserts: call pb_lock again with notes telling the writer what to fix.`);
        const rounds = (active.lockRounds ?? 0) + (passing.length ? 1 : 0);
        if (passing.length && rounds <= MAX_RED_ROUNDS) {
          writeActive(ctx.cwd, { ...active, lockRounds: rounds }, planningAuthority(active, session));
          throw new Error(`Not locked: these tests already pass, so they don't test the change: ${passing.join(", ")}. Call pb_lock again with notes saying what each must catch that the code doesn't do yet, or drop its behaviour (round ${rounds} of ${MAX_RED_ROUNDS}).`);
        }

        // Not locked yet: the planner reads why each test fails, while a test broken by its own setup can still be fixed.
        stagedLocks.set(session!, { written, name, title, brief, tests, fixtures, repos, bases, commandInputs, passing, trees: new Map([...repos.values()].map((r) => [r.name, treeId(r)])) });
        const report = [
          `Red check: a fresh test writer wrote ${tests.length} test file${tests.length === 1 ? "" : "s"} from the brief and your behaviours, and pb ran each one as the gate will. Nothing is locked yet. Why each one fails now:`,
          ...red,
          ...(behaviourOf.size ? ["", `Which behaviour each proves: ${tests.map((t) => `${t.shown} → ${behaviourOf.get(t.shown) ?? "?"}`).join(", ")}.`] : []),
          ...(wrote.note ? ["", `The test writer's note: ${wrote.note}`] : []),
          ...(passing.length ? [`Still passing after ${MAX_RED_ROUNDS} rewrites (locked anyway if you confirm; the review is told): ${passing.join(", ")}.`] : []),
          "",
          "If every failure above is the behaviour this change adds, call pb_lock_confirm. If a test fails on its own setup instead — a path, a class path, a probe that doesn't compile, a server that never starts, an assertion on the wrong output — it can never pass: call pb_lock again with notes telling the writer what to change. Read a test file only when its failure doesn't say enough.",
        ].join("\n");
        return { content: [{ type: "text", text: report }], details: undefined };
      } catch (e) {
        written.rollback();
        throw e;
      }
    },
  });

  pi.registerTool({
    name: "pb_lock_confirm",
    label: "Confirm the lock",
    description: "After pb_lock's red check: lock the tests it checked, once every failure it showed is the behaviour the change adds. pb then starts the build.",
    parameters: Type.Object({}),
    async execute(_id, _params, _signal, _onUpdate, ctx) {
      const session = sessionOf(ctx);
      const active = readActive(ctx.cwd);
      if (!active) throw new Error(`No active plan: start one with /${cmd("plan")} <what>.`);
      requireRole(active, session, "planning");
      const staged = stagedLocks.get(session!);
      if (!staged) throw new Error("Nothing is waiting to be locked: call pb_lock with the tests.");
      stagedLocks.delete(session!);
      const { config } = readConfig(ctx.cwd);
      const { written, name, title, brief, tests, fixtures, repos, bases, commandInputs, passing } = staged;
      try {
        // What is locked is what the red check ran: a test edited since, or a workspace that moved under its base, is checked again.
        const shownOf = new Map([...tests, ...fixtures.flatMap((x) => [x.source, ...x.copies])].map((f) => [absolutePath(f.at), f.shown]));
        const moved = written.changed().map((file) => shownOf.get(file) ?? file);
        if (moved.length) throw new Error(`Not locked: ${moved.join(", ")} changed after the red check; call pb_lock again with all the tests.`);
        const drifted = [...staged.trees].filter(([repoName, tree]) => treeId(repos.get(repoName)!) !== tree).map(([repoName]) => (repoName === PROJECT ? "the project" : repoName));
        if (drifted.length) throw new Error(`Not locked: ${drifted.join(", ")} changed after the red check, so the change's base would hold work that isn't the change; call pb_lock again with all the tests.`);

        if (config.lock === "confirm" && ctx.hasUI) {
          const LOCK = "Lock and build";
          const BACK = "Back to planning";
          const choice = await askSelect(ctx, { title: `Lock ${name}? ${tests.length} acceptance test file${tests.length === 1 ? "" : "s"}: ${tests.map((t) => t.shown).join(", ")}${passing.length ? ` (still passing: ${passing.join(", ")})` : ""}`, options: [LOCK, BACK, "Stop"], body: `asks to lock ${name}`, change: name });
          // Either way the human's /pb:build is spent: locking again takes another one.
          if (choice !== LOCK) forgetLockRequest(session!);
          if (choice === BACK) throw new Error(`Not locked: the human wants to keep planning. Ask what they want changed; /${cmd("build")} locks it again.`);
          if (choice !== LOCK) {
            written.rollback();
            clearActive(ctx.cwd);
            return { content: [{ type: "text", text: "The human stopped this plan. Stop here." }], details: undefined, terminate: true };
          }
        }

        const hash = (f: LockFile): LockedFile => ({ path: f.shown, sha256: sha256(fs.readFileSync(absolutePath(f.at))) });
        const project = projectRepo(ctx.cwd);
        const projectBase = bases.find((b) => b.name === PROJECT)!.base;
        const changedWhilePlanning = [
          ...(active.planningSnapshot ? changedFiles(project, active.planningSnapshot, projectBase).filter((f) => !f.startsWith(".pi/")) : []),
          ...Object.entries(active.planningTrees ?? {}).flatMap(([repoName, tree]) => {
            const repo = repoByName(ctx.cwd, repoName);
            return repo && treeId(repo) !== tree && !repos.has(repoName) ? [`${repoName} (changed)`] : [];
          }),
        ];
        const others = workspaceSiblings(ctx.cwd).flatMap((r) => {
          if (repos.has(r.name)) return [];
          const tree = treeId(r);
          return tree ? [{ name: r.name, tree }] : [];
        });
        // Journal pb's own state before writing it: an interrupted lock is either all written or all put back.
        written.track(path.join(changeDir(ctx.cwd, name), "brief.md"));
        written.track(path.join(changeDir(ctx.cwd, name), "lock.json"));
        written.track(path.join(ctx.cwd, STATE_DIR, "active.json"));
        writeBrief(ctx.cwd, name, `# ${title}\n\n${brief}\n`);
        writeLock(ctx.cwd, {
          name,
          title,
          lockedAt: now(),
          tests: tests.map((t) => ({ ...hash(t), ...(t.native ? { native: t.native } : {}) })),
          fixtures: fixtures.map((x) => ({ source: x.source.shown, copies: x.copies.map((c) => c.shown) })),
          fixtureFiles: fixtures.flatMap((x) => [x.source, ...x.copies]).map(hash),
                    commandInputs,
          repos: bases,
          others,
          changedWhilePlanning,
          passingAtLock: passing,
          requests: [],
        }, planningAuthority(active, session));
        const next: Active = { ...active, name, lockRounds: 0 };
        writeActive(ctx.cwd, next, planningAuthority(active, session));
        written.committed();
        written.done();
        appendLog(ctx.cwd, { type: "lock", change: name, tests: tests.length, repos: bases.map((b) => b.name), passingAtLock: passing.length });
        post(
          pi,
          [
            `**pb · locked ${tests.length} test file${tests.length === 1 ? "" : "s"}** for ${name}: ${tests.map((t) => describeLockedTest(t.shown, testTitlesOf(absolutePath(t.at)))).join(", ")}.`,
            ...(passing.length ? [`Still passing after ${MAX_RED_ROUNDS} rewrites, locked anyway (the review is told): ${passing.join(", ")}.`] : []),
            ...(changedWhilePlanning.length ? [`Changed while planning, not part of the change: ${changedWhilePlanning.join(", ")}.`] : []),
            "The build starts in a fresh session.",
          ].join("\n"),
        );
        if (session) {
          dispatchAfterRun(session, lockRequested(session) ?? `/${cmd("build")}`);
          forgetLockRequest(session);
        }
        return { content: [{ type: "text", text: "Locked. pb starts the build in a fresh session: stop here." }], details: undefined, terminate: true };
      } catch (e) {
        written.rollback();
        throw e;
      }
    },
  });
}
