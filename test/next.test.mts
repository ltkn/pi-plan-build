/**
 * Where pb says it stands: every stage `whereNow` derives from real state on disk, the footer line and terminal
 * title that show it, alt+n, and the one Next line the footer, `/pb:status` and the report all read.
 */
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, test } from "node:test";
import { progressOrWhere } from "../extensions/pb/footer.ts";
import { statusLine, whereNow } from "../extensions/pb/next.ts";
import { finalReport } from "../extensions/pb/report.ts";
import { CANCEL_IMPLEMENTATION, type ToolResult, lockAndConfirm, planAndLock, setup, sh } from "./harness.mts";

const OPEN_PASS = `export function cancel(order) {
  const next = { ...order, status: "CANCELLED" };
  return next;
}
`;
const FINDING = { priority: "P1", kind: "bug", file: "src/order.mjs", line: 2, title: "a cancelled order can be cancelled again", detail: "refuse it; add a test that cancels twice" };

afterEach(() => {
  for (const k of ["MOCK_REVIEW", "MOCK_FOLLOW_UP", "MOCK_REVIEW_HOLD_MS"]) delete process.env[k];
});

/** Reviewer processes pb has started for the change: how a test knows a review is running. */
const reviews = (repo: string): number => {
  const dir = path.join(repo, ".pi/pb/changes/order-cancel/sessions");
  return fs.existsSync(dir) ? fs.readdirSync(dir).length : 0;
};
const until = async (what: () => boolean): Promise<void> => {
  for (let i = 0; i < 500; i++) {
    if (what()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error("it never happened");
};

/** The change as it stands for this session, and for a plain Pi session that has no role in it. */
const here = (t: { repo: string; session: () => string }) => whereNow(t.repo, t.session());
const elsewhere = (t: { repo: string; workspace: string }) => whereNow(t.repo, path.join(t.workspace, "plain-pi.jsonl"));

test("next: nothing active, and planning — in this session and in another", async () => {
  const t = setup();
  assert.deepEqual(here(t), { state: "no change", next: "/pb:plan <what> starts one", example: "/pb:plan add rate limiting to the login endpoint" });

  await t.run("plan", "let admins cancel a pending order");
  assert.deepEqual(here(t), { state: "planning", next: "/pb:build when you are happy with the plan: it locks the tests and builds", command: "/pb:build", detail: "not locked yet" }, "only the session that plans can answer the plan");
  assert.equal(elsewhere(t).state, "planning in another session");
  assert.equal(elsewhere(t).command, undefined, "no command runs someone else's plan");

  // The line names the change the moment the lock is confirmed, while the planner's own turn is still running.
  const locked = setup();
  locked.agent.script = async (text, tool) => {
    if (!text.startsWith("[pb:lock]")) return;
    await lockAndConfirm(tool);
    assert.equal(locked.statuses.pb, "pb · order-cancel · locked, the gate hasn't run · next: /pb:build");
  };
  await locked.run("plan", "let admins cancel a pending order");
  await locked.run("build");
  assert.equal(locked.statuses.pb, "pb · order-cancel · building · next: the builder works until pb_done; /pb:build if it stops", "a build session owns it: nothing is the human's to type");
});

test("next: locked, then building on a red gate, then paused when red gates stop getting further", async () => {
  const t = setup();
  await planAndLock(t, async () => {});
  assert.deepEqual(here(t), { change: "order-cancel", state: "building", next: "the builder works until pb_done; /pb:build if it stops", detail: "gate not run yet · review owed after a green gate" }, "the build session owns it before its first gate");
  assert.equal(elsewhere(t).state, "building in another session");
  // A build session that never started (or whose Pi is gone and never wrote a gate) leaves /pb:build to type.
  const owned = t.active();
  fs.writeFileSync(path.join(t.repo, ".pi/pb/active.json"), JSON.stringify({ ...owned, build: undefined, planning: undefined }));
  assert.deepEqual(here(t), { change: "order-cancel", state: "locked, the gate hasn't run", next: "/pb:build builds it", command: "/pb:build", detail: "review owed after a green gate" }, "nothing has run yet");
  fs.writeFileSync(path.join(t.repo, ".pi/pb/active.json"), JSON.stringify(owned));

  // The locked test stays red until the change is built, so each pb_done here is one more red gate.
  await t.tool("pb_done", {});
  assert.equal(here(t).state, "building", "one red gate is the builder's work, not a pause");
  await t.tool("pb_done", {});
  await t.tool("pb_done", {});
  await t.tool("pb_done", {});
  assert.equal(t.state("order-cancel", "gate.json").attempts, 3, "the same red gate four times: the first had nothing to beat, three got no further");
  assert.deepEqual(here(t), {
    change: "order-cancel",
    state: "paused: 3 red gates got no further",
    next: "/pb:status to see it, /pb:build to go on",
    command: "/pb:build",
    example: "/pb:build fix 1 and 3, leave 2",
    detail: "attempts 3/3",
  });

  // The human looked and resumed: what the build reached before is not the bar the next try must beat.
  await t.run("build");
  await t.tool("pb_done", {});
  assert.equal(t.state("order-cancel", "gate.json").attempts, 0, "the first red gate after a resume is a first try");
  assert.equal(here(t).state, "building");
});

test("next: a gate only the human can settle says so, and unreadable state is named, not guessed", async () => {
  const t = setup({ sibling: true, ui: false, config: { workspace: ["../web"] } });
  await planAndLock(t, async (text, tool) => {
    if (!text.startsWith("[pb:build")) return;
    sh(t.workspace, "echo 'changed outside the change' > web/src/view.mjs");
    await tool("write", { path: "src/order.mjs", content: CANCEL_IMPLEMENTATION });
    await tool("pb_done", {});
  });
  assert.deepEqual(here(t), {
    change: "order-cancel",
    state: "paused: the gate needs you",
    next: "put back what changed outside the change, then /pb:build",
    command: "/pb:build",
    example: "/pb:build fix 1 and 3, leave 2",
    detail: "attempts 0/3",
  });

  const lock = setup();
  await planAndLock(lock, async () => {});
  lock.write(".pi/pb/changes/order-cancel/lock.json", "{ not json");
  assert.deepEqual(here(lock), {
    change: "order-cancel",
    state: "its lock can't be read",
    next: "fix or remove .pi/pb/changes/order-cancel/lock.json, or /pb:plan <what> starts again",
    example: "/pb:plan add rate limiting to the login endpoint",
  });

  lock.write(".pi/pb/active.json", "{ not json");
  assert.deepEqual(here(lock), { state: "pb's state can't be read", next: "fix or remove .pi/pb/active.json — pb will not guess which files are the change" }, "no change is named from state pb can't read");
});

test("next: a green gate with no review recorded owes one", async () => {
  process.env.MOCK_REVIEW = "[]";
  process.env.MOCK_REVIEW_HOLD_MS = "1500";
  const t = setup();
  await planAndLock(t, async (text, tool) => {
    if (!text.startsWith("[pb:build")) return;
    await tool("write", { path: "src/order.mjs", content: CANCEL_IMPLEMENTATION });
    const stop = new AbortController();
    const reviewing = tool("pb_done", {}, stop.signal);
    await until(() => reviews(t.repo) > 0);
    stop.abort();
    await reviewing;
  });
  assert.equal(t.state("order-cancel", "gate.json").last.ok, true);
  assert.equal(fs.existsSync(path.join(t.repo, ".pi/pb/changes/order-cancel/findings.json")), false, "the stopped review recorded nothing");
  assert.equal(here(t).state, "built: a review is owed");
  assert.equal(here(t).command, "/pb:review", "the human's own pass is the command that answers it");
});

test("next: findings in the builder's hands are fixing; still open after the follow-up, they are the human's", async () => {
  process.env.MOCK_REVIEW = JSON.stringify([FINDING]);
  const replies: ToolResult[] = [];
  const t = setup();
  let turn = 0;
  await planAndLock(t, async (text, tool) => {
    if (!text.startsWith("[pb:build")) return;
    if (turn++ === 0) {
      await tool("write", { path: "src/order.mjs", content: OPEN_PASS });
      replies.push(await tool("pb_done", {}));
      assert.equal(t.statuses.pb, "pb · order-cancel · fixing: 1 finding open · next: the builder works until pb_done; /pb:build if it stops", "pb_done itself redrew the line, mid-turn");
      assert.deepEqual(here(t), {
        change: "order-cancel",
        state: "fixing: 1 finding open",
        next: "the builder works until pb_done; /pb:build if it stops",
        detail: "gate green · 1 finding open",
      }, "pb's own fix pass holds them: nothing is the human's to type");
      return;
    }
    await tool("edit", { path: "src/order.mjs", edits: [{ oldText: "  const next", newText: "  // one caller guarded\n  const next" }] });
    process.env.MOCK_FOLLOW_UP = JSON.stringify({ results: [{ id: 1, fixed: false, why: "still cancels twice" }], findings: [] });
    replies.push(await tool("pb_done", {}));
  });
  assert.match(replies[1].text, /left 1 P0\/P1 finding open, so the verdict is CHANGES NEEDED/);
  assert.equal(t.state("order-cancel", "findings.json").verdict, "CHANGES NEEDED");
  assert.equal(here(t).state, "CHANGES NEEDED after a fix pass: 1 finding open", "one pass is one pass: the human decides now");
  assert.match(here(t).next, /\/pb:build \[direction\] for one more pass/);
});

test("next: nothing open is PASS; a reviewer that said nothing is no verdict; a red gate makes it UNVERIFIED", async () => {
  process.env.MOCK_REVIEW = "[]";
  const passed = setup();
  await planAndLock(passed, async (text, tool) => {
    if (!text.startsWith("[pb:build")) return;
    await tool("write", { path: "src/order.mjs", content: CANCEL_IMPLEMENTATION });
    await tool("pb_done", {});
  });
  assert.deepEqual(here(passed), { change: "order-cancel", state: "PASS", next: "/pb:commit ships it, /pb:plan <what bothers you> to rethink it first, /pb:undo puts it back", command: "/pb:commit", example: "/pb:plan the fallback path should not ping anyone", detail: "gate green · 0 findings open" });

  process.env.MOCK_REVIEW = "silent";
  const silent = setup();
  await planAndLock(silent, async (text, tool) => {
    if (!text.startsWith("[pb:build")) return;
    await tool("write", { path: "src/order.mjs", content: CANCEL_IMPLEMENTATION });
    await tool("pb_done", {});
  });
  assert.equal(here(silent).state, "no verdict: the reviewer said nothing");
  assert.match(here(silent).next, /\/pb:build has the builder call it done again/);

  process.env.MOCK_REVIEW = "[]";
  const unverified = setup();
  await planAndLock(unverified, async () => {});
  await unverified.run("review", "the gate is still red");
  assert.equal(unverified.state("order-cancel", "findings.json").verdict, "UNVERIFIED");
  assert.equal(here(unverified).state, "UNVERIFIED: the gate is red");
  assert.match(here(unverified).next, /a green one buys the review again/);
});

test("next: a change another live session holds is not this one's to drive", async () => {
  process.env.MOCK_REVIEW = "[]";
  const t = setup();
  await planAndLock(t, async (text, tool) => {
    if (!text.startsWith("[pb:build")) return;
    await tool("write", { path: "src/order.mjs", content: CANCEL_IMPLEMENTATION });
    await tool("pb_done", {});
  });
  assert.equal(here(t).state, "PASS", "the session that built it sees the verdict and its command");
  const other = elsewhere(t);
  assert.equal(other.state, "PASS in another session");
  assert.equal(other.command, undefined, "a command from here would only be refused");
  assert.equal(other.next, "it will ask you when it needs you");
});

test("footer: the where line stands after a gate and a review end, and at every point that moves a change", async () => {
  process.env.MOCK_REVIEW = "[]";
  const t = setup();
  assert.equal(t.statuses.pb, undefined, "nothing is drawn before pb is asked for anything");

  await t.run("plan", "let admins cancel a pending order");
  assert.equal(t.statuses.pb, "pb · planning · next: /pb:build");

  t.statuses.pb = undefined;
  await t.sessionStart();
  assert.match(t.statuses.pb ?? "", /^pb · planning · /, "a session start draws it from what is on disk");

  await planAndLock(t, async (text, tool) => {
    if (!text.startsWith("[pb:build")) return;
    assert.equal(t.statuses.pb, "pb · order-cancel · building · next: the builder works until pb_done; /pb:build if it stops", "the build session's own line says it is building, before its first gate");
    await tool("write", { path: "src/order.mjs", content: CANCEL_IMPLEMENTATION });
    await tool("pb_done", {});
  });
  assert.equal(t.statuses.pb, "pb · order-cancel · PASS · next: /pb:commit", "the gate's and the review's live lines gave it back");
  assert.equal(t.titles.at(-1), "π - order-cancel: PASS - app", "the terminal title says the same");

  await t.run("check");
  assert.equal(t.statuses.pb, "pb · order-cancel · PASS · next: /pb:commit", "and /pb:check is not the end of it");

  t.answers.editor.push((prefill) => prefill);
  await t.run("commit");
  assert.equal(t.statuses.pb, "pb · no change · next: /pb:plan <what> starts one", "with the change committed there is nothing to name");
  assert.equal(t.titles.at(-1), "π - app", "and the title is Pi's own again");
});

test("footer: a turn that runs no pb command still leaves the line saying where the change stands", async () => {
  process.env.MOCK_REVIEW = "[]";
  const t = setup();
  await planAndLock(t, async (text, tool) => {
    if (!text.startsWith("[pb:build")) return;
    await tool("write", { path: "src/order.mjs", content: CANCEL_IMPLEMENTATION });
    await tool("pb_done", {});
  });
  // Something else drew over the line (another extension, a redraw, a stale session's last write).
  t.statuses.pb = "other extension";
  t.agent.script = async () => {};
  t.say("what is the weather in the code?");
  await t.settle();
  assert.equal(t.statuses.pb, "pb · order-cancel · PASS · next: /pb:commit", "the turn's end put it back");
});

test("footer: /pb:status, the report and the footer name one next step, and only the first two give an example", async () => {
  process.env.MOCK_REVIEW = JSON.stringify([FINDING]);
  process.env.MOCK_FOLLOW_UP = JSON.stringify({ results: [{ id: 1, fixed: false, why: "still cancels twice" }], findings: [] });
  const t = setup();
  let turn = 0;
  await planAndLock(t, async (text, tool) => {
    if (!text.startsWith("[pb:build")) return;
    if (turn++ === 0) await tool("write", { path: "src/order.mjs", content: OPEN_PASS });
    else await tool("edit", { path: "src/order.mjs", edits: [{ oldText: "  const next", newText: "  // one caller guarded\n  const next" }] });
    await tool("pb_done", {});
  });
  delete process.env.MOCK_FOLLOW_UP;
  await t.run("status");
  const footer = t.statuses.pb ?? "";
  const command = here(t).command;
  assert.ok(command, "this step is a command");
  const shown: [string, string][] = [["footer", footer], ["report", finalReport(t.repo, "order-cancel", t.session())], ["status", t.lastPost()]];
  assert.match(footer, new RegExp(`· next: ${command.replace(/[/\[\]]/g, (c) => `\\${c}`)}$`), "the footer holds the command and nothing else");
  for (const [where, text] of shown) assert.ok(text.includes(command), `${where} names the same next command: ${text}`);
  for (const [where, text] of shown.slice(1)) assert.match(text, /\/pb:build \[direction\] for one more pass/, `${where} says the step in words`);
  assert.doesNotMatch(footer, /e\.g\./, "the footer stays one short line");
  assert.match(t.lastPost(), /— e\.g\. \/pb:build fix 1 and 3, leave 2/, "/pb:status shows what to type");
  assert.match(shown[1][1], /— e\.g\. \/pb:build fix 1 and 3, leave 2/, "so does the report");
});

test("footer: alt+n puts the next command in the editor, and says the next step when there isn't one", async () => {
  const t = setup();
  await t.press("alt+n");
  assert.deepEqual(t.editorSet, [], "nothing to run when nothing is in progress");
  assert.match(t.notes.at(-1) ?? "", /no change — \/pb:plan <what> starts one — e\.g\. \/pb:plan add rate limiting/);

  process.env.MOCK_REVIEW = "[]";
  await planAndLock(t, async (text, tool) => {
    if (!text.startsWith("[pb:build")) return;
    await tool("write", { path: "src/order.mjs", content: CANCEL_IMPLEMENTATION });
    await tool("pb_done", {});
  });
  await t.press("alt+n");
  assert.equal(t.editorSet.at(-1), "/pb:commit", "the command, ready for Enter");
  assert.match(t.notes.at(-1) ?? "", /order-cancel: PASS — press Enter to run \/pb:commit/);

  // A half-typed draft is the human's: alt+n names the next step and leaves it standing.
  const sets = t.editorSet.length;
  t.setDraft("/pb:build fix the thing");
  await t.press("alt+n");
  assert.equal(t.editorSet.length, sets, "the draft was not overwritten");
  assert.match(t.notes.at(-1) ?? "", /editor kept your draft; next: \/pb:commit ships it/);
});

test("footer: a live progress line borrows the footer and hands it back", async () => {
  const t = setup();
  await t.run("plan", "let admins cancel a pending order");
  const where = "pb · planning · next: /pb:build";
  assert.equal(t.statuses.pb, where);
  const progress = progressOrWhere(t.ctx());
  progress("gate · npm test");
  assert.equal(t.statuses.pb, "pb · gate · npm test", "the running step is what you see while it runs");
  progress("review · reading src/order.mjs");
  assert.equal(t.statuses.pb, "pb · review · reading src/order.mjs");
  progress();
  assert.equal(t.statuses.pb, where, "and the step ends by giving the where line back, not by clearing it");
});

test("footer: with no UI there is nothing to draw, and the line returns with it", async () => {
  const t = setup();
  await t.run("plan", "let admins cancel a pending order");
  t.setUI(false);
  t.statuses.pb = undefined;
  await t.sessionStart();
  assert.equal(t.statuses.pb, undefined);
  t.setUI(true);
  await t.sessionStart();
  assert.match(t.statuses.pb ?? "", /^pb · planning/, "and the line returns with the UI");
  assert.match(statusLine(whereNow(t.repo, t.session())), /^pb · planning/);
});
