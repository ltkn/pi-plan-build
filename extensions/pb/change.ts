/**
 * A change's state on disk, under `.pi/pb/changes/<name>/`:
 *   brief.md       the brief the plan agreed
 *   lock.json      the locked tests, contract fixtures, test commands, repositories and their bases
 *   gate.json      the last gate result, consecutive red attempts, and the green snapshots undo returns to
 *   findings.json  the last review: its findings, each probe's outcome, and what became of each
 * plus `.pi/pb/active.json` (the active change and its sessions) and `.pi/pb/log.jsonl` (one line per event).
 *
 * There is no phase machine: where a change stands is derived from which files exist. Everything read back is
 * untrusted (a hand edit, a model with a shell): it is parsed defensively and validated before use.
 */
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { KEBAB_NAME } from "./names.ts";
import { type TestSpec, decodeTestSpec, renderTestCommand } from "./test-spec.ts";
import { COMMIT_ID, PROJECT, isRepoName, isShownPath, relOfShown, repoOfShown } from "./workspace.ts";
import type { CheckName, CheckOutcome, GateResult } from "./gate.ts";
import type { TestFailure } from "./test-reports.ts";

export const STATE_DIR = path.join(".pi", "pb");

export interface LockedFile {
  /** the shown path ("src/a.test.ts", "../web/src/a.test.ts") */
  path: string;
  sha256: string;
}

export interface ContractFixture {
  source: string;
  copies: string[];
}

export interface TestCommand extends TestSpec {
  repo: string;
  /** the exact argv pb renders from the runner and files, and the text the human saw */
  argv: string[];
  command: string;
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
}

