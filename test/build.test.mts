/** The build session: its guards, lock-change requests, compaction, undo, commit, ownership, and changes across repositories. */
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, test } from "node:test";
import { CANCEL_IMPLEMENTATION, LOCK, ORDER_TEST, planAndLock, setup, sh } from "./harness.mts";

afterEach(() => delete process.env.MOCK_REVIEW);

const ORIGINAL = "export function cancel(order) {\n  return order;\n}\n";

test("build: locked files, pb's state and a whole-file rewrite are refused; a sibling the builder edits joins the change", async () => {
  const big = Array.from({ length: 250 }, (_, i) => `// line ${i}`).join("\n");
  const t = setup({ sibling: true, files: { "src/big.mjs": big } });
  const seen: Record<string, string | undefined> = {};
  await planAndLock(t, async (text, tool) => {
    if (!text.startsWith("[pb:build")) return;
    seen.locked = (await tool("edit", { path: "tests/order.test.mjs", edits: [{ oldText: "CANCELLED", newText: "PENDING" }] })).blocked;
    seen.state = (await tool("write", { path: ".pi/pb/changes/order-cancel/lock.json", content: "{}" })).blocked;
    seen.rewrite = (await tool("write", { path: "src/big.mjs", content: "x" })).blocked;
    seen.newFile = (await tool("write", { path: "src/new.mjs", content: "export {}\n" })).blocked;
    seen.sibling = (await tool("write", { path: "../web/src/view.mjs", content: "export const view = () => 'cancel';\n" })).blocked;
    await tool("write", { path: "src/order.mjs", content: CANCEL_IMPLEMENTATION });
  });
  assert.match(seen.locked ?? "", /is locked/);
  assert.match(seen.state ?? "", /pb's state is pb's/);
  assert.match(seen.rewrite ?? "", /more than 200 lines: change it with edit/);
  assert.equal(seen.newFile, undefined);
  assert.equal(seen.sibling, undefined);
  assert.equal(t.read("tests/order.test.mjs"), ORDER_TEST);
  const lock = t.state("order-cancel", "lock.json");
  assert.deepEqual(lock.repos.map((r: { name: string }) => r.name), [".", "../web"]);
  assert.ok(t.posts.some((p) => p.includes("../web joins order-cancel")));
});

test("build: a lock-change request waits for pb_done, and a granted one is written and re-locked", async () => {
  process.env.MOCK_REVIEW = "[]";
  const t = setup();
  const fixedTest = ORDER_TEST.replace("console.log(\"ok\");", "console.log(\"cancelled\");");
  await planAndLock(t, async (text, tool) => {
    if (!text.startsWith("[pb:build")) return;
    await tool("pb_lock_change", { path: "tests/order.test.mjs", content: fixedTest, reason: "the message is wrong" });
    await tool("write", { path: "src/order.mjs", content: CANCEL_IMPLEMENTATION });
    await tool("pb_done", {});
  });
  assert.equal(t.confirmTitles[0], "Change the locked file tests/order.test.mjs?");
  assert.match(t.confirmBodies[0], /the message is wrong/);
  assert.equal(t.read("tests/order.test.mjs"), fixedTest);
  const lock = t.state("order-cancel", "lock.json");
  assert.equal(lock.requests[0].status, "granted");
  assert.equal(t.state("order-cancel", "gate.json").last.ok, true, "the new hash holds");
});

test("build: a locked test edited through the shell fails the gate", async () => {
  const t = setup();
  let report = "";
  await planAndLock(t, async (text, tool) => {
    if (!text.startsWith("[pb:build")) return;
    await tool("write", { path: "src/order.mjs", content: CANCEL_IMPLEMENTATION });
    await tool("bash", { command: "printf 'process.exit(0)\\n' > tests/order.test.mjs" });
    report = (await tool("pb_done", {})).text;
  });
  assert.match(report, /lock: changed or missing: tests\/order.test.mjs/);
});

test("build: compaction is pb's own summary, with no model call", async () => {
  const t = setup();
  await planAndLock(t, async (text, tool) => {
    if (text.startsWith("[pb:build")) await tool("write", { path: "src/order.mjs", content: CANCEL_IMPLEMENTATION });
  });
  const [result] = await t.compact();
  assert.match(result.compaction!.summary, /Where the build of order-cancel/);
  assert.match(result.compaction!.summary, /- tests\/order.test.mjs/);
  assert.match(result.compaction!.summary, /Changed so far:\n- src\/order.mjs/);
});

test("build: only the session that owns the build can record into it", async () => {
  const t = setup();
  await planAndLock(t, async () => {});
  const owner = t.active().build;
  fs.writeFileSync(path.join(t.repo, ".pi/pb/active.json"), JSON.stringify({ ...t.active(), build: path.join(t.workspace, "someone-else.jsonl") }));
  const r = await t.tool("pb_done", {});
  assert.match(r.error ?? "", /only into the build this session owns/);
  assert.notEqual(owner, undefined);
});

