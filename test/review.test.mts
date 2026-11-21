/** Reviews: the code review, its verifier and abuse pass, the ledger, and /pb:fix laps. */
import assert from "node:assert/strict";
import { execSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { type Finding, acceptanceOf, briefOf, CHANGES, contractHash, diligent, INJECTED, pausedWithFindings, provedFixed, setup, SPEC, specRel, taskOf, until, written } from "./harness.mts";

test("overengineering: one rule — build for the needs the change has, the cleanest design within them — carried word for word by the planner, the spec check, the builder, a fix lap and the reviewer", async () => {
  const { REVIEWER_SYSTEM, PLANNER_ROLE, CRAFT_RULE, SPEC_REVIEWER_SYSTEM, SPEC_CHECK_NAMES, OVERENGINEERING_RULE, fixSeedPrompt } = await import("../extensions/pb/prompts.ts");
  const FIX_SEED = fixSeedPrompt("order-cancellation", [{ priority: "P1", title: "x" }]);
  assert.match(OVERENGINEERING_RULE, /^Build for the needs this change has, not ones it might have:[\s\S]*Within those needs, the cleanest design wins over the smallest: more work now beats debt later\.$/);
  for (const [name, text] of Object.entries({ PLANNER_ROLE, CRAFT_RULE, SPEC_REVIEWER_SYSTEM, REVIEWER_SYSTEM, FIX_SEED })) assert.ok(text.includes(OVERENGINEERING_RULE), name);
  // A fix lap writes code too: it fits the codebase like a task does.
  assert.match(FIX_SEED, /Fit the codebase where it is sound:[\s\S]*extend an existing helper rather than adding a near-copy\. Make the cleanest fix, not the smallest: Build for the needs/);
  assert.ok(SPEC_CHECK_NAMES.includes("Overengineering"), "a spec check of its own, counted per check");
  // Nothing in pb asks for the smallest change any more: "simpler" never reads as "less code at the price of debt".
  for (const [name, text] of Object.entries({ PLANNER_ROLE, CRAFT_RULE, REVIEWER_SYSTEM })) assert.doesNotMatch(text, /the smallest change that meets|the simplest thing that would work/, name);
  // The review weighs it by what it costs to secure, and keeps the opposite failure a finding too.
  assert.match(REVIEWER_SYSTEM, /- Overengineering: [\s\S]*A part with no stated need is P2, and P1 when it adds attack surface \(an endpoint, a permission, a secret, a dependency or stored data\); the fix is the deletion\./);
  assert.match(REVIEWER_SYSTEM, /The opposite failure is a finding too: a near-copy of a helper the project already has \(name it\)[\s\S]*a quick fix where the clean one was in reach\./);
  assert.match(REVIEWER_SYSTEM, /Adding guards is not the default fix: prefer the invariant that makes them unnecessary\./);
  assert.match(REVIEWER_SYSTEM, /- P2 worth fixing: conventions, clarity, comments, overengineering, a second-best choice\./);
});

test("every reviewer reports through its tool before writing its reply", async () => {
  const { REVIEWER_SYSTEM, ATTACKER_SYSTEM, SPEC_REVIEWER_SYSTEM } = await import("../extensions/pb/prompts.ts");
  // A pass that explores for minutes and then answers in prose has done the work and reported nothing:
  // each prompt has to put the tool call ahead of the reply, in the name the role actually has.
  assert.match(REVIEWER_SYSTEM, /pb_report_findings[^.]*made as soon as you have them and before your reply/);
  assert.match(ATTACKER_SYSTEM, /report_findings, in one call made as soon as you have them and before your reply/);
  assert.match(SPEC_REVIEWER_SYSTEM, /report_findings in one call[^.]*as soon as you have them, before writing your reply/);
});

test("every reviewer's finding carries a fix, a P3 included: a report without one is refused", async () => {
  const { Value } = await import("typebox/value");
  const { default: pb } = await import("../extensions/pb/index.ts");
  const { default: reviewTools } = await import("../extensions/pb/review-tools.ts");
  const tools: Record<string, { parameters: never }> = {};
  const recording = new Proxy({}, { get: (_t, key) => (key === "registerTool" ? (t: { name: string; parameters: never }) => (tools[t.name] = t) : () => undefined) });
  pb(recording as never);
  reviewTools(recording as never);
  // Pi validates every call against the tool's schema and hands a refusal back to the model, which
  // reports again: a finding with nothing to apply never reaches /pb:fix, or the merge by fix.
  const nit = { priority: "P3", file: "src/a.ts", line: 3, title: "The aria target is missing while the list is closed." };
  for (const name of ["pb_report_findings", "report_findings"]) {
    assert.equal(Value.Check(tools[name].parameters, { findings: [nit] }), false, `${name} accepted a finding without a fix`);
    assert.equal(Value.Check(tools[name].parameters, { findings: [{ ...nit, fix: "Render the ids only while the list is open." }] }), true, name);
  }
  const { REVIEWER_SYSTEM, SPEC_REVIEWER_SYSTEM } = await import("../extensions/pb/prompts.ts");
  assert.match(REVIEWER_SYSTEM, /each with its priority and its fix[^.]*a P3 too/);
  assert.match(SPEC_REVIEWER_SYSTEM, /the fix is not: every finding, a P3 included, carries/);
});

test("review brief: fix reports and acceptance drift render as sections", async () => {
  const { reviewerBrief, acceptanceDrift } = await import("../extensions/pb/prompts.ts");
  assert.equal(acceptanceDrift("# T", []), undefined); // no build-start: nothing to compare
  const tasks = ["### T1: a\n- Acceptance: a works"];
  assert.equal(acceptanceDrift(tasks.join("\n"), [{ type: "build-start", taskTexts: tasks }]), undefined);
  const drift = acceptanceDrift("- Acceptance: a works\n- Acceptance: b works", [{ type: "build-start", taskTexts: tasks }]);
  assert.match(drift!, /Acceptance drift during build[\s\S]*added\/reworded during build: - Acceptance: b works/);
  const reword = acceptanceDrift("- Acceptance: a works well", [{ type: "build-start", taskTexts: tasks }]);
  assert.match(reword!, /dropped\/reworded since build start: - Acceptance: a works[\s\S]*added\/reworded during build: - Acceptance: a works well/);
  const brief = reviewerBrief({
    changed: [],
    stat: "",
    check: "ok",
    focus: "",
    fixReports: [{ fixed: ["guard clause"], skipped: [], tests: "npm test green" }],
  });
  assert.match(brief, /## What the fix laps reported[\s\S]*Lap 1 fixed: guard clause[\s\S]*Lap 1 tests: npm test green/);
  assert.doesNotMatch(brief, /## Acceptance proof mapping/);
  assert.match(reviewerBrief({ changed: [], stat: "", check: "ok", focus: "", acceptanceDrift: drift }), /## Acceptance drift during build/);
});

test("review briefs: a diff capped once keeps the true cut count", async () => {
  const { reviewerBrief, verifierBrief, REVIEW_DIFF_CHARS } = await import("../extensions/pb/prompts.ts");
  const { cap } = await import("../extensions/pb/store.ts");
  const diff = cap("x".repeat(REVIEW_DIFF_CHARS + 12345), REVIEW_DIFF_CHARS);
  assert.match(diff, /\[truncated 12345 chars\]$/); // the capture's own cut
  const brief = reviewerBrief({ changed: [], stat: "", check: "ok", focus: "", diff });
  assert.match(brief, /\[truncated 12345 chars\]/);
  assert.doesNotMatch(brief, /\[truncated 25 chars\]/); // the marker is not truncated into a second, false cut
  const verifier = verifierBrief([], undefined, undefined, diff);
  assert.match(verifier, /\[truncated 12345 chars\]/);
  assert.doesNotMatch(verifier, /\[truncated 25 chars\]/);
});

test("review brief: every acceptance id is listed; a follow-up carries the previous statuses", async () => {
  const { reviewerBrief } = await import("../extensions/pb/prompts.ts");
  const brief = reviewerBrief({
    changed: [],
    stat: "",
    check: "ok",
    focus: "",
    acceptance: [{ id: "T1.1", text: "the test proves it", task: "T1" }],
    previous: {
      snapshot: "abc",
      findings: [],
      changed: ["T1.txt"],
      acceptance: [{ criterion: "T1.1", status: "met", evidence: "src/order.ts:12" }],
    },
  });
  assert.match(
    brief,
    /## This is a follow-up review[\s\S]*Acceptance at the previous review[\s\S]*- T1\.1: met — src\/order\.ts:12[\s\S]*## Acceptance checklist[\s\S]*Report every id below[\s\S]*- T1\.1 \(T1\): the test proves it/,
  );
  assert.match(brief, /an id left out counts as not verified/i);
});

test("spec review: its verdict is kept beside the spec and named in the build's session, and every finding reaches the code reviewer as a lead", async () => {
  const t = setup({ verify: "true" });
  await written(t);
  t.agent.script = diligent;
  process.env.MOCK_SPEC_REVIEW = "advisory"; // one P1 and one P2
  try {
    await t.run("build");
  } finally {
    delete process.env.MOCK_SPEC_REVIEW;
  }
  // The build runs in a session of its own: the verdict posted where it was started is kept in a file, and
  // the build's session names it, so an unattended run's spec review is found where its build is read.
  const kept = t.read(".pi/pb/specs/order-cancellation/spec-review.md");
  assert.equal(kept, `${t.posts.find((p) => p.startsWith("**✅ Spec review"))}\n`);
  assert.match(kept, /\[P1\][\s\S]*\[P2\]/);
  assert.match(t.posts.find((p) => p.startsWith("▶ Building"))!, /\nSpec review: PASS · P1 1 · P2 1 — \.pi\/pb\/specs\/order-cancellation\/spec-review\.md; the code review checks each finding against the code\.\n/);
  await t.run("review");
  // Every priority: a P2 left to the build is the one nobody reads when no one is there.
  const lead = /## What the spec review raised before the build\n\nThese were raised against the spec, and the build went ahead without the spec changing for them\. The spec itself may be the flaw, so code that follows the spec faithfully does not settle one: check each against the code, and report one that still holds as a finding of its own at the priority it deserves now, citing the code\. One the build settled, or the code proves wrong, is not reported\.\n- \[P1\] src\/order\.ts:42 — Context — the transition has no guard[^\n]*(\n {3}Fix: [^\n]*)?\n- \[P2\][^\n]*Contracts — unmeasured window/;
  assert.match(briefOf(t), lead);

  // Reviewed once, then edited: the build rides on the earlier pass, so its P1 is still the one carried.
  const u = setup({ verify: "true" });
  await written(u);
  u.agent.script = diligent;
  process.env.MOCK_SPEC_REVIEW = "advisory";
  try {
    await u.run("spec-review", "order-cancellation");
    fs.writeFileSync(path.join(u.repo, specRel), u.read(specRel).replace("Refunds.", "Refunds. Settled with the planner."));
    await u.run("build", "order-cancellation");
  } finally {
    delete process.env.MOCK_SPEC_REVIEW;
  }
  await u.run("review");
  assert.match(briefOf(u), lead);

  // A clean pass carries nothing, and the brief has no such section.
  const w = setup({ verify: "true" });
  await written(w);
  w.agent.script = diligent;
  await w.run("build");
  assert.match(w.posts.find((p) => p.startsWith("▶ Building"))!, /\nSpec review: PASS · no findings — \.pi\/pb\/specs\/order-cancellation\/spec-review\.md\.\n/);
  await w.run("review");
  assert.doesNotMatch(briefOf(w), /What the spec review raised before the build/);
});

test("review brief: what the build left unchecked reaches the reviewer as a claim to verify", async () => {
  const t = setup({ verify: "true" });
  await written(t);
  t.agent.script = async (text, tool) => {
    const task = taskOf(text);
    if (!task || task === "final") return;
    await tool("pb_tests_red", { task });
    fs.writeFileSync(`${task}.txt`, "x");
    await tool("pb_task_done", { task, status: "done", changed: `did ${task}`, caveat: "none", rejected: "none", open: task === "T1" ? "the empty path is untested" : "none" });
  };
  await t.run("build");
  await t.run("review");
  const brief = briefOf(t);
  assert.match(brief, /## What the build says it left unchecked\n\nThe build's own open items[\s\S]*claims to verify, not evidence[\s\S]*- T1: the empty path is untested/);
  assert.doesNotMatch(brief, /- T2: none/);
});

test("review: a pass that never reports is unparsed at any prose length; an explicit empty report is not", async () => {
  const { unparsedReport } = await import("../extensions/pb/review.ts");
  assert.equal(unparsedReport([{ priority: "P1", file: "f", title: "t" }]), false); // tool findings: trusted
  assert.equal(unparsedReport([]), false); // an explicit empty report is a report, not silence
  assert.equal(unparsedReport(undefined), true); // no report call at all, whatever the prose said
});

test("review: acceptance coverage treats silence as unverified, never met", async () => {
  const { acceptanceCoverage, normalizeAcceptance, verdictOf } = await import("../extensions/pb/review.ts");
  const expected = [
    { id: "T3.1", text: "the order can be cancelled" },
    { id: "T1.1", text: "the test proves it", task: "T1" },
    { id: "T2.1", text: "the audit entry exists", task: "T2" },
  ];
  const coverage = acceptanceCoverage(
    expected,
    normalizeAcceptance(
      [
        { criterion: "T3.1", status: "met", evidence: "src/order.ts:12" },
        { criterion: "T1.1", status: "met", evidence: "  " }, // met without evidence is not met
        { criterion: "T2.1", status: "not met", evidence: "the audit test does not run" },
        { criterion: "X9", status: "met", evidence: "invented" }, // not in the spec: dropped
      ],
      expected,
    ),
  );
  assert.deepEqual(
    coverage.lines.map((l) => [l.criterion.id, l.status]),
    [
      ["T3.1", "met"],
      ["T1.1", "not verified"],
      ["T2.1", "not met"],
    ],
  );
  assert.equal(coverage.met, 1);
  assert.equal(verdictOf([], coverage), "changes_needed"); // not met blocks even without a P1 finding
  assert.equal(verdictOf([{ priority: "P2", title: "advisory" }], coverage), "changes_needed");
  assert.equal(verdictOf([], acceptanceCoverage(expected, [])), "unverified"); // all omitted
  assert.equal(verdictOf([], acceptanceCoverage(expected.slice(0, 1), [])), "unverified"); // one omitted
  assert.equal(verdictOf([], acceptanceCoverage([], [])), "pass"); // no spec checklist: unchanged
  assert.equal(verdictOf([{ priority: "P0", title: "broken" }], acceptanceCoverage([], [])), "changes_needed");
});

test("review: a verdict entry counts as its number's answer only with a known word, an in-range number and non-blank evidence", async () => {
  const { rejectedAnswers, reportedVerdicts, verdictAnswers } = await import("../extensions/pb/verdict-answers.ts");
  const reported = (verdicts: unknown) => ({ name: "report_verdicts", arguments: { verdicts } });
  const answers = verdictAnswers(
    [
      reported([
        { finding: 2, verdict: "confirmed", evidence: "  src/order.ts:12 guards it  " },
        { finding: 2, verdict: "rejected", evidence: "src/order.ts:12 has no guard" }, // the last entry for a number wins
        { finding: 3, verdict: "maybe", evidence: "a word pb never defined" }, // not an answer, so finding 3 stays unanswered
        { finding: 0, verdict: "rejected", evidence: "outside the brief" },
        { finding: 4, verdict: "rejected", evidence: "one past what was handed over" },
        { finding: 1.5, verdict: "rejected", evidence: "not a numbered item" },
        { finding: 1, verdict: "rejected" }, // no evidence: not an answer
        null, // a broken entry is skipped, not a crash
        { finding: 3, verdict: "confirmed", evidence: "   " }, // blank evidence: not an answer
        { finding: 1, verdict: "rejected", evidence: "src/order.ts:3\nthe controller\u0007 calls it" }, // flattened to one safe line, still an answer
      ]),
      reported("not a list"), // a broken payload is nothing, not a crash
      reported([{ finding: 3, verdict: "confirmed", evidence: "src/order.ts:44" }]), // a later call answers it
    ],
    3,
  );
  assert.deepEqual(
    [...answers],
    [
      [2, { verdict: "rejected", evidence: "src/order.ts:12 has no guard" }],
      [1, { verdict: "rejected", evidence: "src/order.ts:3 the controller calls it" }],
      [3, { verdict: "confirmed", evidence: "src/order.ts:44" }],
    ],
  );
  assert.equal(answers.size, 3); // duplicates, invented numbers and evidence-less entries add none
  // The map check's "reported nothing" sentence keys on what arrived, not on what counted.
  assert.equal(reportedVerdicts([reported([{ finding: 9, verdict: "maybe" }])]).length, 1);
  assert.equal(reportedVerdicts([reported([null])]).length, 1);
  assert.equal(reportedVerdicts([{ name: "report_findings", arguments: { findings: [] } }]).length, 0);

  // A rejection stays rejected when a later entry for the same number says confirmed: the count is
  // last-wins, but the map check's repair pass must still see the contradiction.
  const sticky = [reported([{ finding: 1, verdict: "rejected", evidence: "src/order.ts:3 the controller calls the repository" }, { finding: 1, verdict: "confirmed", evidence: "read again" }])];
  assert.deepEqual([...rejectedAnswers(sticky, 2)], [[1, "src/order.ts:3 the controller calls the repository"]]);
  assert.equal(verdictAnswers(sticky, 2).get(1)?.verdict, "confirmed");
});

test("review: the harness check's own artifacts are reported, not reverted behind your back", async () => {
  const t = setup({ verify: "touch review-artifact.txt" });
  await written(t);
  t.agent.script = diligent;
  await t.run("build");
  assert.ok(fs.existsSync(path.join(t.repo, "review-artifact.txt"))); // the checks leave it behind
  fs.rmSync(path.join(t.repo, "review-artifact.txt")); // ...so the review's own check is what recreates it
  await t.run("review");
  assert.match(t.posts.at(-1)!, /Review — order-cancellation\*\* · PASS/);
  // Left in place and named: reverting it would also revert any edit you made in the same window.
  assert.ok(fs.existsSync(path.join(t.repo, "review-artifact.txt")));
  assert.match(t.posts.at(-1)!, /⚠ Files changed while the review ran[^\n]*review-artifact\.txt/);
});

test("review: a mid-build review doesn't clobber the build's last result", async () => {
  const t = setup({ verify: "true" });
  process.chdir(t.repo);
  await t.callTool("pb_write_spec", { name: "order-cancellation", content: SPEC() });
  const session = t.runtime().ctx.sessionManager.getSessionFile();
  fs.writeFileSync(
    path.join(t.repo, ".pi/pb/specs/order-cancellation/progress.json"),
    JSON.stringify({
      spec: "order-cancellation",
      phase: "building",
      session,
      tasks: [
        { id: "T1", title: "first file", status: "doing", attempts: 1 },
        { id: "T2", title: "second file", status: "todo", attempts: 0 },
      ],
      current: "T1",
      lastVerify: { ok: true, command: "true", summary: "BUILD-RESULT", at: "2026-10-01 10:00:00" },
      updatedAt: "2026-10-01 10:00:00",
    }),
  );
  await t.run("review");
  assert.equal(t.progress("order-cancellation").lastVerify.summary, "BUILD-RESULT");
});

test("fix: an unfinished lap starts the next one automatically", async () => {
  const t = setup();
  process.chdir(t.repo);
  await t.callTool("pb_write_spec", { name: "order-cancellation", content: SPEC() });
  const session = t.runtime().ctx.sessionManager.getSessionFile();
  const findings = [
    { priority: "P2", file: "src/order.ts", line: 30, title: "first" },
    { priority: "P2", file: "src/order.ts", line: 12, title: "second" },
  ];
  fs.writeFileSync(
    path.join(t.repo, ".pi/pb/specs/order-cancellation/progress.json"),
    JSON.stringify({ spec: "order-cancellation", phase: "paused", session, tasks: [], review: { at: "2026-10-01 10:00:00", verdict: "changes", findings }, updatedAt: "2026-10-01 10:00:00" }),
  );
  let laps = 0;
  t.agent.script = async (text, tool) => {
    if (text.startsWith("[pb:fix")) {
      laps++;
      await provedFixed(tool, [1]);
      await provedFixed(tool, [1]);
    await tool("pb_fix_done", { fixed: [1], skipped: [], tests: "ok" }); // each lap numbers what it is shown from 1
    }
  };
  await t.run("fix");
  assert.equal(laps, 2);
  assert.deepEqual([...t.names.values()].filter((n) => n.startsWith("fix: order-cancellation")), ["fix: order-cancellation · lap 1", "fix: order-cancellation · lap 2"]);
  assert.match(t.posts.at(-1)!, /complete[\s\S]*\/pb:review/);
});

test("fix: a lap updates the spec's Design and Decisions to what it fixed, and nothing else", async () => {
  const t = setup();
  process.chdir(t.repo);
  await t.callTool("pb_write_spec", { name: "order-cancellation", content: SPEC() });
  await t.callTool("pb_write_spec", { name: "other-spec", content: SPEC().replace("# Order cancellation", "# Other spec") });
  const specFile = path.join(t.repo, ".pi/pb/specs/order-cancellation/spec.md");
  const before = fs.readFileSync(specFile, "utf8");
  const owner = JSON.parse(fs.readFileSync(path.join(t.repo, ".pi/pb/specs/order-cancellation/progress.json"), "utf8")).writtenIn;
  pausedWithFindings(t, "order-cancellation", [{ priority: "P2", file: "src/order.ts", line: 12, title: "today is frozen at mount" }]);
  const progressFile = path.join(t.repo, ".pi/pb/specs/order-cancellation/progress.json");
  fs.writeFileSync(progressFile, JSON.stringify({ ...JSON.parse(fs.readFileSync(progressFile, "utf8")), writtenIn: owner }));
  const said: string[] = [];
  const tried = async (tool: (name: string, params: object) => Promise<{ error?: string }>, name: string, params: object) => said.push((await tool(name, params)).error ?? "written");
  t.agent.script = async (text, tool) => {
    if (!text.startsWith("[pb:fix")) return;
    await tried(tool, "pb_update_spec", { section: "Decisions", mode: "append", content: "- Today advances with the clock, because a tab left open past midnight must not show yesterday." });
    await tried(tool, "pb_update_spec", { section: "Design", content: "- `today` is derived from a ticking clock." });
    await tried(tool, "pb_update_spec", { section: "Contracts", content: "- T1 owns everything." });
    await tried(tool, "pb_update_spec", { section: "Tasks", content: "### T1: other\n- Acceptance: x\n- Test: `true`" });
    await tried(tool, "pb_update_spec", { status: "planning" });
    await tried(tool, "pb_update_spec", { name: "other-spec", section: "Decisions", mode: "append", content: "- an unrelated spec edit, because." });
    await tried(tool, "pb_write_spec", { name: "order-cancellation", content: SPEC() });
    await provedFixed(tool, [1]);
    await tool("pb_fix_done", { fixed: [1], skipped: [], tests: "ok" });
  };
  await t.run("fix");
  assert.deepEqual(said.slice(0, 2), ["written", "written"], "Design and Decisions follow the fix");
  for (const refusal of said.slice(2, 6)) assert.match(refusal, /This fix lap may change only order-cancellation's Design, Decisions and Findings[\s\S]*reported as skipped, for a spec revision/);
  assert.match(said[6]!, /This fix lap for order-cancellation can't rewrite a spec/);
  const after = fs.readFileSync(specFile, "utf8");
  assert.match(after, /Today advances with the clock/);
  assert.match(after, /## Design\n- `today` is derived from a ticking clock\./);
  assert.equal(contractHash(after), contractHash(before), "the approved contract is untouched, so nothing needs re-approval");
  assert.doesNotMatch(fs.readFileSync(path.join(t.repo, ".pi/pb/specs/other-spec/spec.md"), "utf8"), /an unrelated spec edit/);
  // The spec stays owned by the session that wrote it, not the lap that edited it.
  assert.equal(JSON.parse(fs.readFileSync(path.join(t.repo, ".pi/pb/specs/order-cancellation/progress.json"), "utf8")).writtenIn, owner);
  const { fixSeedPrompt } = await import("../extensions/pb/prompts.ts");
  assert.match(fixSeedPrompt("order-cancellation", []), /correct every line that no longer says what the code does — Design, Decisions and Findings with pb_update_spec \(mode edit\), AGENTS\.md directly\. A stale line elsewhere in the spec \(Goal, Contracts, Acceptance, Tasks\) you leave as it is and name in your reply/);
});

test("fix: a report names findings by the number in the brief; a number outside it is refused", async () => {
  const t = setup();
  process.chdir(t.repo);
  await t.callTool("pb_write_spec", { name: "order-cancellation", content: SPEC() });
  pausedWithFindings(t, "order-cancellation", [{ priority: "P2", file: "src/order.ts", line: 12, title: "name the constant the reviewer named" }]);
  const said: string[] = [];
  t.agent.script = async (text, tool) => {
    if (!text.startsWith("[pb:fix")) return;
    said.push((await tool("pb_fix_done", { fixed: [2], skipped: [], tests: "ok" })).error ?? "recorded");
    said.push((await tool("pb_fix_done", { fixed: [], skipped: [], tests: "ok" })).error ?? "recorded");
    said.push((await tool("pb_fix_done", { fixed: [1], skipped: [1], tests: "ok" })).error ?? "recorded");
    await provedFixed(tool, [1]);
    await tool("pb_fix_done", { fixed: [1], skipped: [], tests: "ok" });
  };
  await t.run("fix");
  assert.match(said[0]!, /2 is not one of the findings shown for this lap/);
  assert.match(said[1]!, /Report at least one finding by its number/);
  assert.match(said[2]!, /A finding goes in one list only — fixed, skipped or open/);
  assert.match(t.posts.at(-1)!, /\*\*✅ Fixes complete — order-cancellation\*\* · #1 fixed, checks passed · 1 lap · (?:<1s|\d+s)/);
  assert.match(t.posts.at(-1)!, /#1 name the constant the reviewer named/); // findings carry the number /pb:fix takes
  assert.match(t.posts.at(-1)!, /\*\*Next:\*\* `\/pb:review` checks the delta\./);
});

test("fix: a lap that revises the approved contract says re-approve before review", async () => {
  const t = setup({ verify: "true" });
  process.chdir(t.repo);
  const approved = SPEC();
  await t.callTool("pb_write_spec", { name: "order-cancellation", content: approved });
  fs.writeFileSync(path.join(t.repo, ".pi/pb/specs/order-cancellation/approved.md"), approved);
  const session = t.runtime().ctx.sessionManager.getSessionFile();
  fs.writeFileSync(
    path.join(t.repo, ".pi/pb/specs/order-cancellation/progress.json"),
    JSON.stringify({
      spec: "order-cancellation",
      phase: "built",
      session,
      tasks: [],
      review: {
        at: "2026-10-01 10:00:00",
        verdict: "changes",
        findings: [{ priority: "P2", file: "src/order.ts", line: 12, title: "name the constant the reviewer named" }],
      },
      approval: { at: "2026-10-01 10:00:00", hash: "old-approved-hash", contractHash: contractHash(approved) },
      updatedAt: "2026-10-01 10:00:00",
    }),
  );
  t.agent.script = async (text, tool) => {
    if (!text.startsWith("[pb:fix")) return;
    // The lap itself can't touch the contract, but the human can edit the spec while it runs.
    fs.writeFileSync(path.join(t.repo, ".pi/pb/specs/order-cancellation/spec.md"), approved.replace("Cancel orders.", "Cancel pending orders."));
    await provedFixed(tool, [1]);
    await tool("pb_fix_done", { fixed: [1], skipped: [], tests: "ok" });
  };
  t.headless(); // nobody can be asked to re-approve, so /pb:build is the way
  await t.run("fix");
  const post = t.posts.at(-1)!;
  assert.match(post, /\*\*The fix changed the approved contract\.\*\*/);
  assert.match(post, /\*\*Next:\*\* `\/pb:build order-cancellation` re-approves the revised contract/);
  assert.match(post, /re-approve it before `\/pb:review` can run/);
  assert.doesNotMatch(post, /\*\*Next:\*\* `\/pb:review` checks the delta\./);
});

test("fix: a lap that never reports stops the loop and escalates as silent", async () => {
  const t = setup();
  process.chdir(t.repo);
  await t.callTool("pb_write_spec", { name: "order-cancellation", content: SPEC() });
  const session = t.runtime().ctx.sessionManager.getSessionFile();
  fs.writeFileSync(
    path.join(t.repo, ".pi/pb/specs/order-cancellation/progress.json"),
    JSON.stringify({
      spec: "order-cancellation",
      phase: "paused",
      session,
      tasks: [],
      review: { at: "2026-10-01 10:00:00", verdict: "changes", findings: [{ priority: "P2", file: "src/order.ts", line: 30, title: "name the constant" }] },
      updatedAt: "2026-10-01 10:00:00",
    }),
  );
  t.agent.script = async () => {}; // the lap never reports, nudges unanswered
  await t.run("fix");
  assert.equal([...t.names.values()].filter((n) => n.startsWith("fix: order-cancellation · lap ")).length, 1); // never retried into a second silent session
  assert.match(t.posts.at(-1)!, /\*\*❌ Fixes stopped — order-cancellation\*\* · no report · nothing fixed · #\d+(?:, #\d+)* still open · (?:<1s|\d+s)/);
});

test("fix: pb runs the project's checks after a lap; a red check means the fixes don't count, and the next lap gets the failure", async () => {
  const t = setup({ verify: "false" }); // the suite fails whatever the lap does
  process.chdir(t.repo);
  await t.callTool("pb_write_spec", { name: "order-cancellation", content: SPEC() });
  pausedWithFindings(t, "order-cancellation", [{ priority: "P2", file: "src/order.ts", line: 12, title: "name the constant" }]);
  const seeds: string[] = [];
  t.agent.script = async (text, tool) => {
    if (!text.startsWith("[pb:fix")) return;
    seeds.push(text);
    await provedFixed(tool, [1]);
    await tool("pb_fix_done", { fixed: [1], skipped: [], tests: "all green here" });
  };
  await t.run("fix");
  assert.equal(seeds.length, 3, "a red check keeps the finding open, so the laps go on until the budget");
  assert.doesNotMatch(seeds[0], /pb's check after it failed/);
  assert.match(seeds[1], /The previous lap reported fixes, but pb's check after it failed, so none of them counts yet: make it pass without undoing them\.\n`false` failed/);
  const summary = t.posts.at(-1)!;
  assert.match(summary, /\*\*❌ Fixes stopped — order-cancellation\*\* · check failed · nothing fixed · #1 still open · 3 laps/);
  assert.match(summary, /fixed none/, "the lap said fixed; pb's check said otherwise, and pb's word is the record");
  assert.match(summary, /\*\*pb's check after the last lap failed\*\*, so its fixes don't count yet:\n\n`false` failed/);
  const checks = t.events("order-cancellation").filter((e: any) => e.type === "check" && e.task === "fix");
  assert.ok(checks.some((e: any) => e.command === "false" && e.ok === false));
  assert.ok(!t.selectTitles.some((x) => x.includes("Review them now?")), "no review is offered over a red check");
});

test("fix: the end of a fix run names each finding's outcome in its title, and notifies", async () => {
  const { setNotifySink } = await import("../extensions/pb/notify.ts");
  const sent: string[][] = [];
  setNotifySink((title, body) => sent.push([title, body]));
  try {
    const findings = [
      { priority: "P1" as const, file: "src/order.ts", line: 12, title: "guard the cancel" },
      { priority: "P2" as const, file: "src/order.ts", line: 30, title: "name the constant" },
    ];
    // Complete: the review question carries the outcome, and is the one notification.
    const t = setup({ verify: "true", notify: true });
    process.chdir(t.repo);
    await t.callTool("pb_write_spec", { name: "order-cancellation", content: SPEC() });
    pausedWithFindings(t, "order-cancellation", findings);
    t.agent.script = async (text, tool) => {
      if (!text.startsWith("[pb:fix")) return;
      await provedFixed(tool, [1]);
      await tool("pb_fix_done", { fixed: [1], skipped: [2], tests: "ok" });
    };
    await t.run("fix", "1 2");
    assert.ok(t.posts.some((x) => /^\*\*✅ Fixes complete — order-cancellation\*\* · #1 fixed, checks passed · #2 skipped · 1 lap/.test(x)));
    assert.deepEqual(sent, [["pb: your choice", "Fixes for order-cancellation are done: #1 fixed, checks passed, #2 skipped. Review them now?"]]);

    // Stopped: no lap left and nothing fixed, said in the title and in a notification of its own.
    sent.length = 0;
    const u = setup({ verify: "true", notify: true });
    process.chdir(u.repo);
    await u.callTool("pb_write_spec", { name: "order-cancellation", content: SPEC() });
    pausedWithFindings(u, "order-cancellation", findings);
    u.agent.script = async () => {}; // the lap never reports
    await u.run("fix", "1");
    assert.ok(u.posts.some((x) => /^\*\*❌ Fixes stopped — order-cancellation\*\* · no report · nothing fixed · #1 still open/.test(x)));
    assert.deepEqual(sent, [["pb: fixes stopped", "order-cancellation: nothing fixed, #1 still open"]]);
  } finally {
    setNotifySink(undefined);
  }
});

test("fix: a green check is stated as a fact, and the follow-up review is offered", async () => {
  const t = setup({ verify: "true" });
  process.chdir(t.repo);
  await t.callTool("pb_write_spec", { name: "order-cancellation", content: SPEC() });
  pausedWithFindings(t, "order-cancellation", [{ priority: "P2", file: "src/order.ts", line: 12, title: "name the constant" }]);
  let done = "";
  t.agent.script = async (text, tool) => {
    if (!text.startsWith("[pb:fix")) return;
    await provedFixed(tool, [1]);
    done = (await tool("pb_fix_done", { fixed: [1], skipped: [], tests: "ok" })).content![0].text;
  };
  t.selects.push("Review the fixes now");
  await t.run("fix");
  // The lap's report is a claim: it ends the lap, pb posts one fixed line for it, and says the checks are running before they run.
  assert.match(done, /1 reported fixed, 0 skipped\. They are not confirmed yet: pb runs the checks now, and a fix counts only if they pass\. This lap is over: make no further changes\.$/);
  assert.ok(t.posts.includes("Fix report sent. pb is checking the fixes now; the result and the next step come in your session."));
  assert.ok(t.posts.some((x) => /^\*\*Checking the fixes\*\* — the lap reports #1 fixed; none counts as fixed until these pass: `test -f [^`]+`, then `true`\. The outcome and the next step come in your session when they finish\.$/.test(x)));
  const summary = t.posts.at(-1)!;
  assert.match(summary, /\*\*✅ Fixes complete — order-cancellation\*\* · #1 fixed, checks passed · 1 lap/);
  // The reproducing test the lap saw fail is re-run and must pass, then the project's checks.
  assert.match(summary, /pb's checks passed: `test -f [^`]+`, `true`/);
  assert.ok(t.selectTitles.includes("Fixes for order-cancellation are done: #1 fixed, checks passed. Review them now?"));
  assert.equal(t.stat.editorText, "/pb:review order-cancellation");
  // The ways on, as commands to type: a delta review or a full one; nothing is open, so no other lap.
  assert.match(summary, /- `\/pb:review` — checks only the fixes[\s\S]*- `\/pb:review --full` — reviews the whole change again/);
  assert.doesNotMatch(summary, /\/pb:fix order-cancellation/);
});

test("review: the next step comes as commands to type — the fix with its ids, the same with a direction, and a full review", async () => {
  const t = setup({ verify: "true" });
  await written(t);
  t.agent.script = diligent;
  await t.run("build");
  t.reviewer.review = CHANGES;
  await t.run("review");
  const post = t.posts.at(-1)!;
  assert.match(post, /- `\/pb:fix order-cancellation 1 2` — fixes them in a fresh fenced session/);
  assert.match(post, /- `\/pb:fix order-cancellation 1 2 keep the public API unchanged` — the same, with your direction/);
  assert.match(post, /`\/pb:review --full` reviews everything again/);
  assert.doesNotMatch(post, /\{\w+\}/); // no placeholder left unfilled
});

test("fix red proof: a reproducing command killed by pb's timeout earns no proof", async () => {
  const t = setup({ verify: "true", verifyTimeoutSec: 1 });
  process.chdir(t.repo);
  await t.callTool("pb_write_spec", { name: "order-cancellation", content: SPEC() });
  pausedWithFindings(t, "order-cancellation", [{ priority: "P2", file: "src/order.ts", line: 12, title: "the guard is missing" }]);
  let said = "";
  t.agent.script = async (text, tool) => {
    if (!text.startsWith("[pb:fix")) return;
    said = String((await tool("pb_fix_red", { finding: 1, command: "sleep 10" })).content?.[0]?.text ?? "");
    await tool("pb_fix_done", { fixed: [], skipped: [], open: [1], tests: "the reproducing command timed out" });
  };
  await t.run("fix");
  assert.match(said, /hit pb's timeout, so it proves nothing for finding 1[\s\S]*killed for hanging is not a failing test/);
  assert.equal(t.events("order-cancellation").some((e: any) => e.type === "red" && e.ok === true), false);
});

test("fix: a fixed finding needs a test seen failing first, or a stated reason no test can show it", async () => {
  const t = setup({ verify: "true" });
  process.chdir(t.repo);
  await t.callTool("pb_write_spec", { name: "order-cancellation", content: SPEC() });
  pausedWithFindings(t, "order-cancellation", [
    { priority: "P2", file: "src/order.ts", line: 12, title: "the guard is missing" },
    { priority: "P2", file: "README.md", line: 3, title: "the doc names the old flag" },
  ]);
  const said: string[] = [];
  t.agent.script = async (text, tool) => {
    if (!text.startsWith("[pb:fix")) return;
    said.push((await tool("pb_fix_done", { fixed: [1, 2], skipped: [], tests: "ok" })).error ?? "recorded");
    // A test that passes before the fix proves nothing: refused, and it clears nothing it never set.
    said.push(String((await tool("pb_fix_red", { finding: 1, command: "true" })).content?.[0]?.text ?? ""));
    said.push((await tool("pb_fix_red", { finding: 9, command: "false" })).error ?? "recorded");
    await provedFixed(tool, [1]);
    said.push((await tool("pb_fix_done", { fixed: [1, 2], skipped: [], tests: "ok" })).error ?? "recorded");
    said.push((await tool("pb_fix_done", { fixed: [1, 2], skipped: [], untested: [{ finding: 2, why: "a doc line: no test can show it" }], tests: "ok" })).error ?? "recorded");
  };
  await t.run("fix");
  assert.match(said[0], /Not recorded: 1, 2 are reported fixed with no test seen failing first[\s\S]*call pb_fix_red, or list it in untested/);
  assert.match(said[1], /`true` passes before the fix, so it doesn't catch finding 1/);
  assert.match(said[2], /9 is not one of the findings shown for this lap/);
  assert.match(said[3], /Not recorded: 2 is reported fixed with no test seen failing first/);
  assert.equal(said[4], "recorded");
  const fix = t.events("order-cancellation").filter((e: any) => e.type === "fix").at(-1);
  assert.deepEqual(fix.fixedIds, [1, 2]);
  assert.equal(fix.reds.length, 1);
  assert.deepEqual(fix.untested, [{ finding: 2, why: "a doc line: no test can show it" }]);
  const { fixSeedPrompt } = await import("../extensions/pb/prompts.ts");
  assert.match(fixSeedPrompt("x", []), /first write a test that reproduces it and call pb_fix_red with the finding's number/);
  assert.doesNotMatch(fixSeedPrompt("x", []), /affected task's Test: line/, "the task's own command passed at build: it is not what fails first");
});

test("fix: a finding is a class — the lap looks for the same defect across the change, named by its base commit", async () => {
  const { fixSeedPrompt } = await import("../extensions/pb/prompts.ts");
  const seed = fixSeedPrompt("x", [], "", { base: "0123456789abcdef0123" });
  assert.match(seed, /A finding is a class, not a line: before fixing one, look for the same defect elsewhere in the change \(`git diff 0123456789ab` plus untracked files\) and fix every instance there too, naming each in your reply; an instance outside the change is reported, not fixed\./);
  assert.match(seed, /A rule you write in a doc must match what the code does: check it against the code and its tests\./);
});

test("fix: two findings sharing a title stay two — a report is read by number", async () => {
  const t = setup({ verify: "true" });
  process.chdir(t.repo);
  await t.callTool("pb_write_spec", { name: "order-cancellation", content: SPEC() });
  pausedWithFindings(t, "order-cancellation", [
    { priority: "P2", file: "src/a.ts", line: 3, title: "the same words" },
    { priority: "P2", file: "src/b.ts", line: 9, title: "the same words" },
  ]);
  let laps = 0;
  t.agent.script = async (text, tool) => {
    if (!text.startsWith("[pb:fix")) return;
    laps++;
    if (laps > 1) return; // the second lap stays silent: what is left open is the point
    await provedFixed(tool, [1]);
    await tool("pb_fix_done", { fixed: [1], skipped: [], tests: "ok" });
  };
  await t.run("fix");
  assert.equal(laps, 2, "finding 2 was not fixed, so a second lap opened for it");
  assert.match(t.posts.at(-1)!, /fixed #1 the same words/);
  assert.doesNotMatch(t.posts.at(-1)!, /fixed #1 the same words, #2/);
});

test("fix: each lap is an undo point — /pb:undo restores its files and the spec, not the task list", async () => {
  const t = setup({ verify: "true" });
  process.chdir(t.repo);
  await t.callTool("pb_write_spec", { name: "order-cancellation", content: SPEC() });
  pausedWithFindings(t, "order-cancellation", [{ priority: "P2", file: "src/order.ts", line: 12, title: "name the constant" }]);
  const file = path.join(t.repo, "fixed-by-lap.txt");
  const specFile = path.join(t.repo, ".pi/pb/specs/order-cancellation/spec.md");
  const specBefore = fs.readFileSync(specFile, "utf8");
  t.agent.script = async (text, tool) => {
    if (!text.startsWith("[pb:fix")) return;
    await provedFixed(tool, [1]);
    fs.writeFileSync(file, "the lap's edit");
    await tool("pb_update_spec", { section: "Decisions", mode: "append", content: "- The constant is named, because the review asked." });
    await tool("pb_fix_done", { fixed: [1], skipped: [], tests: "ok" });
  };
  t.selects.push("Later");
  await t.run("fix");
  const row = JSON.parse(t.read(".pi/pb/specs/order-cancellation/checkpoints.json")).find((c: any) => c.id === "fix1");
  assert.ok(row, "a row before the lap");
  assert.equal(row.kind, "fix");
  assert.equal(row.spec, specBefore);
  assert.ok(fs.existsSync(file));
  await t.run("undo", "fix1");
  assert.ok(!fs.existsSync(file), "the lap's file change is gone");
  assert.equal(fs.readFileSync(specFile, "utf8"), specBefore, "the spec lines the lap wrote are gone too");
  assert.doesNotMatch(t.posts.at(-1)!, /Tasks back to todo/, "a fix lap's row is not a build task");
  assert.equal(t.stat.editorText, "", "Later leaves nothing in the editor");
});

test("fix lap: the report is picked by event order, not the clock", async () => {
  const { lapReport } = await import("../extensions/pb/fix.ts");
  const prior = { at: "2026-01-01 10:00:01", type: "fix", fixed: ["first"], skipped: [], fixedIds: [1], skippedIds: [], tests: "ok" };
  const start = { at: "2026-01-01 10:00:01", type: "fix-start", findings: ["second"] };
  const events = [prior, start];
  const from = events.length; // the log position right after this lap's fix-start marker
  assert.equal(lapReport(events, from), undefined); // the prior report shares the second; it is not this lap's
  const report = { at: "2026-01-01 10:00:02", type: "fix", fixed: ["second"], skipped: ["third"], fixedIds: [1], skippedIds: [2], reds: ["npm test -- second"], tests: "npm test" };
  // Findings by the number the brief showed them as: two findings sharing a title stay two.
  assert.deepEqual(lapReport([...events, report], from), { fixed: [1], skipped: [2], open: [], reds: ["npm test -- second"], tests: "npm test" });
  assert.deepEqual(lapReport([...events, { ...report, fixedIds: [], skippedIds: [], openIds: [1, 2] }], from)?.open, [1, 2]);
  assert.equal(lapReport([...events, { at: "2026-01-01 10:00:03", type: "fix" }], from), undefined); // a fix event without a fixed list is not a report
});

test("fix: a silent lap is not read as the prior lap's report, whatever the clock says", async () => {
  const t = setup();
  process.chdir(t.repo);
  await t.callTool("pb_write_spec", { name: "order-cancellation", content: SPEC() });
  pausedWithFindings(t, "order-cancellation", [
    { priority: "P2", file: "src/order.ts", line: 30, title: "first" },
    { priority: "P2", file: "src/order.ts", line: 12, title: "second" },
  ]);
  const { Store } = await import("../extensions/pb/store.ts");
  const event = Store.prototype.event;
  // Every fix report is stamped far in the future: the lap must attribute by event order, not by
  // comparing clock strings, or the prior lap's report stands in for this lap's silence.
  Store.prototype.event = function (this: InstanceType<typeof Store>, name: string, e: Record<string, unknown>) {
    return event.call(this, name, e.type === "fix" ? { ...e, at: "2099-01-01 00:00:00" } : e);
  };
  let laps = 0;
  try {
    t.agent.script = async (text, tool) => {
      if (!text.startsWith("[pb:fix")) return;
      laps++;
      if (laps === 1) await provedFixed(tool, [1]).then(() => tool("pb_fix_done", { fixed: [1], skipped: [], tests: "ok" })); // fixes "first"; later laps never report
    };
    await t.run("fix");
  } finally {
    Store.prototype.event = event;
  }
  assert.equal(laps, 2); // the silent lap stops the loop instead of consuming laps 2 and 3 on a stale report
  assert.equal([...t.names.values()].filter((n) => n.startsWith("fix: order-cancellation · lap ")).length, 2);
  assert.match(t.posts.at(-1)!, /no report after 2 nudges/);
});

test("fix: skipped findings never start a lap and reach the escalation", async () => {
  const t = setup();
  process.chdir(t.repo);
  await t.callTool("pb_write_spec", { name: "order-cancellation", content: SPEC() });
  const session = t.runtime().ctx.sessionManager.getSessionFile();
  fs.writeFileSync(
    path.join(t.repo, ".pi/pb/specs/order-cancellation/progress.json"),
    JSON.stringify({
      spec: "order-cancellation",
      phase: "paused",
      session,
      tasks: [],
      review: { at: "2026-10-01 10:00:00", verdict: "changes", findings: [{ priority: "P2", file: "a", title: "first" }, { priority: "P2", file: "b", title: "second" }] },
      updatedAt: "2026-10-01 10:00:00",
    }),
  );
  t.agent.script = async (text, tool) => {
    if (text.startsWith("[pb:fix")) await provedFixed(tool, [1]).then(() => tool("pb_fix_done", { fixed: [1], skipped: [2], tests: "ok" }));
  };
  await t.run("fix");
  assert.equal([...t.names.values()].filter((n) => n.startsWith("fix: order-cancellation · lap ")).length, 1);
  assert.match(t.posts.at(-1)!, /second/);
  assert.match(t.posts.at(-1)!, /spec revision/);
});

test("fix arguments: leading numbers pick findings, the rest is the human's direction", async () => {
  const { parseFixRequest } = await import("../extensions/pb/fix.ts");
  const open = [
    { priority: "P2", title: "name the constant" },
    { priority: "P2", title: "say why the guard exists" },
    { priority: "P2", title: "read the catalogue as one snapshot" },
  ] as Finding[];
  const [first, second, third] = open;
  assert.deepEqual(parseFixRequest(" 1 2 3", open), { picked: open });
  assert.deepEqual(parseFixRequest(" 3 1 use REPEATABLE READ for 3", open), { picked: [third, first], direction: "use REPEATABLE READ for 3" });
  assert.deepEqual(parseFixRequest(" 2, 3: keep the rule in Java\nand bound the read", open), { picked: [second, third], direction: "keep the rule in Java\nand bound the read" });
  assert.deepEqual(parseFixRequest(" 2 -- 4 hops is the bound", open), { picked: [second], direction: "4 hops is the bound" }); // a separator lets a direction start with a number
  assert.deepEqual(parseFixRequest(" 2 2", open), { picked: [second] });
  assert.deepEqual(parseFixRequest(" 2 99 7 do it", open), { misses: ["99", "7"] }); // a wrong number is refused, never read as text
  assert.deepEqual(parseFixRequest("", open), { picked: open });
  assert.deepEqual(parseFixRequest(" constant guard", open), { picked: [first, second] }); // every word names one finding: a selection
  assert.deepEqual(parseFixRequest(" keep the guard minimal", open), { picked: open, direction: "keep the guard minimal" }); // not every word does: a direction for all
});

test("fix: a direction after the ids reaches every lap's brief, binding, with the review's numbers mapped", async () => {
  const t = setup();
  process.chdir(t.repo);
  await t.callTool("pb_write_spec", { name: "order-cancellation", content: SPEC() });
  pausedWithFindings(t, "order-cancellation", [
    { priority: "P2", file: "src/a.ts", line: 1, title: "name the constant" },
    { priority: "P2", file: "src/b.ts", line: 2, title: "say why the guard exists" },
    { priority: "P2", file: "src/c.ts", line: 3, title: "read the catalogue as one snapshot" },
  ]);
  const seeds: string[] = [];
  t.agent.script = async (text, tool) => {
    if (!text.startsWith("[pb:fix")) return;
    seeds.push(text);
    await provedFixed(tool, [1]).then(() => tool("pb_fix_done", { fixed: [1], skipped: [], tests: "ok" })); // one finding per lap
  };
  await t.run("fix", "order-cancellation 2 3 for 3 use one REPEATABLE READ transaction\nkeyed by what the snapshot reported");
  assert.equal(seeds.length, 2);
  const [lap1, lap2] = seeds;
  assert.doesNotMatch(lap1!, /name the constant/); // only the picked findings
  assert.match(lap1!, /1\. \[P2\] src\/b\.ts:2 — say why the guard exists[\s\S]*2\. \[P2\] src\/c\.ts:3 — read the catalogue as one snapshot/);
  assert.match(lap1!, /Direction from the human for these fixes\. It binds: where it differs from a finding's Fix, follow it; a finding it does not mention takes its Fix as written\./);
  assert.match(lap1!, /never substitute an approach of your own/);
  assert.match(lap1!, /Record each choice the direction makes in the spec's Decisions with pb_update_spec/);
  assert.match(lap1!, /counts findings as the review numbered them: review #2 is 1 above, review #3 is 2 above\./);
  assert.match(lap1!, /--- direction ---\nfor 3 use one REPEATABLE READ transaction\nkeyed by what the snapshot reported\n--- end of direction ---/);
  // The second lap fixes what the first left open, under the same direction, renumbered for its own brief.
  assert.match(lap2!, /1\. \[P2\] src\/c\.ts:3 — read the catalogue as one snapshot/);
  assert.match(lap2!, /review #3 is 1 above\./);
  assert.match(lap2!, /--- direction ---\nfor 3 use one REPEATABLE READ transaction/);
  const starts = t.events("order-cancellation").filter((e: any) => e.type === "fix-start");
  assert.equal(starts.length, 2);
  for (const s of starts) assert.equal(s.direction, "for 3 use one REPEATABLE READ transaction\nkeyed by what the snapshot reported");
});

test("fix: without a direction the brief carries none", async () => {
  const t = setup();
  process.chdir(t.repo);
  await t.callTool("pb_write_spec", { name: "order-cancellation", content: SPEC() });
  pausedWithFindings(t, "order-cancellation", [{ priority: "P2", file: "src/order.ts", line: 30, title: "name the constant" }]);
  await t.run("fix", "1");
  const seed = t.instructions.find((x) => x.startsWith("[pb:fix"))!;
  assert.match(seed, /name the constant/);
  assert.doesNotMatch(seed, /Direction from the human|--- direction ---/);
  assert.equal(t.events("order-cancellation").find((e: any) => e.type === "fix-start")!.direction, undefined);
});

test("fix: an over-long direction is refused before any session opens", async () => {
  const t = setup();
  process.chdir(t.repo);
  await t.callTool("pb_write_spec", { name: "order-cancellation", content: SPEC() });
  pausedWithFindings(t, "order-cancellation", [{ priority: "P2", file: "src/order.ts", line: 30, title: "name the constant" }]);
  const { MAX_FIX_DIRECTION_CHARS } = await import("../extensions/pb/fix.ts");
  const before = [...t.names.values()].length;
  await t.run("fix", `1 ${"x".repeat(MAX_FIX_DIRECTION_CHARS + 1)}`);
  assert.match(t.notes.at(-1)!, new RegExp(`a fix run takes at most ${MAX_FIX_DIRECTION_CHARS}`));
  assert.equal([...t.names.values()].length, before); // no session opened
});

test("fix: unknown finding ids are refused, not guessed", async () => {
  const t = setup();
  process.chdir(t.repo);
  await t.callTool("pb_write_spec", { name: "order-cancellation", content: SPEC() });
  const session = t.runtime().ctx.sessionManager.getSessionFile();
  fs.writeFileSync(
    path.join(t.repo, ".pi/pb/specs/order-cancellation/progress.json"),
    JSON.stringify({
      spec: "order-cancellation",
      phase: "paused",
      session,
      tasks: [],
      review: { at: "2026-10-01 10:00:00", verdict: "changes", findings: [{ priority: "P2", file: "src/order.ts", line: 30, title: "name the constant" }] },
      updatedAt: "2026-10-01 10:00:00",
    }),
  );
  const before = [...t.names.values()].length;
  await t.run("fix", "99");
  assert.match(t.notes.at(-1)!, /no such finding/i);
  assert.match(t.notes.at(-1)!, /1\. name the constant/); // lists what's actually open
  assert.equal([...t.names.values()].length, before); // no session opened
});

test("fix: a lap opens a fenced session seeded with the findings", async () => {
  const t = setup();
  process.chdir(t.repo);
  await t.callTool("pb_write_spec", { name: "order-cancellation", content: SPEC() });
  const session = t.runtime().ctx.sessionManager.getSessionFile();
  fs.writeFileSync(
    path.join(t.repo, ".pi/pb/specs/order-cancellation/progress.json"),
    JSON.stringify({
      spec: "order-cancellation",
      phase: "paused",
      session,
      tasks: [],
      review: { at: "2026-10-01 10:00:00", verdict: "changes", findings: [{ priority: "P2", file: "src/order.ts", line: 30, title: "name the constant" }] },
      updatedAt: "2026-10-01 10:00:00",
    }),
  );
  await t.run("fix", "name the constant");
  assert.ok([...t.names.values()].includes("fix: order-cancellation · lap 1"));
  const seed = t.instructions.find((x) => x.startsWith("[pb:fix"))!;
  assert.match(seed, /Fix exactly the review findings below/);
  assert.match(seed, /name the constant/);
  assert.match(seed, /Do not commit or archive, and write nothing else under \.pi\//);
  assert.match(seed, /Before reporting, re-read your diff and fix what it shows: duplicated or dead code/);
  assert.match(seed, /Edit structured files .*exact literal replacement or line-based edits, never a backtracking regex/);
  assert.match(seed, /call pb_fix_done/);
});

test("fix: the report lands only in its own session, once", async () => {
  const t = setup();
  process.chdir(t.repo);
  const r = await t.callTool("pb_fix_done", { fixed: [1], skipped: [], tests: "none" });
  assert.match(r.error!, /not a pb fixes session/);
  await t.callTool("pb_write_spec", { name: "order-cancellation", content: SPEC() });
  const session = t.runtime().ctx.sessionManager.getSessionFile();
  fs.writeFileSync(
    path.join(t.repo, ".pi/pb/specs/order-cancellation/progress.json"),
    JSON.stringify({
      spec: "order-cancellation",
      phase: "paused",
      session,
      tasks: [],
      review: { at: "2026-10-01 10:00:00", verdict: "changes", findings: [{ priority: "P2", file: "src/order.ts", line: 30, title: "name the constant" }] },
      updatedAt: "2026-10-01 10:00:00",
    }),
  );
  t.agent.script = async (text, tool) => {
    if (text.startsWith("[pb:fix")) await provedFixed(tool, [1]).then(() => tool("pb_fix_done", { fixed: [1], skipped: [], tests: "`true` passes" }));
  };
  await t.run("fix");
  assert.equal(t.events("order-cancellation").filter((e: { type: string }) => e.type === "fix").length, 1); // the lap's single report landed, once
  const again = await t.callTool("pb_fix_done", { fixed: [], skipped: [], tests: "none" });
  assert.match(again.error!, /not a pb fixes session/); // single use: no double counting
});

test("fix: with no open findings there is nothing to open", async () => {
  const t = setup();
  process.chdir(t.repo);
  await t.callTool("pb_write_spec", { name: "order-cancellation", content: SPEC() });
  await t.run("fix");
  assert.match(t.notes.at(-1)!, /no open review findings/);
});

test("review: a pass verdict mid-build keeps the phase and says tasks remain", async () => {
  const t = setup({ verify: "true" });
  process.chdir(t.repo);
  await t.callTool("pb_write_spec", { name: "order-cancellation", content: SPEC() });
  const session = t.runtime().ctx.sessionManager.getSessionFile();
  fs.writeFileSync(
    path.join(t.repo, ".pi/pb/specs/order-cancellation/progress.json"),
    JSON.stringify({
      spec: "order-cancellation",
      phase: "building",
      session,
      tasks: [
        { id: "T1", title: "first file", status: "done", attempts: 1 },
        { id: "T2", title: "second file", status: "todo", attempts: 0 },
      ],
      current: "T2",
      updatedAt: "2026-10-01 10:00:00",
    }),
  );
  fs.writeFileSync(path.join(t.repo, "T1.txt"), "x"); // what a done T1 made: pb re-runs its Test: before the review
  await t.run("review");
  const p = t.progress("order-cancellation");
  assert.equal(p.phase, "building"); // a pass must not strand the build as reviewed
  assert.equal(p.review?.verdict, "pass"); // the follow-up delta baseline is still kept
  assert.match(t.posts.at(-1)!, /still to build/);
  assert.match(t.posts.at(-1)!, /\*\*Next:\*\* `\/pb:build` continues the build; T2 still to do/);
  // A manual review while building uses the same acceptance checklist as the final one.
  assert.match(t.posts.at(-1)!, /\*\*Acceptance\*\* — 2\/2 met/);
  assert.equal(p.review?.acceptance?.length, 2);
});

test("review: an explicit spec name wins over this session's spec", async () => {
  const t = setup({ verify: "true" });
  process.chdir(t.repo);
  const { Store } = await import("../extensions/pb/store.ts");
  new Store(t.repo).markAsked("standards");
  await t.callTool("pb_write_spec", { name: "order-cancellation", content: SPEC() });
  const session = t.runtime().ctx.sessionManager.getSessionFile();
  fs.writeFileSync(
    path.join(t.repo, ".pi/pb/specs/order-cancellation/progress.json"),
    JSON.stringify({ spec: "order-cancellation", phase: "paused", session, tasks: [], updatedAt: "2026-10-01 10:00:00" }),
  );
  await t.callTool("pb_write_spec", { name: "beta-flag", content: SPEC() });
  await t.run("review", "beta-flag");
  assert.ok([...t.names.values()].includes("review: beta-flag · spec"));
  assert.ok(![...t.names.values()].some((n) => n === "review: order-cancellation · spec"));
  assert.match(t.posts.at(-1)!, /Review — beta-flag/);
});

test('review: "done" outside a review session is refused instead of reviewed', async () => {
  const t = setup();
  process.chdir(t.repo);
  await t.run("review", "done");
  assert.match(t.notes.at(-1)!, /only works inside a review session/);
  assert.equal(t.instructions.length, 0);
});

test("review: a spec building in another session confirms before snapshotting", async () => {
  const t = setup({ verify: "true" });
  process.chdir(t.repo);
  const { Store } = await import("../extensions/pb/store.ts");
  new Store(t.repo).markAsked("reviewer-model");
  await t.callTool("pb_write_spec", { name: "other-feature", content: SPEC() });
  fs.writeFileSync(
    path.join(t.repo, ".pi/pb/specs/other-feature/progress.json"),
    JSON.stringify({
      spec: "other-feature",
      phase: "building",
      session: "/elsewhere/other.jsonl",
      tasks: [{ id: "T1", title: "first file", status: "doing", attempts: 1 }],
      current: "T1",
      updatedAt: "2020-01-01 00:00:00",
    }),
  );
  t.selects.push("No, stop here");
  await t.run("review", "other-feature");
  assert.ok(t.selectTitles.some((x) => /building in another session/.test(x)));
  assert.equal(t.instructions.length, 0); // returned before snapshot, check and passes
});

test("review: a missing replay file warns without clearing the flag", async () => {
  const t = setup({ verify: "true" });
  process.chdir(t.repo);
  await t.callTool("pb_write_spec", { name: "order-cancellation", content: SPEC() });
  const session = t.runtime().ctx.sessionManager.getSessionFile();
  fs.writeFileSync(
    path.join(t.repo, ".pi/pb/specs/order-cancellation/progress.json"),
    JSON.stringify({ spec: "order-cancellation", phase: "paused", session, tasks: [], reviewUnshown: true, updatedAt: "2026-10-01 10:00:00" }),
  );
  await t.run("review");
  assert.match(t.notes.at(-1)!, /was the spec archived/);
  assert.equal(t.progress("order-cancellation").reviewUnshown, true); // kept: the replay can retry
});

test("review: with several built specs the picker chooses", async () => {
  const t = setup({ verify: "true" });
  process.chdir(t.repo);
  await t.callTool("pb_write_spec", { name: "order-cancellation", content: SPEC() });
  await t.callTool("pb_write_spec", { name: "beta-flag", content: SPEC() });
  for (const n of ["order-cancellation", "beta-flag"]) {
    fs.writeFileSync(
      path.join(t.repo, `.pi/pb/specs/${n}/progress.json`),
      JSON.stringify({ spec: n, phase: "built", session: "/elsewhere/other.jsonl", tasks: [], updatedAt: "2026-10-01 10:00:00" }),
    );
  }
  await t.run("review");
  assert.ok(t.selectTitles.some((x) => x === "Review what?"));
  assert.ok([...t.names.values()].includes("review: beta-flag · spec")); // pool[0]: sorted, default-picked
});

test("review: security auto skips the adversarial pass on calm ground", async () => {
  const t = setup({ verify: "true", reviewer: { security: "auto" } });
  await written(t);
  t.agent.script = diligent;
  await t.run("build");
  await t.run("review");
  assert.match(t.posts.at(-1)!, /\*\*✅ Review — order-cancellation\*\* · PASS/);
  assert.doesNotMatch(t.posts.at(-1)!, /adversarial/);
});

test("review: a follow-up checks the fixes — its brief says so, and it attacks only a fix on sensitive ground", async () => {
  const t = setup({ verify: "true", reviewer: { security: "auto" } });
  await written(t, SPEC().replace("## Goal\nCancel orders.", "## Goal\nCancel orders.\n\n## Threats and abuse\n- Another user's order cannot be cancelled."));
  t.agent.script = diligent;
  await t.run("build");
  t.reviewer.review = CHANGES;
  await t.run("review");
  assert.match(t.posts.at(-1)!, /with an adversarial pass/); // the spec's Threats: the first review attacks the change

  fs.writeFileSync(path.join(t.repo, "T1.txt"), "fixed");
  t.reviewer.review = [];
  await t.run("review");
  assert.match(briefOf(t), /## This is a follow-up review\n\nThis review checks the fixes, nothing else\.[^\n]*Report no new P2 or P3 in code, docs or spec text the fixes left alone, and nothing outside the change[^\n]*A doc or spec line the fixes left describing what the code no longer does is a P3 with the corrected wording as its fix, unless it is in the spec's Goal, Contracts or Acceptance/);
  assert.match(t.posts.at(-1)!, /\(follow-up\)\*\* · PASS/);
  assert.doesNotMatch(t.posts.at(-1)!, /adversarial/); // a calm fix: the Threats were attacked last time

  // Prose and tests that talk about sensitive things are not sensitive code: nothing new to attack.
  fs.writeFileSync(path.join(t.repo, "NOTES.md"), "The cancel route checks the session token and the user's role.");
  fs.mkdirSync(path.join(t.repo, "test"), { recursive: true });
  fs.writeFileSync(path.join(t.repo, "test", "auth.test.ts"), "// a session token from another user is refused");
  await t.run("review");
  assert.match(t.posts.at(-1)!, /\(follow-up\)\*\* · PASS/);
  assert.doesNotMatch(t.posts.at(-1)!, /adversarial/);

  fs.writeFileSync(path.join(t.repo, "T1.txt"), "check the session token before cancelling");
  await t.run("review");
  assert.match(t.posts.at(-1)!, /\(follow-up\)\*\* · PASS[^\n]*with an adversarial pass/); // a fix on sensitive ground is attacked again
});

test("review: security off never runs the adversarial pass", async () => {
  const t = setup({ verify: "true", reviewer: { security: "off" } });
  await written(t);
  t.agent.script = diligent;
  await t.run("build");
  await t.run("review");
  assert.match(t.posts.at(-1)!, /\*\*✅ Review — order-cancellation\*\* · PASS/);
  assert.doesNotMatch(t.posts.at(-1)!, /adversarial/);
});

test("review: by default the adversarial pass runs only on sensitive ground", async () => {
  const t = setup({ verify: "true" });
  await written(t);
  t.agent.script = diligent;
  await t.run("build");
  await t.run("review");
  assert.match(t.posts.at(-1)!, /\*\*✅ Review — order-cancellation\*\* · PASS/);
  assert.doesNotMatch(t.posts.at(-1)!, /adversarial/);
});

test("review: showing an archived spec's interrupted review says so instead of crashing", async () => {
  const t = setup({ verify: "true", mapOnArchive: false });
  await written(t);
  t.agent.script = diligent;
  await t.run("build");
  await t.run("archive");
  const home = t.runtime().ctx.sessionManager.getSessionFile();
  fs.writeFileSync(
    path.join(t.repo, ".pi/pb/review-run.json"),
    JSON.stringify({ id: "dead-run", cwd: t.repo, name: "order-cancellation", label: "order-cancellation", brief: "", followUp: false, passes: [], home, interrupted: { role: "review", session: "gone.jsonl" } }),
  );
  t.selects.push("Show what it had reported");
  await t.run("review");
  assert.match(t.notes.at(-1)!, /The review's file is gone \(was the spec archived\?\)/);
  assert.ok(!fs.existsSync(path.join(t.repo, ".pi/pb/review-run.json"))); // migrated, then cleared as dead
  const runs = path.join(t.repo, ".pi/pb/review-runs");
  assert.deepEqual(fs.existsSync(runs) ? fs.readdirSync(runs) : [], []);
});

test("review: starting a new review clears an abandoned run from this session", async () => {
  const t = setup({ verify: "true" });
  await written(t);
  t.agent.script = diligent;
  await t.run("build");
  process.chdir(t.repo);
  const { Store } = await import("../extensions/pb/store.ts");
  const store = new Store(t.repo);
  const home = t.runtime().ctx.sessionManager.getSessionFile();
  // A crash mid-review leaves a run with no interrupted marker: /pb:review can't offer it.
  store.saveReviewRun({ id: "crashed-run", cwd: t.repo, label: "crashed", brief: "", followUp: false, passes: [], home });
  await t.run("review");
  assert.equal(store.reviewRun("crashed-run"), undefined);
  assert.match(t.posts.at(-1)!, /Review — order-cancellation\*\* · PASS/);
});

test("review: pb runs the build's final checks and each finished task's Test: — a red one caps the verdict at UNVERIFIED", async () => {
  const t = setup({ verify: "true", lint: "test -d ." });
  await written(t);
  t.agent.script = diligent;
  await t.run("build");
  fs.rmSync(path.join(t.repo, "T2.txt")); // T2's own proof no longer holds
  await t.run("review"); // the stand-in reviewer reports nothing wrong and every criterion met
  const brief = briefOf(t);
  // The same checks as the build's final step, lint included, then each task's Test: as evidence to cite.
  assert.match(brief, /## The checks the harness ran\n\n`true` → PASS[\s\S]*`test -d \.` → PASS[\s\S]*T1's Test: `test -f T1\.txt` → PASS[\s\S]*T2's Test: `test -f T2\.txt` → FAIL/);
  assert.match(brief, /A passing run of a task's Test: command is evidence you can cite for an acceptance line/);
  const result = t.posts.at(-1)!;
  assert.match(result, /\*\*⚠ Review — order-cancellation\*\* · UNVERIFIED/, "the reviewers found nothing, but pb's own run is red");
  assert.match(result, /⚠ \*\*pb's check failed before the review\*\*: `test -f T2\.txt` — a review never passes over a red check\./);
  assert.match(result, /\*\*Next:\*\* make `test -f T2\.txt` pass \(or fix what keeps it from running\), then `\/pb:review` again\./);
  assert.equal(t.progress("order-cancellation").phase, "built", "not marked reviewed");
});

test("review: when the second look can't run, the findings are reported unconfirmed", async () => {
  const t = setup({ verify: "true" });
  await written(t);
  t.agent.script = diligent;
  await t.run("build");
  t.reviewer.review = CHANGES;
  process.env.MOCK_VERIFY = "crash"; // the verifier itself blows up
  try {
    await t.run("review");
  } finally {
    delete process.env.MOCK_VERIFY;
  }
  assert.match(t.posts.at(-1)!, /CHANGES NEEDED/); // the P1 stands: failure to verify never dismisses
  assert.match(t.posts.at(-1)!, /The second look at the blocking findings couldn't run \(verifier exploded\): they are reported unconfirmed\./);
});

test("review: a fresh review session with the spec first and the diff; you're brought back with the result", async () => {
  const t = setup({ verify: "true", reviewer: { security: "always" } });
  await written(t);
  t.agent.script = diligent;
  await t.run("build");
  const home = t.runtime().ctx.sessionManager.getSessionFile();
  await t.run("review");
  const brief = briefOf(t);
  assert.match(brief, /^\[pb:review\] You are an independent REVIEWER in a fresh session[\s\S]*read-only: don't edit or write files[\s\S]*--- brief ---\n\n# The spec \(\.pi\/pb\/specs\/order-cancellation\/spec\.md\)[\s\S]*## Acceptance checklist[\s\S]*## Changed files\n\n(T1\.txt\n)?[\s\S]*T2\.txt/);
  assert.match(brief, /## The checks the harness ran\n\n`true` → PASS/);
  // The reviewer has no shell: the change travels in the brief as a frozen diff, untracked files included.
  assert.match(brief, /## The diff\n\n[\s\S]*\+x/);
  assert.doesNotMatch(brief, /Run: git diff/);
  assert.match(brief, /The diff below is from that commit to the tree the review started on\. Read files with read\/grep\/find\/ls/);
  assert.ok([...t.names.values()].includes("review: order-cancellation · spec"));
  assert.ok(![...t.names.values()].some((n) => n.endsWith("· adversarial"))); // the abuse pass is a background process
  assert.equal(t.runtime().ctx.sessionManager.getSessionFile(), home); // back where you were
  assert.match(t.posts.at(-1)!, /Review — order-cancellation\*\* · PASS[\s\S]*Acceptance: all met\.[\s\S]*1\. \[P2\] src\/order\.ts:30 — name the constant\n\nP3 nits — left out of the suggested \/pb:fix: add their numbers to fix them too\n\n2\. \[P3\] src\/order\.ts:12 — consider a guard clause\n   Fix: return early[\s\S]*The review sessions: spec `pi --session build-session-\d+` · adversarial `pi --session [^`]+`/);
  assert.equal(t.progress("order-cancellation").phase, "reviewed");
  assert.equal(t.progress("order-cancellation").reviewUnshown, undefined);
  assert.match(t.read(".pi/pb/specs/order-cancellation/review.md"), /Review — order-cancellation\*\* · PASS/); // kept with the spec

  await t.run("review");
  assert.match(t.notes.at(-1)!, /Nothing changed since the last review \(pass\)/);
  t.reviewer.review = CHANGES;
  await t.run("review", "--full");
  assert.match(t.posts.at(-1)!, /CHANGES NEEDED/);
});

test("review: the review session is read-only; a pass you leave can be continued", async () => {
  const t = setup({ verify: "true", reviewer: { security: "always" } });
  await written(t);
  t.agent.script = diligent;
  await t.run("build");
  const home = t.runtime().ctx.sessionManager.getSessionFile();
  t.reviewer.script = true; // drive the review session by hand
  let blocked: string | undefined;
  t.agent.script = async (text, tool) => {
    if (text.startsWith("[pb:review]")) {
      assert.deepEqual(t.runtime().pi.getActiveTools(), ["read", "grep", "find", "ls", "pb_report_findings"]);
      blocked = (await tool("write", { path: "x.ts", content: "x" })).error;
      // You go elsewhere mid-pass (like /resume): the review can't take you back; its result waits in review.md.
      await t.runtime().ctx.switchSession(home);
      return;
    }
  };
  await t.run("review");
  assert.match(blocked!, /This is a review session: read-only/);
  assert.equal(t.runtime().ctx.sessionManager.getSessionFile(), home); // you went home by yourself
  const md = t.read(".pi/pb/specs/order-cancellation/review.md");
  assert.match(md, /UNVERIFIED[\s\S]*You left the review before it finished: this is what had been reported[\s\S]*`\/pb:review` continues it/);

  // /pb:review offers to continue: back into the review session, which carries on where it was; the
  // adversarial pass then runs in the background and its findings are merged.
  process.env.MOCK_ABUSE_FINDINGS = JSON.stringify([{ priority: "P2", file: "src/order.ts", line: 3, title: "cap the page size" }]);
  t.reviewer.script = false;
  try {
    await t.run("review");
  } finally {
    delete process.env.MOCK_ABUSE_FINDINGS;
  }
  const interrupted = t.selectTitles.findIndex((x) => /A review was interrupted/.test(x));
  assert.ok(interrupted >= 0, t.selectTitles.join("\n"));
  assert.notEqual(t.dialogTimeouts[interrupted], undefined, "the interrupted-review choice is bounded, not an unattended stall");
  assert.match(t.selectTitles.at(-1)!, /^The review of order-cancellation passed\. Commit it now\?/); // then, once it passed, the next step
  assert.ok(t.selectTitles.length - 1 > interrupted);
  assert.ok(t.instructions.some((i) => i.startsWith("[pb] You were interrupted. Carry on where you were")));
  assert.ok(!t.notes.some((n) => /This review was interrupted/.test(n))); // pb was continuing it: no hint needed
  assert.equal(t.runtime().ctx.sessionManager.getSessionFile(), home); // and back home at the end
  assert.match(t.posts.at(-1)!, /PASS · P0 0 · P1 0 · P2 2 · P3 1 · with an adversarial pass[\s\S]*Adversarial: cap the page size/);
  assert.equal(JSON.parse(t.read(".pi/pb/config.json")).maxAttempts, 2);
  const runs = path.join(t.repo, ".pi/pb/review-runs");
  assert.deepEqual(fs.existsSync(runs) ? fs.readdirSync(runs) : [], []); // finished: nothing left to continue
});

test("review: the review session is gated (reporting tool present, editing blocked)", async () => {
  const t = setup({ verify: "true", reviewer: { security: "always" } });
  await written(t);
  t.agent.script = diligent;
  await t.run("build");
  const gated: string[][] = [];
  const blocked: (string | undefined)[] = [];
  t.reviewer.script = true; // drive the review session by hand
  t.agent.script = async (text, tool) => {
    if (text.startsWith("[pb:review]")) {
      gated.push(t.runtime().pi.getActiveTools());
      blocked.push((await tool("write", { path: "x.ts", content: "x" })).error);
      // The allowlist itself is the guard: a tool that is not on it is blocked even when it is
      // neither edit nor write (a late-connecting MCP server's tool, say), not just left to
      // Pi's active-tool state.
      blocked.push((await tool("bash", { command: "echo hi" })).error);
      await tool("pb_report_findings", { findings: [], acceptance: acceptanceOf(text) });
      return;
    }
    return diligent(text, tool);
  };
  await t.run("review");
  // Without the reporting tool a pass degrades to unparseable prose and its findings are lost.
  // No shell either: the reviewer reads the frozen diff and the tree, so it cannot act on what it judges.
  assert.deepEqual(gated, [["read", "grep", "find", "ls", "pb_report_findings"]]);
  assert.match(blocked[0]!, /This is a review session: read-only/);
  assert.match(blocked[1]!, /This is a review session: read-only/);
});

test("review: reopening an interrupted review session, /pb:review continue picks it up there", async () => {
  const t = setup({ verify: "true", reviewer: { security: "always" } });
  await written(t);
  t.agent.script = diligent;
  await t.run("build");
  const home = t.runtime().ctx.sessionManager.getSessionFile();
  let reviewSession = "";
  t.reviewer.script = true;
  t.agent.script = async (text, tool) => {
    if (text.startsWith("[pb:review]")) {
      reviewSession = t.runtime().ctx.sessionManager.getSessionFile();
      await t.runtime().ctx.switchSession(home); // you leave mid-review
      return;
    }
    return diligent(text, tool);
  };
  await t.run("review");
  await t.runtime().ctx.switchSession(reviewSession); // later, /resume into it
  assert.match(t.notes.at(-1)!, /This review was interrupted: `\/pb:review continue` picks it up/);
  t.reviewer.script = false;
  await t.run("review", "continue");
  assert.equal(t.runtime().ctx.sessionManager.getSessionFile(), home);
  assert.match(t.posts.at(-1)!, /Review — order-cancellation\*\* · PASS[\s\S]*with an adversarial pass/);
});

test("review: an adversarial pass that fails is named, and the result is not recorded as complete", async () => {
  const t = setup({ verify: "true", reviewer: { security: "always" } });
  await written(t);
  t.agent.script = diligent;
  await t.run("build");
  process.env.MOCK_ABUSE = "crash";
  try {
    await t.run("review");
  } finally {
    delete process.env.MOCK_ABUSE;
  }
  const post = t.posts.at(-1)!;
  assert.match(post, /⚠ The adversarial pass failed \(abuse pass exploded\): its findings are missing, so this result is incomplete\. Run `\/pb:review` again\./);
  assert.doesNotMatch(post, /with an adversarial pass/);
  // Nothing blocking was found, but a pass is missing: that is not a PASS, and the next step is not a commit.
  assert.match(post, /Review — order-cancellation\*\* · INCOMPLETE/);
  assert.doesNotMatch(post, /· PASS|\/pb:commit/);
  assert.match(post, /\*\*Next:\*\* `\/pb:review` again: the adversarial pass didn't finish, so this result is incomplete, and nothing above is recorded for `\/pb:fix` yet\./);
  assert.match(post, /\*\*What now\*\* — a reviewer's pass didn't finish/);
  assert.ok(!t.progress("order-cancellation").review); // incomplete: nothing recorded as reviewed

  await t.run("review"); // the next one completes
  assert.match(t.posts.at(-1)!, /PASS · [\s\S]*with an adversarial pass/);
  assert.ok(t.progress("order-cancellation").review);
});

test("review: P2 findings over a failed adversarial pass are not a PASS to commit, and their ids are not offered", async () => {
  const t = setup({ verify: "true", reviewer: { security: "always" } });
  await written(t);
  t.agent.script = diligent;
  await t.run("build");
  t.reviewer.review = [{ priority: "P2", file: "src/order.ts", line: 12, title: "the row key changes on every read", fix: "key by the id" }];
  process.env.MOCK_ABUSE = "crash";
  try {
    await t.run("review");
  } finally {
    delete process.env.MOCK_ABUSE;
  }
  const post = t.posts.at(-1)!;
  assert.match(post, /Review — order-cancellation\*\* · INCOMPLETE · P0 0 · P1 0 · P2 1/);
  assert.doesNotMatch(post, /\/pb:commit|\/pb:fix order-cancellation 1/);
  assert.match(post, /\n1\. \[P2\] src\/order\.ts:12 — the row key changes on every read/); // still shown, numbered
  assert.notEqual(t.progress("order-cancellation").phase, "reviewed");
});

test("review: an incomplete review does not offer /pb:fix ids it never recorded", async () => {
  const t = setup({ verify: "true", reviewer: { security: "always" } });
  await written(t);
  t.agent.script = diligent;
  await t.run("build");
  t.reviewer.review = [{ priority: "P1", file: "src/order.ts", line: 12, title: "the check is skipped", fix: "run it" }];
  process.env.MOCK_ABUSE = "crash";
  try {
    await t.run("review");
  } finally {
    delete process.env.MOCK_ABUSE;
  }
  const post = t.posts.at(-1)!;
  assert.match(post, /incomplete/);
  assert.doesNotMatch(post, /`\/pb:fix` \d/); // the displayed numbers resolve against the OLD (or no) recorded list
  assert.match(post, /this result is incomplete, and nothing above is recorded for `\/pb:fix` yet/);
  assert.ok(!t.progress("order-cancellation").review);
  await t.run("fix", "1"); // the human tries the number anyway: there is genuinely nothing to fix
  assert.match(t.notes.at(-1)!, /no open review findings/);
});

test("review: the adversarial pass runs in the background and its findings are merged", async () => {
  const t = setup({ verify: "true", reviewer: { security: "always" } });
  await written(t);
  t.agent.script = diligent;
  await t.run("build");
  const argsOut = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "pb-args-")), "args.txt");
  process.env.MOCK_ABUSE_FINDINGS = JSON.stringify([{ priority: "P2", file: "src/order.ts", line: 3, title: "a forged owner cancels" }]);
  process.env.MOCK_ABUSE_ARGS_OUT = argsOut;
  try {
    await t.run("review");
  } finally {
    delete process.env.MOCK_ABUSE_FINDINGS;
    delete process.env.MOCK_ABUSE_ARGS_OUT;
  }
  assert.ok(!t.selectTitles.some((x) => /adversarial pass/.test(x)), "the pass is not asked for: it just runs");
  assert.ok(![...t.names.values()].some((n) => n.endsWith("· adversarial"))); // no session of its own
  // Read-only like the reviewer, and named its reporting tool: --tools is the whole selection,
  // extension tools included, so an unnamed tool is never declared to the model. The user's MCP
  // servers stay out too: they would be spawned (and their tools kept) inside the pass otherwise.
  const argv = fs.readFileSync(argsOut, "utf8").split("\n");
  assert.equal(argv[argv.indexOf("--tools") + 1], "read,grep,find,ls,report_findings");
  assert.ok(!argv.includes("bash"));
  assert.ok(argv.includes("--no-mcp"));
  assert.match(t.posts.at(-1)!, /with an adversarial pass[\s\S]*Adversarial: a forged owner cancels/);
});

test("review: a pass with open P2 findings offers /pb:fix as optional, after the commit", async () => {
  const t = setup({ verify: "true" });
  await written(t);
  t.agent.script = diligent;
  await t.run("build");
  t.reviewer.review = [
    { priority: "P2", file: "src/order.ts", line: 30, title: "name the constant" },
    { priority: "P2", file: "src/order.ts", line: 12, title: "say why the guard exists" },
    { priority: "P3", file: "src/order.ts", line: 40, title: "a nit" },
  ];
  await t.run("review");
  const post = t.posts.at(-1)!;
  assert.match(post, /PASS · P0 0 · P1 0 · P2 2 · P3 1/);
  assert.match(
    post,
    /\*\*Next:\*\* `\/pb:commit order-cancellation` \(you see the files and the message first\), then `\/pb:archive order-cancellation`\. The verdict is PASS, so fixing the numbered findings is optional: `\/pb:fix order-cancellation 1 2` fixes them first if you want, then `\/pb:review` again\./,
  );
});

test("review: a pass with only a P3 nit offers it by its number, as a choice", async () => {
  const t = setup({ verify: "true" });
  await written(t);
  t.agent.script = diligent;
  await t.run("build");
  t.reviewer.review = [{ priority: "P3", file: "src/order.ts", line: 40, title: "a nit", fix: "inline it" }];
  await t.run("review");
  const post = t.posts.at(-1)!;
  assert.match(post, /\*\*Next:\*\* `\/pb:commit order-cancellation` \(you see the files and the message first\), then `\/pb:archive order-cancellation`\. The P3 nits are optional: `\/pb:fix order-cancellation 1` fixes them if you want, then `\/pb:review` again\.\n/);
  assert.match(post, /\n1\. \[P3\] src\/order\.ts:40 — a nit\n   Fix: inline it/);
  // A bare /pb:fix never spends a lap on a nit: it says how to name one.
  await t.run("fix", "order-cancellation");
  assert.match(t.notes.at(-1)!, /Only P3 nits are left for `order-cancellation`: name their numbers to fix them, e\.g\. `\/pb:fix order-cancellation 1`\.\n1\. a nit/);
});

test("review: an adversarial empty report with a long explanation is not a lost report", async () => {
  const t = setup({ verify: "true", reviewer: { security: "always" } });
  await written(t);
  t.agent.script = diligent;
  await t.run("build");
  t.reviewer.review = [{ priority: "P2", file: "src/order.ts", line: 30, title: "name the constant" }];
  process.env.MOCK_ABUSE_PROSE = `No attacks found: I tried forged owners, replayed requests and reordered calls. `.repeat(12);
  try {
    await t.run("review");
  } finally {
    delete process.env.MOCK_ABUSE_PROSE;
  }
  const post = t.posts.at(-1)!;
  assert.match(post, /with an adversarial pass/);
  assert.doesNotMatch(post, /adversarial pass[\s\S]*reported in prose only/);
  assert.doesNotMatch(post, /NO VERDICT/);
});

test("review: compaction resets to role, brief, findings and files read; stalls wrap up", async () => {
  const t = setup();
  process.chdir(t.repo);
  const { Store } = await import("../extensions/pb/store.ts");
  const store = new Store(t.repo);
  const session = t.runtime().ctx.sessionManager.getSessionFile();
  store.saveReviewSession(session, {
    role: "review",
    spec: "order-cancellation",
    run: "run-1",
    findings: [{ priority: "P2", title: "name it" }],
    acceptance: [{ criterion: "T1.1", status: "met", evidence: "src/order.ts:1" }],
  });
  store.saveReviewRun({ id: "run-1", cwd: t.repo, label: "order-cancellation", brief: "BRIEF", followUp: false, passes: [] });
  const prep = (reads: string[], tokens: number) => ({ firstKeptEntryId: "e1", tokensBefore: tokens, fileOps: { read: new Set(reads), edited: new Set(), written: new Set() } });
  const [r1] = (await t.fire("session_before_compact", { preparation: prep(["a.ts", "b.ts"], 50000), reason: "threshold" })) as any[];
  assert.match(
    r1.compaction.summary,
    /\[pb review state: order-cancellation\] This review session was compacted[\s\S]*Files read before this point[\s\S]*- a\.ts[\s\S]*--- acceptance so far ---[\s\S]*T1\.1: met — src\/order\.ts:1[\s\S]*--- brief ---[\s\S]*BRIEF[\s\S]*--- findings so far ---[\s\S]*name it/,
  );
  assert.doesNotMatch(r1.compaction.summary, /report findings with what you have/);
  // Same reads at the same size three more times: the fourth wraps up instead of circling.
  await t.fire("session_before_compact", { preparation: prep(["a.ts", "b.ts"], 50000), reason: "threshold" });
  await t.fire("session_before_compact", { preparation: prep(["a.ts", "b.ts"], 50000), reason: "threshold" });
  const [r4] = (await t.fire("session_before_compact", { preparation: prep(["a.ts", "b.ts"], 50000), reason: "threshold" })) as any[];
  assert.match(r4.compaction.summary, /report findings with what you have and stop/);
  // New reads reset the count.
  const [r5] = (await t.fire("session_before_compact", { preparation: prep(["a.ts", "b.ts", "c.ts"], 50000), reason: "threshold" })) as any[];
  assert.doesNotMatch(r5.compaction.summary, /report findings with what you have/);
});

test("review: findings reported between compactions count as progress, so writing is not mistaken for circling", async () => {
  const t = setup();
  process.chdir(t.repo);
  const { Store } = await import("../extensions/pb/store.ts");
  const store = new Store(t.repo);
  const session = t.runtime().ctx.sessionManager.getSessionFile();
  store.saveReviewRun({ id: "run-1", cwd: t.repo, label: "order-cancellation", brief: "BRIEF", followUp: false, passes: [] });
  // The files read and the size stay the same; the only thing moving is the findings list, which is
  // exactly what a review does once reading is done.
  const prep = { firstKeptEntryId: "e1", tokensBefore: 50000, fileOps: { read: new Set(["a.ts"]), edited: new Set(), written: new Set() } };
  let r: any;
  for (let i = 0; i < 4; i++) {
    store.saveReviewSession(session, {
      role: "review",
      spec: "order-cancellation",
      run: "run-1",
      findings: Array.from({ length: i + 1 }, (_, n) => ({ priority: "P2", title: `finding ${n}` })),
    });
    [r] = (await t.fire("session_before_compact", { preparation: prep, reason: "threshold" })) as any[];
  }
  assert.doesNotMatch(r.compaction.summary, /report findings with what you have/);
});

test("review: acceptance results reported between compactions count as progress", async () => {
  const t = setup();
  process.chdir(t.repo);
  const { Store } = await import("../extensions/pb/store.ts");
  const store = new Store(t.repo);
  const session = t.runtime().ctx.sessionManager.getSessionFile();
  store.saveReviewRun({ id: "run-1", cwd: t.repo, label: "order-cancellation", brief: "BRIEF", followUp: false, passes: [] });
  // Reads and size stay fixed; only the acceptance checklist advances, as it does once checking starts.
  const prep = { firstKeptEntryId: "e1", tokensBefore: 50000, fileOps: { read: new Set(["a.ts"]), edited: new Set(), written: new Set() } };
  let r: any;
  for (let i = 0; i < 4; i++) {
    store.saveReviewSession(session, {
      role: "review",
      spec: "order-cancellation",
      run: "run-1",
      findings: [],
      acceptance: Array.from({ length: i + 1 }, (_, n) => ({ criterion: `T1.${n + 1}`, status: "met", evidence: "checked" })),
    });
    [r] = (await t.fire("session_before_compact", { preparation: prep, reason: "threshold" })) as any[];
  }
  assert.doesNotMatch(r.compaction.summary, /report findings with what you have/);
});

test("review: a stall from an earlier run never marks a later review of the same spec", async () => {
  const t = setup({ verify: "true", reviewer: { security: "off" } });
  await written(t);
  t.agent.script = diligent;
  await t.run("build");
  // An earlier review of this spec wrapped up early; its event stays in the spec's history for good.
  fs.appendFileSync(
    path.join(t.repo, ".pi/pb/specs/order-cancellation/events.jsonl"),
    `${JSON.stringify({ at: "2026-01-01 00:00:00", type: "compact", thrash: true, run: "an-earlier-review-run" })}\n`,
  );
  await t.run("review");
  assert.match(t.posts.at(-1)!, /\*\*✅ Review — order-cancellation\*\* · PASS/);
  assert.doesNotMatch(t.posts.at(-1)!, /wrapped up early/);
});

test("review: a stall in this very run is still reported in its result", async () => {
  const t = setup({ verify: "true", reviewer: { security: "off" } });
  await written(t);
  t.agent.script = diligent;
  await t.run("build");
  const { Store } = await import("../extensions/pb/store.ts");
  t.reviewer.script = true; // drive the review session by hand
  t.agent.script = async (text, tool) => {
    if (text.startsWith("[pb:review]")) {
      const run = new Store(t.repo).reviewRunForSession(t.runtime().ctx.sessionManager.getSessionFile())!;
      assert.ok(run.id); // every run carries the id its compact events are stamped with
      fs.appendFileSync(
        path.join(t.repo, ".pi/pb/specs/order-cancellation/events.jsonl"),
        `${JSON.stringify({ at: "now", type: "compact", thrash: true, run: run.id })}\n`,
      );
      await tool("pb_report_findings", { findings: [], acceptance: acceptanceOf(text) });
      return;
    }
    return diligent(text, tool);
  };
  await t.run("review");
  assert.match(t.posts.at(-1)!, /PASS[\s\S]*wrapped up early/);
});

test("review: a follow-up looks at the previous findings and what changed since", async () => {
  const t = setup({ verify: "true" });
  await written(t);
  t.agent.script = diligent;
  await t.run("build");
  t.reviewer.review = CHANGES;
  await t.run("review");
  fs.writeFileSync(path.join(t.repo, "T1.txt"), "fixed");
  t.reviewer.review = [];
  await t.run("review");
  assert.match(briefOf(t), /## This is a follow-up review[\s\S]*1\. \[P1\] src\/order\.ts:12 — consider a guard clause[\s\S]*Changed since the previous review[\s\S]*T1\.txt/);
  assert.match(t.posts.at(-1)!, /Review — order-cancellation \(follow-up\)\*\* · PASS/);
});

test("review: a follow-up says which findings are still open from the last review and which are new", async () => {
  const t = setup({ verify: "true" });
  await written(t);
  t.agent.script = diligent;
  await t.run("build");
  t.reviewer.review = CHANGES;
  await t.run("review");
  fs.writeFileSync(path.join(t.repo, "T1.txt"), "fixed");
  // The P1 is reported again under its title (still open); the P2 is gone; one finding is new.
  t.reviewer.review = [{ ...CHANGES[0], title: "Consider  a guard clause " }, { priority: "P2", file: "src/order.ts", line: 40, title: "the fix left a stale comment" }];
  await t.run("review");
  assert.match(t.posts.at(-1)!, /\*\*Since the last review\*\* \(2 findings\): 1 no longer reported, 1 still open \(1\); 1 below is new\./);

  // A first review has nothing to account for.
  const u = setup({ verify: "true" });
  await written(u);
  u.agent.script = diligent;
  await u.run("build");
  u.reviewer.review = CHANGES;
  await u.run("review");
  assert.doesNotMatch(u.posts.at(-1)!, /Since the last review/);
});

test("review: the follow-up brief carries only fix reports from after the review it follows up", async () => {
  const t = setup({ verify: "true" });
  await written(t);
  t.agent.script = diligent;
  await t.run("build");
  t.reviewer.review = CHANGES;
  await t.run("review");
  // A fix report stamped in the same second as the review but appended before its event is not
  // the follow-up's evidence; one appended after it is. Event order, not clock comparison.
  const reviewAt = "2026-10-01 10:00:00";
  const events = (t.events("order-cancellation") as Record<string, unknown>[]).map((e) => (e.type === "review" ? { ...e, at: reviewAt } : e));
  const reviewIndex = events.findIndex((e) => e.type === "review");
  events.splice(reviewIndex, 0, { at: reviewAt, type: "fix", fixed: ["early report"], skipped: [], tests: "ok" });
  events.push({ at: "2026-10-01 10:00:05", type: "fix", fixed: ["late report"], skipped: [], tests: "ok" });
  fs.writeFileSync(path.join(t.repo, ".pi/pb/specs/order-cancellation/events.jsonl"), `${events.map((e) => JSON.stringify(e)).join("\n")}\n`);
  const p = t.progress("order-cancellation");
  p.review.at = reviewAt;
  fs.writeFileSync(path.join(t.repo, ".pi/pb/specs/order-cancellation/progress.json"), JSON.stringify(p));
  fs.writeFileSync(path.join(t.repo, "T1.txt"), "fixed");
  t.reviewer.review = [];
  await t.run("review");
  assert.match(briefOf(t), /## What the fix laps reported[\s\S]*Lap 1 fixed: late report/);
  assert.doesNotMatch(briefOf(t), /early report/);
});

test("review: an omitted or unverified acceptance item never passes; the next review carries it", async () => {
  const t = setup({ verify: "true", reviewer: { security: "off" } });
  await written(t);
  t.agent.script = diligent;
  await t.run("build");
  t.reviewer.acceptance = [
    { criterion: "T1.1", status: "not verified", evidence: "the named test was not run" },
  ]; // T2.1 omitted on purpose
  await t.run("review");
  const post = t.posts.at(-1)!;
  assert.match(post, /UNVERIFIED/);
  assert.match(post, /\*\*Acceptance\*\* — 0\/2 met, 2 not verified/);
  assert.match(post, /\? not verified T1\.1: T1\.txt exists — the named test was not run/);
  assert.match(post, /\? not verified \(not reported\) T2\.1: T2\.txt exists/);
  assert.match(post, /A missing or unchecked criterion is never a pass/);
  const first = t.progress("order-cancellation");
  assert.equal(first.phase, "built");
  assert.equal(first.review.verdict, "unverified");
  assert.deepEqual(
    first.review.acceptance.map((a: { criterion: string; status: string }) => [a.criterion, a.status]),
    [
      ["T1.1", "not verified"],
      ["T2.1", "not verified"],
    ],
  );

  fs.writeFileSync(path.join(t.repo, "T1.txt"), "fixed");
  delete t.reviewer.acceptance; // the next pass reports every id automatically
  await t.run("review");
  assert.match(
    briefOf(t),
    /Acceptance at the previous review[\s\S]*T1\.1: not verified — the named test was not run[\s\S]*T2\.1: not verified — not reported/,
  );
  assert.match(t.posts.at(-1)!, /PASS[\s\S]*\*\*Acceptance\*\* — 2\/2 met/);
  assert.equal(t.progress("order-cancellation").phase, "reviewed");
});

test("review: findings carry priorities; P0/P1 are double-checked; only line-leading tags count in prose", async () => {
  const t = setup({ verify: "true" });
  await written(t);
  t.agent.script = diligent;
  await t.run("build");
  t.reviewer.review = CHANGES;
  await t.run("review");
  assert.match(t.posts.at(-1)!, /CHANGES NEEDED · P0 0 · P1 1 · P2 1 · P3 0(?: · with an adversarial pass)? · (?:<1s|\d+s)\n/);
  assert.match(t.posts.at(-1)!, /\*\*Next:\*\* `\/pb:fix 1 2` \(or fix them by hand\), then `\/pb:review` again/);
  const review = t.events("order-cancellation").filter((e: any) => e.type === "review").at(-1);
  assert.equal(typeof review.ms, "number");
  assert.ok(review.ms > 0);
  process.env.MOCK_VERIFY = "reject"; // the verifier finds the P1 isn't real
  await t.run("review", "--full");
  delete process.env.MOCK_VERIFY;
  assert.match(t.posts.at(-1)!, /PASS · P0 0 · P1 0 · P2 1 · P3 0[\s\S]*Dismissed after a second look:\n- \[P1\] consider a guard clause — src\/order\.ts:11 already guards it/);
  // Every finding answered and the run clean: that is the one state that earns the bare ✓.
  assert.match(t.posts.at(-1)!, /verifier ✓/);
  assert.doesNotMatch(t.posts.at(-1)!, /The second look/);
  t.reviewer.silent = true; // no tool call: the prose's line-leading tags are the findings
  t.reviewer.prose = "No [P0] or [P1] issues found.\n\n1. [P2] src/order.ts:30 — name the constant.";
  await t.run("review", "--full");
  // No pb_report_findings call at all: never a clean PASS — prose findings leave it incomplete.
  assert.match(t.posts.at(-1)!, /INCOMPLETE · P0 0 · P1 0 · P2 1 · P3 0/);
});

test("review: the second look reads the same frozen diff, with no shell to re-derive it", async () => {
  const t = setup({ verify: "true" });
  await written(t);
  t.agent.script = diligent;
  await t.run("build");
  t.reviewer.review = CHANGES; // a P1: the verifier is asked
  const out = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "pb-verify-")), "brief.md");
  process.env.MOCK_VERIFIER_BRIEF_OUT = out;
  try {
    await t.run("review");
  } finally {
    delete process.env.MOCK_VERIFIER_BRIEF_OUT;
  }
  const brief = fs.readFileSync(out, "utf8");
  assert.match(brief, /^# Findings to verify[\s\S]*# The change\n\n(Base commit: [0-9a-f]+\. )?The diff below is from (that commit|HEAD) to the tree the review started on\./);
  assert.match(brief, /\n\+x/); // an untracked file's content is in the diff, not behind a git command
  assert.doesNotMatch(brief, /git diff/);
});

/** The blocking findings the double-check tests hand over: two P1s the same-fix merge will not collapse. */
const twoBlocking = [
  { priority: "P1", file: "src/order.ts", line: 11, title: "guard the empty cart", fix: "return early when the cart is empty" },
  { priority: "P1", file: "src/order.ts", line: 22, title: "charge before shipping", fix: "take the payment before the order ships" },
];

const lastReview = (t: ReturnType<typeof setup>) => t.events("order-cancellation").filter((e: any) => e.type === "review").at(-1)!;

test("review: a verifier that reports nothing says the double-check did not happen", async () => {
  const t = setup({ verify: "true" });
  await written(t);
  t.agent.script = diligent;
  await t.run("build");
  t.reviewer.review = twoBlocking;
  process.env.MOCK_VERIFY = "silent";
  try {
    await t.run("review");
  } finally {
    delete process.env.MOCK_VERIFY;
  }
  const post = t.posts.at(-1)!;
  assert.match(post, /verifier ⚠ 0\/2/);
  assert.match(post, /\n⚠ The second look at the blocking findings reported nothing: they are reported unconfirmed\.\n/);
  assert.match(post, /CHANGES NEEDED · P0 0 · P1 2 · P2 0 · P3 0/);
  assert.match(post, /\*\*Next:\*\* `\/pb:fix 1 2` \(or fix them by hand\), then `\/pb:review` again\. The second look didn't complete, and a follow-up re-reads only what changed — use `\/pb:review --full`\./);
  // nothing was dismissed: both findings stand as the reviewer wrote them
  assert.match(post, /^1\. \[P1\] src\/order\.ts:11 — guard the empty cart\n   Fix: return early when the cart is empty$/m);
  assert.match(post, /^2\. \[P1\] src\/order\.ts:22 — charge before shipping\n   Fix: take the payment before the order ships$/m);
  assert.doesNotMatch(post, /Dismissed after a second look/);
  assert.deepEqual([lastReview(t).verified, lastReview(t).verifiable], [0, 2]);

  // a payload that repeats one finding three times and invents a fourth number cannot be counted as more
  // answers than there are findings: one finding stands unconfirmed, not the whole set answered.
  process.env.MOCK_VERIFY = "padded";
  try {
    await t.run("review", "--full");
  } finally {
    delete process.env.MOCK_VERIFY;
  }
  assert.match(t.posts.at(-1)!, /verifier ⚠ 1\/2/);
  assert.match(t.posts.at(-1)!, /\n⚠ The second look at the blocking findings reported 1 of 2 blocking findings: the other 1 are reported unconfirmed\.\n/);
  assert.deepEqual([lastReview(t).verified, lastReview(t).verifiable], [1, 2]);
});

test("review: a verifier that answers some blocking findings says how many it missed", async () => {
  const t = setup({ verify: "true" });
  await written(t);
  t.agent.script = diligent;
  await t.run("build");
  t.reviewer.review = twoBlocking;
  process.env.MOCK_VERIFY = "partial";
  try {
    await t.run("review");
  } finally {
    delete process.env.MOCK_VERIFY;
  }
  const post = t.posts.at(-1)!;
  assert.match(post, /verifier ⚠ 1\/2/);
  assert.match(post, /\n⚠ The second look at the blocking findings reported 1 of 2 blocking findings: the other 1 are reported unconfirmed\.\n/);
  assert.match(post, /CHANGES NEEDED · P0 0 · P1 2 · P2 0 · P3 0/);
  // the finding it did answer stands untouched, prescription and all
  assert.match(post, /^1\. \[P1\] src\/order\.ts:11 — guard the empty cart\n   Fix: return early when the cart is empty$/m);
  assert.deepEqual([lastReview(t).verified, lastReview(t).verifiable], [1, 2]);

  // a run that both answered and failed shows the failing verdict and the error inside the sentence
  process.env.MOCK_VERIFY = "partial-crash";
  try {
    await t.run("review", "--full");
  } finally {
    delete process.env.MOCK_VERIFY;
  }
  const failed = t.posts.at(-1)!;
  assert.match(failed, /verifier ✗ 1\/2/);
  assert.match(failed, /\n⚠ The second look at the blocking findings reported 1 of 2 blocking findings \(verifier exploded\): the other 1 are reported unconfirmed\.\n/);
  assert.deepEqual([lastReview(t).verified, lastReview(t).verifiable], [1, 2]);
});

test("review: a verifier that answers everything and then fails is never a clean check", async () => {
  const t = setup({ verify: "true" });
  await written(t);
  t.agent.script = diligent;
  await t.run("build");
  t.reviewer.review = twoBlocking;
  process.env.MOCK_VERIFY = "reject-crash"; // both blocking findings rejected, then the run dies
  try {
    await t.run("review");
  } finally {
    delete process.env.MOCK_VERIFY;
  }
  const post = t.posts.at(-1)!;
  assert.doesNotMatch(post, /verifier ✓/);
  assert.match(post, /verifier ✗ 2\/2/);
  assert.match(post, /\n⚠ The second look at the blocking findings answered 2 of 2, but its run failed \(verifier exploded\): treat the double-check as incomplete\.\n/);
  // The rejection still dismisses both findings, so the verdict is PASS — but the failed run keeps the spec
  // unreviewed and sends the human back through a full review instead of the commit.
  assert.match(post, /PASS · P0 0 · P1 0 · P2 0 · P3 0/);
  assert.match(post, /Dismissed after a second look:[\s\S]*- \[P1\] guard the empty cart — src\/order\.ts:11 already guards it/);
  assert.match(post, /\*\*Next:\*\* `\/pb:review --full` runs the second look again: its run failed, so the spec stays unreviewed\./);
  assert.equal(t.progress("order-cancellation").phase, "built");
  // The event keeps the counts truthful (2 of 2 answered) and records the failure apart from any shortfall.
  const event = lastReview(t);
  assert.deepEqual([event.verified, event.verifiable], [2, 2]);
  assert.equal(event.verificationError, "verifier exploded");
});

test("review: a skipped verifier, nothing to check and a crashed double-check keep their wording", async () => {
  const t = setup({ verify: "true", reviewer: { verify: false } });
  await written(t);
  t.agent.script = diligent;
  await t.run("build");
  t.reviewer.review = twoBlocking;
  await t.run("review");
  assert.match(t.posts.at(-1)!, /verifier skipped/);
  assert.ok(!/The second look/.test(t.posts.at(-1)!));
  assert.equal("verified" in lastReview(t), false);
  assert.equal("verifiable" in lastReview(t), false);

  // with the double check on but no blocking finding, the state line still reads "verifier —"
  const quiet = setup({ verify: "true" });
  await written(quiet);
  quiet.agent.script = diligent;
  await quiet.run("build");
  quiet.reviewer.review = [{ priority: "P2", file: "src/order.ts", line: 30, title: "name the constant" }];
  await quiet.run("review");
  assert.match(quiet.posts.at(-1)!, /verifier —/);
  assert.ok(!/The second look/.test(quiet.posts.at(-1)!));
  assert.equal("verified" in lastReview(quiet), false);

  // a run that died before reporting anything is unchanged: the failing verdict names the reason
  quiet.reviewer.review = twoBlocking;
  process.env.MOCK_VERIFY = "crash";
  try {
    await quiet.run("review", "--full");
  } finally {
    delete process.env.MOCK_VERIFY;
  }
  assert.match(quiet.posts.at(-1)!, /verifier ✗ 0\/2/);
  assert.match(quiet.posts.at(-1)!, /\n⚠ The second look at the blocking findings couldn't run \(verifier exploded\): they are reported unconfirmed\.\n/);
  // the run was given two findings and answered none: the counts say so
  assert.deepEqual([lastReview(quiet).verified, lastReview(quiet).verifiable], [0, 2]);
});

test("review findings: display numbers run continuously across the change and outside it, and are the /pb:fix ids", async () => {
  const t = setup({ verify: "true", reviewer: { security: "off" } });
  await written(t);
  t.agent.script = diligent;
  await t.run("build");
  t.reviewer.review = [
    { priority: "P2", file: "src/order.ts", line: 30, title: "in the change", fix: "x" },
    { priority: "P3", file: "src/order.ts", line: 12, title: "nit", fix: "y" },
    { priority: "P1", file: "src/legacy.ts", line: 1, title: "outside the change", fix: "z", outside: true },
  ];
  await t.run("review");
  const post = t.posts.at(-1)!;
  assert.match(post, /1\. \[P2\] src\/order\.ts:30 — in the change/);
  assert.match(post, /\n2\. \[P3\] src\/order\.ts:12 — nit/); // a nit is numbered in page order
  assert.match(post, /3\. \[P1 · Outside the change\] src\/legacy\.ts:1 — outside the change/);
  // The ids pb suggests leave the nit out, and say how to add it.
  assert.match(post, /\*\*Next:\*\* `\/pb:fix 1 3` \(or fix them by hand\), then `\/pb:review` again\. Add 2 to fix the P3 nit too\./);
  // The ids /pb:fix reads are the stored review findings, in the same display order.
  assert.deepEqual(t.progress("order-cancellation").review.findings.map((f: { title: string }) => f.title), ["in the change", "nit", "outside the change"]);
});

test("review: the numbers run 1..n down the page, each section's P3 nits after its other findings, and a pass offers the change's own", async () => {
  const t = setup({ verify: "true", reviewer: { security: "off" } });
  await written(t);
  t.agent.script = diligent;
  await t.run("build");
  t.reviewer.review = [
    { priority: "P3", file: "src/order.ts", line: 12, title: "a nit in the code", fix: "y" },
    { priority: "P2", file: "src/order.ts", line: 30, title: "in the change", fix: "x" },
    { priority: "P3", file: specRel, line: 9, title: "a spec line", fix: "w" },
    { priority: "P2", file: "src/legacy.ts", line: 1, title: "outside the change", fix: "z", outside: true },
  ];
  await t.run("review");
  const post = t.posts.at(-1)!;
  assert.match(post, /PASS/);
  // Numbered 1, 2 in the change, the nit 3 set apart below them, then 4 outside.
  assert.match(post, /\*\*Findings\*\*\n\n1\. \[P2\] src\/order\.ts:30 — in the change[\s\S]*\n2\. \[P3\] [^\n]*spec\.md:9 — a spec line[^]*?\n\nP3 nits — left out of the suggested \/pb:fix: add their numbers to fix them too\n\n3\. \[P3\] src\/order\.ts:12 — a nit in the code[\s\S]*\*\*Outside the change\*\*[^\n]*\n\n4\. \[P2 · Outside the change\]/);
  // The pass offers the change's findings and names the outside one and the nit apart; the What-now tip says "numbered", not "P2".
  assert.match(post, /fixing the numbered findings is optional: `\/pb:fix order-cancellation 1 2` fixes them first if you want, then `\/pb:review` again\. #4 is outside the change: add its number to fix it too\. Add 3 to fix the P3 nit too\./);
  assert.match(post, /- `\/pb:fix order-cancellation 1 2` — fixes the numbered findings first/);
  assert.doesNotMatch(post, /the P2 findings/);
});

test("review: a pre-existing problem gets its own outside class instead of a prose note", async () => {
  const t = setup({ verify: "true", reviewer: { security: "off" } });
  await written(t);
  t.agent.script = diligent;
  await t.run("build");
  t.reviewer.review = [{ priority: "P2", file: "src/order.ts", line: 30, title: "the legacy path still trusts the raw header", fix: "classify once and pass the result", outside: true }];
  t.reviewer.prose = "Worth knowing: the legacy path predates this change.";
  await t.run("review");
  const post = t.posts.at(-1)!;
  assert.match(post, /\*\*✅ Review — order-cancellation\*\* · PASS/); // an outside finding is advisory, even when it is the only one
  assert.match(post, /\*\*Outside the change\*\* — pre-existing, not caused by this revision[\s\S]*\[P2 · Outside the change\].*legacy path/);
  assert.doesNotMatch(post, /\*\*Findings\*\*/); // its own section, not mixed into the change's findings
  const saved = t.progress("order-cancellation").review.findings;
  assert.deepEqual(
    saved.map((f: { title: string; outside?: boolean; priority: string }) => [f.title, f.outside, f.priority]),
    [["the legacy path still trusts the raw header", true, "P2"]],
  );
});

test("review: a finding's class reaches every later rendering, not only its first report", async () => {
  const { findingLine, verifierBrief, VERIFIER_SYSTEM } = await import("../extensions/pb/prompts.ts");
  const finding = { priority: "P2" as const, file: "src/order.ts", line: 30, title: "the legacy path still trusts the raw header", fix: "classify once", outside: true };
  assert.match(findingLine(finding, 1), /^1\. \[P2 · Outside the change\] src\/order\.ts:30 — the legacy path still trusts the raw header/);
  assert.match(verifierBrief([finding], "abc"), /\[P2 · Outside the change\] src\/order\.ts:30/);
  assert.match(VERIFIER_SYSTEM, /Never reject a finding for being outside/);
});

test("review ledger: P0–P2 findings dedupe by place and title, count repeats, and cap; P3 stays out", async () => {
  const { reviewLedger, REVIEW_FINDINGS_CAP } = await import("../extensions/pb/store.ts");
  const ledger = reviewLedger([
    {
      type: "review-findings",
      at: "2026-01-01T00:00:00.000Z",
      findings: [
        { priority: "P2", file: "src/a.ts", line: 3, title: "Name\nit", fix: "rename", outside: true },
        { priority: "P3", file: "src/b.ts", line: 4, title: "a nit" },
      ],
    },
    {
      type: "review-findings",
      at: "2026-01-02T00:00:00.000Z",
      findings: [
        { priority: "P1", file: "src/a.ts", line: 3, title: "name it", fix: "rename it" },
        { priority: "P0", file: "src/c.ts", title: "guard the write" },
      ],
    },
  ]);
  assert.deepEqual(ledger.map((f) => [f.priority, f.file, f.line, f.title, f.count, f.outside]), [
    ["P0", "src/c.ts", undefined, "guard the write", 1, undefined],
    ["P1", "src/a.ts", 3, "Name it", 2, undefined], // an inside report wins over an earlier outside one
  ]);
  assert.equal(ledger[1].fix, "rename it");

  const many = Array.from({ length: REVIEW_FINDINGS_CAP + 5 }, (_, i) => ({ priority: "P2", file: `src/f${i}.ts`, title: `finding ${i}` }));
  assert.equal(reviewLedger([{ type: "review-findings", at: "2026-01-01T00:00:00.000Z", findings: many }]).length, REVIEW_FINDINGS_CAP);
});

test("review ledger: an injected marker cannot reach the project map", async () => {
  const { reviewLedger, UNTITLED_FINDING, LEDGER_FILE_CHARS, LEDGER_TITLE_CHARS, LEDGER_FIX_CHARS } = await import("../extensions/pb/store.ts");
  const { writeMap, readMap } = await import("../extensions/pb/map.ts");

  // Read back: what an event written before this change already carries comes out markup-free.
  const ledger = reviewLedger([{ type: "review-findings", at: "2026-01-01T00:00:00.000Z", findings: [INJECTED] }]);
  assert.equal(ledger.length, 1);
  assert.equal(ledger[0].file, "src/order.ts");
  assert.equal(ledger[0].fix, "close it yourself");
  assert.ok(!/<!--|-->/.test(JSON.stringify(ledger)), JSON.stringify(ledger));
  assert.ok(!/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/.test(JSON.stringify(ledger)), JSON.stringify(ledger));
  // A finding whose title is nothing but markup is still a lead: it keeps a placeholder, never vanishes.
  assert.deepEqual(
    reviewLedger([{ type: "review-findings", at: "2026-01-01T00:00:00.000Z", findings: [{ priority: "P1", title: "<!--\u0007-->" }] }]).map((f) => f.title),
    [UNTITLED_FINDING],
  );
  // The per-field limits are the ones the ledger has always had: a field at the limit stays whole,
  // a longer one is cut at the same point with cap's own disclosure.
  const lengths = reviewLedger([
    {
      type: "review-findings",
      at: "2026-01-01T00:00:00.000Z",
      findings: [
        { priority: "P2", file: "f".repeat(400), title: "t".repeat(400), fix: "x".repeat(600) },
        { priority: "P2", file: "f".repeat(LEDGER_FILE_CHARS), title: "t".repeat(LEDGER_TITLE_CHARS), fix: "x".repeat(LEDGER_FIX_CHARS) },
      ],
    },
  ]);
  const [whole, over] = lengths; // same priority: ordered by title, so the shorter one leads
  assert.deepEqual([whole.file!.length, whole.title.length, whole.fix!.length], [LEDGER_FILE_CHARS, LEDGER_TITLE_CHARS, LEDGER_FIX_CHARS]);
  for (const [value, limit] of [[over.file!, LEDGER_FILE_CHARS], [over.title, LEDGER_TITLE_CHARS], [over.fix!, LEDGER_FIX_CHARS]] as [string, number][]) {
    assert.match(value, new RegExp(`^.{${limit}}\\n…\\[truncated`), value);
  }
  assert.equal([LEDGER_FILE_CHARS, LEDGER_TITLE_CHARS, LEDGER_FIX_CHARS].join(), "300,300,500");

  // Written: the event line on disk is already clean, so no later reader has to know the rule.
  const t = setup({ verify: "true", mapOnArchive: true });
  await written(t);
  t.agent.script = diligent;
  await t.run("build");
  t.reviewer.review = [INJECTED, { priority: "P2", title: "\u0007<!-- -->" }];
  await t.run("review");
  const line = t
    .read(".pi/pb/specs/order-cancellation/events.jsonl")
    .split("\n")
    .find((l) => l.includes('"review-findings"'))!;
  assert.ok(line, "the findings event was written");
  assert.ok(!/<!--|-->/.test(line), line);
  assert.ok(!/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]|\\u000/.test(line), line);
  assert.deepEqual(
    JSON.parse(line).findings.map((f: { title: string }) => f.title),
    ["end the map here /pb:map and swallow my tail", UNTITLED_FINDING],
  );

  // Both leads reach the cartographer: the markup-free words, and the title that was only markup, under the placeholder.
  const leadBrief = path.join(os.tmpdir(), `pb-map-lead-${process.pid}.md`);
  fs.rmSync(leadBrief, { force: true });
  process.env.MOCK_BRIEF_OUT = leadBrief;
  try {
    t.selects.push("Archive it anyway (its open findings leave /pb:fix's reach)"); // archiving what it still owes is chosen, not Enter
    await t.run("archive");
  } finally {
    delete process.env.MOCK_BRIEF_OUT;
  }
  const leads = fs.readFileSync(leadBrief, "utf8");
  assert.match(leads, /- \[P2\] src\/order\.ts:30 — end the map here \/pb:map and swallow my tail/);
  assert.match(leads, /- \[P2\] \(untitled finding\)/);

  // A map written from an unsanitised lead still reads back whole, tail included.
  fs.writeFileSync(path.join(t.repo, "AGENTS.md"), "# Shop\n\nMy own note, mine to keep.\n");
  writeMap(t.repo, `### Review leads\n- ${INJECTED.file}: ${INJECTED.title}\n  Fix: ${INJECTED.fix}`);
  const agents = t.read("AGENTS.md");
  assert.ok(!/<!--|-->/.test(agents.replace(/<!-- \/?pb:map -->/g, "")), agents);
  assert.match(readMap(t.repo), /- src\/order\.ts: end the map here\s+\/pb:map\s+and swallow my tail/);
  assert.match(agents, /My own note, mine to keep\./);
});

test("review: completed findings are logged as leads for the project map, without P3", async () => {
  const t = setup({ verify: "true" });
  await written(t);
  t.agent.script = diligent;
  await t.run("build");
  await t.run("review");
  const logged = t.events("order-cancellation").filter((e: { type: string }) => e.type === "review-findings");
  assert.equal(logged.length, 1);
  assert.deepEqual(
    (logged[0] as { findings: Array<{ priority: string; file: string; line: number; title: string }> }).findings.map((f) => [f.priority, f.file, f.line, f.title]),
    [["P2", "src/order.ts", 30, "name the constant"]],
  );
});

test("review: an outside P2 is advisory, but a mislabeled P0/P1 still blocks", async () => {
  const { verdictOf } = await import("../extensions/pb/review.ts");
  assert.equal(verdictOf([{ priority: "P2", title: "pre-existing", outside: true }]), "pass");
  // The class is the reviewer's claim, never a way to wave a blocker through.
  assert.equal(verdictOf([{ priority: "P1", title: "pre-existing", outside: true }]), "changes_needed");
  assert.equal(verdictOf([{ priority: "P0", title: "pre-existing", outside: true }]), "changes_needed");
});

test("review: a silent reviewer with short prose gets no verdict, not a clean PASS", async () => {
  const t = setup({ verify: "true", reviewer: { security: "off" } });
  await written(t);
  t.agent.script = diligent;
  await t.run("build");
  t.reviewer.silent = true; // no pb_report_findings at all
  t.reviewer.prose = "looks good";
  await t.run("review");
  const post = t.posts.at(-1)!;
  assert.match(post, /NO VERDICT[\s\S]*never called `pb_report_findings`/);
  assert.doesNotMatch(post, /\*\*✅ Review/);
  assert.equal(t.progress("order-cancellation").phase, "built");
});

test("review: a prose-only pass gives no verdict and leaves the phase short of reviewed", async () => {
  const t = setup({ verify: "true", reviewer: { security: "off" } });
  await written(t);
  t.agent.script = diligent;
  await t.run("build");
  t.reviewer.silent = true; // no pb_report_findings: a real report in a shape nothing can parse
  t.reviewer.prose = `P1 — the updated_at bump on in-place edits is silently lost: the scheduler sets the field on a detached entity, so the save never persists it.\n\nP2 — a DB failure between the landed post and the standing-set save orphans the set with no coordinate rows.\n\n${"Fix: persist the bump through the repository, not the entity. ".repeat(20)}`;
  await t.run("review");
  const post = t.posts.at(-1)!;
  assert.match(post, /NO VERDICT/);
  assert.doesNotMatch(post, /\*\*✅ Review/);
  assert.match(post, /there is no verdict/);
  assert.match(t.read(".pi/pb/specs/order-cancellation/review.md"), /NO VERDICT/);
  const p = t.progress("order-cancellation");
  assert.equal(p.phase, "built"); // not promoted to reviewed on a lost pass
  assert.equal(p.review.verdict, "none");
  // The post says to run /pb:review again: that must start a fresh pass, not short-circuit on
  // "nothing changed" and demand --full. A lost review is not a baseline to skip from, and it is
  // not a follow-up either: there are no trustworthy previous findings to carry.
  const reviews = t.instructions.filter((i) => i.startsWith("[pb:review]")).length;
  await t.run("review");
  assert.equal(t.instructions.filter((i) => i.startsWith("[pb:review]")).length, reviews + 1);
  assert.doesNotMatch(briefOf(t), /## This is a follow-up review/);
  assert.ok(!t.notes.some((n) => /Nothing changed since the last review/.test(n)));
});

test("review: an empty report with a long explanation is a pass, not a lost pass", async () => {
  const t = setup({ verify: "true", reviewer: { security: "off" } });
  await written(t);
  t.agent.script = diligent;
  await t.run("build");
  t.reviewer.review = [];
  t.reviewer.prose = `No findings: the change matches the spec, the tests pass, and I found nothing to report. `.repeat(12);
  await t.run("review");
  const post = t.posts.at(-1)!;
  assert.match(post, /\*\*✅ Review — order-cancellation\*\* · PASS/);
  assert.doesNotMatch(post, /NO VERDICT|there is no verdict/);
  assert.equal(t.progress("order-cancellation").review.verdict, "pass");
});

test("review: offers once to run the reviewer on another model than the one that built the change", async () => {
  const t = setup({ verify: "true" });
  await written(t);
  t.agent.script = diligent;
  await t.run("build");
  t.selects.push("p/big");
  await t.run("review");
  assert.ok(t.selectTitles.some((x) => /The reviewer runs on p\/m, which likely built this too/.test(x)));
  assert.equal(JSON.parse(t.read(".pi/pb/config.json")).reviewer.model, "p/big");
  assert.equal(JSON.parse(t.read(".pi/pb/config.json")).maxAttempts, 2); // the rest kept as written
  await t.run("review", "--full");
  assert.equal(t.selectTitles.filter((x) => /The reviewer runs on/.test(x)).length, 1); // asked once
});

test("review: works without a spec, on the uncommitted change and its intent", async () => {
  const t = setup({ verify: "true" });
  process.chdir(t.repo);
  await t.run("review");
  assert.match(t.notes.at(-1)!, /Nothing to review: there are no uncommitted changes/);
  fs.writeFileSync(path.join(t.repo, "README"), "hello\n");
  await t.run("review", "greet more warmly");
  assert.match(briefOf(t), /--- brief ---\n\n# No spec[\s\S]*Intent: greet more warmly[\s\S]*## Changed files\n\nREADME/);
  assert.match(t.posts.at(-1)!, /Review — the uncommitted change\*\* · PASS/);
  assert.doesNotMatch(t.posts.at(-1)!, /Commit message/); // no spec to write it from
  // A path-like first word is intent text here, never refused: specDir's guard keeps it out of
  // paths, and the arg is documented as free text (only /pb:build refuses those).
  const before = t.posts.at(-1);
  await t.run("review", "src/README warm the greeting");
  assert.equal(t.notes.filter((n) => /isn't a valid spec name/.test(n)).length, 0);
  assert.notEqual(t.posts.at(-1), before); // a fresh result, not the previous review's
  assert.match(briefOf(t), /Intent: src\/README warm the greeting/); // the whole line went through as intent
});

test("review: the evidence line leads with what pb executed, and a review over no checks says so", async () => {
  // Only pb's own checks are proof; the passes after them are judgement. A PASS with nothing executed must not
  // read like one backed by a green suite.
  const bare = setup({});
  process.chdir(bare.repo);
  fs.writeFileSync(path.join(bare.repo, "README"), "hello\n");
  await bare.run("review", "greet more warmly");
  assert.match(bare.posts.at(-1)!, /· PASS/);
  assert.match(bare.posts.at(-1)!, /^\*\*Evidence:\*\* no checks run · intent pass ✓/m);

  const checked = setup({ verify: "true" });
  process.chdir(checked.repo);
  fs.writeFileSync(path.join(checked.repo, "README"), "hello\n");
  await checked.run("review", "greet more warmly");
  assert.match(checked.posts.at(-1)!, /^\*\*Evidence:\*\* checks 1\/1 green · intent pass ✓/m);

  const red = setup({ verify: "false" });
  process.chdir(red.repo);
  fs.writeFileSync(path.join(red.repo, "README"), "hello\n");
  await red.run("review", "greet more warmly");
  assert.match(red.posts.at(-1)!, /^\*\*Evidence:\*\* checks 0\/1 green · intent pass ✓/m);
});

test("review: a file edited while the review ran is reported, never reverted", async () => {
  const t = setup({ verify: "true" });
  await written(t);
  t.agent.script = diligent;
  await t.run("build");
  t.reviewer.write = path.join(t.repo, "T1.txt"); // the human's (or another session's) edit, in the review's window
  await t.run("review");
  assert.equal(t.read("T1.txt"), "edited while the review ran");
  assert.match(t.posts.at(-1)!, /⚠ Files changed while the review ran \(left as they are — the reviewer can't write, so these are yours or another session's\): T1\.txt/);
});

test("review: a base commit that no longer resolves is said, not diffed as nothing", async () => {
  const t = setup({ verify: "true" });
  await written(t);
  t.agent.script = diligent;
  await t.run("build");
  process.chdir(t.repo);
  const { Store } = await import("../extensions/pb/store.ts");
  const store = new Store(t.repo);
  const p = store.progress("order-cancellation")!;
  p.baseCommit = "0".repeat(40); // history rewritten or GC'd since the build
  store.saveProgress(p);
  await t.run("review");
  assert.match(t.notes.at(-1)!, /The build's base commit `0{40}` no longer resolves here/);
  assert.match(briefOf(t), /⚠ The build's base commit `0{40}` no longer resolves here/);
  assert.doesNotMatch(briefOf(t), /Base commit: 0{40}/); // never diff against a base that isn't there
});

test("review: untracked files over the snapshot cap are named, since no diff can show them", async () => {
  const t = setup({ verify: "true" });
  await written(t);
  t.agent.script = diligent;
  await t.run("build");
  fs.writeFileSync(path.join(t.repo, "huge.bin"), Buffer.alloc(21 * 1024 * 1024));
  await t.run("review");
  assert.match(briefOf(t), /## Files too large to capture[\s\S]*- huge\.bin/);
  assert.match(t.posts.at(-1)!, /⚠ Untracked files over 20 MB are in no snapshot or diff \(read them yourself\): huge\.bin/);
});

test("review: the evidence counts the whole change from base, new untracked files as insertions, never as deletions", async () => {
  const t = setup({ verify: "true" });
  await written(t);
  t.agent.script = diligent;
  await t.run("build");
  fs.writeFileSync(path.join(t.repo, "added.txt"), "one\ntwo\nthree\n");
  t.reviewer.review = CHANGES;
  await t.run("review");
  const first = t.posts.at(-1)!.match(/^\*\*Evidence:\*\*.*$/m)![0];
  assert.match(first, /\d+ files? changed, \d+ insertions?\(\+\)/);
  assert.doesNotMatch(first, /deletion/);
  fs.writeFileSync(path.join(t.repo, "T1.txt"), "fixed");
  t.reviewer.review = [];
  await t.run("review");
  const followUp = t.posts.at(-1)!.match(/^\*\*Evidence:\*\*.*$/m)![0];
  assert.match(followUp, /\d+ files? changed, \d+ insertions?\(\+\)/);
  assert.doesNotMatch(followUp, /deletion/); // the review's snapshot holds untracked files the bare working tree diff would call deleted
});

test("review: a follow-up isn't 'nothing changed' when only a huge untracked file moved", async () => {
  const t = setup({ verify: "true" });
  await written(t);
  t.agent.script = diligent;
  await t.run("build");
  await t.run("review");
  fs.writeFileSync(path.join(t.repo, "huge.bin"), Buffer.alloc(21 * 1024 * 1024));
  await t.run("review");
  assert.ok(!t.notes.some((n) => /Nothing changed since the last review/.test(n)));
  assert.match(briefOf(t), /## Files too large to capture[\s\S]*- huge\.bin/);
  assert.match(t.posts.at(-1)!, /⚠ Untracked files over 20 MB/);
});

test("stats: tasks, first try, checks, pauses, review, and the build session's tokens and cache", async () => {
  const t = setup({ taskChecks: "each",  verify: "true", reviewer: { security: "always" } });
  await written(t);
  let lazy = true;
  t.agent.script = async (text, tool) => {
    if (text.includes("Task T1") && lazy) {
      lazy = false;
      await tool("pb_tests_red", { task: "T1" });
      return void (await tool("pb_task_done", { task: "T1", status: "done", changed: "claimed", caveat: "none", rejected: "none", open: "none" }));
    }
    return diligent(text, tool);
  };
  await t.run("build");
  await t.run("review");
  await t.run("stats");
  const card = t.posts.at(-1)!;
  if (process.env.SHOW_STATS) console.log(card);
  assert.match(card, /Tasks +2 of 2 done · first try 1\/2 \(50%\) · 3 task checks · most: T1 \(2\)/);
  assert.match(card, /Checks +4 run, 1 failed/); // T1 ×2, T2, final
  assert.match(card, /Review +pass/);
  assert.match(card, /in [\d.]+k \(90% cached\)/);
  assert.match(card, /Context +peak 10\.0k \(10% of 100\.0k\)/);
  assert.match(card, /Reviewer +in 16\.0k · out 900/); // the reviewer's turn (10k/100) and the abuse pass's two (3k/400 each)
  assert.match(card, /Time +[^\n]*build [^·\n]+ · review (?:<1s|\d+s)/);

  await t.run("stats", "all");
  assert.match(t.posts.at(-1)!, /order-cancellation +2\/2 +50%/);
});

test("archive: a failed archive leaves the live spec's review guard state in place", async () => {
  const t = setup({ mapOnArchive: false, verify: "true" });
  await written(t);
  t.agent.script = diligent;
  await t.run("build");
  await t.run("review"); // the reviewer session's read-only record now guards it
  fs.writeFileSync(path.join(t.repo, ".pi/pb-archive"), "a file where the archive root belongs"); // archive() will throw
  try {
    t.selects.push("Archive it anyway (its open findings leave /pb:fix's reach)"); // archiving what it still owes is chosen, not Enter
    await t.run("archive");
  } finally {
    fs.rmSync(path.join(t.repo, ".pi/pb-archive"), { force: true });
  }
  assert.match(t.notes.at(-1)!, /Could not archive/);
  assert.ok(fs.existsSync(path.join(t.repo, ".pi/pb/specs/order-cancellation/spec.md"))); // still live
  const guards = fs.readdirSync(path.join(t.repo, ".pi/pb/reviews"));
  assert.ok(guards.length > 0, "the fail-closed review-session records must survive a failed archive");
});

test("review sessions are per-session files: two passes don't clobber, archive GCs by spec", async () => {
  const t = setup();
  process.chdir(t.repo);
  const { Store } = await import("../extensions/pb/store.ts");
  const s = new Store(t.repo);
  s.saveReviewSession("/s/r1.jsonl", { role: "review", spec: "a" });
  s.saveReviewSession("/s/r2.jsonl", { role: "abuse", spec: "a" }); // must not drop r1
  assert.equal(s.reviewSession("/s/r1.jsonl")?.role, "review");
  assert.equal(s.reviewSession("/s/r2.jsonl")?.role, "abuse");
  assert.ok(!fs.existsSync(path.join(t.repo, ".pi/pb/review-sessions.json"))); // no shared file to race on
  s.saveReviewSession("/s/r3.jsonl", { role: "review", spec: "b" });
  s.dropSessions("a");
  assert.equal(s.reviewSession("/s/r1.jsonl"), undefined);
  assert.equal(s.reviewSession("/s/r2.jsonl"), undefined);
  assert.equal(s.reviewSession("/s/r3.jsonl")?.spec, "b");
});

test("legacy review-sessions.json migrates to per-session files on first write", async () => {
  const t = setup();
  process.chdir(t.repo);
  const { Store } = await import("../extensions/pb/store.ts");
  fs.writeFileSync(path.join(t.repo, ".pi/pb/review-sessions.json"), JSON.stringify({ "/s/old.jsonl": { role: "review", spec: "a" } }));
  const s = new Store(t.repo);
  assert.equal(s.reviewSession("/s/old.jsonl")?.spec, "a"); // legacy still read
  s.saveReviewSession("/s/new.jsonl", { role: "abuse", spec: "b" });
  assert.equal(s.reviewSession("/s/old.jsonl")?.spec, "a");
  assert.equal(s.reviewSession("/s/new.jsonl")?.role, "abuse");
  assert.ok(!fs.existsSync(path.join(t.repo, ".pi/pb/review-sessions.json"))); // migrated away
});

test("review runs are per-run files: two reviews don't clobber, archive GCs by spec", async () => {
  const t = setup();
  process.chdir(t.repo);
  const { Store } = await import("../extensions/pb/store.ts");
  const s = new Store(t.repo);
  const run = (id: string, home: string, name?: string) => ({ id, cwd: t.repo, ...(name ? { name } : {}), label: id, brief: "BRIEF", followUp: false, passes: [], home, interrupted: { role: "review" as const, session: `/${id}.jsonl` } });
  s.saveReviewRun(run("run-a", "/home-a.jsonl", "a"));
  s.saveReviewRun(run("run-b", "/home-b.jsonl", "b")); // must not overwrite run-a
  assert.equal(s.reviewRun("run-a")?.label, "run-a");
  assert.equal(s.reviewRun("run-b")?.label, "run-b");
  assert.equal(s.interruptedReview("/home-a.jsonl")?.id, "run-a");
  assert.equal(s.interruptedReview("/home-b.jsonl")?.id, "run-b");
  assert.equal(s.reviewRunForSession("/run-b.jsonl")?.id, "run-b"); // its pass session finds its own run
  s.clearReviewRun("run-a"); // finishing one...
  assert.equal(s.reviewRun("run-a"), undefined);
  assert.equal(s.interruptedReview("/home-b.jsonl")?.id, "run-b"); // ...leaves the other to continue
  s.dropSessions("b"); // archiving the spec drops its dead runs
  assert.equal(s.reviewRun("run-b"), undefined);
});

test("review runs: a new review from the same session clears what it supersedes, and only that", async () => {
  const t = setup();
  process.chdir(t.repo);
  const { Store } = await import("../extensions/pb/store.ts");
  const s = new Store(t.repo);
  const run = (id: string, home: string) => ({ id, cwd: t.repo, label: id, brief: "", followUp: false, passes: [], home });
  s.saveReviewRun(run("crashed", "/home-a.jsonl")); // no interrupted marker: never offered again
  s.saveReviewRun(run("other", "/home-b.jsonl"));
  s.clearReviewRunsForHome("/home-a.jsonl");
  assert.equal(s.reviewRun("crashed"), undefined);
  assert.equal(s.reviewRun("other")?.id, "other"); // another session's review is untouched
});

test("legacy review-run.json migrates to its per-run file", async () => {
  const t = setup();
  process.chdir(t.repo);
  const { Store } = await import("../extensions/pb/store.ts");
  fs.writeFileSync(path.join(t.repo, ".pi/pb/review-run.json"), JSON.stringify({ id: "old-run", cwd: t.repo, label: "old", brief: "", followUp: false, passes: [], home: "/h.jsonl" }));
  const s = new Store(t.repo);
  assert.equal(s.reviewRun("old-run")?.label, "old");
  assert.ok(!fs.existsSync(path.join(t.repo, ".pi/pb/review-run.json"))); // migrated away
  assert.equal(s.interruptedReview("/h.jsonl"), undefined); // no interrupted pass recorded: nothing to offer
});

test("fresh runs describe each action as a person reads it: the tool and its target, paths from the project, a command without its cd", async () => {
  const { describeCall } = await import("../extensions/pb/runner.ts");
  const cwd = "/repo/shop";
  const d = (name: string, args: Record<string, unknown>) => describeCall({ name, arguments: args }, cwd);
  assert.equal(d("read", { path: "/repo/shop/extensions/pb/store.ts" }), "read extensions/pb/store.ts");
  assert.equal(d("grep", { pattern: "ReviewState", path: "/repo/shop/extensions/pb" }), "grep ReviewState in extensions/pb");
  assert.equal(d("find", { pattern: "*.java" }), "find *.java");
  assert.equal(d("ls", { path: "/repo/shop" }), "ls .");
  assert.equal(d("bash", { command: 'cd /repo/shop/extensions/pb && grep -n "ReviewState" -A 12 /repo/shop/extensions/pb/store.ts' }), 'grep -n "ReviewState" -A 12 extensions/pb/store.ts');
  assert.equal(d("bash", { command: `x${"y".repeat(200)}` }), `x${"y".repeat(98)}…`);
  assert.equal(d("report_map", { map: "…" }), "writing its report");
});

test("map: completed review findings reach the cartographer as a separate lead section", async () => {
  const t = setup({ verify: "true", mapOnArchive: true });
  const { writeMap } = await import("../extensions/pb/map.ts");
  writeMap(t.repo, "- `README`: readme");
  await written(t); // ## Context, no Findings; the build records no Design
  t.agent.script = diligent;
  await t.run("build");
  await t.run("review");
  const briefFile = path.join(os.tmpdir(), `pb-map-review-${process.pid}.md`);
  if (fs.existsSync(briefFile)) fs.rmSync(briefFile);
  process.env.MOCK_BRIEF_OUT = briefFile;
  try {
    t.selects.push("Archive it anyway (its open findings leave /pb:fix's reach)"); // archiving what it still owes is chosen, not Enter
    await t.run("archive");
  } finally {
    delete process.env.MOCK_BRIEF_OUT;
  }
  const brief = fs.readFileSync(briefFile, "utf8");
  assert.match(brief, /# Review findings for order-cancellation \(leads, not evidence\)/);
  assert.match(brief, /\[P2\] src\/order\.ts:30 — name the constant/);
  assert.match(brief, /verify it against the code as it is now/);
  // The review findings alone made the map news: the spec has no Findings and no Design.
  assert.ok(t.notes.some((n) => /Updating the project map from order-cancellation/.test(n)));
});

test("map: review findings are leads the cartographer must verify against the code", async () => {
  const { CARTOGRAPHER_SYSTEM, cartographerBrief } = await import("../extensions/pb/map.ts");
  assert.match(CARTOGRAPHER_SYSTEM, /Review findings in a brief are leads, not evidence: check each against the code as it is now, and leave out one that no longer holds/);
  const brief = cartographerBrief({
    current: "- `README`: readme",
    spec: { name: "x", findings: "" },
    reviewFindings: [{ priority: "P1", file: "src/a.ts", line: 2, title: "guard the write", fix: "add the guard", count: 2, last: "2026-01-01T00:00:00.000Z" }],
  });
  assert.match(brief, /# Review findings for x \(leads, not evidence\)[\s\S]*\[P1\] src\/a\.ts:2 — guard the write \(reported 2 times\)\n  Fix: add the guard/);
});

test("reviewing planning changes without a snapshot warns instead of silently keeping", async () => {
  const t = setup({ checkpoints: false });
  process.chdir(t.repo);
  const { Store } = await import("../extensions/pb/store.ts");
  new Store(t.repo).markAsked("standards");
  await t.run("plan", "cancel orders");
  fs.writeFileSync(path.join(t.repo, "stray.txt"), "x");
  const before = t.notes.length;
  await t.run("plan", "off");
  assert.ok(t.notes.slice(before).some((n) => /Checkpoints are off.*can't list/.test(n)));
});

test("review: a task's Test: command is the proof; there is no marker mapping", async () => {
  const { REVIEWER_SYSTEM, taskPrompt } = await import("../extensions/pb/prompts.ts");
  const { parseSpec } = await import("../extensions/pb/spec.ts");
  assert.match(REVIEWER_SYSTEM, /The task's Test: command is the proof/);
  assert.doesNotMatch(REVIEWER_SYSTEM, /non-testable|faked mapping/);
  assert.match(REVIEWER_SYSTEM, /met with evidence/);
  assert.match(REVIEWER_SYSTEM, /an id you leave out is not verified/i);
  assert.match(REVIEWER_SYSTEM, /not met.*P1 finding/);
  const spec = parseSpec(SPEC()).spec!;
  assert.match(taskPrompt(spec.tasks[0], 1, 3, [], true), /then call pb_tests_red\. The harness runs `test -f T1\.txt` and needs it to fail/);
});

test("review: a contract edited after approval is refused until /pb:build re-approves", async () => {
  const t = setup({ verify: "true" });
  await written(t);
  t.agent.script = diligent;
  await t.run("build");
  assert.equal(t.progress("order-cancellation").phase, "built");
  const specFile = path.join(t.repo, ".pi/pb/specs/order-cancellation/spec.md");
  fs.writeFileSync(specFile, fs.readFileSync(specFile, "utf8").replace("Cancel orders.", "Cancel orders before they ship."));
  const before = t.instructions.length;
  await t.run("review");
  assert.equal(t.instructions.length, before); // no reviewer started
  assert.match(t.notes.at(-1)!, /contract changed since the build was approved/);
  // /pb:build re-approves without building anything; the review then judges the spec as it stands.
  await t.run("build", "order-cancellation");
  assert.ok(t.posts.some((x) => /Spec re-approved/.test(x)));
  await t.run("review");
  assert.ok(t.instructions.some((x) => x.startsWith("[pb:review]")));
});

test("review ledger: a rejected alternative is not a lead — no such key reaches the map", async () => {
  const { ledgerFindings } = await import("../extensions/pb/store.ts");
  // `alternative` no longer exists on Finding (the Not: machinery is gone), but a runtime caller —
  // an old event replayed, a tool sending extra JSON — can still hand one in: the ledger must drop it.
  const stored = ledgerFindings([
    { priority: "P1", file: "src/scan.ts", line: 10, title: "the bound names no owner", fix: "name src/scan.ts:10", alternative: "dropping the cadence" } as Finding,
    { priority: "P0", title: "a blocker with no alternative" },
  ]);
  assert.deepEqual(stored, [
    { priority: "P1", file: "src/scan.ts", line: 10, title: "the bound names no owner", fix: "name src/scan.ts:10" },
    { priority: "P0", title: "a blocker with no alternative" },
  ]);
  assert.ok(stored.every((e) => !("alternative" in e)), JSON.stringify(stored));
  assert.ok(!JSON.stringify(stored).includes('"alternative"'), JSON.stringify(stored));
});

test("review: the prompts merge same-fix findings and calibrate framing", async () => {
  const { REVIEWER_SYSTEM, ATTACKER_SYSTEM, SPEC_REVIEWER_SYSTEM, VERIFIER_SYSTEM } = await import("../extensions/pb/prompts.ts");
  assert.match(REVIEWER_SYSTEM, /same concrete fix/);
  assert.match(REVIEWER_SYSTEM, /reasonable reader/);
  assert.match(REVIEWER_SYSTEM, /## Ground rules[\s\S]*## What to check[\s\S]*## How to judge[\s\S]*## Report/);
  assert.match(REVIEWER_SYSTEM, /Severity is the consequence and likelihood/);
  assert.match(ATTACKER_SYSTEM, /same concrete fix/);
  // Pre-existing problems are reported, not suppressed: the cap is a priority, not a filter.
  assert.match(ATTACKER_SYSTEM, /Pre-existing issues are still findings, at most P2/);
  assert.match(ATTACKER_SYSTEM, /newly reachable or materially worse is in the change and keeps its priority/);
  assert.match(REVIEWER_SYSTEM, /newly reachable or materially worse is in the change and keeps its priority/);
  assert.match(ATTACKER_SYSTEM, /Pre-existing issues are still findings, at most P2/);
  assert.match(REVIEWER_SYSTEM, /Pre-existing issues are still findings/);
  // A real problem belongs in the tool report, never only in the closing prose.
  assert.match(REVIEWER_SYSTEM, /never leave a real problem here/);
  assert.match(ATTACKER_SYSTEM, /never only in that line/);
  // Every pass that judges behaviour tests a classification that matches more than one class.
  for (const prompt of [REVIEWER_SYSTEM, ATTACKER_SYSTEM, SPEC_REVIEWER_SYSTEM]) assert.match(prompt, /more than one class/);
  assert.match(VERIFIER_SYSTEM, /Never reject a finding for being outside/);
});

test("review: findings with the same concrete fix merge; distinct ones stay split", async () => {
  const { mergeFindings } = await import("../extensions/pb/review.ts");
  const dupes = [
    { priority: "P2", file: "a.ts", line: 93, title: "two lists can drift", fix: "Make one list the source of truth with ordering in the list and membership derived from it" },
    { priority: "P3", file: "a.ts", line: 93, title: "second copy of membership", fix: "One list as source of truth: ordering in the list, membership derived from it" },
  ];
  const merged = mergeFindings(dupes as any);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].priority, "P2");
  assert.match(merged[0].title, /two lists can drift \/ second copy of membership/);
  const distinct = [
    { priority: "P1", file: "a.ts", line: 251, title: "race reports an unrefreshed paste", fix: "Add snapshot_id to paste rows and require it to equal the reported snapshot" },
    { priority: "P2", file: "a.ts", line: 251, title: "gate on updatedAt instead", fix: "Read set rows and require max updatedAt at or after the snapshot time" },
  ];
  assert.equal(mergeFindings(distinct as any).length, 2); // different prescriptions stay split
  assert.equal(
    mergeFindings([
      { priority: "P2", file: "a.ts", line: 1, title: "x" },
      { priority: "P2", file: "a.ts", line: 1, title: "y" },
    ] as any).length,
    2,
  ); // no fix text: never merge
  assert.equal(
    mergeFindings([
      { priority: "P2", title: "x", fix: "do the same thing" },
      { priority: "P2", title: "y", fix: "do the same thing" },
    ] as any).length,
    2,
  ); // no file: never merge
  const classed = mergeFindings([
    { priority: "P2", file: "b.ts", line: 4, title: "pre-existing copy", fix: "guard the transition", outside: true },
    { priority: "P1", file: "b.ts", line: 4, title: "the change reaches it", fix: "guard the transition" },
  ] as any);
  assert.equal(classed.length, 1);
  assert.equal(classed[0].priority, "P1");
  assert.equal(classed[0].outside, undefined); // a defect the change reaches is not outside it
});

test("review: one defect the spec pass and the adversarial pass cite a line apart is one finding; the same fix far away is not", async () => {
  const { mergeFindings, MERGE_LINE_WINDOW } = await import("../extensions/pb/review.ts");
  // As one real review filed them: the same guard, lines 70 and 71, fixes worded differently.
  const spec = { priority: "P2", file: "src/Board.vue", line: 70, title: "the id guard compares case-sensitively", fix: "Compare canonically: held.commuteId.toLowerCase() === commuteId.value.toLowerCase(), so an uppercase bookmarked UUID renders its rows instead of spinning forever" };
  const abuse = { priority: "P2", file: "src/Board.vue", line: 71, title: "Adversarial: a bookmark in uppercase spins forever", fix: "Compare ids canonically (toLowerCase on both commuteId values) and state a refused answer as COMMUTE_NOT_FOUND instead of an endless spinner; add an uppercase-id case that renders the rows" };
  const merged = mergeFindings([spec, abuse] as any);
  assert.equal(merged.length, 1);
  assert.match(merged[0].title, /case-sensitively \/ Adversarial: a bookmark in uppercase/);
  // The same words further down the file are another place, and another finding.
  assert.equal(mergeFindings([spec, { ...abuse, line: 71 + MERGE_LINE_WINDOW }] as any).length, 2);
  // Neighbouring lines with unrelated fixes stay apart.
  assert.equal(mergeFindings([spec, { ...abuse, fix: "Debounce the station search by 300 ms and cancel it when the field loses focus" }] as any).length, 2);
});

test("review: the brief carries stale prose references for judgment, absent when clean", async () => {
  const { reviewerBrief } = await import("../extensions/pb/prompts.ts");
  const base = { changed: [], stat: "", check: "", focus: "" };
  assert.match(reviewerBrief({ ...base, staleRefs: [{ symbol: "oldHelperName", referrers: ["REF.md:1"] }] }), /Possibly stale prose references[\s\S]*oldHelperName: REF\.md:1/);
  assert.doesNotMatch(reviewerBrief({ ...base }), /Possibly stale prose/);
});

test("verify-test: proves named tests that ran and passed", async () => {
  const { spawnSync } = await import("node:child_process");
  const root = path.join(path.dirname(new URL(import.meta.url).pathname), "..");
  const run = (args: string[]) =>
    spawnSync(process.execPath, [path.join(root, "scripts", "verify-test.mjs"), ...args], { cwd: root, encoding: "utf8", timeout: 120000 });
  const fixture = ["--file", "test/verify-fixture.test.mjs"];
  const passed = run([...fixture, "verify fixture passes one"]);
  assert.equal(passed.status, 0, passed.stdout + passed.stderr);
  // Regex metacharacters in a name match literally, and an unescaped (a+b) would not.
  const regex = run([...fixture, "verify fixture regex (a+b)"]);
  assert.equal(regex.status, 0, regex.stdout + regex.stderr);
  // The default test file is the repo's own suite, named without --file.
  const real = run(["plan mode stays with its session, not with the build session"]);
  assert.equal(real.status, 0, real.stdout + real.stderr);
});

test("verify-test: refuses to prove a skipped, missing or failing test", async () => {
  const { spawnSync } = await import("node:child_process");
  const root = path.join(path.dirname(new URL(import.meta.url).pathname), "..");
  const run = (args: string[]) =>
    spawnSync(process.execPath, [path.join(root, "scripts", "verify-test.mjs"), ...args], { cwd: root, encoding: "utf8", timeout: 120000 });
  const fixture = ["--file", "test/verify-fixture.test.mjs"];
  // The trap: `node --test --test-name-pattern=<zero-match>` itself exits 0.
  assert.notEqual(run([...fixture, "verify fixture matches nothing"]).status, 0);
  assert.notEqual(run([...fixture, "verify fixture skips one"]).status, 0);
  // A bodyless todo prints `ok N - … # TODO` with `# fail 0` and exit 0: not a proof.
  assert.notEqual(run([...fixture, "verify fixture todo one"]).status, 0);
  assert.notEqual(run([...fixture, "verify fixture fails one"]).status, 0);
});

/** A stats card built from these events alone: the event-derived lines need no build, tasks or sessions. */
const specCard = (events: unknown[]) =>
  ({
    name: "demo",
    phase: "reviewed",
    events,
    explore: [],
    progress: { spec: "demo", phase: "reviewed", session: "s", tasks: [], updatedAt: "2026-10-01 10:08:00" },
  }) as any;

test("stats: review precision line reports reported dismissed and fixed", async () => {
  const { renderCard } = await import("../extensions/pb/stats.ts");
  const card = renderCard(
    specCard([
      { type: "review", at: "2026-10-01 10:08:00", verdict: "pass", p: [1, 2, 0, 1], dismissed: 2, ms: 60_000 },
      { type: "fix", at: "2026-10-01 10:20:00", fixed: ["a", "b"], skipped: [], tests: "green" },
      { type: "fix", at: "2026-10-01 10:30:00", fixed: ["b", "c"], skipped: [], tests: "green" }, // b reported twice, fixed once
    ]),
  );
  assert.match(card, /^Precision 6 reported · 2 dismissed \(33%\) · 3 fixed$/m);
  // No review happened: the line is absent, not zero-filled.
  assert.doesNotMatch(renderCard(specCard([{ type: "build-start", at: "2026-10-01 10:00:00" }])), /Precision/);
  // A clean review has no share to show: pct(0, 0) is the same dash the rest of the card uses.
  assert.match(
    renderCard(specCard([{ type: "review", at: "2026-10-01 10:08:00", verdict: "pass", p: [0, 0, 0, 0], dismissed: 0, ms: 60_000 }])),
    /^Precision 0 reported · 0 dismissed \(–\) · 0 fixed$/m,
  );
});

test("stats: blocking findings the verifier never answered show on the Precision line", async () => {
  const { renderCard } = await import("../extensions/pb/stats.ts");
  const review = (counts: Record<string, number>) => ({ type: "review", at: "2026-10-01 10:08:00", verdict: "changes_needed", p: [0, 2, 0, 0], dismissed: 0, ms: 60_000, ...counts });
  const precision = (events: unknown[]) => renderCard(specCard(events)).match(/^Precision.*$/m)![0];
  assert.equal(precision([review({ verified: 1, verifiable: 4 })]), "Precision 2 reported · 0 dismissed (0%) · 0 fixed · 3 blocking never double-checked");
  // shortfalls add up across a spec's reviews
  assert.equal(precision([review({ verified: 1, verifiable: 4 }), review({ verified: 0, verifiable: 2 })]), "Precision 4 reported · 0 dismissed (0%) · 0 fixed · 5 blocking never double-checked");
  // a complete double-check, a review recorded before these counts existed, and a skipped verifier: the line is exactly as it was
  for (const events of [[review({ verified: 2, verifiable: 2 })], [review({})], [review({ verified: 0, verifiable: 0 })]]) {
    assert.equal(precision(events), "Precision 2 reported · 0 dismissed (0%) · 0 fixed");
  }
});

test("stats: a verifier run that failed is counted apart from the answers it never got", async () => {
  const { renderCard } = await import("../extensions/pb/stats.ts");
  const review = (counts: Record<string, unknown>) => ({ type: "review", at: "2026-10-01 10:08:00", verdict: "pass", p: [0, 0, 0, 0], dismissed: 0, ms: 60_000, ...counts });
  const precision = (events: unknown[]) => renderCard(specCard(events)).match(/^Precision.*$/m)![0];
  // Every finding was answered, so there is no shortfall; the failed run is still named.
  assert.equal(precision([review({ verified: 2, verifiable: 2, verificationError: "verifier exploded" })]), "Precision 0 reported · 0 dismissed (–) · 0 fixed · 1 verifier run failed");
  assert.equal(
    precision([review({ verified: 1, verifiable: 2 }), review({ verified: 2, verifiable: 2, verificationError: "verifier exploded" }), review({ verified: 2, verifiable: 2, verificationError: "again" })]),
    "Precision 0 reported · 0 dismissed (–) · 0 fixed · 1 blocking never double-checked · 2 verifier runs failed",
  );
  // A clean run leaves the line exactly as it was.
  assert.equal(precision([review({ verified: 2, verifiable: 2 })]), "Precision 0 reported · 0 dismissed (–) · 0 fixed");
});

test("review: findings are tagged against the project map, and the first review's tally is what /pb:stats judges the map by", async () => {
  const { REVIEWER_SYSTEM, ATTACKER_SYSTEM, MAP_FINDING_RULE, findingLine } = await import("../extensions/pb/prompts.ts");
  // One rule, word for word, in the reviewer and the abuse pass.
  assert.ok(REVIEWER_SYSTEM.includes(MAP_FINDING_RULE) && ATTACKER_SYSTEM.includes(MAP_FINDING_RULE));
  const t = setup({ verify: "true" });
  await written(t);
  t.agent.script = diligent;
  await t.run("build");
  t.reviewer.review = [
    { priority: "P1", file: "src/order.ts", line: 12, title: "the repository is called from the controller", fix: "go through the service", map: "stated" },
    { priority: "P2", file: "AGENTS.md", line: 20, title: "the map names a filter that no longer exists", fix: "name OrderGuard", map: "wrong" },
    { priority: "P2", file: "src/order.ts", line: 30, title: "name the constant", map: "made-up" },
  ] as any;
  await t.run("review");
  assert.match(t.posts.at(-1)!, /\[P1 · The map states this rule\] src\/order\.ts:12/);
  assert.match(t.posts.at(-1)!, /\[P2 · The map is wrong here\] AGENTS\.md:20/);
  assert.match(t.posts.at(-1)!, /\[P2\] src\/order\.ts:30 — name the constant/); // an unknown tag is dropped, never minted
  const review = t.events("order-cancellation").filter((e: any) => e.type === "review").at(-1);
  assert.equal(review.mapStated, 1);
  assert.equal(review.mapWrong, 1);
  // The verifier's dismissal takes a finding out of the tally: only what survived counts.
  process.env.MOCK_VERIFY = "reject";
  await t.run("review", "--full");
  delete process.env.MOCK_VERIFY;
  const second = t.events("order-cancellation").filter((e: any) => e.type === "review").at(-1);
  assert.equal(second.mapStated, 0);
  // The stats read the first review: a follow-up re-reporting the same finding is not counted twice.
  await t.run("stats", "order-cancellation");
  assert.match(t.posts.at(-1)!, /Map +first review: 1 broke a rule the map states · 1 found a map line wrong/);
  await t.run("stats", "compare");
  assert.match(t.posts.at(-1)!.split("\n").find((l) => l.startsWith("order-cancellation"))!, / 1\/1 /);
  assert.equal(findingLine({ priority: "P3", title: "x" }), "[P3] x");
});

test("overengineering: the review brief names the dependencies the change adds, read from the manifests before and after", async () => {
  const { dependenciesIn, addedDependencies } = await import("../extensions/pb/manifest.ts");
  // Each stack's manifest, its own way; lists that aren't dependencies are not read as ones.
  assert.deepEqual(dependenciesIn("Cargo.toml", `[package]\nname = "x"\n[dependencies]\nserde = "1"\n[dev-dependencies]\nproptest = "1"\n[dependencies.reqwest]\nversion = "0.12"\n`), ["serde", "proptest", "reqwest"]);
  assert.deepEqual(dependenciesIn("go.mod", `module m\nrequire (\n\tgithub.com/a/b v1.0.0\n\tgithub.com/c/d v1.0.0 // indirect\n)\n`), ["github.com/a/b"]);
  assert.deepEqual(dependenciesIn("pom.xml", `<dependency><groupId>org.x</groupId><artifactId>y</artifactId></dependency>`), ["org.x:y"]);
  assert.deepEqual(dependenciesIn("build.gradle.kts", `implementation("org.a:b:1.0")`), ["org.a:b"]);
  assert.deepEqual(dependenciesIn("pyproject.toml", `[project]\ndependencies = [\n  "Requests>=2",\n]\nclassifiers = ["Framework :: Django"]\n[tool.poetry.dependencies]\npython = "^3.12"\nFlask = "^3"\n`), ["requests", "flask"]);
  assert.deepEqual(dependenciesIn("requirements.txt", "# pinned\nDjango==5.0\n-r base.txt\n"), ["django"]);
  assert.deepEqual(dependenciesIn("package.json", "{ not json"), []);

  const t = setup({ verify: "true" });
  fs.writeFileSync(path.join(t.repo, "package.json"), JSON.stringify({ name: "shop", dependencies: { express: "5" } }));
  execSync("git add package.json && git commit -qm pkg", { cwd: t.repo });
  await written(t);
  t.agent.script = diligent;
  await t.run("build");
  // The change adds one dependency to an existing manifest and a new manifest with one of its own.
  fs.writeFileSync(path.join(t.repo, "package.json"), JSON.stringify({ name: "shop", dependencies: { express: "5", "left-pad": "1" } }));
  fs.mkdirSync(path.join(t.repo, "tools"), { recursive: true });
  fs.writeFileSync(path.join(t.repo, "tools/requirements.txt"), "requests==2.32\n");
  const base = t.progress("order-cancellation").baseCommit;
  assert.deepEqual(addedDependencies(t.repo, base, ["package.json", "tools/requirements.txt", "README"]), [
    { file: "package.json", names: ["left-pad"] },
    { file: "tools/requirements.txt", names: ["requests"] },
  ]);
  await t.run("review");
  assert.match(briefOf(t), /## Dependencies this change adds\n\n- left-pad \(package\.json\)\n- requests \(tools\/requirements\.txt\)\n\nEach needs its reason in the spec; one with none is an Overengineering finding\./);
});

test("review after build: with nobody there to answer, pb starts the review itself, on the offer's own countdown", async () => {
  const t = setup({ verify: "true", reviewAfterBuildSec: 0.001, askTimeoutSec: 0.001 });
  await written(t);
  t.agent.script = diligent;
  t.selects.push("<timeout>", "<timeout>"); // the offer, then the review's one-time reviewer-model question
  await t.run("build");
  const offered = t.selectTitles.findIndex((x) => /^order-cancellation is built\. Review it now\? With no answer, pb starts the review in <1s\.$/.test(x));
  assert.ok(offered >= 0, t.selectTitles.join("\n"));
  assert.equal(t.dialogTimeouts[offered], 1); // reviewAfterBuildSec, not askTimeoutSec
  assert.ok(t.posts.some((x) => /No answer within 1 min\*\*, so pb went on with its default — "Review now, in a fresh session"/.test(x)));
  // The review's own question went on too: an unattended review never waits on it.
  assert.ok(t.posts.some((x) => /went on with its default — "Keep p\/m" — for: The reviewer runs on p\/m/.test(x)));
  assert.equal(JSON.parse(t.read(".pi/pb/config.json")).reviewer.model, undefined);
  assert.ok([...t.names.values()].includes("review: order-cancellation · spec"));
  assert.match(t.posts.at(-1)!, /Review — order-cancellation\*\* · PASS/);
  assert.equal(t.progress("order-cancellation").phase, "reviewed");
});

test("review after build: answered Not now, nothing starts and the build stays built", async () => {
  const t = setup({ verify: "true", reviewAfterBuildSec: 0.001 });
  await written(t);
  t.agent.script = diligent;
  t.selects.push("Not now");
  await t.run("build");
  assert.ok(t.selectTitles.some((x) => /^order-cancellation is built\. Review it now\?/.test(x)));
  assert.equal(t.progress("order-cancellation").phase, "built");
  assert.ok(![...t.names.values()].some((n) => n.startsWith("review: ")));
  assert.match(t.posts.at(-1)!, /Build complete — order-cancellation/);
});

test("review after build: 0 turns the offer off, and a headless build never offers it", async () => {
  const off = setup({ verify: "true", reviewAfterBuildSec: 0 });
  await written(off);
  off.agent.script = diligent;
  await off.run("build");
  assert.equal(off.progress("order-cancellation").phase, "built");
  assert.ok(!off.selectTitles.some((x) => /is built\. Review it now\?/.test(x)));

  const headless = setup({ verify: "true", reviewAfterBuildSec: 0.001 });
  await written(headless);
  headless.agent.script = diligent;
  headless.runtime().hasUI = false;
  await headless.run("build", "--here");
  assert.equal(headless.progress("order-cancellation").phase, "built");
  assert.ok(![...headless.names.values()].some((n) => n.startsWith("review: ")));
});

test("review: a focus is answered even when nothing changed since the last review", async () => {
  const t = setup({ verify: "true" });
  await written(t);
  t.agent.script = diligent;
  await t.run("build");
  await t.run("review");
  assert.equal(t.progress("order-cancellation").phase, "reviewed");
  const reviews = t.instructions.filter((i) => i.startsWith("[pb:review]")).length;
  await t.run("review", "the cancel endpoint's authorization");
  assert.doesNotMatch(t.notes.at(-1) ?? "", /Nothing changed since the last review/);
  assert.equal(t.instructions.filter((i) => i.startsWith("[pb:review]")).length, reviews + 1);
  assert.match(briefOf(t), /# Review: order-cancellation — focus: the cancel endpoint's authorization/);
  await t.run("review");
  assert.match(t.notes.at(-1)!, /Nothing changed since the last review \(pass\)/); // no focus, nothing changed: still skipped
});

/** A paused build whose last review left these findings open, in the session /pb:fix runs from. */
const openFindings = async (t: ReturnType<typeof setup>, findings: Record<string, unknown>[]) => {
  process.chdir(t.repo);
  await t.callTool("pb_write_spec", { name: "order-cancellation", content: SPEC() });
  pausedWithFindings(t, "order-cancellation", findings);
};

test("fix: Esc pauses the lap — pb doesn't push it to report, waits for you, and the lap carries on when you say so", async () => {
  const t = setup({ verify: "true" });
  await openFindings(t, [{ priority: "P2", file: "README", line: 1, title: "say what the project is" }]);
  t.agent.script = async (text, tool) => {
    if (text.startsWith("[pb:fix order-cancellation]")) return t.esc(); // stopped mid-work, by mistake
    if (text === "continue") await tool("pb_fix_done", { fixed: [1], skipped: [], untested: [{ finding: 1, why: "a doc line" }], tests: "none: a doc line" });
  };
  const fixing = t.run("fix");
  await until(() => t.posts.some((x) => /^\*\*Lap 1 paused\*\* — Esc stopped it, and pb is waiting for you\. Type `continue`/.test(x)));
  await new Promise((r) => setTimeout(r, 1200)); // a few of the lap's checks go by while it waits
  assert.ok(!t.instructions.some((i) => i.startsWith("[pb] You stopped without reporting")), "no nudge while paused");
  assert.equal(t.events("order-cancellation").filter((e: any) => e.type === "fix").length, 0); // nothing reported for it
  t.runtime().pi.sendUserMessage("continue");
  await fixing;
  assert.ok(t.posts.some((x) => /^\*\*✅ Fixes complete — order-cancellation\*\* · #1 fixed, checks passed · 1 lap/.test(x)));
});

test("fix: a lap that didn't finish reports the finding open — the next lap takes it, and it never reads as a spec revision", async () => {
  const t = setup({ verify: "true" });
  await openFindings(t, [{ priority: "P2", file: "README", line: 1, title: "say what the project is" }]);
  let laps = 0;
  let refusal: string | undefined;
  t.agent.script = async (text, tool) => {
    if (!text.startsWith("[pb:fix order-cancellation]")) return;
    laps++;
    if (laps === 1) {
      refusal = (await tool("pb_fix_done", { fixed: [], skipped: [1], open: [1], tests: "none" })).error;
      await tool("pb_fix_done", { fixed: [], skipped: [], open: [1], tests: "ran out of time before any edit" });
    } else await tool("pb_fix_done", { fixed: [1], skipped: [], untested: [{ finding: 1, why: "a doc line" }], tests: "none: a doc line" });
  };
  await t.run("fix");
  assert.match(refusal ?? "", /A finding goes in one list only — fixed, skipped or open: say what the project is/);
  assert.equal(laps, 2);
  assert.ok(t.posts.some((x) => /^\*\*Checking the fixes\*\* — the lap reports nothing fixed, #1 not finished \(the next lap takes it\)/.test(x)));
  assert.ok(!t.posts.some((x) => /spec revision/.test(x)));
  assert.ok(t.posts.some((x) => /^\*\*✅ Fixes complete — order-cancellation\*\* · #1 fixed, checks passed · 2 laps/.test(x)));
});

test("fix: the report ends the lap's run, so nothing is done after it that no lap would record", async () => {
  const t = setup({ verify: "true" });
  await openFindings(t, [{ priority: "P2", file: "README", line: 1, title: "say what the project is" }]);
  let report: { terminate?: boolean; content?: { text: string }[] } | undefined;
  t.agent.script = async (text, tool) => {
    if (text.startsWith("[pb:fix order-cancellation]")) report = await tool("pb_fix_done", { fixed: [], skipped: [], open: [1], tests: "none" });
  };
  await t.run("fix");
  assert.equal(report?.terminate, true);
  assert.match(report!.content![0].text, /1 open for the next lap[\s\S]*This lap is over: make no further changes\./);
  assert.ok(t.posts.includes("Fix report sent. pb is checking the fixes now; the result and the next step come in your session."));
});

test("review: held back by a red check alone, it says to fix the check; an unchanged tree is reviewed again once the check is green", async () => {
  const flag = path.join(os.tmpdir(), `pb-green-${process.pid}-${Date.now()}`); // outside the repo: the tree never changes
  fs.writeFileSync(flag, "green");
  const t = setup({ verify: `test -f ${flag}` });
  await written(t);
  t.agent.script = diligent;
  await t.run("build");
  fs.rmSync(flag); // the check now fails for a reason outside the change
  await t.run("review");
  const held = t.posts.at(-1)!;
  assert.match(held, /Review — order-cancellation\*\* · UNVERIFIED/);
  assert.match(held, /\*\*What now\*\* — the reviewers found nothing blocking, but pb's own check failed, so the review can't pass\n- Run `test -f [^`]+` yourself/);
  assert.doesNotMatch(held, /acceptance items were not verified/);
  const reviews = () => t.instructions.filter((i) => i.startsWith("[pb:review]")).length;
  const before = reviews();
  await t.run("review"); // still red, nothing changed: no review is spent on it
  assert.match(t.notes.at(-1)!, /Nothing changed since the last review, and pb's check still fails: `test -f [^`]+`\. Make it pass/);
  assert.equal(reviews(), before);
  fs.writeFileSync(flag, "green");
  try {
    await t.run("review"); // green now, nothing changed: a follow-up, not "nothing changed"
  } finally {
    fs.rmSync(flag, { force: true });
  }
  assert.equal(reviews(), before + 1);
  assert.match(t.posts.at(-1)!, /Review — order-cancellation \(follow-up\)\*\* · PASS/);
  await t.run("review"); // a green review on an unchanged tree is final again
  assert.match(t.notes.at(-1)!, /Nothing changed since the last review \(pass\)/);
});

/* A finding filed against the spec: in SPEC(), line 9 is "Refunds." under "## Out of scope". */
const SPEC_FINDING = { priority: "P3", file: specRel, line: 9, title: "Out of scope must name partial refunds", fix: "Say: Refunds, partial or full." };

/** A built and reviewed spec whose review left one finding against the spec and one P3 nit in the code. */
const reviewedWithSpecFinding = async () => {
  const t = setup({ verify: "true" });
  await written(t);
  t.agent.script = diligent;
  await t.run("build");
  t.reviewer.review = [SPEC_FINDING, { priority: "P3", file: "src/order.ts", line: 3, title: "a nit in the code" }];
  await t.run("review");
  return t;
};

test("fix: a spec finding is open at any priority; a P3 nit in the code is numbered, and /pb:fix takes it only by its number", async () => {
  const t = await reviewedWithSpecFinding();
  const post = t.posts.at(-1)!;
  assert.match(post, /\n1\. \[P3\] \.pi\/pb\/specs\/order-cancellation\/spec\.md:9 — Out of scope must name partial refunds/);
  assert.match(post, /P3 nits — left out of the suggested \/pb:fix: add their numbers to fix them too\n\n2\. \[P3\] src\/order\.ts:3 — a nit in the code/);
  assert.deepEqual(t.progress("order-cancellation").review.findings.map((f: Finding) => f.title), ["Out of scope must name partial refunds", "a nit in the code"]);
  // A bare /pb:fix takes the open findings only; the nit's number takes the nit.
  const seeds: string[] = [];
  t.agent.script = async (text) => {
    if (text.startsWith("[pb:fix")) seeds.push(text);
  };
  await t.run("fix", "order-cancellation");
  assert.match(seeds.at(-1)!, /Out of scope must name partial refunds/);
  assert.doesNotMatch(seeds.at(-1)!, /a nit in the code/);
  await t.run("fix", "order-cancellation 2");
  assert.match(seeds.at(-1)!, /a nit in the code/);
  assert.doesNotMatch(seeds.at(-1)!, /Out of scope must name partial refunds/);
});

/** The lap a spec finding gets: it rewrites the line the finding points at, as its Fix says. */
const fixesTheSpecLine = async (text: string, tool: (name: string, params: object) => Promise<{ error?: string }>) => {
  if (!text.startsWith("[pb:fix order-cancellation]")) return;
  const edit = await tool("pb_update_spec", { section: "Out of scope", mode: "edit", old: "Refunds.", new: "Refunds, partial or full." });
  assert.equal(edit.error, undefined, edit.error ?? "");
  await tool("pb_fix_done", { fixed: [1], skipped: [], untested: [{ finding: 1, why: "a spec line" }], tests: "none: a spec line" });
};

test("fix: a spec finding's lap edits the section it points at and nothing else, and pb re-approves that edit, showing its diff", async () => {
  const t = await reviewedWithSpecFinding();
  let goalRefusal: string | undefined;
  t.agent.script = async (text, tool) => {
    if (text.startsWith("[pb:fix order-cancellation]")) goalRefusal = (await tool("pb_update_spec", { section: "Goal", mode: "edit", old: "Cancel orders.", new: "Cancel any order." })).error;
    await fixesTheSpecLine(text, tool);
  };
  await t.run("fix", "order-cancellation 1");
  assert.match(goalRefusal ?? "", /may change only order-cancellation's Design, Decisions and Findings, and "out of scope" for the findings filed against the spec/);
  assert.match(t.read(specRel), /## Goal\nCancel orders\.\n## Out of scope\nRefunds, partial or full\./);
  // No question: the edit you asked for by number is approved, and the summary shows it and how to undo it.
  assert.ok(!t.selectTitles.some((x) => /^Re-approve/.test(x)), t.selectTitles.join("\n"));
  const summary = t.posts.find((x) => x.includes("**Spec updated and re-approved: ## Out of scope (−1 +1).**"))!;
  assert.ok(summary, t.posts.join("\n---\n"));
  assert.match(summary, /```diff\n- Refunds\.\n\+ Refunds, partial or full\.\n```/);
  assert.match(summary, /\*\*If you don't agree with them:\*\*\n- The wording only: `\/pb:fix order-cancellation 1 <how to word it>` runs a short lap on the same finding;/);
  assert.match(summary, /- The whole fix run: `\/pb:undo` puts back the spec and the code/);
  assert.equal(t.progress("order-cancellation").approval.contractHash, contractHash(t.read(specRel)));
  // Wording fixed after a PASS, and nothing but prose changed: the PASS stands, so the commit is next, not a review.
  assert.match(summary, /\*\*Next:\*\* `\/pb:commit order-cancellation`, then `\/pb:archive order-cancellation`\. Only wording changed after a PASS, so no new review is needed/);
  assert.ok(t.selectTitles.some((x) => /^Wording fixed for order-cancellation: .*The review's PASS stands\. Commit now\?/.test(x)), t.selectTitles.join("\n"));
  assert.ok(!t.selectTitles.some((x) => /Review them now\?/.test(x)));
  assert.equal(t.stat.editorText, "/pb:commit order-cancellation"); // Enter took it: one more Enter commits
  assert.deepEqual(t.progress("order-cancellation").review.settled, [1]); // no longer open, still numbered
});

test("fix: a spec finding unlocks every spec line it cites, an approved decision among them, and nothing another file's line names", async () => {
  const t = await reviewedWithSpecFinding();
  // One stale rule stated in three places: Out of scope (its own line, 9), an approved decision (:11) and Contracts
  // (spec.md:18). src/order.ts:7 is the code's line 7, not the spec's Goal.
  const progress = t.progress("order-cancellation");
  progress.review.findings[0] = { ...SPEC_FINDING, fix: "Say: Refunds, partial or full. Reword the decision at :11 and the contract at spec.md:18 to match; src/order.ts:7 already does." };
  fs.writeFileSync(path.join(t.repo, ".pi/pb/specs/order-cancellation/progress.json"), JSON.stringify(progress));
  const refused: Record<string, string | undefined> = {};
  t.agent.script = async (text, tool) => {
    if (!text.startsWith("[pb:fix order-cancellation]")) return;
    const edit = async (section: string, old: string, now: string) => (await tool("pb_update_spec", { section, mode: "edit", old, new: now })).error;
    refused.goal = await edit("Goal", "Cancel orders.", "Cancel any order.");
    refused.scope = await edit("Out of scope", "Refunds.", "Refunds, partial or full.");
    refused.decision = await edit("Decisions", "Only PENDING orders can be cancelled", "Only PENDING orders, refunded in part or in full, can be cancelled");
    refused.contract = await edit("Contracts", "no shared seams", "no shared seams, refunds included,");
    await tool("pb_fix_done", { fixed: [1], skipped: [], untested: [{ finding: 1, why: "spec lines" }], tests: "none: spec lines" });
  };
  await t.run("fix", "order-cancellation 1");
  assert.match(refused.goal ?? "", /may change only order-cancellation's Design, Decisions and Findings, and "out of scope", "contracts" for the findings filed against the spec/);
  assert.deepEqual([refused.scope, refused.decision, refused.contract], [undefined, undefined, undefined]);
  const spec = t.read(specRel);
  assert.match(spec, /- Only PENDING orders, refunded in part or in full, can be cancelled/);
  assert.doesNotMatch(spec, /- Only PENDING orders can be cancelled/); // reworded in place, not a second line beside it
  const summary = t.posts.find((x) => x.includes("**Spec updated and re-approved:"))!;
  assert.ok(summary, t.posts.join("\n---\n"));
  assert.match(summary, /## Out of scope \(−1 \+1\), ## Contracts \(−1 \+1\), ## Decisions \(−1\)/);
  assert.equal(t.progress("order-cancellation").approval.contractHash, contractHash(spec));
});

test("fix: a contract change beyond the sections the picked spec findings name is not approved, and no review is offered over it", async () => {
  const t = await reviewedWithSpecFinding();
  const approvedBefore = t.progress("order-cancellation").approval.contractHash;
  t.agent.script = async (text, tool) => {
    // Someone edits the Goal by hand while the lap runs: no finding you picked asked for that.
    if (text.startsWith("[pb:fix order-cancellation]")) fs.writeFileSync(path.join(t.repo, specRel), t.read(specRel).replace("Cancel orders.", "Cancel any order."));
    await fixesTheSpecLine(text, tool);
  };
  await t.run("fix", "order-cancellation 1");
  assert.equal(t.progress("order-cancellation").approval.contractHash, approvedBefore);
  const summary = t.posts.find((x) => x.includes("pb did not approve it"))!;
  assert.match(summary, /\*\*The fix changed the approved contract, and pb did not approve it\*\*: it also changed ## goal, which no spec finding you picked points at\. `\/pb:build order-cancellation` shows the change/);
  assert.match(summary, /\*\*Next:\*\* `\/pb:build order-cancellation` re-approves the revised contract/);
  // You are asked, from that diff; Enter leaves it for /pb:build.
  const asked = t.selectTitles.findIndex((x) => /^Re-approve order-cancellation's contract change\? pb did not approve it on its own: it also changed ## goal/.test(x));
  assert.ok(asked >= 0, t.selectTitles.join("\n"));
  assert.deepEqual(t.selectOptions[asked], ["Leave it for /pb:build order-cancellation", "Re-approve it"]);
  assert.ok(!t.selectTitles.some((x) => /Review them now\?/.test(x)));
});

test("fix: a contract change pb would not approve on its own is approved in place when you say so, and the next step is offered", async () => {
  const t = await reviewedWithSpecFinding();
  t.agent.script = async (text, tool) => {
    if (text.startsWith("[pb:fix order-cancellation]")) fs.writeFileSync(path.join(t.repo, specRel), t.read(specRel).replace("Cancel orders.", "Cancel any order."));
    await fixesTheSpecLine(text, tool);
  };
  t.selects.push("Re-approve it", "Later");
  await t.run("fix", "order-cancellation 1");
  assert.equal(t.progress("order-cancellation").approval.contractHash, contractHash(t.read(specRel)));
  assert.match(t.read(".pi/pb/specs/order-cancellation/approved.md"), /## Goal\nCancel any order\./);
  assert.ok(t.posts.some((x) => x.startsWith("**Spec re-approved** — the contract change in the diff above")), t.posts.join("\n---\n"));
  assert.ok(t.selectTitles.some((x) => /^Wording fixed for order-cancellation: .*Commit now\?/.test(x)), t.selectTitles.join("\n")); // prose only, after a PASS
});

test("fix: a spec edited while the re-approval question is open is not approved unseen", async () => {
  const t = await reviewedWithSpecFinding();
  const approvedBefore = t.progress("order-cancellation").approval.contractHash;
  t.agent.script = async (text, tool) => {
    if (text.startsWith("[pb:fix order-cancellation]")) fs.writeFileSync(path.join(t.repo, specRel), t.read(specRel).replace("Cancel orders.", "Cancel any order."));
    await fixesTheSpecLine(text, tool);
  };
  t.selects.push("Re-approve it");
  process.env.MOCK_SELECT_TOUCH = path.join(t.repo, specRel); // saved while the dialog is open
  try {
    await t.run("fix", "order-cancellation 1");
  } finally {
    delete process.env.MOCK_SELECT_TOUCH;
  }
  assert.equal(t.progress("order-cancellation").approval.contractHash, approvedBefore);
  assert.ok(t.notes.some((x) => /Not re-approved: order-cancellation's spec changed while the question was open/.test(x)), t.notes.join("\n"));
  assert.ok(!t.selectTitles.some((x) => /Review them now\?/.test(x)));
});

test("fix: a spec finding that names a section in words unlocks it, so rewording an approved decision there is approved with the rest", async () => {
  const t = await reviewedWithSpecFinding();
  const progress = t.progress("order-cancellation");
  progress.review.findings[0] = { ...SPEC_FINDING, fix: "Say: Refunds, partial or full. Then retire the Decisions line about PENDING orders to match." };
  fs.writeFileSync(path.join(t.repo, ".pi/pb/specs/order-cancellation/progress.json"), JSON.stringify(progress));
  let reworded: string | undefined = "not called";
  let direct: string | undefined;
  t.agent.script = async (text, tool) => {
    if (!text.startsWith("[pb:fix order-cancellation]")) return;
    // Around the tool, the file is fenced: the lap writes the spec only through pb_update_spec.
    direct = (await tool("write", { path: specRel, content: "# rewritten" })).error;
    assert.equal((await tool("pb_update_spec", { section: "Out of scope", mode: "edit", old: "Refunds.", new: "Refunds, partial or full." })).error, undefined);
    reworded = (await tool("pb_update_spec", { section: "Decisions", mode: "edit", old: "Only PENDING orders can be cancelled", new: "Only PENDING orders, refunded in part or in full, can be cancelled" })).error;
    await tool("pb_fix_done", { fixed: [1], skipped: [], untested: [{ finding: 1, why: "spec lines" }], tests: "none: spec lines" });
  };
  await t.run("fix", "order-cancellation 1");
  assert.match(direct ?? "", /This fix lap changes order-cancellation's spec only through pb_update_spec/);
  assert.equal(reworded, undefined);
  assert.ok(!t.selectTitles.some((x) => /^Re-approve/.test(x)), t.selectTitles.join("\n")); // approved without a question
  assert.ok(t.posts.some((x) => x.includes("**Spec updated and re-approved:")), t.posts.join("\n---\n"));
  assert.equal(t.progress("order-cancellation").approval.contractHash, contractHash(t.read(specRel)));
});

test("fix: a lap keeps the spec's Findings true to the code it changed, and pb approves that without asking", async () => {
  const t = setup({ verify: "true" });
  await written(t, SPEC().replace("## Out of scope", "## Findings\n- Cancellation lives in the order service.\n## Out of scope"));
  t.agent.script = diligent;
  await t.run("build");
  t.reviewer.review = [{ priority: "P2", file: "src/order.ts", line: 3, title: "cancel belongs on the aggregate", fix: "Move cancel() onto Order" }];
  await t.run("review");
  // The brief asks for the sweep: every changed name searched in the spec and AGENTS.md before the report.
  let brief = "";
  t.agent.script = async (text, tool) => {
    if (!text.startsWith("[pb:fix order-cancellation]")) return;
    brief = text;
    const edit = await tool("pb_update_spec", { section: "Findings", mode: "edit", old: "lives in the order service", new: "lives on the Order aggregate" });
    assert.equal(edit.error, undefined, edit.error ?? "");
    await tool("pb_fix_done", { fixed: [1], skipped: [], untested: [{ finding: 1, why: "a move" }], tests: "none: a move" });
  };
  await t.run("fix", "order-cancellation 1");
  assert.match(brief, /search the whole spec and AGENTS\.md for each \(grep\), and correct every line that no longer says what the code does/);
  assert.match(t.read(specRel), /- Cancellation lives on the Order aggregate\./);
  assert.ok(!t.selectTitles.some((x) => /^Re-approve/.test(x)), t.selectTitles.join("\n"));
  assert.ok(t.posts.some((x) => x.includes("**Spec updated and re-approved: ## Findings (−1 +1).**")), t.posts.join("\n---\n"));
  assert.equal(t.progress("order-cancellation").approval.contractHash, contractHash(t.read(specRel)));
});

test("review: the next step is one Enter — CHANGES NEEDED offers the fix, a PASS the commit — and Later leaves nothing", async () => {
  const t = setup({ verify: "true" });
  await written(t);
  t.agent.script = diligent;
  await t.run("build");
  t.reviewer.review = CHANGES;
  await t.run("review");
  assert.match(t.selectTitles.at(-1)!, /^The review of order-cancellation needs changes\. Fix them now\? The command goes into the editor: Enter runs it\.$/);
  assert.deepEqual(t.selectOptions.at(-1), ["Fix findings 1 2 now", "Later"]);
  assert.equal(t.stat.editorText, "/pb:fix order-cancellation 1 2"); // Enter: the command waits for one more Enter

  t.stat.editorText = "";
  t.reviewer.review = [];
  fs.writeFileSync(path.join(t.repo, "T1.txt"), "fixed");
  t.selects.push("Later");
  await t.run("review");
  assert.match(t.selectTitles.at(-1)!, /^The review of order-cancellation passed\. Commit it now\?/);
  assert.deepEqual(t.selectOptions.at(-1), ["Commit now", "Later"]);
  assert.equal(t.stat.editorText, "", "Later leaves nothing in the editor, and nothing runs");
});

test("review: a PASS whose open findings are only wording says fixing them is optional and needs no new review", async () => {
  const t = await reviewedWithSpecFinding();
  const post = t.posts.at(-1)!;
  assert.match(post, /\*\*Next:\*\* `\/pb:commit order-cancellation`[^\n]*What is left is wording only, so fixing it is optional: `\/pb:fix order-cancellation 1` fixes it, and needs no new review after\./);
  assert.deepEqual(t.selectOptions.at(-1), ["Commit now", "Fix finding 1 first", "Later"]);
});

test("fix: a finding a wording fix settled is no longer open: a bare /pb:fix and the archive leave it out", async () => {
  const t = await reviewedWithSpecFinding();
  t.agent.script = fixesTheSpecLine;
  await t.run("fix", "order-cancellation 1");
  assert.deepEqual(t.progress("order-cancellation").review.settled, [1]);
  const { owedOnArchive } = await import("../extensions/pb/archive.ts");
  assert.deepEqual(owedOnArchive(t.progress("order-cancellation")), []);
  // Only the code nit (#2) is left, and a nit is never taken by default.
  await t.run("fix", "order-cancellation");
  assert.match(t.notes.at(-1)!, /Only P3 nits are left for `order-cancellation`/);
});

test("fix: a wording fix after CHANGES NEEDED is still reviewed: only a PASS stands without one", async () => {
  const t = await reviewedWithSpecFinding();
  const p = t.progress("order-cancellation");
  p.review.verdict = "changes_needed";
  fs.writeFileSync(path.join(t.repo, ".pi/pb/specs/order-cancellation/progress.json"), JSON.stringify(p));
  t.agent.script = fixesTheSpecLine;
  await t.run("fix", "order-cancellation 1");
  assert.ok(t.selectTitles.some((x) => /^Fixes for order-cancellation are done: .*Review them now\?/.test(x)), t.selectTitles.join("\n"));
  assert.ok(!t.selectTitles.some((x) => /^Wording fixed/.test(x)));
  assert.equal(t.progress("order-cancellation").review.settled, undefined);
});

test("commit: a reviewed spec, once committed, offers the archive as one Enter; a spec not yet reviewed does not", async () => {
  const t = setup({ verify: "true" });
  await written(t);
  t.agent.script = diligent;
  await t.run("build");
  t.editors.push((prefill) => prefill);
  await t.run("commit"); // built, never reviewed: the review is next, not the archive
  assert.ok(!t.selectTitles.some((x) => /Archive it now\?/.test(x)), t.selectTitles.join("\n"));
  fs.writeFileSync(path.join(t.repo, "T1.txt"), "polished");
  await t.run("review"); // its "Commit now?" takes Enter: the command waits in the editor
  assert.equal(t.stat.editorText, "/pb:commit order-cancellation");
  t.editors.push((prefill) => prefill);
  await t.run("commit");
  assert.match(t.posts.at(-1)!, /^\*\*✅ Committed\*\*/);
  assert.match(t.selectTitles.at(-1)!, /^order-cancellation is reviewed and committed\. Archive it now\?/);
  assert.equal(t.stat.editorText, "/pb:archive order-cancellation");
});

test("commit: removing the file-list marker cancels instead of committing every offered file", async () => {
  const t = setup();
  await written(t);
  fs.writeFileSync(path.join(t.repo, "T1.txt"), "x");
  t.editors.push((prefill) => prefill.slice(0, prefill.indexOf("# Files to commit")));
  await t.run("commit", "order-cancellation");
  assert.match(t.notes.at(-1)!, /file-list marker was removed/);
  assert.equal(t.events("order-cancellation").some((e: any) => e.type === "commit"), false);
  assert.match(execSync("git status --porcelain", { cwd: t.repo, encoding: "utf8" }), /T1\.txt/);
});

test("commit: a repo that refuses its commit is named, and the repos that did commit are recorded", async () => {
  const t = setup();
  process.chdir(t.repo);
  const sibling = fs.mkdtempSync(path.join(path.dirname(fs.realpathSync(t.repo)), "pb-sib-"));
  const sibName = path.basename(sibling);
  try {
    execSync("git init -q && git config user.email t@t && git config user.name t && echo base > README && git add . && git commit -qm base", { cwd: sibling, shell: "/bin/sh" });
    const hook = path.join(sibling, ".git/hooks/pre-commit");
    fs.writeFileSync(hook, "#!/bin/sh\nexit 1\n");
    fs.chmodSync(hook, 0o755);
    const name = "order-cancellation";
    await t.callTool("pb_write_spec", { name, content: SPEC().replace("Depends on: none", `Depends on: none\nAlso changes: ../${sibName}`) });
    const { Store } = await import("../extensions/pb/store.ts");
    const store = new Store(t.repo);
    store.saveProgress({ ...store.progress(name)!, phase: "reviewed", review: { verdict: "pass", findings: [] } as any });
    fs.appendFileSync(path.join(store.specDir(name), "events.jsonl"), `${JSON.stringify({ at: "2026-01-01T00:00:00Z", type: "review", verdict: "pass" })}\n`);
    fs.writeFileSync(path.join(t.repo, "T1.txt"), "x");
    fs.writeFileSync(path.join(sibling, "front.txt"), "x");
    t.editors.push((prefill) => prefill);

    await t.run("commit", name);
    const committed = t.events(name).filter((e: any) => e.type === "commit").at(-1);
    assert.ok(committed, "the project's commit is recorded even though the sibling failed");
    assert.deepEqual(committed.failed, [`../${sibName}`]);
    assert.match(t.posts.at(-1)!, /\*\*⚠ Partly committed\*\*[\s\S]*still uncommitted/);
    assert.match(t.posts.at(-1)!, new RegExp(sibName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    assert.match(t.posts.at(-1)!, /\/pb:archive/, "whereNext follows the recorded commit, not the failed one");
  } finally {
    fs.rmSync(sibling, { recursive: true, force: true });
  }
});

test("fix: with nobody there, the follow-up review starts itself after reviewAfterBuildSec", async () => {
  const t = await reviewedWithSpecFinding();
  const reviews = () => t.posts.filter((x) => /Review — order-cancellation/.test(x)).length;
  const before = reviews();
  fs.writeFileSync(path.join(t.repo, ".pi/pb/config.json"), JSON.stringify({ ...JSON.parse(t.read(".pi/pb/config.json")), reviewAfterBuildSec: 0.001 }));
  t.agent.script = async (text, tool) => {
    // The lap changes code as well as the spec line, so its fixes are reviewed.
    if (text.startsWith("[pb:fix order-cancellation]")) fs.writeFileSync(path.join(t.repo, "T1.txt"), "fixed");
    await fixesTheSpecLine(text, tool);
  };
  await t.run("fix", "order-cancellation 1");
  const offered = t.selectTitles.findIndex((x) => /^Fixes for order-cancellation are done: .*Review them now\? With no answer, pb starts the review in <1s\.$/.test(x));
  assert.ok(offered >= 0, t.selectTitles.join("\n"));
  assert.equal(t.dialogTimeouts[offered], 1);
  assert.equal(reviews(), before + 1);
  assert.match(t.posts.filter((x) => /Review — order-cancellation/.test(x)).at(-1)!, /Review — order-cancellation \(follow-up\)/);
});

test("fix: a lap fixing only code findings can't touch the contract, even a section a spec finding elsewhere names", async () => {
  const t = setup({ verify: "true" });
  await written(t);
  // The code finding sits on the same line number as the spec finding: only the file tells them apart.
  pausedWithFindings(t, "order-cancellation", [{ priority: "P2", file: "src/order.ts", line: 9, title: "name the constant" }, SPEC_FINDING]);
  let refusal: string | undefined;
  t.agent.script = async (text, tool) => {
    if (!text.startsWith("[pb:fix order-cancellation]")) return;
    refusal = (await tool("pb_update_spec", { section: "Out of scope", mode: "edit", old: "Refunds.", new: "Nothing." })).error;
    await tool("pb_fix_done", { fixed: [], skipped: [], open: [1], tests: "none" });
  };
  await t.run("fix", "order-cancellation 1"); // the code finding only
  assert.match(refusal ?? "", /may change only order-cancellation's Design, Decisions and Findings\. A finding that needs any other part of the contract/);
  assert.match(t.read(specRel), /## Out of scope\nRefunds\.\n/);
});

