/** The review: one fresh pass pb cannot influence, the verdict pb's own, and the follow-up pass that checks a fix pass. */
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, test } from "node:test";
import { type Finding, readReview } from "../extensions/pb/change.ts";
import { reviewFinalTurn } from "../extensions/pb/prompts.ts";
import { mergeFollowUp, parseFollowUp } from "../extensions/pb/review.ts";
import { testsFailed } from "../extensions/pb/test-reports.ts";
import { type Agent, planAndLock, setup, sh } from "./harness.mts";

afterEach(() => {
  delete process.env.MOCK_REVIEW;
  delete process.env.MOCK_REVIEW_STEPS;
  delete process.env.MOCK_REVIEW_IGNORES_STEER;
  delete process.env.MOCK_FOLLOW_UP;
  delete process.env.MOCK_REVIEW_HOLD_MS;
  delete process.env.MOCK_STEER_OUT;
  delete process.env.MOCK_BRIEF_OUT;
  delete process.env.MOCK_ARGS_OUT;
  delete process.env.MOCK_SYSTEM_OUT;
});

const SOURCE = `export function cancel(order) {
  if (order.status !== "PENDING") throw new Error("only a pending order can be cancelled");
  return { ...order, status: "CANCELLED", cancelledBy: order.actor ?? "admin" };
}
`;

/** A builder that implements the change and calls it done; the review runs inside that call. */
const build = (): Agent => async (text, tool) => {
  if (!text.startsWith("[pb:build")) return;
  await tool("write", { path: "src/order.mjs", content: SOURCE });
  await tool("pb_done", {});
};

const BUG = { priority: "P1", kind: "bug", file: "src/order.mjs", line: 2, title: "a cancelled order can be cancelled again", detail: "refuse it, and test cancelling twice" };
const GAP = { priority: "P2", kind: "gap", file: "src/order.mjs", line: 3, title: "nothing checks who cancelled the order", detail: "assert cancelledBy in a test of the real entry point" };

test("test reports: a parsed failure is red even when the runner exits 0", () => {
  assert.equal(testsFailed({ ok: true }, [{ name: "a", message: "failed" }]), true);
  assert.equal(testsFailed({ ok: true }, []), false);
  assert.equal(testsFailed({ ok: false }), true);
});

test("review: a report that doesn't parse is no report, never a clean PASS", async () => {
  // report_findings happens with findings: "x": a full review that "reported" nothing readable must not read as a
  // review that found nothing, or a reviewer whose output pb can't parse would be the cheapest possible PASS.
  process.env.MOCK_REVIEW = '"x"';
  const t = setup();
  await planAndLock(t, build());
  assert.equal(t.state("order-cancel", "findings.json").verdict, "NO VERDICT");
  assert.match(t.lastPost(), /The reviewer never reported/);
});

test("review: a report pb can't read is no report, so there is no verdict", async () => {
  // report_findings happens with findings: "x". A call that happened is not a report: reading it as an empty list
  // would make an unparseable review the cheapest possible PASS.
  process.env.MOCK_REVIEW = '"x"';
  const t = setup();
  await planAndLock(t, build());
  assert.equal(t.state("order-cancel", "findings.json").verdict, "NO VERDICT");
  assert.match(t.lastPost(), /The reviewer never reported, so there is no verdict\./);
});

test("review: a reviewer that never reports gives no verdict, and a red gate is never PASS", async () => {
  process.env.MOCK_REVIEW = "silent";
  const t = setup();
  await planAndLock(t, build());
  assert.equal(t.state("order-cancel", "findings.json").verdict, "NO VERDICT");
  assert.match(t.lastPost(), /never reported/);

  process.env.MOCK_REVIEW = "[]";
  t.write("src/order.mjs", "export function cancel(order) { return order; }\n");
  await t.run("review");
  assert.equal(t.state("order-cancel", "findings.json").verdict, "UNVERIFIED");
});

