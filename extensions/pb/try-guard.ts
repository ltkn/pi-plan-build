/**
 * Loaded only into pb_try's process (`pi -e`), which starts without pb's own extension. The trier works freely
 * in its scratch copy and the system temp directory: pipes, scripts, interpreters, the project's own tasks.
 * What `commandRisk` names (a remote write, a tool acting with the user's logins, a change outside the copy, an
 * install, a credential file) is put to the human through Pi's dialog, which pb relays from this process to the
 * session that asked; with nobody to answer, it is refused. Every shell command runs without credentials and with
 * a private home unless the human approved it with their logins, and gets a limit that never outlasts the run.
 * pb hands the settings over in PI_PB_TRY_GUARD; without them the guard fails closed: no shell at all.
 */
import { fileURLToPath } from "node:url";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { type Risk, TIMED_OUT, commandRisk, scrubPrefix } from "./shell-rules.ts";
import { writableIn } from "./workspace.ts";

export const TRY_GUARD_ENV = "PI_PB_TRY_GUARD";

/** The guard as an absolute path for `pi -e`. */
export const TRY_GUARD_EXTENSION = fileURLToPath(new URL("./try-guard.ts", import.meta.url));

export interface TryGuardSettings {
  /** one command's limit, in seconds (0 = none) */
  commandSec: number;
  /** the whole run's limit, in seconds (0 = none) */
  runSec: number;
  /** the real workspace's repositories: never changed without asking, even when they sit in the temp directory */
  protect: string[];
}

export function readTryGuardSettings(raw: string | undefined): TryGuardSettings | undefined {
  try {
    const s = JSON.parse(raw ?? "") as Partial<TryGuardSettings>;
    const protect = Array.isArray(s.protect) && s.protect.every((p) => typeof p === "string" && path.isAbsolute(p)) ? s.protect : undefined;
    return typeof s.commandSec === "number" && typeof s.runSec === "number" && s.commandSec >= 0 && s.runSec >= 0 && protect ? { commandSec: s.commandSec, runSec: s.runSec, protect } : undefined;
  } catch {
    return undefined;
  }
}

const READ_TOOLS = new Set(["read", "grep", "find", "ls"]);
const WRITE_TOOLS = new Set(["write", "edit"]);

/** What the human may answer. Logins are offered only for a command that needs them to do anything at all. */
export const RUN = "Run it";
export const RUN_WITH_LOGINS = "Run it with my logins";
export const REFUSE = "Refuse";

/** A path argument as Pi's own tools resolve it: a leading `@` dropped, `~` expanded, relative to the cwd. */
const toolPath = (cwd: string, p: string): string => {
  const plain = p.startsWith("@") ? p.slice(1) : p;
  const expanded = plain === "~" ? os.homedir() : plain.startsWith("~/") ? path.join(os.homedir(), plain.slice(2)) : plain;
  return expanded.startsWith("file:") ? fileURLToPath(expanded) : path.resolve(cwd, expanded);
};

const CREDENTIAL_FILE = /(?:^|\/)\.(?:ssh|aws|azure|kube|gnupg|docker|netrc|npmrc|pypirc|pgpass|git-credentials|config\/(?:gh|gcloud|hub|op))(?:\/|$)/;

export default function tryGuard(pi: ExtensionAPI) {
  const settings = readTryGuardSettings(process.env[TRY_GUARD_ENV]);
  const started = Date.now();
  // One empty home per run: file-backed logins read from here instead of the user's real config directories.
  const privateHome = fs.mkdtempSync(path.join(os.tmpdir(), "pb-try-home-"));
  // pb_try runs in `<scratch>/project`; the scratch root also holds the copied `<scratch>/sibling-*` repos.
  const cwd = (() => { try { return fs.realpathSync(process.cwd()); } catch { return process.cwd(); } })();
  const writable = writableIn([path.dirname(cwd), os.tmpdir()], settings?.protect ?? []);
  /** Commands the human already answered in this run, so one decision is never asked twice. */
  const answered = new Map<string, string>();

  const ask = async (ctx: ExtensionContext | undefined, what: string, risk: Risk): Promise<string> => {
    const key = `${risk.reason}\0${what}`;
    const known = answered.get(key);
    if (known) return known;
    if (!ctx?.hasUI) return REFUSE;
    const options = risk.needsLogins ? [RUN_WITH_LOGINS, REFUSE] : [RUN, REFUSE];
    const choice = (await ctx.ui.select(`pb_try wants to run ${risk.reason}:\n\n${what}`, options)) ?? REFUSE;
    answered.set(key, choice);
    return choice;
  };
  const refused = (risk: Risk) => ({ block: true, reason: `The human did not approve ${risk.reason}. Don't look for another way to do it: say in your answer what you would run and why, so the human can.` });

  pi.on("tool_call", async (e, ctx) => {
    const ev = e as { toolName: string; input: { command?: unknown; timeout?: unknown; path?: unknown } };
    if (READ_TOOLS.has(ev.toolName) || WRITE_TOOLS.has(ev.toolName)) {
      const target = typeof ev.input.path === "string" && ev.input.path ? toolPath(cwd, ev.input.path) : cwd;
      const risk: Risk | undefined = CREDENTIAL_FILE.test(target)
        ? { reason: `a read of ${target}, which holds credentials`, needsLogins: false }
        : WRITE_TOOLS.has(ev.toolName) && !writable(target)
          ? { reason: `a change to ${target}, outside the scratch copy`, needsLogins: false }
          : undefined;
      if (risk && (await ask(ctx, `${ev.toolName} ${target}`, risk)) === REFUSE) return refused(risk);
      return undefined;
    }
    if (ev.toolName !== "bash" && ev.toolName !== "powershell") return undefined;
    if (!settings || ev.toolName === "powershell") return { block: true, reason: "pb's guard has no settings for this shell, so this run has none." };
    const command = String(ev.input.command ?? "");
    const risk = commandRisk(command, { cwd, writable, installs: true, credentials: true });
    const choice = risk ? await ask(ctx, command, risk) : RUN;
    if (risk && choice === REFUSE) return refused(risk);
    const left = settings.runSec > 0 ? Math.max(1, Math.floor(settings.runSec - (Date.now() - started) / 1000)) : undefined;
    const limits = [settings.commandSec > 0 ? settings.commandSec : undefined, left, typeof ev.input.timeout === "number" && ev.input.timeout > 0 ? ev.input.timeout : undefined].filter((x): x is number => x !== undefined);
    if (limits.length) ev.input.timeout = Math.min(...limits);
    // Approved with the human's logins: the one command that runs with their environment and home.
    if (choice !== RUN_WITH_LOGINS) ev.input.command = `${scrubPrefix(process.env, [TRY_GUARD_ENV], privateHome)}${command}`;
    return undefined;
  });
  pi.on("tool_result", (ev) => {
    if (ev.toolName !== "bash") return undefined;
    const text = ev.content.map((c) => (c.type === "text" ? c.text : "")).join("");
    if (!TIMED_OUT.test(text)) return undefined;
    return { content: [...ev.content, { type: "text" as const, text: "\npb stopped this command at its limit. Bound the work (fewer rows, a smaller input, `timeout <seconds>`) rather than retrying it." }] };
  });
}
