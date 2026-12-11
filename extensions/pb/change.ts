/**
 * A change's state on disk, under `.pi/pb/changes/<name>/`:
 *   brief.md       the brief the plan agreed
 *   lock.json      the locked tests, contract fixtures, repositories and their bases
 *   gate.json      the last gate result, consecutive red attempts, and the green snapshots undo returns to
 *   findings.json  the last review: its findings (open or fixed) and what the follow-up review said of each
 * plus `.pi/pb/active.json` (the active change and its sessions) and `.pi/pb/log.jsonl` (one line per event).
 *
 * There is no phase machine: where a change stands is derived from which files exist. Everything read back is
 * untrusted (a hand edit, a model with a shell): it is parsed defensively and validated before use.
 */
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { KEBAB_NAME } from "./names.ts";
import { hasHiddenControl } from "./shell-rules.ts";
import { CARGO_TARGET, JVM_CLASS, NATIVE_RUNNERS, type NativeLock, type NativeRunner } from "./locked-tests.ts";
import { lockedTestCommand } from "./test-spec.ts";
import { COMMIT_ID, PROJECT, isRepoName, isShownPath, relOfShown, repoOfShown } from "./workspace.ts";
import type { CheckName, CheckOutcome, GateResult } from "./gate.ts";
import type { TestFailure } from "./test-reports.ts";

export const STATE_DIR = path.join(".pi", "pb");

export interface LockedFile {
  /** the shown path ("src/a.test.ts", "../web/src/a.test.ts") */
  path: string;
  sha256: string;
  /** command inputs only: the package script whose text the hash holds, when the test command runs one by a name other than "test" */
  script?: string;
  /** runner-config inputs only: which part of the file the hash holds ("file" whole, a package.json key, a manifest section), so editing it to deselect pre-existing tests is the human's to accept */
  part?: string;
}

/** A locked acceptance test: a `node <file>` script, or with `native`, a test in the project's own framework. */
export interface LockedTest extends LockedFile {
  native?: NativeLock;
}

export interface ContractFixture {
  source: string;
  copies: string[];
}

export interface RepoBase {
  name: string;
  /** the snapshot commit the change is measured from */
  base: string;
}

export interface LockChangeRequest {
  id: number;
  path: string;
  reason: string;
  content: string;
  status: "pending" | "granted" | "refused";
  at: string;
  /** who decided it: the human, or the referee (or pb's classifier, referee.ts) for a repair that leaves what the test checks as it was */
  decidedBy?: "human" | "referee" | "classifier";
  /** the ruling's reason, when one ruled */
  ruling?: string;
  /** sha256 of brief + locked hash + this proposal, when the referee last ruled on exactly that: an unchanged request is not re-ruled */
  ruledKey?: string;
}

export interface Lock {
  name: string;
  title: string;
  lockedAt: string;
  /** the acceptance tests: the one list the gate runs, each as `node <file>` */
  tests: LockedTest[];
  fixtures: ContractFixture[];
  /** every fixture file, source and copies, with its hash: locked like the tests */
  fixtureFiles: LockedFile[];
  /** command-defining inputs (e.g. package.json's test script), hashed at lock time */
  commandInputs: LockedFile[];
  repos: RepoBase[];
  /** the other repositories beside the project, by their working-tree id at the lock */
  others: { name: string; tree: string }[];
  /** files that changed while planning (not part of the change) */
  changedWhilePlanning: string[];
  /** tests still passing after the planner's rewrite rounds, locked anyway */
  passingAtLock: string[];
  requests: LockChangeRequest[];
}

/** How far a red gate got: fewer checks skipped behind a failure is further, then fewer problems. */
export interface GateProgress {
  skipped: number;
  problems: number;
}

export interface GateState {
  /** red gates since the last green one, or the human's resume, that got no further than the best before them */
  attempts: number;
  /** the furthest any of those red gates got: one that gets further is progress, and spends no attempt */
  best?: GateProgress;
  /** red gates in a row, progress or not: a safety net under the progress rule (`gatePaused`) */
  reds?: number;
  last?: GateResult;
  greens: { at: string; snapshots: Record<string, string> }[];
  /** what the builder said it assumed where the brief was silent */
  assumed?: string[];
  /** the human's own words for the current fix pass, from `/pb:build [direction]` */
  direction?: string;
}

