/**
 * Planning: /pb:plan, the planner's role on every planning turn, the guard that keeps
 * planning from changing the workspace, and pb_lock, which turns the agreed plan into a brief and locked,
 * red acceptance tests, then dispatches the build. The human's /pb:build is the approval: the planner can't lock
 * before it, however the conversation reads.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentToolResult, ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { askConfirm, askSelect } from "./ask.ts";
import { type Active, type Lock, type LockChangeRequest, type LockedFile, STATE_DIR, TEXT_LIMITS, activeUnreadable, appendLog, changeDir, clearActive, humanAuthority, isLiveSession, liveElsewhere, markLiveSession, now, planningAuthority, processAlive, readActive, readBrief, readGate, readLock, readReview, sha256, writeActive, writeBrief, writeJson, writeLock } from "./change.ts";
import { argvCommand, commandText, outcomeOf, outputSummary, runCommand, shellCommand } from "./command.ts";
import { type NativeLock, casesOfLocked, classifyLockedTest, proveLocked, redCheckCommand, runnerConfigInputs } from "./locked-tests.ts";
import { type Config, readConfig } from "./config.ts";
import { isTestPath } from "./diff-checks.ts";
import { type Containment, containCommand, gateDigest, runTests } from "./gate.ts";
import { gateWorkspace, removeGateWorkspace } from "./gate-workspace.ts";
import { refreshWhere } from "./footer.ts";
import { whereNow } from "./next.ts";
import { packageScript } from "./manifest.ts";
import { safeBlock, safeLine } from "./markdown.ts";
import { KEBAB_NAME } from "./names.ts";
import { PLANNER_SECTION, PLANNER_SUMMARY_INSTRUCTIONS, planPrompt, plannerSection, revisePrompt, reviserSection } from "./prompts.ts";
import { Type } from "./schema.ts";
import { changeRepos, cmd, dispatchAfterRun, forgetLockRequest, hasRole, lockRequested, pbToolRenderers, post, requireRole, sessionOf, workspaceSiblings } from "./session.ts";
import { lockedTestCommand, describeLockedTest, testTitlesOf } from "./test-spec.ts";
import { cacheDirs, workingSandbox } from "./sandbox.ts";
import { type Sandbox, Decisions, EXECUTION_TOOLS, commandCap, commandRisk, hasHiddenControl, sandboxCommand, scrubPrefix } from "./shell-rules.ts";
import { GRANT, askLockChange, editLocked, lockedPaths, lockedText } from "./build.ts";
import { MAX_TEST_FILES } from "./review-tools.ts";
import { stackCommands } from "./stack.ts";
import { writeTests } from "./test-writer.ts";
import { cannotLoad, runnerOf, testScriptName, testsFailed } from "./test-reports.ts";
import { type Located, type Repo, PROJECT, absolutePath, changedFiles, installDirs, locate, modelPath, parseShownPath, projectRepo, repoByName, shownPath, siblingRepo, snapshot, submoduleProblems, tempRoots, treeId, tryGit, writableIn } from "./workspace.ts";

/** One behaviour the writer turns into a test: a line, not a specification. */
const MAX_BEHAVIOUR_CHARS = 1_000;
const MAX_FIXTURES = 6;
const MAX_BRIEF_CHARS = 40_000;
/** Revision sessions whose planner model is still to be set, on their own first turn. */
const plannerModelOwed = new Set<string>();
/** Share of the context window at which pb compacts a planning session itself, with its own summary instructions, instead of waiting for Pi's limit. */
const PLANNER_COMPACT_FRACTION = 0.55;
/** The most tokens a proactive planning compaction waits for, whatever the window: the summary call's input span stays bounded on very large windows. */
const PLANNER_COMPACT_MAX_TOKENS = 200_000;
/** Planning sessions with a pb-triggered compaction still running, so one turn cannot trigger the next. */
const compactingSessions = new Set<string>();

/** What the human says bothers them, as the revision's first line: the conversation carries the rest. */
const MAX_REVISION_WORDS = 4_000;
/** One revision's decisions: a few paragraphs, not a second brief. */
const MAX_DECISIONS_CHARS = 10_000;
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
  /** a revision of a locked change: its lock exists before it commits, and it rewrites locked files in the workspace */
  private readonly revision: boolean;

  constructor(record: string, session?: string, revision = false) {
    this.record = record;
    this.session = session;
    this.revision = revision;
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
    writeJson(this.record, { files: this.files, dirs: this.dirs, states: this.states, pid: process.pid, session: this.session, ...(this.revision ? { revision: true } : {}), committed: true });
  }

  private save() {
    writeJson(this.record, { files: this.files, dirs: this.dirs, states: this.states, pid: process.pid, session: this.session, ...(this.revision ? { revision: true } : {}) });
  }
}

const pendingLockRecord = (cwd: string) => path.join(cwd, STATE_DIR, "lock-pending.json");

/** The largest previous-bytes a genuine journal holds: a brief or a lock file, with room to spare. */
const MAX_PREVIOUS_BYTES = 1_000_000;

/**
 * At session start: files an interrupted lock wrote are removed, those changed since left alone and named.
 *
 * The journal is evidence, never authority — a cloned repository can ship a forged one, and its first pb
 * session start must not become arbitrary overwrite/delete. Every entry is re-derived against decoded
 * state before it acts: a `files` delete only ever removes a path git does not track (a lock only ever
 * writes new files), a `states` restore only ever touches the canonical state files `Written.track` is
 * ever called on, or — for a revision — a currently locked file whose recorded hash the restored bytes
 * match. Entries naming anything else are refused by name in the note and skipped; a refusal is
 * deterministic, so it never keeps the journal alive for a retry the way a failed restore does.
 */
