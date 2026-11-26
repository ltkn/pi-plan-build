/**
 * The workspace: the project and the git repositories beside it (a backend and its frontend). A change is a
 * set of these repositories from the start, and this is the only module that runs git: snapshots, diffs,
 * restores and the path rules every repository-relative path goes through.
 *
 * Snapshots are commit objects of the whole working tree (untracked files included, pb's state excluded),
 * staged through a private index so HEAD, the branch and the user's index are never touched. They hang off
 * one ref per repository so git keeps them.
 */
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

export const PROJECT = ".";

/** `../<name>`: a folder beside the project, never further up, never dot-named. */
export const SIBLING_NAME = /^\.\.\/[A-Za-z0-9_][A-Za-z0-9._-]{0,99}$/;

/** A full commit id, SHA-1 or SHA-256: the only form a stored revision may take, so it can never be read as an option. */
export const COMMIT_ID = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;

const SNAPSHOT_REF = "refs/pb/snapshots";
const STATE_EXCLUDE = ":(exclude).pi/pb";
const MAX_UNTRACKED_BYTES = 20 * 1024 * 1024;
const IDENT = { GIT_AUTHOR_NAME: "pb", GIT_AUTHOR_EMAIL: "pb@localhost", GIT_COMMITTER_NAME: "pb", GIT_COMMITTER_EMAIL: "pb@localhost" };

export interface Repo {
  /** "." for the project, `../<name>` for a sibling */
  name: string;
  /** the real path of its root */
  root: string;
}

export interface Located {
  repo: Repo;
  /** the path inside the repository, with forward slashes */
  rel: string;
}

export function git(root: string, args: string[], o: { env?: Record<string, string>; input?: string } = {}): string {
  return execFileSync("git", args, {
    cwd: root,
    encoding: "utf8",
    env: { ...process.env, ...o.env },
    input: o.input,
    stdio: ["pipe", "pipe", "pipe"],
    maxBuffer: 256 * 1024 * 1024,
  });
}

export function tryGit(root: string, args: string[], o?: { env?: Record<string, string>; input?: string }): string | undefined {
  try {
    return git(root, args, o);
  } catch {
    return undefined;
  }
}

const real = (p: string): string => {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
};

/** The nearest existing ancestor's real path, joined with the rest: a file about to be created resolves through its folder. */
const realExisting = (p: string): string => {
  let at = path.resolve(p);
  const rest: string[] = [];
  while (!fs.existsSync(at) && path.dirname(at) !== at) {
    rest.unshift(path.basename(at));
    at = path.dirname(at);
  }
  return path.join(real(at), ...rest);
};

const isGitRepo = (root: string) => fs.existsSync(path.join(root, ".git"));

export const projectRepo = (cwd: string): Repo => ({ name: PROJECT, root: real(cwd) });

/**
 * A sibling named `../<name>`: a git repository directly in the folder that holds the project. Never the
 * project, never dot-named, never a link (a link could make one name stand for another folder), and never
 * beside a project that sits on a filesystem root.
 */
export function siblingRepo(cwd: string, name: string): Repo | undefined {
  if (!SIBLING_NAME.test(name)) return undefined;
  const project = real(cwd);
  const workspace = path.dirname(project);
  if (workspace === path.parse(workspace).root) return undefined;
  const candidate = path.join(workspace, name.slice(3));
  if (real(candidate) !== candidate || candidate === project || !isGitRepo(candidate)) return undefined;
  return { name, root: candidate };
}

export const repoByName = (cwd: string, name: string): Repo | undefined => (name === PROJECT ? projectRepo(cwd) : siblingRepo(cwd, name));