export type FindingKind = "bug" | "gap";
export type Priority = "P0" | "P1" | "P2";

export type FindingStatus = "open" | "fixed";

/**
 * One review finding. `detail` is what the reviewer said: the defect, the change it wants, and for a bug the
 * regression test worth having. `file` is display text — nothing builds a path from a finding.
 */
export interface Finding {
  id: number;
  priority: Priority;
  kind: FindingKind;
  file?: string;
  line?: number;
  title: string;
  detail: string;
  status: FindingStatus;
}

/** What the follow-up reviewer said about one finding it was given: pb's merge into `status` comes from this. */
export interface FollowUpResult {
  id: number;
  fixed: boolean;
  why: string;
}

/**
 * The locked file a finding is about, when it questions the agreed contract itself (a locked acceptance test or
 * contract fixture). Only the human changes those: such a finding is theirs to settle, never a task for the builder.
 */
export const lockedFileOf = (f: Finding, lock: Lock): string | undefined => {
  const file = f.file?.replace(/^\.\//, "");
  return file && [...lock.tests, ...lock.fixtureFiles].some((t) => t.path === file) ? file : undefined;
};

export type Verdict = "PASS" | "CHANGES NEEDED" | "UNVERIFIED" | "NO VERDICT";

export interface ReviewState {
  at: string;
  verdict: Verdict;
  gateOk: boolean;
  /** the snapshot of every repository this review judged: a follow-up review diffs from here to now */
  reviewedSnapshots: Record<string, string>;
  findings: Finding[];
  /**
   * The finding ids a builder was actually sent to fix, written each time a pass is sent its list: the full
   * review's hand-off and a resumed `/pb:build`. It is what the follow-up review is allowed to judge, what a
   * compacted session is told it owes, and what the report counts as "not sent".
   */
  sent?: number[];
  /** the follow-up review's own report, kept as the evidence behind each finding's status */
  followUp?: { at: string; results: FollowUpResult[] };
  /**
   * Fix passes pb sent on its own since the full review or the human's last `/pb:build`: each one followed a
   * follow-up review that left fewer open P0/P1 findings than before it (`anotherPass`, build.ts).
   */
  autoPasses?: number;
}

export interface Active {
  name?: string;
  planning?: string;
  build?: string;
  pid: number;
  since: string;
  /** the project's working-tree snapshot when planning began, and the other repositories' tree ids */
  planningSnapshot?: string;
  planningTrees?: Record<string, string>;
  /** red-run rounds the planner spent rewriting tests that already passed */
  lockRounds?: number;
  /** the locked change's plan is reopened: `planning` is the session revising it, and no session builds meanwhile */
  revising?: true;
}

export const now = (): string => new Date().toISOString().replace("T", " ").slice(0, 19);

export const sha256 = (text: string | Buffer): string => crypto.createHash("sha256").update(text).digest("hex");

const stateDir = (cwd: string) => path.join(cwd, STATE_DIR);

/** The only change-name → path point: anything that isn't a kebab name throws before a path is built. */
export function changeDir(cwd: string, name: string): string {
  if (!KEBAB_NAME.test(name)) throw new Error(`not a change name: ${JSON.stringify(name).slice(0, 80)}`);
  return path.join(stateDir(cwd), "changes", name);
}

function readJson(file: string): unknown {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return undefined;
  }
}

