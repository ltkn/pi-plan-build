/**
 * Loaded only into pb_try's process (`pi -e`), which starts without pb's own extension. Every shell command
 * there runs without credentials, is refused when it would write to a system outside this machine, and gets a
 * limit that never outlasts the run. pb hands the settings over in PI_PB_TRY_GUARD; without them the guard
 * fails closed: no shell at all, rather than an unguarded one.
 */
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { TIMED_OUT, remoteWriteRefusal, scrubPrefix } from "./shell-rules.ts";

export const TRY_GUARD_ENV = "PI_PB_TRY_GUARD";

/** The guard as an absolute path for `pi -e`. */
export const TRY_GUARD_EXTENSION = fileURLToPath(new URL("./try-guard.ts", import.meta.url));

export interface TryGuardSettings {
  /** one command's limit, in seconds (0 = none) */
  commandSec: number;
  /** the whole run's limit, in seconds (0 = none) */
  runSec: number;
}

export function readTryGuardSettings(raw: string | undefined): TryGuardSettings | undefined {
  try {
    const s = JSON.parse(raw ?? "") as Partial<TryGuardSettings>;
    return typeof s.commandSec === "number" && typeof s.runSec === "number" && s.commandSec >= 0 && s.runSec >= 0 ? { commandSec: s.commandSec, runSec: s.runSec } : undefined;
  } catch {
    return undefined;
  }
}

export default function tryGuard(pi: ExtensionAPI) {
  const settings = readTryGuardSettings(process.env[TRY_GUARD_ENV]);
  const started = Date.now();
  pi.on("tool_call", (e) => {
    const ev = e as { toolName: string; input: { command?: unknown; timeout?: unknown } };
    if (ev.toolName !== "bash" && ev.toolName !== "powershell") return undefined;
    if (!settings || ev.toolName === "powershell") return { block: true, reason: "pb's guard has no settings for this shell, so this run has none." };
    const command = String(ev.input.command ?? "");
    const refused = remoteWriteRefusal(command);
    if (refused) return { block: true, reason: `An experiment never writes to a system outside this machine, and this looks like ${refused}. Use a local or scratch copy, or say what you would run and why, so the human can.` };
    const left = settings.runSec > 0 ? Math.max(1, Math.floor(settings.runSec - (Date.now() - started) / 1000)) : undefined;
    const limits = [settings.commandSec > 0 ? settings.commandSec : undefined, left, typeof ev.input.timeout === "number" && ev.input.timeout > 0 ? ev.input.timeout : undefined].filter((x): x is number => x !== undefined);
    if (limits.length) ev.input.timeout = Math.min(...limits);
    ev.input.command = `${scrubPrefix(process.env, [TRY_GUARD_ENV])}${command}`;
    return undefined;
  });
  pi.on("tool_result", (ev) => {
    if (ev.toolName !== "bash") return undefined;
    const text = ev.content.map((c) => (c.type === "text" ? c.text : "")).join("");
    if (!TIMED_OUT.test(text)) return undefined;
    return { content: [...ev.content, { type: "text" as const, text: "\npb stopped this command at its limit. Bound the work (fewer rows, a smaller input, `timeout <seconds>`) rather than retrying it." }] };
  });
}