test("review: a pass the human asked for that never reported leaves no baseline for a follow-up to lean on", async () => {
  // A human's /pb:review whose reviewer dies must not record a tree as judged: the next green gate would otherwise
  // "follow up" on a review that never happened and hand a PASS to a change nobody read.
  process.env.MOCK_REVIEW = "silent";
  const t = setup();
  await planAndLock(t, async (text, tool) => {
    if (!text.startsWith("[pb:build")) return;
    await tool("write", { path: "src/order.mjs", content: SOURCE });
  });
  await t.run("review");
  assert.equal(t.state("order-cancel", "findings.json").verdict, "NO VERDICT");
  process.env.MOCK_REVIEW = "[]";
  process.env.MOCK_BRIEF_OUT = path.join(t.workspace, "built-brief.txt");
  const done = await t.tool("pb_done", {});
  assert.match(done.text, /the review left nothing for you to fix/);
  const brief = fs.readFileSync(path.join(t.workspace, "built-brief.txt"), "utf8");
  assert.doesNotMatch(brief, /checking a fix pass/);
  assert.match(brief, /## Locked acceptance tests \(proven by pb\)/);
});

test("review: the reviewer gets read tools and report_findings, never a shell, and a brief with the locked tests and the diff", async () => {
  process.env.MOCK_REVIEW = "[]";
  const t = setup();
  process.env.MOCK_ARGS_OUT = path.join(t.workspace, "args.txt");
  process.env.MOCK_BRIEF_OUT = path.join(t.workspace, "brief.txt");
  await planAndLock(t, build());
  const args = JSON.parse(fs.readFileSync(process.env.MOCK_ARGS_OUT, "utf8")) as { tools: string[]; customTools: string[]; loader: Record<string, unknown> };
  assert.deepEqual(args.tools, ["read", "grep", "find", "ls", "report_findings"], "read tools and its report tool, never a shell");
  assert.deepEqual(args.customTools, ["report_findings"], "the report tool reaches the SDK session as a custom tool");
  assert.equal(args.loader.noExtensions, true, "no other extension rides along");
  const brief = fs.readFileSync(process.env.MOCK_BRIEF_OUT, "utf8");
  assert.match(brief, /## Locked acceptance tests \(proven by pb\)\n- acceptance\/order.mjs/);
  assert.match(brief, /## Start here\n\npb already located these[\s\S]*- acceptance\/order\.mjs/, "the locked test is located for the reviewer before it searches");
  assert.match(brief, /\+  return \{ \.\.\.order, status: "CANCELLED"/);
  assert.match(brief, /Gate: GREEN/);
  assert.match(brief, /Budget: about 30 tool calls\./, "the budget scaled to this change's two files, stated in its brief");
});

test("review: the diff carries one context line a side and a lockfile as its shape; the system prompt carries the whole standards section", async () => {
  process.env.MOCK_REVIEW = "[]";
  const t = setup({
    files: {
      "AGENTS.md": "# Title\n## Engineering standards\nthe-standards-rule-sentence\n## Project map\nthe-map-marker-sentence\n",
      "package-lock.json": '{\n  "marker": "lockfile-marker-old"\n}\n',
      "src/order.mjs": 'export function cancel(order) {\n  const alpha = "context-one";\n  const beta = "context-two";\n  return order;\n}\n',
    },
  });
  process.env.MOCK_BRIEF_OUT = path.join(t.workspace, "brief.txt");
  process.env.MOCK_SYSTEM_OUT = path.join(t.workspace, "system.txt");
  await planAndLock(t, async (text, tool) => {
    if (!text.startsWith("[pb:build")) return;
    await tool("write", { path: "src/order.mjs", content: 'export function cancel(order) {\n  const alpha = "context-one";\n  const beta = "context-two";\n  return { ...order, status: "CANCELLED" };\n}\n' });
    await tool("write", { path: "package-lock.json", content: '{\n  "marker": "lockfile-marker-new"\n}\n' });
    await tool("pb_done", {});
  });
  const brief = fs.readFileSync(process.env.MOCK_BRIEF_OUT, "utf8");
  assert.match(brief, /const beta = "context-two"/, "the one context line above the change is present");
  assert.equal(brief.includes("context-one"), false, "two lines above the change is not carried: one context line a side");
  assert.match(brief, /# package-lock\.json: lockfile — 1 additions, 1 deletions/, "a lockfile as its shape");
  assert.doesNotMatch(brief, /lockfile-marker-(old|new)/, "its version lines are not the reviewer's to read");
  const system = fs.readFileSync(process.env.MOCK_SYSTEM_OUT, "utf8");
  assert.match(system, /Project standards \(complete, from AGENTS\.md\):[\s\S]*the-standards-rule-sentence/, "the whole standards section travels with the reviewer");
  assert.doesNotMatch(system, /the-map-marker-sentence/, "and nothing past the section does");
});

test("review: without a change it reviews the uncommitted work against the intent given", async () => {
  process.env.MOCK_REVIEW = JSON.stringify([BUG]);
  const t = setup();
  process.env.MOCK_BRIEF_OUT = path.join(t.workspace, "brief.txt");
  t.write("src/order.mjs", SOURCE);
  await t.run("review", "cancel a pending order");
  assert.match(fs.readFileSync(process.env.MOCK_BRIEF_OUT, "utf8"), /## Intent\ncancel a pending order/);
  assert.match(t.lastPost(), /review of the uncommitted change — CHANGES NEEDED/);
  assert.equal(fs.existsSync(path.join(t.repo, ".pi/pb/changes")), false, "a review of someone else's work records nothing into a change");
});

test("review: nothing uncommitted, nothing to review", async () => {
  const t = setup();
  sh(t.repo, "git status --porcelain");
  await t.run("review");
  assert.match(t.notes.at(-1) ?? "", /Nothing to review/);
});

test("review: the reviewer runs as an SDK session pb can steer; the explorer needs no report tool", async () => {
  process.env.MOCK_REVIEW = "[]";
  const t = setup();
  process.env.MOCK_ARGS_OUT = path.join(t.workspace, "reviewer-session.txt");
  await planAndLock(t, build());
  const reviewer = JSON.parse(fs.readFileSync(process.env.MOCK_ARGS_OUT, "utf8")) as { tools: string[]; customTools: string[] };
  assert.deepEqual(reviewer.customTools, ["report_findings"], "the reviewer is an SDK session carrying its report tool — the steered-budget tests below prove pb can still speak to it");

  process.env.MOCK_ARGS_OUT = path.join(t.workspace, "explorer-session.txt");
  const answer = await t.tool("pb_explore", { question: "where is cancel?" });
  assert.match(answer.text, /Answer/);
  const explorer = JSON.parse(fs.readFileSync(process.env.MOCK_ARGS_OUT, "utf8")) as { tools: string[]; customTools: string[] };
  assert.deepEqual(explorer.tools, ["read", "grep", "find", "ls"]);
  assert.deepEqual(explorer.customTools, []);
});

/* ---------------- the reviewer's steps: a budget it is told about, and steered when it runs out ---------------- */

/** A gap with no probe: pb cannot check it, so it is a finding the builder is asked to write a test for. */
const budgeted = (t: { workspace: string }) => {
  process.env.MOCK_REVIEW = JSON.stringify([GAP]);
  process.env.MOCK_REVIEW_STEPS = "12";
  process.env.MOCK_STEER_OUT = path.join(t.workspace, "steers.json");
};
const steersSeen = (t: { workspace: string }) => JSON.parse(fs.readFileSync(path.join(t.workspace, "steers.json"), "utf8")) as string[];

test("review: a reviewer that runs out of steps is steered once, and still reports", async () => {
  const t = setup({ config: { maxReviewSteps: 10 } });
  budgeted(t);
  await planAndLock(t, build());
  assert.deepEqual(steersSeen(t), [reviewFinalTurn("report_findings")], "one steering message, and it is the one pb writes");
  const review = t.state("order-cancel", "findings.json");
  assert.equal(review.findings.length, 1, "the report arrived after the budget was spent");
  assert.equal(review.findings[0].title, "nothing checks who cancelled the order");
  assert.equal(review.verdict, "PASS", "a P2 gap never holds the build; reading until the last step still ends in a verdict");
  assert.doesNotMatch(t.lastPost(), /no verdict/);
});

test("review: a reviewer that ignores the steering turn is stopped, and pb says it never reported", async () => {
  const t = setup({ config: { maxReviewSteps: 10 } });
  budgeted(t);
  process.env.MOCK_REVIEW_IGNORES_STEER = "1";
  await planAndLock(t, build());
  assert.deepEqual(steersSeen(t), [reviewFinalTurn("report_findings")], "the grace is not a second budget: a second steer never comes");
  assert.equal(t.state("order-cancel", "findings.json").verdict, "NO VERDICT");
  assert.match(t.lastPost(), /The reviewer never reported \(it was stopped: out of steps\), so there is no verdict\./);
});

test("review: the brief names the budget the reviewer has", async () => {
  process.env.MOCK_REVIEW = "[]";
  const t = setup({ config: { maxReviewSteps: 25 } });
  process.env.MOCK_BRIEF_OUT = path.join(t.workspace, "brief.txt");
  await planAndLock(t, build());
  assert.match(fs.readFileSync(process.env.MOCK_BRIEF_OUT, "utf8"), /Budget: about 25 tool calls\./);
});

/* ---------------- reading the two reports back ---------------- */

const finding = (over: Partial<Finding>): Finding => ({ id: 1, priority: "P1", kind: "bug", title: "a title", detail: "a detail", status: "open", ...over });

test("review: a follow-up report is read whole or not at all, and a duplicate id counts once", () => {
  assert.equal(parseFollowUp({ results: [] }), undefined, "a report with no findings list is not a report");
  assert.deepEqual(
    parseFollowUp({
      results: [
        { id: 1, fixed: true, why: "the guard is back" },
        { id: 1, fixed: false, why: "named twice" },
      ],
      findings: [],
    })!.results,
    [{ id: 1, fixed: true, why: "the guard is back" }],
    "the same id answered twice keeps the first answer",
  );
  // An answer pb can't read isn't an answer it can skip: the verdict for that finding would simply be missing.
  for (const bad of [
    { id: "x", fixed: true, why: "an id that isn't a number" },
    { id: 0, fixed: true, why: "no finding zero" },
    { id: 2, fixed: "yes", why: "a verdict that isn't true or false" },
    "an entry that isn't an answer",
  ])
    assert.equal(
      parseFollowUp({ results: [{ id: 1, fixed: true, why: "the guard is back" }, bad], findings: [] }),
      undefined,
      `a report holding ${JSON.stringify(bad)} is unreadable`,
    );
});

test("review: the follow-up review marks only the findings the builder was sent, and appends what it reports new", () => {
  const prior = [finding({ id: 1 }), finding({ id: 2, priority: "P2" }), finding({ id: 3, file: "acceptance/order.mjs", title: "the locked test never checks the refusal" })];
  const handed = [prior[0]];
  const run = {
    findings: [finding({ priority: "P0", title: "the fix dropped the status check", status: "open" })],
    results: [
      { id: 1, fixed: true, why: "the transition is guarded again" },
      { id: 2, fixed: true, why: "a P2 it was never sent cannot be marked fixed" },
      { id: 3, fixed: true, why: "a question about the contract is the human's to settle" },
      { id: 99, fixed: true, why: "no such finding" },
    ],
  };
  const merged = mergeFollowUp(prior, handed, run);
  assert.deepEqual(
    merged.findings.slice(0, 3).map((f) => [f.id, f.status]),
    [[1, "fixed"], [2, "open"], [3, "open"]],
    "only an id the builder was sent can change",
  );
  assert.deepEqual(merged.findings[3].id, 4, "what it reports new joins the list, numbered on from the last");
  assert.deepEqual(merged.results.map((r) => r.id), [1], "only an id it was sent is recorded as its answer");
});

test("review: the full review records the tree it judged and no follow-up of its own", async () => {
  process.env.MOCK_REVIEW = "[]";
  const t = setup();
  await planAndLock(t, build());
  const review = readReview(t.repo, "order-cancel")!;
  assert.equal(review.followUp, undefined, "the full review records no follow-up of its own");
  assert.deepEqual(review.reviewedSnapshots["."].length, 40, "it records the tree it judged, for the next one to diff from");
});