export function recoverPendingLock(cwd: string, session?: string): string | undefined {
  const record = pendingLockRecord(cwd);
  if (!fs.existsSync(record)) return undefined;
  let data: { files?: { file?: unknown; sha256?: unknown }[]; dirs?: unknown[]; states?: { file?: unknown; previous?: unknown }[]; pid?: unknown; session?: unknown; committed?: unknown; revision?: unknown };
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
  const objects = (xs: unknown): Record<string, unknown>[] =>
    (Array.isArray(xs) ? xs : []).filter((x): x is Record<string, unknown> => typeof x === "object" && x !== null);
  const stateEntries = objects(data.states).flatMap((s) =>
    typeof s.file === "string" && (s.previous === null || typeof s.previous === "string") ? [{ file: s.file, previous: s.previous as string | null }] : [],
  );
  /** A states entry's previous bytes, bounded: "refuse" when the journal claims more than a brief or lock could hold. */
  const decoded = (previous: string | null): Buffer | null | "refuse" => {
    if (previous === null) return null;
    const bytes = Buffer.from(previous, "base64");
    return bytes.length > MAX_PREVIOUS_BYTES ? "refuse" : bytes;
  };
  // A crash after the lock was committed but before the record was cleared: those files belong to the change. A
  // revision's change was locked before it began, so only its journal's own mark (above) says it committed —
  // or the decoded lock itself: a revision whose tracked locked files already hash to the lock's recorded
  // hashes (or, with no locked-file entries, whose brief already carries the revision heading the previous
  // brief predicts) committed, and its journal is stale like a committed lock's.
  const revision = data.revision === true;
  const active = readActive(cwd);
  const committed = !revision && active?.name ? readLock(cwd, active.name) : undefined;
  const revisionLock = revision && active?.name ? readLock(cwd, active.name) : undefined;
  const lockedEntryOf = (file: string) => {
    if (!revisionLock) return undefined;
    const at = locate(cwd, file);
    const shown = at ? shownPath(at.repo.name, at.rel) : undefined;
    return shown ? [...revisionLock.tests, ...revisionLock.fixtureFiles].find((f) => f.path === shown) : undefined;
  };
  if (revision && revisionLock) {
    const lockedStates = stateEntries.filter((s) => lockedEntryOf(s.file));
    let revisionCommitted: boolean;
    if (lockedStates.length) {
      revisionCommitted = lockedStates.every((s) => {
        try {
          return sha256(fs.readFileSync(s.file)) === lockedEntryOf(s.file)?.sha256;
        } catch {
          return false;
        }
      });
    } else {
      const briefState = stateEntries.find((s) => s.file === path.join(changeDir(cwd, revisionLock.name), "brief.md"));
      const previous = briefState ? decoded(briefState.previous) : null;
      revisionCommitted = !!previous && previous !== "refuse" && (readBrief(cwd, revisionLock.name) ?? "").includes(`## Revision ${nextRevision(previous.toString("utf8"))} (`);
    }
    if (revisionCommitted) {
      fs.rmSync(record, { force: true });
      return undefined;
    }
  }
  const owned = new Set([...(committed?.tests ?? []), ...(committed?.fixtureFiles ?? [])].map((f) => f.sha256));
  const kept: string[] = [];
  const refused: string[] = [];
  let removed = 0;
  let failed = 0;
  for (const f of objects(data.files)) {
    if (typeof f.file !== "string" || typeof f.sha256 !== "string") continue;
    const at = locate(cwd, f.file);
    if (!at) continue;
    // A lock only writes new files, so recovery only ever deletes untracked ones: a tracked path, a state
    // file or an install is never this journal's to remove, whatever hash it claims.
    const segments = at.rel.split("/");
    if (segments[0] === ".git" || segments[0] === ".pi" || segments.includes("node_modules") || tryGit(at.repo.root, ["ls-files", "--cached", "--error-unmatch", "--end-of-options", at.rel]) !== undefined) {
      refused.push(f.file);
      continue;
    }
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
    for (const s of [...stateEntries].reverse()) {
      const abs = path.resolve(s.file);
      const previous = decoded(s.previous);
      if (previous === "refuse") {
        refused.push(s.file);
        continue;
      }
      const rel = path.relative(stateRoot, abs);
      const inState = !!rel && !rel.startsWith("..") && !path.isAbsolute(rel);
      let allowed = false;
      if (inState) {
        const parts = rel.split(path.sep);
        if (rel === "active.json") allowed = true;
        else if (parts.length === 3 && parts[0] === "changes" && KEBAB_NAME.test(parts[1]) && (parts[2] === "brief.md" || parts[2] === "lock.json")) {
          const existing = readLock(cwd, parts[1]);
          allowed = (!active?.name || active.name === parts[1]) && (!existing || existing.name === parts[1]);
        }
      } else if (revision) {
        const entry = lockedEntryOf(abs);
        allowed = !!entry && previous !== null && sha256(previous) === entry.sha256;
      }
      if (!allowed) {
        refused.push(s.file);
        continue;
      }
      try {
        if (previous === null) fs.rmSync(abs, { force: true });
        else {
          const tmp = `${abs}.${process.pid}.pb.tmp`;
          fs.writeFileSync(tmp, previous);
          fs.renameSync(tmp, abs);
        }
        restored++;
      } catch {
        failed++; // the record holds the only copy of the previous bytes: keep it for the next start
      }
    }
  }
  const refusedNote = refused.length
    ? `; refused ${refused.length} entr${refused.length === 1 ? "y" : "ies"} the record named that decoded state does not allow: ${refused.slice(0, 3).map((f) => safeLine(f).slice(0, 80)).join(", ")}${refused.length > 3 ? `, and ${refused.length - 3} more` : ""}`
    : "";
  // The journal is the only record of what to put back: delete it only when everything was put back.
  // A refusal is not a failure: nothing was half-applied, and retrying it would refuse it again.
  if (failed) return `pb could not finish undoing an interrupted lock${kept.length ? `: ${kept.join(", ")}` : ""}; the record is kept for the next session${refusedNote}.`;
  fs.rmSync(record, { force: true });
  if (!removed && !kept.length && !restored && !refused.length) return undefined;
  if (!removed && !kept.length && !restored) return `pb refused ${refused.length} entr${refused.length === 1 ? "y" : "ies"} an interrupted-lock record named that decoded state does not allow: ${refused.slice(0, 3).map((f) => safeLine(f).slice(0, 80)).join(", ")}${refused.length > 3 ? `, and ${refused.length - 3} more` : ""}.`;
  return `pb removed ${removed} file${removed === 1 ? "" : "s"} a lock wrote before Pi stopped${kept.length ? `; changed since, so left alone: ${kept.join(", ")}` : ""}${restored ? `; put ${restored} state file${restored === 1 ? "" : "s"} back` : ""}${refusedNote}.`;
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
  if (active.revising) {
    if (liveElsewhere(active, sessionOf(ctx))) return ctx.ui.notify("The revision is being worked on in another session: turn it off there.", "warning");
    discardStagedLock(active.planning);
    if (active.planning) forgetLockRequest(active.planning);
    forgetSeededTests(active.planning);
    const { revising: _revising, ...rest } = active;
    writeActive(ctx.cwd, rest, humanAuthority(sessionOf(ctx)));
    appendLog(ctx.cwd, { type: "revise-off", change: active.name });
    return ctx.ui.notify(`The revision is dropped: ${active.name} is as it was. /${cmd("build")} goes on with it, /${cmd("plan")} <what> reopens its plan.`, "info");
  }
  if (active.name) return ctx.ui.notify(`${active.name} is locked, so its plan is over: /${cmd("build")} builds it, /${cmd("commit")} ends it, /${cmd("plan")} <what> reopens its plan, or /${cmd("plan")} --new <what> starts another.`, "warning");
  if (liveElsewhere(active, sessionOf(ctx))) return ctx.ui.notify("The plan is being worked on in another session: turn it off there.", "warning");
  discardStagedLock(active.planning);
  if (active.planning) forgetLockRequest(active.planning);
  forgetSeededTests(active.planning);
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
  kind: "lock";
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

/**
 * A revision of a locked change, staged like a lock: the decisions the brief gains, the new tests already written
 * and red-checked, and the changes to locked files the human decides at the confirm.
 */
interface StagedRevision {
  kind: "revision";
  written: Written;
  name: string;
  decisions: string;
  tests: LockFile[];
  passing: string[];
  changes: { path: string; content: string; reason: string }[];
  trees: Map<string, string | undefined>;
}

const stagedLocks = new Map<string, StagedLock | StagedRevision>();

/**
 * The previous writer attempt's tests per planning session, seeded into the next writer's copy so a retry
 * revises the tests that are broken instead of rewriting every test from zero. Kept in memory like the
 * staged lock; unlike it, a failed red check keeps them, which is exactly when the next round needs them.
 */
const writerSeeds = new Map<string, { path: string; content: string }[]>();

/** Forgets a session's seeded tests: its plan ended, locked, or the session itself ended. */
export const forgetSeededTests = (session: string | undefined): void => {
  if (session) writerSeeds.delete(session);
};

/** Puts back what a staged lock wrote: a new pb_lock, a new plan or `/pb:plan off` replaces it. */
function discardStagedLock(session: string | undefined): void {
  const staged = session ? stagedLocks.get(session) : undefined;
  if (!staged) return;
  stagedLocks.delete(session!);
  staged.written.rollback();
}

type ParseNew = (shown: unknown, what: string, content: string) => LockFile | undefined;

/**
 * The one rule for a file the lock writes: a path `parseShownPath` accepts, named once, new, and of a size pb
 * stores; in a revision also inside one of the change's repositories, which were fixed at the lock.
 */
function newFileParser(cwd: string, problems: string[], within?: Set<string>): ParseNew {
  const seen = new Set<string>();
  return (shown, what, content) => {
    const at = parseShownPath(cwd, shown);
    if (!at) return void problems.push(`${what} "${safeLine(String(shown)).slice(0, 100)}": not a path in the project or a repository beside it`);
    const s = shownPath(at.repo.name, at.rel);
    if (seen.has(s)) return void problems.push(`${what} ${s}: named twice`);
    seen.add(s);
    if (within && !within.has(at.repo.name)) return void problems.push(`${what} ${s}: not in one of the change's repositories, which were fixed at the lock`);
    if (fs.existsSync(absolutePath(at))) return void problems.push(`${what} ${s}: exists already; acceptance tests and fixtures go in new files of their own`);
    if (!content || content.length > TEXT_LIMITS.lockedFile) return void problems.push(`${what} ${s}: content must be 1 to ${TEXT_LIMITS.lockedFile} characters`);
    return { at, shown: s, content };
  };
}

/**
 * The acceptance tests a fresh test writer wrote from the brief and the behaviours, each a file the lock may take:
 * one source for `pb_lock` and `pb_revise`. Throws, naming every problem, when there is nothing to lock as it is.
 */
async function testsFromWriter(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  config: Config,
  o: { active: Active; brief: string; behaviours: string[]; notes?: string; fixtures: LockFile[]; repos?: Repo[]; signal?: AbortSignal; onUpdate?: (r: AgentToolResult<undefined>) => void; parseNew: ParseNew; problems: string[]; tool: string },
): Promise<{ tests: LockFile[]; behaviourOf: Map<string, number | undefined>; note?: string }> {
  const { problems } = o;
  const session = sessionOf(ctx);
  const seed = session ? writerSeeds.get(session) : undefined;
  // The tests are written in a fresh context, from the brief and the behaviours: the conversation keeps its room
  // for the plan, and a behaviour the brief can't carry shows up now rather than in the build.
  const wrote = await writeTests({
    pi,
    ctx,
    config,
    model: ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined,
    thinking: pi.getThinkingLevel(),
    brief: o.brief,
    behaviours: o.behaviours,
    ...(o.notes ? { notes: o.notes } : {}),
    fixtures: o.fixtures.map((f) => ({ path: f.shown, content: f.content })),
    ...(seed?.length ? { seed } : {}),
    ...(o.repos?.length ? { repos: o.repos } : {}),
    signal: o.signal,
    sessionDir: path.join(ctx.cwd, STATE_DIR, "research"),
    onUpdate: o.onUpdate,
  });
  const writerNote = wrote.note ? `\nThe test writer's note: ${wrote.note}` : "";
  if (wrote.problem) {
    if (session) refuseWriterProblems(ctx.cwd, o.active, session, [wrote.problem], writerNote, o.tool);
    throw new Error(`Not locked: ${wrote.problem}.${writerNote}\nCall ${o.tool} again, with notes for the writer if the behaviours or the brief need more.`);
  }
  // This attempt seeds the next, whatever the red check says about it: a retry revises these files in place.
  if (session && wrote.tests.length) writerSeeds.set(session, wrote.tests.map((t) => ({ path: t.path, content: t.content })));
  if (wrote.tests.length > MAX_TEST_FILES) problems.push(`tests: the writer wrote ${wrote.tests.length} files; at most ${MAX_TEST_FILES}`);
  const tests = wrote.tests.slice(0, MAX_TEST_FILES).flatMap((t) => {
    const f = o.parseNew(t.path, "test", t.content);
    if (!f) return [];
    // A file named like the project's own tests is one of them, proven from its runner's report; anything else
    // is a standalone Node script, run as `node <file>`.
    const form = classifyLockedTest({ repo: f.at.repo, rel: f.at.rel, content: f.content, testCommand: stackCommands(f.at.repo.root, f.at.repo.name, config).test, isTestPath: isTestPath(f.at.rel) });
    if (form.kind === "refused") return void problems.push(`test ${f.shown}: ${form.reason}`), [];
    if (form.kind === "native") return [{ ...f, native: form.lock }];
    if (!ACCEPTANCE_FILE.test(f.at.rel) || !lockedTestCommand(f.at.rel)) return void problems.push(`test ${f.shown}: an acceptance test outside the project's own test folders is a Node script pb runs as \`node <file>\` (.mjs, .cjs, .js, .mts, .cts or .ts)`), [];
    return [f];
  });
  if (problems.length) {
    if (session) refuseWriterProblems(ctx.cwd, o.active, session, problems, writerNote, o.tool);
    throw new Error(`Not locked: the test writer's files can't be locked as they are:\n${problems.map((p) => `- ${p}`).join("\n")}${writerNote}\nCall ${o.tool} again with notes telling the writer what to change.`);
  }
  return { tests, behaviourOf: new Map(wrote.tests.map((t) => [t.path, t.behaviour])), ...(wrote.note ? { note: wrote.note } : {}) };
}

/**
 * Writes the tests into the working tree and runs each one on its own, as the gate will: one that passes already
 * tests nothing new, and one that can't run is never red, whatever it would assert. Every test is run before any is
 * refused, so one call names every problem instead of one per resend. Throws when one can't run at all.
 */
/**
 * Runs each new test on its own, as the gate will — but in a private copy of the current tree, scrubbed and
 * sandboxed, never in the real tree with pb's env: the writer was contained, and its output code escaping
 * that containment to execute unreviewed would undo it (repo content steering the writer could otherwise
 * read credentials or write the tree before the planner sees more than failure output). The files land in
 * the real tree under the journal as before; only their execution moves. Verdicts and hashes are all that
 * crosses back.
 */
async function redCheck(cwd: string, config: Config, tests: LockFile[], written: Written, signal?: AbortSignal): Promise<{ passing: string[]; red: string[]; unrunnable: string[] }> {
  for (const t of tests) written.write(absolutePath(t.at), t.content);
  const testRepos = [...new Set(tests.map((t) => t.at.repo))];
  const everyRepo = [...new Map([...testRepos, projectRepo(cwd), ...workspaceSiblings(cwd)].map((r) => [r.name, r])).values()];
  const snapshots: Record<string, string> = {};
  for (const repo of everyRepo) {
    const snapped = snapshot(repo, "pb: red check");
    if (snapped) snapshots[repo.name] = snapped;
  }
  for (const repo of testRepos) if (!snapshots[repo.name]) throw new Error(`pb could not snapshot ${repo.name === PROJECT ? "the project" : repo.name} to run the red check in a copy`);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "pb-redcheck-home-"));
  const workspace = gateWorkspace(
    everyRepo.filter((r) => snapshots[r.name]).map((repo) => ({ repo, base: snapshots[repo.name] })),
    snapshots,
    [],
    new Map(),
  );
  try {
    const copyOf = (repo: Repo): Repo => workspace.repos.find((r) => r.repo.name === repo.name)?.repo ?? repo;
    const sandbox = workingSandbox([...workspace.repos.map((r) => r.repo.root), ...tempRoots(), ...cacheDirs()], everyRepo.map((r) => r.root));
    const contain: Containment = { prefix: scrubPrefix(process.env, [], home), sandbox };
    // Formatters run in the copy too; their output crosses back only when every one of them succeeded, so
    // a formatter that failed leaves the real files as written (and the hashes refresh pins those bytes).
    for (const repo of testRepos) {
      const copy = copyOf(repo);
      const mine = tests.filter((t) => t.at.repo === repo).map((t) => t.at.rel);
      let formatted = true;
      for (const command of stackCommands(copy.root, repo.name, config).formatFor(mine)) {
        const r = await runCommand(containCommand(shellCommand(command), contain), copy.root, { timeoutSec: config.gateTimeoutSec, signal });
        if (!r.ok) formatted = false;
      }
      if (formatted)
        for (const t of tests.filter((t) => t.at.repo === repo)) {
          const from = path.join(copy.root, ...t.at.rel.split("/"));
          if (fs.existsSync(from)) fs.writeFileSync(absolutePath(t.at), fs.readFileSync(from));
        }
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
      const r = await runTests(command, copyOf(repo), config.gateTimeoutSec, signal, undefined, contain);
    if (r.result.timedOut || r.result.aborted) {
      unrunnable.push(`${group.map((t) => t.shown).join(", ")}: \`${commandText(command)}\` ${r.result.timedOut ? "timed out" : "was stopped"}, which proves nothing about the tests; make them run quickly`);
      continue;
    }
    const report = r.reported ? { passed: r.passed ?? [], failures: r.failures ?? [], cases: r.cases ?? [] } : undefined;
    // Without a case of its own, the run's output is the evidence: a compile error, a missing class. One run's
    // output is shared by its whole group, so it is shown once for the group, not once per test in it.
    let sharedEvidence = false;
    for (const t of group) {
      const proof = proveLocked(report, t.at.rel, t.native!, t.shown);
      if (proof.passed) passing.push(t.shown);
      else {
        red.push(`- ${t.shown} (\`${commandText(command)}\`): ${proof.problem}`);
        if (!casesOfLocked(report, t.at.rel, t.native!).length) sharedEvidence = true;
      }
    }
    if (sharedEvidence) red.push(`Shared output of \`${commandText(command)}\`:\n${outputSummary(r.result.output, RED_EVIDENCE_CHARS).replace(/^/gm, "    ")}`);
  }
  for (const t of tests.filter((x) => !x.native)) {
    const command = lockedTestCommand(t.at.rel)!;
    const r = await runTests(argvCommand(command.command, command.argv), copyOf(t.at.repo), config.gateTimeoutSec, signal, undefined, contain);
    const where = t.at.repo.name === PROJECT ? "" : ` in ${t.at.repo.name}`;
    const broken = r.result.timedOut || r.result.aborted ? undefined : cannotLoad(r.result.output, t.at.rel);
    if (r.result.timedOut || r.result.aborted) unrunnable.push(`${t.shown}: \`${command.command}\`${where} ${r.result.timedOut ? "timed out" : "was stopped"}, which proves nothing about the test; make it run quickly`);
    else if (broken) unrunnable.push(`${t.shown} can't run under \`node ${t.at.rel}\`${where}: ${broken}`);
    else if (!testsFailed(r.result, r.failures)) passing.push(t.shown);
    else red.push(`- ${t.shown}: ${outcomeOf(r.result)}\n${outputSummary(r.result.output, RED_EVIDENCE_CHARS).replace(/^/gm, "    ")}`);
  }
    return { passing, red, unrunnable };
  } finally {
    workspace.cleanup();
    fs.rmSync(home, { recursive: true, force: true });
  }
}

