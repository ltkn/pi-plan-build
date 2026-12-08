/**
 * The gate executes untrusted project commands. It never runs them in the working tree pb just validated:
 * they would be free to rewrite a locked test before the runner reads it, or to plant a test report that pb
 * then mistakes for this run's evidence. Instead pb materialises a private copy of the validated snapshots,
 * writes the validated locked bytes into it read-only, and runs every command there. The real tree is not
 * touched by a gate command, so what the runner sees is exactly what was checked.
 *
 * One change keeps one copy (a warm one, in the temp directory) instead of minting a fresh folder per run:
 * before every use it is reset to exactly the validated snapshot — rewritten through git, so an unchanged
 * file keeps its mtime and a file that is gone from the snapshot is deleted — and the files git ignores are
 * left alone, so a build's own output (`target/`, `dist/`, `*.tsbuildinfo`) survives and the next build is
 * incremental rather than cold. What survives carries the builder's trust, exactly as a copy that was built
 * from nothing after the builder's last command did: pb never judges ignored output, and the contract itself
 * is rewritten from the validated bytes and re-hashed after every run.
 */
import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { type LockedFile, now, processAlive, sha256 } from "./change.ts";
import type { GateRepo } from "./gate.ts";
import { KEBAB_NAME } from "./names.ts";
import { COMMIT_ID, type Repo, cloneInstalls, git, gitlinksInTree, realPath, relOfShown, repoOfShown, shownPath, split0, tryGit } from "./workspace.ts";

/** Report folders a build tool writes into its own root: cleared from the copy so any report found there is this run's. */
const REPORT_DIRS = new Set(["surefire-reports", "failsafe-reports", "test-results"]);

/** One claim per run: no run ever writes over, or removes, another run's live claim. */
const LEASE_PREFIX = "lease-";
/** A warm copy thrown away by a run that could not reset it, named so that no other run is looking at it. */
const TRASH_PREFIX = "trash-";
const REPORTS = "pb-reports";

/** The copy's own git config, written from scratch every time it is used: a command in the last run may have set a hook, a worktree or a monitor in it. */
const SAFE_CONFIG: [string, string][] = [["core.hooksPath", "/dev/null"], ["core.fsmonitor", ""], ["core.attributesFile", "/dev/null"], ["credential.helper", ""]];

export interface GateWorkspace {
  /** scratch root, holding one copy per repository and pb's private report directory */
  root: string;
  /** the copies, in the same order as the gate's repositories */
  repos: GateRepo[];
  /** pb-owned directory for reporter output; a runner can never be pointed at a report planted in the tree */
  reportDir: string;
  /** locked files whose bytes in the copy no longer match the validated ones */
  verifyLocked(): string[];
  /** this run is finished with the copy */
  cleanup(): void;
}

function clearReportDirs(root: string, left = 6): void {
  if (left <= 0) return;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    const at = path.join(root, e.name);
    if (REPORT_DIRS.has(e.name)) {
      fs.rmSync(at, { recursive: true, force: true });
      continue;
    }
    if (e.name === ".git" || e.name === "node_modules" || e.name.startsWith(".")) continue;
    clearReportDirs(at, left - 1);
  }
}

const emptyDir = (dir: string): void => {
  for (const entry of fs.readdirSync(dir)) fs.rmSync(path.join(dir, entry), { recursive: true, force: true });
};

/** Where one repository lives inside a workspace root. */
const copyDir = (root: string, name: string): string => path.join(root, name === "." ? "project" : `sibling-${name.slice(3).replace(/[^\w.-]/g, "_")}`);

/** A repository's copy is a path segment of pb's own making, never a name taken from the change. */
const copyName = (name: string): string => path.basename(copyDir("/", name));

/**
 * Make the copy at `dest` hold exactly `commit` of `repo`, through `index` — a private index kept in the
 * workspace root, so the real repository's index is never touched and the copy's stat info survives.
 * Rewriting through git rather than re-checking everything out is what keeps the next build incremental: a
 * file whose content is unchanged keeps its mtime, and a file the snapshot doesn't have is deleted.
 */
