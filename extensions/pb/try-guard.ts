/**
 * Loaded only into pb_try's process (`pi -e`), which starts without pb's own extension. The trier works freely
 * in its scratch copy and the temp directories: pipes, scripts, interpreters, the project's own tasks.
 * What `commandRisk` names (a remote write, a tool acting with the user's logins, a change outside the copy, an
 * install, a credential file) is put to the human through Pi's dialog, which pb relays from this process to the
 * session that asked; with nobody to answer, it is refused. Every shell command runs without credentials and with
 * a private home unless the human approved it with their logins, and gets a limit that never outlasts the run.
 * pb hands the settings over in PI_PB_TRY_GUARD; without them the guard fails closed: no shell at all.
 */
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { askSelect } from "./ask.ts";
import { type Risk, type Sandbox, TIMED_OUT, Decisions, commandRisk, sandboxCommand, scrubPrefix, scrubbedEnv } from "./shell-rules.ts";
import { resolveToolPath, tempRoots, writableIn } from "./workspace.ts";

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

const CREDENTIAL_FILE = /(?:^|\/)\.(?:ssh|aws|azure|kube|gnupg|docker|netrc|npmrc|pypirc|pgpass|git-credentials|config\/(?:gh|gcloud|hub|op))(?:\/|$)/;

const real = (p: string): string | undefined => {
  try {
    return fs.realpathSync(p);
  } catch {
    return undefined;
  }
};

/** macOS keeps a per-user cache beside the temp directory; compilers and SDK tools write there. */
const darwinCacheDir = (): string[] => {
  if (process.platform !== "darwin") return [];
  const dir = spawnSync("/usr/bin/getconf", ["DARWIN_USER_CACHE_DIR"], { encoding: "utf8" }).stdout?.trim();
  return dir ? [dir] : [];
};

/** Where the guard lets the trier write: its scratch copy and every temp root. */
export const tryWritableRoots = (cwd: string): string[] => [path.dirname(cwd), ...tempRoots()];

/** Where the OS boundary lets it write: the same folders, plus cache directories no command names itself. */
export const trySandboxRoots = (cwd: string): string[] => [...tryWritableRoots(cwd), ...darwinCacheDir()];

/**
 * The OS sandbox this machine offers, proven to work by running one command in it, or undefined: a missing or
 * broken sandbox (no `bwrap`, user namespaces disabled, a nested sandbox) leaves the guard's rules alone in charge.
 */
export function workingSandbox(writable: string[], protect: string[]): Sandbox | undefined {
  const kind = process.platform === "darwin" && fs.existsSync("/usr/bin/sandbox-exec") ? "sandbox-exec" : process.platform === "linux" ? "bwrap" : undefined;
  if (!kind) return undefined;
  const sandbox: Sandbox = { kind, writable: writable.flatMap((p) => real(p) ?? []), protect: protect.flatMap((p) => real(p) ?? []) };
  const probe = spawnSync("/bin/bash", ["-c", sandboxCommand("true", sandbox)], { stdio: "ignore", timeout: 10_000 });
  return probe.status === 0 ? sandbox : undefined;
}

export default function tryGuard(pi: ExtensionAPI) {
  const settings = readTryGuardSettings(process.env[TRY_GUARD_ENV]);
  const started = Date.now();
  /** Time spent waiting on the human's answers: the run's clock (`runSec`) doesn't count it. */
  let waited = 0;
  // One empty home per run: file-backed logins read from here instead of the user's real config directories.
  const privateHome = fs.mkdtempSync(path.join(os.tmpdir(), "pb-try-home-"));
  process.once("exit", () => fs.rmSync(privateHome, { recursive: true, force: true }));
  // pb_try runs in `<scratch>/project`; the scratch root also holds the copied `<scratch>/sibling-*` repos.
  const cwd = (() => { try { return fs.realpathSync(process.cwd()); } catch { return process.cwd(); } })();
  const writable = writableIn(tryWritableRoots(cwd), settings?.protect ?? []);
  const decisions = new Decisions();
  const sandbox = settings ? workingSandbox(trySandboxRoots(cwd), settings.protect) : undefined;

  const ask = async (ctx: ExtensionContext | undefined, what: string, risk: Risk): Promise<string> => {
    if (!ctx?.hasUI) return REFUSE;
    const options = risk.needsLogins ? [RUN_WITH_LOGINS, REFUSE] : [RUN, REFUSE];
    const askedAt = Date.now();
    // This dialog is relayed to the session that asked, where the notification is sent; pinging here too would ask twice.
    const choice = await decisions.decide("", risk, what, () => askSelect(ctx, { title: `pb_try wants to run ${risk.reason}:\n\n${JSON.stringify(what)}`, options, body: `wants to run a command: ${risk.reason}`, silent: true }));
    waited += Date.now() - askedAt;
    return choice ?? REFUSE;
  };
  const refused = (risk: Risk) => ({ block: true, reason: `The human did not approve ${risk.reason}. Don't look for another way to do it: say in your answer what you would run and why, so the human can.` });

  pi.on("tool_call", async (e, ctx) => {
    const ev = e as { toolName: string; input: { command?: unknown; timeout?: unknown; path?: unknown } };
    if (READ_TOOLS.has(ev.toolName) || WRITE_TOOLS.has(ev.toolName)) {
      const target = typeof ev.input.path === "string" && ev.input.path ? resolveToolPath(cwd, ev.input.path) : cwd;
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
    const risk = commandRisk(command, { cwd, writable, installs: true, credentials: true, env: scrubbedEnv(process.env, [TRY_GUARD_ENV], privateHome) });
    const choice = risk ? await ask(ctx, command, risk) : RUN;
    if (risk && choice === REFUSE) return refused(risk);
    const left = settings.runSec > 0 ? Math.max(1, Math.floor(settings.runSec - (Date.now() - started - waited) / 1000)) : undefined;
    const limits = [settings.commandSec > 0 ? settings.commandSec : undefined, left, typeof ev.input.timeout === "number" && ev.input.timeout > 0 ? ev.input.timeout : undefined].filter((x): x is number => x !== undefined);
    if (limits.length) ev.input.timeout = Math.min(...limits);
    // Approved with the human's logins: the one command that runs with their environment and home.
    const scrubbed = choice === RUN_WITH_LOGINS ? command : `${scrubPrefix(process.env, [TRY_GUARD_ENV], privateHome)}${command}`;
    // What no rule named runs inside the OS boundary: a script that writes where its text doesn't say still can't
    // reach the real workspace. A command the human approved goes where they let it.
    ev.input.command = !risk && sandbox ? sandboxCommand(scrubbed, sandbox) : scrubbed;
    return undefined;
  });
  pi.on("tool_result", (ev) => {
    if (ev.toolName !== "bash") return undefined;
    const text = ev.content.map((c) => (c.type === "text" ? c.text : "")).join("");
    if (!TIMED_OUT.test(text)) return undefined;
    return { content: [...ev.content, { type: "text" as const, text: "\npb stopped this command at its limit. Bound the work (fewer rows, a smaller input, `timeout <seconds>`) rather than retrying it." }] };
  });
}
