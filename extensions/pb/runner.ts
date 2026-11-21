/**
 * Fresh-context runner: the explorer, the reviewer, the abuse pass, the verifier and the cartographer
 * each run as a separate `pi` process with no history. It only knows what the brief and the repo tell it.
 * Its session is saved (when a directory is given), so you can open the whole run afterwards.
 */
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { VERSION } from "@earendil-works/pi-coding-agent";
import { GUARD_ENV, GUARD_EXTENSION } from "./fresh-guard.ts";

/** MCP is a built-in extension that `--no-extensions` does not stop; Pi 1.0.4 added `--no-mcp` to turn it off. */
const NO_MCP_FROM = "1.0.4";

/** True when the running Pi's `VERSION` (e.g. "1.5.0") is at least `need`. A prerelease suffix parses as its triple. */
export const piAtLeast = (need: string): boolean => {
  const nums = (v: string) => v.split(".").map((n) => Number.parseInt(n, 10) || 0);
  const have = nums(VERSION ?? "");
  const want = nums(need);
  for (let i = 0; i < Math.max(have.length, want.length); i++) {
    if ((have[i] ?? 0) !== (want[i] ?? 0)) return (have[i] ?? 0) > (want[i] ?? 0);
  }
  return true;
};

export interface RunOptions {
  cwd: string;
  role: string;
  systemPrompt: string;
  /** attached as a file */
  brief: string;
  /** The user message sent with the attached brief: what to do with it. */
  prompt: string;
  tools: string[];
  /** extensions to load explicitly (e.g. the reviewer's reporting tools); everything else stays off */
  extensions?: string[];
  model?: string;
  thinking?: string;
  /** Cap on concurrent fresh runs, from the config's `maxConcurrent` (0 = uncapped); the PI_PB_MAX_CONCURRENT env var outranks it; unset = uncapped. */
  maxConcurrent?: number;
  /**
   * Wall-clock limit for the spawned run, from the config's `probeTimeoutSec` (0/unset = no limit).
   * The clock starts once the run holds a concurrency slot, not while it queues: a probe waiting
   * behind a sibling has not run yet. On expiry the process group is killed like an abort, but the
   * result says `timedOut` so the caller can name the limit instead of reading as a user stop.
   */
  timeoutMs?: number;
  /**
   * Stop the run after this long without progress (a tool call or a finished message; streamed text alone is not
   * progress): a run that keeps working is never stopped by it, a stuck one is. Its clock starts with the run's.
   */
  idleMs?: number;
  /** extra environment for the spawned process (merged over pb's own), e.g. the fresh-guard settings */
  env?: Record<string, string>;
  signal?: AbortSignal;
  /** Each tool call the fresh model makes, as it happens: the action in words (`describeCall`) and the call itself. */
  onActivity?: (line: string, call: ToolCall) => void;
  /** The run's tokens so far, after each of its messages. */
  onUsage?: (tokens: { input: number; output: number; cacheRead: number; cacheWrite: number }) => void;
  /** The file the run's session is saved to, as soon as it exists (with `sessionDir`). */
  onSession?: (file: string) => void;
  /** The model's current message (text and thinking) as it's written. */
  onText?: (text: string) => void;
  /** Save the run's session here, to open it later with `pi --session <file>`; unset = not saved. */
  sessionDir?: string;
}

export interface ToolCall {
  name: string;
  arguments: Record<string, unknown>;
}

export interface RunResult {
  text: string; // final assistant text
  /** every tool call the model made, in order (the structured channel for reviewer and verifier) */
  toolCalls: ToolCall[];
  stopReason?: string;
  error?: string;
  exitCode: number;
  cost: number;
  turns: number;
  /** token usage summed over all turns; peakContext = the largest prompt one turn sent (how full the context got) */
  tokens: { input: number; output: number; cacheRead: number; cacheWrite: number; peakContext: number };
  /** wall-clock duration of the call */
  ms: number;
  aborted: boolean;
  /** stopped because `timeoutMs` or `idleMs` passed, not because the caller aborted */
  timedOut: boolean;
  /** which limit stopped it: the run's total time, or its time without progress */
  timedOutBy?: "time" | "idle";
  /** the saved session file (with sessionDir) */
  sessionFile?: string;
}