/** Written whole or not at all: a crash mid-write never leaves half a file. */
export function writeJson(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`);
  fs.renameSync(tmp, file);
}

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const isString = (v: unknown): v is string => typeof v === "string";
const isNonEmpty = (v: unknown, limit: number): v is string => isString(v) && v.trim().length > 0 && v.length <= limit;
const isSha256 = (v: unknown): v is string => isString(v) && /^[0-9a-f]{64}$/.test(v);
const isCommit = (v: unknown): v is string => isString(v) && COMMIT_ID.test(v);

/** Decode an optional array: absent means empty, any malformed entry refuses the whole document. */
function arrayOf<T>(v: unknown, decode: (x: unknown) => T | undefined): T[] | undefined {
  if (v === undefined) return [];
  if (!Array.isArray(v)) return undefined;
  const out: T[] = [];
  for (const x of v) {
    const item = decode(x);
    if (item === undefined) return undefined;
    out.push(item);
  }
  return out;
}

const recordOf = (v: unknown, decode: (x: unknown) => string | undefined): Record<string, string> | undefined => {
  if (!isRecord(v)) return undefined;
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(v)) {
    const decoded = decode(value);
    if (!isRepoName(key) || decoded === undefined) return undefined;
    out[key] = decoded;
  }
  return out;
};

const PLAIN_NAME = /^[A-Za-z0-9:._-]+$/;
const decodeLockedFile = (x: unknown): LockedFile | undefined =>
  isRecord(x) && isShownPath(x.path) && isSha256(x.sha256)
    ? {
        path: x.path,
        sha256: x.sha256,
        ...(isString(x.script) && x.script.length <= 64 && PLAIN_NAME.test(x.script) ? { script: x.script } : {}),
        ...(isString(x.part) && x.part.length <= 64 && PLAIN_NAME.test(x.part) ? { part: x.part } : {}),
      }
    : undefined;

const decodeNative = (x: unknown): NativeLock | undefined => {
  if (!isRecord(x) || !NATIVE_RUNNERS.includes(x.runner as NativeRunner)) return undefined;
  const runner = x.runner as NativeRunner;
  if (typeof x.cases !== "number" || !Number.isInteger(x.cases) || x.cases < 1 || x.cases > 10_000) return undefined;
  const pattern = runner === "maven" || runner === "gradle" ? JVM_CLASS : runner === "cargo" ? CARGO_TARGET : undefined;
  if (pattern ? !(isString(x.target) && pattern.test(x.target)) : x.target !== undefined) return undefined;
  return { runner, cases: x.cases, ...(pattern ? { target: x.target as string } : {}) };
};

const decodeLockedTest = (x: unknown): LockedTest | undefined => {
  const file = decodeLockedFile(x);
  if (!file || !isRecord(x)) return undefined;
  if (x.native === undefined) return file;
  const native = decodeNative(x.native);
  return native ? { ...file, native } : undefined;
};

const decodeFixture = (x: unknown): ContractFixture | undefined => {
  if (!isRecord(x) || !isShownPath(x.source)) return undefined;
  const copies = arrayOf(x.copies, (c) => (isShownPath(c) ? c : undefined));
  return copies === undefined ? undefined : { source: x.source, copies };
};

const decodeRepo = (x: unknown): RepoBase | undefined =>
  isRecord(x) && isRepoName(x.name) && isCommit(x.base) ? { name: x.name, base: x.base } : undefined;

const decodeOther = (x: unknown): { name: string; tree: string } | undefined =>
  isRecord(x) && isRepoName(x.name) && isCommit(x.tree) ? { name: x.name, tree: x.tree } : undefined;

/**
 * How long each piece of model-written text pb stores may be: one table, written into each tool's schema so the
 * model knows the bound before it writes, checked again by the tool, and by the decoders on read-back. A bound
 * keeps pb's state and dialogs finite; it is never a judgement on how much evidence is enough.
 */
export const TEXT_LIMITS = {
  /** a locked test or fixture, at the lock and in a request to change one: what can be locked can be corrected */
  lockedFile: 300_000,
  /** why a locked file is wrong, shown with the request */
  requestReason: 4_000,
  findingTitle: 600,
  findingDetail: 4_000,
  findingFile: 300,
  /** a follow-up review's reason for its answer on one finding */
  followUpWhy: 1_000,
  /** the referee's reason for its ruling on a lock-change request */
  refereeWhy: 1_000,
  /** the referee's question to the human about a contract change: one plain sentence */
  refereeQuestion: 400,
  /** what granting, or refusing, that change does: one line each */
  refereeOutcome: 300,
} as const;

const decodeRequest = (x: unknown): LockChangeRequest | undefined => {
  if (!isRecord(x) || typeof x.id !== "number" || !Number.isInteger(x.id) || x.id < 0) return undefined;
  if (!isShownPath(x.path) || !isString(x.reason) || !isString(x.content) || !isString(x.at)) return undefined;
  if (x.reason.length > TEXT_LIMITS.requestReason || hasHiddenControl(x.reason)) return undefined;
  if (x.content.length > TEXT_LIMITS.lockedFile || hasHiddenControl(x.content)) return undefined;
  const status = x.status;
  if (status !== "pending" && status !== "granted" && status !== "refused") return undefined;
  if (x.decidedBy !== undefined && x.decidedBy !== "human" && x.decidedBy !== "referee" && x.decidedBy !== "classifier") return undefined;
  if (x.ruling !== undefined && !(isString(x.ruling) && x.ruling.length <= TEXT_LIMITS.refereeWhy && !hasHiddenControl(x.ruling))) return undefined;
  if (x.ruledKey !== undefined && !(isString(x.ruledKey) && /^[0-9a-f]{64}$/.test(x.ruledKey))) return undefined;
  return { id: x.id, path: x.path, reason: x.reason, content: x.content, status, at: x.at, ...(x.decidedBy ? { decidedBy: x.decidedBy } : {}), ...(isString(x.ruling) ? { ruling: x.ruling } : {}), ...(isString(x.ruledKey) ? { ruledKey: x.ruledKey } : {}) };
};

/** Decode a lock from any source: the one validation rule shared by read-back and writes. */
export function decodeLock(raw: unknown, name: string): Lock | undefined {
  if (!isRecord(raw) || raw.name !== name || !isString(raw.title)) return undefined;
  const repos = arrayOf(raw.repos, decodeRepo);
  const tests = arrayOf(raw.tests, decodeLockedTest);
  const fixtures = arrayOf(raw.fixtures, decodeFixture);
  const fixtureFiles = arrayOf(raw.fixtureFiles, decodeLockedFile);
  const commandInputs = arrayOf(raw.commandInputs, decodeLockedFile);
  const others = arrayOf(raw.others, decodeOther);
  const changedWhilePlanning = arrayOf(raw.changedWhilePlanning, (x) => (isString(x) ? x : undefined));
  const passingAtLock = arrayOf(raw.passingAtLock, (x) => (isString(x) ? x : undefined));
  const requests = arrayOf(raw.requests, decodeRequest);
  if (!repos || !tests || !fixtures || !fixtureFiles || !commandInputs || !others || !changedWhilePlanning || !passingAtLock || !requests) return undefined;
  if (!repos.some((r) => r.name === PROJECT)) return undefined;
  // Every locked path must belong to a repository the lock names: a sibling prefix that isn't one (the project
  // under `../<its own name>`, a folder beside it) would otherwise escape the gate's hash check.
  const named = new Set(repos.map((r) => r.name));
  const inRepos = (shown: string) => named.has(repoOfShown(shown));
  if (!tests.every((t) => inRepos(t.path)) || !fixtureFiles.every((f) => inRepos(f.path))) return undefined;
  // Each locked test must be a file `node <file>` can run: the gate renders its command from the path alone.
  if (!tests.every((t) => lockedTestCommand(relOfShown(t.path)))) return undefined;
  if (!fixtures.every((f) => inRepos(f.source) && f.copies.every(inRepos))) return undefined;
  // A lock-change request may only ever name a locked file (and, for a fixture, its closure); never a fresh path.
  const lockedSet = new Set([...tests.map((t) => t.path), ...fixtureFiles.map((f) => f.path)]);
  if (!requests.every((r) => lockedSet.has(r.path))) return undefined;
  return { name, title: raw.title, lockedAt: isString(raw.lockedAt) ? raw.lockedAt : "", tests, fixtures, fixtureFiles, commandInputs, repos, others, changedWhilePlanning, passingAtLock, requests };
}

/** A lock read back, or undefined when it's missing or broken; a stored revision that isn't a full commit id is refused. */
export const readLock = (cwd: string, name: string): Lock | undefined => decodeLock(readJson(path.join(changeDir(cwd, name), "lock.json")), name);

export function writeLock(cwd: string, lock: Lock, authority: Authority): void {
  checkAuthority(authority, ["build", "planning", "human"], "the lock");
  // A writer must not persist a document its own reader would reject: that would make the change unusable.
  if (!decodeLock(lock, lock.name)) throw new Error("The lock has a path, revision or entry pb cannot read back.");
  writeJson(path.join(changeDir(cwd, lock.name), "lock.json"), lock);
}

export function readBrief(cwd: string, name: string): string | undefined {
  try {
    return fs.readFileSync(path.join(changeDir(cwd, name), "brief.md"), "utf8");
  } catch {
    return undefined;
  }
}

export function writeBrief(cwd: string, name: string, brief: string): void {
  const dir = changeDir(cwd, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "brief.md"), brief);
}

const CHECK_NAMES: readonly CheckName[] = ["lock", "contract fixtures", "format", "build", "locked tests", "tests", "lint", "analyzer"];
const isCheckName = (v: unknown): v is CheckName => isString(v) && (CHECK_NAMES as readonly string[]).includes(v);
const isCheckStatus = (v: unknown): v is CheckOutcome["status"] => v === "passed" || v === "failed" || v === "not configured" || v === "skipped";

const decodeFailure = (x: unknown): TestFailure | undefined =>
  isRecord(x) && isString(x.name) && isString(x.message) && (x.at === undefined || isString(x.at)) ? { name: x.name, message: x.message, ...(isString(x.at) ? { at: x.at } : {}) } : undefined;

const PROOF_KINDS: readonly NonNullable<CheckOutcome["kind"]>[] = ["failed", "skipped", "not-run"];
const isProofKind = (v: unknown): v is NonNullable<CheckOutcome["kind"]> => isString(v) && (PROOF_KINDS as readonly string[]).includes(v);

const decodeCheck = (x: unknown): CheckOutcome | undefined => {
  if (!isRecord(x) || !isRepoName(x.repo) || !isCheckName(x.check) || !isCheckStatus(x.status)) return undefined;
  if (x.command !== undefined && !isString(x.command)) return undefined;
  if (x.detail !== undefined && !isString(x.detail)) return undefined;
  if (x.kind !== undefined && !isProofKind(x.kind)) return undefined;
  const failures = x.failures === undefined ? undefined : arrayOf(x.failures, decodeFailure);
  if (x.failures !== undefined && failures === undefined) return undefined;
  return { repo: x.repo, check: x.check, status: x.status, ...(isString(x.command) ? { command: x.command } : {}), ...(isString(x.detail) ? { detail: x.detail } : {}), ...(isProofKind(x.kind) ? { kind: x.kind } : {}), ...(failures ? { failures } : {}) };
};

const decodeGateResult = (x: unknown): GateResult | undefined => {
  if (!isRecord(x) || !isString(x.at) || typeof x.ok !== "boolean") return undefined;
  const checks = arrayOf(x.checks, decodeCheck);
  const weakening = arrayOf(x.weakening, (s) => (isString(s) ? s : undefined));
  const blocking = arrayOf(x.blocking, (s) => (isString(s) ? s : undefined));
  const notes = arrayOf(x.notes, (s) => (isString(s) ? s : undefined));
  const unattributed = arrayOf(x.unattributed, (s) => (isString(s) ? s : undefined));
  const snapshots = recordOf(x.snapshots, (v) => (isCommit(v) ? v : undefined));
  if (!checks || !weakening || !blocking || !notes || !unattributed || !snapshots) return undefined;
  if (x.key !== undefined && !(isString(x.key) && /^[0-9a-f]{64}$/.test(x.key))) return undefined;
  return { at: x.at, ok: x.ok, ...(isString(x.key) ? { key: x.key } : {}), checks, weakening, blocking, notes, unattributed, snapshots };
};

export function readGate(cwd: string, name: string): GateState {
  const raw = readJson(path.join(changeDir(cwd, name), "gate.json"));
  if (!isRecord(raw)) return { attempts: 0, greens: [] };
  const greens = arrayOf(raw.greens, (g) => {
    if (!isRecord(g) || !isString(g.at)) return undefined;
    const snapshots = recordOf(g.snapshots, (v) => (isCommit(v) ? v : undefined));
    return snapshots === undefined ? undefined : { at: g.at, snapshots };
  });
  const count = (v: unknown): number | undefined => (typeof v === "number" && Number.isInteger(v) && v >= 0 ? v : undefined);
  const best = isRecord(raw.best) && count(raw.best.skipped) !== undefined && count(raw.best.problems) !== undefined ? { skipped: count(raw.best.skipped)!, problems: count(raw.best.problems)! } : undefined;
  return {
    attempts: typeof raw.attempts === "number" && raw.attempts >= 0 ? Math.floor(raw.attempts) : 0,
    ...(best ? { best } : {}),
    ...(count(raw.reds) !== undefined ? { reds: count(raw.reds)! } : {}),
    last: raw.last === undefined ? undefined : decodeGateResult(raw.last),
    greens: greens ?? [],
    assumed: arrayOf(raw.assumed, (s) => (isString(s) ? s : undefined)) ?? [],
    ...(isString(raw.direction) ? { direction: raw.direction } : {}),
  };
}

/**
 * The capability to write a change's state. Only a session that owns the active change — or a command the
 * human typed — can mint one, and the write functions below refuse anything else. Keeping the check here,
 * on the write itself, means a new command handler cannot accidentally skip it.
 */
export interface Authority {
  readonly role: "build" | "planning" | "human";
  readonly session: string;
}

const makeAuthority = (role: Authority["role"], session: string | undefined): Authority => {
  if (!session) throw new Error("pb needs a saved session to write the change's state.");
  return { role, session };
};

export function buildAuthority(active: Active | undefined, session: string | undefined): Authority {
  if (!session) throw new Error("pb needs a saved session to write the change's state.");
  if (!active || active.build !== session) throw new Error("This session does not own the build of the active change.");
  return makeAuthority("build", session);
}

export function planningAuthority(active: Active | undefined, session: string | undefined): Authority {
  if (!session) throw new Error("pb needs a saved session to write the change's state.");
  if (!active || active.planning !== session) throw new Error("This session does not own the planning of the active change.");
  return makeAuthority("planning", session);
}

/** Minted only inside a command the human typed (never in a model-called tool). */
export const humanAuthority = (session: string | undefined): Authority => makeAuthority("human", session);

const checkAuthority = (authority: Authority, roles: Authority["role"][], name: string) => {
  if (!roles.includes(authority.role)) throw new Error(`This session may not write ${name}.`);
};

export function writeGate(cwd: string, name: string, state: GateState, authority: Authority): void {
  checkAuthority(authority, ["build", "human"], "the gate");
  writeJson(path.join(changeDir(cwd, name), "gate.json"), state);
}

const isPriority = (v: unknown): v is Priority => v === "P0" || v === "P1" || v === "P2";
const isKind = (v: unknown): v is FindingKind => v === "bug" || v === "gap";
const isVerdict = (v: unknown): v is Verdict => v === "PASS" || v === "CHANGES NEEDED" || v === "UNVERIFIED" || v === "NO VERDICT";
const isFindingId = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= 1;

const decodeFinding = (x: unknown): Finding | undefined => {
  if (!isRecord(x) || !isFindingId(x.id)) return undefined;
  if (!isPriority(x.priority) || !isKind(x.kind)) return undefined;
  if (x.status !== "open" && x.status !== "fixed") return undefined;
  if (!isNonEmpty(x.title, TEXT_LIMITS.findingTitle) || !isNonEmpty(x.detail, TEXT_LIMITS.findingDetail)) return undefined;
  // A finding's file is what the reviewer named, shown as it reads; no path is ever built from it.
  if (x.file !== undefined && !(isString(x.file) && x.file.length <= TEXT_LIMITS.findingFile && !hasHiddenControl(x.file))) return undefined;
  if (x.line !== undefined && !(typeof x.line === "number" && Number.isInteger(x.line) && x.line > 0)) return undefined;
  return {
    id: x.id,
    priority: x.priority,
    kind: x.kind,
    ...(isString(x.file) ? { file: x.file } : {}),
    ...(typeof x.line === "number" ? { line: x.line } : {}),
    title: x.title,
    detail: x.detail,
    status: x.status,
  };
};

const decodeFollowUpResult = (x: unknown): FollowUpResult | undefined =>
  isRecord(x) && isFindingId(x.id) && typeof x.fixed === "boolean" && isNonEmpty(x.why, TEXT_LIMITS.followUpWhy) && !hasHiddenControl(x.why)
    ? { id: x.id, fixed: x.fixed, why: x.why }
    : undefined;

const decodeFollowUp = (x: unknown): NonNullable<ReviewState["followUp"]> | undefined => {
  if (!isRecord(x) || !isString(x.at)) return undefined;
  const results = arrayOf(x.results, decodeFollowUpResult);
  return results === undefined ? undefined : { at: x.at, results };
};

/**
 * Decode a review from any source: the one validation rule shared by read-back and writes. A document written
 * by an earlier pb (a finding's `fix` instead of its `detail`, no reviewed snapshots) is refused whole, so a
 * change started on one resumes with a fresh review rather than a half-read verdict.
 */
export function decodeReview(raw: unknown): ReviewState | undefined {
  if (!isRecord(raw) || !isString(raw.at) || !isVerdict(raw.verdict) || typeof raw.gateOk !== "boolean" || !Array.isArray(raw.findings)) return undefined;
  // Ids are how a follow-up review names what it checked, so one id twice would settle two questions with one answer.
  const findings: Finding[] = [];
  for (const f of raw.findings) {
    const decoded = decodeFinding(f);
    if (!decoded || findings.some((x) => x.id === decoded.id)) return undefined;
    findings.push(decoded);
  }
  const reviewedSnapshots = recordOf(raw.reviewedSnapshots, (v) => (isCommit(v) ? v : undefined));
  if (!reviewedSnapshots) return undefined;
  // An id twice in the sent list would be one hand-off counted twice, so the same rule as findings' ids: unique.
  const sent = raw.sent === undefined ? undefined : arrayOf(raw.sent, (v) => (isFindingId(v) ? v : undefined));
  if (raw.sent !== undefined && (!sent || new Set(sent).size !== sent.length)) return undefined;
  const followUp = raw.followUp === undefined ? undefined : decodeFollowUp(raw.followUp);
  if (raw.followUp !== undefined && !followUp) return undefined;
  if (raw.autoPasses !== undefined && !(typeof raw.autoPasses === "number" && Number.isInteger(raw.autoPasses) && raw.autoPasses >= 0)) return undefined;
  return { at: raw.at, verdict: raw.verdict, gateOk: raw.gateOk, reviewedSnapshots, findings, ...(sent ? { sent } : {}), ...(followUp ? { followUp } : {}), ...(typeof raw.autoPasses === "number" ? { autoPasses: raw.autoPasses } : {}) };
}

/** A review read back, or undefined when missing or broken. */
export const readReview = (cwd: string, name: string): ReviewState | undefined => decodeReview(readJson(path.join(changeDir(cwd, name), "findings.json")));

export function writeReview(cwd: string, name: string, state: ReviewState, authority: Authority): void {
  checkAuthority(authority, ["build", "human"], "the review");
  if (!decodeReview(state)) throw new Error("The review has a finding or snapshot pb cannot read back.");
  writeJson(path.join(changeDir(cwd, name), "findings.json"), state);
}

export function readActive(cwd: string): Active | undefined {
  const raw = readJson(path.join(stateDir(cwd), "active.json"));
  if (!isRecord(raw) || typeof raw.pid !== "number" || !Number.isInteger(raw.pid) || raw.pid < 0 || !isString(raw.since)) return undefined;
  if (raw.name !== undefined && !(isString(raw.name) && KEBAB_NAME.test(raw.name))) return undefined;
  if (raw.planning !== undefined && !isString(raw.planning)) return undefined;
  if (raw.build !== undefined && !isString(raw.build)) return undefined;
  if (raw.planningSnapshot !== undefined && !isCommit(raw.planningSnapshot)) return undefined;
  const planningTrees = raw.planningTrees === undefined ? undefined : recordOf(raw.planningTrees, (v) => (isCommit(v) ? v : undefined));
  if (raw.planningTrees !== undefined && planningTrees === undefined) return undefined;
  if (raw.lockRounds !== undefined && !(typeof raw.lockRounds === "number" && Number.isInteger(raw.lockRounds) && raw.lockRounds >= 0)) return undefined;
  // A revision is of a locked change, by a planning session: anything else is not a state pb writes.
  if (raw.revising !== undefined && !(raw.revising === true && isString(raw.name) && isString(raw.planning))) return undefined;
  return {
    ...(isString(raw.name) ? { name: raw.name } : {}),
    ...(isString(raw.planning) ? { planning: raw.planning } : {}),
    ...(isString(raw.build) ? { build: raw.build } : {}),
    pid: raw.pid,
    since: raw.since,
    ...(isString(raw.planningSnapshot) ? { planningSnapshot: raw.planningSnapshot } : {}),
    ...(planningTrees ? { planningTrees } : {}),
    ...(typeof raw.lockRounds === "number" ? { lockRounds: raw.lockRounds } : {}),
    ...(raw.revising === true ? { revising: true as const } : {}),
  };
}

export function writeActive(cwd: string, active: Active, authority: Authority): void {
  checkAuthority(authority, ["build", "planning", "human"], "the active change");
  writeJson(path.join(stateDir(cwd), "active.json"), active);
}

export const clearActive = (cwd: string) => fs.rmSync(path.join(stateDir(cwd), "active.json"), { force: true });

/** An active file that exists but cannot be decoded: no change is unknown, this change is unreadable. */
export function activeUnreadable(cwd: string): boolean {
  return fs.existsSync(path.join(stateDir(cwd), "active.json")) && readActive(cwd) === undefined;
}

/** A process is alive when signal 0 reaches it (EPERM: it exists, owned by someone else). */
export function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Sessions currently alive in this Pi process; a stale session file from an old tab must not block a resume. */
const liveSessions = new Set<string>();
export const markLiveSession = (session: string | undefined): void => {
  if (session) liveSessions.add(session);
};
export const forgetLiveSession = (session: string | undefined): void => {
  if (session) liveSessions.delete(session);
};

/** Whether a session with this file is still alive in this Pi process — recovery must not touch its records. */
export const isLiveSession = (session: unknown): boolean => typeof session === "string" && liveSessions.has(session);

/**
 * Whether another live session owns the active change. In this process, ownership exists only while the owning
 * session is registered as live; a closed tab must not make its change impossible to resume. Across processes,
 * the session file must still exist and its process must be alive.
 */
export function liveElsewhere(active: Active, session: string | undefined): boolean {
  const file = active.build ?? active.planning;
  if (!file || file === session) return false;
  if (active.pid === process.pid) return liveSessions.has(file);
  return fs.existsSync(file) && processAlive(active.pid);
}

/** How much of the log is read back: the end of it, where the current change's entries are. */
const LOG_TAIL_BYTES = 4 * 1024 * 1024;

/** The log's entries, oldest first, from its last few megabytes; a line that isn't a JSON object is skipped. */
export function readLog(cwd: string): Record<string, unknown>[] {
  const file = path.join(stateDir(cwd), "log.jsonl");
  let text: string;
  try {
    const size = fs.statSync(file).size;
    const fd = fs.openSync(file, "r");
    try {
      const length = Math.min(size, LOG_TAIL_BYTES);
      const buffer = Buffer.alloc(length);
      fs.readSync(fd, buffer, 0, length, size - length);
      text = buffer.toString("utf8");
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return [];
  }
  return text.split("\n").flatMap((line) => {
    try {
      const entry: unknown = JSON.parse(line);
      return isRecord(entry) && isString(entry.at) ? [entry] : [];
    } catch {
      return [];
    }
  });
}

export function appendLog(cwd: string, entry: Record<string, unknown>): void {
  fs.mkdirSync(stateDir(cwd), { recursive: true });
  fs.appendFileSync(path.join(stateDir(cwd), "log.jsonl"), `${JSON.stringify({ at: now(), ...entry })}\n`);
}

export type ChangeState = "locked" | "built" | "reviewed";

/** Where a change stands, derived from its files. */
export function changeState(cwd: string, name: string): ChangeState | undefined {
  if (!readLock(cwd, name)) return undefined;
  if (readReview(cwd, name)) return "reviewed";
  return readGate(cwd, name).last?.ok ? "built" : "locked";
}