/** Rounds of tests that cannot run at all after which pb stops the planner instead of buying another rewrite. */
const MAX_UNRUNNABLE_ROUNDS = 3;

/** One lock round spent, whatever class of problem spent it: the bound is on rounds of trying, not on a kind of failure. */
function nextLockRound(cwd: string, active: Active, session: string): number {
  const rounds = (active.lockRounds ?? 0) + 1;
  writeActive(cwd, { ...active, lockRounds: rounds }, planningAuthority(active, session));
  return rounds;
}

/** A round whose tests could not load, finish or fail on what they assert: counted like a still-passing round, and bounded — the last such round is the human's to settle, not a fourth writer's to repeat. */
function refuseUnrunnable(cwd: string, active: Active, session: string, unrunnable: string[], writerNote: string, tool: string): void {
  if (!unrunnable.length) return;
  const rounds = nextLockRound(cwd, active, session);
  const listed = unrunnable.map((u) => `- ${u}`).join("\n");
  if (rounds >= MAX_UNRUNNABLE_ROUNDS)
    throw new Error(`Not locked: these tests still can't run after ${rounds} rounds:\n${listed}${writerNote}\nStop here and tell the human what couldn't be made to run and why: pb will not keep rewriting tests that cannot load, finish or fail on what they assert. The human decides what happens next.`);
  throw new Error(`Not locked:\n${listed}${writerNote}\nAn acceptance test must load, finish and fail on what it asserts: call ${tool} again with notes telling the writer what to fix.`);
}