function resetCopy(repo: Repo, commit: string, dest: string, index: string): void {
  if (!COMMIT_ID.test(commit)) throw new Error(`not a commit id: ${JSON.stringify(commit).slice(0, 80)}`);
  fs.mkdirSync(dest, { recursive: true });
  const env = { GIT_INDEX_FILE: index, GIT_WORK_TREE: dest };
  if (fs.existsSync(index)) {
    // A copy that differs from the snapshot is the normal case (the last run worked in it), so the refresh's
    // exit status says nothing; what it does for us is the stat cache the rewrite below reads.
    tryGit(repo.root, ["update-index", "-q", "--refresh"], { env });
    git(repo.root, ["read-tree", "--reset", "-u", "--end-of-options", commit], { env });
  } else {
    // First use: nothing to be incremental about, so write the whole snapshot out.
    git(repo.root, ["read-tree", "--end-of-options", commit], { env: { GIT_INDEX_FILE: index } });
    git(repo.root, ["checkout-index", "-a", "-f"], { env });
  }
  removeStray(repo.root, dest, index);
  // No git metadata is copied: a real repo's config can carry core.worktree, hooks or credential helpers that
  // would make a command in the copy act on the real workspace. And a command in the previous run may have put
  // its own hooks there, so the copy's git is recreated on every use.
  fs.rmSync(path.join(dest, ".git"), { recursive: true, force: true });
  git(dest, ["init", "-q"]);
  for (const [key, value] of SAFE_CONFIG) git(dest, ["config", key, value]);
}

/**
 * What the snapshot doesn't have and the snapshot's own ignore rules don't hide: left by a command in the
 * previous run. Ignored build output stays. The rules that decide what survives are the `.gitignore` files the
 * snapshot tracks — never a `.gitignore` a command wrote, the real repository's `.git/info/exclude` or a global
 * excludes file, any of which could hide a planted file that then shadows the snapshot's own code.
 */
function removeStray(sourceRoot: string, dest: string, index: string): void {
  const env = { GIT_INDEX_FILE: index, GIT_WORK_TREE: dest };
  const dirs = new Set<string>();
  // No exclude option here: an ignored folder is searched too, or the .gitignore inside it would hide itself.
  // `**/` needs a folder to sit in, so the work tree's own root is named beside the glob.
  const writtenIgnores = split0(git(sourceRoot, ["ls-files", "-z", "--others", "--", ".gitignore", ":(glob)**/.gitignore"], { env }));
  // A link is unlinked, never followed, and every path is one git named inside this work tree.
  for (const f of writtenIgnores) {
    const at = path.join(dest, ...f.split("/"));
    fs.rmSync(at, { force: true });
    for (let dir = path.dirname(at); dir.startsWith(`${dest}${path.sep}`) && dirs.add(dir); dir = path.dirname(dir));
  }
  const stray = split0(git(sourceRoot, ["ls-files", "-z", "--others", "--exclude-per-directory=.gitignore"], { env }));
  for (const f of stray) {
    const at = path.join(dest, ...f.split("/"));
    fs.rmSync(at, { recursive: true, force: true });
    for (let dir = path.dirname(at); dir.startsWith(`${dest}${path.sep}`) && dirs.add(dir); dir = path.dirname(dir));
  }
  // Deepest first, so a folder emptied by its own contents goes too; one that still holds ignored output stays.
  for (const dir of [...dirs].sort((a, b) => b.length - a.length)) {
    try {
      fs.rmdirSync(dir);
    } catch {
      // not empty, or already gone
    }
  }
}

/** How deep materialisation follows submodules nested in submodules: past this the gate refuses by name rather than half-copying a tree. */
const MAX_SUBMODULE_DEPTH = 3;

/**
 * Fill each gitlink of the snapshot with the tree its recorded commit holds, cloned shared from the live
 * submodule and checked out at that commit — the empty directory checkout-index leaves is not a buildable
 * tree. Keyed to the recorded sha, never to the live checkout's HEAD or working files: what the gate judges
 * is the snapshot, and a submodule whose working tree has moved since (refused earlier by `submoduleProblems`)
 * is not silently judged either. A recorded commit missing from the live store fails by name here, loudly,
 * instead of leaving an empty folder the build then fails on opaquely.
 */
