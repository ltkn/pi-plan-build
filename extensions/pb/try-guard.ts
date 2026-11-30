/**
 * Loaded only into pb_try's process (`pi -e`), which starts without pb's own extension. Every shell command
 * there runs without credentials, is refused when it would write to a system outside this machine, and gets a
 * limit that never outlasts the run. pb hands the settings over in PI_PB_TRY_GUARD; without them the guard
 * fails closed: no shell at all, rather than an unguarded one.
 */
import { fileURLToPath } from "node:url";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { TIMED_OUT, remoteWriteAtExperiment, remoteWriteRefusal, scrubPrefix } from "./shell-rules.ts";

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

const READ_TOOLS = new Set(["read", "grep", "find", "ls"]);

type ReadResolver = (filePath: string, cwd: string) => Promise<string>;
let resolver: Promise<ReadResolver> | undefined;

/**
 * Pi's read tool resolves its own path (it strips a leading `@`, accepts `file:` URLs and tries macOS name
 * variants), so the guard must judge that same result, not a second resolution of its own. The helper is not
 * exported from the package root: resolve the root through the package's own export, then load the module by
 * file URL. If that is unavailable (a bundled Pi), fall back to the installed path relative to this extension.
 */
function readResolver(): Promise<ReadResolver> {
  resolver ??= (async () => {
    const urls: string[] = [];
    try {
      const entry = import.meta.resolve("@earendil-works/pi-coding-agent");
      urls.push(new URL("../core/tools/path-utils.js", entry).href);
    } catch { /* a bundled Pi may not expose import.meta.resolve; the installed path still works */ }
    try {
      urls.push(new URL("../../node_modules/@earendil-works/pi-coding-agent/dist/core/tools/path-utils.js", import.meta.url).href);
    } catch { /* no file location to derive it from: fail closed below */ }
    for (const url of urls) {
      try {
        if (!fs.existsSync(fileURLToPath(url))) continue;
        const mod = await import(url) as { resolveReadPathAsync?: ReadResolver };
        if (typeof mod.resolveReadPathAsync === "function") return mod.resolveReadPathAsync;
      } catch { /* try the next location */ }
    }
    throw new Error("pb's guard could not load Pi's read path resolver");
  })();
  return resolver;
}

/** A read-only tool may not reach outside the scratch copy: no absolute path, `..`, `~`, `file:`, `/proc`, `/sys`, `/dev`, or link out. */
export async function readConfined(root: string, cwd: string, p: unknown): Promise<boolean> {
  if (typeof p !== "string" || p === "" || p === ".") return true;
  // Pi turns `file:` URLs into absolute paths; a shell-shaped URL never belongs in a scratch-relative read.
  if (/^file:/i.test(p.trim())) return false;
  const resolve = await readResolver();
  // Paths are relative to the trier's cwd (`<scratch>/project`), not to the confining scratch root.
  const abs = await resolve(p, cwd);
  let real = abs;
  try { real = fs.realpathSync(abs); } catch { /* not created yet: resolve nearest existing ancestor */ let at = abs; const rest: string[] = []; while (!fs.existsSync(at) && path.dirname(at) !== at) { rest.unshift(path.basename(at)); at = path.dirname(at); } try { real = path.join(fs.realpathSync(at), ...rest); } catch { real = abs; } }
  const rel = path.relative(root, real);
  if (rel.startsWith("..") || path.isAbsolute(rel)) return false;
  // Kernel/credential pseudo-filesystems are never inside a scratch copy; refuse even if mounted under root.
  if (real === "/proc" || real === "/sys" || real === "/dev" || real.startsWith("/proc/") || real.startsWith("/sys/") || real.startsWith("/dev/")) return false;
  return true;
}

export default function tryGuard(pi: ExtensionAPI) {
  const settings = readTryGuardSettings(process.env[TRY_GUARD_ENV]);
  const started = Date.now();
  // One empty home per run: file-backed logins read from here instead of the user's real config directories.
  const privateHome = fs.mkdtempSync(path.join(os.tmpdir(), "pb-try-home-"));
  // pb_try runs in `<scratch>/project`; the scratch root also holds the copied `<scratch>/sibling-*` repos.
  const cwd = (() => { try { return fs.realpathSync(process.cwd()); } catch { return process.cwd(); } })();
  const root = path.dirname(cwd);
  pi.on("tool_call", async (e) => {
    const ev = e as { toolName: string; input: { command?: unknown; timeout?: unknown; path?: unknown } };
    // pb_try is a scratch copy, not a sandbox; still, read-only tools can't reach outside it for secrets.
    if (READ_TOOLS.has(ev.toolName)) {
      let confined = false;
      try { confined = await readConfined(root, cwd, ev.input.path); } catch { confined = false; }
      if (!confined) return { block: true, reason: "pb_try keeps reads inside the scratch copy; no absolute path, `..`, `~`, `file:`, `/proc`, `/sys`, `/dev`, or link out." };
      return undefined;
    }
    if (ev.toolName !== "bash" && ev.toolName !== "powershell") return undefined;
    if (!settings || ev.toolName === "powershell") return { block: true, reason: "pb's guard has no settings for this shell, so this run has none." };
    const command = String(ev.input.command ?? "");
    const refused = remoteWriteAtExperiment(command) ?? remoteWriteRefusal(command);
    if (refused) return { block: true, reason: `An experiment never writes to a system outside this machine, and this looks like ${refused}. Use a local or scratch copy, or say what you would run and why, so the human can.` };
    const left = settings.runSec > 0 ? Math.max(1, Math.floor(settings.runSec - (Date.now() - started) / 1000)) : undefined;
    const limits = [settings.commandSec > 0 ? settings.commandSec : undefined, left, typeof ev.input.timeout === "number" && ev.input.timeout > 0 ? ev.input.timeout : undefined].filter((x): x is number => x !== undefined);
    if (limits.length) ev.input.timeout = Math.min(...limits);
    ev.input.command = `${scrubPrefix(process.env, [TRY_GUARD_ENV], privateHome)}${command}`;
    return undefined;
  });
  pi.on("tool_result", (ev) => {
    if (ev.toolName !== "bash") return undefined;
    const text = ev.content.map((c) => (c.type === "text" ? c.text : "")).join("");
    if (!TIMED_OUT.test(text)) return undefined;
    return { content: [...ev.content, { type: "text" as const, text: "\npb stopped this command at its limit. Bound the work (fewer rows, a smaller input, `timeout <seconds>`) rather than retrying it." }] };
  });
}
