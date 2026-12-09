/**
 * The fresh roles (the reviewer, pb_explore, pb_try) each run as a separate `pi` process with no history: each
 * knows only what its brief and the repository tell it. Only pb_try gets a shell, and only through its guard:
 * this is the one place every fresh run passes through, so a run with a shell and no guard is refused here.
 */
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { appendLog } from "./change.ts";
import { TRY_GUARD_ENV, TRY_GUARD_EXTENSION, readTryGuardSettings } from "./try-guard.ts";
import { projectContextIndex } from "./workspace.ts";


/** Extension UI requests Pi doesn't wait on: status lines, widgets, titles, notices. */
const FIRE_AND_FORGET = new Set(["notify", "setStatus", "setWidget", "setTitle", "set_editor_text"]);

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
  /** Wall-clock limit for the run (0/unset = none); on expiry the process group is killed and `timedOut` says so. */
  timeoutMs?: number;
  /** extra environment for the spawned process, merged over pb's own: the guard's settings */
  env?: Record<string, string>;
  /**
   * Stop the run after this long without any sign of life: no streamed token, no event, and no tool still running
   * (a running command has its own limit). A slow model that keeps working is never stopped by it; a hung one is.
   */
  idleMs?: number;
  /** Stop the run once the model asks for more tool calls than this: work bounded by steps, whatever the model's speed. */
  maxToolCalls?: number;
  /**
   * When `maxToolCalls` is reached, send this message once as a steer instead of stopping, and let `grace` more
   * tool calls after it: a run that spent its budget on analysis still gets to finish its one required output.
   * Only the run's own final action justifies it, which is why the caller writes the message.
   */
  finalTurn?: { message: string; grace: number };
  signal?: AbortSignal;
  /** Each tool call the fresh model makes, as it happens: the action in words (`describeCall`) and the call itself. */
  onActivity?: (line: string, call: ToolCall, step?: { step: number; max?: number }) => void;
  /** The run's tokens so far, after each of its messages. */
  onUsage?: (tokens: { input: number; output: number; cacheRead: number; cacheWrite: number }) => void;
  /** The file the run's session is saved to, as soon as it exists (with `sessionDir`). */
  onSession?: (file: string) => void;
  /** The model's current message (text and thinking) as it's written. */
  onText?: (text: string) => void;
  /** Save the run's session here, to open it later with `pi --session <file>`; unset = not saved. */
  sessionDir?: string;
  /**
   * Answers the run's own extension dialogs (its guard asking the human). With it, the run is driven over Pi's RPC
   * protocol so a dialog can reach the caller; a dialog it can't answer is cancelled. Without it, the run has no UI.
   */
  ask?: (dialog: Dialog) => Promise<string | boolean | undefined>;
}

/** A dialog the fresh run's extension opened: a choice among options, or a yes/no. */
export type Dialog = { method: "select"; title: string; options: string[] } | { method: "confirm"; title: string; message: string };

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
  /** cost summed over all turns, by kind, where providers reported the breakdown */
  costs: { input: number; output: number; cacheRead: number; cacheWrite: number };
  /** provider and model the run's messages came from (last wins), when the stream named them */
  provider?: string;
  model?: string;
  /** wall-clock duration of the call */
  ms: number;
  /** the caller's signal stopped it */
  aborted: boolean;
  /** a limit stopped it: the run's total time, its time without any sign of life, or its tool-call budget */
  stoppedBy?: "time" | "idle" | "steps";
  /** the saved session file (with sessionDir) */
  sessionFile?: string;
}

/** What one fresh run cost, as the ledgers record it: `RunResult` whole, or the same read back from a reviewer. */
export type RunUsage = Pick<RunResult, "tokens" | "cost" | "costs" | "provider" | "model" | "turns" | "ms" | "stoppedBy">;

/**
 * Records one fresh run in both ledgers that read it: pb's own log (the final report's cost line sums it) and
 * the caller session's usage via `pi.appendUsage` (Pi 1.8+: footer cost and `/session` stats count a subagent's
 * spend; on Pi 1.7 the log alone stands). `cwd` is the real project, never the run's scratch copy.
 */
