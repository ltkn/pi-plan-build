/**
 * Building: /pb:build starts a fresh session from the brief and the locked tests (and, for one more fix pass,
 * the findings still open); the build session's guards (locked files, pb's state, whole-file rewrites, a sibling
 * joining the change, shell limits); pb_done, which runs the gate and then whichever review the change is owed;
 * pb_lock_change; and the compaction summary pb writes itself.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentToolResult, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { askEditor, askSelect } from "./ask.ts";
import { type Active, type Finding, type Lock, type LockChangeRequest, type ReviewState, TEXT_LIMITS, appendLog, buildAuthority, changeDir, humanAuthority, liveElsewhere, markLiveSession, now, readActive, readGate, readLock, readReview, sha256, writeActive, writeGate, writeLock, writeReview } from "./change.ts";
import { type Config, readConfig } from "./config.ts";
import { type GateResult, changedCommandInputs, gateJudgesTree, gatePaused, gateProgress, gateReport, gotFurther, humanOnly, runGate } from "./gate.ts";
import { progressOrWhere, refreshWhere } from "./footer.ts";
import { capText, safeBlock, safeLine } from "./markdown.ts";
import { type BuildStage, builderPrompt, compactionSummary, findingsTask, lockNowPrompt } from "./prompts.ts";
import { finalReport, findingsForBuilder, hasJudgedBaseline, openBlocking, reviewJudged, sentOpen, silenceOf, verdictOf } from "./report.ts";
import { mergeFollowUp, runReviewer } from "./review.ts";
import { Type } from "./schema.ts";
import { activeChange, changeRepos, cmd, hasRole, post, requestLock, requireRole, sessionOf, workspaceSiblings } from "./session.ts";
import { nativeRunLine } from "./locked-tests.ts";
import { mechanicallyWeakens, runReferee } from "./referee.ts";
import { cacheDirs, workingSandbox } from "./sandbox.ts";
import { type Risk, type Sandbox, Decisions, EXECUTION_TOOLS, commandCap, commandRisk, hasHiddenControl, outsideRisk, sandboxCommand } from "./shell-rules.ts";
import { stackCommands } from "./stack.ts";
import { lockedTestCommand } from "./test-spec.ts";
import { absolutePath, changedFiles, commitOfTree, liesWithin, locate, modelPath, parseShownPath, projectRepo, realLanding, relOfShown, repoByName, repoOfShown, resolveToolPath, shownPath, snapshot, tempRoots, textDiff, treeId, treesUnchanged, writableIn } from "./workspace.ts";

/** Above this many lines, an existing file is edited, never rewritten whole: a rewrite costs minutes of decode and can drop what it didn't mean to touch. */
const REWRITE_LINE_LIMIT = 200;

/**
 * The build's scratch space, named in its prompt and freed in its guard by one answer: the temp directories, unless
 * a repository of the workspace lives inside one of them. There "somewhere in temp" reaches beside and above the
 * change, so the guard frees nothing outside the change and the prompt names no directory it would then ask about.
 */
function scratchDir(cwd: string): string | undefined {
  const roots = tempRoots();
  return [projectRepo(cwd), ...workspaceSiblings(cwd)].some((r) => roots.some((root) => liesWithin(root, r.root))) ? undefined : os.tmpdir();
}
/**
 * Where the build may write without asking — the change's repositories, and the scratch space — and what it never
 * may without the human, even inside them: another repository of the workspace, pb's state, every locked file. The
 * file tools, the shell's text rules, the sandbox and the prompt all read this one answer.
 */
function buildBounds(cwd: string, lock: Lock): { roots: string[]; forbidden: string[] } {
  const inChange = new Set(lock.repos.map((r) => r.name));
  const workspace = [projectRepo(cwd), ...workspaceSiblings(cwd)];
  const forbidden = [
    ...workspace.filter((r) => !inChange.has(r.name)).map((r) => r.root),
    ...workspace.map((r) => path.join(r.root, ".pi")),
    ...[...lockedPaths(lock)].flatMap((shown) => {
      const at = parseShownPath(cwd, shown);
      return at ? [absolutePath(at)] : [];
    }),
  ];
  // The builder's scratch space, or nothing when the change lives inside the temp directory (scratchDir).
  const roots = [...lock.repos.flatMap((r) => repoByName(cwd, r.name)?.root ?? []), ...(scratchDir(cwd) ? tempRoots() : [])];
  return { roots, forbidden };
}

/**
 * The OS boundary around the build's shell, or undefined where the machine has none: the build's own bounds, plus
 * build tools' caches, and never a repository's git metadata, where a planted hook would run on the human's next
 * commit, outside any sandbox.
 */
function buildSandbox(cwd: string, lock: Lock): Sandbox | undefined {
  const { roots, forbidden } = buildBounds(cwd, lock);
  const repos = [projectRepo(cwd), ...workspaceSiblings(cwd)];
  return workingSandbox([...roots, ...cacheDirs()], [...forbidden, ...repos.map((r) => path.join(r.root, ".git"))]);
}

/** The longest direction `/pb:build` passes to the builder; past it the human is asked to shorten it, never cut. */
const MAX_DIRECTION_CHARS = 20_000;
const GREENS_KEPT = 20;
const RUN_IT = "Run it";
const REFUSE_IT = "Refuse";

export const text = (t: string, terminate = false): AgentToolResult<undefined> => ({ content: [{ type: "text", text: t }], details: undefined, ...(terminate ? { terminate: true } : {}) });

const lockedPaths = (lock: Lock) => new Set([...lock.tests, ...lock.fixtureFiles].map((f) => f.path));

const lineCount = (file: string): number => {
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile()) return 0;
    return fs.readFileSync(file, "utf8").split("\n").length;
  } catch {
    return 0;
  }
};

