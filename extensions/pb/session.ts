/**
 * Which role a Pi session plays in the active change (planning, building, or none: plain Pi), the change
 * as a whole when one is active, and what pb dispatches after a session's run settles.
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { type Active, type Lock, readActive, readBrief, readLock } from "./change.ts";
import type { GateRepo } from "./gate.ts";
import { repoByName } from "./workspace.ts";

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

export function post(pi: ExtensionAPI, text: string): void {
  pi.sendMessage({ customType: "pb", content: text, display: true });
}

/** Commands to dispatch once a session's run has settled, as if the human had typed them. */
const afterRun = new Map<string, string>();

export const dispatchAfterRun = (session: string, command: string) => afterRun.set(session, command);

export const takeDispatch = (session: string): string | undefined => {
  const command = afterRun.get(session);
  afterRun.delete(session);
  return command;
};

export const forgetDispatch = (session: string) => afterRun.delete(session);
