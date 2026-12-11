/** pb_explore and pb_try: answers from a fresh context; pb_try works in a scratch copy and asks before anything risky. */
import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, test } from "node:test";
import { copyBudget, copyRepositoryFiles, privateWorkspace } from "../extensions/pb/research.ts";
import { runFresh } from "../extensions/pb/runner.ts";
import { setNotifySink } from "../extensions/pb/notify.ts";
import { sandboxCommand } from "../extensions/pb/shell-rules.ts";
import tryGuard, { REFUSE, RUN, RUN_WITH_LOGINS, TRY_GUARD_ENV, TRY_GUARD_EXTENSION, trySandboxRoots, tryWritableRoots } from "../extensions/pb/try-guard.ts";
import { workingSandbox } from "../extensions/pb/sandbox.ts";
import { projectRepo, realLanding, siblingRepo, tempRoots, writableIn } from "../extensions/pb/workspace.ts";
import { setup, sh, withoutSandbox } from "./harness.mts";
import { tempDir } from "./temp.mts";

afterEach(() => {
  for (const k of ["MOCK_RUN", "MOCK_ARGS_OUT", "MOCK_GUARD_OUT", "MOCK_SYSTEM_OUT", "MOCK_TRY_WRITE", "MOCK_TRY_STEPS", "MOCK_EXPLORE_ANSWER", "MOCK_TRY_ASK", "MOCK_ASK_OUT", TRY_GUARD_ENV, "AWS_SECRET_ACCESS_KEY", "ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GH_TOKEN"]) delete process.env[k];
});

test("explore: answers from a fresh context with read tools only, no shell and no guard", async () => {
  const t = setup();
  process.env.MOCK_ARGS_OUT = path.join(t.workspace, "args.txt");
  const r = await t.tool("pb_explore", { question: "where is cancel?" });
  assert.match(r.text, /cancel lives in src\/order.mjs:1/);
  const args = JSON.parse(fs.readFileSync(process.env.MOCK_ARGS_OUT, "utf8")) as { tools: string[]; customTools: string[]; systemPrompt: string; loader: Record<string, unknown> };
  assert.deepEqual(args.tools, ["read", "grep", "find", "ls"], "the explorer's allowlist and nothing else: no shell, no writes");
  assert.deepEqual(args.customTools, [], "and no custom tools either");
  // The SDK session carries only pb's prompt: no extensions, discovered context files, skills or prompt
  // templates are loaded — the context file arrives as the headings index in the system prompt instead.
  assert.match(args.systemPrompt, /^You are an EXPLORER/, "pb's prompt is the session's system prompt");
  assert.equal(args.loader.noExtensions, true);
  assert.equal(args.loader.noContextFiles, true, "no discovered context files: the headings index replaces them");
  assert.equal(args.loader.noSkills, true);
  assert.equal(args.loader.noPromptTemplates, true);
});

test("try: at its step budget the trier is steered to conclude instead of being cut off mid-answer", async () => {
  const t = setup({ config: { maxResearchSteps: 5 } });
  process.env.MOCK_TRY_STEPS = "5";
  const steerOut = path.join(t.workspace, "steer.txt");
  process.env.MOCK_STEER_OUT = steerOut;
  const r = await t.tool("pb_try", { goal: "does cancel throw on a shipped order?" });
  assert.match(r.text, /It works/, "the conclusion the steer bought, whole — nothing capped");
  assert.match(fs.readFileSync(steerOut, "utf8"), /budget is spent/, "pb steered it once, at the limit");
  delete process.env.MOCK_TRY_STEPS;
});