/** A round of tests that already pass is sent back to be rewritten, twice at most; after that they lock as they are. */
function refuseStillPassing(cwd: string, active: Active, session: string, passing: string[], tool: string): void {
  if (!passing.length) return;
  const rounds = nextLockRound(cwd, active, session);
  if (rounds <= MAX_RED_ROUNDS)
    throw new Error(`Not locked: these tests already pass, so they don't test the change: ${passing.join(", ")}. Call ${tool} again with notes saying what each must catch that the code doesn't do yet, or drop its behaviour (round ${rounds} of ${MAX_RED_ROUNDS}).`);
}

/**
 * A round whose writer output cannot be locked at all — it never reported, or a file it wrote is refused:
 * counted on the same rounds as every other lock failure, so a writer that keeps producing unusable output
 * stops being re-bought after the bound instead of looping on the planner's patience.
 */
function refuseWriterProblems(cwd: string, active: Active, session: string, problems: string[], writerNote: string, tool: string): void {
  const rounds = nextLockRound(cwd, active, session);
  const listed = problems.map((p) => `- ${p}`).join("\n");
  if (rounds >= MAX_UNRUNNABLE_ROUNDS)
    throw new Error(`Not locked: the test writer's output still can't be locked after ${rounds} rounds:\n${listed}${writerNote}\nStop here and tell the human what the writer couldn't produce and why: pb will not keep buying writer runs that can't be locked. The human decides what happens next.`);
  throw new Error(`Not locked:\n${listed}${writerNote}\nCall ${tool} again with notes telling the writer what to change (round ${rounds} of ${MAX_UNRUNNABLE_ROUNDS}).`);
}

