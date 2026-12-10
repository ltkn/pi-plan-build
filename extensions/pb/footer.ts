/**
 * Where pb stands, always on screen: the footer line under Pi's prompt, the terminal title, a small dashboard
 * widget below the editor while a change is active, and alt+n, which puts the next step's command in the editor
 * so one key and Enter runs it. All read `whereNow`, so what you see is what `/pb:status` says. While a step
 * runs, its progress (with elapsed time) takes the footer, the working message and the widget instead.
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

/** Redraw the footer, the title and the dashboard widget from what is on disk now. Never throws: the next refresh draws it instead. */
export function refreshWhere(ctx: ExtensionContext): void {
  try {
    if (!ctx.hasUI) return;
    const where = whereNow(ctx.cwd, sessionOf(ctx));
    ctx.ui.setStatus("pb", statusLine(where));
    ctx.ui.setTitle(piTitle(ctx, where.change, where.state));
    // The dashboard: where the one-line footer cannot fit — state, the detail line, and the next step with
    // its example — shown only while a change (or a plan) is active, so plain Pi stays plain.
    const show = !!where.change || where.state.startsWith("planning");
    ctx.ui.setWidget?.(
      "pb",
      show ? [`pb · ${where.change ?? "planning"} — ${where.state}`, ...(where.detail ? [where.detail] : []), `next: ${nextStep(where)}`] : undefined,
      { placement: "belowEditor" },
    );
  } catch {
    // A session Pi has replaced, or a state file being rewritten: nothing to draw on, and nothing broken.
  }
}

const elapsedText = (ms: number): string => {
  const s = Math.floor(ms / 1000);
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m${String(s % 60).padStart(2, "0")}s`;
};

/**
 * pb's own live progress ("pb · gate · …", "pb · review · …") replaces the where line while a step runs — in
 * the footer status and in the working message beside the spinner, with how long it has run; this puts the
 * where line back when it ends, so the footer never goes blank.
 */
export const progressOrWhere = (ctx: ExtensionContext) => {
  let startedAt: number | undefined;
  return (step?: string) => {
    try {
      if (step === undefined) {
        startedAt = undefined;
        ctx.ui.setWorkingMessage?.();
        refreshWhere(ctx);
        return;
      }
      startedAt ??= Date.now();
      const line = `pb · ${step} — ${elapsedText(Date.now() - startedAt)}`;
      ctx.ui.setStatus("pb", `pb · ${step}`);
      ctx.ui.setWorkingMessage?.(line);
      ctx.ui.setWidget?.("pb", [line], { placement: "belowEditor" });
    } catch {
      // A session Pi has replaced: progress is best-effort, like the where line it replaces.
    }
  };
};

/** alt+n: the next step's command into the editor — one key, then Enter. */
export function registerNextShortcut(pi: ExtensionAPI): void {
  pi.registerShortcut("alt+n", {
    description: "pb: put the next step's command in the editor",
    handler: (ctx) => {
      const where = whereNow(ctx.cwd, sessionOf(ctx));
      const label = `${where.change ? `${where.change}: ` : ""}${where.state}`;
      if (!where.command) return ctx.ui.notify(`${label} — ${nextStep(where)}.`, "info");
      // A draft already in the editor is the human's half-typed command: alt+n names the next step instead of
      // replacing it. (Over RPC there is no draft to read, and this reads as empty.)
      if ((ctx.ui.getEditorText?.() ?? "").trim()) return ctx.ui.notify(`${label} — editor kept your draft; next: ${nextStep(where)}.`, "info");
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
