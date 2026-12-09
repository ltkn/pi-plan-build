/**
 * Which role a Pi session plays in the active change (planning, building, or none: plain Pi), the change
 * as a whole when one is active, the repositories that make up the workspace, and what pb dispatches
 * after a session's run settles.
 */
import { type ExtensionAPI, type ExtensionContext, type ToolRenderers, getMarkdownTheme } from "@earendil-works/pi-coding-agent";
import { Markdown, Text } from "@earendil-works/pi-tui";
import { type Active, type Lock, readActive, readBrief, readLock } from "./change.ts";
import { readConfig } from "./config.ts";
import type { GateRepo } from "./gate.ts";
import { PROJECT, type Repo, repoByName, siblingRepos } from "./workspace.ts";

export const COMMAND_PREFIX = "pb";
export const cmd = (name: string) => `${COMMAND_PREFIX}:${name}`;

export const sessionOf = (ctx: ExtensionContext): string | undefined => ctx.sessionManager.getSessionFile() ?? undefined;

export type Role = "planning" | "build";

/** The session's role: the build session builds (with `--here` that is also the planning session), the planning session plans. */
export function roleOf(active: Active | undefined, session: string | undefined): Role | undefined {
  if (!active || !session) return undefined;
  if (active.build === session) return "build";
  if (active.planning === session) return "planning";
  return undefined;
}

/** The one role check for guards: a session without a saved file has no role, and ownership must be exact. */
export function hasRole(active: Active | undefined, session: string | undefined, role: Role): boolean {
  return !!session && roleOf(active, session) === role;
}

/** The one authorization point for pb's tools: throws unless this session owns the role of the active change. */
export function requireRole(active: Active | undefined, session: string | undefined, role: Role): void {
  if (!session) throw new Error(`pb needs a saved session to ${role === "build" ? "build" : "plan"}.`);
  if (roleOf(active, session) !== role) throw new Error(`This session does not own the ${role} of the active change.`);
}

export interface ActiveChange {
  active: Active;
  name: string;
  lock: Lock;
  brief: string;
}

/** The active change when it is locked; undefined while planning or with nothing active. */
export function activeChange(cwd: string): ActiveChange | undefined {
  const active = readActive(cwd);
  if (!active?.name) return undefined;
  const lock = readLock(cwd, active.name);
  if (!lock) return undefined;
  return { active, name: active.name, lock, brief: readBrief(cwd, active.name) ?? "" };
}

/** The change's repositories with their bases; a repository that has gone away is an error the human must see. */
export function changeRepos(cwd: string, lock: Lock): GateRepo[] {
  return lock.repos.map((r) => {
    const repo = repoByName(cwd, r.name);
    if (!repo) throw new Error(`${r.name} is part of the change but is no longer a git repository beside the project.`);
    return { repo, base: r.base };
  });
}

/**
 * The repositories beside the project that pb measures: the ones `workspace` names, plus every repository the
 * active change already belongs to, so a change is always judged against exactly what its lock agreed to and a
 * neighbour nobody named is never part of the workspace. One rule, used wherever a sibling scan would run.
 */
export function workspaceSiblings(cwd: string): Repo[] {
  const names = [...readConfig(cwd).config.workspace];
  const change = activeChange(cwd);
  for (const r of [...(change?.lock.repos ?? []), ...(change?.lock.others ?? [])]) if (r.name !== PROJECT && !names.includes(r.name)) names.push(r.name);
  return siblingRepos(cwd, names);
}

export function post(pi: ExtensionAPI, text: string): void {
  pi.sendMessage({ customType: "pb", content: text, display: true });
}

/** pb's own messages in the transcript: marked `pb ·` and rendered as markdown, so hand-offs, pauses and reports scan apart from the model's prose. */
export function registerPbMessages(pi: ExtensionAPI): void {
  pi.registerMessageRenderer("pb", (message, options) => {
    const content = typeof message.content === "string" ? message.content : "";
    const marked = content.startsWith("pb ·") || content.startsWith("**pb") ? content : `pb · ${content}`;
    return new Markdown(marked, options.outputPad, 0, getMarkdownTheme());
  });
}

/** One tool result as a row: its first line, markdown marks gone, capped — the full text is one expand away. */
export function toolSummary(text: string): string {
  const plain = (text.split("\n").map((l) => l.trim()).find(Boolean) ?? "").replace(/\*\*/g, "");
  return plain.length > 110 ? `${plain.slice(0, 109)}…` : plain;
}

/** Compact rendering for pb's long-output tools: the call names itself, the result is its summary line until expanded. */
export function pbToolRenderers(label: string): ToolRenderers {
  return {
    renderCall: (_args, theme) => new Text(theme.fg("toolTitle", theme.bold(`${label} `)), 0, 0),
    renderResult: (result, { expanded }, theme, context) => {
      const part = result.content.find((c) => c.type === "text");
      const text = part && part.type === "text" && typeof part.text === "string" ? part.text : "";
      if (expanded) return new Markdown(text, 0, 0, getMarkdownTheme());
      const hint = context.keyHint("app.tools.expand", "to expand");
      return new Text(theme.fg("success", toolSummary(text)) + (hint ? theme.fg("dim", ` (${hint})`) : ""), 0, 0);
    },
  };
}

/** A fix pass pb sends on its own after a review: what the pass's first message says about how the last one went. */
export interface FixPass {
  progress?: { before: number; after: number };
}

/** A command to dispatch once a session's run has settled, as if the human had typed it. */
export interface Dispatch {
  command: string;
  /** set when the command is pb's own fix pass, which must not count as the human acting */
  fixPass?: FixPass;
}

const afterRun = new Map<string, Dispatch>();

export const dispatchAfterRun = (session: string, command: string, fixPass?: FixPass) => afterRun.set(session, { command, ...(fixPass ? { fixPass } : {}) });

/** The dispatch waiting for this session, taken whether or not it runs: a run Esc stopped drops it whole. */
export const takeDispatch = (session: string): Dispatch | undefined => {
  const dispatch = afterRun.get(session);
  afterRun.delete(session);
  return dispatch;
};

export const forgetDispatch = (session: string) => {
  afterRun.delete(session);
  fixPassesStarting.delete(session);
};

/**
 * The fix pass a dispatched `/pb:build` is starting, set just before it is sent and taken first thing by the command:
 * only a dispatch pb_done made marks one, so a /pb:build the human types is always the human acting.
 */
const fixPassesStarting = new Map<string, FixPass>();

export const startFixPass = (session: string, fixPass: FixPass) => fixPassesStarting.set(session, fixPass);

export const takeFixPass = (session: string): FixPass | undefined => {
  const fixPass = fixPassesStarting.get(session);
  fixPassesStarting.delete(session);
  return fixPass;
};

/**
 * The human's `/pb:build` during planning, per planning session: the only thing that lets the planner lock, and the
 * build command to dispatch once the lock is confirmed. Agreement in the conversation never locks: the human
 * decides when planning is over. Kept in memory: a Pi that restarts mid-lock asks the human to type it again.
 */
const lockRequests = new Map<string, string>();

export const requestLock = (session: string, buildCommand: string) => lockRequests.set(session, buildCommand);
export const lockRequested = (session: string): string | undefined => lockRequests.get(session);
export const forgetLockRequest = (session: string) => lockRequests.delete(session);