export function recordFreshRun(pi: ExtensionAPI, cwd: string, role: string, r: RunUsage): void {
  appendLog(cwd, {
    type: "run",
    role,
    ...(r.provider ? { provider: r.provider } : {}),
    ...(r.model ? { model: r.model } : {}),
    input: r.tokens.input,
    output: r.tokens.output,
    cacheRead: r.tokens.cacheRead,
    cacheWrite: r.tokens.cacheWrite,
    peakContext: r.tokens.peakContext,
    cost: r.cost,
    turns: r.turns,
    ms: r.ms,
    ...(r.stoppedBy ? { stoppedBy: r.stoppedBy } : {}),
  });
  if (r.provider && r.model)
    pi.appendUsage?.({
      kind: "pb",
      provider: r.provider,
      model: r.model,
      usage: {
        input: r.tokens.input,
        output: r.tokens.output,
        cacheRead: r.tokens.cacheRead,
        cacheWrite: r.tokens.cacheWrite,
        totalTokens: r.tokens.input + r.tokens.output + r.tokens.cacheRead + r.tokens.cacheWrite,
        cost: { input: r.costs.input, output: r.costs.output, cacheRead: r.costs.cacheRead, cacheWrite: r.costs.cacheWrite, total: r.cost },
      },
      note: role,
    });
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

async function runFreshProcess(o: RunOptions): Promise<RunResult> {
  const tmp = await fs.promises.mkdtemp(path.join(os.tmpdir(), `pi-pb-${o.role}-`));
  const sysFile = path.join(tmp, "system.md");
  const briefFile = path.join(tmp, "brief.md");
  // The run's own prompt replaces Pi's (`--system-prompt` below), so the project context Pi would have
  // injected whole (`--no-context-files`) arrives as a bounded headings index the role reads selectively.
  const contextIndex = projectContextIndex(o.cwd);
  await fs.promises.writeFile(sysFile, contextIndex ? `${o.systemPrompt}\n\n${contextIndex}` : o.systemPrompt, { mode: 0o600 });
  await fs.promises.writeFile(briefFile, o.brief, { mode: 0o600 });

  // A dialog or a steering message both need the run's input to stay open, which is what RPC is for.
  const rpc = !!o.ask || !!o.finalTurn;
  const args = [...(rpc ? ["--mode", "rpc"] : ["--mode", "json", "-p"]), ...(o.sessionDir ? ["--session-dir", o.sessionDir] : ["--no-session"]), "--no-extensions"];
  // A restricted role must not carry the user's MCP servers: MCP is a built-in extension `--no-extensions` doesn't
  // stop, so they would be spawned (their tools kept by `--tools`) inside a process meant to see only the brief.
  args.push("--no-mcp");
  // A fresh run knows only its brief: no discovered context files (indexed in the system prompt above
  // instead), skills or prompt templates — each would re-pay its catalog/text on every spawned run.
  args.push("--no-context-files", "--no-skills", "--no-prompt-templates");
  for (const e of o.extensions ?? []) args.push("-e", e);
  if (o.model) args.push("--model", o.model);
  if (o.thinking) args.push("--thinking", o.thinking);
  if (o.tools.length) args.push("--tools", o.tools.join(","));
  else args.push("--no-tools"); // an empty allowlist means none: omitting the flag would leave Pi's defaults on
  // RPC takes its prompt on stdin and no `@file` argument: the brief travels inside the prompt instead.
  args.push("--system-prompt", sysFile);
  if (!rpc) args.push(`@${briefFile}`, o.prompt);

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
    costs: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    ms: 0,
    aborted: false,
  };

  try {
    res.exitCode = await new Promise<number>((resolve) => {
      const inv = piInvocation(args);
      const posix = process.platform !== "win32";
      const proc = spawn(inv.command, inv.args, { cwd: o.cwd, shell: false, stdio: ["pipe", "pipe", "pipe"], detached: posix, ...(o.env ? { env: { ...process.env, ...o.env } } : {}) });
      /** RPC: the run settled (no more work will follow), so its process is stopped as a normal end. */
      let settled = false;
      const send = (record: object) => {
        if (!closed && proc.stdin.writable) proc.stdin.write(`${JSON.stringify(record)}\n`);
      };
      let buf = "";
      let stderr = "";
      let closed = false;
      proc.stdin.on("error", () => {}); // a process that already exited cannot take an answer; its close says why
      if (rpc) send({ id: "pb-prompt", type: "prompt", message: `${o.prompt}\n\n${o.brief}` });
      else proc.stdin.end(); // print mode reads nothing: its input is closed, as an ignored stdin was
      let timer: ReturnType<typeof setTimeout> | undefined;
      let idleTimer: ReturnType<typeof setTimeout> | undefined;
      /** The run's file, named as soon as Pi has written it: the whole transcript, to follow while it runs. */
      function nameSession() {
        if (sessionNamed || !o.onSession || !o.sessionDir || !sessionId) return;
        const file = sessionFileIn(o.sessionDir, sessionId);
        if (!file) return;
        sessionNamed = true;
        o.onSession(file);
      }
      /** RPC: get_state asked and not yet answered, and a settle that came before its answer. */
      let stateAsked = false;
      let settledEarly = false;
      /** Tools that started and haven't ended: while one runs, the run is alive. */
      const running = new Set<string>();
      /** The one steering message, sent at most once per run. */
      let steered = false;
      /** The run's wall clock: it stands still while a dialog waits on the human, whose thinking time isn't the run's. */
      let deadline: number | undefined;
      let dialogs = 0;
      let waitingSince = 0;
      function armTime() {
        if (timer !== undefined) clearTimeout(timer);
        timer = undefined;
        if (deadline === undefined || dialogs > 0 || closed) return;
        timer = setTimeout(() => stop("time"), Math.max(0, deadline - Date.now()));
      }
      // Hoisted so the line parser above can call it before this point in the source runs.
      function armIdle() {
        if (idleTimer !== undefined) clearTimeout(idleTimer);
        idleTimer = undefined;
        if (!o.idleMs || o.idleMs <= 0 || closed || o.signal?.aborted || running.size) return;
        idleTimer = setTimeout(() => stop("idle"), o.idleMs);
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
        if (rpc && ev.type === "extension_ui_request") {
          answerDialog(ev);
          return;
        }
        // RPC prints no session header: the session is asked for once the prompt is accepted.
        if (rpc && ev.type === "response" && ev.id === "pb-state") {
          const id = ev.data?.sessionId;
          if (ev.success === true && typeof id === "string") sessionId = id;
          nameSession();
          stateAsked = false;
          if (settledEarly) return end();
        }
        if (rpc && ev.type === "response" && ev.id === "pb-prompt" && ev.success === true) {
          stateAsked = true;
          send({ id: "pb-state", type: "get_state" });
          // A prompt Pi handled or queued instead of starting is a run that never settles.
          if (ev.data?.disposition !== undefined && ev.data.disposition !== "started") {
            res.error = `the run did not start (Pi ${String(ev.data.disposition).slice(0, 20)} the prompt)`;
            return end();
          }
        }
        if (rpc && ev.type === "response" && ev.id === "pb-prompt" && ev.success === false) {
          res.error = String(ev.error ?? "the run refused its prompt");
          return end();
        }
        if (rpc && ev.type === "agent_settled") {
          // A run can settle before Pi answers get_state: wait for that answer, or the session is never known.
          if (stateAsked) settledEarly = true;
          else return end();
        }
        if (ev.type === "tool_execution_start") running.add(String(ev.toolCallId ?? running.size));
        if (ev.type === "tool_execution_end") running.delete(String(ev.toolCallId));
        armIdle(); // any event is a sign of life: a streamed token, a tool starting or ending, a finished message
        if (ev.type !== "message_update") nameSession();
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
        res.costs.input += u.cost?.input ?? 0;
        res.costs.output += u.cost?.output ?? 0;
        res.costs.cacheRead += u.cost?.cacheRead ?? 0;
        res.costs.cacheWrite += u.cost?.cacheWrite ?? 0;
        if (typeof m.provider === "string") res.provider = m.provider;
        if (typeof m.model === "string") res.model = m.model;
        o.onUsage?.({ input: t.input, output: t.output, cacheRead: t.cacheRead, cacheWrite: t.cacheWrite });
        if (m.stopReason) res.stopReason = m.stopReason;
        if (m.errorMessage) res.error = m.errorMessage;
        const texts: string[] = [];
        for (const part of m.content ?? []) {
          if (part.type === "text" && part.text?.trim()) texts.push(part.text);
          else if (part.type === "toolCall") {
            const call = { name: part.name, arguments: part.arguments ?? {} };
            res.toolCalls.push(call);
            o.onActivity?.(describeCall(call, o.cwd), call, { step: res.toolCalls.length, ...(o.maxToolCalls ? { max: o.maxToolCalls } : {}) });
          }
        }
        // Every message's text is kept: answers routinely span turns (analysis, calls, conclusion).
        if (texts.length) res.text = res.text ? `${res.text}\n${texts.join("\n")}` : texts.join("\n");
        if (o.maxToolCalls && res.toolCalls.length >= o.maxToolCalls) {
          // The budget is spent: one steering turn to finish the run's required output, then a grace of its own.
          if (o.finalTurn && !steered && rpc) {
            steered = true;
            send({ type: "steer", message: o.finalTurn.message });
          } else if (!o.finalTurn || !rpc || res.toolCalls.length >= o.maxToolCalls + o.finalTurn.grace) stop("steps");
        }
      };

      /** A dialog waits on the human: the run is alive, not hung, until it is answered. */
      function answerDialog(ev: { id?: unknown; method?: unknown; title?: unknown; message?: unknown; options?: unknown }) {
        if (typeof ev.id !== "string" || FIRE_AND_FORGET.has(String(ev.method))) return;
        const id = ev.id;
        const title = typeof ev.title === "string" ? ev.title : "";
        const dialog: Dialog | undefined =
          ev.method === "select" && Array.isArray(ev.options) && ev.options.every((x) => typeof x === "string")
            ? { method: "select", title, options: ev.options as string[] }
            : ev.method === "confirm"
              ? { method: "confirm", title, message: typeof ev.message === "string" ? ev.message : "" }
              : undefined;
        // Any other question (input, editor, one Pi adds later) waits for an answer: it is cancelled, never left open.
        if (!dialog || !o.ask) return send({ type: "extension_ui_response", id, cancelled: true });
        running.add(`dialog:${id}`);
        if (dialogs++ === 0) waitingSince = Date.now();
        armTime();
        armIdle();
        o.ask(dialog)
          .then((answer) => {
            if (answer === undefined) send({ type: "extension_ui_response", id, cancelled: true });
            else if (dialog.method === "confirm") send({ type: "extension_ui_response", id, confirmed: answer === true });
            else send({ type: "extension_ui_response", id, value: String(answer) });
          })
          .catch(() => send({ type: "extension_ui_response", id, cancelled: true }))
          .finally(() => {
            running.delete(`dialog:${id}`);
            if (--dialogs === 0 && deadline !== undefined) deadline += Date.now() - waitingSince;
            armTime();
            armIdle();
          });
      }
      /** RPC never exits by itself: once the run has settled, close its input and stop it. */
      function end() {
        if (settled || closed) return;
        settled = true;
        proc.stdin.end();
        stop("settled");
      }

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
        if (o.signal) o.signal.removeEventListener("abort", onAbort);
        if (buf.trim()) onLine(buf);
        running.clear();
        if (settled) return resolve(res.error ? 1 : 0);
        if (res.aborted || res.stoppedBy) return resolve(1);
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
        if (o.signal) o.signal.removeEventListener("abort", onAbort);
        res.error = e.message;
        resolve(1);
      });
      /** Stop the process: for a limit (named in the result), or, with none, because the caller aborted. */
      const stop = (limit?: RunResult["stoppedBy"] | "settled") => {
        if (timer) {
          clearTimeout(timer);
          timer = undefined;
        }
        if (idleTimer) {
          clearTimeout(idleTimer);
          idleTimer = undefined;
        }
        if (closed) return;
        if (limit === "settled") { /* a normal end, not a limit */ }
        else if (limit) res.stoppedBy ??= limit;
        else res.aborted = true;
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
      const onAbort = () => stop();
      if (o.signal) {
        if (o.signal.aborted) onAbort();
        else o.signal.addEventListener("abort", onAbort, { once: true });
      }
      if (o.timeoutMs && o.timeoutMs > 0 && !o.signal?.aborted) {
        deadline = Date.now() + o.timeoutMs;
        armTime();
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

export async function runFresh(o: RunOptions): Promise<RunResult> {
  if (o.tools.includes("powershell")) throw new Error(`A fresh run never gets PowerShell (${o.role} asked for it).`);
  if (o.tools.includes("bash") && (!o.extensions?.includes(TRY_GUARD_EXTENSION) || !readTryGuardSettings(o.env?.[TRY_GUARD_ENV])))
    throw new Error(`A fresh run with a shell must load try-guard.ts and pass its settings in ${TRY_GUARD_ENV} (${o.role} did not).`);
  return runFreshProcess(o);
}