function materialiseSubmodules(repo: Repo, commit: string, dest: string): void {
  const walk = (treeRoot: string, treeish: string, destBase: string, liveBase: string, prefix: string, depth: number): void => {
    for (const ref of gitlinksInTree(treeRoot, treeish)) {
      const shown = shownPath(repo.name, prefix ? `${prefix}/${ref.rel}` : ref.rel);
      const target = path.join(destBase, ...ref.rel.split("/"));
      const live = path.join(liveBase, ...ref.rel.split("/"));
      let liveStat: fs.Stats;
      try {
        liveStat = fs.lstatSync(live);
      } catch {
        throw new Error(`pb cannot materialise submodule ${shown}: it is not checked out in the working tree (run \`git submodule update --init ${ref.rel}\`)`);
      }
      if (liveStat.isSymbolicLink()) throw new Error(`pb cannot materialise submodule ${shown}: a link stands where the submodule is recorded, and pb does not follow it into somebody else's tree`);
      if (!fs.existsSync(path.join(live, ".git")))
        throw new Error(`pb cannot materialise submodule ${shown}: it is recorded but not checked out in the working tree (a nested submodule is initialised with \`git submodule update --init --recursive\` in its parent)`);
      fs.rmSync(target, { recursive: true, force: true });
      if (tryGit(destBase, ["clone", "--quiet", "--shared", "--no-checkout", "--", live, target]) === undefined)
        throw new Error(`pb cannot materialise submodule ${shown}: ${live} is not a repository pb can clone from`);
      if (tryGit(target, ["checkout", "-q", "-f", "--end-of-options", ref.sha]) === undefined)
        throw new Error(`pb cannot materialise submodule ${shown}: commit ${ref.sha} is not present in ${live} (fetch it there first)`);
      fs.rmSync(path.join(target, ".git"), { recursive: true, force: true });
      const nested = gitlinksInTree(live, ref.sha);
      if (!nested.length) continue;
      if (depth >= MAX_SUBMODULE_DEPTH) throw new Error(`pb cannot materialise submodule ${shown}: submodules nested past depth ${MAX_SUBMODULE_DEPTH} are not materialised`);
      walk(live, ref.sha, target, live, prefix ? `${prefix}/${ref.rel}` : ref.rel, depth + 1);
    }
  };
  walk(repo.root, commit, dest, repo.root, "", 0);
}

/** The locked bytes, written read-only: a build script cannot change the contract the tests run against. */
function writeLocked(copies: Map<string, string>, locked: LockedFile[], lockedBytes: Map<string, string>): void {
  for (const f of locked) {
    const bytes = lockedBytes.get(f.path);
    if (bytes === undefined) throw new Error(`pb did not validate ${f.path} before the gate ran`);
    const dest = copies.get(repoOfShown(f.path));
    if (!dest) throw new Error(`${f.path} is in a repository that is not part of the gate`);
    const target = path.join(dest, ...relOfShown(f.path).split("/"));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    // A copy that was used before holds this file read-only, and git cannot write over that.
    try {
      fs.chmodSync(target, 0o644);
    } catch {
      // absent: it is created below
    }
    fs.writeFileSync(target, bytes);
    fs.chmodSync(target, 0o444);
  }
}

/** The locked files of one copy, made writable: a copy that was used before holds them read-only, and git's own rewrite of them would fail. */
function unlockLocked(root: string, name: string, locked: LockedFile[]): void {
  const dest = copyDir(root, name);
  for (const f of locked) {
    if (repoOfShown(f.path) !== name) continue;
    try {
      fs.chmodSync(path.join(dest, ...relOfShown(f.path).split("/")), 0o644);
    } catch {
      // absent: nothing to unlock
    }
  }
}

