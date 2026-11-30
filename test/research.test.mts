/** pb_explore and pb_try: answers from a fresh context; pb_try's shell behind its guard, and what it changes put back. */
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, test } from "node:test";
import { privateWorkspace } from "../extensions/pb/research.ts";
import { runFresh } from "../extensions/pb/runner.ts";
import tryGuard, { TRY_GUARD_ENV, TRY_GUARD_EXTENSION } from "../extensions/pb/try-guard.ts";
import { setup, sh } from "./harness.mts";

afterEach(() => {
  for (const k of ["MOCK_RUN", "MOCK_ARGS_OUT", "MOCK_GUARD_OUT", "MOCK_TRY_WRITE", "MOCK_EXPLORE_ANSWER", TRY_GUARD_ENV, "AWS_SECRET_ACCESS_KEY", "ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GH_TOKEN"]) delete process.env[k];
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

test("try: a sibling named app does not collide with the project's scratch folder", async () => {
  const ws = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pb-app-")));
  for (const dir of ["project", "app"]) {
    const repo = path.join(ws, dir);
    fs.mkdirSync(repo);
    sh(repo, "git init -q && git config user.email t@t && git config user.name t && echo x > f && git add -A && git commit -qm init");
  }
  const copy = await privateWorkspace(path.join(ws, "project"));
  try {
    assert.ok(fs.existsSync(path.join(copy.root, "project", "f")));
    assert.ok(fs.existsSync(path.join(copy.root, "sibling-app", "f")));
  } finally {
    await fs.promises.rm(copy.root, { recursive: true, force: true });
  }
});

test("try: installed dependencies are left out of the scratch copy", async () => {
  const t = setup();
  fs.mkdirSync(path.join(t.repo, "node_modules/pkg"), { recursive: true });
  fs.writeFileSync(path.join(t.repo, "node_modules/pkg/index.js"), "module.exports = 1;\n");
  const copy = await privateWorkspace(t.repo);
  try {
    assert.equal(fs.existsSync(path.join(copy.project, "node_modules")), false, "the copy is bounded by source, not by installed packages");
    assert.equal(fs.existsSync(path.join(t.repo, "node_modules/pkg/index.js")), true, "the real install is untouched");
  } finally {
    await fs.promises.rm(copy.root, { recursive: true, force: true });
  }
});

test("try: a stopped experiment leaves no scratch copy behind", async () => {
  const t = setup();
  const controller = new AbortController();
  controller.abort();
  const before = new Set(fs.readdirSync(os.tmpdir()).filter((f) => f.startsWith("pb-try-")));
  await assert.rejects(() => privateWorkspace(t.repo, controller.signal), /stopped before its scratch copy/);
  const added = fs.readdirSync(os.tmpdir()).filter((f) => f.startsWith("pb-try-") && !before.has(f));
  assert.deepEqual(added, [], "the partial copy was removed");
});

test("try: a symlink loop is skipped instead of hanging the scratch copy", async () => {
  const t = setup();
  fs.symlinkSync("..", path.join(t.repo, "self"));
  const copy = await privateWorkspace(t.repo);
  try {
    assert.equal(fs.existsSync(path.join(copy.project, "self")), false);
  } finally {
    await fs.promises.rm(copy.root, { recursive: true, force: true });
  }
});

test("try: a linked worktree's scratch git is fresh and points inside the copy", async () => {
  const t = setup();
  const linked = path.join(t.workspace, "linked");
  sh(t.repo, `git worktree add -q -b wt ${linked}`);
  const copy = await privateWorkspace(linked);
  try {
    assert.equal(fs.lstatSync(path.join(copy.project, ".git")).isDirectory(), true, "a fresh git dir, not a pointer file");
    const top = sh(copy.project, "git rev-parse --show-toplevel").trim();
    assert.equal(fs.realpathSync(top), fs.realpathSync(copy.project), "git's worktree is the scratch copy");
  } finally {
    await fs.promises.rm(copy.root, { recursive: true, force: true });
  }
});

test("try: a .git pointer cannot make the scratch copy write to the real gitdir", async () => {
  const t = setup();
  const realGit = path.join(t.workspace, "real-gitdir");
  fs.renameSync(path.join(t.repo, ".git"), realGit);
  fs.writeFileSync(path.join(t.repo, ".git"), `gitdir: ${realGit}\n`);
  const copy = await privateWorkspace(t.repo);
  try {
    const config = fs.readFileSync(path.join(copy.project, ".git/config"), "utf8");
    assert.equal(config.includes(realGit), false, "the real gitdir is never named in the copy");
    const top = sh(copy.project, "git rev-parse --show-toplevel").trim();
    assert.equal(fs.realpathSync(top), fs.realpathSync(copy.project), "git resolves inside the scratch root");
  } finally {
    await fs.promises.rm(copy.root, { recursive: true, force: true });
  }
});

test("try: a copied core.worktree pointing at the real workspace cannot redirect the scratch git", async () => {
  const t = setup();
  sh(t.repo, `git config core.worktree ${t.repo}`);
  sh(t.repo, "git config core.hooksPath /tmp/pb-hostile-hooks");
  const copy = await privateWorkspace(t.repo);
  try {
    const config = fs.readFileSync(path.join(copy.project, ".git/config"), "utf8");
    assert.match(config, /worktree\s*=\s*\S+/, "the worktree is pinned locally");
    assert.equal(config.includes(t.repo), false, "the real workspace is not the worktree");
    assert.equal(config.includes("/tmp/pb-hostile-hooks"), false, "no inherited hooks path survives");
    assert.match(config, /hooksPath\s*=\s*\/dev\/null/, "hooks are pointed at nothing");
    const top = sh(copy.project, "git rev-parse --show-toplevel").trim();
    assert.equal(fs.realpathSync(top), fs.realpathSync(copy.project), `scratch git resolves inside the scratch root, not ${top}`);
    fs.writeFileSync(path.join(t.repo, "real-only.txt"), "secret\n");
    assert.doesNotMatch(sh(copy.project, "git status --porcelain"), /real-only\.txt/, "git status cannot see the real workspace");
  } finally {
    await fs.promises.rm(copy.root, { recursive: true, force: true });
  }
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
    return async (input: Record<string, unknown>, toolName = "bash") => handlers.tool_call({ toolName, input });
  };
  assert.equal((await load()({ command: "ls" }))?.block, true, "fails closed");
  process.env[TRY_GUARD_ENV] = JSON.stringify({ commandSec: 30, runSec: 0 });
  process.env.AWS_SECRET_ACCESS_KEY = "secret";
  process.env.ANTHROPIC_API_KEY = "sk-ant-secret";
  process.env.OPENAI_API_KEY = "sk-open-secret";
  process.env.GH_TOKEN = "gh-secret";
  const call = load();
  assert.match((await call({ command: "git push origin main" }))?.reason ?? "", /never writes to a system outside this machine/);
  for (const command of ["x=push; git $x origin main", "curl -X $(printf POST) https://x"])
    assert.match((await call({ command }))?.reason ?? "", /never writes to a system outside this machine/, command);
  assert.equal((await call({ command: "ls" }, "powershell"))?.block, true);
  for (const path of ["@/etc/passwd", "file:///etc/passwd"])
    assert.equal((await call({ path }, "read"))?.block, true, `reads through ${path} stay inside the copy`);
  assert.equal((await call({ path: "package.json" }, "read")), undefined, "an ordinary read still works");
  const input: Record<string, unknown> = { command: "node bench.mjs", timeout: 600 };
  assert.equal(await call(input), undefined);
  const command = String(input.command);
  assert.match(command, /^unset .*ANTHROPIC_API_KEY.*AWS_SECRET_ACCESS_KEY.*OPENAI_API_KEY.*PI_PB_TRY_GUARD.*; export .*; node bench\.mjs$/);
  const home = /HOME='([^']+)'/.exec(command)?.[1] ?? "";
  assert.ok(home && fs.existsSync(home) && fs.readdirSync(home).length === 0, "the command uses a fresh empty home");
  assert.ok(command.includes(`XDG_CONFIG_HOME='${home}/.config'`), "config lookups go there too");
  assert.match(command, /GH_CONFIG_DIR=/);
  assert.match(command, /unset .*\bGH_TOKEN\b/, "a token in the environment is dropped too");
  assert.equal(command.includes(os.homedir()), false, "the real home is never in the prefix");
  assert.equal(input.timeout, 30);
});