test("explore: the run's spend is logged for the change's cost line", async () => {
  const t = setup();
  await t.tool("pb_explore", { question: "where is cancel?" });
  const entries = fs.readFileSync(path.join(t.repo, ".pi/pb/log.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  const run = entries.find((e: { type?: string }) => e.type === "run");
  assert.equal(run?.role, "explorer");
  assert.equal(run?.input, 3_000, "the mock's reported input tokens, summed over the run");
  assert.equal(run?.output, 400);
});

test("explore: the system prompt carries the context file's headings index, not its body", async () => {
  const t = setup();
  fs.writeFileSync(path.join(t.repo, "AGENTS.md"), "# Map\nbody that stays on disk\n## Standards\nengineering body that also stays on disk\n");
  process.env.MOCK_SYSTEM_OUT = path.join(t.workspace, "system.txt");
  await t.tool("pb_explore", { question: "where is cancel?" });
  const system = fs.readFileSync(process.env.MOCK_SYSTEM_OUT, "utf8");
  assert.match(system, /Project context: AGENTS\.md/);
  assert.match(system, /- ## Standards/, "the headings travel");
  assert.doesNotMatch(system, /body that stays on disk/, "the body does not: the role reads sections on demand");
  assert.match(system, /a headings index of it is appended to your instructions/, "the explorer is told where the index came from");
});

test("try: a sibling named app does not collide with the project's scratch folder", async () => {
  const ws = fs.realpathSync(tempDir("pb-app-"));
  for (const dir of ["project", "app"]) {
    const repo = path.join(ws, dir);
    fs.mkdirSync(repo);
    sh(repo, "git init -q && git config user.email t@t && git config user.name t && echo x > f && git add -A && git commit -qm init");
  }
  // pb copies a sibling only once `workspace` names it.
  fs.mkdirSync(path.join(ws, "project", ".pi/pb"), { recursive: true });
  fs.writeFileSync(path.join(ws, "project", ".pi/pb/config.json"), JSON.stringify({ workspace: ["../app"] }));
  const copy = await privateWorkspace(path.join(ws, "project"));
  try {
    assert.ok(fs.existsSync(path.join(copy.root, "project", "f")));
    assert.ok(fs.existsSync(path.join(copy.root, "sibling-app", "f")));
  } finally {
    await fs.promises.rm(copy.root, { recursive: true, force: true });
  }
});

test("try: a caller's named repositories are copied like configured siblings", async () => {
  const t = setup({ sibling: true });
  // No workspace config names ../web: only the caller's list puts it in the copy.
  const copy = await privateWorkspace(t.repo, undefined, [projectRepo(t.repo), siblingRepo(t.repo, "../web")!]);
  try {
    assert.ok(fs.existsSync(path.join(copy.root, "project", "src/order.mjs")));
    assert.ok(fs.existsSync(path.join(copy.root, "sibling-web", "src/view.mjs")), "the named sibling's files are in the copy, under its sibling-<name> folder");
  } finally {
    await fs.promises.rm(copy.root, { recursive: true, force: true });
  }
});

test("try: the guard's private home and the tests' own folders are gone once their process exits", () => {
  const tmp = fs.realpathSync(tempDir("pb-tmp-"));
  const script = `import guard from ${JSON.stringify(path.resolve("extensions/pb/try-guard.ts"))}; import { tempDir } from ${JSON.stringify(path.resolve("test/temp.mts"))};
guard({ on() {} }); tempDir("pb-made-"); if (fs.readdirSync(process.env.TMPDIR).length !== 2) process.exit(3);`;
  execFileSync(process.execPath, ["--input-type=module", "-e", `import fs from "node:fs"; ${script}`], { env: { ...process.env, TMPDIR: tmp }, stdio: "pipe" });
  assert.deepEqual(fs.readdirSync(tmp), [], "nothing left behind");
});

test("try: installed dependencies are linked into the scratch copy, never copied or committed", async () => {
  const t = setup();
  fs.mkdirSync(path.join(t.repo, "node_modules/pkg"), { recursive: true });
  fs.writeFileSync(path.join(t.repo, "node_modules/pkg/index.js"), "module.exports = 1;\n");
  fs.mkdirSync(path.join(t.repo, "packages/a/node_modules/dep"), { recursive: true });
  fs.writeFileSync(path.join(t.repo, "packages/a/package.json"), "{}\n");
  fs.writeFileSync(path.join(t.repo, "packages/a/node_modules/dep/index.js"), "module.exports = 2;\n");
  const copy = await privateWorkspace(t.repo);
  try {
    const link = path.join(copy.project, "node_modules");
    assert.equal(fs.lstatSync(link).isSymbolicLink(), true, "the copy is bounded by source, not by installed packages");
    assert.equal(fs.realpathSync(link), fs.realpathSync(path.join(t.repo, "node_modules")), "an experiment imports what the project runs");
    assert.equal(sh(copy.project, "git ls-files node_modules").trim(), "", "the scratch commit holds no install");
    const inner = path.join(copy.project, "packages/a/node_modules");
    assert.equal(fs.realpathSync(inner), fs.realpathSync(path.join(t.repo, "packages/a/node_modules")), "a workspace package's install is linked too");
    assert.equal(sh(copy.project, "git ls-files packages").trim(), "packages/a/package.json");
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
  assert.deepEqual(JSON.parse(settings), { commandSec: 30, runSec: 120, protect: [t.repo] });
  assert.equal(args[args.indexOf("-e") + 1], TRY_GUARD_EXTENSION);
  assert.equal(args[args.indexOf("--tools") + 1], "read,grep,find,ls,write,edit,bash");
  assert.equal(args[args.indexOf("--mode") + 1], "rpc", "driven over RPC, so the guard's questions reach the human");
});

/** The command a sandbox wrapper runs, or the command itself when this machine has no working sandbox. */
const insideSandbox = (command: string): string => {
  const m = /\/bin\/bash'? '?-c'? ('(?:[^']|'\\'')*')$/.exec(command);
  return m ? m[1].slice(1, -1).replaceAll("'\\''", "'") : command;
};

const sandboxed = workingSandbox([os.tmpdir()], []) !== undefined;

test("try guard: the sandbox allows every temp root the guard frees, in both profiles", () => {
  const scratch = fs.realpathSync(tempDir("pb-try-roots-"));
  const cwd = path.join(scratch, "project");
  const guardRoots = tryWritableRoots(cwd);
  const sandboxRoots = trySandboxRoots(cwd);
  for (const root of guardRoots) assert.ok(sandboxRoots.includes(root), `the sandbox writes where the guard frees writes: ${root}`);
  const writable = writableIn(guardRoots, []);
  const tmpIsDir = (() => { try { return fs.statSync("/tmp").isDirectory(); } catch { return false; } })();
  if (tmpIsDir)
    assert.ok(tempRoots().some((root) => realLanding(root) === realLanding("/tmp")), "the folder /tmp leads to is a temp root the two lists share");
  const profile = sandboxCommand("true", { kind: "sandbox-exec", writable: sandboxRoots.map(realLanding), protect: [] });
  const binds = sandboxCommand("true", { kind: "bwrap", writable: sandboxRoots.map(realLanding), protect: [] });
  for (const root of tempRoots()) {
    assert.equal(writable(path.join(root, "pb-temp-root-check")), true, `the guard frees a write under ${root}`);
    const landed = realLanding(root);
    assert.ok(profile.includes(`(subpath ${JSON.stringify(landed)})`), `sandbox-exec writes under ${landed}`);
    assert.ok(binds.includes(`'--bind' '${landed}' '${landed}'`), `bwrap binds ${landed}`);
  }
});

test("try guard: what no rule names runs in an OS sandbox that cannot write to the real workspace; what the human approved runs outside it", { skip: !sandboxed && "this machine has no working sandbox-exec or bwrap" }, async () => {
  const real = fs.realpathSync(tempDir("pb-real-ws-"));
  fs.mkdirSync(path.join(real, "src"));
  const scratch = fs.realpathSync(tempDir("pb-scratch-"));
  process.env[TRY_GUARD_ENV] = JSON.stringify({ commandSec: 0, runSec: 0, protect: [real] });
  const handlers: Record<string, (e: any, ctx: any) => any> = {};
  tryGuard({ on: (event: string, h: (e: any, ctx: any) => any) => (handlers[event] = h) } as never);
  const run = async (command: string, answer?: string) => {
    const input: Record<string, unknown> = { command };
    const ctx = { hasUI: true, ui: { select: async () => answer } };
    assert.equal(await handlers.tool_call({ toolName: "bash", input }, ctx), undefined);
    return execFileSync("/bin/bash", ["-c", `${String(input.command)}; echo "exit=$?"`], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  };
  // A script's write is invisible to the text rules: only the sandbox stops it.
  const hidden = `node -e "require('fs').writeFileSync(process.argv[1], 'x')" ${real}/src/hidden.txt`;
  assert.match(await run(hidden), /exit=[1-9]/);
  assert.equal(fs.existsSync(path.join(real, "src/hidden.txt")), false, "the real workspace was not written");
  assert.match(await run(`node -e "require('fs').writeFileSync(process.argv[1], 'x')" ${scratch}/ok.txt`), /exit=0/);
  assert.equal(fs.readFileSync(path.join(scratch, "ok.txt"), "utf8"), "x", "the temp directory is the trier's");
  // Inside the sandbox a write path is never a question: a write outside the copy simply fails.
  assert.match(await run(`touch ${real}/src/unasked.txt`), /exit=[1-9]/);
  assert.equal(fs.existsSync(path.join(real, "src/unasked.txt")), false);
  // Named by the rules (git configured from the environment) and approved with the human's logins: it runs outside.
  await run(`GIT_DIR=/nonexistent touch ${real}/src/approved.txt`, RUN_WITH_LOGINS);
  assert.equal(fs.existsSync(path.join(real, "src/approved.txt")), true);
});

test("try guard: without settings no shell at all; with them no credentials, and no command outlasting its limit", async () => {
  const load = () => {
    const handlers: Record<string, (e: any, ctx: any) => any> = {};
    tryGuard({ on: (event: string, h: (e: any, ctx: any) => any) => (handlers[event] = h) } as never);
    return async (input: Record<string, unknown>, toolName = "bash") => handlers.tool_call({ toolName, input }, { hasUI: false });
  };
  assert.equal((await load()({ command: "ls" }))?.block, true, "fails closed");
  process.env[TRY_GUARD_ENV] = JSON.stringify({ commandSec: 30, runSec: 0, protect: [] });
  process.env.AWS_SECRET_ACCESS_KEY = "secret";
  process.env.ANTHROPIC_API_KEY = "sk-ant-secret";
  process.env.OPENAI_API_KEY = "sk-open-secret";
  process.env.GH_TOKEN = "gh-secret";
  const call = load();
  assert.equal((await call({ command: "ls" }, "powershell"))?.block, true);
  const input: Record<string, unknown> = { command: "node bench.mjs | head -5 && echo done", timeout: 600 };
  assert.equal(await call(input), undefined, "an ordinary experiment runs without a question");
  const command = insideSandbox(String(input.command));
  assert.match(command, /^unset .*ANTHROPIC_API_KEY.*AWS_SECRET_ACCESS_KEY.*OPENAI_API_KEY.*PI_PB_TRY_GUARD.*; export .*; node bench\.mjs \| head -5 && echo done$/);
  const home = /HOME='([^']+)'/.exec(command)?.[1] ?? "";
  assert.ok(home && fs.existsSync(home) && fs.readdirSync(home).length === 0, "the command uses a fresh empty home");
  assert.ok(command.includes(`XDG_CONFIG_HOME='${home}/.config'`), "config lookups go there too");
  assert.match(command, /GH_CONFIG_DIR=/);
  assert.match(command, /unset .*\bGH_TOKEN\b/, "a token in the environment is dropped too");
  assert.equal(command.includes(os.homedir()), false, "the real home is never in the prefix");
  assert.equal(input.timeout, 30);
});

test("try guard: without a sandbox, a risky step is put to the human; with nobody to answer it is refused, and logins are lent only when approved", withoutSandbox(async () => {
  const real = fs.realpathSync(tempDir("pb-real-ws-"));
  process.env[TRY_GUARD_ENV] = JSON.stringify({ commandSec: 0, runSec: 0, protect: [real] });
  process.env.GH_TOKEN = "gh-secret";
  const handlers: Record<string, (e: any, ctx: any) => any> = {};
  tryGuard({ on: (event: string, h: (e: any, ctx: any) => any) => (handlers[event] = h) } as never);
  const asked: string[] = [];
  const answers: string[] = [];
  const human = { hasUI: true, ui: { select: async (title: string, options: string[]) => (asked.push(`${title} [${options.join("|")}]`), answers.shift()) } };
  const call = (input: Record<string, unknown>, toolName = "bash", ctx: unknown = human) => handlers.tool_call({ toolName, input }, ctx);

  assert.match((await call({ command: "git push origin main" }, "bash", { hasUI: false }))?.reason ?? "", /did not approve a push/, "headless: refused");
  assert.equal(await call({ command: `mkdir -p ${os.tmpdir()}/pb-guard-cache && touch ${os.tmpdir()}/pb-guard-notes` }, "bash", { hasUI: false }), undefined, "a literal path in the temp directory is the trier's, judged as written");
  assert.match((await call({ command: 'touch "$HOME/notes"' }, "bash", { hasUI: false }))?.reason ?? "", /did not approve a change to a path pb can't read/, "a $HOME target is no longer resolved through the scrubbed env: it is a question, refused headless");
  answers.push(REFUSE);
  assert.match((await call({ command: "psql -c 'insert into t values (1)'" }))?.reason ?? "", /did not approve/);
  assert.match(asked[0], /a write through a database client[\s\S]*\[Run it with my logins\|Refuse\]/);
  answers.push(RUN_WITH_LOGINS);
  const approved: Record<string, unknown> = { command: "psql -c 'select count(*) from orders'" };
  assert.equal(await call(approved), undefined);
  assert.equal(approved.command, "psql -c 'select count(*) from orders'", "approved with logins: run as the human, unscrubbed");
  const again: Record<string, unknown> = { command: "psql -c 'select count(*) from orders'" };
  assert.equal(await call(again), undefined);
  assert.equal(asked.length, 2, "one decision is never asked twice");

  const outside = path.join(os.homedir(), "pb-guard-test-file.txt");
  answers.push(REFUSE);
  assert.match((await call({ path: outside, content: "x" }, "write"))?.reason ?? "", /did not approve a change to/);
  assert.equal(await call({ path: path.join(os.tmpdir(), "pb-scratch.mjs"), content: "x" }, "write"), undefined, "the temp directory is the trier's");
  answers.push(REFUSE);
  assert.match((await call({ path: path.join(real, "src/a.mjs"), content: "x" }, "write"))?.reason ?? "", /did not approve a change to/, "the real workspace is never the trier's, even in the temp directory");
  answers.push(REFUSE);
  assert.match((await call({ path: "~/.aws/credentials" }, "read"))?.reason ?? "", /did not approve a read of/);
  assert.equal(await call({ path: "package.json" }, "read"), undefined, "an ordinary read still works");
  answers.push(RUN);
  const rm: Record<string, unknown> = { command: `rm -f ${outside}` };
  assert.equal(await call(rm), undefined);
  assert.match(String(rm.command), /^unset /, "approved without logins: still scrubbed");
}));

test("try: a question from the experiment reaches the human in the session that asked, and their answer goes back", async () => {
  const sent: [string, string][] = [];
  setNotifySink((title, body) => sent.push([title, body]));
  try {
    const t = setup();
    process.env.MOCK_TRY_ASK = JSON.stringify({ method: "select", title: "pb_try wants to run a push:\n\ngit push", options: [RUN_WITH_LOGINS, REFUSE] });
    process.env.MOCK_ASK_OUT = path.join(t.workspace, "answer.json");
    t.answers.select.push(REFUSE);
    const r = await t.tool("pb_try", { goal: "does the push hook run?" });
    assert.match(r.text, /It works/);
    assert.ok(t.selectTitles.some((title) => /pb_try wants to run a push/.test(title)), "the human saw it");
    assert.deepEqual(sent, [["pb", "asks you about a push"]], "one ping, with pb's reason and not the command text");
    assert.deepEqual(JSON.parse(fs.readFileSync(process.env.MOCK_ASK_OUT, "utf8")), { type: "extension_ui_response", id: "ask-1", value: REFUSE });
  } finally {
    setNotifySink(undefined);
  }
});

test("try: with no UI in the session that asked, the experiment's question is cancelled, never approved", async () => {
  const sent: [string, string][] = [];
  setNotifySink((title, body) => sent.push([title, body]));
  try {
    const t = setup({ ui: false });
    process.env.MOCK_TRY_ASK = JSON.stringify({ method: "select", title: "pb_try wants to run a push", options: [RUN_WITH_LOGINS, REFUSE] });
    process.env.MOCK_ASK_OUT = path.join(t.workspace, "answer.json");
    await t.tool("pb_try", { goal: "does the push hook run?" });
    assert.deepEqual(JSON.parse(fs.readFileSync(process.env.MOCK_ASK_OUT, "utf8")), { type: "extension_ui_response", id: "ask-1", cancelled: true });
    assert.deepEqual(sent, [], "nobody to ask, nobody to ping");
  } finally {
    setNotifySink(undefined);
  }
});

test("try: an experiment changes only a private copy of the project and its siblings", async () => {
  const t = setup({ sibling: true, config: { workspace: ["../web"] } });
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

const scripted = (steps: object[], o: { idleMs?: number; maxToolCalls?: number; timeoutMs?: number; finalTurn?: { message: string; grace: number } } = {}) => {
  process.env.MOCK_RUN = JSON.stringify(steps);
  return runFresh({ cwd: ".", role: "test", systemPrompt: "RUNNER TEST", brief: "", prompt: "", tools: ["read"], ...o }).finally(() => delete process.env.MOCK_RUN);
};

test("runner: an SDK run refuses a shell, file tools and extensions instead of silently dropping them", async () => {
  const base = { cwd: ".", role: "test", systemPrompt: "RUNNER TEST", brief: "", prompt: "" };
  await assert.rejects(runFresh({ ...base, tools: ["bash"], transport: "sdk" }), /read-only and never gets bash/);
  await assert.rejects(runFresh({ ...base, tools: ["read", "write"], transport: "sdk" }), /never gets write/);
  await assert.rejects(runFresh({ ...base, tools: ["read"], transport: "sdk", extensions: ["guard.ts"] }), /loads no extensions/);
  await assert.rejects(runFresh({ ...base, tools: ["read"], transport: "sdk", ask: async () => true }), /no extensions, environment or dialogs/);
});

test("runner over RPC: the session is found with get_state, since Pi prints no session header in that mode", async () => {
  const dir = fs.realpathSync(tempDir("pb-sessions-"));
  let named: string | undefined;
  const r = await runFresh({ cwd: ".", role: "test", systemPrompt: "You are a TRIER", brief: "", prompt: "", tools: ["read"], sessionDir: dir, onSession: (file) => (named = file), ask: async () => undefined });
  assert.ok(r.sessionFile?.startsWith(dir), "the run's transcript is named");
  assert.equal(named, r.sessionFile, "and announced while it runs");
});

test("runner over RPC: a run that settles before Pi answers get_state still finds its session", async () => {
  const dir = fs.realpathSync(tempDir("pb-sessions-"));
  process.env.MOCK_STATE_DELAY = "300";
  try {
    const r = await runFresh({ cwd: ".", role: "test", systemPrompt: "You are a TRIER", brief: "", prompt: "", tools: ["read"], sessionDir: dir, ask: async () => undefined });
    assert.ok(r.sessionFile?.startsWith(dir), "the answer was waited for");
    assert.match(r.text, /It works/);
  } finally {
    delete process.env.MOCK_STATE_DELAY;
  }
});

test("runner over RPC: a question pb can't relay is cancelled at once, never left waiting", async () => {
  process.env.MOCK_TRY_ASK = JSON.stringify({ method: "input", title: "Your name?" });
  const out = path.join(fs.realpathSync(tempDir("pb-ask-")), "answer.json");
  process.env.MOCK_ASK_OUT = out;
  let asked = 0;
  const r = await runFresh({ cwd: ".", role: "test", systemPrompt: "You are a TRIER", brief: "", prompt: "", tools: ["read"], idleMs: 5_000, ask: async () => (asked++, "x") });
  assert.equal(r.stoppedBy, undefined, "the run went on");
  assert.deepEqual(JSON.parse(fs.readFileSync(out, "utf8")), { type: "extension_ui_response", id: "ask-1", cancelled: true });
  assert.equal(asked, 0);
});

test("runner over RPC: a prompt Pi handled or queued instead of starting ends the run with a reason", async () => {
  process.env.MOCK_PROMPT_DISPOSITION = "handled";
  try {
    const r = await runFresh({ cwd: ".", role: "test", systemPrompt: "You are a TRIER", brief: "", prompt: "", tools: ["read"], timeoutMs: 5_000, ask: async () => undefined });
    assert.match(r.error ?? "", /did not start \(Pi handled the prompt\)/);
    assert.equal(r.stoppedBy, undefined, "ended at once, not by its time limit");
  } finally {
    delete process.env.MOCK_PROMPT_DISPOSITION;
  }
});

test("runner: the run's clock stands still while the human answers a dialog", async () => {
  process.env.MOCK_TRY_ASK = JSON.stringify({ method: "select", title: "pb_try wants to run a push", options: [RUN, REFUSE] });
  const answer = (): Promise<string> => new Promise((r) => setTimeout(() => r(REFUSE), 900));
  const r = await runFresh({ cwd: ".", role: "test", systemPrompt: "You are a TRIER", brief: "", prompt: "", tools: ["read"], timeoutMs: 400, ask: answer });
  assert.equal(r.stoppedBy, undefined, "a slow human does not use up the run's time");
  assert.match(r.text, /It works/);
});

test("try guard: a command's share of the run's time does not count the human's thinking", async () => {
  process.env[TRY_GUARD_ENV] = JSON.stringify({ commandSec: 0, runSec: 3, protect: [] });
  const handlers: Record<string, (e: any, ctx: any) => any> = {};
  tryGuard({ on: (event: string, h: (e: any, ctx: any) => any) => (handlers[event] = h) } as never);
  const slowHuman = { hasUI: true, ui: { select: () => new Promise((r) => setTimeout(() => r(RUN), 1500)) } };
  const input: Record<string, unknown> = { command: "rm -rf /home/elsewhere/x" };
  assert.equal(await handlers.tool_call({ toolName: "bash", input }, slowHuman), undefined);
  assert.equal(input.timeout, 2, "the 1.5 s spent deciding is not taken from the command");
});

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

test("try: the scratch copy holds git's own files, so ignored build output never travels", async () => {
  const t = setup({ sibling: true, config: { workspace: ["../web"] }, files: { ".gitignore": ".pi/\nbuild/\n.venv/\n" } });
  t.write("build/big.bin", "x".repeat(4096));
  t.write(".venv/lib/dep.mjs", "export const dep = 1;\n");
  t.write("notes.txt", "untracked, not ignored\n");
  t.write("run.sh", "#!/bin/sh\necho built\n");
  sh(t.repo, "chmod +x run.sh");
  fs.writeFileSync(path.join(t.workspace, "elsewhere.txt"), "outside\n");
  fs.symlinkSync(path.join(t.workspace, "elsewhere.txt"), path.join(t.repo, "src/outside.mjs"));
  // Names a listing must not misread: a space, a quote, a leading dash, a tab, a non-ASCII name.
  const odd = { "trailing space .mjs": "a\n", "quote\"d.mjs": "b\n", "-rf.mjs": "c\n", "tab\tname.mjs": "d\n", "ünïcode.mjs": "e\n" };
  for (const [name, content] of Object.entries(odd)) t.write(name, content);
  const copy = await privateWorkspace(t.repo);
  try {
    assert.equal(fs.existsSync(path.join(copy.project, "build/big.bin")), false, "gitignored build output is not copied");
    assert.equal(fs.existsSync(path.join(copy.project, ".venv")), false, "a gitignored virtualenv is not copied");
    assert.equal(fs.readFileSync(path.join(copy.project, "notes.txt"), "utf8"), "untracked, not ignored\n", "an untracked file that is not ignored is copied");
    assert.equal(fs.readFileSync(path.join(copy.project, "src/order.mjs"), "utf8"), t.read("src/order.mjs"), "every tracked file is copied");
    assert.equal(fs.statSync(path.join(copy.project, "run.sh")).mode & 0o111, fs.statSync(path.join(t.repo, "run.sh")).mode & 0o111, "a runnable script stays runnable");
    assert.equal(fs.existsSync(path.join(copy.project, "src/outside.mjs")), false, "a link that leaves the repository is skipped");
    assert.equal(fs.readFileSync(path.join(copy.root, "sibling-web/src/view.mjs"), "utf8"), "export const view = () => 'list';\n", "the configured sibling is copied beside the project");
    for (const [name, content] of Object.entries(odd)) assert.equal(fs.readFileSync(path.join(copy.project, name), "utf8"), content, `a name like ${JSON.stringify(name)} is copied whole, not read as an option`);
  } finally {
    await fs.promises.rm(copy.root, { recursive: true, force: true });
  }
});

test("try: a sibling nobody named in `workspace` is not in the scratch copy", async () => {
  const t = setup({ sibling: true });
  const copy = await privateWorkspace(t.repo);
  try {
    assert.equal(fs.existsSync(path.join(copy.root, "sibling-web")), false, "a neighbour of the project is the human's, not the experiment's");
    assert.equal(fs.existsSync(path.join(copy.project, "src/order.mjs")), true, "the project is copied as it was");
  } finally {
    await fs.promises.rm(copy.root, { recursive: true, force: true });
  }
});

test("try: a repository over the copy bound is refused before a byte is copied", async () => {
  const t = setup();
  t.write("data/blob.bin", "x".repeat(4096));
  const dest = path.join(tempDir("pb-bound-"), "project");
  const message = await copyRepositoryFiles(t.repo, dest, "../web", undefined, copyBudget(1024)).then(() => "", (e: Error) => e.message);
  assert.match(message, /\.\.\/web would copy \d+ files totalling 4 KB into the experiment, over pb's 1 KB bound/);
  assert.match(message, /workspace/, "the error says what to narrow");
  assert.equal(fs.existsSync(dest), false, "refused before the copy, so nothing was half-written");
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

/** One tool call per message, with a gap so a stop lands between messages rather than inside one burst. */
const paced = (n: number) => Array.from({ length: n }, () => [{ calls: 1 }, { silent: 40 }]).flat();

test("runner: at the budget one steering message buys a grace, and the grace has a limit of its own", async () => {
  const plain = await scripted(paced(10), { maxToolCalls: 3 });
  assert.equal(plain.stoppedBy, "steps");
  assert.equal(plain.toolCalls.length, 3, "without a final turn, the budget is the end of the run");

  const steered = await scripted(paced(10), { maxToolCalls: 3, finalTurn: { message: "report now", grace: 3 } });
  assert.equal(steered.stoppedBy, "steps", "the grace is a limit, not a second budget");
  assert.equal(steered.toolCalls.length, 6, "the run was still working when it was told to wrap up");
});

/** A repository of its own beside the project, committed, ready to be taken in as a submodule. */
function depRepo(at: string, files: Record<string, string>) {
  fs.mkdirSync(at, { recursive: true });
  for (const [name, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(at, name)), { recursive: true });
    fs.writeFileSync(path.join(at, name), content);
  }
  sh(at, "git init -q && git add -A && git -c user.email=t@t -c user.name=t commit -qm dep");
  return at;
}

const asSubmodule = (repo: string, url: string, at: string, name: string) => {
  sh(repo, `git -c protocol.file.allow=always -c user.email=t@t -c user.name=t submodule add --name ${name} --force "${url}" ${at}`);
  sh(repo, "git add -A && git -c user.email=t@t -c user.name=t commit -qm sub"); // a submodule someone really checked in
};

test("try: a link to a folder inside the repository travels as a link, and a submodule as its working files", async () => {
  const t = setup();
  t.write("packages/core/lib/utils.mjs", "export const twice = (n) => n * 2;\n");
  t.write("scripts/run.sh", "#!/bin/sh\necho run\n");
  sh(t.repo, "ln -s packages/core/lib lib && mkdir -p tools && ln -s ../scripts tools/bin-run && ln -s ../scripts bin-run");
  asSubmodule(t.repo, depRepo(path.join(t.workspace, "dep"), { "index.js": "export const dep = 1;\n" }), "deps/dep", "dep");
  // Recorded but never checked out: a submodule someone added and forgot is an empty folder, not a repository.
  asSubmodule(t.repo, depRepo(path.join(t.workspace, "ghost"), { "index.js": "export const ghost = 1;\n" }), "deps/ghost", "ghost");
  fs.rmSync(path.join(t.repo, "deps/ghost"), { recursive: true, force: true });
  const copy = await privateWorkspace(t.repo);
  try {
    assert.equal(fs.lstatSync(path.join(copy.project, "lib")).isSymbolicLink(), true, "a folder link stays a link, not a copied tree");
    assert.equal(fs.readlinkSync(path.join(copy.project, "lib")), "packages/core/lib", "and stays a relative one");
    assert.equal(fs.realpathSync(path.join(copy.project, "lib/utils.mjs")), fs.realpathSync(path.join(copy.project, "packages/core/lib/utils.mjs")), "so it still leads inside the copy");
    assert.equal(fs.realpathSync(path.join(copy.project, "tools/bin-run/run.sh")), fs.realpathSync(path.join(copy.project, "scripts/run.sh")), "a relative folder link is recreated relative");
    assert.equal(fs.readdirSync(copy.project).includes("bin-run"), false, "a link that leaves the repository is skipped, folder or not");
    assert.equal(fs.readFileSync(path.join(copy.project, "deps/dep/index.js"), "utf8"), "export const dep = 1;\n", "a submodule's working files are in the copy");
    assert.equal(fs.existsSync(path.join(copy.project, "deps/dep/.git")), false, "its git metadata is not");
    assert.doesNotMatch(fs.readFileSync(path.join(copy.project, ".git/config"), "utf8"), /submodule\./, "the copy's git names no path back to a real repository");
    assert.equal(fs.existsSync(path.join(copy.project, "deps/ghost")), false, "a submodule that was never checked out is not made up");
    assert.equal(fs.readFileSync(path.join(copy.project, "src/order.mjs"), "utf8"), t.read("src/order.mjs"), "and the project's own files are all there");
  } finally {
    await fs.promises.rm(copy.root, { recursive: true, force: true });
  }
});

test("try: a submodule's bytes spend the repository's own bound, and the refusal names the whole bound", async () => {
  const t = setup();
  t.write("data/own.bin", "x".repeat(8 * 1024)); // the project's own weight, well above the remainder the submodule gets
  asSubmodule(t.repo, depRepo(path.join(t.workspace, "dep"), { "blob.bin": "x".repeat(4096) }), "deps/dep", "dep");
  const listed = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], { cwd: t.repo, encoding: "utf8" })
    .split("\0").filter(Boolean).reduce((n, rel) => n + fs.statSync(path.join(t.repo, rel)).size, 0);
  const dest = path.join(tempDir("pb-sub-bound-"), "project");
  // The project's own files fit in the bound; the submodule's do not fit in what they leave, and they are charged
  // to the same bound.
  const bound = listed + 1024;
  const message = await copyRepositoryFiles(t.repo, dest, ".", undefined, copyBudget(bound)).then(() => "", (e: Error) => e.message);
  assert.match(message, /deps\/dep would copy \d+ files totalling 4 KB/);
  assert.ok(message.includes(`over pb's ${Math.round(bound / 1024)} KB bound`), `the refusal names the whole bound, not what was left: ${message}`);
  assert.ok(!message.includes("over pb's 1 KB bound"), "the remainder the submodule found is not mistaken for the bound");
  assert.match(message, /submodule/, "and says which part of the copy went over");
  assert.equal(fs.existsSync(path.join(dest, "deps/dep/blob.bin")), false, "refused before the submodule's bytes are written");
});

test("try: a gitlink is followed only where a real checkout of this repository stands", async () => {
  for (const shape of ["outside", "through a link", "an ignored folder of the project"]) {
    const t = setup({ files: { ".gitignore": ".pi/\nvendor/\n" } });
    // A repository beside the project, holding something the project has no right to copy.
    const outside = depRepo(path.join(t.workspace, "outside"), { "index.js": "export const dep = 1;\n" });
    const nested = depRepo(path.join(outside, "dep"), { "secret.txt": "TOPSECRET\n" });
    const head = sh(nested, "git rev-parse HEAD").trim();
    let reaches;
    if (shape === "outside") {
      // The path git records as a submodule is a link to that repository instead of a checkout of one.
      reaches = "mkdir -p deps && ln -s ../../outside/dep deps/dep";
    } else if (shape === "through a link") {
      // The path is a real folder — but only because a link leads out of the project to it.
      reaches = "ln -s ../outside link";
    } else {
      // A link into a folder the project's own .gitignore keeps out of every listing: what a listing excludes
      // must not travel just because a gitlink points at it.
      reaches = "mkdir -p deps && ln -s ../vendor/lib deps/dep";
      depRepo(path.join(t.repo, "vendor/lib"), { "secret.txt": "TOPSECRET\n" });
    }
    sh(t.repo, reaches);
    sh(t.repo, `git update-index --add --cacheinfo 160000,${head},${shape === "through a link" ? "link/dep" : "deps/dep"}`);
    const copy = await privateWorkspace(t.repo);
    try {
      const travelled: string[] = [];
      const walk = (at: string): void => {
        for (const entry of fs.readdirSync(at, { withFileTypes: true })) {
          if (entry.name === ".git") continue;
          const at2 = path.join(at, entry.name);
          if (entry.isDirectory()) walk(at2);
          else if (entry.name === "secret.txt") travelled.push(path.relative(copy.root, at2));
        }
      };
      walk(copy.root);
      assert.deepEqual(travelled, [], `a gitlink that is ${shape} is not this repository's checkout to copy: ${travelled.join(" , ")}`);
      assert.equal(fs.readFileSync(path.join(copy.project, "src/order.mjs"), "utf8"), t.read("src/order.mjs"), "the project itself is still copied");
    } finally {
      await fs.promises.rm(copy.root, { recursive: true, force: true });
    }
  }
});

test("try: a copy follows submodules only so deep", async () => {
  const t = setup();
  const nested = (name: string, child?: string): string => {
    const at = path.join(t.workspace, name);
    fs.mkdirSync(at, { recursive: true });
    fs.writeFileSync(path.join(at, `${name}.txt`), `${name}\n`);
    sh(at, "git init -q && git add -A && git -c user.email=t@t -c user.name=t commit -qm init");
    if (child) {
      asSubmodule(at, child, "next", name);
      sh(at, "git -c protocol.file.allow=always submodule update --init --recursive"); // checked out for real, every level
    }
    return at;
  };
  // Five repositories inside each other: three levels of submodule travel, the fourth does not.
  const deep = nested("deep5");
  const c = nested("deep4", deep);
  const b = nested("deep3", c);
  const a = nested("deep2", b);
  const top = nested("deep1", a);
  const copy = path.join(tempDir("pb-depth-"), "copy");
  fs.mkdirSync(copy, { recursive: true });
  await copyRepositoryFiles(top, copy, ".", undefined, undefined, 0);
  assert.equal(fs.readFileSync(path.join(copy, "next/deep2.txt"), "utf8"), "deep2\n", "the first level is copied");
  assert.equal(fs.readFileSync(path.join(copy, "next/next/next/deep4.txt"), "utf8"), "deep4\n", "and the third");
  assert.equal(fs.existsSync(path.join(copy, "next/next/next/next")), false, "and the copy stops one level before it stops being a workspace");
});

test("try guard: without a sandbox, the temp directory the trier's prompt names is its own; one a command builds is asked about", withoutSandbox(async () => {
  process.env[TRY_GUARD_ENV] = JSON.stringify({ commandSec: 0, runSec: 0, protect: [] });
  const handlers: Record<string, (e: any, ctx: any) => any> = {};
  tryGuard({ on: (event: string, h: (e: any, ctx: any) => any) => (handlers[event] = h) } as never);
  const call = (command: string) => handlers.tool_call({ toolName: "bash", input: { command } }, { hasUI: false });
  const scratch = path.join(os.tmpdir(), "pb-try-scratch");
  const mktemp = `S="$(mktemp -d)" && cat > "$S/x.mjs" <<'EOF'\nconsole.log(1);\nEOF\nnode "$S/x.mjs"; rm -rf "$S"`;
  const writeAt = (dir: string) => `mkdir -p ${dir} && cat > ${dir}/x.mjs <<'EOF'\nconsole.log(1);\nEOF\nnode ${dir}/x.mjs`;
  assert.equal(await call(writeAt(scratch)), undefined, "the directory the trier's prompt names needs no question");
  assert.equal(await call(writeAt(scratch.replace(os.tmpdir(), path.join(os.tmpdir(), "deeper", "still-temp")))), undefined, "and a folder under it is still temp");
  assert.match((await call(mktemp))?.reason ?? "", /did not approve a change to a path pb can't read from the command's text/, "mktemp stays a question");
  assert.match((await call(`git diff $(git merge-base HEAD main)`))?.reason ?? "", /did not approve git with arguments pb can't read from the command's text/, "and so does a git command that builds its own revision");
}));

test("try: in the sandbox, the trier is told what its shell can write, and that no path is a question", { skip: !sandboxed && "this machine has no working sandbox-exec or bwrap" }, async () => {
  const t = setup();
  process.env.MOCK_SYSTEM_OUT = path.join(t.workspace, "system.txt");
  await t.tool("pb_try", { goal: "does cancel throw on a shipped order?" });
  const system = fs.readFileSync(process.env.MOCK_SYSTEM_OUT, "utf8");
  delete process.env.MOCK_SYSTEM_OUT;
  assert.ok(system.includes(`Write scratch files under ${os.tmpdir()}.`));
  assert.match(system, /Your shell runs in a sandbox: it can write the copy and the temp directory, never anything outside them/);
  assert.doesNotMatch(system, /asks the human about\./, "the old text rule is not promised");
});

test("try: without a sandbox, the trier's prompt names the temp directory its guard reads as temp, never a variable", withoutSandbox(async () => {
  const t = setup();
  process.env.MOCK_SYSTEM_OUT = path.join(t.workspace, "system.txt");
  await t.tool("pb_try", { goal: "does cancel throw on a shipped order?" });
  const system = fs.readFileSync(process.env.MOCK_SYSTEM_OUT, "utf8");
  assert.ok(system.includes(`at a fixed path under ${os.tmpdir()},`), "the prompt names the directory the guard reads as temp");
  assert.equal(system.includes("$TMPDIR"), false, "never a variable a machine may not hold");
}));
