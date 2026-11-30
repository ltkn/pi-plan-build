/**
 * Planning: /pb:plan and /pb:approach, the planner's role on every planning turn, the guard that keeps
 * planning from changing the workspace, and pb_lock, which turns the agreed plan into a brief and locked,
 * red acceptance tests, then dispatches the build. Agreeing the plan in the conversation is the approval.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import type { AgentToolResult, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { type Active, type LockedFile, STATE_DIR, appendLog, changeDir, clearActive, humanAuthority, isLiveSession, liveElsewhere, markLiveSession, now, planningAuthority, processAlive, readActive, readLock, sha256, writeActive, writeBrief, writeJson, writeLock } from "./change.ts";
import { type CommandInput, argvCommand, commandText, outcomeOf, runCommand, shellCommand } from "./command.ts";
import { readConfig } from "./config.ts";
import { isTestPath } from "./diff-checks.ts";
import { runTests } from "./gate.ts";
import { packageScript } from "./manifest.ts";
import { capText, safeBlock, safeLine } from "./markdown.ts";
import { KEBAB_NAME } from "./names.ts";
import { PLANNER_SECTION, approachPrompt, planPrompt, plannerSection } from "./prompts.ts";
import { Type } from "./schema.ts";
import { cmd, dispatchAfterRun, hasRole, post, requireRole, sessionOf } from "./session.ts";
import { decodeTestSpec, isTestRunner, renderTestCommand } from "./test-spec.ts";
import { EXECUTION_TOOLS } from "./shell-rules.ts";
import { stackCommands } from "./stack.ts";
import { testsFailed } from "./test-reports.ts";
import { type Located, type Repo, PROJECT, absolutePath, changedFiles, locate, parseShownPath, projectRepo, repoByName, shownPath, siblingRepo, siblingRepos, snapshot, treeId } from "./workspace.ts";

const MAX_TEST_FILES = 12;
const MAX_FIXTURES = 6;
const MAX_FILE_CHARS = 300_000;
const MAX_BRIEF_CHARS = 40_000;
const MAX_RED_ROUNDS = 2;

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
        // already gone or changed meanwhile: next recovery still has the record
      }
    }
    this.done();
  }

  /** pb formatted what it wrote: re-read the files so rollback still recognises them as its own. */
  refresh() {
    this.files = this.files.map((f) => ({ file: f.file, sha256: sha256(fs.readFileSync(f.file)) }));
    this.save();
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
}

/**
 * The read-only git views a planner needs, as fixed argv: no flag or path is taken from the model as text.
 * A file argument goes through parseShownPath and is placed after `--`, so it can never be read as an option.
 */
function gitView(cwd: string, operation: string, count: unknown, path: unknown): { root: string; input: CommandInput } | undefined {
  const at = path === undefined ? undefined : parseShownPath(cwd, path);
  if (path !== undefined && (!at || (typeof path === "string" && path.startsWith("-")))) return undefined;
  const repo = at?.repo ?? projectRepo(cwd);
  const under = at ? ["--", at.rel] : [];
  const n = typeof count === "number" && Number.isInteger(count) && count >= 1 && count <= 50 ? count : 10;
  const argv = (...parts: (string | string[])[]): CommandInput => {
    const words = parts.flatMap((p) => (typeof p === "string" ? [p] : p));
    return argvCommand(words.join(" "), words, { GIT_LITERAL_PATHSPECS: "1" });
  };
  switch (operation) {
    case "status": return { root: repo.root, input: argv("git", "status", "--short") };
    case "log": return { root: repo.root, input: argv("git", "log", "--oneline", "-n", String(n), under) };
    case "diff": return { root: repo.root, input: argv("git", "diff", "--stat", under) };
    case "branch": return { root: repo.root, input: argv("git", "branch", "--show-current") };
    case "remote": return { root: repo.root, input: argv("git", "remote", "-v") };
    default: return undefined;
  }
}

