/**
 * The workspace: the project and the sibling repositories the human named in `workspace` (a backend and its
 * frontend). A change is a set of these repositories from the start, and this is the only module that runs git:
 * snapshots, diffs, restores and the path rules every repository-relative path goes through.
 *
 * Snapshots are commit objects of the whole working tree (untracked files included, pb's state excluded),
 * staged through a private index so HEAD, the branch and the user's index are never touched. They hang off
 * one ref per repository so git keeps them.
 */
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { safeBlock, safeLine } from "./markdown.ts";

export const PROJECT = ".";

/** `../<name>`: a folder beside the project, never further up, never dot-named. */
export const SIBLING_NAME = /^\.\.\/[A-Za-z0-9_][A-Za-z0-9._-]{0,99}$/;

/** A repository a model may name: the project, or a sibling repository. */
export const isRepoName = (v: unknown): v is string => v === PROJECT || (typeof v === "string" && SIBLING_NAME.test(v));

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

/**
 * Fixed `-c` overrides prepended to every git invocation so a repository's own `.git/config` (or a `GIT_CONFIG_*`
 * env var) can't reshape pb's output, redirect hooks, or slip in a clean/smudge filter, external diff, textconv,
 * ssh/credential helper, or filesystem monitor. `core.quotePath=false` + `diff.noprefix=false` +
 * `diff.mnemonicPrefix=false` make `changedLines` see a stable `a/`/`b/` + raw-name form.
 */
const GIT_CONFIG_OVERRIDES = [
  "-c", "core.hooksPath=/dev/null",
  "-c", "core.fsmonitor=",
  "-c", "core.attributesFile=/dev/null",
  "-c", "core.sshCommand=",
  "-c", "core.askPass=",
  "-c", "core.pager=cat",
  "-c", "core.quotePath=false",
  "-c", "core.autocrlf=false",
  "-c", "credential.helper=",
  "-c", "diff.noprefix=false",
  "-c", "diff.mnemonicPrefix=false",
  "-c", "diff.external=",
  "-c", "diff.textconv=false",
  "-c", "diff.renames=false",
  "-c", "commit.gpgsign=false",
  "-c", "tag.gpgsign=false",
];

/** Inherited env minus every `GIT_*` (repo/worktree/config/index/ssh/credential overrides); pb's own `o.env` is merged back. */
function gitEnv(extra?: Record<string, string>): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(process.env)) if (!/^GIT_/i.test(k)) env[k] = v;
  return { ...env, ...extra };
}

export function git(root: string, args: string[], o: { env?: Record<string, string>; input?: string } = {}): string {
  return execFileSync("git", [...GIT_CONFIG_OVERRIDES, ...args], {
    cwd: root,
    encoding: "utf8",
    env: gitEnv(o.env),
    input: o.input,
    stdio: ["pipe", "pipe", "pipe"],
    maxBuffer: 256 * 1024 * 1024,
  });
}

/**
 * A unified diff of two texts, hunks only, for showing a proposed file beside the one it would replace. Both are
 * written to a private temp folder, outside any repository, so no repository's config or attributes apply.
 * `--no-index` exits 1 when the texts differ, which is the answer, not a failure.
 */
