/**
 * The gate executes untrusted project commands. It never runs them in the working tree pb just validated:
 * they would be free to rewrite a locked test before the runner reads it, or to plant a test report that pb
 * then mistakes for this run's evidence. Instead pb materialises a private copy of the validated snapshots,
 * writes the validated locked bytes into it read-only, and runs every command there. The real tree is not
 * touched by a gate command, so what the runner sees is exactly what was checked.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { type LockedFile, sha256 } from "./change.ts";
import type { GateRepo } from "./gate.ts";
import { COMMIT_ID, type Repo, git } from "./workspace.ts";

/** Report folders a build tool writes into its own root: cleared from the copy so any report found there is this run's. */
const REPORT_DIRS = new Set(["surefire-reports", "failsafe-reports", "test-results"]);

export interface GateWorkspace {
  /** scratch root, holding one copy per repository and pb's private report directory */
  root: string;
  /** the copies, in the same order as the gate's repositories */
  repos: GateRepo[];
  /** pb-owned directory for reporter output; a runner can never be pointed at a report planted in the tree */
  reportDir: string;
  /** locked files whose bytes in the copy no longer match the validated ones */
  verifyLocked(): string[];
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

/**
 * Installed dependencies are usually gitignored, so checkout-index cannot bring them into the copy. Copy a
 * bounded, read-only snapshot into it: without this, a locked test importing any npm package fails in the copy
 * although it passed when the planner ran it in the real tree.
 */
function copyDependencies(root: string, dest: string): void {
  const source = path.join(root, "node_modules");
  if (!fs.existsSync(source)) return;
  const target = path.join(dest, "node_modules");
  fs.mkdirSync(target, { recursive: true });
  const cap = 200 * 1024 * 1024;
  let copied = 0;
  const walk = (from: string, to: string, left: number) => {
    if (left <= 0) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(from, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const src = path.join(from, e.name);
      const dst = path.join(to, e.name);
      try {
        if (e.isDirectory()) {
          fs.mkdirSync(dst, { recursive: true });
          walk(src, dst, left - 1);
        } else if (e.isFile()) {
          const size = fs.statSync(src).size;
          if (copied + size > cap) continue;
          fs.copyFileSync(src, dst);
          fs.chmodSync(dst, 0o444);
          copied += size;
        } else if (e.isSymbolicLink()) fs.symlinkSync(fs.readlinkSync(src), dst);
      } catch {
        // an unreadable dependency is the project's problem, not a reason to fail the gate setup
      }
    }
  };
  walk(source, target, 8);
}

/** Materialise one repository's validated commit into a fresh, safe git repo at `dest`. */
function materialise(repo: Repo, commit: string, dest: string, index: string): void {
  if (!COMMIT_ID.test(commit)) throw new Error(`not a commit id: ${JSON.stringify(commit).slice(0, 80)}`);
  fs.mkdirSync(dest, { recursive: true });
  git(repo.root, ["read-tree", commit], { env: { GIT_INDEX_FILE: index } });
  git(repo.root, ["checkout-index", "-a", "-f"], { env: { GIT_INDEX_FILE: index, GIT_WORK_TREE: dest } });
  copyDependencies(repo.root, dest);
  // No git metadata is copied: a real repo's config can carry core.worktree, hooks or credential helpers that
  // would make a command in the copy act on the real workspace.
  git(dest, ["init", "-q"]);
  for (const [key, value] of [["core.hooksPath", "/dev/null"], ["core.fsmonitor", ""], ["core.attributesFile", "/dev/null"], ["credential.helper", ""]])
    git(dest, ["config", key, value]);
  clearReportDirs(dest);
}

/** The bytes all come from `lockedBytes`, read from the real tree before any command ran. */
export function gateWorkspace(repos: GateRepo[], snapshots: Record<string, string>, locked: LockedFile[], lockedBytes: Map<string, string>): GateWorkspace {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pb-gate-"));
  const reportDir = path.join(root, "pb-reports");
  fs.mkdirSync(reportDir);
  const copies = new Map<string, string>();
  try {
    const out: GateRepo[] = [];
    for (const [i, { repo, base }] of repos.entries()) {
      const commit = snapshots[repo.name];
      if (!commit) throw new Error(`pb has no validated snapshot for ${repo.name}`);
      const dest = path.join(root, repo.name === "." ? "project" : `sibling-${repo.name.slice(3).replace(/[^\w.-]/g, "_")}`);
      materialise(repo, commit, dest, path.join(root, `index-${i}`));
      copies.set(repo.name, dest);
      out.push({ repo: { name: repo.name, root: dest }, base });
    }
    for (const f of locked) {
      const bytes = lockedBytes.get(f.path);
      if (bytes === undefined) throw new Error(`pb did not validate ${f.path} before the gate ran`);
      const parts = f.path.split("/");
      const name = parts[0] === ".." ? `${parts[0]}/${parts[1]}` : ".";
      const rel = parts[0] === ".." ? parts.slice(2) : parts;
      const dest = copies.get(name);
      if (!dest) throw new Error(`${f.path} is in a repository that is not part of the gate`);
      const target = path.join(dest, ...rel);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, bytes);
      // A build script must not be able to change the contract the tests are about to run against.
      fs.chmodSync(target, 0o444);
    }
    return {
      root,
      repos: out,
      reportDir,
      // Read-only modes can be bypassed by a process with the right permissions; a hash check after each
      // command turns that into a failed gate rather than a silent green.
      verifyLocked: () => locked.filter((f) => {
        const parts = f.path.split("/");
        const name = parts[0] === ".." ? `${parts[0]}/${parts[1]}` : ".";
        const rel = parts[0] === ".." ? parts.slice(2) : parts;
        const dest = copies.get(name);
        if (!dest) return true;
        try {
          return sha256(fs.readFileSync(path.join(dest, ...rel))) !== f.sha256;
        } catch {
          return true;
        }
      }).map((f) => f.path),
      cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
    };
  } catch (e) {
    fs.rmSync(root, { recursive: true, force: true });
    throw e;
  }
}
