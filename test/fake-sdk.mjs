#!/usr/bin/env node
// Stand-in for Pi's SDK (`PI_PB_SDK_MODULE`, set by the harness): the read-only fresh runs — reviewer,
// follow-up reviewer, referee, explorer — as in-process sessions, told what to report through the same
// MOCK_* variables as mock-pi.mjs, whose behaviours this mirrors for those roles. The test writer and
// the trier keep the spawned mock-pi (they run a shell). MOCK_ARGS_OUT receives the session options as
// JSON ({ tools, customTools, thinkingLevel, model }) instead of mock-pi's argv; MOCK_BRIEF_OUT and
// MOCK_SYSTEM_OUT behave as mock-pi's. MOCK_RUN plays a scripted event stream for the runner's own
// limits, whichever transport a test is exercising.
import * as fs from "node:fs";
import * as path from "node:path";

const usage = { input: 3000, output: 400, cacheRead: 0, cacheWrite: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
let counter = 0;

export class DefaultResourceLoader {
  constructor(options) {
    this.options = options;
  }
}

export const SessionManager = {
  create: (cwd, dir) => ({ kind: "dir", dir }),
  inMemory: () => ({ kind: "memory" }),
};

export const ModelRuntime = {
  create: async () => ({ getModel: (provider, id) => ({ provider, id }) }),
};

export const getAgentDir = () => process.env.PI_CODING_AGENT_DIR ?? "/tmp";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class FakeSession {
  constructor(options) {
    this.options = options;
    this.tools = options.tools ?? [];
    this.customTools = options.customTools ?? [];
    this.system = options.resourceLoader?.options?.systemPrompt ?? "";
    this.listeners = new Set();
    this.steerWaiters = [];
    this.pendingSteers = [];
    this.aborted = false;
    this.id = `mock-${process.pid}-${Date.now()}-${counter++}`;
    this._file = undefined;
  }
  get sessionId() {
    return this.id;
  }
  get sessionFile() {
    return this._file;
  }
  subscribe(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
  emit(ev) {
    for (const fn of this.listeners) fn(ev);
  }
  async steer(message) {
    // A steer can arrive while the fake is still emitting its reads (pb counts them as they land):
    // queue it for the wait below instead of dropping it, as an RPC inbox would.
    const wake = this.steerWaiters.shift();
    if (wake) wake(message);
    else this.pendingSteers.push(message);
  }
  waitSteer() {
    if (this.pendingSteers.length) return Promise.resolve(this.pendingSteers.shift());
    return Promise.race([
      new Promise((r) => this.steerWaiters.push(r)),
      sleep(5000).then(() => undefined),
    ]);
  }
  async abort() {
    this.aborted = true;
    const waiters = this.steerWaiters.splice(0);
    for (const wake of waiters) wake(undefined);
  }
  dispose() {}
  say(content) {
    this.emit({ type: "message_end", message: { role: "assistant", stopReason: "stop", provider: "mock", model: "mock", usage, content } });
  }
  async report(name, args) {
    const tool = this.customTools.find((t) => t.name === name);
    if (tool) {
      try {
        await tool.execute("call-1", args, undefined, undefined, undefined);
      } catch {
        /* the report is what pb reads from the event stream; the acknowledgement is not asserted */
      }
    }
    this.say([{ type: "toolCall", id: "call-1", name, arguments: args }]);
  }
  /** Sleep that ends early when pb stops the run, as a killed process's sleep does. */
  async pause(ms) {
    for (let t = 0; t < ms && !this.aborted; t += 20) await sleep(Math.min(20, ms - t));
  }
  async playRun() {
    for (const step of JSON.parse(process.env.MOCK_RUN ?? "[]")) {
      if (this.aborted) return;
      if (step.stream) for (let t = 0; t < step.stream; t += 20) { this.emit({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", delta: "." } }); await sleep(20); }
      if (step.silent) await this.pause(step.silent);
      if (step.tool) {
        this.emit({ type: "tool_execution_start", toolCallId: "t1", toolName: "bash" });
        await this.pause(step.tool);
        this.emit({ type: "tool_execution_end", toolCallId: "t1", toolName: "bash" });
      }
      if (step.calls) this.say(Array.from({ length: step.calls }, (_, i) => ({ type: "toolCall", id: `c${i}`, name: "read", arguments: { path: `src/f${i}.ts` } })));
      if (step.say) this.say([{ type: "text", text: step.say }]);
    }
  }
  async prompt(text) {
    const brief = text.includes("\n\n") ? text.slice(text.indexOf("\n\n") + 2) : text;
    if (this.options.sessionManager?.kind === "dir") {
      this._file = `${this.options.sessionManager.dir}/2026-01-01T00-00-00-000Z_${this.id}.jsonl`;
      fs.mkdirSync(path.dirname(this._file), { recursive: true });
      fs.writeFileSync(this._file, "{}\n");
    }
    if (process.env.MOCK_BRIEF_OUT) fs.writeFileSync(process.env.MOCK_BRIEF_OUT, brief);
    if (process.env.MOCK_SYSTEM_OUT) fs.writeFileSync(process.env.MOCK_SYSTEM_OUT, this.system);
    if (process.env.MOCK_ARGS_OUT)
      fs.writeFileSync(
        process.env.MOCK_ARGS_OUT,
        JSON.stringify({
          tools: this.tools,
          customTools: this.customTools.map((t) => t.name),
          thinkingLevel: this.options.thinkingLevel,
          model: this.options.model ? `${this.options.model.provider}/${this.options.model.id}` : undefined,
          systemPrompt: this.system,
          loader: {
            noExtensions: this.options.resourceLoader?.options?.noExtensions,
            noSkills: this.options.resourceLoader?.options?.noSkills,
            noPromptTemplates: this.options.resourceLoader?.options?.noPromptTemplates,
            noContextFiles: this.options.resourceLoader?.options?.noContextFiles,
            disabledBuiltinExtensions: this.options.resourceLoader?.options?.disabledBuiltinExtensions,
          },
        }),
      );
    if (process.env.MOCK_RUN) {
      await this.playRun();
      return;
    }
    if (this.system.includes("You are an EXPLORER")) {
      this.say([{ type: "text", text: process.env.MOCK_EXPLORE_ANSWER ?? "## Answer\ncancel lives in src/order.mjs:1" }]);
      return;
    }
    if (this.tools.includes("report_ruling")) {
      if (process.env.MOCK_REFEREE_BRIEF_OUT) fs.writeFileSync(process.env.MOCK_REFEREE_BRIEF_OUT, brief);
      const referee = process.env.MOCK_REFEREE;
      if (referee !== "silent") {
        const ids = [...brief.matchAll(/^## Request (\d+):/gm)].map((m) => Number(m[1]));
        const told = referee ? JSON.parse(referee) : { ruling: "contract", why: "the mock referee rules contract unless told otherwise" };
        const report = "rulings" in told ? told : { rulings: ids.map((request) => ({ request, ...told })), questions: [] };
        await this.report("report_ruling", report);
      }
      this.say([{ type: "text", text: "Done." }]);
      return;
    }
    // A reviewer with a step budget: reads first, and pb's steering message is what makes it report.
    const steps = Number(process.env.MOCK_REVIEW_STEPS ?? 0);
    if (steps && this.tools.includes("report_findings")) {
      const read = (n) => this.say([{ type: "toolCall", id: `read-${n}`, name: "read", arguments: { path: `src/f${n}.mjs` } }]);
      for (let n = 0; n < steps; n++) read(n);
      const steers = [];
      let wrapped = false;
      for (let i = 0; i < 20 && !this.aborted && !wrapped; i++) {
        const steer = await this.waitSteer();
        if (!steer) break;
        steers.push(steer);
        if (process.env.MOCK_STEER_OUT) fs.writeFileSync(process.env.MOCK_STEER_OUT, JSON.stringify(steers));
        if (!process.env.MOCK_REVIEW_IGNORES_STEER) wrapped = true;
        else for (let n = 0; n < 20; n++) read(`busy-${steers.length}-${n}`);
      }
      if (!wrapped) return;
    }
    if (process.env.MOCK_REVIEW === "crash") throw new Error("reviewer exploded");
    if (process.env.MOCK_REVIEW_HOLD_MS) {
      await this.pause(Number(process.env.MOCK_REVIEW_HOLD_MS));
      if (this.aborted) return;
    }
    if (process.env.MOCK_FOLLOW_UP !== "silent" && this.tools.includes("report_follow_up")) {
      const followUp = process.env.MOCK_FOLLOW_UP;
      await this.report("report_follow_up", followUp ? JSON.parse(followUp) : { results: [], findings: [] });
    } else if (process.env.MOCK_REVIEW !== "silent" && this.tools.includes("report_findings")) {
      const mode = process.env.MOCK_REVIEW;
      await this.report("report_findings", { findings: mode ? JSON.parse(mode) : [] });
    }
    this.say([{ type: "text", text: "Done." }]);
  }
}

export async function createAgentSession(options) {
  return { session: new FakeSession(options) };
}
