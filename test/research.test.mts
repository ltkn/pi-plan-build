/** pb_explore and pb_try: answers from a fresh context; pb_try's shell behind its guard, and what it changes put back. */
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, test } from "node:test";
import { runFresh } from "../extensions/pb/runner.ts";
import tryGuard, { TRY_GUARD_ENV, TRY_GUARD_EXTENSION } from "../extensions/pb/try-guard.ts";
import { setup } from "./harness.mts";

afterEach(() => {
  for (const k of ["MOCK_RUN", "MOCK_ARGS_OUT", "MOCK_GUARD_OUT", "MOCK_TRY_WRITE", "MOCK_EXPLORE_ANSWER", TRY_GUARD_ENV, "AWS_SECRET_ACCESS_KEY"]) delete process.env[k];
});

test("explore: answers from a fresh context with read tools only, no shell and no guard", async () => {
  const t = setup();
  process.env.MOCK_ARGS_OUT = path.join(t.workspace, "args.txt");
  const r = await t.tool("pb_explore", { question: "where is cancel?" });
  assert.match(r.text, /cancel lives in src\/order.mjs:1/);
  const args = fs.readFileSync(process.env.MOCK_ARGS_OUT, "utf8").split("\n");
  assert.equal(args[args.indexOf("--tools") + 1], "read,grep,find,ls");
  assert.equal(args.includes("-e"), false);
});

test("try: the shell comes only with the guard and its settings, and the run is refused otherwise", async () => {
  await assert.rejects(runFresh({ cwd: ".", role: "rogue", systemPrompt: "", brief: "", prompt: "", tools: ["read", "bash"] }), /must load try-guard.ts/);
  await assert.rejects(runFresh({ cwd: ".", role: "rogue", systemPrompt: "", brief: "", prompt: "", tools: ["bash"], extensions: [TRY_GUARD_EXTENSION], env: { [TRY_GUARD_ENV]: "{}" } }), /must load try-guard.ts/);
  const t = setup({ config: { commandTimeoutSec: 30, tryTimeoutSec: 120 } });
  process.env.MOCK_GUARD_OUT = path.join(t.workspace, "guard.txt");
  await t.tool("pb_try", { goal: "does cancel throw on a shipped order?" });
  const [settings, ...args] = fs.readFileSync(process.env.MOCK_GUARD_OUT, "utf8").split("\n");
  assert.deepEqual(JSON.parse(settings), { commandSec: 30, runSec: 120 });
  assert.equal(args[args.indexOf("-e") + 1], TRY_GUARD_EXTENSION);
  assert.equal(args[args.indexOf("--tools") + 1], "read,grep,find,ls,bash");
});

test("try guard: without settings no shell at all; with them no credentials, no remote writes, and no command outlasting its limit", async () => {
  const load = () => {
    const handlers: Record<string, (e: any) => any> = {};
    tryGuard({ on: (event: string, h: (e: any) => any) => (handlers[event] = h) } as never);
    return (input: Record<string, unknown>, toolName = "bash") => handlers.tool_call({ toolName, input });
  };
  assert.equal(load()({ command: "ls" })?.block, true, "fails closed");
  process.env[TRY_GUARD_ENV] = JSON.stringify({ commandSec: 30, runSec: 0 });
  process.env.AWS_SECRET_ACCESS_KEY = "secret";
  const call = load();
  assert.match(call({ command: "git push origin main" })?.reason ?? "", /never writes to a system outside this machine/);
  assert.equal(call({ command: "ls" }, "powershell")?.block, true);
  const input: Record<string, unknown> = { command: "node bench.mjs", timeout: 600 };
  assert.equal(call(input), undefined);
  assert.match(String(input.command), /^unset .*AWS_SECRET_ACCESS_KEY.*PI_PB_TRY_GUARD.*; export .*AWS_SHARED_CREDENTIALS_FILE=\/dev\/null.*; node bench\.mjs$/);
  assert.equal(input.timeout, 30);
});