test("try: an experiment changes only a private copy of the project and its siblings", async () => {
  const t = setup({ sibling: true });
  process.env.MOCK_TRY_WRITE = JSON.stringify({ "src/order.mjs": "broken\n", "scratch.txt": "x\n", "../sibling-web/src/view.mjs": "broken\n" });
  const before = t.read("src/order.mjs");
  const r = await t.tool("pb_try", { goal: "measure src/order.mjs and scratch.txt and ../web/src/view.mjs" });
  assert.equal(t.read("src/order.mjs"), before, "the real project is untouched");
  assert.equal(fs.existsSync(path.join(t.repo, "scratch.txt")), false);
  assert.equal(fs.readFileSync(path.join(t.sibling, "src/view.mjs"), "utf8"), "export const view = () => 'list';\n");
  assert.match(r.text, /scratch copy of the workspace/);
  assert.equal(r.text.includes("not touched"), false, "the answer does not promise a sandbox it doesn't have");
});

test("try: parallel experiments never write to the real workspace", async () => {
  const t = setup();
  process.env.MOCK_TRY_WRITE = JSON.stringify({ "a.txt": "a\n", "b.txt": "b\n" });
  const [slow, fast] = await Promise.all([t.tool("pb_try", { goal: "slow: write a.txt" }), new Promise((r) => setTimeout(r, 50)).then(() => t.tool("pb_try", { goal: "write b.txt" }))]);
  assert.equal(fs.existsSync(path.join(t.repo, "a.txt")) || fs.existsSync(path.join(t.repo, "b.txt")), false);
  assert.match(slow.text, /scratch copy/);
  assert.match(fast.text, /scratch copy/);
});