/** Fill `root` with one copy per repository, the locked bytes, and pb's report directory. */
function fillWorkspace(root: string, repos: GateRepo[], snapshots: Record<string, string>, locked: LockedFile[], lockedBytes: Map<string, string>, warm: boolean): Omit<GateWorkspace, "cleanup"> {
  const reportDir = path.join(root, REPORTS);
  fs.mkdirSync(reportDir, { recursive: true });
  if (warm) dropStaleEntries(root, repos);
  const copies = new Map<string, string>();
  const out: GateRepo[] = [];
  for (const { repo, base } of repos) {
    const commit = snapshots[repo.name];
    if (!commit) throw new Error(`pb has no validated snapshot for ${repo.name}`);
    const dest = copyDir(root, repo.name);
    if (warm) unlockLocked(root, repo.name, locked);
    resetCopy(repo, commit, dest, path.join(root, `index-${copyName(repo.name)}`));
    clearReportDirs(dest);
    materialiseSubmodules(repo, commit, dest);
    copies.set(repo.name, dest);
    out.push({ repo: { name: repo.name, root: dest }, base });
  }
  writeLocked(copies, locked, lockedBytes);
  // A report the previous run's runner left could be mistaken for this one's; pb owns this directory.
  if (warm) emptyDir(reportDir);
  for (const { repo } of repos) {
    // Installs are usually gitignored, so the checkout cannot bring them; they are cloned (every package's),
    // copy-on-write where the platform offers it, into the copy — never linked to the real install, so a gate
    // command that writes into its copy's install cannot rewrite the tree the human runs, and what the gate
    // proves is the install as it stood when the copy was filled. Cloned again on every use: whatever the last
    // run left in its clone is not what the next run tests against.
    cloneInstalls(repo.root, copyDir(root, repo.name));
  }
  return {
    root,
    repos: out,
    reportDir,
    // Read-only modes can be bypassed by a process with the right permissions; a hash check after each
    // command turns that into a failed gate rather than a silent green.
    verifyLocked: () =>
      locked.filter((f) => {
        const dest = copies.get(repoOfShown(f.path));
        if (!dest) return true;
        try {
          return sha256(fs.readFileSync(path.join(dest, ...relOfShown(f.path).split("/")))) !== f.sha256;
        } catch {
          return true;
        }
      }).map((f) => f.path),
  };
}

/** A repository that left the change since this copy was made leaves its bytes behind unless they are dropped. */
function dropStaleEntries(root: string, repos: GateRepo[]): void {
  const keep = new Set([REPORTS, ...repos.flatMap((r) => [copyName(r.repo.name), `index-${copyName(r.repo.name)}`])]);
  for (const entry of fs.readdirSync(root)) {
    if (keep.has(entry) || isLeaseName(entry)) continue;
    fs.rmSync(path.join(root, entry), { recursive: true, force: true });
  }
}

