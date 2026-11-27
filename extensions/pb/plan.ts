/**
 * Planning: /pb:plan and /pb:approach, the planner's role on every planning turn, the guard that keeps
 * planning from changing the workspace, and pb_lock, which turns the agreed plan into a brief and locked,
 * red acceptance tests, then dispatches the build. Agreeing the plan in the conversation is the approval.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { type Active, type LockedFile, STATE_DIR, appendLog, changeDir, clearActive, liveElsewhere, now, readActive, readLock, sha256, writeActive, writeBrief, writeLock } from "./change.ts";
import { runCommand } from "./command.ts";
import { readConfig } from "./config.ts";
import { isTestPath } from "./diff-checks.ts";
import { runTests } from "./gate.ts";
import { safeBlock, safeLine } from "./markdown.ts";
import { KEBAB_NAME } from "./names.ts";
import { PLANNER_SECTION, approachPrompt, planPrompt, plannerSection } from "./prompts.ts";
import { Type } from "./schema.ts";
import { cmd, dispatchAfterRun, post, roleOf, sessionOf } from "./session.ts";
import { remoteWriteRefusal, suspiciousCommand } from "./shell-rules.ts";
import { stackCommands } from "./stack.ts";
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
class Written {
  private files: { file: string; sha256: string }[] = [];
  private dirs: string[] = [];
  private readonly record: string;

  constructor(record: string) {
    this.record = record;
  }

  write(file: string, content: string) {
    const created = fs.mkdirSync(path.dirname(file), { recursive: true });
    if (created) this.dirs.push(created);
    this.files.push({ file, sha256: sha256(content) });
    this.save();
    fs.writeFileSync(file, content, { flag: "wx" });
  }

  rollback() {
    for (const f of this.files) fs.rmSync(f.file, { force: true });
    for (const d of this.dirs.reverse()) fs.rmSync(d, { recursive: true, force: true });
    this.done();
  }

  /** The lock went through: the files are the change's now. */
  done() {
    this.files = [];
    this.dirs = [];
    fs.rmSync(this.record, { force: true });
  }

  private save() {
    fs.mkdirSync(path.dirname(this.record), { recursive: true });
    fs.writeFileSync(this.record, JSON.stringify({ files: this.files, dirs: this.dirs }));
  }
}

const pendingLockRecord = (cwd: string) => path.join(cwd, STATE_DIR, "lock-pending.json");

/** At session start: files an interrupted lock wrote are removed, those changed since left alone and named. */
export function recoverPendingLock(cwd: string): string | undefined {
  const record = pendingLockRecord(cwd);
  if (!fs.existsSync(record)) return undefined;
  let data: { files?: { file?: unknown; sha256?: unknown }[]; dirs?: unknown[] };
  try {
    data = JSON.parse(fs.readFileSync(record, "utf8"));
  } catch {
    data = {};
  }
  fs.rmSync(record, { force: true });
  const kept: string[] = [];
  let removed = 0;
  for (const f of data.files ?? []) {
    if (typeof f.file !== "string" || typeof f.sha256 !== "string" || !locate(cwd, f.file)) continue;
    let content: Buffer;
    try {
      content = fs.readFileSync(f.file);
    } catch {
      continue;
    }
    if (sha256(content) !== f.sha256) {
      kept.push(f.file);
      continue;
    }
    fs.rmSync(f.file);
    removed++;
  }
  for (const d of [...(data.dirs ?? [])].reverse()) {
    if (typeof d !== "string" || !locate(cwd, d)) continue;
    try {
      fs.rmdirSync(d);
    } catch {
      // not empty, or gone: left as it is
    }
  }
  if (!removed && !kept.length) return undefined;
  return `pb removed ${removed} file${removed === 1 ? "" : "s"} a lock wrote before Pi stopped${kept.length ? `; changed since, so left alone: ${kept.join(", ")}` : ""}.`;
}