/** How the builder runs each native locked test alone, with its repository's own test command's wrapper. */
function nativeRuns(cwd: string, lock: Lock): Record<string, string> {
  const { config } = readConfig(cwd);
  return Object.fromEntries(lock.tests.flatMap((t) => {
    const repo = t.native ? repoByName(cwd, repoOfShown(t.path)) : undefined;
    return repo && t.native ? [[t.path, nativeRunLine(relOfShown(t.path), t.native, stackCommands(repo.root, repo.name, config).test ?? "")]] : [];
  }));
}

/** The change's own commands, which get the gate's time limit when the builder runs them itself. */
function gateCommands(cwd: string, lock: Lock): string[] {
  const { config } = readConfig(cwd);
  // A native locked test runs inside the project's own test command, which is listed below with the others.
  const out = lock.tests.filter((t) => !t.native).flatMap((t) => lockedTestCommand(relOfShown(t.path))?.command ?? []);
  for (const r of lock.repos) {
    const repo = repoByName(cwd, r.name);
    if (!repo) continue;
    const s = stackCommands(repo.root, repo.name, config);
    out.push(...[s.build, s.test, s.lint].filter((c): c is string => !!c));
  }
  return out;
}

/**
 * The human's /pb:build during planning: planning is over. The planner is asked to lock, and only now may it
 * (`requestLock`); the confirmed lock then dispatches this same command, flags and direction kept, to build.
 */
function askToLock(pi: ExtensionAPI, ctx: ExtensionContext, active: Active, here: boolean, said: string[]) {
  const session = sessionOf(ctx);
  if (!hasRole(active, session, "planning")) {
    if (liveElsewhere(active, session)) return ctx.ui.notify(`The plan is in another session: type /${cmd("build")} there.`, "warning");
    return ctx.ui.notify(`The plan was made in another session: /${cmd("plan")} here takes it over, then /${cmd("build")} locks it.`, "warning");
  }
  if (!ctx.isIdle()) return ctx.ui.notify("Pi is busy: wait for the current turn to finish.", "warning");
  const direction = safeLine(said.join(" ")) || undefined;
  if (direction && direction.length > MAX_DIRECTION_CHARS)
    return ctx.ui.notify(`Your direction is ${direction.length} characters; pb takes up to ${MAX_DIRECTION_CHARS}. Shorten it, or point the builder at a file that holds the rest.`, "warning");
  requestLock(session!, [`/${cmd("build")}`, ...(here ? ["--here"] : []), ...(direction ? [direction] : [])].join(" "));
  pi.sendUserMessage(lockNowPrompt(direction));
}

/** The build's state, for the session that owns it; anything else is refused. */
function ownBuild(ctx: ExtensionContext) {
  const change = activeChange(ctx.cwd);
  if (!change) throw new Error("No active change: start one with /pb:plan and /pb:build.");
  requireRole(change.active, sessionOf(ctx), "build");
  return change;
}