/** A fresh, disposable copy: what a run that has no change, or no warm copy, executes in. */
export function gateWorkspace(repos: GateRepo[], snapshots: Record<string, string>, locked: LockedFile[], lockedBytes: Map<string, string>): GateWorkspace {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pb-gate-"));
  try {
    return { ...fillWorkspace(root, repos, snapshots, locked, lockedBytes, false), cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
  } catch (e) {
    fs.rmSync(root, { recursive: true, force: true });
    throw e;
  }
}

/**
 * The warm copy of one change, in the temp directory and outside every repository (the project's own test
 * runner would otherwise collect the copied tests), keyed by the project's real path and the change name. Three
 * folders, each one pb's own: `pb-gate`, the folder for this project, the folder for this change.
 */
function warmFolders(cwd: string, changeName: string): string[] {
  const gate = path.join(os.tmpdir(), "pb-gate");
  const project = path.join(gate, sha256(realPath(cwd)).slice(0, 16));
  return [gate, project, path.join(project, changeName)];
}

export function gateWorkspaceRoot(cwd: string, changeName: string): string {
  if (!KEBAB_NAME.test(changeName)) throw new Error(`not a change name: ${JSON.stringify(changeName).slice(0, 80)}`);
  return warmFolders(cwd, changeName)[2];
}

/**
 * A folder pb may use as its own in the temp directory: created 0700, owned by us, and never a link. These paths
 * are predictable, so on a shared /tmp another user can make one first, and a link or a folder others can write
 * would hand the gate's commands whatever code is planted there. Checked from the top down and never through a
 * link; a folder of ours that only we can write gets the mode it should have had.
 */
function privateFolder(at: string, create: boolean): boolean {
  let entry: fs.Stats;
  try {
    if (create) fs.mkdirSync(at, { recursive: true, mode: 0o700 });
    entry = fs.lstatSync(at);
  } catch {
    return false;
  }
  if (!entry.isDirectory()) return false;
  const uid = process.getuid?.();
  if (uid !== undefined && entry.uid !== uid) return false;
  if (entry.mode & 0o077) {
    if (entry.mode & 0o022) return false;
    try {
      fs.chmodSync(at, 0o700);
    } catch {
      return false;
    }
  }
  return true;
}

/** Every level of one change's warm copy is pb's own to use, creating the folders as it goes. */
function warmTreeUsable(cwd: string, changeName: string, create: boolean): boolean {
  return warmFolders(cwd, changeName).every((at) => privateFolder(at, create));
}

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

const isLeaseName = (name: string): boolean => name.startsWith(LEASE_PREFIX) && name.endsWith(".json");

/** A claim whose process is alive. A lease that cannot be read names no live owner and is only a leftover. */
function leaseLive(root: string, name: string): boolean {
  try {
    const raw: unknown = JSON.parse(fs.readFileSync(path.join(root, name), "utf8"));
    const pid = isRecord(raw) ? raw.pid : undefined;
    return typeof pid === "number" && Number.isInteger(pid) && pid > 0 && processAlive(pid);
  } catch {
    return false;
  }
}

/**
 * Write this run's claim on the warm copy and give back its file name, which is how this run releases it. The
 * bytes are complete before the name exists — a claim is put in place with `link`, which fails rather than
 * overwrite — so no other run can read half a claim and take its owner for gone, and two claims are two files.
 */
export function enterLease(root: string): string {
  const body = `${JSON.stringify({ pid: process.pid, startedAt: now() })}\n`;
  for (let attempt = 0; attempt < 4; attempt++) {
    const name = `${LEASE_PREFIX}${process.pid}-${randomBytes(8).toString("hex")}.json`;
    const claim = path.join(root, name);
    const draft = `${claim}.draft`;
    try {
      fs.writeFileSync(draft, body);
      fs.linkSync(draft, claim); // the name appears whole, or the attempt failed
      fs.unlinkSync(draft);
      return name;
    } catch (e) {
      fs.rmSync(draft, { force: true });
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    }
  }
  throw new Error(`no lease name free in ${path.basename(root)}`);
}

/**
 * Decide, once this run's claim is written, whether it holds the warm copy. A claim of a dead process or of
 * bytes that cannot be read is a leftover and goes: that is what lets a run after a killed Pi take the copy
 * over rather than wedge. Of two claims that overlap, the one listing second always sees the other's file, so
 * at most one of them can hold it — and when both list while both files exist, both stand down and both run in
 * a fresh copy, which is cheap because no run ever waits. A run that stands down still releases its own claim.
 */
export function settleLease(root: string, mine: string): boolean {
  let names: string[];
  try {
    names = fs.readdirSync(root);
  } catch {
    return false; // the folder is gone; whoever made it again is the one holding it
  }
  for (const name of names) {
    if (!isLeaseName(name) || name === mine) continue;
    if (leaseLive(root, name)) return false;
    fs.rmSync(path.join(root, name), { force: true });
  }
  return true;
}

/** This run is finished with its claim. Only the file it named is ever touched, and never another run's. */
export function releaseLease(root: string, mine: string): void {
  try {
    fs.rmSync(path.join(root, mine), { force: true });
  } catch {
    // already gone: nothing of ours left to clean
  }
}

/** This run's claim on the warm copy, and whether it holds it. Undefined when the copy could not be claimed at all. */
function claimLease(root: string): { name: string; held: boolean } | undefined {
  try {
    const name = enterLease(root);
    return { name, held: settleLease(root, name) };
  } catch {
    return undefined;
  }
}

/**
 * Throw away a warm copy no other run is looking at. The rename comes first, so this run deletes a path only it
 * names: the change's own path is free immediately, and no run can claim a folder that is halfway deleted. The
 * name it moves to says what it is, for the session-start sweep to take if this deletion cannot finish.
 */
function discardWarmCopy(root: string): void {
  const aside = path.join(path.dirname(root), `${TRASH_PREFIX}${path.basename(root)}-${randomBytes(4).toString("hex")}`);
  try {
    fs.renameSync(root, aside);
  } catch {
    return; // gone already
  }
  fs.rmSync(aside, { recursive: true, force: true });
}

/**
 * The change's warm copy, reset to the validated snapshot and claimed for this run. A copy another run holds,
 * one that cannot be reset, or one whose folders are not pb's own costs a temp folder and nothing else: the
 * gate runs in a fresh copy either way, because a stale cache may slow a build down but must never falsify one.
 */
export function persistentGateWorkspace(cwd: string, changeName: string, repos: GateRepo[], snapshots: Record<string, string>, locked: LockedFile[], lockedBytes: Map<string, string>): GateWorkspace {
  const root = gateWorkspaceRoot(cwd, changeName);
  // A run that cannot use the warm copy still releases whatever claim it wrote: the file is what makes two claims
  // that overlap stand down instead of both working in one copy, and it must not outlive the run that wrote it.
  const inFreshCopy = (claim: string): GateWorkspace => {
    const copy = gateWorkspace(repos, snapshots, locked, lockedBytes);
    return { ...copy, cleanup: () => { try { copy.cleanup(); } finally { releaseLease(root, claim); } } };
  };
  if (!warmTreeUsable(cwd, changeName, true)) return gateWorkspace(repos, snapshots, locked, lockedBytes);
  const mine = claimLease(root);
  if (!mine) return gateWorkspace(repos, snapshots, locked, lockedBytes);
  if (!mine.held) return inFreshCopy(mine.name);
  try {
    return { ...fillWorkspace(root, repos, snapshots, locked, lockedBytes, true), cleanup: () => releaseLease(root, mine.name) };
  } catch {
    discardWarmCopy(root);
    return inFreshCopy(mine.name);
  }
}

/**
 * The change is over: its warm copy is pb's cache, and a cache nothing will use again is only disk. Only while
 * pb holds it — a folder another run is inside is left for the session-start sweep, and a folder that is not
 * pb's own is never touched.
 */
export function removeGateWorkspace(cwd: string, changeName: string): void {
  if (!warmTreeUsable(cwd, changeName, false)) return;
  const root = gateWorkspaceRoot(cwd, changeName);
  const mine = claimLease(root);
  if (!mine) return;
  if (!mine.held) return releaseLease(root, mine.name);
  try {
    discardWarmCopy(root); // this run's own claim goes with the folder
  } catch {
    // A cache that won't go is only disk: it waits under a name that says so, and the next session start asks again.
  }
}

/** The two folders a change's warm copy hangs from: `pb-gate`, and this project's folder inside it. */
function warmParents(cwd: string): [string, string] {
  const [gate, project] = warmFolders(cwd, "x");
  return [gate, project];
}

/**
 * At session start: a warm copy of any change other than the active one is left by a build that ended or died,
 * and pb will never use it again. Each is claimed before it is deleted, so a gate running in another Pi keeps
 * its copy; the leftover of a reset that failed goes too.
 */
export function removeStaleGateWorkspaces(cwd: string, activeName?: string): void {
  const [gate, project] = warmParents(cwd);
  if (!privateFolder(gate, false) || !privateFolder(project, false)) return;
  let names: string[];
  try {
    names = fs.readdirSync(project);
  } catch {
    return;
  }
  for (const name of names) {
    if (name.startsWith(TRASH_PREFIX)) {
      try {
        fs.rmSync(path.join(project, name), { recursive: true, force: true });
      } catch {
        // One leftover that won't go doesn't hold up the copies beside it: it is asked for again next time.
      }
      continue;
    }
    if (!KEBAB_NAME.test(name) || name === activeName) continue;
    removeGateWorkspace(cwd, name);
  }
}