interface LockFile {
  at: Located;
  shown: string;
  content: string;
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
      if (active && liveElsewhere(active, session)) return ctx.ui.notify(`Another Pi process is working on ${active.name ?? "a plan"} in this project.`, "warning");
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
      writeActive(ctx.cwd, { planning: session, pid: process.pid, since: now(), ...(planningSnapshot ? { planningSnapshot } : {}), planningTrees, lockRounds: 0 });
      await applyPlannerModel(pi, ctx, config.planner);
      pi.sendUserMessage(planPrompt(what));
    },
  });

  pi.registerCommand(cmd("approach"), {
    description: "While planning: hear how Pi would approach the change (optional: one idea to expand).",
    handler: async (args, ctx) => {
      if (roleOf(readActive(ctx.cwd), sessionOf(ctx)) !== "planning") return ctx.ui.notify(`/${cmd("approach")} works in a planning session: start one with /${cmd("plan")} <what>.`, "warning");
      if (!ctx.isIdle()) return ctx.ui.notify("Pi is busy: wait for the current turn to finish.", "warning");
      pi.sendUserMessage(approachPrompt(args));
    },
  });

  // The planner's role is a system-prompt section on every planning turn, so it holds through a long
  // discussion; Pi patches only a changed section, so the cached prefix survives turn to turn.
  pi.on("before_agent_start", (e, ctx) => {
    const sections = e.systemPromptOptions.sections as Record<string, string>;
    if (roleOf(readActive(ctx.cwd), sessionOf(ctx)) === "planning") sections[PLANNER_SECTION] = plannerSection(readConfig(ctx.cwd).config.extra.plan);
    else delete sections[PLANNER_SECTION];
  });

  pi.on("tool_call", (e, ctx) => {
    if (roleOf(readActive(ctx.cwd), sessionOf(ctx)) !== "planning") return;
    const ev = e as { toolName: string; input: Record<string, unknown> };
    if (ev.toolName === "write" || ev.toolName === "edit") {
      const target = typeof ev.input.path === "string" ? ev.input.path : "";
      if (locate(ctx.cwd, target)) return { block: true, reason: "Planning changes no file in the project or the repositories beside it. pb_lock writes the acceptance tests once we agree; everything else is the build's." };
    }
    if (ev.toolName === "bash") {
      const refused = remoteWriteRefusal(String(ev.input.command ?? ""));
      if (refused) return { block: true, reason: `Planning changes nothing outside this machine either: this command looks like ${refused}. Read-only commands are fine.` };
    }
    return undefined;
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
      commands: Type.Array(Type.Object({ repo: Type.String({ description: '"." for the project, ../<name> for a sibling' }), command: Type.String({ description: "runs exactly that repository's acceptance test files" }) })),
      fixtures: Type.Optional(Type.Array(Type.Object({ source: Type.String(), copies: Type.Array(Type.String()), content: Type.String() }))),
      repos: Type.Optional(Type.Array(Type.String({ description: "../<name>" }))),
    }),
    async execute(_id, params, signal, _onUpdate, ctx) {
      const session = sessionOf(ctx);
      const active = readActive(ctx.cwd);
      if (!active || roleOf(active, session) !== "planning") throw new Error(`pb_lock locks a plan from its planning session (/${cmd("plan")}).`);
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
      const commands = params.commands.map((c) => ({ repo: c.repo.trim(), command: c.command.trim() }));
      for (const c of commands) {
        if (!testRepos.has(c.repo)) problems.push(`command for "${safeLine(c.repo).slice(0, 60)}": no acceptance test is in that repository`);
        if (!c.command || c.command.length > 2000 || /[\u0000-\u001F]/.test(c.command)) problems.push(`command for ${c.repo}: one line of at most 2000 characters`);
      }
      for (const r of testRepos) {
        const n = commands.filter((c) => c.repo === r).length;
        if (n !== 1) problems.push(`commands: ${r === PROJECT ? "the project" : r} needs exactly one command for its acceptance tests (has ${n})`);
      }
      if (problems.length) throw new Error(`Not locked:\n${problems.map((p) => `- ${p}`).join("\n")}`);

      const suspicious = commands.filter((c) => suspiciousCommand(c.command));
      if (suspicious.length) {
        const list = suspicious.map((c) => `\`${c.command}\``).join(", ");
        if (!ctx.hasUI) throw new Error(`Not locked: ${list} chains shells or reaches the network, and nobody is here to approve running it. Rewrite it as one plain command.`);
        const ok = await ctx.ui.confirm("Run these test commands?", `The planner's test commands chain shells or reach the network:\n${suspicious.map((c) => `${c.repo}: ${c.command}`).join("\n")}\n\npb runs them on your machine to see the tests fail.`);
        if (!ok) throw new Error(`Not locked: the human declined to run ${list}. Rewrite it as one plain command.`);
      }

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

      const written = new Written(pendingLockRecord(ctx.cwd));
      try {
        for (const x of fixtures) for (const f of [x.source, ...x.copies]) written.write(absolutePath(f.at), f.content);
        for (const t of tests) written.write(absolutePath(t.at), t.content);
        for (const repo of new Set(tests.map((t) => t.at.repo))) {
          const mine = tests.filter((t) => t.at.repo === repo).map((t) => t.at.rel);
          for (const command of stackCommands(repo.root, repo.name, config).formatFor(mine)) await runCommand(command, repo.root, { timeoutSec: config.gateTimeoutSec, signal });
        }

        const passing: string[] = [];
        for (const c of commands) {
          const repo = repos.get(c.repo)!;
          const r = await runTests(c.command, repo, config.gateTimeoutSec, signal);
          if (r.result.timedOut || r.result.aborted) throw new Error(`Not locked: \`${c.command}\` ${r.result.timedOut ? "timed out" : "was stopped"}, which proves nothing about the tests. Make it run quickly, then call pb_lock again.`);
          if (r.result.ok) passing.push(`all of \`${c.command}\``);
          else passing.push(...(r.passed ?? []));
        }
        const rounds = (active.lockRounds ?? 0) + (passing.length ? 1 : 0);
        if (passing.length && rounds <= MAX_RED_ROUNDS) {
          writeActive(ctx.cwd, { ...active, lockRounds: rounds });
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
        writeBrief(ctx.cwd, name, `# ${title}\n\n${brief}\n`);
        writeLock(ctx.cwd, {
          name,
          title,
          lockedAt: now(),
          tests: tests.map(hash),
          fixtures: fixtures.map((x) => ({ source: x.source.shown, copies: x.copies.map((c) => c.shown) })),
          fixtureFiles: fixtures.flatMap((x) => [x.source, ...x.copies]).map(hash),
          commands,
          repos: bases,
          others,
          changedWhilePlanning,
          passingAtLock: passing,
          requests: [],
        });
        const next: Active = { ...active, name, lockRounds: 0 };
        writeActive(ctx.cwd, next);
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