/** What the planner reads after a red check: why each test fails, so a test broken by its own setup is caught now. */
function redReport(o: { tests: LockFile[]; red: string[]; passing: string[]; behaviourOf: Map<string, number | undefined>; note?: string; adds: string; tool: string }): string {
  return [
    `Red check: a fresh test writer wrote ${o.tests.length} test file${o.tests.length === 1 ? "" : "s"} from the brief and your behaviours, and pb ran each one as the gate will. Nothing is locked yet. Why each one fails now:`,
    ...o.red,
    ...(o.behaviourOf.size ? ["", `Which behaviour each proves: ${o.tests.map((t) => `${t.shown} → ${o.behaviourOf.get(t.shown) ?? "?"}`).join(", ")}.`] : []),
    ...(o.note ? ["", `The test writer's note: ${o.note}`] : []),
    ...(o.passing.length ? [`Still passing after ${MAX_RED_ROUNDS} rewrites (locked anyway if you confirm; the review is told): ${o.passing.join(", ")}.`] : []),
    "",
    `If every failure above is the behaviour ${o.adds}, call pb_lock_confirm. If a test fails on its own setup instead — a path, a class path, a probe that doesn't compile, a server that never starts, an assertion on the wrong output — it can never pass: call ${o.tool} again with notes telling the writer what to change. Read a test file only when its failure doesn't say enough.`,
  ].join("\n");
}

