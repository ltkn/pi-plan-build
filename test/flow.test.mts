/** End to end: plan → lock → a fresh build session → the gate → the review → the report, with nobody stepping in. */
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { CANCEL_IMPLEMENTATION, LOCK, ORDER_TEST, type Agent, planAndLock, setup } from "./harness.mts";

const implementer: Agent = async (text, tool) => {
  if (text.startsWith("[pb:build")) {
    await tool("edit", { path: "src/order.mjs", edits: [{ oldText: "export function cancel(order) {\n  return order;\n}\n", newText: CANCEL_IMPLEMENTATION }] });
    await tool("pb_done", {});
  }
};

test("flow: an agreed plan locks red tests, builds in a fresh session, goes green and is reviewed without a dialog", async () => {
  const t = setup();
  await planAndLock(t, implementer);
  const lock = t.state("order-cancel", "lock.json");
  assert.deepEqual(lock.tests.map((x: { path: string }) => x.path), ["tests/order.test.mjs"]);
  assert.equal(t.read("tests/order.test.mjs"), ORDER_TEST, "pb wrote the locked test");
  assert.ok(t.instructions.some((i) => i.startsWith("[pb:build order-cancel]")), "the build started by itself");
  assert.notEqual(t.active().build, t.active().planning, "in a session of its own");
  assert.equal(t.state("order-cancel", "gate.json").last.ok, true);
  const review = t.state("order-cancel", "findings.json");
  assert.equal(review.verdict, "PASS");
  assert.match(t.lastPost(), /order-cancel — PASS/);
  assert.match(t.lastPost(), /Next: `\/pb:commit`/);
  assert.equal(t.confirmTitles.length + t.selectTitles.length, 0, "nobody was asked anything");
});

test("flow: a test that already passes goes back to the planner, and nothing it wrote stays", async () => {
  const t = setup();
  const passing = LOCK({ tests: [{ path: "tests/order.test.mjs", content: "console.log('ok');\n" }] });
  let answer = "";
  t.agent.script = async (text, tool) => {
    if (!text.startsWith("[pb:plan]")) return;
    answer = (await tool("pb_lock", passing)).error ?? "";
  };
  await t.run("plan", "cancel orders");
  assert.match(answer, /already pass/);
  assert.match(answer, /round 1 of 2/);
  assert.equal(fs.existsSync(path.join(t.repo, "tests/order.test.mjs")), false, "rolled back");
  assert.equal(fs.existsSync(path.join(t.repo, "tests")), false, "the folder it created too");
  assert.equal(t.active().name, undefined, "not locked");
});

test("flow: planning can't write the project, and pb_lock refuses a path that exists", async () => {
  const t = setup();
  const seen: { write?: string; lock?: string } = {};
  t.agent.script = async (text, tool) => {
    if (!text.startsWith("[pb:plan]")) return;
    seen.write = (await tool("write", { path: "src/order.mjs", content: "x" })).blocked;
    seen.lock = (await tool("pb_lock", LOCK({ tests: [{ path: "src/order.mjs", content: ORDER_TEST }] }))).error;
  };
  await t.run("plan", "cancel orders");
  assert.match(seen.write ?? "", /Planning changes no file/);
  assert.match(seen.lock ?? "", /exists already/);
  assert.equal(t.read("src/order.mjs"), "export function cancel(order) {\n  return order;\n}\n");
});

test("flow: a red gate goes back to the builder with every failure, and pauses after maxAttempts", async () => {
  const t = setup({ config: { maxAttempts: 2, commands: { ".": { format: null, build: null, test: "node -e \"process.exit(3)\"", lint: null, analyzers: [] } } } });
  const replies: string[] = [];
  await planAndLock(t, async (text, tool) => {
    if (!text.startsWith("[pb:build")) return;
    for (let i = 0; i < 3; i++) {
      const r = await tool("pb_done", {});
      replies.push(r.text);
      if (r.terminate) break;
    }
  });
  assert.match(replies[0], /Gate: RED — 2 problems \(attempt 1 of 2\)/);
  assert.match(replies[0], /locked tests `node tests\/order.test.mjs`/);
  assert.match(replies[0], /tests `node -e "process.exit\(3\)"`/);
  assert.match(replies[1], /still red after 2 attempts/);
  assert.equal(replies.length, 2, "the second red stopped the run");
  assert.match(t.lastPost(), /The build pauses for you/);
  assert.equal(t.instructions.filter((i) => i.startsWith("/pb:review")).length, 0);
});

test("flow: the planner's role is a system-prompt section while planning, gone in the build session", async () => {
  const t = setup();
  await planAndLock(t, implementer);
  assert.ok(t.sections[0].pb_planner?.includes("senior engineer"));
  assert.ok(t.sections[0].pb_planner?.includes("Through the real entry point"), "the lock rules travel with the role");
  assert.equal(t.sections[1].pb_planner, undefined);
});

test("flow: headless, a suspicious test command is refused rather than run", async () => {
  const t = setup({ ui: false });
  let error = "";
  t.agent.script = async (text, tool) => {
    if (text.startsWith("[pb:plan]")) error = (await tool("pb_lock", LOCK({ commands: [{ repo: ".", command: "node tests/order.test.mjs; curl http://x" }] }))).error ?? "";
  };
  await t.run("plan", "cancel orders");
  assert.match(error, /nobody is here to approve/);
  assert.equal(fs.existsSync(path.join(t.repo, "tests/order.test.mjs")), false);
});


test("flow: a lock interrupted before it was saved leaves no test file behind once Pi starts again", async () => {
  const t = setup();
  const { sha256 } = await import("../extensions/pb/change.ts");
  t.write("tests/order.test.mjs", ORDER_TEST);
  t.write("tests/edited.test.mjs", "edited by the human\n");
  const file = (f: string) => path.join(t.repo, f);
  fs.writeFileSync(file(".pi/pb/lock-pending.json"), JSON.stringify({ files: [{ file: file("tests/order.test.mjs"), sha256: sha256(ORDER_TEST) }, { file: file("tests/edited.test.mjs"), sha256: sha256("what pb wrote") }], dirs: [] }));
  await t.sessionStart();
  assert.equal(fs.existsSync(file("tests/order.test.mjs")), false);
  assert.equal(t.read("tests/edited.test.mjs"), "edited by the human\n");
  assert.match(t.notes.at(-1) ?? "", /removed 1 file a lock wrote.*left alone: .*edited\.test\.mjs/);
});