test("build: a build live in another Pi process is refused; one whose process died resumes", async () => {
  const t = setup();
  await planAndLock(t, async () => {});
  const other = path.join(t.workspace, "other.jsonl");
  fs.writeFileSync(other, "{}\n");
  const write = (pid: number) => fs.writeFileSync(path.join(t.repo, ".pi/pb/active.json"), JSON.stringify({ ...t.active(), build: other, pid }));
  write(process.ppid);
  await t.run("build");
  assert.match(t.notes.at(-1) ?? "", /being built in another Pi process/);
  write(2 ** 22 + 12345);
  const before = t.instructions.length;
  await t.run("build");
  assert.ok(t.instructions.slice(before).some((i) => i.startsWith("[pb:build order-cancel]")));
});

test("undo: back to the last green gate, and to the base without losing the locked tests", async () => {
  process.env.MOCK_REVIEW = "[]";
  const t = setup();
  await planAndLock(t, async (text, tool) => {
    if (!text.startsWith("[pb:build")) return;
    await tool("write", { path: "src/order.mjs", content: CANCEL_IMPLEMENTATION });
    await tool("pb_done", {});
  });
  t.write("src/order.mjs", "broken\n");
  t.write("src/stray.mjs", "x\n");
  await t.run("undo");
  assert.equal(t.read("src/order.mjs"), CANCEL_IMPLEMENTATION);
  assert.equal(fs.existsSync(path.join(t.repo, "src/stray.mjs")), false);
  await t.run("undo", "base");
  assert.equal(t.read("src/order.mjs"), ORIGINAL);
  assert.equal(t.read("tests/order.test.mjs"), ORDER_TEST, "the contract stays");
});

test("commit: only offered paths, never .pi/, the message from the brief, and a removed marker cancels", async () => {
  process.env.MOCK_REVIEW = "[]";
  const t = setup();
  sh(t.repo, "git rm -q --cached .gitignore && git commit -qm 'track .pi' && rm .gitignore");
  await planAndLock(t, async (text, tool) => {
    if (!text.startsWith("[pb:build")) return;
    await tool("write", { path: "src/order.mjs", content: CANCEL_IMPLEMENTATION });
    await tool("pb_done", {});
  });
  t.answers.editor.push((prefill) => prefill.replace(/# Files to commit.*\n/, ""));
  await t.run("commit");
  assert.match(t.notes.at(-1) ?? "", /marker was removed/);
  t.answers.editor.push((prefill) => `${prefill}- /etc/passwd\n- .pi/pb/active.json\n`);
  await t.run("commit");
  assert.match(t.editorTexts.at(-1) ?? "", /^Admins can cancel a pending order\n\nA pending order can be cancelled/);
  const committed = sh(t.repo, "git show --name-only --format= HEAD").trim().split("\n").sort();
  assert.deepEqual(committed, ["src/order.mjs", "tests/order.test.mjs"]);
  assert.equal(t.active(), undefined, "the change is done");
});

test("cross-repo: a fixture copy that drifts from its source fails the gate", async () => {
  const t = setup({ sibling: true });
  const fixture = '{"status":"CANCELLED"}\n';
  let report = "";
  await planAndLock(
    t,
    async (text, tool) => {
      if (!text.startsWith("[pb:build")) return;
      await tool("write", { path: "src/order.mjs", content: CANCEL_IMPLEMENTATION });
      fs.writeFileSync(path.join(t.sibling, "fixtures/order.json"), '{"state":"CANCELLED"}\n');
      report = (await tool("pb_done", {})).text;
    },
    LOCK({ fixtures: [{ source: "fixtures/order.json", copies: ["../web/fixtures/order.json"], content: fixture }] }),
  );
  assert.equal(fs.readFileSync(path.join(t.repo, "fixtures/order.json"), "utf8"), fixture);
  assert.match(report, /contract fixtures: \.\.\/web\/fixtures\/order.json differ from fixtures\/order.json/);
});

test("probe recovery: a probe a killed Pi left applied is put back at the next session start", async () => {
  const t = setup();
  const file = path.join(t.repo, "src/order.mjs");
  fs.writeFileSync(file, "probed\n");
  const { sha256 } = await import("../extensions/pb/change.ts");
  fs.writeFileSync(path.join(t.repo, ".pi/pb/probe-pending.json"), JSON.stringify({ file, original: ORIGINAL, probedHash: sha256("probed\n") }));
  await t.sessionStart();
  assert.equal(fs.readFileSync(file, "utf8"), ORIGINAL);
  assert.match(t.notes.at(-1) ?? "", /put back/);
});

