/**
 * The one place pb puts a question to the human: notify first, then show the dialog. Every dialog in the
 * extension goes through here, so a new question can't forget the notification. With no UI there is no dialog
 * and no ping, and a question answered from `Decisions` memory never reaches this module.
 */
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { appendLog } from "./change.ts";
import { readConfig } from "./config.ts";
import { notifyDesktop } from "./notify.ts";

interface Question {
  /** What pb is asking, briefly: pb's reason, never the text of a command. */
  body: string;
  /** The change a question is about, in the notification's title. */
  change?: string;
  /** The commit editor is opened by the human's own command: they are already looking. */
  silent?: boolean;
  /**
   * The human asked for this dialog (the commit editor, the whole of a change they chose to read, a confirmation of
   * their own command): it is not an interruption, and the change's cost line doesn't count it as one.
   */
  requested?: boolean;
}

export interface SelectQuestion extends Question {
  title: string;
  options: string[];
}
export interface ConfirmQuestion extends Question {
  title: string;
  message: string;
}
export interface EditorQuestion extends Question {
  title: string;
  prefill?: string;
}
export interface InputQuestion extends Question {
  title: string;
  placeholder?: string;
}

type Asked =
  | (SelectQuestion & { method: "select" })
  | (ConfirmQuestion & { method: "confirm" })
  | (EditorQuestion & { method: "editor" })
  | (InputQuestion & { method: "input" });

async function put(ctx: ExtensionContext, q: Asked): Promise<string | boolean | undefined> {
  // With no UI there is nobody to ask, so there is no dialog to announce and no answer to give.
  if (!ctx.hasUI) return q.method === "confirm" ? false : undefined;
  // A dialog the human asked for (their own command, a change they chose to read) finds them already looking.
  if (!q.silent && !q.requested) {
    try {
      if (readConfig(ctx.cwd).config.notify) notifyDesktop(q.change ? `pb · ${q.change}` : "pb", q.body);
    } catch {
      // A notification that can't be read or sent is not a reason to withhold the question itself.
    }
  }
  const started = Date.now();
  try {
    if (q.method === "select") return await ctx.ui.select(q.title, q.options);
    if (q.method === "confirm") return await ctx.ui.confirm(q.title, q.message);
    if (q.method === "input") return await ctx.ui.input(q.title, q.placeholder);
    return await ctx.ui.editor(q.title, q.prefill);
  } finally {
    // Every time the human was interrupted, and for how long: the change's cost line counts these. pb's reason, never
    // the dialog's text, which may hold a command.
    try {
      appendLog(ctx.cwd, { type: "asked", ...(q.change ? { change: q.change } : {}), body: q.body, ms: Date.now() - started, ...(q.requested ? { requested: true } : {}) });
    } catch {
      // A log that can't be written is not a reason to lose the answer.
    }
  }
}

/** A selector, after a notification unless the question is silent. */
export const askSelect = (ctx: ExtensionContext, q: SelectQuestion): Promise<string | undefined> => put(ctx, { ...q, method: "select" }) as Promise<string | undefined>;

/** A confirmation, after a notification unless the question is silent. */
export const askConfirm = (ctx: ExtensionContext, q: ConfirmQuestion): Promise<boolean> => put(ctx, { ...q, method: "confirm" }) as Promise<boolean>;

/** An editor, after a notification unless the question is silent. */
export const askEditor = (ctx: ExtensionContext, q: EditorQuestion): Promise<string | undefined> => put(ctx, { ...q, method: "editor" }) as Promise<string | undefined>;

/** A text input, after a notification unless the question is silent. */
export const askInput = (ctx: ExtensionContext, q: InputQuestion): Promise<string | undefined> => put(ctx, { ...q, method: "input" }) as Promise<string | undefined>;

/**
 * Ping when a long run ends with nothing to ask but everything waiting on the human (a paused build, a verdict
 * only they can act on): the one ping place, so `notify: false` and a headless session stay quiet here too, and
 * a run that ends at a dialog never pings twice.
 */
export function notifyHuman(ctx: ExtensionContext, change: string, body: string): void {
  if (!ctx.hasUI) return;
  try {
    if (readConfig(ctx.cwd).config.notify) notifyDesktop(`pb · ${change}`, body);
  } catch {
    // A notification that can't be read or sent is not a reason to withhold the report itself.
  }
}
