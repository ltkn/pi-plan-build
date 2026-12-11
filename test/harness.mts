/**
 * The end-to-end harness: a simulated Pi driving pb's real commands, tools and hooks in a temporary
 * workspace (a project repository, optionally a sibling beside it). The "agent" is a script the test writes:
 * it receives each instruction and calls tools, as a model would. Like Pi: tool_call hooks run before a tool
 * and may block it; built-in write/edit/bash really act; a command dispatched with expandPromptTemplates runs
 * once the run that sent it has settled; a replaced session's pi and ctx throw if used again.
 * The fresh runs are test/mock-pi.mjs (PI_PB_PI_COMMAND, the shell roles) and test/fake-sdk.mjs
 * (PI_PB_SDK_MODULE, the read-only SDK roles), told what to report through MOCK_REVIEW and friends.
 */
import { setSandboxSwitchedOff } from "../extensions/pb/sandbox.ts";
import { execSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { tempDir } from "./temp.mts";

const here = path.dirname(new URL(import.meta.url).pathname);
process.env.PI_PB_PI_COMMAND = path.join(here, "mock-pi.mjs");
process.env.PI_PB_SDK_MODULE = path.join(here, "fake-sdk.mjs");
process.env.PI_CODING_AGENT_DIR = tempDir("pb-agent-dir-");
const { default: pb } = await import("../extensions/pb/index.ts");

export type ToolResult = { text: string; terminate?: boolean; error?: string; blocked?: string };
/** A tool call as the agent makes it; the third argument is the caller's own stop signal (a test's Esc). */
export type Tool = (name: string, params: Record<string, unknown>, signal?: AbortSignal) => Promise<ToolResult>;
export type Agent = (instruction: string, tool: Tool, session: string) => Promise<void> | void;

export const sh = (cwd: string, command: string): string => execSync(command, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

/**
 * A `path` argument as Pi 1.7.0's own write and edit tools resolve it (`normalizePath` then `resolve(cwd, …)`),
 * written out here rather than read from pb: the guard and the tool must agree about the file they mean, and a
 * resolver they share would hide the drift this exists to catch. fs follows links, as Pi's tools do.
 */
const toolTarget = (cwd: string, given: unknown): string => {
  let p = String(given).replace(/[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g, " ");
  if (p.startsWith("@")) p = p.slice(1);
  const home = os.homedir();
  if (p === "~") return home;
  if (p.startsWith("~/") || (process.platform === "win32" && p.startsWith("~\\"))) return path.join(home, p.slice(2));
  if (/^file:\/\//.test(p)) return fileURLToPath(p);
  return path.resolve(cwd, p);
};

function initRepo(dir: string, files: Record<string, string>) {
  fs.mkdirSync(dir, { recursive: true });
  for (const [f, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    fs.writeFileSync(path.join(dir, f), content);
  }
  sh(dir, "git init -q && git config user.email t@t && git config user.name t && git add -A && git commit -qm init");
}

/** The default project: a tiny Node module with no test runner of its own, so the gate runs only what a test names. */
export const PROJECT_FILES: Record<string, string> = {
  ".gitignore": ".pi/\n",
  "README.md": "demo\n",
  "src/order.mjs": "export function cancel(order) {\n  return order;\n}\n",
};

/** A test command that fails until src/order.mjs cancels a pending order. */
export const ORDER_TEST = `import { cancel } from "../src/order.mjs";
const order = cancel({ status: "PENDING" });
if (order.status !== "CANCELLED") { console.error("expected CANCELLED, got " + order.status); process.exit(1); }
console.log("ok");
`;

export const CANCEL_IMPLEMENTATION = `export function cancel(order) {
  if (order.status !== "PENDING") throw new Error("only a pending order can be cancelled");
  return { ...order, status: "CANCELLED" };
}
`;

export function setup(o: { config?: Record<string, unknown>; sibling?: boolean; ui?: boolean; files?: Record<string, string> } = {}) {
  const workspace = fs.realpathSync(tempDir("pb-ws-"));
  const repo = path.join(workspace, "app");
  initRepo(repo, { ...PROJECT_FILES, ...(o.files ?? {}) });
  const sibling = path.join(workspace, "web");
  if (o.sibling) initRepo(sibling, { ".gitignore": ".pi/\n", "src/view.mjs": "export const view = () => 'list';\n" });
  const noCommands = { format: null, build: null, test: null, lint: null, analyzers: [] };
  fs.mkdirSync(path.join(repo, ".pi/pb"), { recursive: true });
  fs.writeFileSync(path.join(repo, ".pi/pb/config.json"), JSON.stringify({ commands: { ".": noCommands, "../web": noCommands }, ...(o.config ?? {}) }));

  const posts: string[] = [];
  /** Transcript entries (`appendEntry`): shown to the human, never part of the model's context. */
  const entries: { customType: string; data?: unknown }[] = [];
  const entryRenderers: Record<string, unknown> = {};
  const notes: string[] = [];
  const instructions: string[] = [];
  const confirmTitles: string[] = [];
  const confirmBodies: string[] = [];
  const selectTitles: string[] = [];
  const editorTexts: string[] = [];
  // What pb draws: the footer line per key, the terminal title, and what a shortcut put into the prompt editor.
  const statuses: Record<string, string | undefined> = {};
  /** The dashboard widget's last content per key, and every working message set (undefined clears it). */
  const widgets: Record<string, string[] | undefined> = {};
  const workingMessages: (string | undefined)[] = [];
  const messageRenderers: Record<string, unknown> = {};
  const titles: string[] = [];
  const editorSet: string[] = [];
  const blocked: string[] = [];
  const sections: Record<string, string>[] = [];
  const answers = { confirm: [] as boolean[], select: [] as (string | undefined)[], editor: [] as ((prefill: string) => string | undefined)[] };
  /** What the human has typed in the editor but not sent: alt+n must not clobber it. */
  let editorDraft = "";
  const agent: { script?: Agent } = {};
  let withUI = o.ui ?? true;
  let sessions = 0;
  let turnActive = false;
  /** What `ctx.getContextUsage()` reports, as a test sets it; unset reads as unknown, as Pi's does post-compaction. */
  let contextUsage: { tokens: number | null; contextWindow: number } | undefined;
  /** The session entries `ctx.sessionManager.getEntries()` reports, as a test seeds them (the builder's own spend, build.ts). */
  const sessionEntries: unknown[] = [];
  /** Every `ctx.compact()` pb triggered, with the instructions it carried. */
  const compactions: { customInstructions?: string }[] = [];

  const jobs: (() => Promise<void>)[] = [];
  let draining: Promise<void> | undefined;
  const enqueue = (job: () => Promise<void>) => {
    jobs.push(job);
    draining ??= (async () => {
      while (jobs.length) await jobs.shift()!();
      draining = undefined;
    })();
  };
  const settle = async () => {
    while (draining) await draining;
  };

  type Runtime = { file: string; cmds: Record<string, any>; tools: Record<string, any>; handlers: Record<string, ((e: any, ctx: any) => unknown)[]>; shortcuts: Record<string, (ctx: any) => unknown>; pi: any; ctx: any; stale: boolean; thinking: string };
  let rt: Runtime;
  const guard = <T extends object>(r: () => Runtime, target: T): T =>
    new Proxy(target, {
      get(obj, key, recv) {
        if (r().stale) throw new Error(`stale: ${String(key)} used after session replacement`);
        return Reflect.get(obj, key, recv);
      },
    });
  const fire = async (event: string, e: object, r: Runtime = rt) => {
    const out: unknown[] = [];
    for (const h of r.handlers[event] ?? []) out.push(await h({ type: event, ...e }, r.ctx));
    return out;
  };

  const callTool = (r: Runtime): Tool => async (name, rawParams, signal) => {
    // A test locks with the files it wants (`LOCK({ tests })`): the planner sends their behaviours, and the mock test
    // writer (test/mock-pi.mjs) writes exactly those files.
    let params = rawParams;
    if ((name === "pb_lock" || name === "pb_revise") && Array.isArray(rawParams.tests)) {
      const { tests, ...rest } = rawParams as { tests: { path: string; content: string }[] };
      process.env.MOCK_WRITER_TESTS = JSON.stringify(tests);
      params = { ...rest, behaviours: tests.map((t) => `the behaviour ${t.path} proves`) };
    }
    for (const h of r.handlers.tool_call ?? []) {
      const res = (await h({ type: "tool_call", toolCallId: "call", toolName: name, input: params }, r.ctx)) as { block?: boolean; reason?: string } | undefined;
      if (res?.block) {
        blocked.push(`${name} ${String(params.path ?? params.command ?? "")}`);
        return { text: "", blocked: res.reason };
      }
    }
    if (r.tools[name]) {
      try {
        const out = await r.tools[name].execute("call", params, signal, undefined, r.ctx);
        // Like Pi, a tool's result goes through the tool_result handlers before the model sees it.
        let content = [{ type: "text" as const, text: out.content.map((c: { text: string }) => c.text).join("") }];
        for (const h of r.handlers.tool_result ?? []) {
          const patch = (await h({ type: "tool_result", toolCallId: "call", toolName: name, input: params, content, isError: false }, r.ctx)) as { content?: typeof content } | undefined;
          if (patch?.content) content = patch.content;
        }
        return { text: content.map((c) => c.text).join(""), terminate: out.terminate };
      } catch (e) {
        return { text: "", error: (e as Error).message };
      }
    }
    const target = toolTarget(repo, params.path ?? "");
    if (name === "write") {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, String(params.content));
      return { text: "written" };
    }
    if (name === "edit") {
      let text = fs.readFileSync(target, "utf8");
      for (const e of params.edits as { oldText: string; newText: string }[]) text = text.replace(e.oldText, e.newText);
      fs.writeFileSync(target, text);
      return { text: "edited" };
    }
    if (name === "bash") {
      let result: ToolResult;
      try {
        result = { text: sh(repo, String(params.command)) };
      } catch (e) {
        result = { text: String((e as { stdout?: string }).stdout ?? ""), error: "exit != 0" };
      }
      // Like Pi, every tool_result handler may extend what the model sees.
      let content = [{ type: "text", text: result.text }];
      for (const h of r.handlers.tool_result ?? []) {
        const patch = (await h({ type: "tool_result", toolCallId: "call", toolName: name, input: params, content, isError: !!result.error }, r.ctx)) as { content?: typeof content } | undefined;
        if (patch?.content) content = patch.content;
      }
      return { ...result, text: content.map((c) => c.text).join("") };
    }
    throw new Error(`the harness has no tool ${name}`);
  };

  /** The next run ends as if the human pressed Esc: Pi settles it as aborted. */
  let escNextSettle = false;
  const turn = (r: Runtime, text: string) =>
    enqueue(async () => {
      if (r.stale) return;
      instructions.push(text);
      const systemPromptOptions = { sections: {} as Record<string, string> };
      await fire("before_agent_start", { messageType: "user", prompt: text, systemPrompt: "", systemPromptOptions }, r);
      sections.push({ ...systemPromptOptions.sections });
      turnActive = true;
      try {
        await agent.script?.(text, callTool(r), r.file);
      } finally {
        turnActive = false;
      }
      if (!r.stale) {
        // Pi fires both of these: turn_end when the turn is over, agent_settled when nothing more will run.
        await fire("turn_end", { turnIndex: 0, message: { role: "assistant", content: [] }, toolResults: [] }, r);
        const aborted = escNextSettle;
        escNextSettle = false;
        await fire("agent_settled", { aborted }, r);
      }
    });

  const makeRuntime = (file: string): Runtime => {
    const self = { file, cmds: {}, tools: {}, handlers: {}, shortcuts: {}, stale: false, thinking: "off" } as Runtime;
    const me = () => self;
    self.pi = guard(me, {
      registerCommand: (n: string, opts: object) => (self.cmds[n] = opts),
      registerTool: (t: { name: string }) => (self.tools[t.name] = t),
      registerShortcut: (key: string, opts: { handler: (ctx: any) => unknown }) => (self.shortcuts[key] = opts.handler),
      on: (e: string, h: (e: object, ctx: object) => unknown) => (self.handlers[e] ??= []).push(h),
      sendMessage: (m: { content: string; display?: boolean }) => void (m.display && posts.push(m.content)),
      appendEntry: (customType: string, data?: unknown) => void entries.push({ customType, data }),
      registerEntryRenderer: (customType: string, renderer: unknown) => void (entryRenderers[customType] = renderer),
      registerMessageRenderer: (customType: string, renderer: unknown) => void (messageRenderers[customType] = renderer),
      sendUserMessage: (text: string, opts?: { expandPromptTemplates?: boolean }) => {
        const [, command, args = ""] = text.match(/^\/(\S+)(?: ([\s\S]*))?$/) ?? [];
        if (opts?.expandPromptTemplates && command) {
          enqueue(async () => {
            if (!rt.cmds[command]) throw new Error(`no command ${command}`);
            await rt.cmds[command].handler(args, rt.ctx);
          });
          return;
        }
        turn(self, text);
      },
      getThinkingLevel: () => self.thinking,
      setThinkingLevel: (l: string) => (self.thinking = l),
      setModel: async () => true,
    });
    self.ctx = guard(me, {
      cwd: repo,
      get hasUI() {
        return withUI;
      },
      model: { provider: "p", id: "m" },
      modelRegistry: {
        find: () => undefined,
        // The referee's classifier fast path (referee.ts): a classifier exists only when a test sets
        // MOCK_CLASSIFY_PROBABILITY, and answers that probability for the all-repairs question.
        getAvailableOfType: async () => (process.env.MOCK_CLASSIFY_PROBABILITY ? [{ provider: "mock", id: "classifier" }] : []),
        classify: async () => ({
          stopReason: "stop",
          provider: "mock",
          model: "classifier",
          answers: { allRepairs: { type: "bool", probability: Number(process.env.MOCK_CLASSIFY_PROBABILITY ?? 0) } },
          timestamp: 0,
        }),
      },
      signal: undefined,
      isIdle: () => !turnActive,
      getContextUsage: () =>
        contextUsage
          ? { tokens: contextUsage.tokens, contextWindow: contextUsage.contextWindow, percent: contextUsage.tokens === null || !contextUsage.contextWindow ? null : (contextUsage.tokens / contextUsage.contextWindow) * 100 }
          : undefined,
      compact: (o: { customInstructions?: string }) => {
        compactions.push(o);
      },
      sessionManager: { getSessionFile: () => file, getSessionName: () => undefined, getEntries: () => [...sessionEntries] },
      ui: {
        notify: (m: string) => notes.push(m),
        setStatus: (key: string, text: string | undefined) => (statuses[key] = text),
        setWidget: (key: string, content: string[] | undefined) => void (widgets[key] = content),
        setWorkingMessage: (m?: string) => void workingMessages.push(m),
        setTitle: (t: string) => void titles.push(t),
        setEditorText: (t: string) => {
          editorSet.push(t);
          editorDraft = t;
        },
        getEditorText: () => editorDraft,
        confirm: async (title: string, body: string) => {
          confirmTitles.push(title);
          confirmBodies.push(body);
          return answers.confirm.shift() ?? true;
        },
        select: async (title: string, options: string[]) => {
          selectTitles.push(title);
          // An empty queue takes the first option (Enter); a queued undefined is the human pressing Esc.
          if (!answers.select.length) return options[0];
          const pick = answers.select.shift();
          if (pick !== undefined && !options.includes(pick)) throw new Error(`"${pick}" is not one of ${JSON.stringify(options)}`);
          return pick;
        },
        editor: async (_title: string, prefill: string) => {
          editorTexts.push(prefill);
          const next = answers.editor.shift();
          return next ? next(prefill) : prefill;
        },
      },
      newSession: async (opts: { withSession?: (c: object) => Promise<void> }) => {
        self.stale = true;
        const next = makeRuntime(path.join(workspace, `session-${++sessions}.jsonl`));
        fs.writeFileSync(next.file, "{}\n");
        rt = next;
        await fire("session_start", { reason: "new" }, next);
        const handover = guard(() => next, { ...next.ctx, ui: next.ctx.ui, sessionManager: next.ctx.sessionManager, sendUserMessage: async (m: string, o2: object) => next.pi.sendUserMessage(m, o2) });
        await opts.withSession?.(handover);
        return { cancelled: false };
      },
    });
    pb(self.pi);
    return self;
  };

  const first = path.join(workspace, "session-0.jsonl");
  fs.writeFileSync(first, "{}\n");
  rt = makeRuntime(first);

  const run = async (name: string, args = "") => {
    await settle();
    const command = rt.cmds[`pb:${name}`];
    if (!command) throw new Error(`no such command: pb:${name}`);
    await command.handler(args, rt.ctx);
    await settle();
  };
  const read = (f: string) => fs.readFileSync(path.join(repo, f), "utf8");
  const write = (f: string, content: string) => {
    fs.mkdirSync(path.dirname(path.join(repo, f)), { recursive: true });
    fs.writeFileSync(path.join(repo, f), content);
  };
  const state = (name: string, file: string) => JSON.parse(read(`.pi/pb/changes/${name}/${file}`));
  const active = () => (fs.existsSync(path.join(repo, ".pi/pb/active.json")) ? JSON.parse(read(".pi/pb/active.json")) : undefined);
  return {
    workspace,
    repo,
    sibling,
    posts,
    entries,
    entryRenderers,
    notes,
    instructions,
    confirmTitles,
    confirmBodies,
    selectTitles,
    editorTexts,
    statuses,
    titles,
    editorSet,
    blocked,
    sections,
    widgets,
    workingMessages,
    messageRenderers,
    answers,
    sessionEntries,
    agent,
    run,
    settle,
    read,
    write,
    state,
    active,
    session: () => rt.file,
    tool: (name: string, params: Record<string, unknown>, signal?: AbortSignal) => callTool(rt)(name, params, signal),
    /** A registered tool as Pi sees it: its schema is what the model is told before it calls. */
    toolDefinition: (name: string) => rt.tools[name],
    compact: async () => (await fire("session_before_compact", { preparation: { firstKeptEntryId: "e1", tokensBefore: 1000 }, branchEntries: [], reason: "threshold", willRetry: false })) as { compaction?: { summary: string } }[],
    compactions,
    setContextUsage: (u: { tokens: number | null; contextWindow: number } | undefined) => {
      contextUsage = u;
    },
    sessionStart: () => fire("session_start", { reason: "startup" }),
    say: (text: string) => void rt.pi.sendUserMessage(text),
    ctx: () => rt.ctx,
    press: (key: string) => rt.shortcuts[key]?.(rt.ctx),
    /** Types into the prompt editor without sending: what alt+n must not overwrite. */
    setDraft: (text: string) => void (editorDraft = text),
    setUI: (v: boolean) => (withUI = v),
    escNextSettle: () => void (escNextSettle = true),
    lastPost: () => posts[posts.length - 1] ?? "",
  };
}

export type T = ReturnType<typeof setup>;

/** The lock a planner sends for the order-cancellation change, overridable per test. */
export const LOCK = (over: Record<string, unknown> = {}) => ({
  name: "order-cancel",
  title: "Admins can cancel a pending order",
  brief: "## Goal\nA pending order can be cancelled; any other order refuses.\n\n## Decisions\n- Throw on a non-pending order: callers must not cancel a shipped one.\n\n## Not covered by tests\nNothing.",
  tests: [{ path: "acceptance/order.mjs", content: ORDER_TEST }],
  ...over,
});

/** The planner's whole lock: pb_lock's red check, then pb_lock_confirm when the check went through. */
export const lockAndConfirm = async (tool: Tool, lock: Record<string, unknown> = LOCK()): Promise<ToolResult> => {
  const checked = await tool("pb_lock", lock);
  return checked.error || checked.blocked ? checked : tool("pb_lock_confirm", {});
};

export const lockingPlanner = (lock = LOCK()): Agent => async (text, tool) => {
  if (text.startsWith("[pb:lock]")) await lockAndConfirm(tool, lock);
};

/** Plan, then the human's /pb:build: the planner locks, and the build goes to whatever agent the test sets next. */
export async function planAndLock(t: T, builder: Agent, lock = LOCK()) {
  t.agent.script = async (text, tool, session) => (text.startsWith("[pb:lock]") ? lockingPlanner(lock)(text, tool, session) : builder(text, tool, session));
  await t.run("plan", "let admins cancel a pending order");
  await t.run("build");
}

export const until = async (cond: () => boolean, ms = 5000) => {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > ms) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, 10));
  }
};

/**
 * A test of what stands in where the machine has no OS sandbox: the shells' text rules, and the gate catching a
 * write the builder's shell made outside the change, which a sandbox would have refused before it happened.
 */
export const withoutSandbox = (body: () => Promise<void>) => async () => {
  setSandboxSwitchedOff(true);
  try {
    await body();
  } finally {
    setSandboxSwitchedOff(false);
  }
};
