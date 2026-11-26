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
import { COMMIT_ID, PROJECT, SIBLING_NAME } from "./workspace.ts";
import type { GateResult } from "./gate.ts";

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

export interface TestCommand {
  repo: string;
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
  /** the command pb saw fail for this finding (a regression test, or a test catching the probe) */
  proof?: string;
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
function writeJson(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`);
  fs.renameSync(tmp, file);
}

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const isString = (v: unknown): v is string => typeof v === "string";
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter(isString) : []);
const isRepoName = (v: unknown): v is string => v === PROJECT || (isString(v) && SIBLING_NAME.test(v));
const lockedFiles = (v: unknown): LockedFile[] =>
  Array.isArray(v) ? v.filter((f): f is LockedFile => isRecord(f) && isString(f.path) && isString(f.sha256) && /^[0-9a-f]{64}$/.test(f.sha256)) : [];

/** A lock read back, or undefined when it's missing or broken; a stored revision that isn't a full commit id is refused. */
export function readLock(cwd: string, name: string): Lock | undefined {
  const raw = readJson(path.join(changeDir(cwd, name), "lock.json"));
  if (!isRecord(raw) || raw.name !== name || !isString(raw.title)) return undefined;
  const repos = Array.isArray(raw.repos) ? raw.repos.filter((r): r is RepoBase => isRecord(r) && isRepoName(r.name) && isString(r.base) && COMMIT_ID.test(r.base)) : [];
  if (!repos.some((r) => r.name === PROJECT)) return undefined;
  return {
    name,
    title: raw.title,
    lockedAt: isString(raw.lockedAt) ? raw.lockedAt : "",
    tests: lockedFiles(raw.tests),
    fixtures: Array.isArray(raw.fixtures) ? raw.fixtures.filter((f): f is ContractFixture => isRecord(f) && isString(f.source) && Array.isArray(f.copies)).map((f) => ({ source: f.source, copies: strings(f.copies) })) : [],
    fixtureFiles: lockedFiles(raw.fixtureFiles),
    commands: Array.isArray(raw.commands) ? raw.commands.filter((c): c is TestCommand => isRecord(c) && isRepoName(c.repo) && isString(c.command)) : [],
    repos,
    others: Array.isArray(raw.others) ? raw.others.filter((o): o is { name: string; tree: string } => isRecord(o) && isRepoName(o.name) && isString(o.tree)) : [],
    changedWhilePlanning: strings(raw.changedWhilePlanning),
    passingAtLock: strings(raw.passingAtLock),
    requests: Array.isArray(raw.requests)
      ? raw.requests.filter((r): r is LockChangeRequest => isRecord(r) && typeof r.id === "number" && isString(r.path) && isString(r.content) && isString(r.reason) && ["pending", "granted", "refused"].includes(r.status as string))
      : [],
  };
}

export const writeLock = (cwd: string, lock: Lock) => writeJson(path.join(changeDir(cwd, lock.name), "lock.json"), lock);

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

export function readGate(cwd: string, name: string): GateState {
  const raw = readJson(path.join(changeDir(cwd, name), "gate.json"));
  if (!isRecord(raw)) return { attempts: 0, greens: [] };
  const greens = Array.isArray(raw.greens)
    ? raw.greens.filter((g): g is GateState["greens"][number] => isRecord(g) && isString(g.at) && isRecord(g.snapshots) && Object.entries(g.snapshots).every(([k, v]) => isRepoName(k) && isString(v) && COMMIT_ID.test(v)))
    : [];
  return {
    attempts: typeof raw.attempts === "number" && raw.attempts >= 0 ? Math.floor(raw.attempts) : 0,
    last: isRecord(raw.last) ? (raw.last as unknown as GateResult) : undefined,
    greens,
    assumed: strings(raw.assumed),
  };
}

export const writeGate = (cwd: string, name: string, state: GateState) => writeJson(path.join(changeDir(cwd, name), "gate.json"), state);

export function readReview(cwd: string, name: string): ReviewState | undefined {
  const raw = readJson(path.join(changeDir(cwd, name), "findings.json"));
  if (!isRecord(raw) || !Array.isArray(raw.findings) || !isString(raw.verdict)) return undefined;
  return raw as unknown as ReviewState;
}

export const writeReview = (cwd: string, name: string, state: ReviewState) => writeJson(path.join(changeDir(cwd, name), "findings.json"), state);

export function readActive(cwd: string): Active | undefined {
  const raw = readJson(path.join(stateDir(cwd), "active.json"));
  if (!isRecord(raw) || typeof raw.pid !== "number") return undefined;
  if (raw.name !== undefined && !(isString(raw.name) && KEBAB_NAME.test(raw.name))) return undefined;
  return raw as unknown as Active;
}

export const writeActive = (cwd: string, active: Active) => writeJson(path.join(stateDir(cwd), "active.json"), active);

export const clearActive = (cwd: string) => fs.rmSync(path.join(stateDir(cwd), "active.json"), { force: true });

/** A process is alive when signal 0 reaches it (EPERM: it exists, owned by someone else). */
function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Whether the active change's session is live in a Pi process other than this one: its process alive and its
 * session file present. A killed Pi, or a deleted session, reads as stale, so a relaunch resumes cleanly.
 */
export function liveElsewhere(active: Active, session: string | undefined): boolean {
  if (active.pid === process.pid) return false;
  const file = active.build ?? active.planning;
  if (!file || file === session || !fs.existsSync(file)) return false;
  return processAlive(active.pid);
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
