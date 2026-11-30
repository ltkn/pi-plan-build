/**
 * Building: /pb:build starts a fresh session from the brief and the locked tests; the build session's guards
 * (locked files, pb's state, whole-file rewrites, a sibling joining the change, shell limits); pb_done, which
 * runs the gate and decides what comes next; pb_lock_change; and the compaction summary pb writes itself.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import type { AgentToolResult, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { type Lock, MAX_REQUEST_CHARS, appendLog, buildAuthority, humanAuthority, liveElsewhere, markLiveSession, now, readActive, readGate, readLock, readReview, sha256, writeActive, writeGate, writeLock } from "./change.ts";
import { readConfig } from "./config.ts";
import { finishFixRound } from "./fix.ts";
import { gateReport, runGate } from "./gate.ts";
import { capText, safeLine } from "./markdown.ts";
import { builderPrompt, compactionSummary } from "./prompts.ts";
import { Type } from "./schema.ts";
import { activeChange, changeRepos, cmd, dispatchAfterRun, hasRole, post, requireRole, sessionOf } from "./session.ts";
import { EXECUTION_TOOLS, commandCap, commandRisk } from "./shell-rules.ts";
import { stackCommands } from "./stack.ts";
import { lockedTestCommand } from "./test-spec.ts";
import { absolutePath, changedFiles, locate, modelPath, projectRepo, relOfShown, repoByName, repoOfShown, shownPath, siblingRepos, snapshot, writableIn } from "./workspace.ts";

/** Above this many lines, an existing file is edited, never rewritten whole: a rewrite costs minutes of decode and can drop what it didn't mean to touch. */
const REWRITE_LINE_LIMIT = 200;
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