/**
 * Concurrent fresh runs all land on the same engine, and every admitted
 * prompt holds KV memory for its whole lifetime: cap how many spawned `pi`
 * processes run at once. FIFO queue — queued tasks start as a running
 * sibling exits. pb's built-in default is uncapped; the config's
 * `maxConcurrent` sets a cap (project-level, or machine-wide in
 * ~/.pi/agent/pb/config.json), and the PI_PB_MAX_CONCURRENT env var
 * outranks both; 0 disables the cap.
 */
const DEFAULT_CONCURRENCY = 0;

function concurrencyLimit(configured?: number): number | null {
  const raw = process.env.PI_PB_MAX_CONCURRENT?.trim();
  const envOk = raw !== undefined && raw !== "" && Number.isFinite(Number(raw)) && Number(raw) >= 0;
  const n = envOk
    ? Number(raw) // env wins, even against a config value
    : typeof configured === "number" && Number.isFinite(configured) && configured >= 0
      ? configured
      : DEFAULT_CONCURRENCY; // pb's built-in default when neither the env nor the config spoke
  return n === 0 ? null : Math.max(1, Math.floor(n)); // 0 = uncapped, in every source
}

let activeRuns = 0;
/** Callers waiting for a slot; `gone` says a waiter left (aborted) before it could be woken. */
interface Waiter {
  wake: () => void;
  gone: () => boolean;
}
const waitingSlots: Waiter[] = [];

/** A freed slot goes to the first waiter still waiting: aborted ones are dropped, not woken. */
function wakeNextWaiting(): void {
  while (waitingSlots.length) {
    const waiter = waitingSlots.shift()!;
    if (waiter.gone()) continue;
    waiter.wake();
    return;
  }
}

async function acquireRunSlot(signal?: AbortSignal, configured?: number): Promise<(() => void) | null> {
  const limit = concurrencyLimit(configured);
  if (limit === null) return () => {};
  while (activeRuns >= limit) {
    if (signal?.aborted) return null;
    let onAbort: (() => void) | undefined;
    let leaving = false;
    // One release wakes exactly one waiter: an aborted one still in the queue would eat
    // that wakeup and strand everyone behind it, so it leaves — and is skipped meanwhile.
    const waiter: Waiter = { wake: () => {}, gone: () => leaving || !!signal?.aborted };
    const queued = new Promise<void>((resolve) => {
      waiter.wake = resolve;
      waitingSlots.push(waiter);
    });
    const race = signal
      ? new Promise<never>((_, reject) => {
          onAbort = () => reject(new Error("stopped while queued"));
          signal.addEventListener("abort", onAbort, { once: true });
        })
      : undefined;
    try {
      await (race ? Promise.race([queued, race]) : queued);
    } catch {
      leaving = true; // the caller's signal aborted while queued
      const i = waitingSlots.indexOf(waiter);
      if (i >= 0) waitingSlots.splice(i, 1);
      return null;
    } finally {
      if (onAbort) signal?.removeEventListener("abort", onAbort);
    }
  }
  activeRuns++;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    activeRuns--;
    wakeNextWaiting();
  };
}

function piInvocation(args: string[]): { command: string; args: string[] } {
  // Override for custom installs and for the test suite's mock.
  const override = process.env.PI_PB_PI_COMMAND;
  if (override) return { command: override, args };
  // Same resolution strategy as Pi's own subagent example.
  const script = process.argv[1];
  if (script && !script.startsWith("/$bunfs/root/") && fs.existsSync(script)) {
    // The extension may be embedded in another JS host (a different CLI, a test runner):
    // only reuse the entry script when it is Pi's own, otherwise the host would get Pi's args.
    const base = path.basename(script).toLowerCase();
    if (/^pi(\.(mjs|cjs|js|ts|exe))?$/.test(base)) return { command: process.execPath, args: [script, ...args] };
  }
  const exe = path.basename(process.execPath).toLowerCase();
  if (!/^(node|bun)(\.exe)?$/.test(exe)) return { command: process.execPath, args };
  return { command: "pi", args };
}

