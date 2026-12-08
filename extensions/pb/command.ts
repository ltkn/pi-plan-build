/**
 * Runs a project command for pb's own checks: the gate and the lock's red run. Its exit
 * status is ground truth; the model's word never replaces it.
 */
import { spawn } from "node:child_process";
import { scrubSecrets } from "./markdown.ts";

/**
 * What pb runs. A project command (detected or configured) is trusted to use its own shell; a model-written
 * command is parsed to argv first and never reaches a shell, so a wrapper, assignment or operator cannot
 * survive the tool boundary.
 */
export type CommandInput = { shell: string; env?: Record<string, string> } | { display: string; argv: string[]; env?: Record<string, string> };

/** A project's own command, with variables pb adds to its environment (a report destination, never a credential). */
export const shellCommand = (command: string, env?: Record<string, string>): CommandInput => ({ shell: command, ...(env ? { env } : {}) });
export const argvCommand = (display: string, argv: string[], env?: Record<string, string>): CommandInput => {
  if (!argv.length || argv.some((a) => typeof a !== "string" || a.includes("\0"))) throw new Error("a command needs a non-empty argv");
  return { display, argv, ...(env ? { env } : {}) };
};
export const commandText = (command: CommandInput): string => ("shell" in command ? command.shell : command.display);

export interface CommandResult {
  command: string;
  ok: boolean;
  exitCode: number;
  timedOut: boolean;
  aborted: boolean;
  output: string;
  ms: number;
}

/** Output kept while a command runs: the head and the tail, since a failure's cause and its summary sit there. */
const OUTPUT_LIMIT = 1_000_000;

/** How long, after the main process exits, its last output may still be arriving before the command is judged finished anyway: a daemonised grandchild inheriting stdout must not hold the command (or its timeout, or Esc) hostage. */
const EXIT_DRAIN_MS = 250;

export async function runCommand(command: CommandInput, cwd: string, o: { timeoutSec: number; signal?: AbortSignal }): Promise<CommandResult> {
  const text = commandText(command);
  // An empty command would exit 0 and pass any check it stands for.
  if (!text.trim()) throw new Error("No command to run: an empty check cannot pass.");
  const started = Date.now();
  const timeoutSec = o.timeoutSec > 0 ? Math.max(1, Math.floor(o.timeoutSec)) : undefined;
  let output = "";
  const push = (chunk: string) => {
    output += chunk;
    if (output.length > OUTPUT_LIMIT) output = `${output.slice(0, OUTPUT_LIMIT / 5)}\n…[output truncated while running]…\n${output.slice(-(OUTPUT_LIMIT * 4) / 5)}`;
  };
  let timedOut = false;
  let aborted = false;
  const exitCode = await new Promise<number>((resolve) => {
    const posix = process.platform !== "win32";
    // Only a project's own command gets a shell; a model-written command was parsed to argv and runs without one.
    const proc =
      "shell" in command
        ? spawn(command.shell, { cwd, shell: true, detached: posix, stdio: ["ignore", "pipe", "pipe"], ...(command.env ? { env: { ...process.env, ...command.env } } : {}) })
        : spawn(command.argv[0], command.argv.slice(1), { cwd, shell: false, detached: posix, stdio: ["ignore", "pipe", "pipe"], ...(command.env ? { env: { ...process.env, ...command.env } } : {}) });
    // The command is judged by its main process: `exit`, not the stdio `close` a daemonised grandchild that
    // inherited stdout can hold open indefinitely. `ended` is the fast path — streams that close with the
    // process resolve at once; streams still open at EXIT_DRAIN_MS are cut and the group put down.
    let finished = false;
    let exited = false;
    let ended = false;
    let code = 1;
    let escalate: NodeJS.Timeout | undefined;
    let drain: NodeJS.Timeout | undefined;
    const kill = (signal: NodeJS.Signals) => {
      if (finished) return;
      try {
        // The whole process group, so a test runner's children don't outlive it.
        if (posix && proc.pid) process.kill(-proc.pid, signal);
        else proc.kill(signal);
      } catch {
        // already gone
      }
    };
    const stop = () => {
      kill("SIGTERM");
      escalate = setTimeout(() => kill("SIGKILL"), 5000);
      escalate.unref();
    };
    function finish(): void {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      if (escalate) clearTimeout(escalate);
      if (drain) clearTimeout(drain);
      o.signal?.removeEventListener("abort", onAbort);
      resolve(code);
    }
    function expireDrain(): void {
      if (finished) return;
      kill("SIGKILL");
      proc.stdout?.destroy();
      proc.stderr?.destroy();
      push("\n…[output cut: the command exited but a child still holds its output]");
      finish();
    }
    function onAbort(): void {
      aborted = true;
      if (!exited) stop();
      else kill("SIGKILL");
    }
    const timer =
      timeoutSec === undefined
        ? undefined
        : setTimeout(() => {
            if (!exited) {
              timedOut = true;
              stop();
            }
          }, timeoutSec * 1000);
    if (o.signal?.aborted) onAbort();
    else o.signal?.addEventListener("abort", onAbort, { once: true });
    proc.stdout.on("data", (d) => push(d.toString()));
    proc.stderr.on("data", (d) => push(d.toString()));
    proc.on("exit", (exitCodeValue) => {
      if (exited) return;
      exited = true;
      code = exitCodeValue ?? 1;
      if (ended) finish();
      else {
        drain = setTimeout(expireDrain, EXIT_DRAIN_MS);
        drain.unref();
      }
    });
    proc.on("close", (closeCode) => {
      ended = true;
      if (!exited) {
        exited = true;
        code = closeCode ?? 1;
      }
      finish();
    });
    proc.on("error", (e) => {
      push(`\n${e.message}`);
      code = 1;
      finish();
    });
  });
  return { command: text, ok: exitCode === 0 && !timedOut && !aborted, exitCode, timedOut, aborted, output, ms: Date.now() - started };
}

const SIGNAL = /(\[ERROR\]|FAIL|Tests run:.*(Failures|Errors): [1-9]|BUILD FAILURE|COMPILATION ERROR|Exception|AssertionError|expected|panicked|error\[|error:|timed out|killed|out of memory)/i;

/** A failed command's output for the model: the lines that name the failure, then the tail, capped. */
export function outputSummary(output: string, limit = 4000): string {
  const lines = output.split(/\r?\n/);
  const hits = [...new Set(lines.filter((l) => SIGNAL.test(l)).map((l) => l.trimEnd()))].slice(0, 30);
  const tail = lines.slice(-40).join("\n");
  const body = scrubSecrets(hits.length ? `Key lines:\n${hits.join("\n")}\n\nTail:\n${tail}` : tail);
  return body.length <= limit ? body : `${body.slice(0, limit)}\n…[cut]`;
}

/** How a finished command reads in a report: its outcome and duration. */
export const outcomeOf = (r: CommandResult): string =>
  r.ok ? "passed" : r.timedOut ? "timed out" : r.aborted ? "stopped" : `failed (exit ${r.exitCode})`;