const scripted = (steps: object[], o: { idleMs?: number; maxToolCalls?: number; timeoutMs?: number } = {}) => {
  process.env.MOCK_RUN = JSON.stringify(steps);
  return runFresh({ cwd: ".", role: "test", systemPrompt: "RUNNER TEST", brief: "", prompt: "", tools: ["read"], ...o }).finally(() => delete process.env.MOCK_RUN);
};

test("try: a parent's concurrent writes survive an experiment", async () => {
  const t = setup();
  process.env.MOCK_TRY_WRITE = JSON.stringify({ "src/order.mjs": "broken\n" });
  const before = t.read("src/order.mjs");
  const experiment = t.tool("pb_try", { goal: "slow: measure src/order.mjs" });
  await new Promise((r) => setTimeout(r, 100));
  await t.tool("write", { path: "src/kept.mjs", content: "human\n" });
  await t.tool("bash", { command: "printf 'shell\\n' > src/from-shell.mjs; sleep 0.3" });
  const r = await experiment;
  assert.equal(t.read("src/kept.mjs"), "human\n", "the parent's edit survived");
  assert.equal(t.read("src/from-shell.mjs"), "shell\n", "the parent's shell edit survived");
  assert.equal(t.read("src/order.mjs"), before, "the experiment touched only its copy");
  assert.match(r.text, /scratch copy/);
});

test("try: the copy skips links that leave the repository and entries that are not regular files", async () => {
  const t = setup();
  const secret = path.join(t.workspace, "secret.txt");
  fs.writeFileSync(secret, "TOPSECRET\n");
  fs.symlinkSync(secret, path.join(t.repo, "src/leak.txt"));
  sh(t.repo, "mkfifo src/pipe");
  const copy = await privateWorkspace(t.repo);
  try {
    assert.equal(fs.existsSync(path.join(copy.project, "src/leak.txt")), false, "a link out of the repository is not copied");
    assert.equal(fs.existsSync(path.join(copy.project, "src/pipe")), false, "a FIFO is not copied");
    assert.equal(fs.readFileSync(path.join(copy.project, "src/order.mjs"), "utf8"), t.read("src/order.mjs"), "an ordinary file is copied");
  } finally {
    await fs.promises.rm(copy.root, { recursive: true, force: true });
  }
});

test("try: a killed experiment leaves the real workspace untouched", async () => {
  const t = setup({ config: { tryTimeoutSec: 1 } });
  process.env.MOCK_TRY_WRITE = JSON.stringify({ "src/order.mjs": "broken\n" });
  const before = t.read("src/order.mjs");
  const r = await t.tool("pb_try", { goal: "hang: measure src/order.mjs" });
  assert.match(r.error ?? "", /stopped at tryTimeoutSec/);
  assert.equal(t.read("src/order.mjs"), before, "a killed experiment still only wrote its copy");
});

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
  const exact = await scripted([{ calls: 3 }, { say: "never reached" }], { maxToolCalls: 3 });
  assert.equal(exact.stoppedBy, "steps", "exactly the limit is the limit");
  const t = setup({ config: { maxResearchSteps: 3 } });
  process.env.MOCK_RUN = JSON.stringify([{ say: "cancel is in src/order.mjs" }, { calls: 2 }, { calls: 2 }, { say: "never reached" }]);
  const r = await t.tool("pb_explore", { question: "where is cancel?" });
  delete process.env.MOCK_RUN;
  assert.equal(r.error, undefined, "an answer, not an error");
  assert.match(r.text, /used its 3 tool calls before finishing/);
  assert.match(r.text, /It read: src\/f0.ts, src\/f1.ts/);
  assert.match(r.text, /What it had so far:\ncancel is in src\/order.mjs/);
});
