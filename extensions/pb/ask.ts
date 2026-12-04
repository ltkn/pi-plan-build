/**
 * The one place pb puts a question to the human: notify first, then show the dialog. Every dialog in the
 * extension goes through here, so a new question can't forget the notification. With no UI there is no dialog
 * and no ping, and a question answered from `Decisions` memory never reaches this module.
 */
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { readConfig } from "./config.ts";
import { notifyDesktop } from "./notify.ts";

interface Question {
  /** What pb is asking, briefly: pb's reason, never the text of a command. */
  body: string;
  /** The change a question is about, in the notification's title. */
  change?: string;
  /** The commit editor is opened by the human's own command: they are already looking. */
  silent?: boolean;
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
  if (!q.silent) {
    try {
      if (readConfig(ctx.cwd).config.notify) notifyDesktop(q.change ? `pb · ${q.change}` : "pb", q.body);
    } catch {
      // A notification that can't be read or sent is not a reason to withhold the question itself.
    }
  }
  if (q.method === "select") return ctx.ui.select(q.title, q.options);
  if (q.method === "confirm") return ctx.ui.confirm(q.title, q.message);
  if (q.method === "input") return ctx.ui.input(q.title, q.placeholder);
  return ctx.ui.editor(q.title, q.prefill);
}

/** A selector, after a notification unless the question is silent. */
export const askSelect = (ctx: ExtensionContext, q: SelectQuestion): Promise<string | undefined> => put(ctx, { ...q, method: "select" }) as Promise<string | undefined>;

/** A confirmation, after a notification unless the question is silent. */
export const askConfirm = (ctx: ExtensionContext, q: ConfirmQuestion): Promise<boolean> => put(ctx, { ...q, method: "confirm" }) as Promise<boolean>;

/** An editor, after a notification unless the question is silent. */
export const askEditor = (ctx: ExtensionContext, q: EditorQuestion): Promise<string | undefined> => put(ctx, { ...q, method: "editor" }) as Promise<string | undefined>;

/** A text input, after a notification unless the question is silent. */
export const askInput = (ctx: ExtensionContext, q: InputQuestion): Promise<string | undefined> => put(ctx, { ...q, method: "input" }) as Promise<string | undefined>;