/** A fresh run's tokens and cost as an event records them, in the field names stats read for every role. */
export const runUsage = (r: RunResult) => ({ input: r.tokens.input, output: r.tokens.output, cacheRead: r.tokens.cacheRead, cacheWrite: r.tokens.cacheWrite, cost: r.cost });

/** One-line live activity for fresh runs: what is being searched, and where. */
/**
 * A tool call as a person reads it: the tool and its target, paths relative to the project, a shell command
 * without its leading `cd …&&` and capped. "read extensions/pb/store.ts", "grep ReviewState in extensions/pb".
 */
export function describeCall(call: ToolCall, cwd = ""): string {
  const str = (v: unknown) => (typeof v === "string" ? v : "");
  // The project as given and as the run sees it (a linked folder, like macOS's /var → /private/var).
  const roots = cwd ? [...new Set([cwd, realPath(cwd)].map((r) => `${r.replace(/\/+$/, "")}/`))] : [];
  const rel = (p: string) => {
    for (const root of roots) {
      if (p.startsWith(root)) return p.slice(root.length);
      if (`${p}/` === root) return ".";
    }
    return p;
  };
  const capped = (s: string) => (s.length > 100 ? `${s.slice(0, 99)}…` : s);
  const a = call.arguments;
  const at = rel(str(a.path ?? a.file_path));
  const pattern = str(a.pattern).replace(/\s+/g, " ");
  if (call.name === "bash") {
    let cmd = str(a.command).replace(/\s+/g, " ").trim();
    for (;;) {
      const next = cmd.replace(/^cd \S+ && /, "");
      if (next === cmd) break;
      cmd = next;
    }
    return capped(roots.reduce((c, root) => c.split(root).join(""), cmd));
  }
  if (call.name === "read") return capped(`read ${at}`);
  if (call.name === "grep" || call.name === "find") return capped(`${call.name} ${pattern}${at ? ` in ${at}` : ""}`);
  if (call.name === "ls") return capped(`ls ${at || "."}`);
  if (/^(pb_)?report_/.test(call.name)) return "writing its report";
  return capped(`${call.name} ${pattern || at}`.trim());
}

