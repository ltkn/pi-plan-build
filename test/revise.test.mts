import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, test } from "node:test";
import { sha256 } from "../extensions/pb/change.ts";
import { LOCK_CHANGE_ENTRY } from "../extensions/pb/build.ts";
import { whereNow } from "../extensions/pb/next.ts";
import { recoverPendingLock } from "../extensions/pb/plan.ts";
import { CANCEL_IMPLEMENTATION, ORDER_TEST, type T, type ToolResult, planAndLock, setup, until } from "./harness.mts";

afterEach(() => {
  delete process.env.MOCK_REVIEW;
  delete process.env.MOCK_FOLLOW_UP;
});

/** What the review left open: a P2 the human wants to rethink rather than just send. */
const WHO = { priority: "P2", kind: "gap", file: "src/order.mjs", line: 3, title: "nothing records who cancelled the order", detail: "keep the canceller on the order" };

const WHO_TEST = `import { cancel } from "../src/order.mjs";
const order = cancel({ status: "PENDING", by: "ann" });
if (order.cancelledBy !== "ann") { console.error("expected cancelledBy ann, got " + order.cancelledBy); process.exit(1); }
console.log("ok");
`;

const WITH_WHO = CANCEL_IMPLEMENTATION.replace('status: "CANCELLED" }', 'status: "CANCELLED", cancelledBy: order.by }');

const DECISIONS = "Keep who cancelled: cancel() copies order.by into cancelledBy. Settles finding 1.";

/** A change built and judged PASS, with one P2 left open: where a human starts to rethink part of it. */
async function built(o: Parameters<typeof setup>[0] = {}): Promise<T> {
  process.env.MOCK_REVIEW = JSON.stringify([WHO]);
  const t = setup(o);
  await planAndLock(t, async (text, tool) => {
    if (!text.startsWith("[pb:build")) return;
    await tool("write", { path: "src/order.mjs", content: CANCEL_IMPLEMENTATION });
    await tool("pb_done", {});
  });
  assert.equal(t.state("order-cancel", "findings.json").verdict, "PASS");
  return t;
}

