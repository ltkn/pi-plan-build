/**
 * Where pb stands, always on screen: the footer line under Pi's prompt, the terminal title, and alt+n, which puts
 * the next step's command in the editor so one key and Enter runs it. All three read `whereNow`, so what you see
 * is what `/pb:status` says.
 *
 * Best-effort by design: a session Pi has already replaced (you switched away, a command opened a new session)
 * has nothing to draw on, and a footer that can't be drawn must never break the command that refreshed it.
 */
import * as path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { nextStep, statusLine, whereNow } from "./next.ts";
import { COMMAND_PREFIX, sessionOf } from "./session.ts";

/** Pi's own title is `π - [session name -] folder`; pb puts the change and its state where the name would be. */
const PI_TITLE = "π";

const piTitle = (ctx: ExtensionContext, change: string | undefined, state: string): string => {
  const named = (ctx.sessionManager as unknown as { getSessionName?: () => string | undefined }).getSessionName?.();
  const subject = change ? `${change}: ${state}` : named;
  return `${PI_TITLE} - ${subject ? `${subject} - ` : ""}${path.basename(ctx.cwd)}`;
};

/** Redraw the footer and the title from what is on disk now. Never throws: the next refresh draws it instead. */
export function refreshWhere(ctx: ExtensionContext): void {
  try {
    if (!ctx.hasUI) return;
    const where = whereNow(ctx.cwd, sessionOf(ctx));
    ctx.ui.setStatus("pb", statusLine(where));
    ctx.ui.setTitle(piTitle(ctx, where.change, where.state));
  } catch {
    // A session Pi has replaced, or a state file being rewritten: nothing to draw on, and nothing broken.
  }
}

/**
 * pb's own live progress ("pb · gate · …", "pb · review · …") replaces the where line while a step runs; this puts
 * the where line back when it ends, so the footer never goes blank.
 */
export const progressOrWhere = (ctx: ExtensionContext) => (step?: string) =>
  step === undefined ? refreshWhere(ctx) : ctx.ui.setStatus("pb", `pb · ${step}`);

/** alt+n: the next step's command into the editor — one key, then Enter. */
export function registerNextShortcut(pi: ExtensionAPI): void {
  pi.registerShortcut("alt+n", {
    description: "pb: put the next step's command in the editor",
    handler: (ctx) => {
      const where = whereNow(ctx.cwd, sessionOf(ctx));
      const label = `${where.change ? `${where.change}: ` : ""}${where.state}`;
      if (!where.command) return ctx.ui.notify(`${label} — ${nextStep(where)}.`, "info");
      ctx.ui.setEditorText(where.command);
      ctx.ui.notify(`${label} — press Enter to run ${where.command}.`, "info");
    },
  });
}

/**
 * The footer's refresh points, all of them: Pi has no "a command finished" event and a pb command is exactly what
 * moves a change along, so each one redraws on the way out; a pb tool can move it too (pb_lock, pb_done); and a
 * turn that ends or settles without a pb command — your own edit, another extension — still leaves the line as the
 * change now stands. Nothing is posted to the chat: the line is the greeting.
 */
export function registerFooter(pi: ExtensionAPI): void {
  const register = pi.registerCommand.bind(pi);
  pi.registerCommand = (name, options) =>
    register(name, {
      ...options,
      handler: async (args, ctx) => {
        try {
          await options.handler(args, ctx);
        } finally {
          refreshWhere(ctx);
        }
      },
    });

  pi.on("session_start", (_e, ctx) => refreshWhere(ctx));
  pi.on("turn_end", (_e, ctx) => refreshWhere(ctx));
  pi.on("agent_settled", (_e, ctx) => refreshWhere(ctx));
  pi.on("tool_result", (e, ctx) => {
    // Only pb's own tools move a change: a file read or a shell command must not redraw the line on its own.
    if (e.toolName.startsWith(`${COMMAND_PREFIX}_`)) refreshWhere(ctx);
  });

  registerNextShortcut(pi);
}