export function registerPlan(pi: ExtensionAPI) {
  pi.registerCommand(cmd("plan"), {
    description: "Plan a change with Pi. The project's files stay untouched; agreeing the plan locks its acceptance tests and starts the build.",
    handler: async (args, ctx) => {
      const what = args.trim();
      if (!what) return ctx.ui.notify(`What do you want to change? /${cmd("plan")} <what>`, "warning");
      if (!ctx.isIdle()) return ctx.ui.notify("Pi is busy: wait for the current turn to finish.", "warning");
      const session = sessionOf(ctx);
      if (!session) return ctx.ui.notify("pb needs a saved session to plan in.", "warning");
      const active = readActive(ctx.cwd);
      if (active && liveElsewhere(active, session)) return ctx.ui.notify(`Another session is working on ${active.name ?? "a plan"} in this project.`, "warning");
      if (active?.name) {
        if (!ctx.hasUI) return ctx.ui.notify(`${active.name} is still active: commit it with /${cmd("commit")} first.`, "warning");
        const ok = await ctx.ui.confirm(`Start a new plan?`, `${active.name} is still active. A new plan leaves its files as they are, and pb stops tracking it.`);
        if (!ok) return;
      }
      const { config, notes } = readConfig(ctx.cwd);
      if (notes.length) ctx.ui.notify(`pb config: ${notes.join("; ")}`, "warning");
      const project = projectRepo(ctx.cwd);
      const planningSnapshot = snapshot(project, "pb: planning begins");
      const planningTrees = Object.fromEntries(siblingRepos(ctx.cwd).flatMap((r) => {
        const tree = treeId(r);
        return tree ? [[r.name, tree]] : [];
      }));
      markLiveSession(session);
      writeActive(ctx.cwd, { planning: session, pid: process.pid, since: now(), ...(planningSnapshot ? { planningSnapshot } : {}), planningTrees, lockRounds: 0 }, humanAuthority(session));
      await applyPlannerModel(pi, ctx, config.planner);
      pi.sendUserMessage(planPrompt(what));
    },
  });

  pi.registerCommand(cmd("approach"), {
    description: "While planning: hear how Pi would approach the change (optional: one idea to expand).",
    handler: async (args, ctx) => {
      if (!hasRole(readActive(ctx.cwd), sessionOf(ctx), "planning")) return ctx.ui.notify(`/${cmd("approach")} works in a planning session: start one with /${cmd("plan")} <what>.`, "warning");
      if (!ctx.isIdle()) return ctx.ui.notify("Pi is busy: wait for the current turn to finish.", "warning");
      pi.sendUserMessage(approachPrompt(args));
    },
  });

  // The planner's role is a system-prompt section on every planning turn, so it holds through a long
  // discussion; Pi patches only a changed section, so the cached prefix survives turn to turn.
  pi.on("before_agent_start", (e, ctx) => {
    const sections = e.systemPromptOptions.sections as Record<string, string>;
    if (hasRole(readActive(ctx.cwd), sessionOf(ctx), "planning")) sections[PLANNER_SECTION] = plannerSection(readConfig(ctx.cwd).config.extra.plan);
    else delete sections[PLANNER_SECTION];
  });

  pi.on("tool_call", (e, ctx) => {
    if (!hasRole(readActive(ctx.cwd), sessionOf(ctx), "planning")) return;
    const ev = e as { toolName: string; input: Record<string, unknown> };
    // Planning has no write channel: not in a workspace repository, not outside it, not in pb's own state.
    if (ev.toolName === "write" || ev.toolName === "edit")
      return { block: true, reason: "Planning changes no file. pb_lock writes the acceptance tests once we agree; everything else is the build's." };
    // A shell string cannot be classified soundly: substitution, assignment, wrappers and scripts are
    // unbounded ways around any rule. Planning has no execution channel at all; pb_explore and pb_try are it.
    if (EXECUTION_TOOLS.has(ev.toolName)) return { block: true, reason: "Planning has no shell: read with read/grep/find/ls, and use pb_explore or pb_try for anything that must run." };
    return undefined;
  });

  pi.registerTool({
    name: "pb_git",
    label: "Read git history and status",
    description: "During planning, inspect git through fixed read-only views: status, log, diff, branch or remote. pb builds the command, so no flag or path can be smuggled in.",
    parameters: Type.Object({
      operation: Type.String({ description: "one of status, log, diff, branch, remote" }),
      count: Type.Optional(Type.Number({ description: "log entries to show, 1 to 50 (default 10)" })),
      path: Type.Optional(Type.String({ description: "a file or folder in the project or a sibling repository" })),
    }),
    async execute(_id, params, signal, _onUpdate, ctx) {
      const active = readActive(ctx.cwd);
      if (!active) throw new Error(`No active plan: start one with /${cmd("plan")} <what>.`);
      requireRole(active, sessionOf(ctx), "planning");
      const view = gitView(ctx.cwd, params.operation, params.count, params.path);
      if (!view) throw new Error("pb_git: operation must be status, log, diff, branch or remote, and path must be inside a repository of this workspace.");
      const r = await runCommand(view.input, view.root, { timeoutSec: readConfig(ctx.cwd).config.commandTimeoutSec, signal });
      if (r.timedOut || r.aborted) throw new Error(`pb_git ${outcomeOf(r)}.`);
      const body = `\`${commandText(view.input)}\` ${outcomeOf(r)}\n${capText(r.output || "(no output)", 8000)}`;
      return { content: [{ type: "text", text: body }], details: undefined } as AgentToolResult<undefined>;
    },
  });

  pi.registerTool({
    name: "pb_lock",
    label: "Lock the plan",
    description: "Once the human agrees with the plan: lock it as a brief and red acceptance tests, then pb starts the build. Follow the lock rules of the planning instructions.",
    parameters: Type.Object({
      name: Type.String({ description: "the change's name: lowercase letters, digits and hyphens" }),
      title: Type.String({ description: "one line" }),
      brief: Type.String({ description: "markdown: ## Goal, ## Decisions, ## Out of scope, ## Not covered by tests, ## Pointers, ## Facts" }),
      tests: Type.Array(Type.Object({ path: Type.String({ description: "a new test file: from the project root, or ../<repo>/<path>" }), content: Type.String() })),
      commands: Type.Array(Type.Object({ repo: Type.String({ description: '"." for the project, ../<name> for a sibling' }), runner: Type.String({ description: "a runner from the lock rules: node, node-test, npx-vitest, npx-jest, npx-tsc, npm-test, pytest, go-test, cargo-test, mvn-test, gradle-test" }), files: Type.Array(Type.String({ description: "repository-relative paths of the test files to run" })) })),
      fixtures: Type.Optional(Type.Array(Type.Object({ source: Type.String(), copies: Type.Array(Type.String()), content: Type.String() }))),
      repos: Type.Optional(Type.Array(Type.String({ description: "../<name>" }))),
    }),
    async execute(_id, params, signal, _onUpdate, ctx) {
      const session = sessionOf(ctx);
      const active = readActive(ctx.cwd);
      if (!active) throw new Error(`No active plan: start one with /${cmd("plan")} <what>.`);
      requireRole(active, session, "planning");
      if (active.name && readLock(ctx.cwd, active.name)) throw new Error(`${active.name} is already locked: it is the build's now.`);
      const { config } = readConfig(ctx.cwd);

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
        if (!content || content.length > MAX_FILE_CHARS) return void problems.push(`${what} ${s}: content must be 1 to ${MAX_FILE_CHARS} characters`);
        return { at, shown: s, content };
      };
      if (!params.tests.length || params.tests.length > MAX_TEST_FILES) problems.push(`tests: 1 to ${MAX_TEST_FILES} files`);
      const tests = params.tests.slice(0, MAX_TEST_FILES).flatMap((t) => {
        const f = parseNew(t.path, "test", t.content);
        if (f && !isTestPath(f.at.rel)) return void problems.push(`test ${f.shown}: name it as the project's test runner finds tests (e.g. *.test.ts, *Test.java, test_*.py)`), [];
        return f ? [f] : [];
      });
      if ((params.fixtures ?? []).length > MAX_FIXTURES) problems.push(`fixtures: at most ${MAX_FIXTURES}`);
      const fixtures = (params.fixtures ?? []).slice(0, MAX_FIXTURES).flatMap((x) => {
        if (!x.copies.length || x.copies.length > 4) return void problems.push(`fixture ${safeLine(x.source)}: 1 to 4 copies`), [];
        const source = parseNew(x.source, "fixture", x.content);
        const copies = x.copies.map((c) => parseNew(c, "fixture copy", x.content));
        return source && copies.every(Boolean) ? [{ source, copies: copies as LockFile[] }] : [];
      });
      const named = (params.repos ?? []).map((r) => {
        const repo = siblingRepo(ctx.cwd, r);
        if (!repo) problems.push(`repos "${safeLine(r).slice(0, 60)}": not a git repository beside the project (../<name>)`);
        return repo;
      });
      const testRepos = new Set(tests.map((t) => t.at.repo.name));
      const commands = params.commands.map((c) => {
        const spec = { runner: c.runner.trim(), files: c.files.map((f) => f.trim()) };
        return { repo: c.repo.trim(), spec, rendered: isTestRunner(spec.runner) ? renderTestCommand(spec) : undefined };
      });
      for (const c of commands) {
        if (!testRepos.has(c.repo)) problems.push(`command for "${safeLine(c.repo).slice(0, 60)}": no acceptance test is in that repository`);
        if (!isTestRunner(c.spec.runner)) problems.push(`command for ${c.repo}: unknown runner "${safeLine(c.spec.runner).slice(0, 60)}"; pb builds the command itself from a known runner and test files`);
        else if (!c.rendered) problems.push(`command for ${c.repo}: files must be repository-relative paths (no flags, absolute paths or parent directories)`);
        // Only a command that executes the locked file itself can prove it ran. Framework runners take the
        // path as a filter and let project config deselect it; their reports are written by test code.
        if (c.spec.runner !== "node")
          problems.push(`command for ${c.repo}: ${c.spec.runner} cannot prove the locked test ran; acceptance tests must be runnable directly with \`node <file>\``);
      }
      for (const r of testRepos) {
        const n = commands.filter((c) => c.repo === r).length;
        if (n !== 1) problems.push(`commands: ${r === PROJECT ? "the project" : r} needs exactly one command for its acceptance tests (has ${n})`);
      }
      for (const r of testRepos) {
        const c = commands.find((x) => x.repo === r)!;
        const suite = new Set(["npx-tsc", "npm-test", "cargo-test", "mvn-test", "gradle-test"]);
        if (suite.has(c.spec.runner)) continue;
        const missing = tests.filter((t) => t.at.repo.name === r && !c.spec.files.includes(t.at.rel)).map((t) => t.shown);
        if (missing.length) problems.push(`command for ${r}: does not run the locked test${missing.length > 1 ? "s" : ""} ${missing.join(", ")}`);
      }
      if (problems.length) throw new Error(`Not locked:\n${problems.map((p) => `- ${p}`).join("\n")}`);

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

        const passing: string[] = [];
        for (const c of commands) {
          const repo = repos.get(c.repo)!;
          const r = await runTests(argvCommand(c.rendered!.command, c.rendered!.argv), repo, config.gateTimeoutSec, signal);
          if (r.result.timedOut || r.result.aborted) throw new Error(`Not locked: \`${c.rendered!.command}\` ${r.result.timedOut ? "timed out" : "was stopped"}, which proves nothing about the tests. Make it run quickly, then call pb_lock again.`);
          // Only a fully green command proves the acceptance tests already pass. A red run's other passing
          // tests say nothing about them, and a failure's name is never a passing test.
          if (!testsFailed(r.result, r.failures)) passing.push(`all of \`${c.rendered!.command}\``);
        }
        const rounds = (active.lockRounds ?? 0) + (passing.length ? 1 : 0);
        if (passing.length && rounds <= MAX_RED_ROUNDS) {
          writeActive(ctx.cwd, { ...active, lockRounds: rounds }, planningAuthority(active, session));
          throw new Error(`Not locked: these tests already pass, so they don't test the change: ${passing.join(", ")}. Rewrite them to fail for the behaviour that is missing, or drop them, then call pb_lock again (round ${rounds} of ${MAX_RED_ROUNDS}).`);
        }

        if (config.lock === "confirm" && ctx.hasUI) {
          const LOCK = "Lock and build";
          const BACK = "Back to planning";
          const choice = await ctx.ui.select(`Lock ${name}? ${tests.length} acceptance test file${tests.length === 1 ? "" : "s"}: ${tests.map((t) => t.shown).join(", ")}${passing.length ? ` (still passing: ${passing.join(", ")})` : ""}`, [LOCK, BACK, "Stop"]);
          if (choice === BACK) throw new Error("Not locked: the human wants to keep planning. Ask what they want changed.");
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
        const others = siblingRepos(ctx.cwd).flatMap((r) => {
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
          tests: tests.map(hash),
          fixtures: fixtures.map((x) => ({ source: x.source.shown, copies: x.copies.map((c) => c.shown) })),
          fixtureFiles: fixtures.flatMap((x) => [x.source, ...x.copies]).map(hash),
          commands: commands.map((c) => ({ repo: c.repo, ...decodeTestSpec(c.spec)!, argv: c.rendered!.argv, command: c.rendered!.command })),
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
            `**pb · locked ${tests.length} test file${tests.length === 1 ? "" : "s"}** for ${name}: ${tests.map((t) => t.shown).join(", ")}.`,
            ...(passing.length ? [`Still passing after ${MAX_RED_ROUNDS} rewrites, locked anyway (the review is told): ${passing.join(", ")}.`] : []),
            ...(changedWhilePlanning.length ? [`Changed while planning, not part of the change: ${changedWhilePlanning.join(", ")}.`] : []),
            "The build starts in a fresh session.",
          ].join("\n"),
        );
        if (session) dispatchAfterRun(session, `/${cmd("build")} ${name}`);
        return { content: [{ type: "text", text: "Locked. pb starts the build in a fresh session: stop here." }], details: undefined, terminate: true };
      } catch (e) {
        written.rollback();
        throw e;
      }
    },
  });
}