/** The number the brief's next revision takes: one more than the last "## Revision N" it holds. */
const nextRevision = (brief: string): number => Math.max(0, ...[...brief.matchAll(/^## Revision (\d+)\b/gm)].map((m) => Number(m[1]))) + 1;

/** Each repository of the change by its working tree now: a revision is recorded on exactly the tree it was checked on. */
const changeTrees = (cwd: string, lock: Lock): Map<string, string | undefined> =>
  new Map(lock.repos.map((r) => {
    const repo = repoByName(cwd, r.name);
    return [r.name, repo ? treeId(repo) : undefined];
  }));

/**
 * Records a staged revision once the human has granted every change to a locked file it carries: the brief gains
 * "Revision N", the new tests join `lock.tests`, each changed locked file is written and re-hashed with the grant
 * recorded as the human's, and the fix pass is dispatched. Every write is journaled, so a refusal, a failure or a
 * Pi killed halfway puts all of it back.
 */
async function applyRevision(pi: ExtensionAPI, ctx: ExtensionContext, active: Active, session: string, staged: StagedRevision): Promise<AgentToolResult<undefined>> {
  const { written } = staged;
  try {
    const lock = readLock(ctx.cwd, staged.name);
    if (!lock) throw new Error(`${staged.name}'s lock can't be read.`);
    const shownOf = new Map(staged.tests.map((t) => [absolutePath(t.at), t.shown]));
    const moved = written.changed().map((file) => shownOf.get(file) ?? file);
    if (moved.length) throw new Error(`Not revised: ${moved.join(", ")} changed after the red check; call pb_revise again.`);
    const now_ = changeTrees(ctx.cwd, lock);
    const drifted = [...staged.trees].filter(([name, tree]) => now_.get(name) !== tree).map(([name]) => (name === PROJECT ? "the project" : name));
    if (drifted.length) throw new Error(`Not revised: ${drifted.join(", ")} changed after the red check; call pb_revise again.`);

    // A change to what a locked test checks is the human's alone: each is put to them, with its diff, before anything is written.
    if (staged.changes.length && !ctx.hasUI) throw new Error("Not revised: a change to a locked test needs the human's grant, and there is no UI to ask. Record the revision without lockedChanges.");
    const nextId = Math.max(0, ...lock.requests.map((r) => r.id)) + 1;
    const requests: LockChangeRequest[] = staged.changes.map((c, i) => ({ id: nextId + i, path: c.path, reason: c.reason, content: c.content, status: "granted", at: now(), decidedBy: "human" }));
    for (const r of requests) {
      const choice = await askLockChange(pi, ctx, lock, { requests: [r], question: `The revision changes what the locked test ${safeLine(r.path)} checks. Grant it?`, grant: "the locked test becomes the revised version, and the fix pass must meet it", refuse: "nothing of the revision is recorded, and the planner asks what you want instead" }, new Map([[r.id, lockedText(ctx.cwd, r.path)]]), new Map(), "planner");
      if (choice !== GRANT) {
        forgetLockRequest(session);
        throw new Error(
          choice === undefined
            ? `Not revised: the dialog for ${r.path} was dismissed without an answer, so nothing is recorded. Their /${cmd("build")} records the revision again.`
            : `Not revised: the human refused the change to ${r.path}. Ask what they want instead; their /${cmd("build")} records the revision again.`,
        );
      }
    }

    let tests = [...lock.tests];
    let fixtureFiles = [...lock.fixtureFiles];
    for (const r of requests) {
      // A fixture is one contract in several places: its source and every copy change together.
      const fixture = lock.fixtures.find((f) => f.source === r.path || f.copies.includes(r.path));
      for (const shown of fixture ? [fixture.source, ...fixture.copies] : [r.path]) {
        const at = modelPath(ctx.cwd, shown);
        const recorded = [...tests, ...fixtureFiles].find((t) => t.path === shown)?.sha256;
        if (!at || !recorded) throw new Error(`Not revised: ${shown} is no longer a locked file pb can write.`);
        const file = absolutePath(at);
        if (sha256(fs.readFileSync(file)) !== recorded) throw new Error(`Not revised: ${shown} is no longer the locked file pb recorded.`);
        written.track(file);
        const tmp = `${file}.${process.pid}.pb.tmp`;
        fs.writeFileSync(tmp, r.content);
        fs.renameSync(tmp, file);
        const hash = sha256(r.content);
        tests = tests.map((t) => (t.path === shown ? { ...t, sha256: hash } : t));
        fixtureFiles = fixtureFiles.map((t) => (t.path === shown ? { ...t, sha256: hash } : t));
      }
    }
    for (const t of staged.tests) tests.push({ path: t.shown, sha256: sha256(fs.readFileSync(absolutePath(t.at))), ...(t.native ? { native: t.native } : {}) });

    const briefFile = path.join(changeDir(ctx.cwd, lock.name), "brief.md");
    const brief = readBrief(ctx.cwd, lock.name) ?? "";
    const revision = nextRevision(brief);
    written.track(briefFile);
    written.track(path.join(changeDir(ctx.cwd, lock.name), "lock.json"));
    written.track(path.join(ctx.cwd, STATE_DIR, "active.json"));
    writeBrief(ctx.cwd, lock.name, `${brief.trimEnd()}\n\n## Revision ${revision} (${now()})\n\n${staged.decisions}\n`);
    writeLock(ctx.cwd, { ...lock, tests, fixtureFiles, passingAtLock: [...lock.passingAtLock, ...staged.passing], requests: [...lock.requests, ...requests] }, planningAuthority(active, session));
    const { revising: _revising, ...rest } = active;
    writeActive(ctx.cwd, { ...rest, lockRounds: 0 }, planningAuthority(active, session));
    written.committed();
    written.done();
    appendLog(ctx.cwd, { type: "revise", change: lock.name, revision, tests: staged.tests.length, lockedChanges: requests.length });
    post(
      pi,
      [
        `**pb · revision ${revision} of ${lock.name} recorded** in its brief${staged.tests.length ? `, with ${staged.tests.length} new locked test${staged.tests.length === 1 ? "" : "s"}: ${staged.tests.map((t) => t.shown).join(", ")}` : ""}.`,
        ...(requests.length ? [`Locked tests changed with your grant: ${requests.map((r) => r.path).join(", ")}.`] : []),
        "The fix pass starts in a fresh session.",
      ].join("\n"),
    );
    // The human's /pb:build, flags and direction kept, with what this pass is for: the revision at the brief's end.
    dispatchAfterRun(session, `${lockRequested(session) ?? `/${cmd("build")}`} (pb: this pass builds revision ${revision}, at the end of the brief)`);
    forgetLockRequest(session);
    forgetSeededTests(session);
    return { content: [{ type: "text", text: `Recorded as revision ${revision}. pb starts the fix pass in a fresh session: stop here.` }], details: undefined, terminate: true };
  } catch (e) {
    written.rollback();
    throw e;
  }
}

/**
 * `/pb:plan <what>` on a locked change: its plan reopens in a fresh session, which plans as planning does — no file
 * written, the same shell rules — with the change as it stands in its first message. No session builds meanwhile;
 * the human's `/pb:build` there has the planner record the revision, or `/pb:plan off` drops it.
 */
async function startRevision(ctx: ExtensionCommandContext, active: Active, what: string) {
  const name = active.name!;
  const lock = readLock(ctx.cwd, name)!;
  if (!what) return ctx.ui.notify(`${name} is locked: /${cmd("plan")} <what bothers you> reopens its plan, /${cmd("plan")} --new <what> starts a different change.`, "info");
  const words = safeLine(what);
  if (words.length > MAX_REVISION_WORDS) return ctx.ui.notify(`Say what bothers you in up to ${MAX_REVISION_WORDS} characters; the planner asks for the rest.`, "warning");
  const review = readReview(ctx.cwd, name);
  const where = whereNow(ctx.cwd, sessionOf(ctx));
  const changed = changeRepos(ctx.cwd, lock).flatMap(({ repo, base }) => {
    const current = snapshot(repo, "pb: revision");
    return current ? changedFiles(repo, base, current).filter((f) => !f.startsWith(".pi/")).map((f) => shownPath(repo.name, f)) : [];
  });
  const gate = readGate(ctx.cwd, name).last;
  const prompt = revisePrompt({ what: words, lock, brief: readBrief(ctx.cwd, name) ?? "", state: where.state, changed, findings: review?.findings.filter((f) => f.status === "open") ?? [], ...(gate ? { gate: gateDigest(gate, name) } : {}) });
  const parent = sessionOf(ctx);
  const result = await ctx.newSession({
    ...(parent ? { parentSession: parent } : {}),
    withSession: async (next) => {
      const current = readActive(next.cwd);
      if (current?.name !== name) return;
      const session = sessionOf(next);
      if (!session) return next.ui.notify("pb needs a saved session to revise in.", "warning");
      discardStagedLock(current.planning);
      if (current.planning) forgetLockRequest(current.planning);
      forgetSeededTests(current.planning);
      markLiveSession(session);
      // The build's session no longer owns the change: nothing builds while its plan is open.
      const { build: _build, ...rest } = current;
      writeActive(next.cwd, { ...rest, planning: session, pid: process.pid, lockRounds: 0, revising: true }, humanAuthority(session));
      appendLog(next.cwd, { type: "revise-start", change: name });
      refreshWhere(next);
      // The planner's model is set by the new session itself, on its first turn: this command's `pi` is the old one's.
      plannerModelOwed.add(session);
      await next.sendUserMessage(prompt);
    },
  });
  if (result.cancelled) ctx.ui.notify("The revision was not started.", "warning");
}

/** How much of one failing test's output the red check shows: enough for its first error, for up to 12 tests. */
const RED_EVIDENCE_CHARS = 1_200;

/**
 * The OS boundary around planning's shell, or undefined where the machine has none: it may write the temp
 * directories, build tools' caches and the workspace's repositories, whose every change is measured and named,
 * but never a repository's git metadata (its history, refs, hooks and config), any repository's pb state, or an installed
 * tree (patching the install before the lock would decide the contract before it is agreed).
 */
function planningSandbox(cwd: string): Sandbox | undefined {
  const repos = [projectRepo(cwd), ...workspaceSiblings(cwd)];
  return workingSandbox([...tempRoots(), ...cacheDirs(), ...repos.map((r) => r.root)], [...repos.map((r) => path.join(r.root, ".git")), ...repos.map((r) => path.join(r.root, ".pi")), ...repos.flatMap((r) => installDirs(r.root))]);
}

export function registerPlan(pi: ExtensionAPI) {
  pi.registerCommand(cmd("plan"), {
    description: `Plan a change with Pi. The project's files stay untouched; /pb:build locks its acceptance tests and starts the build when you are happy with it. On a locked change, reopens its plan in a fresh session (--new <what> starts a different change instead). "off" leaves planning; no argument plans on in this conversation.`,
    handler: async (args, ctx) => {
      const words = args.trim().split(/\s+/).filter(Boolean);
      const fresh = words[0] === "--new";
      const what = (fresh ? words.slice(1) : words).join(" ");
      if (what === "off" && !fresh) return stopPlanning(ctx);
      if (!ctx.isIdle()) return ctx.ui.notify("Pi is busy: wait for the current turn to finish.", "warning");
      const session = sessionOf(ctx);
      if (!session) return ctx.ui.notify("pb needs a saved session to plan in.", "warning");
      const active = readActive(ctx.cwd);
      if (active && liveElsewhere(active, session)) return ctx.ui.notify(`Another session is working on ${active.name ?? "a plan"} in this project.`, "warning");
      if (!what && hasRole(active, session, "planning")) return ctx.ui.notify(`This session is already ${active?.revising ? "revising" : "planning"}: /${cmd("plan")} off leaves it.`, "info");
      // On a locked change, the plan is reopened rather than replaced: what was built stays, and the brief gains a revision.
      if (active?.name && !fresh && readLock(ctx.cwd, active.name)) return startRevision(ctx, active, what);
      if (active?.name) {
        if (!ctx.hasUI) return ctx.ui.notify(`${active.name} is still active: commit it with /${cmd("commit")} first.`, "warning");
        const ok = await askConfirm(ctx, { title: `Start a new plan?`, message: `${active.name} is still active. A new plan leaves its files as they are, and pb stops tracking it. To rethink part of ${active.name} instead, /${cmd("plan")} <what> without --new reopens its plan.`, body: "asks whether to start a new plan", change: active.name, requested: true });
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
  pi.on("before_agent_start", async (e, ctx) => {
    const sections = e.systemPromptOptions.sections as Record<string, string>;
    const active = readActive(ctx.cwd);
    const session = sessionOf(ctx);
    if (session && plannerModelOwed.delete(session)) await applyPlannerModel(pi, ctx, readConfig(ctx.cwd).config.planner);
    if (hasRole(active, sessionOf(ctx), "planning"))
      sections[PLANNER_SECTION] = (active?.revising ? reviserSection : plannerSection)(readConfig(ctx.cwd).config.extra.plan, os.tmpdir(), planningSandbox(ctx.cwd) !== undefined);
    else delete sections[PLANNER_SECTION];
  });

  // A planning session compacts early, on pb's instructions, rather than at Pi's limit with Pi's: the ledger
  // the planner ends every reply with is the plan's live state, and a generic summary drops it first. Pi's
  // own threshold remains the fallback — this only ever asks earlier, with the instructions attached. (The
  // build session needs none of this: its compaction is pb's own summary from state, no model call.)
  pi.on("turn_end", (_e, ctx) => {
    const session = sessionOf(ctx);
    if (!session || compactingSessions.has(session)) return;
    if (!hasRole(readActive(ctx.cwd), session, "planning")) return;
    const usage = ctx.getContextUsage?.();
    if (!usage?.tokens || !usage.contextWindow) return;
    if (usage.tokens < Math.min(Math.floor(PLANNER_COMPACT_FRACTION * usage.contextWindow), PLANNER_COMPACT_MAX_TOKENS)) return;
    compactingSessions.add(session);
    ctx.compact({
      customInstructions: PLANNER_SUMMARY_INSTRUCTIONS,
      onComplete: () => compactingSessions.delete(session),
      onError: () => compactingSessions.delete(session),
    });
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
    const list = `${changed.slice(0, 20).join(", ")}${changed.length > 20 ? ` and ${changed.length - 20} more` : ""}`;
    const note = readActive(ctx.cwd)?.revising
      ? `\n\n[pb] This command changed files in the workspace: ${list}. Revising leaves the workspace as it is: say so to the human; these changes are in the change now, where the gate and the review will see them, and /${cmd("undo")} is how they go back.`
      : `\n\n[pb] This command changed files in the workspace: ${list}. Planning leaves the workspace as it is: say so to the human; pb keeps these out of the change.`;
    return { content: [...ev.content, { type: "text" as const, text: note }] };
  });

  pi.registerTool({
    name: "pb_lock",
    label: "Lock the plan",
    description: "Only when pb asks you to lock (the human typed /pb:build): lock the plan as a brief and red acceptance tests; pb starts the build after pb_lock_confirm. Follow the lock rules of the planning instructions.",
    ...pbToolRenderers("pb_lock"),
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
      if (active.revising) throw new Error(`${active.name} is locked: a revision is recorded with pb_revise.`);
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

      const parseNew = newFileParser(ctx.cwd, problems);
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

      const { tests, behaviourOf, note } = await testsFromWriter(pi, ctx, config, { active, brief, behaviours, ...(params.notes ? { notes: params.notes } : {}), fixtures: fixtures.flatMap((x) => [x.source, ...x.copies]), repos: named.filter((r): r is Repo => !!r), signal, onUpdate, parseNew, problems, tool: "pb_lock" });
      const writerNote = note ? `\nThe test writer's note: ${note}` : "";

      // The change's repositories, each measured from a snapshot taken before pb writes anything.
      const repos = new Map<string, Repo>([[PROJECT, projectRepo(ctx.cwd)]]);
      for (const f of [...tests, ...fixtures.flatMap((x) => [x.source, ...x.copies])]) repos.set(f.at.repo.name, f.at.repo);
      for (const r of named) if (r) repos.set(r.name, r);
      // A submodule is snapshotted at the commit recorded for it: one never checked out, or carrying
      // uncommitted work the snapshot would silently leave behind, stops the lock by name here instead of
      // the gate judging an empty folder or stale bytes later.
      const submoduleIssues = [...repos.values()].flatMap((repo) => submoduleProblems(repo.root).map((p) => (repo.name === PROJECT ? p : `${repo.name}: ${p}`)));
      if (submoduleIssues.length) throw new Error(`Not locked:\n${submoduleIssues.map((p) => `- ${p}`).join("\n")}`);
      const bases: { name: string; base: string }[] = [];
      for (const repo of repos.values()) {
        const base = snapshot(repo, `pb: base of ${name}`);
        if (!base) throw new Error(`Not locked: pb could not snapshot ${repo.name === PROJECT ? "the project" : repo.name} (a git repository with at least one commit?).`);
        bases.push({ name: repo.name, base });
      }
      // Whatever the locked runner is, the gate also runs the project's own suite command. When that command is
      // a package-manager script (`npm test`, `pnpm run test:unit`, …), package.json decides what runs, so hash
      // the script it resolves to — by its own name, not always "test". Beside it, hash the runner-config
      // inputs that could deselect pre-existing tests without touching a test file, so editing one to do so
      // is the human's to accept, never the builder's to slip in.
      const commandInputs: LockedFile[] = [...repos.values()].flatMap((repo) => {
        const test = stackCommands(repo.root, repo.name, config).test;
        const name = test ? testScriptName(test) : undefined;
        const script = name ? packageScript(repo.root, name) : undefined;
        const inputs: LockedFile[] = script === undefined ? [] : [{ path: shownPath(repo.name, "package.json"), sha256: sha256(script), script: name! }];
        const runner = test ? runnerOf(shellCommand(test), repo.root) : undefined;
        if (runner)
          for (const c of runnerConfigInputs(repo.root, runner)) inputs.push({ path: shownPath(repo.name, c.rel), sha256: sha256(c.text), ...(c.part ? { part: c.part } : {}) });
        return inputs;
      });

      const written = new Written(pendingLockRecord(ctx.cwd), session);
      try {
        for (const x of fixtures) for (const f of [x.source, ...x.copies]) written.write(absolutePath(f.at), f.content);
        const { passing, red, unrunnable } = await redCheck(ctx.cwd, config, tests, written, signal);
        refuseUnrunnable(ctx.cwd, active, session!, unrunnable, writerNote, "pb_lock");
        refuseStillPassing(ctx.cwd, active, session!, passing, "pb_lock");

        // Not locked yet: the planner reads why each test fails, while a test broken by its own setup can still be fixed.
        stagedLocks.set(session!, { kind: "lock", written, name, title, brief, tests, fixtures, repos, bases, commandInputs, passing, trees: new Map([...repos.values()].map((r) => [r.name, treeId(r)])) });
        return { content: [{ type: "text", text: redReport({ tests, red, passing, behaviourOf, note, adds: "this change adds", tool: "pb_lock" }) }], details: undefined };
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
    ...pbToolRenderers("pb_lock_confirm"),
    parameters: Type.Object({}),
    async execute(_id, _params, _signal, _onUpdate, ctx) {
      const session = sessionOf(ctx);
      const active = readActive(ctx.cwd);
      if (!active) throw new Error(`No active plan: start one with /${cmd("plan")} <what>.`);
      requireRole(active, session, "planning");
      const waiting = stagedLocks.get(session!);
      if (!waiting) throw new Error(`Nothing is waiting to be locked: ${active.revising ? "call pb_revise first" : "call pb_lock with the tests"}.`);
      stagedLocks.delete(session!);
      if (waiting.kind === "revision") return applyRevision(pi, ctx, active, session!, waiting);
      const staged = waiting;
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
          forgetSeededTests(session);
        }
        return { content: [{ type: "text", text: "Locked. pb starts the build in a fresh session: stop here." }], details: undefined, terminate: true };
      } catch (e) {
        written.rollback();
        throw e;
      }
    },
  });

  pi.registerTool({
    name: "pb_revise",
    label: "Record the revision",
    description: "Only while revising a locked change, once pb asks you to record it (the human typed /pb:build): the decisions the brief gains, new acceptance tests, changes to locked ones. Follow the revision rules of your instructions.",
    ...pbToolRenderers("pb_revise"),
    parameters: Type.Object({
      decisions: Type.String({ minLength: 1, maxLength: MAX_DECISIONS_CHARS, description: "markdown, no headings: what was settled and why, for a builder who wasn't in this conversation, naming the review findings it settles by id" }),
      behaviours: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: MAX_BEHAVIOUR_CHARS, description: "one new acceptance test: the behaviour it proves, through which entry point, the input and the expected outcome" }), { minItems: 1, maxItems: MAX_TEST_FILES, description: "new acceptance tests, which a fresh test writer writes from the brief, this revision and these lines" })),
      notes: Type.Optional(Type.String({ maxLength: TEXT_LIMITS.requestReason, description: "on a second call: what the last red check showed and what the writer must change" })),
      lockedChanges: Type.Optional(Type.Array(Type.Object({
        path: Type.String({ description: "the locked test or fixture, as the lock lists it" }),
        edits: Type.Optional(Type.Array(Type.Object({ oldText: Type.String({ minLength: 1 }), newText: Type.String() }), { minItems: 1, maxItems: 50, description: "the change, applied in order to the locked file, as with edit" })),
        content: Type.Optional(Type.String({ minLength: 1, maxLength: TEXT_LIMITS.lockedFile, description: "instead of edits, for a rewrite: the whole new content" })),
        reason: Type.String({ minLength: 1, maxLength: TEXT_LIMITS.requestReason, description: "why it changes: the decision behind it" }),
      }), { minItems: 1, maxItems: MAX_TEST_FILES, description: "changes to what locked tests check: the human grants or refuses each" })),
    }),
    async execute(_id, params, signal, onUpdate, ctx) {
      const session = sessionOf(ctx);
      const active = readActive(ctx.cwd);
      if (!active?.revising || !active.name) throw new Error(`Not revising: pb_revise records a revision of a locked change, which /${cmd("plan")} <what> on that change opens.`);
      requireRole(active, session, "planning");
      // Only the human ends a revision, as they end planning.
      if (!lockRequested(session!)) throw new Error(`Not yet: the human ends the revision by typing /${cmd("build")} when they are happy with it, and pb then asks you to record it. Until then answer and refine.`);
      const lock = readLock(ctx.cwd, active.name);
      if (!lock) throw new Error(`${active.name}'s lock can't be read.`);
      const { config } = readConfig(ctx.cwd);
      discardStagedLock(session);

      const problems: string[] = [];
      // The decisions join the brief under pb's own heading: a heading of theirs would read as a section of the plan.
      const decisions = safeBlock(params.decisions).replace(/^#{1,6}[ \t]+(.*)$/gm, "**$1**").trim();
      if (!decisions || decisions.length > MAX_DECISIONS_CHARS) problems.push(`decisions: 1 to ${MAX_DECISIONS_CHARS} characters`);
      const behaviours = (params.behaviours ?? []).map((b) => safeLine(b)).filter(Boolean);
      if (behaviours.length > MAX_TEST_FILES || behaviours.some((b) => b.length > MAX_BEHAVIOUR_CHARS)) problems.push(`behaviours: at most ${MAX_TEST_FILES} lines of at most ${MAX_BEHAVIOUR_CHARS} characters`);
      const changes: StagedRevision["changes"] = [];
      for (const c of params.lockedChanges ?? []) {
        const at = parseShownPath(ctx.cwd, c.path);
        const shown = at ? shownPath(at.repo.name, at.rel) : safeLine(c.path).slice(0, 100);
        if (!at || !lockedPaths(lock).has(shown)) { problems.push(`lockedChanges ${shown}: not a locked file of ${lock.name}`); continue; }
        if (changes.some((x) => x.path === shown)) { problems.push(`lockedChanges ${shown}: named twice`); continue; }
        const reason = safeLine(c.reason);
        if (!reason || reason.length > TEXT_LIMITS.requestReason) { problems.push(`lockedChanges ${shown}: a reason of 1 to ${TEXT_LIMITS.requestReason} characters`); continue; }
        if ((c.edits === undefined) === (c.content === undefined)) { problems.push(`lockedChanges ${shown}: either edits or the whole new content, not both`); continue; }
        let content: string;
        try {
          content = c.edits ? editLocked(ctx.cwd, lock, shown, c.edits) : c.content!;
        } catch (e) {
          problems.push(`lockedChanges ${String((e as Error).message)}`);
          continue;
        }
        if (!content || content.length > TEXT_LIMITS.lockedFile) { problems.push(`lockedChanges ${shown}: content must be 1 to ${TEXT_LIMITS.lockedFile} characters`); continue; }
        // The human grants the text they see: a control character that repaints the dialog would forge the grant.
        if (hasHiddenControl(content)) { problems.push(`lockedChanges ${shown}: no control characters other than newlines, tabs and carriage returns`); continue; }
        changes.push({ path: shown, content, reason });
      }
      if (problems.length) throw new Error(`Not revised:\n${problems.map((p) => `- ${p}`).join("\n")}`);

      const revision = nextRevision(readBrief(ctx.cwd, lock.name) ?? "");
      const repos = new Set(lock.repos.map((r) => r.name));
      const written = new Written(pendingLockRecord(ctx.cwd), session, true);
      try {
        if (!behaviours.length) {
          const staged: StagedRevision = { kind: "revision", written, name: lock.name, decisions, tests: [], passing: [], changes, trees: changeTrees(ctx.cwd, lock) };
          return await applyRevision(pi, ctx, active, session!, staged);
        }
        // The writer reads the brief with this revision in it: what the new tests prove is what the fix pass builds.
        const brief = `${readBrief(ctx.cwd, lock.name) ?? ""}\n\n## Revision ${revision} (proposed)\n\n${decisions}`;
        const { tests, behaviourOf, note } = await testsFromWriter(pi, ctx, config, { active, brief, behaviours, ...(params.notes ? { notes: params.notes } : {}), fixtures: [], repos: lock.repos.flatMap((r) => {
          const repo = repoByName(ctx.cwd, r.name);
          return repo ? [repo] : [];
        }), signal, onUpdate, parseNew: newFileParser(ctx.cwd, problems, repos), problems, tool: "pb_revise" });
        const writerNote = note ? `\nThe test writer's note: ${note}` : "";
        const { passing, red, unrunnable } = await redCheck(ctx.cwd, config, tests, written, signal);
        refuseUnrunnable(ctx.cwd, active, session!, unrunnable, writerNote, "pb_revise");
        refuseStillPassing(ctx.cwd, active, session!, passing, "pb_revise");
        stagedLocks.set(session!, { kind: "revision", written, name: lock.name, decisions, tests, passing, changes, trees: changeTrees(ctx.cwd, lock) });
        const report = redReport({ tests, red, passing, behaviourOf, note, adds: "the fix pass adds", tool: "pb_revise" });
        return { content: [{ type: "text", text: changes.length ? `${report}\n\nAt pb_lock_confirm the human also decides the changes to ${changes.map((c) => c.path).join(", ")}.` : report }], details: undefined };
      } catch (e) {
        written.rollback();
        throw e;
      }
    },
  });
}