export interface Lock {
  name: string;
  title: string;
  lockedAt: string;
  tests: LockedFile[];
  fixtures: ContractFixture[];
  /** every fixture file, source and copies, with its hash: locked like the tests */
  fixtureFiles: LockedFile[];
  commands: TestCommand[];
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

export interface GateState {
  attempts: number;
  last?: GateResult;
  greens: { at: string; snapshots: Record<string, string> }[];
  /** what the builder said it assumed where the brief was silent */
  assumed?: string[];
}

export type FindingKind = "bug" | "gap";
export type Priority = "P0" | "P1" | "P2";

export interface Probe {
  file: string;
  old: string;
  new: string;
}

export type FindingStatus = "open" | "fixed" | "untested" | "disproved" | "lead" | "unprobed" | "left";

export interface Finding {
  id: number;
  priority: Priority;
  kind: FindingKind;
  file?: string;
  line?: number;
  title: string;
  fix: string;
  test?: string;
  probe?: Probe;
  probeOutcome?: "confirmed" | "disproved" | "inconclusive" | "invalid";
  probeDetail?: string;
  status: FindingStatus;
  /** the spec of the test command pb saw fail for this finding (a regression test, or one catching the probe) */
  proof?: TestSpec;
  /** the exact files that proof ran against; a proof is worthless if they change afterwards */
  proofFiles?: LockedFile[];
  /** the repository pb ran the proof in; findings can name a file in a different repository */
  proofRepo?: string;
  reason?: string;
}

export type Verdict = "PASS" | "CHANGES NEEDED" | "UNVERIFIED" | "NO VERDICT";

export interface ReviewState {
  at: string;
  verdict: Verdict;
  gateOk: boolean;
  findings: Finding[];
  fixRound?: { status: "running" | "done"; attempts: number; items: number[]; direction?: string };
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

const decodeLockedFile = (x: unknown): LockedFile | undefined =>
  isRecord(x) && isShownPath(x.path) && isSha256(x.sha256) ? { path: x.path, sha256: x.sha256 } : undefined;

const decodeFixture = (x: unknown): ContractFixture | undefined => {
  if (!isRecord(x) || !isShownPath(x.source)) return undefined;
  const copies = arrayOf(x.copies, (c) => (isShownPath(c) ? c : undefined));
  return copies === undefined ? undefined : { source: x.source, copies };
};

const decodeCommand = (x: unknown): TestCommand | undefined => {
  if (!isRecord(x) || !isRepoName(x.repo)) return undefined;
  const spec = decodeTestSpec(x);
  if (!spec) return undefined;
  const rendered = renderTestCommand(spec)!;
  const argv = arrayOf(x.argv, (a) => (isString(a) && a.length <= 2000 && !a.includes("\0") ? a : undefined));
  if (!argv || argv.length !== rendered.argv.length || argv.some((a, i) => a !== rendered.argv[i]) || x.command !== rendered.command) return undefined;
  return { repo: x.repo, ...spec, argv: rendered.argv, command: rendered.command };
};

const decodeRepo = (x: unknown): RepoBase | undefined =>
  isRecord(x) && isRepoName(x.name) && isCommit(x.base) ? { name: x.name, base: x.base } : undefined;

const decodeOther = (x: unknown): { name: string; tree: string } | undefined =>
  isRecord(x) && isRepoName(x.name) && isCommit(x.tree) ? { name: x.name, tree: x.tree } : undefined;

// No control character can smuggle a reordered/repainted dialog on read-back either (pb_lock_change rejects
// them on write; lock.json is untrusted).
const NO_REQUEST_CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u202A-\u202E\u2066-\u2069\u2028\u2029]/;
/** The human must see everything they approve: a lock-change proposal is capped at what the dialog shows. */
export const MAX_REQUEST_CHARS = 12_000;

const decodeRequest = (x: unknown): LockChangeRequest | undefined => {
  if (!isRecord(x) || typeof x.id !== "number" || !Number.isInteger(x.id) || x.id < 0) return undefined;
  if (!isShownPath(x.path) || !isString(x.reason) || !isString(x.content) || !isString(x.at)) return undefined;
  if (x.reason.length > 1200 || NO_REQUEST_CONTROL.test(x.reason)) return undefined;
  if (x.content.length > MAX_REQUEST_CHARS || NO_REQUEST_CONTROL.test(x.content)) return undefined;
  const status = x.status;
  if (status !== "pending" && status !== "granted" && status !== "refused") return undefined;
  return { id: x.id, path: x.path, reason: x.reason, content: x.content, status, at: x.at };
};

/** Decode a lock from any source: the one validation rule shared by read-back and writes. */
export function decodeLock(raw: unknown, name: string): Lock | undefined {
  if (!isRecord(raw) || raw.name !== name || !isString(raw.title)) return undefined;
  const repos = arrayOf(raw.repos, decodeRepo);
  const tests = arrayOf(raw.tests, decodeLockedFile);
  const fixtures = arrayOf(raw.fixtures, decodeFixture);
  const fixtureFiles = arrayOf(raw.fixtureFiles, decodeLockedFile);
  const commands = arrayOf(raw.commands, decodeCommand);
  const commandInputs = arrayOf(raw.commandInputs, decodeLockedFile);
  const others = arrayOf(raw.others, decodeOther);
  const changedWhilePlanning = arrayOf(raw.changedWhilePlanning, (x) => (isString(x) ? x : undefined));
  const passingAtLock = arrayOf(raw.passingAtLock, (x) => (isString(x) ? x : undefined));
  const requests = arrayOf(raw.requests, decodeRequest);
  if (!repos || !tests || !fixtures || !fixtureFiles || !commands || !commandInputs || !others || !changedWhilePlanning || !passingAtLock || !requests) return undefined;
  if (!repos.some((r) => r.name === PROJECT)) return undefined;
  // Every locked path must belong to a repository the lock names: a sibling prefix that isn't one (the project
  // under `../<its own name>`, a folder beside it) would otherwise escape the gate's hash check.
  const named = new Set(repos.map((r) => r.name));
  const inRepos = (shown: string) => named.has(repoOfShown(shown));
  if (!tests.every((t) => inRepos(t.path)) || !fixtureFiles.every((f) => inRepos(f.path))) return undefined;
  // A locked test with no command in its repository is never run by the gate: that would be a silent green.
  if (!tests.every((t) => commands.some((c) => c.repo === repoOfShown(t.path)))) return undefined;
  // The command's file list is derived from lock.tests, never a second source of truth. A lock whose list
  // differs — an old format or a hand edit — is refused, so no unhashed file can be labelled a locked test.
  const expected = new Map<string, Set<string>>();
  for (const t of tests) {
    const repo = repoOfShown(t.path);
    const rel = relOfShown(t.path);
    const set = expected.get(repo) ?? new Set<string>();
    set.add(rel);
    expected.set(repo, set);
  }
  for (const [repo, files] of expected) {
    const mine = commands.filter((c) => c.repo === repo);
    if (mine.length !== 1 || mine[0].files.length !== files.size || mine[0].files.some((f) => !files.has(f))) return undefined;
  }
  if (!fixtures.every((f) => inRepos(f.source) && f.copies.every(inRepos))) return undefined;
  // A lock-change request may only ever name a locked file (and, for a fixture, its closure); never a fresh path.
  const lockedSet = new Set([...tests.map((t) => t.path), ...fixtureFiles.map((f) => f.path)]);
  if (!requests.every((r) => lockedSet.has(r.path))) return undefined;
  return { name, title: raw.title, lockedAt: isString(raw.lockedAt) ? raw.lockedAt : "", tests, fixtures, fixtureFiles, commands, commandInputs, repos, others, changedWhilePlanning, passingAtLock, requests };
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

const decodeCheck = (x: unknown): CheckOutcome | undefined => {
  if (!isRecord(x) || !isRepoName(x.repo) || !isCheckName(x.check) || !isCheckStatus(x.status)) return undefined;
  if (x.command !== undefined && !isString(x.command)) return undefined;
  if (x.detail !== undefined && !isString(x.detail)) return undefined;
  const failures = x.failures === undefined ? undefined : arrayOf(x.failures, decodeFailure);
  if (x.failures !== undefined && failures === undefined) return undefined;
  return { repo: x.repo, check: x.check, status: x.status, ...(isString(x.command) ? { command: x.command } : {}), ...(isString(x.detail) ? { detail: x.detail } : {}), ...(failures ? { failures } : {}) };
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
  return { at: x.at, ok: x.ok, checks, weakening, blocking, notes, unattributed, snapshots };
};

export function readGate(cwd: string, name: string): GateState {
  const raw = readJson(path.join(changeDir(cwd, name), "gate.json"));
  if (!isRecord(raw)) return { attempts: 0, greens: [] };
  const greens = arrayOf(raw.greens, (g) => {
    if (!isRecord(g) || !isString(g.at)) return undefined;
    const snapshots = recordOf(g.snapshots, (v) => (isCommit(v) ? v : undefined));
    return snapshots === undefined ? undefined : { at: g.at, snapshots };
  });
  return {
    attempts: typeof raw.attempts === "number" && raw.attempts >= 0 ? Math.floor(raw.attempts) : 0,
    last: raw.last === undefined ? undefined : decodeGateResult(raw.last),
    greens: greens ?? [],
    assumed: arrayOf(raw.assumed, (s) => (isString(s) ? s : undefined)) ?? [],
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
  /** only the fix round's own continuation may overwrite findings while a round is running */
  readonly fixRound?: boolean;
}

const makeAuthority = (role: Authority["role"], session: string | undefined, fixRound: boolean): Authority => {
  if (!session) throw new Error("pb needs a saved session to write the change's state.");
  return { role, session, ...(fixRound ? { fixRound: true } : {}) };
};

export function buildAuthority(active: Active | undefined, session: string | undefined, fixRound = false): Authority {
  if (!session) throw new Error("pb needs a saved session to write the change's state.");
  if (!active || active.build !== session) throw new Error("This session does not own the build of the active change.");
  return makeAuthority("build", session, fixRound);
}

/** The fix round rewrites findings it owns; minted only by the round's own continuation. */
export const fixAuthority = (active: Active | undefined, session: string | undefined): Authority => buildAuthority(active, session, true);

export function planningAuthority(active: Active | undefined, session: string | undefined): Authority {
  if (!session) throw new Error("pb needs a saved session to write the change's state.");
  if (!active || active.planning !== session) throw new Error("This session does not own the planning of the active change.");
  return makeAuthority("planning", session, false);
}

/** Minted only inside a command the human typed (never in a model-called tool). */
export const humanAuthority = (session: string | undefined, fixRound = false): Authority => makeAuthority("human", session, fixRound);

const checkAuthority = (authority: Authority, roles: Authority["role"][], name: string) => {
  if (!roles.includes(authority.role)) throw new Error(`This session may not write ${name}.`);
};

export function writeGate(cwd: string, name: string, state: GateState, authority: Authority): void {
  checkAuthority(authority, ["build", "human"], "the gate");
  writeJson(path.join(changeDir(cwd, name), "gate.json"), state);
}

const isPriority = (v: unknown): v is Priority => v === "P0" || v === "P1" || v === "P2";
const isKind = (v: unknown): v is FindingKind => v === "bug" || v === "gap";
const isFindingStatus = (v: unknown): v is FindingStatus => ["open", "fixed", "untested", "disproved", "lead", "unprobed", "left"].includes(v as string);
const isProbeOutcome = (v: unknown): v is NonNullable<Finding["probeOutcome"]> => v === "confirmed" || v === "disproved" || v === "inconclusive" || v === "invalid";
const isVerdict = (v: unknown): v is Verdict => v === "PASS" || v === "CHANGES NEEDED" || v === "UNVERIFIED" || v === "NO VERDICT";

const decodeProbe = (x: unknown): Probe | undefined =>
  isRecord(x) && isShownPath(x.file) && isString(x.old) && isString(x.new) ? { file: x.file, old: x.old, new: x.new } : undefined;

const decodeFinding = (x: unknown): Finding | undefined => {
  if (!isRecord(x) || typeof x.id !== "number" || !Number.isInteger(x.id) || x.id < 1) return undefined;
  if (!isPriority(x.priority) || !isKind(x.kind) || !isFindingStatus(x.status)) return undefined;
  if (!isNonEmpty(x.title, 600) || !isNonEmpty(x.fix, 1200)) return undefined;
  if (x.file !== undefined && !(isString(x.file) && x.file.length <= 300)) return undefined;
  if (x.line !== undefined && !(typeof x.line === "number" && Number.isInteger(x.line) && x.line > 0)) return undefined;
  if (x.test !== undefined && !isString(x.test)) return undefined;
  if (x.probe !== undefined && !decodeProbe(x.probe)) return undefined;
  if (x.probeOutcome !== undefined && !isProbeOutcome(x.probeOutcome)) return undefined;
  if (x.probeDetail !== undefined && !isString(x.probeDetail)) return undefined;
  const proof = x.proof === undefined ? undefined : decodeTestSpec(x.proof);
  if (x.proof !== undefined && !proof) return undefined;
  const proofFiles = arrayOf(x.proofFiles, decodeLockedFile);
  if (x.proofFiles !== undefined && !proofFiles) return undefined;
  if (x.proofRepo !== undefined && !isRepoName(x.proofRepo)) return undefined;
  if (x.reason !== undefined && !isString(x.reason)) return undefined;
  return {
    id: x.id,
    priority: x.priority,
    kind: x.kind,
    ...(isString(x.file) ? { file: x.file } : {}),
    ...(typeof x.line === "number" ? { line: x.line } : {}),
    title: x.title,
    fix: x.fix,
    ...(isString(x.test) ? { test: x.test } : {}),
    ...(isRecord(x.probe) ? { probe: decodeProbe(x.probe)! } : {}),
    ...(isProbeOutcome(x.probeOutcome) ? { probeOutcome: x.probeOutcome } : {}),
    ...(isString(x.probeDetail) ? { probeDetail: x.probeDetail } : {}),
    status: x.status,
    ...(proof ? { proof } : {}),
    ...(proofFiles?.length ? { proofFiles } : {}),
    ...(isRepoName(x.proofRepo) ? { proofRepo: x.proofRepo } : {}),
    ...(isString(x.reason) ? { reason: x.reason } : {}),
  };
};

const decodeFixRound = (x: unknown): NonNullable<ReviewState["fixRound"]> | undefined => {
  if (!isRecord(x) || (x.status !== "running" && x.status !== "done")) return undefined;
  if (typeof x.attempts !== "number" || !Number.isInteger(x.attempts) || x.attempts < 0) return undefined;
  if (!Array.isArray(x.items) || !x.items.every((i) => typeof i === "number" && Number.isInteger(i) && i > 0)) return undefined;
  if (x.direction !== undefined && !isString(x.direction)) return undefined;
  return { status: x.status, attempts: x.attempts, items: x.items, ...(isString(x.direction) ? { direction: x.direction } : {}) };
};

/** Decode a review from any source: the one validation rule shared by read-back and writes. */
export function decodeReview(raw: unknown, cwd: string): ReviewState | undefined {
  if (!isRecord(raw) || !isString(raw.at) || !isVerdict(raw.verdict) || typeof raw.gateOk !== "boolean" || !Array.isArray(raw.findings)) return undefined;
  const findings: Finding[] = [];
  for (const f of raw.findings) {
    const decoded = decodeFinding(f);
    if (!decoded) return undefined;
    findings.push(decoded);
  }
  const fixRound = raw.fixRound === undefined ? undefined : decodeFixRound(raw.fixRound);
  if (raw.fixRound !== undefined && !fixRound) return undefined;
  // The project under its own sibling name is not a sibling: the probe would be applied by a path the reviewer
  // was never allowed to name.
  const project = path.basename(fs.realpathSync(cwd));
  if (findings.some((f) => f.probe?.file.startsWith(`../${project}/`))) return undefined;
  return { at: raw.at, verdict: raw.verdict, gateOk: raw.gateOk, findings, ...(fixRound ? { fixRound } : {}) };
}

/** A review read back, or undefined when missing or broken. */
export const readReview = (cwd: string, name: string): ReviewState | undefined => decodeReview(readJson(path.join(changeDir(cwd, name), "findings.json")), cwd);

export function writeReview(cwd: string, name: string, state: ReviewState, authority: Authority): void {
  checkAuthority(authority, ["build", "human"], "the review");
  // A fresh review must not erase a round's proofs: only the round's own continuation may write while it runs.
  if (!authority.fixRound && readReview(cwd, name)?.fixRound?.status === "running")
    throw new Error("A fix round is running: only that round may write its findings.");
  if (!decodeReview(state, cwd)) throw new Error("The review has a path or finding pb cannot read back.");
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
  return {
    ...(isString(raw.name) ? { name: raw.name } : {}),
    ...(isString(raw.planning) ? { planning: raw.planning } : {}),
    ...(isString(raw.build) ? { build: raw.build } : {}),
    pid: raw.pid,
    since: raw.since,
    ...(isString(raw.planningSnapshot) ? { planningSnapshot: raw.planningSnapshot } : {}),
    ...(planningTrees ? { planningTrees } : {}),
    ...(typeof raw.lockRounds === "number" ? { lockRounds: raw.lockRounds } : {}),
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

export function appendLog(cwd: string, entry: Record<string, unknown>): void {
  fs.mkdirSync(stateDir(cwd), { recursive: true });
  fs.appendFileSync(path.join(stateDir(cwd), "log.jsonl"), `${JSON.stringify({ at: now(), ...entry })}\n`);
}

export type ChangeState = "locked" | "built" | "reviewed" | "fixing" | "fixed";

/** Where a change stands, derived from its files. */
export function changeState(cwd: string, name: string): ChangeState | undefined {
  if (!readLock(cwd, name)) return undefined;
  const review = readReview(cwd, name);
  if (review?.fixRound?.status === "running") return "fixing";
  if (review?.fixRound?.status === "done") return "fixed";
  if (review) return "reviewed";
  return readGate(cwd, name).last?.ok ? "built" : "locked";
}