async function runFreshUncapped(o: RunOptions): Promise<RunResult> {
  const tmp = await fs.promises.mkdtemp(path.join(os.tmpdir(), `pi-pb-${o.role}-`));
  const sysFile = path.join(tmp, "system.md");
  const briefFile = path.join(tmp, "brief.md");
  await fs.promises.writeFile(sysFile, o.systemPrompt, { mode: 0o600 });
  await fs.promises.writeFile(briefFile, o.brief, { mode: 0o600 });

  const args = ["--mode", "json", "-p", ...(o.sessionDir ? ["--session-dir", o.sessionDir] : ["--no-session"]), "--no-extensions"];
  // A restricted role must not carry the user's MCP servers: they would be spawned (and, since
  // 1.0.4, their tools kept by `--tools`) inside a process that is meant to see only the brief.
  // Skipped on an older Pi only because an unknown flag would fail every run; the floor is 1.5.
  if (piAtLeast(NO_MCP_FROM)) args.push("--no-mcp");
  for (const e of o.extensions ?? []) args.push("-e", e);
  if (o.model) args.push("--model", o.model);
  if (o.thinking) args.push("--thinking", o.thinking);
  if (o.tools.length) args.push("--tools", o.tools.join(","));
  else args.push("--no-tools"); // an empty allowlist means none: omitting the flag would leave Pi's defaults on
  args.push("--append-system-prompt", sysFile, `@${briefFile}`, o.prompt);

  const started = Date.now();
  let sessionId: string | undefined;
  let sessionNamed = false;
  let streaming = "";
  const res: RunResult = {
    text: "",
    toolCalls: [],
    exitCode: 0,
    cost: 0,
    turns: 0,
    tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, peakContext: 0 },
    ms: 0,
    aborted: false,
    timedOut: false,
  };

  try {
    res.exitCode = await new Promise<number>((resolve) => {
      const inv = piInvocation(args);
      const posix = process.platform !== "win32";
      const proc = spawn(inv.command, inv.args, { cwd: o.cwd, shell: false, stdio: ["ignore", "pipe", "pipe"], detached: posix, ...(o.env ? { env: { ...process.env, ...o.env } } : {}) });
      let buf = "";
      let stderr = "";
      let closed = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let idleTimer: ReturnType<typeof setTimeout> | undefined;
      // Hoisted so the line parser above can call it before this point in the source runs.
      function armIdle() {
        if (!o.idleMs || o.idleMs <= 0 || closed || o.signal?.aborted) return;
        if (idleTimer !== undefined) clearTimeout(idleTimer);
        idleTimer = setTimeout(() => {
          res.timedOut = true;
          res.timedOutBy ??= "idle";
          kill();
        }, o.idleMs);
      }

      const onLine = (line: string) => {
        if (!line.trim()) return;
        let ev: any;
        try {
          ev = JSON.parse(line);
        } catch {
          return;
        }
        if (ev.type === "session") sessionId = ev.id ?? ev.sessionId ?? ev.session_id;
        if (ev.type !== "message_update") armIdle(); // progress: a tool call, a result, a finished message
        // The run's file, named as soon as Pi has written it: the whole transcript, to follow while it runs.
        if (!sessionNamed && o.onSession && o.sessionDir && sessionId && ev.type !== "message_update") {
          const file = sessionFileIn(o.sessionDir, sessionId);
          if (file) {
            sessionNamed = true;
            o.onSession(file);
          }
        }
        if (ev.type === "message_update") {
          const d = ev.assistantMessageEvent;
          if ((d?.type === "text_delta" || d?.type === "thinking_delta") && typeof d.delta === "string") {
            streaming += d.delta;
            o.onText?.(streaming);
          }
          return;
        }
        if (ev.type !== "message_end" || ev.message?.role !== "assistant") return;
        streaming = "";
        const m = ev.message;
        res.turns++;
        res.cost += m.usage?.cost?.total ?? (typeof m.usage?.cost === "number" ? m.usage.cost : 0);
        const u = m.usage ?? {};
        const t = res.tokens;
        t.input += u.input ?? u.inputTokens ?? u.prompt_tokens ?? 0;
        t.output += u.output ?? u.outputTokens ?? u.completion_tokens ?? 0;
        t.cacheRead += u.cacheRead ?? u.cached_tokens ?? 0;
        t.cacheWrite += u.cacheWrite ?? 0;
        t.peakContext = Math.max(t.peakContext, (u.input ?? 0) + (u.cacheRead ?? 0) + (u.cacheWrite ?? 0));
        o.onUsage?.({ input: t.input, output: t.output, cacheRead: t.cacheRead, cacheWrite: t.cacheWrite });
        if (m.stopReason) res.stopReason = m.stopReason;
        if (m.errorMessage) res.error = m.errorMessage;
        const texts: string[] = [];
        for (const part of m.content ?? []) {
          if (part.type === "text" && part.text?.trim()) texts.push(part.text);
          else if (part.type === "toolCall") {
            const call = { name: part.name, arguments: part.arguments ?? {} };
            res.toolCalls.push(call);
            o.onActivity?.(describeCall(call, o.cwd), call);
          }
        }
        // Every message's text is kept: answers routinely span turns (analysis, calls, conclusion).
        if (texts.length) res.text = res.text ? `${res.text}\n${texts.join("\n")}` : texts.join("\n");
      };

      proc.stdout.on("data", (d) => {
        buf += d.toString();
        const lines = buf.split("\n");
        buf = lines.pop() ?? "";
        for (const l of lines) onLine(l);
      });
      proc.stderr.on("data", (d) => {
        stderr += d.toString();
      });
      proc.on("close", (code, signal) => {
        closed = true;
        if (timer) clearTimeout(timer);
        if (idleTimer) clearTimeout(idleTimer);
        if (o.signal) o.signal.removeEventListener("abort", kill);
        if (buf.trim()) onLine(buf);
        if (res.aborted) return resolve(1);
        if (signal) {
          res.error = res.error || `killed by ${signal}${stderr.trim() ? `: ${stderr.trim().slice(-2000)}` : ""}`;
          return resolve(1);
        }
        if ((code ?? 1) !== 0 && !res.error) res.error = stderr.trim().slice(-2000) || `exit code ${code}`;
        resolve(code ?? 1);
      });
      proc.on("error", (e) => {
        closed = true;
        if (timer) clearTimeout(timer);
        if (idleTimer) clearTimeout(idleTimer);
        if (o.signal) o.signal.removeEventListener("abort", kill);
        res.error = e.message;
        resolve(1);
      });
      const kill = () => {
        if (timer) {
          clearTimeout(timer);
          timer = undefined;
        }
        if (idleTimer) {
          clearTimeout(idleTimer);
          idleTimer = undefined;
        }
        if (closed) return;
        res.aborted = true;
        try {
          // Kill the whole process group so grandchildren don't outlive the abort (verify.ts kills the same way).
          if (posix && proc.pid) process.kill(-proc.pid, "SIGTERM");
          else proc.kill("SIGTERM");
        } catch {
          /* ignore */
        }
        setTimeout(() => {
          if (!closed) {
            try {
              if (posix && proc.pid) process.kill(-proc.pid, "SIGKILL");
              else proc.kill("SIGKILL");
            } catch {
              /* ignore */
            }
          }
        }, 5000);
      };
      if (o.signal) {
        if (o.signal.aborted) kill();
        else o.signal.addEventListener("abort", kill, { once: true });
      }
      if (o.timeoutMs && o.timeoutMs > 0 && !o.signal?.aborted) {
        timer = setTimeout(() => {
          res.timedOut = true;
          res.timedOutBy ??= "time";
          kill();
        }, o.timeoutMs);
      }
      armIdle();
    });
  } finally {
    await fs.promises.rm(tmp, { recursive: true, force: true }).catch(() => {});
  }
  res.ms = Date.now() - started;
  if (o.sessionDir && sessionId) res.sessionFile = sessionFileIn(o.sessionDir, sessionId);
  return res;
}