test("revise: /pb:plan on a built change reopens its plan in a fresh session; the human's /pb:build records it in the brief and starts the fix pass", async () => {
  const t = await built();
  const buildSession = t.active().build;
  process.env.MOCK_FOLLOW_UP = JSON.stringify({ results: [{ id: 1, fixed: true, why: "cancelledBy is kept" }], findings: [] });
  const seen: { revise?: string; write?: string; early?: string; red?: ToolResult; fix?: string } = {};
  t.agent.script = async (text, tool) => {
    if (text.startsWith("[pb:revise]")) {
      seen.revise = text;
      seen.write = (await tool("write", { path: "src/order.mjs", content: "changed while talking" })).blocked;
      seen.early = (await tool("pb_revise", { decisions: DECISIONS })).error;
    } else if (text.startsWith("[pb:lock]")) {
      seen.red = await tool("pb_revise", { decisions: DECISIONS, tests: [{ path: "acceptance/who.mjs", content: WHO_TEST }] });
      await tool("pb_lock_confirm", {});
    } else if (text.startsWith("[pb:build")) {
      seen.fix = text;
      await tool("write", { path: "src/order.mjs", content: WITH_WHO });
      await tool("pb_done", {});
    }
  };

  await t.run("plan", "nothing records who cancelled; I want it kept");
  const revising = t.active();
  assert.equal(revising.revising, true);
  assert.notEqual(revising.planning, buildSession, "the revision has a session of its own");
  assert.equal(revising.planning, t.session());
  assert.equal(revising.build, undefined, "nothing builds while the plan is open");
  assert.match(seen.revise ?? "", /^\[pb:revise\] nothing records who cancelled; I want it kept/);
  assert.match(seen.revise ?? "", /## The brief, as locked[\s\S]*A pending order can be cancelled/);
  assert.match(seen.revise ?? "", /## What the build changed\n\n[\s\S]*- src\/order\.mjs/);
  assert.match(seen.revise ?? "", /1\. \[P2 gap\] src\/order\.mjs:3 — nothing records who cancelled the order/);
  assert.match(t.sections.at(-1)?.pb_planner ?? "", /It is locked and built/, "the planner is told it is revising");
  assert.match(seen.write ?? "", /Planning changes no file/, "revising writes no file, as planning doesn't");
  assert.match(seen.early ?? "", /Not yet: the human ends the revision by typing \/pb:build/, "agreement never records a revision");
  assert.equal(t.read("src/order.mjs"), CANCEL_IMPLEMENTATION);
  assert.deepEqual({ state: whereNow(t.repo, t.session()).state, command: whereNow(t.repo, t.session()).command }, { state: "revising", command: "/pb:build" });

  await t.run("build");
  await until(() => seen.fix !== undefined && t.state("order-cancel", "findings.json").followUp !== undefined);
  assert.match(seen.red?.text ?? "", /Red check: a fresh test writer wrote 1 test file[\s\S]*acceptance\/who\.mjs[\s\S]*the behaviour the fix pass adds/);
  const brief = t.read(".pi/pb/changes/order-cancel/brief.md");
  assert.match(brief, /\n## Revision 1 \(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\)\n\nKeep who cancelled: cancel\(\) copies order\.by into cancelledBy\. Settles finding 1\.\n$/);
  const lock = t.state("order-cancel", "lock.json");
  assert.deepEqual(lock.tests.map((x: { path: string }) => x.path), ["acceptance/order.mjs", "acceptance/who.mjs"], "the new test joins the contract");
  assert.equal(lock.tests[1].sha256, sha256(WHO_TEST));
  assert.equal(t.active().revising, undefined, "the revision is over once recorded");
  assert.match(seen.fix ?? "", /## Revision 1/, "the fix pass reads the brief with the revision in it");
  assert.match(seen.fix ?? "", /The human's direction for this build: \(pb: this pass builds revision 1, at the end of the brief\)/);
  assert.match(seen.fix ?? "", /already built in the working tree/);
  assert.match(seen.fix ?? "", /acceptance\/who\.mjs/, "and the new locked test");
  const review = t.state("order-cancel", "findings.json");
  assert.equal(t.state("order-cancel", "gate.json").last.ok, true, "the gate ran the new locked test, green");
  assert.deepEqual(review.findings.map((f: { id: number; status: string }) => [f.id, f.status]), [[1, "fixed"]]);
  assert.match(t.lastPost(), /order-cancel — PASS \(after a fix pass\)/);
  assert.match(t.lastPost(), /The plan was revised once after the lock: the brief's Revision section says what was decided\./);
});

test("revise: a change to a locked test is the human's grant, with its diff in the transcript; refused, nothing of the revision is recorded", async () => {
  const edits = [{ oldText: 'console.log("ok");', newText: 'if (order.cancelledBy === undefined) { console.error("no canceller"); process.exit(1); }\nconsole.log("ok");' }];
  for (const answer of ["Refuse", "Grant"]) {
    const t = await built();
    const replies: ToolResult[] = [];
    const fixes: string[] = [];
    t.agent.script = async (text, tool) => {
      if (text.startsWith("[pb:lock]")) replies.push(await tool("pb_revise", { decisions: DECISIONS, lockedChanges: [{ path: "acceptance/order.mjs", edits, reason: "who cancelled is part of what a cancel promises" }] }));
      else if (text.startsWith("[pb:build")) fixes.push(text);
    };
    await t.run("plan", "the canceller belongs in the contract");
    const briefBefore = t.read(".pi/pb/changes/order-cancel/brief.md");
    t.answers.select.push(answer);
    await t.run("build");
    assert.match(t.selectTitles.at(-1) ?? "", /^The revision changes what the locked test acceptance\/order\.mjs checks\. Grant it\?/);
    const entry = [...t.entries].reverse().find((e) => e.customType === LOCK_CHANGE_ENTRY);
    assert.match(String((entry?.data as { markdown?: string })?.markdown), /\*\*The planner says:\*\*[\s\S]*who cancelled is part of what a cancel promises[\s\S]*\+if \(order\.cancelledBy === undefined\)/);
    assert.doesNotMatch(String((entry?.data as { markdown?: string })?.markdown), /pb's referee/, "no referee stands between the human and their own revision");
    const lock = t.state("order-cancel", "lock.json");
    if (answer === "Refuse") {
      assert.match(replies[0].error ?? "", /Not revised: the human refused the change to acceptance\/order\.mjs/);
      assert.equal(t.read("acceptance/order.mjs"), ORDER_TEST, "the locked test is as it was");
      assert.equal(lock.tests[0].sha256, sha256(ORDER_TEST));
      assert.equal(t.read(".pi/pb/changes/order-cancel/brief.md"), briefBefore, "and so is the brief");
      assert.equal(t.active().revising, true, "the conversation goes on");
      assert.equal(fixes.length, 0, "no fix pass");
      continue;
    }
    await until(() => fixes.length === 1);
    const changed = ORDER_TEST.replace(edits[0].oldText, edits[0].newText);
    assert.equal(t.read("acceptance/order.mjs"), changed);
    assert.equal(lock.tests[0].sha256, sha256(changed), "the lock holds the granted bytes");
    assert.deepEqual(lock.requests.map((r: { path: string; status: string; decidedBy: string }) => [r.path, r.status, r.decidedBy]), [["acceptance/order.mjs", "granted", "human"]], "the grant is on the change's record");
    assert.match(t.lastPost(), /Locked tests changed with your grant: acceptance\/order\.mjs/);
  }
});

test("revise: what a revision may record is bounded: only while revising, only after the human's /pb:build, only locked files it may change, never a tampered one", async () => {
  const t = await built();
  const outside = await t.tool("pb_revise", { decisions: DECISIONS });
  assert.match(outside.error ?? "", /Not revising: pb_revise records a revision of a locked change/);
  const seen: Record<string, string | undefined> = {};
  t.agent.script = async (text, tool) => {
    if (!text.startsWith("[pb:lock]")) return;
    seen.lock = (await tool("pb_lock", { name: "another", title: "x", brief: "## Goal\nx", behaviours: ["x"] })).error;
    seen.notLocked = (await tool("pb_revise", { decisions: DECISIONS, lockedChanges: [{ path: "src/order.mjs", content: "x", reason: "r" }] })).error;
    seen.existing = (await tool("pb_revise", { decisions: DECISIONS, tests: [{ path: "src/order.mjs", content: WHO_TEST }] })).error;
    fs.writeFileSync(path.join(t.repo, "acceptance/order.mjs"), `${ORDER_TEST}// edited outside a grant\n`);
    seen.tampered = (await tool("pb_revise", { decisions: DECISIONS, lockedChanges: [{ path: "acceptance/order.mjs", edits: [{ oldText: "ok", newText: "fine" }], reason: "r" }] })).error;
    seen.hidden = (await tool("pb_revise", { decisions: DECISIONS, lockedChanges: [{ path: "acceptance/order.mjs", content: "ok\u202e", reason: "r" }] })).error;
  };
  await t.run("plan", "rethink it");
  await t.run("build");
  assert.match(seen.lock ?? "", /a revision is recorded with pb_revise/);
  assert.match(seen.notLocked ?? "", /lockedChanges src\/order\.mjs: not a locked file of order-cancel/);
  assert.match(seen.existing ?? "", /test src\/order\.mjs: exists already/);
  assert.match(seen.tampered ?? "", /acceptance\/order\.mjs is no longer the locked file pb recorded/);
  assert.match(seen.hidden ?? "", /no control characters/);
  assert.doesNotMatch(t.read(".pi/pb/changes/order-cancel/brief.md"), /## Revision/, "nothing was recorded");
  assert.equal(t.state("order-cancel", "lock.json").tests.length, 1);
});

test("revise: a new test goes only in one of the change's repositories, which were fixed at the lock", async () => {
  const t = await built({ sibling: true, config: { workspace: ["../web"] } });
  let refused: string | undefined;
  t.agent.script = async (text, tool) => {
    if (text.startsWith("[pb:lock]")) refused = (await tool("pb_revise", { decisions: DECISIONS, tests: [{ path: "../web/acceptance/who.mjs", content: WHO_TEST }] })).error;
  };
  await t.run("plan", "the web side should show who cancelled");
  await t.run("build");
  assert.match(refused ?? "", /test \.\.\/web\/acceptance\/who\.mjs: not in one of the change's repositories, which were fixed at the lock/);
  assert.equal(fs.existsSync(path.join(t.sibling, "acceptance/who.mjs")), false);
});

test("revise: /pb:plan off drops the revision, and the change goes on as it was; --new still starts a different change", async () => {
  const t = await built();
  const brief = t.read(".pi/pb/changes/order-cancel/brief.md");
  t.agent.script = async () => {};
  await t.run("plan", "rethink it");
  assert.equal(t.active().revising, true);
  await t.run("plan", "off");
  assert.match(t.notes.at(-1) ?? "", /The revision is dropped: order-cancel is as it was/);
  assert.equal(t.active().revising, undefined);
  assert.equal(t.active().name, "order-cancel");
  assert.equal(t.read(".pi/pb/changes/order-cancel/brief.md"), brief);
  const builds: string[] = [];
  t.agent.script = async (text) => void (text.startsWith("[pb:build") && builds.push(text));
  await t.run("build");
  await until(() => builds.length === 1);
  assert.equal(t.active().build, t.session(), "the build owns the change again");

  t.answers.confirm.push(true);
  await t.run("plan", "--new something else");
  assert.match(t.confirmBodies.at(-1) ?? "", /order-cancel is still active/);
  assert.equal(t.active().name, undefined, "a different change, not a revision");
});

test("revise: a revision Pi stopped halfway is put back at the next start: the locked test, the brief and the new test", async () => {
  const t = await built();
  const locked = path.join(t.repo, "acceptance/order.mjs");
  const briefFile = path.join(t.repo, ".pi/pb/changes/order-cancel/brief.md");
  const added = path.join(t.repo, "acceptance/who.mjs");
  const brief = fs.readFileSync(briefFile, "utf8");
  // What applyRevision leaves when Pi dies between its writes: the journal, the new test, a rewritten locked test and brief.
  fs.writeFileSync(path.join(t.repo, ".pi/pb/lock-pending.json"), JSON.stringify({
    files: [{ file: added, sha256: sha256(WHO_TEST) }],
    dirs: [],
    states: [{ file: locked, previous: Buffer.from(ORDER_TEST).toString("base64") }, { file: briefFile, previous: Buffer.from(brief).toString("base64") }],
    pid: 2 ** 22 + 4321,
    session: "a-session-that-is-gone",
    revision: true,
  }));
  fs.writeFileSync(added, WHO_TEST);
  fs.writeFileSync(locked, "process.exit(0);\n");
  fs.writeFileSync(briefFile, `${brief}\n## Revision 1 (half)\n`);
  const note = recoverPendingLock(t.repo);
  assert.match(note ?? "", /pb removed 1 file a lock wrote before Pi stopped; put 2 state files back/);
  assert.equal(fs.readFileSync(locked, "utf8"), ORDER_TEST, "the locked test is the one the lock recorded");
  assert.equal(fs.readFileSync(briefFile, "utf8"), brief);
  assert.equal(fs.existsSync(added), false);
});