/** The change's own commands, which get the gate's time limit when the builder runs them itself. */
function gateCommands(cwd: string, lock: Lock): string[] {
  const { config } = readConfig(cwd);
  const out = lock.tests.flatMap((t) => lockedTestCommand(relOfShown(t.path))?.command ?? []);
  for (const r of lock.repos) {
    const repo = repoByName(cwd, r.name);
    if (!repo) continue;
    const s = stackCommands(repo.root, repo.name, config);
    out.push(...[s.build, s.test, s.lint].filter((c): c is string => !!c));
  }
  return out;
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
    description: "Build the locked change in a fresh session (--here: in this one); also resumes a paused build.",
    handler: async (args, ctx) => {
      const words = args.trim().split(/\s+/).filter(Boolean);
      const here = words.includes("--here");
      const named = words.find((w) => w !== "--here");
      const active = readActive(ctx.cwd);
      if (!active?.name) return ctx.ui.notify(`Nothing is locked to build. Plan it first: /${cmd("plan")} <what>.`, "warning");
      if (named && named !== active.name) return ctx.ui.notify(`The active change is ${active.name}, not ${safeLine(named).slice(0, 60)}.`, "warning");
      const lock = readLock(ctx.cwd, active.name);
      if (!lock) return ctx.ui.notify(`${active.name}'s lock is missing or broken (.pi/pb/changes/${active.name}/lock.json).`, "error");
      const session = sessionOf(ctx);
      if (liveElsewhere(active, session)) return ctx.ui.notify(`${active.name} is being worked on in another session.`, "warning");
      if (here && !session) return ctx.ui.notify("pb needs a saved session to build in this one.", "warning");
      if (!ctx.isIdle()) return ctx.ui.notify("Pi is busy: wait for the current turn to finish.", "warning");
      const { config } = readConfig(ctx.cwd);
      const gate = readGate(ctx.cwd, active.name);
      // A resumed build starts its attempts afresh: the human has looked at why it paused.
      writeGate(ctx.cwd, active.name, { ...gate, attempts: 0 }, humanAuthority(session));
      const brief = activeChange(ctx.cwd)?.brief ?? "";
      const prompt = builderPrompt({ lock, brief, lastGate: gate.last && !gate.last.ok ? gateReport(gate.last) : undefined, extra: config.extra.build });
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
          await next.sendUserMessage(prompt);
        },
      });
      if (result.cancelled) ctx.ui.notify("The build session was not started.", "warning");
    },
  });

  pi.on("tool_call", async (e, ctx) => {
    const active = readActive(ctx.cwd);
    if (!active?.name || !hasRole(active, sessionOf(ctx), "build")) return undefined;
    const lock = readLock(ctx.cwd, active.name);
    if (!lock) return undefined;
    const ev = e as { toolName: string; input: Record<string, unknown> };
    if (ev.toolName === "write" || ev.toolName === "edit") {
      const at = locate(ctx.cwd, typeof ev.input.path === "string" ? ev.input.path : "");
      if (!at) return undefined;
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
      // The builder's shell is its own to use inside the change; a remote write, the user's logins, privileges or
      // a change outside the change's repositories is put to the human first, and refused with nobody to ask.
      const inChange = new Set(lock.repos.map((r) => r.name));
      const others = [projectRepo(ctx.cwd), ...siblingRepos(ctx.cwd)].filter((r) => !inChange.has(r.name)).map((r) => r.root);
      const roots = [...lock.repos.flatMap((r) => repoByName(ctx.cwd, r.name)?.root ?? []), os.tmpdir()];
      const risk = commandRisk(command, { cwd: ctx.cwd, writable: writableIn(roots, others), installs: false, credentials: false });
      if (risk) {
        const choice = ctx.hasUI ? await ctx.ui.select(`The build of ${lock.name} wants to run ${risk.reason}:\n\n${command}`, [RUN_IT, REFUSE_IT]) : undefined;
        if (choice !== RUN_IT) return { block: true, reason: `The human did not approve ${risk.reason}. Don't look for another way: name what you would run and why when you call pb_done.` };
      }
      const cap = commandCap({ command, asked: ev.input.timeout as number | undefined, shellSec: config.commandTimeoutSec, gateSec: config.gateTimeoutSec, gateCommands: gateCommands(ctx.cwd, lock) });
      if (cap !== undefined) ev.input.timeout = cap;
    }
    return undefined;
  });

  pi.registerTool({
    name: "pb_lock_change",
    label: "Ask to change a locked test",
    description: "In a pb build: a locked acceptance test (or contract fixture) you believe is wrong. pb records the request and the human decides when you call pb_done; carry on with the rest meanwhile.",
    parameters: Type.Object({
      path: Type.String({ description: "the locked file, as the build's prompt lists it" }),
      content: Type.String({ description: "its whole new content" }),
      reason: Type.String({ description: "why the locked version is wrong, with the evidence" }),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      const change = ownBuild(ctx);
      const { lock } = change;
      const at = modelPath(ctx.cwd, params.path);
      const shown = at ? shownPath(at.repo.name, at.rel) : "";
      if (!lockedPaths(lock).has(shown)) throw new Error(`${safeLine(params.path).slice(0, 100)} is not a locked file of ${lock.name}.`);
      const reason = safeLine(params.reason);
      if (!reason) throw new Error("Say why the locked version is wrong.");
      if (!params.content || params.content.length > MAX_REQUEST_CHARS) throw new Error(`content: 1 to ${MAX_REQUEST_CHARS} characters`);
      // The human approves the text they see; pb writes those exact bytes. Newlines, tabs and carriage
      // returns are code, but a control character that reorders or repaints the dialog would forge the grant.
      if (/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u202A-\u202E\u2066-\u2069\u2028\u2029]/.test(params.content))
        throw new Error("content: no control characters other than newlines, tabs and carriage returns — the human must see exactly what pb writes");
      const id = Math.max(0, ...lock.requests.map((r) => r.id)) + 1;
      writeLock(ctx.cwd, { ...lock, requests: [...lock.requests, { id, path: shown, reason, content: params.content, status: "pending", at: now() }] }, buildAuthority(change.active, sessionOf(ctx)));
      appendLog(ctx.cwd, { type: "lock-change", change: lock.name, path: shown });
      return text(`Recorded request ${id} for ${shown}. The human decides when you call pb_done; carry on with the rest.`);
    },
  });

  pi.registerTool({
    name: "pb_done",
    label: "Done: run the gate",
    description: "In a pb build or fix round: you believe it's done. pb runs the whole gate and says what comes next.",
    parameters: Type.Object({
      assumed: Type.Optional(Type.String({ description: "what you assumed where the brief was silent" })),
    }),
    async execute(_id, params, signal, _onUpdate, ctx) {
      const change = ownBuild(ctx);
      const { config } = readConfig(ctx.cwd);
      let lock = change.lock;
      const pending = lock.requests.filter((r) => r.status === "pending");
      if (pending.length && ctx.hasUI) {
        lock = await decideLockChanges(ctx, lock);
        writeLock(ctx.cwd, lock, buildAuthority(ownBuild(ctx).active, sessionOf(ctx)));
      }
      const review = readReview(ctx.cwd, change.name);
      const result = await runGate({ cwd: ctx.cwd, config, repos: changeRepos(ctx.cwd, lock), lock, brief: change.brief, format: true, signal, onProgress: (t) => ctx.ui.setStatus("pb", `pb · gate · ${t}`) });
      ctx.ui.setStatus("pb", undefined);
      // Re-read and re-mint after the await: ownership or a concurrent write can have changed while the gate
      // ran. Merge this run's result into the state as it is now, never into the snapshot taken before it.
      const fresh = readGate(ctx.cwd, change.name);
      const attempts = result.ok ? 0 : fresh.attempts + 1;
      const assumed = params.assumed ? safeLine(params.assumed) : "";
      writeGate(ctx.cwd, change.name, {
        ...fresh,
        attempts,
        last: result,
        ...(result.ok ? { greens: [...fresh.greens, { at: result.at, snapshots: result.snapshots }].slice(-GREENS_KEPT) } : {}),
        ...(assumed ? { assumed: [...(fresh.assumed ?? []), assumed] } : {}),
      }, buildAuthority(ownBuild(ctx).active, sessionOf(ctx)));
      appendLog(ctx.cwd, { type: "gate", change: change.name, ok: result.ok, attempt: attempts, failed: result.checks.filter((c) => c.status === "failed").length + result.weakening.length + result.blocking.length });
      const report = gateReport(result, { attempt: attempts, maxAttempts: config.maxAttempts });
      if (!result.ok) {
        if (attempts >= config.maxAttempts) {
          post(pi, `**pb · ${change.name}: the gate is still red after ${attempts} attempts.** The build pauses for you.\n\n${report}\n\nNext: look at it, then \`/${cmd("build")}\` to go on, or \`/${cmd("undo")}\`.`);
          return text(`The gate is still red after ${attempts} attempts: the build pauses for the human. Stop here.`, true);
        }
        return text(`${report}\n\nFix everything above, then call pb_done again.`);
      }
      if (review?.fixRound?.status === "running") return finishFixRound(pi, ctx, { name: change.name, config, report, signal });
      const session = sessionOf(ctx);
      if (session) dispatchAfterRun(session, `/${cmd("review")}`);
      return text("The gate is green. pb starts the review: stop here.", true);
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
    const fixItems = review?.fixRound?.status === "running" ? review.findings.filter((f) => review.fixRound!.items.includes(f.id)) : undefined;
    const summary = compactionSummary({
      lock: change.lock,
      changed: changed.slice(0, 200),
      lastGate: gate.last ? capText(gateReport(gate.last), 4000) : undefined,
      pendingRequests: change.lock.requests.filter((r) => r.status === "pending").map((r) => r.path),
      fixItems,
    });
    return { compaction: { summary, firstKeptEntryId: e.preparation.firstKeptEntryId, tokensBefore: e.preparation.tokensBefore } };
  });
}

/**
 * The human grants or refuses each pending lock-change request; a granted one is written and re-locked. The
 * request is re-validated at apply time against the *current* lock (`lockedPaths`, fixture closure), the target
 * is resolved with `modelPath` (no symlink), the file must still be exactly the locked bytes pb recorded, and
 * the write is atomic (temp + rename onto a re-resolved real path) so nothing can swap it for a link meanwhile.
 */
async function decideLockChanges(ctx: ExtensionContext, lock: Lock): Promise<Lock> {
  const requests = [...lock.requests];
  let tests = [...lock.tests];
  let fixtureFiles = [...lock.fixtureFiles];
  for (const r of requests.filter((x) => x.status === "pending")) {
    const ok = await ctx.ui.confirm(`Change the locked file ${safeLine(r.path)}?`, `The builder says: ${safeLine(r.reason)}\n\nIts new content (${r.content.length} characters, ${sha256(r.content)}):\n${r.content}`);
    if (!ok) { r.status = "refused"; continue; }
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
    if (r.status === "granted") appendLog(ctx.cwd, { type: "lock-change-granted", change: lock.name, path: r.path, repo: repoOfShown(r.path) });
  }
  return { ...lock, requests, tests, fixtureFiles };
}