export function textDiff(before: string, after: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pb-diff-"));
  try {
    fs.writeFileSync(path.join(dir, "before"), before);
    fs.writeFileSync(path.join(dir, "after"), after);
    let out: string;
    try {
      out = git(dir, ["diff", "--no-index", "--no-ext-diff", "--no-color", "-U3", "--", "before", "after"]);
    } catch (e) {
      const failure = e as { status?: number; stdout?: unknown };
      if (failure.status !== 1 || typeof failure.stdout !== "string") throw e;
      out = failure.stdout;
    }
    const lines = out.split("\n");
    const first = lines.findIndex((l) => l.startsWith("@@"));
    return first < 0 ? "" : lines.slice(first).join("\n").trimEnd();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

export function tryGit(root: string, args: string[], o?: { env?: Record<string, string>; input?: string }): string | undefined {
  try {
    return git(root, args, o);
  } catch {
    return undefined;
  }
}

/** The real path of a folder that exists, or the resolved path of one that doesn't: one answer for every path pb compares. */
export const realPath = (p: string): string => {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
};

// Every link the whole walk may follow. 40 is the kernel's own bound (Linux `MAXSYMLINKS`; macOS allows 32), so a
// chain pb stops on is one the OS itself refuses to resolve — no write ever lands past here.
const MAX_LINK_HOPS = 40;

/**
 * An absolute path walked from the filesystem root the way the kernel walks it: each part is applied where the
 * walk stands, links followed before `..`, so `..` goes up from wherever the last link landed — never cancelled on
 * paper first. `.` and empty parts are skipped; `..` steps to the parent of where the walk stands (which is
 * link-free, since every link was already followed), and `..` at the root stays at the root. A link's target is a
 * path of its own: its raw parts (which can hold links, `.` and `..` too) are walked from its root when absolute,
 * from the link's own folder when relative, with the parts not yet walked behind them. One hop budget counts every
 * link followed in the whole walk. Parts are split raw — `path.resolve`/`path.relative` would cancel `..` first.
 */
function walkLinks(abs: string): string {
  const root = path.parse(abs).root;
  let rest = abs.slice(root.length).split(path.sep);
  let at = root;
  let hops = MAX_LINK_HOPS;
  while (rest.length > 0) {
    const part = rest.shift()!;
    if (part === "" || part === ".") continue;
    if (part === "..") {
      at = path.dirname(at);
      continue;
    }
    at = path.join(at, part);
    let where: string | undefined;
    try {
      if (fs.lstatSync(at).isSymbolicLink()) where = fs.readlinkSync(at);
    } catch {
      continue; // nothing stands here (yet): this name is read as it was written
    }
    if (where === undefined) continue;
    if (hops-- <= 0) return at; // a chain that never settles is read as far as it went
    const targetRoot = path.isAbsolute(where) ? path.parse(where).root : path.dirname(at);
    const targetParts = (path.isAbsolute(where) ? where.slice(targetRoot.length) : where).split(path.sep);
    rest = [...targetParts, ...rest];
    at = targetRoot;
  }
  return at;
}

/**
 * The file a write to this path would really reach: links followed wherever they stand, including a link whose own
 * target is missing — a file created or overwritten through such a link lands on the link's target, not on the
 * name that was given, which is what every guard here must judge. A path that exists outright resolves in one
 * call; the rest is walked part by part because `realpathSync` refuses a path with a missing end, and a walk that
 * stopped at the last existing folder would drop the link standing there.
 */
export function realLanding(target: string): string {
  // `target` is absolute and raw: `..`/`.` are kept so the walk applies them where the OS lands, not on paper.
  // Callers that resolve on paper first (the file tools) have already cancelled their own `..`; the walk must not
  // re-cancel a shell target's. The fast path is the OS resolver (`.native`): the JS `realpathSync` cancels `..`
  // lexically before following links — in the input and in a link's target alike — landing a `link/..` path at the
  // link's own parent instead of the target's. A path with a missing end makes the resolver throw and is walked
  // part by part below, so a link standing there is still followed.
  try {
    return fs.realpathSync.native(target);
  } catch {
    return walkLinks(target);
  }
}

const isGitRepo = (root: string) => fs.existsSync(path.join(root, ".git"));

export const projectRepo = (cwd: string): Repo => ({ name: PROJECT, root: realPath(cwd) });

/**
 * A sibling named `../<name>`: a git repository directly in the folder that holds the project. Never the
 * project, never dot-named, never a link (a link could make one name stand for another folder), and never
 * beside a project that sits on a filesystem root.
 */
export function siblingRepo(cwd: string, name: string): Repo | undefined {
  if (!SIBLING_NAME.test(name)) return undefined;
  const project = realPath(cwd);
  const workspace = path.dirname(project);
  if (workspace === path.parse(workspace).root) return undefined;
  const candidate = path.join(workspace, name.slice(3));
  if (realPath(candidate) !== candidate || candidate === project || !isGitRepo(candidate)) return undefined;
  return { name, root: candidate };
}

export const repoByName = (cwd: string, name: string): Repo | undefined => (name === PROJECT ? projectRepo(cwd) : siblingRepo(cwd, name));

/**
 * The sibling repositories named in `workspace`, in order and without duplicates. The folder beside the
 * project is never listed: a repository pb measures is one the human pointed at, and an unrelated
 * neighbour of a real working folder is nobody's change.
 */
export function siblingRepos(cwd: string, names: readonly string[]): Repo[] {
  const out: Repo[] = [];
  const seen = new Set<string>();
  for (const name of names) {
    if (seen.has(name)) continue;
    seen.add(name);
    const repo = siblingRepo(cwd, name);
    if (repo) out.push(repo);
  }
  return out;
}

/** The workspace repository a path is in (project or sibling), with the path inside it; undefined outside them all. */
export function locate(cwd: string, target: string): Located | undefined {
  const abs = realLanding(path.resolve(cwd, target));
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

/** The repository part of a shown path: "." or `../<name>`. The inverse of `shownPath`. */
export const repoOfShown = (shown: string): string => (shown.startsWith("../") ? shown.split("/").slice(0, 2).join("/") : PROJECT);

/** The repository-relative part of a shown path: the inverse of `shownPath` for the file's repository. */
export const relOfShown = (shown: string): string => (shown.startsWith("../") ? shown.split("/").slice(2).join("/") : shown);

/**
 * A shown path ("src/a.ts", "../web/src/a.ts") parsed strictly, for a path a model wrote: no whitespace,
 * control characters, backslashes or text Unicode normalization would change; no empty, `.`, `..` or
 * dot-named part; and, links followed, it stays inside its repository.
 */
/** The lexical rules for a model-written shown path, before any filesystem or repository lookup. */
// Also reject Unicode bidi/zero-width/soft-hyphen so a path can't render as a different path than it names.
const PATH_UNSAFE = /[\s\u0000-\u001F\u007F-\u009F\\\u00AD\u180E\u200B\u200E\u200F\u2028\u2029\u202A-\u202E\u2066-\u2069\uFEFF]/;
export function isShownPath(shown: unknown): shown is string {
  if (typeof shown !== "string" || !shown || shown.length > 500) return false;
  if (shown !== shown.normalize("NFC") || PATH_UNSAFE.test(shown)) return false;
  const parts = shown.split("/");
  if (parts[0] === "..") parts.shift();
  return parts.length > 0 && parts.every((p) => p && !p.startsWith("."));
}

export function parseShownPath(cwd: string, shown: unknown): Located | undefined {
  if (!isShownPath(shown)) return undefined;
  const parts = shown.split("/");
  let repo: Repo | undefined = projectRepo(cwd);
  if (parts[0] === "..") {
    repo = siblingRepo(cwd, `../${parts[1] ?? ""}`);
    parts.splice(0, 2);
  }
  if (!repo || !parts.length || parts.some((p) => !p || p.startsWith("."))) return undefined;
  const rel = parts.join("/");
  const inside = path.relative(repo.root, realLanding(path.join(repo.root, rel)));
  if (!inside || inside.startsWith("..") || path.isAbsolute(inside)) return undefined;
  return { repo, rel };
}

export const absolutePath = (l: Located): string => path.join(l.repo.root, ...l.rel.split("/"));

/** How many headings of a context file a fresh run's index lists, and how long each may be. */
const CONTEXT_INDEX_HEADINGS = 40;
const CONTEXT_INDEX_HEADING_CHARS = 120;

/**
 * A bounded index of the repository's context file (`AGENTS.md`, else `CLAUDE.md`) for a fresh run's system
 * prompt: its headings only, never its body. Fresh runs pass `--no-context-files`, so Pi does not inject the
 * file whole; the index tells the role what sections exist and it reads the ones it needs (read's offset/limit)
 * instead of every fresh run re-paying the file on every turn. Empty when the repository has neither file.
 */
/** The repository's context file (`AGENTS.md`, else `CLAUDE.md`), when it has one. */
const contextFile = (cwd: string): string | undefined => ["AGENTS.md", "CLAUDE.md"].map((name) => path.join(cwd, name)).find((f) => fs.existsSync(f));

export function projectContextIndex(cwd: string): string {
  const file = contextFile(cwd);
  if (!file) return "";
  let lines: string[];
  try {
    lines = fs.readFileSync(file, "utf8").split("\n");
  } catch {
    return "";
  }
  const headings = lines.map((l) => safeLine(l)).filter((l) => /^#{1,4}\s/.test(l));
  const shown = headings.slice(0, CONTEXT_INDEX_HEADINGS).map((h) => `- ${h.slice(0, CONTEXT_INDEX_HEADING_CHARS)}`);
  const more = headings.length > shown.length ? `\n- …and ${headings.length - shown.length} more headings` : "";
  return `Project context: ${path.basename(file)} (${lines.length} lines) is in this repository.${shown.length ? `\nIts headings:\n${shown.join("\n")}${more}` : ""}\nRead the sections you need with read (offset/limit) rather than the whole file.`;
}

/** Headings whose section states how code must be written, and so what a reviewer judges findings against. */
const STANDARDS_HEADING = /standards|conventions|code style|how we work|development rules/i;
/**
 * Past this, an excerpt is the file wearing a heading: not injected, and the role reads the section itself
 * through the index instead — completeness kept, only the free ride gone.
 */
const STANDARDS_EXCERPT_MAX_CHARS = 64_000;

/**
 * The context file's standards sections, whole: every section whose heading names the standards, from its
 * heading to the next heading of the same or higher level, nested matches included in their parent's range
 * rather than repeated. Complete by construction — the boundary is the author's heading, never a character
 * cut that could drop the rule a finding turns on. Empty when there is no such section, or it is past the
 * sanity bound above.
 */
export function projectStandardsExcerpt(cwd: string): string {
  const file = contextFile(cwd);
  if (!file) return "";
  let lines: string[];
  try {
    lines = fs.readFileSync(file, "utf8").split("\n");
  } catch {
    return "";
  }
  const headingAt = (line: string): { level: number; text: string } | undefined => {
    const m = /^(#{1,6})\s+(.*)$/.exec(line.trim());
    return m ? { level: m[1].length, text: m[2] } : undefined;
  };
  const ranges: [number, number][] = [];
  let coveredUntil = -1;
  let inFence = false;
  for (let i = 0; i < lines.length; i++) {
    if (/^\s*(```|~~~)/.test(lines[i])) {
      inFence = !inFence;
      continue;
    }
    if (inFence || i < coveredUntil) continue;
    const heading = headingAt(lines[i]);
    if (!heading || !STANDARDS_HEADING.test(heading.text)) continue;
    let end = lines.length;
    let fence = false;
    for (let j = i + 1; j < lines.length; j++) {
      if (/^\s*(```|~~~)/.test(lines[j])) fence = !fence;
      if (fence) continue;
      const next = headingAt(lines[j]);
      if (next && next.level <= heading.level) {
        end = j;
        break;
      }
    }
    ranges.push([i, end]);
    coveredUntil = end;
  }
  if (!ranges.length) return "";
  const excerpt = safeBlock(ranges.map(([from, to]) => lines.slice(from, to).join("\n")).join("\n\n"));
  if (excerpt.length > STANDARDS_EXCERPT_MAX_CHARS) return "";
  return `Project standards (complete, from ${path.basename(file)}):\n\n${excerpt}`;
}

/** The spaces Pi's tools turn into an ASCII space before resolving a path. */
const UNICODE_SPACE = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;

/**
 * A tool's `path` argument as Pi's own tools resolve it (`resolveToCwd`): Unicode spaces become ASCII spaces
 * first, a leading `@` is dropped, `~` and `~/…` open the home directory (`os.homedir()` reads `$HOME` where it
 * is set, as Pi's does), a `file://` URL becomes its path, and anything else is read against the cwd. pb guards
 * the path a tool will really write, so every guard shares this one rule. A bare `file:` is a relative path.
 */
export function resolveToolPath(cwd: string, target: string): string {
  let p = target.replace(UNICODE_SPACE, " ");
  if (p.startsWith("@")) p = p.slice(1);
  if (p === "~") return os.homedir();
  if (p.startsWith("~/")) return path.join(os.homedir(), p.slice(2));
  if (p.startsWith("file://")) p = fileURLToPath(p);
  return path.resolve(cwd, p);
}

/**
 * A path a model named must point at the object pb will actually touch: a link resolves to a different file,
 * so pb refuses it instead of validating one object and writing another.
 */
export function modelPath(cwd: string, shown: unknown): Located | undefined {
  const at = parseShownPath(cwd, shown);
  if (!at) return undefined;
  const abs = absolutePath(at);
  try {
    if (fs.existsSync(abs) && fs.realpathSync(abs) !== path.resolve(abs)) return undefined;
  } catch {
    return undefined;
  }
  return at;
}

/* ------------------------------------------------ snapshots ------------------------------------------------ */

/** A `-z` listing as paths: no empty name, no trailing separator. */
export const split0 = (s: string | undefined) => (s ?? "").split("\0").filter(Boolean);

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

/**
 * Whether every repository still holds exactly the tree these snapshots recorded. This is how pb knows a suite
 * it already ran still speaks for the bytes in front of it: the gate's snapshots and a review's are compared
 * the same way, and any difference at all — a file, a mode, an untracked stray — counts as a new tree.
 */
export function treesUnchanged(repos: Repo[], snapshots: Record<string, string> | undefined): boolean {
  return !!snapshots && repos.every((repo) => {
    const at = snapshots[repo.name];
    return !!at && COMMIT_ID.test(at) && treeId(repo) === commitTree(repo, at);
  });
}

export const head = (repo: Repo): string | undefined => tryGit(repo.root, ["rev-parse", "--verify", "-q", "HEAD"])?.trim() || undefined;

/** A submodule as a tree records it: its path in the tree and the commit that tree pins it at. */
export interface SubmoduleRef {
  rel: string;
  sha: string;
}

const GITLINK_TREE = /^160000 commit ([0-9a-f]{40}(?:[0-9a-f]{24})?)\t([\s\S]*)$/;

/** The gitlinks a tree (commit or tree id) records, at every depth of that tree: the submodules a snapshot of it holds. */
export function gitlinksInTree(root: string, treeish: string): SubmoduleRef[] {
  if (!COMMIT_ID.test(treeish)) return [];
  return split0(tryGit(root, ["ls-tree", "-r", "-z", "--end-of-options", treeish]) ?? "").flatMap((line) => {
    const m = GITLINK_TREE.exec(line);
    return m ? [{ sha: m[1], rel: m[2] }] : [];
  });
}

/** The gitlinks a repository's index records, with the commit each is pinned at there. */
export function indexedSubmodules(root: string): SubmoduleRef[] {
  return split0(tryGit(root, ["ls-files", "-z", "-s", "--cached"]) ?? "").flatMap((line) => {
    const m = /^160000 ([0-9a-f]{40}(?:[0-9a-f]{24})?) \d+\t([\s\S]*)$/.exec(line);
    return m ? [{ sha: m[1], rel: m[2] }] : [];
  });
}

/**
 * What would stop this repository's submodules being snapshotted and materialised as recorded, each named with
 * its remedy: a submodule never checked out, or one whose working tree differs from the commit the
 * superproject records — pb snapshots that commit, so uncommitted work inside a submodule would silently not
 * be judged unless it is committed there first (the submodule workflow as it already is).
 */
export function submoduleProblems(root: string): string[] {
  const problems: string[] = [];
  for (const { rel } of indexedSubmodules(root)) {
    const sub = path.join(root, ...rel.split("/"));
    let checkedOut = false;
    try {
      checkedOut = !fs.lstatSync(sub).isSymbolicLink() && fs.existsSync(path.join(sub, ".git")) && tryGit(sub, ["rev-parse", "--verify", "-q", "HEAD"]) !== undefined;
    } catch {
      checkedOut = false;
    }
    if (!checkedOut) problems.push(`submodule ${rel} is recorded but not checked out: run \`git submodule update --init ${rel}\` first`);
    else if ((tryGit(sub, ["status", "--porcelain", "-z"]) ?? "").length > 0)
      problems.push(`submodule ${rel} has uncommitted changes: pb snapshots the commit recorded for it, so commit or stash them inside ${rel} first`);
  }
  return problems;
}

/** The files that differ between two commits. */
/**
 * Where the installs of a tree stand, relative to its root: the root's `node_modules`, and a workspace
 * package's (`packages/a/node_modules`) too; bounded in depth and count, never descending into an install,
 * git metadata, a dot-directory or a link.
 */
function installRels(sourceRoot: string, depthLimit = 6, limit = 200): string[] {
  const rels: string[] = [];
  const visit = (rel: string, depth: number): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(path.join(sourceRoot, rel), { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (rels.length >= limit || !entry.isDirectory() || entry.name.startsWith(".")) continue;
      const child = path.join(rel, entry.name);
      if (entry.name === "node_modules") rels.push(child);
      else if (depth < depthLimit) visit(child, depth + 1);
    }
  };
  visit("", 0);
  return rels;
}

/** The absolute paths of a tree's installed `node_modules`, for the bounds that keep a session out of them. */
export const installDirs = (root: string): string[] => installRels(root).map((rel) => path.join(root, rel));

/**
 * Link every installed `node_modules` of `sourceRoot` into `destRoot` at the same relative path. Linked,
 * never copied, so a copy stays cheap.
 *
 * `relink` is for a copy that outlives one run. Whatever else stands where an install belongs is then a leftover of
 * an earlier run — a folder of planted dependencies, or a link pointed at somewhere else — and goes, without being
 * followed: a folder is deleted by name, and the path to it is refused if a link stands in it.
 */
export function linkInstalls(sourceRoot: string, destRoot: string, o: { relink?: boolean } = {}): void {
  for (const rel of installRels(sourceRoot)) {
    const dest = path.join(destRoot, rel);
    const source = path.join(sourceRoot, rel);
    // The package itself must be in the copy, and the path to it must hold no link: a link planted in the copy
    // must not be written through, only removed.
    if (!fs.existsSync(path.dirname(dest)) || !reachedWithoutLinks(destRoot, rel)) continue;
    let there: fs.Stats | undefined;
    try {
      there = fs.lstatSync(dest);
    } catch {
      there = undefined;
    }
    if (there) {
      if (!o.relink) continue;
      if (there.isSymbolicLink() && readlink(dest) === source) continue; // already this install's own link
      fs.rmSync(dest, { recursive: true, force: true });
    }
    fs.symlinkSync(source, dest, "dir");
  }
}

/**
 * Clone every installed `node_modules` of `sourceRoot` into `destRoot`, copy-on-write where the platform and
 * filesystem offer it (`cp -cR` on macOS, `cp --reflink=always` elsewhere), so a command in the copy can
 * neither read the builder's later edits nor write back into the real install: what it proves is the install
 * as it stood when the copy was filled. Where no clone is possible the install is linked instead, as
 * `linkInstalls` links it — the gate then runs on the live install, as it did before cloning existed.
 * Whatever stands at the destination goes first, by name, never followed.
 */
export function cloneInstalls(sourceRoot: string, destRoot: string): void {
  const cloneTree = (source: string, dest: string): boolean => {
    try {
      execFileSync("cp", process.platform === "darwin" ? ["-cR", source, dest] : ["-a", "--reflink=always", source, dest], { stdio: "ignore", timeout: 600_000 });
      return true;
    } catch {
      return false;
    }
  };
  for (const rel of installRels(sourceRoot)) {
    const dest = path.join(destRoot, rel);
    const source = path.join(sourceRoot, rel);
    if (!fs.existsSync(path.dirname(dest)) || !reachedWithoutLinks(destRoot, rel)) continue;
    let there = true;
    try {
      fs.lstatSync(dest);
    } catch {
      there = false;
    }
    if (there) fs.rmSync(dest, { recursive: true, force: true });
    if (cloneTree(source, dest)) continue;
    fs.rmSync(dest, { recursive: true, force: true });
    try {
      fs.symlinkSync(source, dest, "dir");
    } catch {
      // No clone and no link: the copy simply has no install at this path.
    }
  }
}

/** Nothing between `destRoot` and `rel` is a link, so `rel` is a path the copy itself owns. */
function reachedWithoutLinks(destRoot: string, rel: string): boolean {
  const parts = rel.split(path.sep);
  for (let i = 1; i < parts.length; i++) {
    let at: fs.Stats;
    try {
      at = fs.lstatSync(path.join(destRoot, ...parts.slice(0, i)));
    } catch {
      return false; // a level that isn't there: nothing to link over, nothing to risk
    }
    if (at.isSymbolicLink()) return false;
  }
  return true;
}

function readlink(at: string): string | undefined {
  try {
    return fs.readlinkSync(at);
  } catch {
    return undefined;
  }
}

/** A commit holding `tree`, so a tree recorded earlier can become a base the change is measured from. */
export function commitOfTree(repo: Repo, tree: string, message: string): string | undefined {
  try {
    return git(repo.root, ["commit-tree", "-m", message, "--end-of-options", checked(tree)], { env: IDENT }).trim();
  } catch {
    return undefined;
  }
}

export const changedFiles = (repo: Repo, from: string, to: string): string[] =>
  split0(git(repo.root, ["diff", "-z", "--name-only", "--no-renames", "--end-of-options", checked(from), checked(to), "--"]));

/** The diff between two commits, as text. */
export const diffText = (repo: Repo, from: string, to: string, o: { unified?: number; paths?: string[] } = {}): string =>
  git(repo.root, ["diff", "--no-color", "--no-ext-diff", "--no-renames", "--no-textconv", `-U${o.unified ?? 3}`, "--end-of-options", checked(from), checked(to), "--", ...(o.paths ?? [])], {
    env: { GIT_LITERAL_PATHSPECS: "1" },
  });

/** A file's content in a commit, or undefined where it doesn't exist. */
export const fileAt = (repo: Repo, commit: string, rel: string): string | undefined => tryGit(repo.root, ["show", "--end-of-options", `${checked(commit)}:${rel}`]);

/**
 * Make the working tree, which matches `current`, match `target` (only `paths` when given). Only differing
 * files are written or deleted; HEAD and the user's index are left alone. Returns the paths put back.
 */
export function restoreTo(repo: Repo, current: string, target: string, paths: string[] = []): string[] {
  const entries = split0(git(repo.root, ["diff", "-z", "--name-status", "--no-renames", "--end-of-options", checked(current), checked(target), "--", ...paths], { env: { GIT_LITERAL_PATHSPECS: "1" } }));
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

/**
 * Unquote a git C-style quoted name `"..."`. Octal `\NNN` escapes are UTF-8 bytes; `\n \t \r \a \b \f \v \\ \"`
 * are single chars. A non-quoted name is returned unchanged. Git quotes only control bytes (and, unless
 * `core.quotePath=false`, high bytes); we pin `core.quotePath=false`, so non-ASCII arrives raw.
 */
function unquoteGitName(s: string): string {
  if (s.length < 2 || s[0] !== '"' || s[s.length - 1] !== '"') return s;
  const inner = s.slice(1, -1);
  const bytes: number[] = [];
  const push = (c: string) => {
    const enc = Buffer.from(c, "utf8");
    for (const b of enc) bytes.push(b);
  };
  for (let i = 0; i < inner.length; i++) {
    const c = inner[i];
    if (c !== "\\") { push(c); continue; }
    const n = inner[++i];
    if (n === undefined) { push("\\"); break; }
    if (n === "n") bytes.push(10);
    else if (n === "t") bytes.push(9);
    else if (n === "r") bytes.push(13);
    else if (n === "a") bytes.push(7);
    else if (n === "b") bytes.push(8);
    else if (n === "f") bytes.push(12);
    else if (n === "v") bytes.push(11);
    else if (n === "\\" || n === '"') push(n);
    else if (/[0-7]/.test(n)) {
      let oct = n;
      while (oct.length < 3 && i + 1 < inner.length && /[0-7]/.test(inner[i + 1])) oct += inner[++i];
      bytes.push(Number.parseInt(oct, 8) & 0xff);
    } else push(n);
  }
  return Buffer.from(bytes).toString("utf8");
}

/**
 * A diff's lines per file, from a zero-context diff. Robust: `diff --git` resets state, `---`/`+++` are parsed
 * in pairs (`a/` `b/`, `/dev/null`, git C-quoting, `\ No newline at end of file` ignored), `current` is cleared
 * before any `+++`, and added/removed lines are only attributed to a file once its `+++ b/` header was seen.
 * Requires `diff.noprefix=false`, `diff.mnemonicPrefix=false`, `core.quotePath=false` (pinned by `diffText`).
 */
export function changedLines(diff: string): Map<string, { added: { line: number; text: string }[]; removed: string[] }> {
  const files = new Map<string, { added: { line: number; text: string }[]; removed: string[] }>();
  let current: { added: { line: number; text: string }[]; removed: string[] } | undefined;
  let next = 0;
  // Header forms only. `--- a/…` is deliberately NOT treated as a header: a removed source line `-- a/…`
  // produces exactly `--- a/…`, and resetting on it would drop the following added lines. `+++ b/` resets.
  const PLUS_FILE = /^\+\+\+ (?:b\/|"b\/)/;
  const PLUS_NULL = /^\+\+\+ (?:\/dev\/null|"")/;
  for (const line of diff.split("\n")) {
    if (line.startsWith("diff --git ")) { current = undefined; continue; }
    if (PLUS_NULL.test(line)) { current = undefined; continue; }
    if (PLUS_FILE.test(line)) {
      current = undefined;
      const raw = line.slice(4);
      const target = raw[0] === '"' ? unquoteGitName(raw) : raw;
      if (target.startsWith("b/")) {
        const file = target.slice(2);
        current = { added: [], removed: [] };
        files.set(file, current);
      }
      continue;
    }
    if (line === "\\ No newline at end of file") continue;
    const hunk = line.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
    if (hunk) { next = Number(hunk[1]); continue; }
    if (!current) continue;
    if (line.startsWith("+")) current.added.push({ line: next++, text: line.slice(1) });
    else if (line.startsWith("-")) current.removed.push(line.slice(1));
    else if (line.startsWith(" ")) next++;
  }
  return files;
}

/**
 * The scratch folders every shell session may write without asking: the system temp directory, and literal `/tmp`
 * when it is a real directory. On macOS `/tmp` leads to `/private/tmp`, a different folder from `os.tmpdir()`;
 * models reach for it by habit, and it is scratch space no less. `writableIn` judges each root with `realLanding`,
 * so a target spelled `/private/tmp/f` is matched by the `/tmp` root too. Nothing else joins: no `/var/tmp`, no
 * guess at a temp directory a command builds for itself.
 */
export function tempRoots(): string[] {
  const roots = [os.tmpdir()];
  try {
    if (!fs.statSync("/tmp").isDirectory()) return roots;
    const landing = realLanding("/tmp");
    if (!roots.some((root) => realLanding(root) === landing)) roots.push("/tmp");
  } catch {
    // No /tmp on this machine: only the system temp directory is free.
  }
  return roots;
}

/**
 * Whether a path lies inside one of `roots`, judged after links are followed (`realLanding`: a linked install, a
 * link out of a root, and a link whose target is missing are all read at what they stand for), so none of them is
 * inside a root by accident; a path inside `except` never is, even when a root holds it (a workspace kept in the
 * temp directory); and a path with a `forbiddenSegments` segment (an install's `node_modules`, wherever it stands
 * in the tree and whether it exists yet) never is either. `/dev/null` and the standard streams are.
 */
export function writableIn(roots: string[], except: string[] = [], forbiddenSegments: string[] = []): (absolute: string) => boolean {
  const within = (dirs: string[]) => {
    const real = dirs.map(realLanding);
    return (target: string) => real.some((root) => {
      const rel = path.relative(root, target);
      return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
    });
  };
  const inRoots = within(roots);
  const inExcept = within(except);
  return (absolute) => {
    if (absolute === "/dev/null" || absolute === "/dev/stdout" || absolute === "/dev/stderr") return true;
    const target = realLanding(absolute);
    if (forbiddenSegments.some((s) => target.split(path.sep).includes(s))) return false;
    return inRoots(target) && !inExcept(target);
  };
}

/** Whether `target` stands inside `dir`, links followed, by the same rule `writableIn` judges a root by. */
export const liesWithin = (dir: string, target: string): boolean => writableIn([dir])(target);