const realPath = (p: string) => {
  try {
    return fs.realpathSync(p);
  } catch {
    return p;
  }
};

/** The session file Pi saved for this id in `dir`: named by the id exactly, or the one file whose name holds it. */
function sessionFileIn(dir: string, id: string): string | undefined {
  let files: string[];
  try {
    files = fs.readdirSync(dir);
  } catch {
    return undefined;
  }
  const exact = files.find((f) => f === `${id}.jsonl`);
  const contains = files.filter((f) => f.endsWith(".jsonl") && f.includes(id));
  const file = exact ?? (contains.length === 1 ? contains[0] : undefined);
  return file ? path.join(dir, file) : undefined;
}

/** The run's usage in Pi's shape, so a tool that made the call can report it and session totals stay right. */
export function usageOf(r: RunResult) {
  const t = r.tokens;
  return {
    input: t.input,
    output: t.output,
    cacheRead: t.cacheRead,
    cacheWrite: t.cacheWrite,
    totalTokens: t.input + t.output + t.cacheRead + t.cacheWrite,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: r.cost },
  };
}

/**
 * Fresh-context runner with the concurrency cap applied: at most
 * PI_PB_MAX_CONCURRENT spawned `pi` processes (the config's `maxConcurrent`
 * when it set a cap; built-in default uncapped) run at once, the rest queue
 * FIFO and start as a running sibling exits. Aborting the caller's signal
 * while queued stops before any process starts.
 */
export async function runFresh(o: RunOptions): Promise<RunResult> {
  // A shell in a fresh process has no pb hook: it is safe only through fresh-guard.ts. Refuse the launch rather
  // than trusting each caller to remember the guard — this is the one place every role passes through.
  if (o.tools.some((t) => t === "bash" || t === "powershell")) {
    const settings = o.env?.[GUARD_ENV];
    if (!o.extensions?.includes(GUARD_EXTENSION) || typeof settings !== "string" || !settings.trim())
      throw new Error(`A fresh run with a shell must load fresh-guard.ts and pass its settings in ${GUARD_ENV} (spread guarded(role, cwd, store) into the options).`);
  }
  const release = await acquireRunSlot(o.signal, o.maxConcurrent);
  if (release === null) {
    return {
      text: "",
      toolCalls: [],
      exitCode: 1,
      cost: 0,
      turns: 0,
      tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, peakContext: 0 },
      ms: 0,
      aborted: true,
      timedOut: false,
    };
  }
  try {
    return await runFreshUncapped(o);
  } finally {
    release();
  }
}
