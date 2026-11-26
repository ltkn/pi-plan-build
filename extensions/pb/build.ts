/**
 * Building: /pb:build starts a fresh session from the brief and the locked tests; the build session's guards
 * (locked files, pb's state, whole-file rewrites, a sibling joining the change, shell limits); pb_done, which
 * runs the gate and decides what comes next; pb_lock_change; and the compaction summary pb writes itself.
 */
import * as fs from "node:fs";
import type { AgentToolResult, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { type Lock, appendLog, liveElsewhere, now, readActive, readGate, readLock, readReview, sha256, writeActive, writeGate, writeLock, writeReview } from "./change.ts";
import { readConfig } from "./config.ts";
import { finishFixRound } from "./fix.ts";
import { gateReport, repoOfShown, runGate } from "./gate.ts";
import { capText, safeLine } from "./markdown.ts";
import { builderPrompt, compactionSummary } from "./prompts.ts";
import { Type } from "./schema.ts";
import { activeChange, changeRepos, cmd, dispatchAfterRun, post, roleOf, sessionOf } from "./session.ts";
import { commandCap } from "./shell-rules.ts";
import { stackCommands } from "./stack.ts";
import { absolutePath, changedFiles, locate, parseShownPath, repoByName, shownPath, snapshot } from "./workspace.ts";

/** Above this many lines, an existing file is edited, never rewritten whole: a rewrite costs minutes of decode and can drop what it didn't mean to touch. */
const REWRITE_LINE_LIMIT = 200;
const MAX_REQUEST_CHARS = 300_000;
const GREENS_KEPT = 20;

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
  const out = lock.commands.map((c) => c.command);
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
  if (!change || change.active.build !== sessionOf(ctx)) throw new Error("pb's build tools record only into the build this session owns. Start one with /pb:build.");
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
      if (liveElsewhere(active, session)) return ctx.ui.notify(`${active.name} is being built in another Pi process.`, "warning");
      if (!ctx.isIdle()) return ctx.ui.notify("Pi is busy: wait for the current turn to finish.", "warning");
      const { config } = readConfig(ctx.cwd);
      const gate = readGate(ctx.cwd, active.name);
      // A resumed build starts its attempts afresh: the human has looked at why it paused.
      writeGate(ctx.cwd, active.name, { ...gate, attempts: 0 });
      const brief = activeChange(ctx.cwd)?.brief ?? "";
      const prompt = builderPrompt({ lock, brief, lastGate: gate.last && !gate.last.ok ? gateReport(gate.last) : undefined, extra: config.extra.build });
      if (here) {
        writeActive(ctx.cwd, { ...active, build: session, pid: process.pid });
        pi.sendUserMessage(prompt);
        return;
      }
      const result = await ctx.newSession({
        ...(session ? { parentSession: session } : {}),
        withSession: async (next) => {
          const current = readActive(next.cwd);
          if (current?.name !== lock.name) return;
          writeActive(next.cwd, { ...current, build: sessionOf(next), pid: process.pid });
          await next.sendUserMessage(prompt);
        },
      });
      if (result.cancelled) ctx.ui.notify("The build session was not started.", "warning");
    },
  });

  pi.on("tool_call", (e, ctx) => {
    const active = readActive(ctx.cwd);
    if (roleOf(active, sessionOf(ctx)) !== "build" || !active?.name) return undefined;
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
      if (!lock.repos.some((r) => r.name === at.repo.name)) {
        // A sibling the builder starts editing joins the change, measured from its state before this first edit.
        const base = snapshot(at.repo, `pb: ${at.repo.name} joins ${lock.name}`);
        if (!base) return { block: true, reason: `pb could not snapshot ${at.repo.name} before its first edit, so it can't be part of the change.` };
        writeLock(ctx.cwd, { ...lock, repos: [...lock.repos, { name: at.repo.name, base }], others: lock.others.filter((o) => o.name !== at.repo.name) });
        post(pi, `**pb** · ${at.repo.name} joins ${lock.name}: the builder started editing it.`);
      }
      return undefined;
    }
    if (ev.toolName === "bash") {
      const { config } = readConfig(ctx.cwd);
      const cap = commandCap({ command: String(ev.input.command ?? ""), asked: ev.input.timeout as number | undefined, shellSec: config.commandTimeoutSec, gateSec: config.gateTimeoutSec, gateCommands: gateCommands(ctx.cwd, lock) });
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
      const { lock } = ownBuild(ctx);
      const at = parseShownPath(ctx.cwd, params.path);
      const shown = at ? shownPath(at.repo.name, at.rel) : "";
      if (!lockedPaths(lock).has(shown)) throw new Error(`${safeLine(params.path).slice(0, 100)} is not a locked file of ${lock.name}.`);
      const reason = safeLine(params.reason);
      if (!reason) throw new Error("Say why the locked version is wrong.");
      if (!params.content || params.content.length > MAX_REQUEST_CHARS) throw new Error(`content: 1 to ${MAX_REQUEST_CHARS} characters`);
      const id = Math.max(0, ...lock.requests.map((r) => r.id)) + 1;
      writeLock(ctx.cwd, { ...lock, requests: [...lock.requests, { id, path: shown, reason, content: params.content, status: "pending", at: now() }] });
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
      untested: Type.Optional(Type.Array(Type.Object({ finding: Type.Number(), reason: Type.String({ description: "why no test can cover it" }) }), { description: "in a fix round: findings no test can cover" })),
    }),
    async execute(_id, params, signal, _onUpdate, ctx) {
      const change = ownBuild(ctx);
      const { config } = readConfig(ctx.cwd);
      let lock = change.lock;
      const pending = lock.requests.filter((r) => r.status === "pending");
      if (pending.length && ctx.hasUI) {
        const decided = await decideLockChanges(ctx, lock);
        lock = decided;
        writeLock(ctx.cwd, lock);
      }
      const review = readReview(ctx.cwd, change.name);
      if (review?.fixRound?.status === "running" && params.untested?.length) {
        for (const u of params.untested) {
          const f = review.findings.find((x) => x.id === u.finding && review.fixRound!.items.includes(x.id));
          if (f && safeLine(u.reason)) f.reason = safeLine(u.reason);
        }
        writeReview(ctx.cwd, change.name, review);
      }
      const result = await runGate({ cwd: ctx.cwd, config, repos: changeRepos(ctx.cwd, lock), lock, brief: change.brief, format: true, signal, onProgress: (t) => ctx.ui.setStatus("pb", `pb · gate · ${t}`) });
      ctx.ui.setStatus("pb", undefined);
      const gate = readGate(ctx.cwd, change.name);
      gate.attempts = result.ok ? 0 : gate.attempts + 1;
      gate.last = result;
      if (result.ok) gate.greens = [...gate.greens, { at: result.at, snapshots: result.snapshots }].slice(-GREENS_KEPT);
      const assumed = params.assumed ? safeLine(params.assumed) : "";
      writeGate(ctx.cwd, change.name, { ...gate, ...(assumed ? { assumed: [...(gate.assumed ?? []), assumed] } : {}) });
      appendLog(ctx.cwd, { type: "gate", change: change.name, ok: result.ok, attempt: gate.attempts, failed: result.checks.filter((c) => c.status === "failed").length + result.weakening.length + result.blocking.length });
      const report = gateReport(result, { attempt: gate.attempts, maxAttempts: config.maxAttempts });
      if (!result.ok) {
        if (gate.attempts >= config.maxAttempts) {
          post(pi, `**pb · ${change.name}: the gate is still red after ${gate.attempts} attempts.** The build pauses for you.\n\n${report}\n\nNext: look at it, then \`/${cmd("build")}\` to go on, or \`/${cmd("undo")}\`.`);
          return text(`The gate is still red after ${gate.attempts} attempts: the build pauses for the human. Stop here.`, true);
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
    if (roleOf(active, sessionOf(ctx)) !== "build" || !active?.name) return undefined;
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

/** The human grants or refuses each pending lock-change request; a granted one is written and re-locked. */
async function decideLockChanges(ctx: ExtensionContext, lock: Lock): Promise<Lock> {
  const requests = [...lock.requests];
  let tests = [...lock.tests];
  let fixtureFiles = [...lock.fixtureFiles];
  for (const r of requests.filter((x) => x.status === "pending")) {
    const preview = r.content.split("\n").slice(0, 40).join("\n");
    const ok = await ctx.ui.confirm(`Change the locked file ${r.path}?`, `The builder says: ${r.reason}\n\nIts new content begins:\n${preview}`);
    r.status = ok ? "granted" : "refused";
    if (!ok) continue;
    const fixture = lock.fixtures.find((f) => f.source === r.path || f.copies.includes(r.path));
    const targets = fixture ? [fixture.source, ...fixture.copies] : [r.path];
    for (const shown of targets) {
      const at = parseShownPath(ctx.cwd, shown);
      if (!at) continue;
      fs.writeFileSync(absolutePath(at), r.content);
      const hash = sha256(r.content);
      tests = tests.map((t) => (t.path === shown ? { ...t, sha256: hash } : t));
      fixtureFiles = fixtureFiles.map((t) => (t.path === shown ? { ...t, sha256: hash } : t));
    }
    appendLog(ctx.cwd, { type: "lock-change-granted", change: lock.name, path: r.path, repo: repoOfShown(r.path) });
  }
  return { ...lock, requests, tests, fixtureFiles };
}
