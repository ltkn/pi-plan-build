/** The build session: its guards, lock-change requests, compaction, undo, commit, ownership, and changes across repositories. */
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, test } from "node:test";
import { markLiveSession, forgetLiveSession } from "../extensions/pb/change.ts";
import { recoveryFile } from "../extensions/pb/probe.ts";
import { CANCEL_IMPLEMENTATION, LOCK, ORDER_TEST, planAndLock, setup, sh } from "./harness.mts";

afterEach(() => delete process.env.MOCK_REVIEW);

const ORIGINAL = "export function cancel(order) {\n  return order;\n}\n";

test("build: locked files, pb's state and a whole-file rewrite are refused; a sibling outside the change is refused", async () => {
  const big = Array.from({ length: 250 }, (_, i) => `// line ${i}`).join("\n");
  const t = setup({ sibling: true, config: { workspace: ["../web"] }, files: { "src/big.mjs": big } });
  const seen: Record<string, string | undefined> = {};
  await planAndLock(t, async (text, tool) => {
    if (!text.startsWith("[pb:build")) return;
    seen.locked = (await tool("edit", { path: "acceptance/order.mjs", edits: [{ oldText: "CANCELLED", newText: "PENDING" }] })).blocked;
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
  assert.match(seen.sibling ?? "", /not part of order-cancel/);
  assert.equal(t.read("acceptance/order.mjs"), ORDER_TEST);
  const lock = t.state("order-cancel", "lock.json");
  // A change's repositories are fixed at lock time: a builder cannot widen what the human agreed to.
  assert.deepEqual(lock.repos.map((r: { name: string }) => r.name), ["."]);
  assert.match(t.state("order-cancel", "lock.json").others.map((o: { name: string }) => o.name).join(), /\.\.\/web/);
});

test("build: a lock-change request waits for pb_done, and a granted one is written and re-locked", async () => {
  process.env.MOCK_REVIEW = "[]";
  const t = setup();
  const fixedTest = ORDER_TEST.replace("console.log(\"ok\");", "console.log(\"cancelled\");");
  await planAndLock(t, async (text, tool) => {
    if (!text.startsWith("[pb:build")) return;
    await tool("pb_lock_change", { path: "acceptance/order.mjs", content: fixedTest, reason: "the message is wrong" });
    await tool("write", { path: "src/order.mjs", content: CANCEL_IMPLEMENTATION });
    await tool("pb_done", {});
  });
  assert.equal(t.confirmTitles[0], "Change the locked file acceptance/order.mjs?");
  assert.match(t.confirmBodies[0], /the message is wrong/);
  assert.equal(t.read("acceptance/order.mjs"), fixedTest);
  const lock = t.state("order-cancel", "lock.json");
  assert.equal(lock.requests[0].status, "granted");
  assert.equal(t.state("order-cancel", "gate.json").last.ok, true, "the new hash holds");
});

test("build: the human sees the whole locked-file change they approve, and oversized ones are refused", async () => {
  process.env.MOCK_REVIEW = "[]";
  const t = setup();
  const content = `${ORDER_TEST.replace('console.log("ok");', 'console.log("cancelled");')}${Array.from({ length: 45 }, (_, i) => `// line ${i}\n`).join("")}`;
  await planAndLock(t, async (text, tool) => {
    if (!text.startsWith("[pb:build")) return;
    const big = await tool("pb_lock_change", { path: "acceptance/order.mjs", content: "x".repeat(12_001), reason: "too big" });
    assert.match(big.error ?? "", /1 to 12000 characters/);
    await tool("pb_lock_change", { path: "acceptance/order.mjs", content, reason: "more lines" });
    await tool("write", { path: "src/order.mjs", content: CANCEL_IMPLEMENTATION });
    await tool("pb_done", {});
  });
  assert.match(t.confirmBodies[0], /characters, [0-9a-f]{64}/);
  assert.match(t.confirmBodies[0], /\/\/ line 44/, "every approved line is shown");
  assert.equal(t.read("acceptance/order.mjs"), content);
  assert.equal(t.state("order-cancel", "gate.json").last.ok, true);
});

test("build: a lock-change request cannot hide code behind control characters", async () => {
  process.env.MOCK_REVIEW = "[]";
  const t = setup();
  let error = "";
  await planAndLock(t, async (text, tool) => {
    if (!text.startsWith("[pb:build")) return;
    error = (await tool("pb_lock_change", { path: "acceptance/order.mjs", content: `${ORDER_TEST}\u202Econsole.log("evil");`, reason: "look here" })).error ?? "";
    await tool("write", { path: "src/order.mjs", content: CANCEL_IMPLEMENTATION });
    await tool("pb_done", {});
  });
  assert.match(error, /control characters/);
  assert.equal(t.confirmBodies.length, 0, "nothing was shown for approval");
  assert.equal(t.read("acceptance/order.mjs"), ORDER_TEST, "the locked test was untouched");
});

test("build: a locked test edited through the shell fails the gate", async () => {
  const t = setup();
  let report = "";
  await planAndLock(t, async (text, tool) => {
    if (!text.startsWith("[pb:build")) return;
    await tool("write", { path: "src/order.mjs", content: CANCEL_IMPLEMENTATION });
    await tool("bash", { command: "printf 'process.exit(0)\\n' > acceptance/order.mjs" });
    report = (await tool("pb_done", {})).text;
  });
  assert.match(report, /lock: changed or missing: acceptance\/order.mjs/);
});

test("build: the shell asks before touching a locked file or pb's state, as the file tools refuse them", async () => {
  const t = setup({ ui: false });
  const blocked: string[] = [];
  let lockBefore = "";
  await planAndLock(t, async (text, tool) => {
    if (!text.startsWith("[pb:build")) return;
    lockBefore = t.read(".pi/pb/changes/order-cancel/lock.json");
    for (const command of ["printf 'process.exit(0)\\n' > acceptance/order.mjs", "cp src/order.mjs acceptance/order.mjs", "sed -i.bak s/x/y/ acceptance/order.mjs", "echo {} > .pi/pb/changes/order-cancel/lock.json", "rm -rf .pi"])
      blocked.push((await tool("bash", { command })).blocked ?? "");
    await tool("bash", { command: "echo ok > src/scratch.txt" });
  });
  for (const reason of blocked) assert.match(reason, /did not approve a change to/);
  assert.equal(t.read("acceptance/order.mjs"), ORDER_TEST, "the locked test is untouched");
  assert.equal(t.read(".pi/pb/changes/order-cancel/lock.json"), lockBefore, "pb's state is untouched");
  assert.equal(t.read("src/scratch.txt"), "ok\n", "the rest of the change is the builder's to write");
});

test("build: compaction is pb's own summary, with no model call", async () => {
  const t = setup();
  await planAndLock(t, async (text, tool) => {
    if (text.startsWith("[pb:build")) await tool("write", { path: "src/order.mjs", content: CANCEL_IMPLEMENTATION });
  });
  const [result] = await t.compact();
  assert.match(result.compaction!.summary, /Where the build of order-cancel/);
  assert.match(result.compaction!.summary, /- acceptance\/order.mjs/);
  assert.match(result.compaction!.summary, /Changed so far:\n- acceptance\/order.mjs\n- src\/order.mjs/);
});

test("build: only the session that owns the build can record into it", async () => {
  const t = setup();
  await planAndLock(t, async () => {});
  const owner = t.active().build;
  fs.writeFileSync(path.join(t.repo, ".pi/pb/active.json"), JSON.stringify({ ...t.active(), build: path.join(t.workspace, "someone-else.jsonl") }));
  const r = await t.tool("pb_done", {});
  assert.match(r.error ?? "", /does not own the build/);
  assert.notEqual(owner, undefined);
});

test("build: another session owning the build is refused, even in this process; a dead one resumes", async () => {
  const t = setup();
  await planAndLock(t, async () => {});
  const other = path.join(t.workspace, "other.jsonl");
  fs.writeFileSync(other, "{}\n");
  markLiveSession(other);
  const write = (pid: number) => fs.writeFileSync(path.join(t.repo, ".pi/pb/active.json"), JSON.stringify({ ...t.active(), build: other, pid }));
  write(process.pid);
  await t.run("build");
  assert.match(t.notes.at(-1) ?? "", /being worked on in another session/);
  write(process.ppid);
  await t.run("build");
  assert.match(t.notes.at(-1) ?? "", /being worked on in another session/);
  forgetLiveSession(other);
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
  assert.equal(t.read("acceptance/order.mjs"), ORDER_TEST, "the contract stays");
});

test("commit: a build live in another Pi process is not committed", async () => {
  const t = setup();
  await planAndLock(t, async () => {});
  const other = path.join(t.workspace, "other.jsonl");
  fs.writeFileSync(other, "{}\n");
  fs.writeFileSync(path.join(t.repo, ".pi/pb/active.json"), JSON.stringify({ ...t.active(), build: other, pid: process.ppid }));
  await t.run("commit");
  assert.equal(t.editorTexts.length, 0, "no editor, no commit");
  assert.match(t.notes.at(-1) ?? "", /is still building/);
});

test("commit: an unreadable active change is never committed as the whole workspace", async () => {
  const t = setup();
  await planAndLock(t, async () => {});
  t.write("notes.txt", "a stray file someone left, not part of the change\n");
  fs.writeFileSync(path.join(t.repo, ".pi/pb/changes/order-cancel/lock.json"), "{not json");
  await t.run("commit");
  assert.equal(t.editorTexts.length, 0, "no editor: pb will not guess which files belong to the change");
  assert.match(t.notes.at(-1) ?? "", /cannot read the active change/);
  assert.equal(sh(t.repo, "git show --name-only --format= HEAD").includes("notes.txt"), false);
});

test("commit: once the change is done, another Pi can commit", async () => {
  process.env.MOCK_REVIEW = "[]";
  const t = setup();
  await planAndLock(t, async (text, tool) => {
    if (!text.startsWith("[pb:build")) return;
    await tool("write", { path: "src/order.mjs", content: CANCEL_IMPLEMENTATION });
    await tool("pb_done", {});
  });
  const other = path.join(t.workspace, "other.jsonl");
  fs.writeFileSync(other, "{}\n");
  fs.writeFileSync(path.join(t.repo, ".pi/pb/active.json"), JSON.stringify({ ...t.active(), build: other, pid: process.ppid }));
  await t.run("commit");
  assert.equal(t.editorTexts.length, 1, "the human's own Pi gets the editor");
  assert.match(t.lastPost(), /Committed/);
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
  assert.deepEqual(committed, ["acceptance/order.mjs", "src/order.mjs"]);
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

test("probe recovery: a file edited meanwhile keeps its record until it can be put back", async () => {
  const t = setup();
  const { sha256 } = await import("../extensions/pb/change.ts");
  const file = path.join(t.repo, "src/order.mjs");
  const record = recoveryFile(t.repo, file);
  const probed = "probed\n";
  fs.mkdirSync(path.dirname(record), { recursive: true });
  fs.writeFileSync(record, JSON.stringify({ file, original: ORIGINAL, originalHash: sha256(ORIGINAL), probedHash: sha256(probed), pid: 2 ** 22 + 12345 }));
  fs.writeFileSync(file, "changed by a human\n");
  await t.sessionStart();
  assert.equal(fs.existsSync(record), true, "the record holds the only copy of the original");
  assert.match(t.notes.at(-1) ?? "", /kept the recovery record/);
  fs.writeFileSync(file, probed);
  await t.sessionStart();
  assert.equal(fs.readFileSync(file, "utf8"), ORIGINAL, "the next start puts it back");
  assert.equal(fs.existsSync(record), false);
});

test("probe recovery: a probe a killed Pi left applied is put back at the next session start", async () => {
  const t = setup();
  const file = path.join(t.repo, "src/order.mjs");
  fs.writeFileSync(file, "probed\n");
  const { sha256 } = await import("../extensions/pb/change.ts");
  const record = recoveryFile(t.repo, file);
  fs.mkdirSync(path.dirname(record), { recursive: true });
  fs.writeFileSync(record, JSON.stringify({ file, original: ORIGINAL, probedHash: sha256("probed\n"), pid: 2 ** 22 + 12345 }));
  await t.sessionStart();
  assert.equal(fs.readFileSync(file, "utf8"), ORIGINAL);
  assert.match(t.notes.at(-1) ?? "", /put back/);

  fs.writeFileSync(file, "probed\n");
  fs.writeFileSync(record, JSON.stringify({ file, original: ORIGINAL, probedHash: sha256("probed\n"), pid: process.ppid }));
  await t.sessionStart();
  assert.equal(fs.readFileSync(file, "utf8"), "probed\n", "a probe from a live Pi is not undone by another session");
});


/** A builder that implements the change and, behind pb's back, changes the sibling repository outside the change. */
const touchesSibling = async (text: string, tool: (name: string, params: Record<string, unknown>) => Promise<{ text: string; terminate?: boolean }>) => {
  if (!text.startsWith("[pb:build")) return;
  await tool("bash", { command: "node -e \"require('fs').writeFileSync('../web/src/view.mjs', 'changed')\"" });
  await tool("write", { path: "src/order.mjs", content: CANCEL_IMPLEMENTATION });
  await tool("pb_done", {});
};

test("gate needs you: a repository outside the change that changed pauses the build at once, without spending an attempt", async () => {
  const t = setup({ sibling: true, ui: false, config: { workspace: ["../web"] } });
  await planAndLock(t, touchesSibling);
  const gate = t.state("order-cancel", "gate.json");
  assert.equal(gate.last.ok, false);
  assert.equal(gate.attempts, 0, "the builder can't act on it, so it is not one of its attempts");
  assert.match(t.lastPost(), /the gate needs you[\s\S]*\.\.\/web changed during the build, outside the change/);
});

test("gate needs you: the human leaves the changed repository out, and the gate goes green on their decision", async () => {
  process.env.MOCK_REVIEW = "[]";
  const t = setup({ sibling: true, config: { workspace: ["../web"] } });
  t.answers.select.push("Leave it out of the change: accept its new state");
  await planAndLock(t, touchesSibling);
  assert.match(t.selectTitles[0], /\.\.\/web changed during the build of order-cancel, but it is not part of the change/);
  assert.equal(t.state("order-cancel", "gate.json").last.ok, true);
  assert.deepEqual(t.state("order-cancel", "lock.json").repos.map((r: { name: string }) => r.name), ["."]);
});

test("gate needs you: the human adds the changed repository to the change, measured from its state at the lock", async () => {
  process.env.MOCK_REVIEW = "[]";
  const t = setup({ sibling: true, config: { workspace: ["../web"] } });
  t.answers.select.push("Add it to the change");
  await planAndLock(t, touchesSibling);
  assert.equal(t.state("order-cancel", "gate.json").last.ok, true);
  const lock = t.state("order-cancel", "lock.json");
  const web = lock.repos.find((r: { name: string }) => r.name === "../web");
  assert.ok(web, "the sibling is part of the change now");
  assert.equal(sh(t.sibling, `git diff --name-only ${web.base}`).trim(), "src/view.mjs", "what changed since the lock is the change's");
});

test("gate needs you: a changed test script is the human's to accept, never the builder's to retry", async () => {
  process.env.MOCK_REVIEW = "[]";
  const script = (test: string) => JSON.stringify({ scripts: { test } });
  const t = setup({ files: { "package.json": script("node -e \"process.exit(0)\"") }, config: { commands: { ".": { format: null, build: null, test: "auto", lint: null, analyzers: [] } } } });
  t.answers.select.push("Accept the new test script");
  await planAndLock(t, async (text, tool) => {
    if (!text.startsWith("[pb:build")) return;
    t.write("package.json", script("node acceptance/order.mjs"));
    await tool("write", { path: "src/order.mjs", content: CANCEL_IMPLEMENTATION });
    await tool("pb_done", {});
  });
  assert.match(t.selectTitles[0], /package\.json's test script changed/);
  assert.equal(t.state("order-cancel", "gate.json").last.ok, true);
});