test("try: what an experiment changes in the project or a sibling is put back, and the answer says so", async () => {
  const t = setup({ sibling: true });
  process.env.MOCK_TRY_WRITE = JSON.stringify({ "src/order.mjs": "broken\n", "scratch.txt": "x\n", "../web/src/view.mjs": "broken\n" });
  const before = t.read("src/order.mjs");
  const r = await t.tool("pb_try", { goal: "measure src/order.mjs and scratch.txt and ../web/src/view.mjs" });
  assert.equal(t.read("src/order.mjs"), before);
  assert.equal(fs.existsSync(path.join(t.repo, "scratch.txt")), false);
  assert.equal(fs.readFileSync(path.join(t.sibling, "src/view.mjs"), "utf8"), "export const view = () => 'list';\n");
  assert.match(r.text, /pb put back what the experiment changed in the workspace: (?=.*src\/order\.mjs)(?=.*scratch\.txt)(?=.*\.\.\/web\/src\/view\.mjs)/);
});

test("try: parallel experiments are put back to the state before the first one, once the last one ends", async () => {
  const t = setup();
  process.env.MOCK_TRY_WRITE = JSON.stringify({ "a.txt": "a\n", "b.txt": "b\n" });
  const [slow, fast] = await Promise.all([t.tool("pb_try", { goal: "slow: write a.txt" }), new Promise((r) => setTimeout(r, 50)).then(() => t.tool("pb_try", { goal: "write b.txt" }))]);
  assert.equal(fs.existsSync(path.join(t.repo, "a.txt")) || fs.existsSync(path.join(t.repo, "b.txt")), false);
  assert.doesNotMatch(fast.text, /put back/, "the first to finish restores nothing while another runs");
  assert.match(slow.text, /put back .*a\.txt/);
  assert.match(slow.text, /b\.txt/);
});

const scripted = (steps: object[], o: { idleMs?: number; maxToolCalls?: number; timeoutMs?: number } = {}) => {
  process.env.MOCK_RUN = JSON.stringify(steps);
  return runFresh({ cwd: ".", role: "test", systemPrompt: "RUNNER TEST", brief: "", prompt: "", tools: ["read"], ...o }).finally(() => delete process.env.MOCK_RUN);
};

test("limits: a slow model that keeps streaming, or a command still running, is never taken for a hung one", async () => {
  const streaming = await scripted([{ stream: 400 }, { say: "done" }], { idleMs: 150 });
  assert.equal(streaming.stoppedBy, undefined);
  assert.equal(streaming.text, "done");
  const longCommand = await scripted([{ tool: 400 }, { say: "done" }], { idleMs: 150 });
  assert.equal(longCommand.stoppedBy, undefined);
  const hung = await scripted([{ silent: 2000 }, { say: "too late" }], { idleMs: 150 });
  assert.equal(hung.stoppedBy, "idle");
  assert.equal(hung.aborted, false, "a limit is not the caller's Esc");
});

test("limits: work is bounded by tool calls, and the explorer answers with what it had and the files it read", async () => {
  const run = await scripted([{ calls: 2 }, { calls: 2 }, { say: "never reached" }], { maxToolCalls: 3 });
  assert.equal(run.stoppedBy, "steps");
  const t = setup({ config: { maxResearchSteps: 3 } });
  process.env.MOCK_RUN = JSON.stringify([{ say: "cancel is in src/order.mjs" }, { calls: 2 }, { calls: 2 }, { say: "never reached" }]);
  const r = await t.tool("pb_explore", { question: "where is cancel?" });
  delete process.env.MOCK_RUN;
  assert.equal(r.error, undefined, "an answer, not an error");
  assert.match(r.text, /used its 3 tool calls before finishing/);
  assert.match(r.text, /It read: src\/f0.ts, src\/f1.ts/);
  assert.match(r.text, /What it had so far:\ncancel is in src\/order.mjs/);
});