export function registerBuild(pi: ExtensionAPI) {
  pi.registerCommand(cmd("build"), {
    description: "While planning: lock the plan and build it. Then: build the locked change in a fresh session (--here: in this one); resumes a paused build, or sends the open findings to the builder again with your direction after it.",
    handler: async (args, ctx) => {
      const words = args.trim().split(/\s+/).filter(Boolean);
      const here = words.includes("--here");
      const said = words.filter((w) => w !== "--here");
      const active = readActive(ctx.cwd);
      if (active && !active.name && active.planning) return askToLock(pi, ctx, active, here, said);
      if (!active?.name) return ctx.ui.notify(`Nothing is locked to build. Plan it first: /${cmd("plan")} <what>.`, "warning");
      const lock = readLock(ctx.cwd, active.name);
      if (!lock) return ctx.ui.notify(`${active.name}'s lock is missing or broken (.pi/pb/changes/${active.name}/lock.json).`, "error");
      // Everything the human typed after the flags directs this pass; `pb_lock` dispatches `/pb:build <name>`,
      // so a leading word that is the change's own name is the name, not a direction.
      const direction = safeLine(said.slice(said[0] === active.name ? 1 : 0).join(" ")) || undefined;
      // The human's own words are never cut: one longer than the builder's prompt should carry is refused, whole.
      if (direction && direction.length > MAX_DIRECTION_CHARS)
        return ctx.ui.notify(`Your direction is ${direction.length} characters; pb takes up to ${MAX_DIRECTION_CHARS}. Shorten it, or point the builder at a file that holds the rest.`, "warning");
      const session = sessionOf(ctx);
      if (liveElsewhere(active, session)) return ctx.ui.notify(`${active.name} is being worked on in another session.`, "warning");
      if (here && !session) return ctx.ui.notify("pb needs a saved session to build in this one.", "warning");
      if (!ctx.isIdle()) return ctx.ui.notify("Pi is busy: wait for the current turn to finish.", "warning");
      const { config } = readConfig(ctx.cwd);
      const gate = readGate(ctx.cwd, active.name);
      // A resumed build starts its attempts afresh: the human has looked at why it paused. Its direction stands
      // until the next one, so a compaction can still hand the builder the human's own words.
      const { best: _staleBest, ...kept } = gate;
      writeGate(ctx.cwd, active.name, { ...kept, attempts: 0, reds: 0, ...(direction ? { direction } : {}) }, humanAuthority(session));
      const brief = activeChange(ctx.cwd)?.brief ?? "";
      // The findings are part of the first message, not something the builder has to remember: a fix pass often
      // runs in a session that never saw the one that earned them.
      const review = readReview(ctx.cwd, active.name);
      const open = hasJudgedBaseline(review) ? findingsForBuilder(review.findings, lock) : { items: [], rest: 0 };
      // This pass is now the one that was sent these findings: the follow-up review, the compaction summary and
      // the report all read that fact back from the review, so it is written here rather than recomputed.
      // The human acted, so pb's own passes count afresh from here.
      if (hasJudgedBaseline(review) && open.items.length && ((review.sent ?? []).join() !== open.items.map((f) => f.id).join() || review.autoPasses))
        writeReview(ctx.cwd, active.name, { ...review, sent: open.items.map((f) => f.id), autoPasses: 0 }, humanAuthority(session));
      const prompt = builderPrompt({
        lock,
        brief,
        runs: nativeRuns(ctx.cwd, lock),
        temp: scratchDir(ctx.cwd),
        sandboxed: buildSandbox(ctx.cwd, lock) !== undefined,
        lastGate: gate.last && !gate.last.ok ? gateReport(gate.last) : undefined,
        findings: open.items,
        rest: open.rest,
        ...(direction ? { direction } : {}),
        extra: config.extra.build,
      });
      if (here) {
        markLiveSession(session);
        writeActive(ctx.cwd, { ...active, build: session, pid: process.pid }, humanAuthority(session));
        pi.sendUserMessage(prompt);
        return;
      }
      const result = await ctx.newSession({
        ...(session ? { parentSession: session } : {}),
        withSession: async (next) => {
          const current = readActive(next.cwd);
          if (current?.name !== lock.name) return;
          const buildSession = sessionOf(next);
          if (!buildSession) {
            ctx.ui.notify("pb needs a saved session to own the build.", "warning");
            return;
          }
          markLiveSession(buildSession);
          writeActive(next.cwd, { ...current, build: buildSession, pid: process.pid }, humanAuthority(buildSession));
          // Its own footer, from the state written here: the session start drew it a moment before this session
          // owned the change, so it said another session held it.
          refreshWhere(next);
          await next.sendUserMessage(prompt);
        },
      });
      if (result.cancelled) ctx.ui.notify("The build session was not started.", "warning");
    },
  });

  const decisions = new Decisions();
  pi.on("tool_call", async (e, ctx) => {
    const active = readActive(ctx.cwd);
    if (!active?.name || !hasRole(active, sessionOf(ctx), "build")) return undefined;
    const lock = readLock(ctx.cwd, active.name);
    if (!lock) return undefined;
    const ev = e as { toolName: string; input: Record<string, unknown> };
    const { roots, forbidden } = buildBounds(ctx.cwd, lock);
    // One predicate for the file tools and the shell both: where they disagree is where a write slips through.
    const writable = writableIn(roots, forbidden);
    // One answer per reason and target for this session; a dialog nobody answered is asked again, and with no UI
    // to ask there is no answer, so the human did not approve it.
    const decide = (risk: Risk, key: string, dialog: string) =>
      ctx.hasUI ? decisions.decide(`${sessionOf(ctx) ?? ""}\0${lock.name}`, risk, key, () => askSelect(ctx, { title: dialog, options: [RUN_IT, REFUSE_IT], body: `wants to run a command: ${risk.reason}`, change: lock.name })) : undefined;
    const notApproved = (risk: Risk) => ({ block: true, reason: `The human did not approve ${risk.reason}. Don't look for another way: name what you would run and why when you call pb_done.` });

    if (ev.toolName === "write" || ev.toolName === "edit") {
      // Pi resolves the path it writes its own way: a leading `@` dropped, `~` opened, a `file://` URL read as a
      // path. Guarding the text the model wrote would guard a path no tool ever writes.
      const target = resolveToolPath(ctx.cwd, typeof ev.input.path === "string" ? ev.input.path : "");
      // Where the bytes land, links followed: a link inside the change can stand for a file outside it, and a link
      // whose target is missing still stands for that target. The human is shown the file, never the name standing for it.
      const lands = realLanding(target);
      const at = locate(ctx.cwd, target);
      if (!at) {
        // Beside every repository of the workspace: only what the shell may write anyway — the temp directory —
        // is free, and anything else is the human's to approve, as an outside command is.
        if (writable(lands)) return undefined;
        const risk = outsideRisk(lands === target ? target : `${target}, a link standing for ${lands}`);
        if ((await decide(risk, lands, `The build of ${lock.name} wants to make ${risk.reason}:\n\n${JSON.stringify(`${ev.toolName} ${lands}`)}`)) !== RUN_IT) return notApproved(risk);
        return undefined;
      }
      if (at.rel === ".pi" || at.rel.startsWith(".pi/")) return { block: true, reason: "pb's state is pb's: the build never edits .pi/." };
      const shown = shownPath(at.repo.name, at.rel);
      if (lockedPaths(lock).has(shown)) return { block: true, reason: `${shown} is locked: it is part of the agreed contract. If it is wrong, call pb_lock_change (the human decides) and carry on with the rest.` };
      if (ev.toolName === "write" && lineCount(absolutePath(at)) > REWRITE_LINE_LIMIT)
        return { block: true, reason: `${shown} has more than ${REWRITE_LINE_LIMIT} lines: change it with edit instead of rewriting it whole.` };
      if (!lock.repos.some((r) => r.name === at.repo.name))
        // A change's repositories are fixed at lock time: the gate measures every workspace repository, so a
        // builder must never be able to widen what the human agreed to by starting to edit a new one.
        return { block: true, reason: `${at.repo.name} is not part of ${lock.name}. The human must add it at lock time; pb does not widen a change silently.` };
      return undefined;
    }
    if (EXECUTION_TOOLS.has(ev.toolName)) {
      const { config } = readConfig(ctx.cwd);
      const command = String(ev.input.command ?? "");
      // The builder's shell is its own to use inside the change. Where the machine has an OS sandbox, the kernel
      // keeps its writes inside the change and off the contract, and only what no sandbox contains (a remote write,
      // the user's logins, privileges) is put to the human; without one, a write the text says lands outside is
      // asked about too. Refused with nobody to ask; a command the human approved runs outside the sandbox.
      const sandbox = buildSandbox(ctx.cwd, lock);
      const risk = commandRisk(command, { cwd: ctx.cwd, writable: sandbox ? "sandboxed" : writable, installs: false, credentials: false, env: process.env });
      if (risk) {
        if ((await decide(risk, command, `The build of ${lock.name} wants to run ${risk.reason}:\n\n${JSON.stringify(command)}`)) !== RUN_IT) return notApproved(risk);
      } else if (sandbox) ev.input.command = sandboxCommand(command, sandbox);
      const cap = commandCap({ command, asked: ev.input.timeout as number | undefined, shellSec: config.commandTimeoutSec, gateSec: config.gateTimeoutSec, gateCommands: gateCommands(ctx.cwd, lock) });
      if (cap !== undefined) ev.input.timeout = cap;
    }
    return undefined;
  });

  pi.registerTool({
    name: "pb_lock_change",
    label: "Ask to change a locked test",
    description: "In a pb build: a locked acceptance test (or contract fixture) you believe is wrong. pb records the request and decides it when you call pb_done: a fresh referee grants a repair to how the test runs, and a change to what it checks goes to the human; carry on with the rest meanwhile.",
    parameters: Type.Object({
      path: Type.String({ description: "the locked file, as the build's prompt lists it" }),
      content: Type.String({ minLength: 1, maxLength: TEXT_LIMITS.lockedFile, description: `its whole new content, at most ${TEXT_LIMITS.lockedFile} characters` }),
      reason: Type.String({ minLength: 1, maxLength: TEXT_LIMITS.requestReason, description: `why the locked version is wrong, with the evidence, at most ${TEXT_LIMITS.requestReason} characters` }),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      const change = ownBuild(ctx);
      const { lock } = change;
      const at = modelPath(ctx.cwd, params.path);
      const shown = at ? shownPath(at.repo.name, at.rel) : "";
      if (!lockedPaths(lock).has(shown)) throw new Error(`${safeLine(params.path).slice(0, 100)} is not a locked file of ${lock.name}.`);
      // The schema states these bounds to the model; they are checked here too, on what pb would store.
      const reason = safeLine(params.reason);
      if (!reason) throw new Error("Say why the locked version is wrong.");
      if (reason.length > TEXT_LIMITS.requestReason) throw new Error(`reason: at most ${TEXT_LIMITS.requestReason} characters, ${reason.length} given. Keep it to the evidence; the content is unaffected.`);
      if (!params.content || params.content.length > TEXT_LIMITS.lockedFile) throw new Error(`content: 1 to ${TEXT_LIMITS.lockedFile} characters, ${params.content.length} given.`);
      // The human approves the text they see; pb writes those exact bytes. Newlines, tabs and carriage
      // returns are code, but a control character that reorders or repaints the dialog would forge the grant.
      if (hasHiddenControl(params.content))
        throw new Error("content: no control characters other than newlines, tabs and carriage returns — the human must see exactly what pb writes");
      const id = Math.max(0, ...lock.requests.map((r) => r.id)) + 1;
      // The human is asked once per file: a newer request for it replaces one still waiting, which they never saw.
      const replaced = lock.requests.filter((r) => r.status === "pending" && r.path === shown).map((r) => r.id);
      const requests = [...lock.requests.filter((r) => !replaced.includes(r.id)), { id, path: shown, reason, content: params.content, status: "pending" as const, at: now() }];
      writeLock(ctx.cwd, { ...lock, requests }, buildAuthority(change.active, sessionOf(ctx)));
      appendLog(ctx.cwd, { type: "lock-change", change: lock.name, path: shown, ...(replaced.length ? { replaced } : {}) });
      return text(`Recorded request ${id} for ${shown}${replaced.length ? `, replacing request ${replaced.join(", ")}` : ""}. pb decides it when you call pb_done — a repair to how the test runs without the human, a change to what it checks with them; carry on with the rest.`);
    },
  });

  pi.registerTool({
    name: "pb_done",
    label: "Done: run the gate and the review",
    description: "In a pb build: you believe it's done. pb runs the whole gate, then whichever review this change is owed, and says what comes next.",
    parameters: Type.Object({
      assumed: Type.Optional(Type.String({ description: "what you assumed where the brief was silent" })),
    }),
    async execute(_id, params, signal, _onUpdate, ctx) {
      const change = ownBuild(ctx);
      const { config } = readConfig(ctx.cwd);
      let lock = change.lock;
      const pending = lock.requests.filter((r) => r.status === "pending");
      if (pending.length) {
        lock = await decideLockChanges(ctx, lock, { brief: change.brief, config, thinking: pi.getThinkingLevel(), signal });
        writeLock(ctx.cwd, lock, buildAuthority(ownBuild(ctx).active, sessionOf(ctx)));
      }
      // The gate's own line while it runs; the where line comes back when it ends.
      const progress = progressOrWhere(ctx);
      // The gate's own time, every run of it in this call, for the change's cost line (`costLine`, report.ts).
      let gateMs = 0;
      const gate = async (forLock: Lock) => {
        const started = Date.now();
        try {
          return await runGate({ cwd: ctx.cwd, config, repos: changeRepos(ctx.cwd, forLock), lock: forLock, brief: change.brief, format: true, signal, onProgress: (t) => progress(`gate · ${t}`) });
        } finally {
          gateMs += Date.now() - started;
        }
      };
      // A green gate that already judged these exact bytes is this tree's gate: pb spends a suite once per tree,
      // so a review the human interrupted costs the review again and not the whole build.
      const recorded = readGate(ctx.cwd, change.name).last;
      let result = recorded && gateJudgesTree(changeRepos(ctx.cwd, lock), recorded) ? recorded : undefined;
      const reused = !!result;
      if (!result) {
        result = await gate(lock);
        // What only the human can settle is put to them now, and the gate runs again on their decision.
        if (!result.ok && humanOnly(result).length && ctx.hasUI) {
          const decided = await settleWithHuman(ctx, lock, result);
          if (decided !== lock) {
            lock = decided;
            writeLock(ctx.cwd, lock, humanAuthority(sessionOf(ctx)));
            result = await gate(lock);
          }
        }
      }
      progress();
      const needsHuman = result.ok ? [] : humanOnly(result);
      // Re-read and re-mint after the await: ownership or a concurrent write can have changed while the gate
      // ran. Merge this run's result into the state as it is now, never into the snapshot taken before it.
      const fresh = readGate(ctx.cwd, change.name);
      // A red gate spends an attempt only when it got no further than the best red gate before it: a build that
      // keeps getting further never stops for the human, one that stalls does. A failure the builder can't act on
      // never counts at all.
      const counts = !result.ok && !needsHuman.length;
      const reached = gateProgress(result);
      const further = counts && gotFurther(reached, fresh.best);
      const attempts = result.ok ? 0 : counts && !further ? fresh.attempts + 1 : fresh.attempts;
      const reds = result.ok ? 0 : (fresh.reds ?? 0) + (counts ? 1 : 0);
      const best = result.ok ? undefined : further ? reached : fresh.best;
      const assumed = params.assumed ? safeLine(params.assumed) : "";
      const { best: _previousBest, ...rest } = fresh;
      writeGate(ctx.cwd, change.name, {
        ...rest,
        attempts,
        reds,
        ...(best ? { best } : {}),
        last: result,
        ...(result.ok && !reused ? { greens: [...fresh.greens, { at: result.at, snapshots: result.snapshots }].slice(-GREENS_KEPT) } : {}),
        ...(assumed ? { assumed: [...(fresh.assumed ?? []), assumed] } : {}),
      }, buildAuthority(ownBuild(ctx).active, sessionOf(ctx)));
      if (!reused) appendLog(ctx.cwd, { type: "gate", change: change.name, ok: result.ok, attempt: attempts, failed: result.checks.filter((c) => c.status === "failed").length + result.weakening.length + result.blocking.length, ms: gateMs });
      const report = gateReport(result, { attempt: attempts, maxAttempts: config.maxAttempts });
      if (needsHuman.length) {
        post(pi, `**pb · ${change.name}: the gate needs you.** The build pauses: the builder can't settle this.\n\n${needsHuman.map((n) => `- ${safeLine(n)}`).join("\n")}\n\n${report}\n\nNext: put back what shouldn't have changed (\`/${cmd("undo")}\` or git), then \`/${cmd("build")}\`; with a UI, pb_done asks you what to do with a repository or test script that changed.`);
        return text(`${report}\n\nThe gate needs the human for something the build can't change: the build pauses. Stop here.`, true);
      }
      if (!result.ok) {
        if (gatePaused({ attempts, reds }, config.maxAttempts)) {
          const why = attempts >= config.maxAttempts ? `${attempts} gates in a row got no further` : `the gate has been red ${reds} times in a row`;
          post(pi, `**pb · ${change.name}: ${why}.** The build pauses for you.\n\n${report}\n\nNext: look at it, then \`/${cmd("build")}\` to go on, or \`/${cmd("undo")}\`.`);
          return text(`${why[0].toUpperCase()}${why.slice(1)}: the build pauses for the human. Stop here.`, true);
        }
        return text(`${report}\n\nFix everything above, then call pb_done again.`);
      }
      return afterGreenGate(pi, ctx, { name: change.name, lock, brief: change.brief, config, gate: result, signal });
    },
  });

  pi.on("session_before_compact", (e, ctx) => {
    const active = readActive(ctx.cwd);
    if (!active?.name || !hasRole(active, sessionOf(ctx), "build")) return undefined;
    const change = activeChange(ctx.cwd);
    if (!change) return undefined;
    const changed = changeRepos(ctx.cwd, change.lock).flatMap(({ repo, base }) => {
      const current = snapshot(repo, "pb: compaction");
      return current ? changedFiles(repo, base, current).filter((f) => !f.startsWith(".pi/")).map((f) => shownPath(repo.name, f)) : [];
    });
    const gate = readGate(ctx.cwd, change.name);
    const review = readReview(ctx.cwd, change.name);
    // What this pass owes, read back from the hand-off record: a compacted session must not be told to fix
    // something it was never given, or left holding a pass it no longer owes.
    const owedSoFar = hasJudgedBaseline(review);
    const owed = owedSoFar ? sentOpen(review, change.lock) : [];
    const open = owedSoFar ? findingsForBuilder(review.findings, change.lock) : { items: [], rest: 0 };
    const stage: BuildStage = !owedSoFar ? "building" : owed.length ? "fixing" : "checked";
    const summary = compactionSummary({
      lock: change.lock,
      runs: nativeRuns(ctx.cwd, change.lock),
      changed: changed.slice(0, 200),
      lastGate: gate.last ? capText(gateReport(gate.last), 4000) : undefined,
      pendingRequests: change.lock.requests.filter((r) => r.status === "pending").map((r) => r.path),
      stage,
      findings: owed,
      rest: Math.max(0, open.items.length + open.rest - owed.length),
      ...(gate.direction ? { direction: gate.direction } : {}),
    });
    return { compaction: { summary, firstKeptEntryId: e.preparation.firstKeptEntryId, tokensBefore: e.preparation.tokensBefore } };
  });
}

/**
 * The gate is green, and the review decides what comes next — all of it derived from the change's files, since
 * pb keeps no phase machine: no review (or one taken against a red gate) earns the full pass; a review of an
 * older tree earns the follow-up, which checks the fixes instead of re-reading everything; a review that
 * already judged these exact bytes earns nothing at all, so replaying `pb_done` cannot loop or spend a suite.
 *
 * Whatever the reviewer said is written once, at the end, with an authority minted after the run: it takes
 * minutes, and another session can have taken the build in that time — then pb records nothing and stops the
 * builder, because the other session's `pb_done` will run its own review.
 */
async function afterGreenGate(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  o: { name: string; lock: Lock; brief: string; config: Config; gate: GateResult; signal?: AbortSignal },
): Promise<AgentToolResult<undefined>> {
  const session = sessionOf(ctx);
  const repos = changeRepos(ctx.cwd, o.lock);
  const prior = readReview(ctx.cwd, o.name);
  // The review that last judged this change, with the tree it judged: it decides which pass this gate owes, what
  // the builder was sent, and where a follow-up's diff starts. A review that said nothing never moves any of that.
  const judged = hasJudgedBaseline(prior) ? prior : undefined;
  const status = progressOrWhere(ctx);
  // pb spends a review once per tree: a review that stood on these exact bytes needs no second pass, and one that
  // said nothing stands on nothing, however few bytes have moved since.
  if (reviewJudged(prior) && treesUnchanged(repos.map(({ repo }) => repo), prior.reviewedSnapshots)) {
    post(pi, finalReport(ctx.cwd, o.name, session));
    return text("The gate is green and these exact bytes are already reviewed: pb's report stands and pb will not judge them twice. The human decides what is next. Stop here.", true);
  }
  const followUp = !!judged;
  // What the builder was actually sent, read back from the record of the hand-off: a finding it never received
  // (a P2, a question about the contract, one over the cap) is neither this pass's to fix nor the follow-up's to judge.
  const handed = judged ? sentOpen(judged, o.lock) : [];
  const run = await runReviewer({
    cwd: ctx.cwd,
    config: o.config,
    model: o.config.reviewer.model ?? (ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined),
    thinking: o.config.reviewer.thinking ?? pi.getThinkingLevel(),
    title: o.lock.title,
    brief: o.brief,
    lockedTests: [...o.lock.tests.map((t) => t.path), ...o.lock.passingAtLock.map((p) => `(locked while still passing: ${p})`)],
    gate: gateReport(o.gate),
    repos,
    snapshots: o.gate.snapshots,
    ...(judged ? { check: { findings: handed, from: judged.reviewedSnapshots } } : {}),
    sessionDir: path.join(changeDir(ctx.cwd, o.name), "sessions"),
    signal: o.signal,
    onActivity: (line) => status(`review · ${line}`),
  });
  status();
  if (run.aborted) {
    ctx.ui.notify("The review was stopped before it reported: pb kept the green gate and recorded no review.", "warning");
    return text("The human stopped the review. pb kept the green gate and recorded nothing — call pb_done again only when asked to. Stop here.", true);
  }
  const merged = judged ? mergeFollowUp(judged.findings, handed, run) : { findings: run.findings, results: run.results };
  // The full review's findings go back to the builder now. After a follow-up review, another pass goes back on
  // pb's own only while the passes make progress (`anotherPass`); otherwise the human decides whether to go again.
  const open = followUp ? { items: handed.filter((f) => merged.findings.some((m) => m.id === f.id && m.status === "open")), rest: 0 } : findingsForBuilder(merged.findings, o.lock);
  const passes = judged?.autoPasses ?? 0;
  const again = followUp && run.reported ? anotherPass(judged!.findings, merged.findings, o.lock, passes) : undefined;
  const sent = again ? again.items.map((f) => f.id) : judged ? judged.sent ?? [] : open.items.map((f) => f.id);
  // A reviewer that never reported judged nothing, and that must not become the baseline: what is left behind is
  // the rule in `silenceOf` — the last review that judged keeps its findings, its hand-off and the tree it judged,
  // so a fix pass can never be checked past a review that said nothing.
  const state: ReviewState = run.reported
    ? {
        at: now(),
        verdict: verdictOf({ reported: true, gateOk: true, findings: merged.findings, lock: o.lock }),
        gateOk: true,
        reviewedSnapshots: o.gate.snapshots,
        findings: merged.findings,
        ...(sent.length ? { sent } : {}),
        ...(judged ? { followUp: { at: now(), results: merged.results } } : {}),
        ...(followUp ? { autoPasses: again ? passes + 1 : passes } : {}),
      }
    : silenceOf(prior, true, now());
  // What is on disk now is what this state was merged from: if a review was recorded while the reviewer worked —
  // the human's own pass, another build's report — that one stands and this one is dropped rather than rewritten
  // over it, since it answers bytes that may no longer be there.
  const overtaken = JSON.stringify(readReview(ctx.cwd, o.name)) !== JSON.stringify(prior);
  let recorded = !overtaken;
  try {
    if (recorded) writeReview(ctx.cwd, o.name, state, buildAuthority(readActive(ctx.cwd), session));
  } catch {
    // Ownership moved while the reviewer worked: the other session's pb_done owns the next verdict.
    recorded = false;
  }
  if (!recorded)
    return text(
      overtaken
        ? `A review of ${o.name} was recorded while pb was reviewing, so pb kept that one and recorded nothing. The human decides what is next: \`/${cmd("build")}\` has the builder call it done again, \`/${cmd("review")}\` runs a pass of their own. Stop here.`
        : `Another session took the build of ${o.name} while pb was reviewing, so pb recorded nothing. Stop here.`,
      true,
    );
  appendLog(ctx.cwd, {
    type: "review",
    change: o.name,
    mode: followUp ? "follow-up" : "full",
    reported: run.reported,
    findings: merged.findings.length,
    open: merged.findings.filter((f) => f.status === "open").length,
    ms: run.ms,
    outputTokens: run.outputTokens,
  });
  const stillOpen = openBlocking(merged.findings, o.lock);
  if (!followUp && run.reported && open.items.length) return text(findingsTask({ name: o.name, findings: open.items, rest: open.rest }));
  if (again) {
    const before = openBlocking(judged!.findings, o.lock).length;
    return text(findingsTask({ name: o.name, findings: again.items, rest: again.rest, progress: { before, after: stillOpen.length } }));
  }
  post(pi, [finalReport(ctx.cwd, o.name, session), ...(run.missing ? ["", run.missing] : [])].join("\n"));
  const left = stillOpen.length;
  const pause = `\`/${cmd("build")} [direction]\` sends one more pass, \`/${cmd("undo")}\` puts the change back, \`/${cmd("commit")}\` ships it anyway.`;
  const ending = !run.reported
    ? followUp
      ? `The follow-up reviewer never reported, so pb kept the last review's answers and recorded no verdict. The human decides what is next: ${pause} Stop here.`
      : `The reviewer never reported, so pb recorded no verdict and ${o.name} still owes a full review. The human decides what is next: \`/${cmd("build")}\` has the builder call it done again, \`/${cmd("review")}\` runs a pass of their own. Stop here.`
    : followUp
      ? left
        ? `The follow-up review left ${left} P0/P1 finding${left === 1 ? "" : "s"} open, so the verdict is CHANGES NEEDED and the build pauses for the human: ${pause}`
        : `The gate is green, the follow-up review found nothing still open, and pb posted the report for the human. Stop here.`
      : `The gate is green and the review left nothing for you to fix: pb posted the report for the human. Stop here.`;
  return text(ending, true);
}

/** Fix passes pb sends on its own in a row: progress is the rule, this only bounds a count that falls by one a pass. */
const MAX_AUTO_FIX_PASSES = 3;

/**
 * Whether a follow-up review earns another fix pass without the human, and what it sends: only when open P0/P1
 * findings remain and there are strictly fewer than before the pass — new ones the fixes caused included — so
 * every pass pb sends on its own closes more than it opens, and passes can't go on forever. A pass that made no
 * progress is the one the human should see.
 */
export function anotherPass(before: Finding[], after: Finding[], lock: Lock, passes: number): { items: Finding[]; rest: number } | undefined {
  const left = openBlocking(after, lock).length;
  if (!left || left >= openBlocking(before, lock).length || passes >= MAX_AUTO_FIX_PASSES) return undefined;
  const next = findingsForBuilder(after, lock);
  return next.items.length ? next : undefined;
}

const LEAVE_OUT = "Leave it out of the change: accept its new state";
const ADD_TO_CHANGE = "Add it to the change";
const ACCEPT_SCRIPT = "Accept the new test script";
const PAUSE = "Pause the build";

/**
 * The human decides what the builder may not: a repository outside the change that changed (accept its new state
 * as not part of the change, or make it part of the change from its state at the lock), and a locked test script
 * that changed (accept it). The lock that results, or the same lock when nothing was accepted; a locked file that
 * changed is never settled here, only put back or granted through pb_lock_change.
 */
async function settleWithHuman(ctx: ExtensionContext, lock: Lock, result: GateResult): Promise<Lock> {
  let next = lock;
  for (const name of result.unattributed) {
    const repo = repoByName(ctx.cwd, name);
    const tree = repo ? treeId(repo) : undefined;
    if (!repo || !tree) continue;
    const choice = await askSelect(ctx, { title: `${safeLine(name)} changed during the build of ${lock.name}, but it is not part of the change. What should pb do?`, options: [LEAVE_OUT, ADD_TO_CHANGE, PAUSE], body: `asks about ${safeLine(name)}: it changed outside the change`, change: lock.name });
    const recorded = next.others.find((o) => o.name === name)?.tree;
    if (choice === LEAVE_OUT) next = { ...next, others: [...next.others.filter((o) => o.name !== name), { name, tree }] };
    else if (choice === ADD_TO_CHANGE) {
      // Measured from its state at the lock, so what changed since is the change's and is committed with it.
      const base = recorded ? commitOfTree(repo, recorded, `pb: base of ${lock.name}`) : snapshot(repo, `pb: base of ${lock.name}`);
      if (!base) continue;
      next = { ...next, repos: [...next.repos, { name, base }], others: next.others.filter((o) => o.name !== name) };
    }
  }
  for (const input of changedCommandInputs(ctx.cwd, next)) {
    if (!input.sha256) continue;
    const choice = await askSelect(ctx, { title: `${safeLine(input.path)}'s test script changed during the build of ${lock.name}. It decides what the gate's suite runs, so it was locked.`, options: [ACCEPT_SCRIPT, PAUSE], body: `asks about a changed test script in ${lock.name}`, change: lock.name });
    if (choice === ACCEPT_SCRIPT) next = { ...next, commandInputs: next.commandInputs.map((f) => (f.path === input.path ? { ...f, sha256: input.sha256! } : f)) };
  }
  return next;
}

const GRANT = "Grant";
const REFUSE_CHANGE = "Refuse";
const SHOW_WHOLE = "Show the whole change";
/** How much of a request the dialog itself shows; the rest is one choice away, in the editor. */
const DIALOG_DIFF_LINES = 40;
const DIALOG_REASON_CHARS = 400;

/**
 * One lock-change request put to the human as a short dialog: the start of the builder's reason and the diff from
 * the locked file, not the whole new file. Whatever the dialog leaves out — the rest of the reason, the rest of the
 * diff, the new file whole with its hash — is in the editor behind "Show the whole change", so a grant is never of
 * bytes the human could not read. The locked file is the agreed contract, so the diff from it is the change asked for.
 */
async function askLockChange(ctx: ExtensionContext, lock: Lock, r: LockChangeRequest, escalated: string): Promise<string | undefined> {
  const at = modelPath(ctx.cwd, r.path);
  let locked = "";
  try {
    locked = at ? fs.readFileSync(absolutePath(at), "utf8") : "";
  } catch {
    // gone: the whole proposal is new lines
  }
  const diff = textDiff(locked, r.content).split("\n");
  const reason = safeLine(r.reason);
  const shortReason = reason.length > DIALOG_REASON_CHARS ? `${reason.slice(0, DIALOG_REASON_CHARS)}…` : reason;
  const hidden = diff.length - DIALOG_DIFF_LINES;
  const title = [
    `Change the locked file ${safeLine(r.path)}? The builder says: ${shortReason}`,
    safeLine(escalated),
    "",
    ...diff.slice(0, DIALOG_DIFF_LINES),
    ...(hidden > 0 || shortReason !== reason ? ["", `… ${hidden > 0 ? `${hidden} more diff line${hidden === 1 ? "" : "s"}` : "the rest of the reason"}: "${SHOW_WHOLE}" shows everything`] : []),
  ].join("\n");
  for (let shown = false; ; shown = true) {
    // Asked again after the human chose to read the whole change: the same question, not a new interruption.
    const choice = await askSelect(ctx, { title, options: [GRANT, REFUSE_CHANGE, SHOW_WHOLE], body: `asks to change the locked file ${safeLine(r.path)}`, change: lock.name, ...(shown ? { requested: true } : {}) });
    if (choice !== SHOW_WHOLE) return choice;
    await askEditor(ctx, {
      title: `The requested change to ${safeLine(r.path)} — read only: closing the editor changes nothing`,
      prefill: [`The builder says:\n${safeBlock(r.reason).trim()}`, "", `The diff from the locked file:\n${diff.join("\n")}`, "", `The new file whole (${r.content.length} characters, sha256 ${sha256(r.content)}):\n${r.content}`].join("\n"),
      body: "shows a requested change to a locked file",
      silent: true,
      requested: true,
    });
  }
}

/**
 * The human grants or refuses each pending lock-change request; a granted one is written and re-locked. The
 * request is re-validated at apply time against the *current* lock (`lockedPaths`, fixture closure), the target
 * is resolved with `modelPath` (no symlink), the file must still be exactly the locked bytes pb recorded, and
 * the write is atomic (temp + rename onto a re-resolved real path) so nothing can swap it for a link meanwhile.
 */
async function decideLockChanges(ctx: ExtensionContext, lock: Lock, o: { brief: string; config: Config; thinking: string; signal?: AbortSignal }): Promise<Lock> {
  const requests = [...lock.requests];
  let tests = [...lock.tests];
  let fixtureFiles = [...lock.fixtureFiles];
  for (const r of requests.filter((x) => x.status === "pending")) {
    // The referee rules first: a repair to how the test runs is granted without the human. A change to what it
    // checks, one that mechanically drops a case or an assertion, or a referee that never ruled, is the human's.
    const at = modelPath(ctx.cwd, r.path);
    let locked = "";
    try {
      locked = at ? fs.readFileSync(absolutePath(at), "utf8") : "";
    } catch {
      // gone: the referee sees the whole proposal as new
    }
    const weakens = mechanicallyWeakens(locked, r.content);
    const ruling = weakens
      ? undefined
      : await runReferee({
          cwd: ctx.cwd,
          model: o.config.reviewer.model ?? (ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined),
          thinking: o.config.reviewer.thinking ?? o.thinking,
          brief: o.brief,
          path: r.path,
          locked,
          proposed: r.content,
          reason: r.reason,
          sessionDir: path.join(changeDir(ctx.cwd, lock.name), "sessions"),
          signal: o.signal,
        });
    if (ruling) r.ruling = ruling.why;
    if (ruling?.repair) r.decidedBy = "referee";
    else if (!ctx.hasUI) continue;
    else {
      r.decidedBy = "human";
      const escalated = weakens ? `pb sends this to you because ${weakens}.` : ruling ? `pb's referee judged it a change to the contract: ${ruling.why}` : "pb's referee gave no ruling, so this is yours.";
      if ((await askLockChange(ctx, lock, r, escalated)) !== GRANT) { r.status = "refused"; continue; }
    }
    // `lockedPaths` membership is re-checked on the write path, not only at `pb_lock_change` time.
    if (!lockedPaths(lock).has(r.path)) { r.status = "refused"; continue; }
    const fixture = lock.fixtures.find((f) => f.source === r.path || f.copies.includes(r.path));
    const targets = fixture ? [fixture.source, ...fixture.copies] : [r.path];
    const lockedNow = [...tests, ...fixtureFiles];
    const applicable = targets.filter((shown) => lockedNow.some((t) => t.path === shown));
    let applied = 0;
    for (const shown of applicable) {
      const at = modelPath(ctx.cwd, shown);
      if (!at) continue;
      const abs = absolutePath(at);
      // The locked bytes must be unchanged since lock/`pb_lock_change`; a shell edit can't be laundered into the grant.
      const lockedHash = lockedNow.find((t) => t.path === shown)!.sha256;
      let current: Buffer;
      try { current = fs.readFileSync(abs); } catch { continue; }
      if (sha256(current) !== lockedHash) continue;
      try {
        const tmp = `${abs}.${process.pid}.pb.tmp`;
        fs.writeFileSync(tmp, r.content);
        if (modelPath(ctx.cwd, shown) === undefined) { fs.rmSync(tmp, { force: true }); continue; }
        fs.renameSync(tmp, abs);
      } catch { continue; }
      applied++;
      const hash = sha256(r.content);
      tests = tests.map((t) => (t.path === shown ? { ...t, sha256: hash } : t));
      fixtureFiles = fixtureFiles.map((t) => (t.path === shown ? { ...t, sha256: hash } : t));
    }
    // A grant is recorded only when every target was actually written: no "granted" that changed no bytes.
    r.status = applicable.length > 0 && applied === applicable.length ? "granted" : "refused";
    if (r.status === "granted") appendLog(ctx.cwd, { type: "lock-change-granted", change: lock.name, path: r.path, repo: repoOfShown(r.path), by: r.decidedBy });
  }
  return { ...lock, requests, tests, fixtureFiles };
}