/** Every git repository beside the project. */
export function siblingRepos(cwd: string): Repo[] {
  const workspace = path.dirname(real(cwd));
  if (workspace === path.parse(workspace).root) return [];
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(workspace, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries.flatMap((e) => (e.isDirectory() ? [siblingRepo(cwd, `../${e.name}`)] : [])).filter((r): r is Repo => !!r);
}

/** The workspace repository a path is in (project or sibling), with the path inside it; undefined outside them all. */
export function locate(cwd: string, target: string): Located | undefined {
  const abs = realExisting(path.resolve(cwd, target));
  const project = projectRepo(cwd);
  const inProject = path.relative(project.root, abs);
  if (!inProject.startsWith("..") && !path.isAbsolute(inProject)) return { repo: project, rel: inProject.split(path.sep).join("/") };
  const inWorkspace = path.relative(path.dirname(project.root), abs);
  if (!inWorkspace || inWorkspace.startsWith("..") || path.isAbsolute(inWorkspace)) return undefined;
  const [first, ...rest] = inWorkspace.split(path.sep);
  const repo = siblingRepo(cwd, `../${first}`);
  return repo ? { repo, rel: rest.join("/") } : undefined;
}

/** A path as pb shows and stores it: relative to the project, `../<repo>/<path>` in a sibling. */
export const shownPath = (repoName: string, rel: string): string => (repoName === PROJECT ? rel : `${repoName}/${rel}`);

/**
 * A shown path ("src/a.ts", "../web/src/a.ts") parsed strictly, for a path a model wrote: no whitespace,
 * control characters, backslashes or text Unicode normalization would change; no empty, `.`, `..` or
 * dot-named part; and, links followed, it stays inside its repository.
 */
export function parseShownPath(cwd: string, shown: unknown): Located | undefined {
  if (typeof shown !== "string" || !shown || shown.length > 500) return undefined;
  if (shown !== shown.normalize("NFC") || /[\s\u0000-\u001F\u007F-\u009F\\]/.test(shown)) return undefined;
  const parts = shown.split("/");
  let repo: Repo | undefined = projectRepo(cwd);
  if (parts[0] === "..") {
    repo = siblingRepo(cwd, `../${parts[1] ?? ""}`);
    parts.splice(0, 2);
  }
  if (!repo || !parts.length || parts.some((p) => !p || p.startsWith("."))) return undefined;
  const rel = parts.join("/");
  const inside = path.relative(repo.root, realExisting(path.join(repo.root, rel)));
  if (!inside || inside.startsWith("..") || path.isAbsolute(inside)) return undefined;
  return { repo, rel };
}

export const absolutePath = (l: Located): string => path.join(l.repo.root, ...l.rel.split("/"));

/* ------------------------------------------------ snapshots ------------------------------------------------ */

const split0 = (s: string | undefined) => (s ?? "").split("\0").filter(Boolean);

const gitPath = (root: string, name: string) => path.resolve(root, git(root, ["rev-parse", "--git-path", name]).trim());

/** Private index files this process created, removed at session shutdown (`dropPrivateIndexes`). */
const privateIndexes = new Set<string>();

/** This process's private index: one per process, so two pb processes never fight over one index lock. */
function privateIndex(root: string, purpose: string): string {
  const file = gitPath(root, `pb-${purpose}-index-${process.pid}`);
  privateIndexes.add(file);
  return file;
}

export function dropPrivateIndexes(): void {
  for (const file of privateIndexes) fs.rmSync(file, { force: true });
  privateIndexes.clear();
}

/** The state exclude, passed only when `.pi/pb` isn't ignored already: naming an ignored path makes `git add` fail. */
const stateExcludes = (root: string) => (tryGit(root, ["check-ignore", "-q", ".pi/pb"]) !== undefined ? [] : [STATE_EXCLUDE]);

/** The working tree as a tree id, through the private index; pb's state and huge untracked files left out. Throws on failure. */
function stageTree(root: string): string {
  const env = { GIT_INDEX_FILE: privateIndex(root, "snapshot") };
  if (!fs.existsSync(env.GIT_INDEX_FILE)) tryGit(root, ["read-tree", "HEAD"], { env });
  const untracked = split0(tryGit(root, ["ls-files", "-z", "--others", "--exclude-standard", "--", ".", STATE_EXCLUDE], { env }));
  const huge = untracked.filter((f) => {
    try {
      return fs.statSync(path.join(root, f)).size > MAX_UNTRACKED_BYTES;
    } catch {
      return false;
    }
  });
  git(root, ["add", "-A", "--", ".", ...stateExcludes(root), ...huge.map((f) => `:(exclude,literal)${f}`)], { env });
  return git(root, ["write-tree"], { env }).trim();
}

/** The working tree's tree id, without minting a commit: what tells whether a repository changed. */
export function treeId(repo: Repo): string | undefined {
  try {
    return stageTree(repo.root);
  } catch {
    return undefined;
  }
}

/**
 * The working tree as a commit, or undefined when it can't be taken. The ref moves only by compare-and-swap,
 * so two processes snapshotting at once never orphan each other's commits; an unchanged tree reuses the tip.
 */
export function snapshot(repo: Repo, message: string): string | undefined {
  try {
    const tree = stageTree(repo.root);
    for (let attempt = 0; attempt < 8; attempt++) {
      const parent = tryGit(repo.root, ["rev-parse", "--verify", "-q", SNAPSHOT_REF])?.trim();
      if (parent && tryGit(repo.root, ["rev-parse", "--verify", "-q", `${parent}^{tree}`])?.trim() === tree) return parent;
      const commit = git(repo.root, ["commit-tree", tree, ...(parent ? ["-p", parent] : []), "-m", message], { env: IDENT }).trim();
      if (tryGit(repo.root, ["update-ref", SNAPSHOT_REF, commit, parent ?? ""]) !== undefined) return commit;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

const checked = (id: string) => {
  if (!COMMIT_ID.test(id)) throw new Error(`not a commit id: ${JSON.stringify(id).slice(0, 80)}`);
  return id;
};

/** The tree a commit records: two snapshots of the same working tree share it. */
export const commitTree = (repo: Repo, commit: string): string | undefined => tryGit(repo.root, ["rev-parse", "--verify", "-q", `${checked(commit)}^{tree}`])?.trim() || undefined;

export const head = (repo: Repo): string | undefined => tryGit(repo.root, ["rev-parse", "--verify", "-q", "HEAD"])?.trim() || undefined;

/** The files that differ between two commits. */
export const changedFiles = (repo: Repo, from: string, to: string): string[] =>
  split0(git(repo.root, ["diff", "-z", "--name-only", "--no-renames", "--end-of-options", checked(from), checked(to), "--"]));

/** The diff between two commits, as text. */
export const diffText = (repo: Repo, from: string, to: string, o: { unified?: number; paths?: string[] } = {}): string =>
  git(repo.root, ["diff", "--no-color", "--no-ext-diff", "--no-renames", `-U${o.unified ?? 3}`, "--end-of-options", checked(from), checked(to), "--", ...(o.paths ?? [])]);

/** A file's content in a commit, or undefined where it doesn't exist. */
export const fileAt = (repo: Repo, commit: string, rel: string): string | undefined => tryGit(repo.root, ["show", "--end-of-options", `${checked(commit)}:${rel}`]);

/**
 * Make the working tree, which matches `current`, match `target` (only `paths` when given). Only differing
 * files are written or deleted; HEAD and the user's index are left alone. Returns the paths put back.
 */
export function restoreTo(repo: Repo, current: string, target: string, paths: string[] = []): string[] {
  const entries = split0(git(repo.root, ["diff", "-z", "--name-status", "--no-renames", "--end-of-options", checked(current), checked(target), "--", ...paths]));
  const write: string[] = [];
  const remove: string[] = [];
  for (let i = 0; i + 1 < entries.length; i += 2) (entries[i] === "D" ? remove : write).push(entries[i + 1]);
  for (const f of remove) fs.rmSync(path.join(repo.root, f), { force: true });
  if (write.length) {
    const env = { GIT_INDEX_FILE: privateIndex(repo.root, "restore") };
    try {
      git(repo.root, ["read-tree", checked(target)], { env });
      git(repo.root, ["checkout-index", "-f", "-z", "--stdin"], { env, input: write.join("\0") });
    } finally {
      fs.rmSync(env.GIT_INDEX_FILE, { force: true });
    }
  }
  return [...write, ...remove];
}

/** A diff's lines per file: what was added and removed, from a zero-context diff. */
export function changedLines(diff: string): Map<string, { added: { line: number; text: string }[]; removed: string[] }> {
  const files = new Map<string, { added: { line: number; text: string }[]; removed: string[] }>();
  let current: { added: { line: number; text: string }[]; removed: string[] } | undefined;
  let next = 0;
  for (const line of diff.split("\n")) {
    const file = line.match(/^\+\+\+ b\/(.+)$/)?.[1];
    if (file !== undefined) {
      current = { added: [], removed: [] };
      files.set(file, current);
      continue;
    }
    if (line.startsWith("+++ ") || line.startsWith("--- ")) {
      if (line === "+++ /dev/null") current = undefined;
      continue;
    }
    const hunk = line.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
    if (hunk) {
      next = Number(hunk[1]);
      continue;
    }
    if (!current) continue;
    if (line.startsWith("+")) current.added.push({ line: next++, text: line.slice(1) });
    else if (line.startsWith("-")) current.removed.push(line.slice(1));
    else if (line.startsWith(" ")) next++;
  }
  return files;
}
