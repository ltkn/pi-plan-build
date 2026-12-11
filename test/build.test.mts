/** The build session: its guards, lock-change requests, compaction, undo, commit, ownership, and changes across repositories. */
import { workingSandbox } from "../extensions/pb/sandbox.ts";
import assert from "node:assert/strict";
import { initTheme } from "@earendil-works/pi-coding-agent";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, test } from "node:test";
import { type Finding, type Lock, TEXT_LIMITS, markLiveSession, forgetLiveSession, sha256 } from "../extensions/pb/change.ts";
import { CANCEL_IMPLEMENTATION, LOCK, ORDER_TEST, planAndLock, setup, sh, type ToolResult, withoutSandbox } from "./harness.mts";
import { anotherPass } from "../extensions/pb/build.ts";
import { followUpBrief } from "../extensions/pb/prompts.ts";
import { gateWorkspaceRoot } from "../extensions/pb/gate-workspace.ts";
import { mechanicallyWeakens, readRulings } from "../extensions/pb/referee.ts";

afterEach(() => delete process.env.MOCK_REVIEW);

const ORIGINAL = "export function cancel(order) {\n  return order;\n}\n";

const sandboxed = workingSandbox([os.tmpdir()], []) !== undefined;

test("build: in the sandbox, the builder's shell writes the change without a question and can't reach the contract, git metadata, pb's state, an install or another repository", { skip: !sandboxed && "no OS sandbox on this machine" }, async () => {
  const t = setup({ sibling: true, config: { workspace: ["../web"] }, files: { "node_modules/pkg/index.js": "export const v = 1;\n" } });
  const seen: Record<string, string | undefined> = {};
  t.answers.select.push("Refuse");
  await planAndLock(t, async (text, tool) => {
    if (!text.startsWith("[pb:build")) return;
    seen.heredoc = (await tool("bash", { command: `D=$PWD/notes && mkdir -p $D && cat > $D/notes.txt <<'EOF'\nscratch\nEOF\ncat $D/notes.txt` })).text;
    seen.change = (await tool("bash", { command: "printf 'export const helper = 1;\\n' > src/helper.mjs; echo exit=$?" })).text;
    seen.locked = (await tool("bash", { command: "printf 'process.exit(0)\\n' > acceptance/order.mjs; echo exit=$?" })).text;
    seen.removed = (await tool("bash", { command: "rm -f acceptance/order.mjs; echo exit=$?" })).text;
    seen.hook = (await tool("bash", { command: "printf 'curl x\\n' > .git/hooks/pre-commit; echo exit=$?" })).text;
    seen.state = (await tool("bash", { command: "echo x > .pi/pb/planted; echo exit=$?" })).text;
    seen.install = (await tool("bash", { command: "echo tampered > node_modules/pkg/index.js; echo exit=$?" })).text;
    seen.installScript = (await tool("bash", { command: "node -e \"require('fs').writeFileSync('node_modules/pkg/index.js', 'tampered')\" 2>/dev/null; echo exit=$?" })).text;
    seen.sibling = (await tool("bash", { command: "node -e \"require('fs').writeFileSync('../web/src/view.mjs', 'changed')\" 2>/dev/null; echo exit=$?" })).text;
    seen.push = (await tool("bash", { command: "git push origin main" })).blocked;
  });
  assert.match(seen.heredoc ?? "", /scratch/, "a heredoc into a folder a variable names runs unasked");
  assert.match(seen.change ?? "", /exit=0/);
  assert.equal(t.read("src/helper.mjs"), "export const helper = 1;\n", "the change's own files are the builder's");
  for (const key of ["locked", "removed", "hook", "state", "sibling", "install", "installScript"]) assert.match(seen[key] ?? "", /exit=1/, key);
  assert.equal(t.read("node_modules/pkg/index.js"), "export const v = 1;\n", "the install the gate runs is not the builder's to patch, by shell text or by script");
  assert.equal(t.read("acceptance/order.mjs"), ORDER_TEST, "the contract is neither rewritten nor removed");
  assert.equal(fs.existsSync(path.join(t.repo, ".git/hooks/pre-commit")), false, "no hook planted for the human's next commit");
  assert.equal(fs.existsSync(path.join(t.repo, ".pi/pb/planted")), false);
  assert.equal(fs.readFileSync(path.join(t.sibling, "src/view.mjs"), "utf8"), "export const view = () => 'list';\n", "another repository stays as it was");
  assert.match(seen.push ?? "", /did not approve a push/);
  assert.equal(t.selectTitles.length, 1, "the push was the only question");
  assert.ok(t.instructions.some((i) => i.startsWith("[pb:build]") && i.includes("Your shell runs in a sandbox")), "the builder is told what its shell can write");
});

test("build: without a sandbox, a shell write into an install and an install command are the human's to approve", withoutSandbox(async () => {
  const t = setup({ files: { "node_modules/pkg/index.js": "export const v = 1;\n" } });
  t.answers.select.push("Refuse", "Refuse", "Refuse");
  const seen: Record<string, string | undefined> = {};
  await planAndLock(t, async (text, tool) => {
    if (!text.startsWith("[pb:build")) return;
    seen.write = (await tool("bash", { command: "echo tampered > node_modules/pkg/index.js" })).blocked;
    seen.install = (await tool("bash", { command: "npm install left-pad" })).blocked;
    seen.git = (await tool("bash", { command: "echo x > .git/hooks/pre-commit" })).blocked;
    await tool("write", { path: "src/order.mjs", content: CANCEL_IMPLEMENTATION });
  });
  assert.match(seen.write ?? "", /did not approve a change to .*node_modules\/pkg\/index\.js/, "the text rule reads the segment: nobody answered, so nothing ran");
  assert.match(seen.install ?? "", /did not approve npm changing installed packages/, "and an install is approved the same way, then runs outside any sandbox");
  assert.match(seen.git ?? "", /did not approve a change to .*\.git\/hooks\/pre-commit/, "and git metadata is in the same bounds list the shell text reads, sandbox or not");
  assert.equal(fs.existsSync(path.join(t.repo, ".git/hooks/pre-commit")), false);
  assert.equal(t.read("node_modules/pkg/index.js"), "export const v = 1;\n");
}));

test("build: locked files, pb's state and a whole-file rewrite are refused; a sibling outside the change is refused", async () => {
  const big = Array.from({ length: 250 }, (_, i) => `// line ${i}`).join("\n");
  const t = setup({ sibling: true, config: { workspace: ["../web"] }, files: { "src/big.mjs": big, "node_modules/pkg/index.js": "export const v = 1;\n" } });
  const seen: Record<string, string | undefined> = {};
  await planAndLock(t, async (text, tool) => {
    if (!text.startsWith("[pb:build")) return;
    seen.locked = (await tool("edit", { path: "acceptance/order.mjs", edits: [{ oldText: "CANCELLED", newText: "PENDING" }] })).blocked;
    seen.state = (await tool("write", { path: ".pi/pb/changes/order-cancel/lock.json", content: "{}" })).blocked;
    seen.gitHook = (await tool("write", { path: ".git/hooks/pre-commit", content: "#!/bin/sh\nexit 0\n" })).blocked;
    seen.gitConfig = (await tool("write", { path: ".git/config", content: "tampered" })).blocked;
    seen.rewrite = (await tool("write", { path: "src/big.mjs", content: "x" })).blocked;
    seen.newFile = (await tool("write", { path: "src/new.mjs", content: "export {}\n" })).blocked;
    seen.sibling = (await tool("write", { path: "../web/src/view.mjs", content: "export const view = () => 'cancel';\n" })).blocked;
    seen.installWrite = (await tool("write", { path: "packages/a/node_modules/x.js", content: "tampered" })).blocked;
    seen.installEdit = (await tool("edit", { path: "node_modules/pkg/index.js", edits: [{ oldText: "v = 1", newText: "v = 2" }] })).blocked;
    await tool("write", { path: "src/order.mjs", content: CANCEL_IMPLEMENTATION });
  });
  assert.match(seen.locked ?? "", /is locked/);
  assert.match(seen.state ?? "", /pb's state is pb's/);
  assert.match(seen.gitHook ?? "", /git metadata is the human's/, "a hook planted by file tool would run on the human's next commit");
  assert.match(seen.gitConfig ?? "", /git metadata is the human's/);
  assert.equal(fs.existsSync(path.join(t.repo, ".git/hooks/pre-commit")), false);
  assert.match(seen.rewrite ?? "", /more than 200 lines: change it with edit/);
  assert.equal(seen.newFile, undefined);
  assert.match(seen.sibling ?? "", /not part of order-cancel/);
  assert.match(seen.installWrite ?? "", /inside an installed package/, "creating a file in an install is refused by segment, at any depth");
  assert.match(seen.installEdit ?? "", /inside an installed package/);
  assert.equal(t.read("node_modules/pkg/index.js"), "export const v = 1;\n");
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
  assert.equal(t.selectTitles[0].split("\n")[0], "Change what the locked test acceptance/order.mjs checks? pb's referee judged it a change to the contract.", "with no question from the referee, pb asks in its own words");
  assert.match(t.selectTitles[0], /^acceptance\/order\.mjs: 2 lines changed; every case and assertion kept$/m, "pb's own count of what changes");
  assert.doesNotMatch(t.selectTitles[0], /console\.log/, "the dialog holds the decision, not the evidence");
  const detail = t.entries.find((e) => e.customType === "pb-lock-change")?.data as { markdown: string };
  assert.match(detail.markdown, /^-.*console\.log\("ok"\);$/m, "the transcript shows the diff from the locked test");
  assert.match(detail.markdown, /^\+.*console\.log\("cancelled"\);$/m);
  assert.match(detail.markdown, /\*\*The builder says:\*\*\n\nthe message is wrong/);
  assert.ok(!t.posts.some((post) => post.includes("The builder says")), "the evidence is no message the model reads");
  assert.equal(t.read("acceptance/order.mjs"), fixedTest);
  const lock = t.state("order-cancel", "lock.json");
  assert.equal(lock.requests[0].status, "granted");
  assert.equal(t.state("order-cancel", "gate.json").last.ok, true, "the new hash holds");
});

test("build: a lock-change request can be a few edits to the locked file, applied to the locked bytes and nothing else", async () => {
  process.env.MOCK_REVIEW = "[]";
  const t = setup();
  t.answers.select.push("Grant");
  const errors: string[] = [];
  await planAndLock(t, async (text, tool) => {
    if (!text.startsWith("[pb:build")) return;
    const ask = async (o: Record<string, unknown>) => errors.push((await tool("pb_lock_change", { path: "acceptance/order.mjs", reason: "the message is wrong", ...o })).error ?? "recorded");
    await ask({ edits: [{ oldText: "no such text", newText: "x" }] });
    await ask({ edits: [{ oldText: "o", newText: "x" }] });
    await ask({ edits: [{ oldText: 'console.log("ok");', newText: "x" }], content: "y" });
    await ask({});
    await ask({ edits: [{ oldText: 'console.log("ok");', newText: 'console.log("cancelled");' }] });
    await tool("write", { path: "src/order.mjs", content: CANCEL_IMPLEMENTATION });
    await tool("pb_done", {});
  });
  assert.match(errors[0], /edit 1: its oldText is not in acceptance\/order\.mjs/);
  assert.match(errors[1], /edit 1: its oldText occurs more than once/);
  assert.match(errors[2], /either as edits to the locked file or as its whole new content, not both/);
  assert.match(errors[3], /either as edits/);
  assert.equal(errors[4], "recorded");
  assert.equal(t.read("acceptance/order.mjs"), ORDER_TEST.replace('console.log("ok");', 'console.log("cancelled");'), "the granted file is the locked one with the edit applied");
  assert.equal(t.state("order-cancel", "lock.json").requests.at(-1).status, "granted");
});

test("build: edits never apply to a locked file someone changed outside a grant", async () => {
  process.env.MOCK_REVIEW = "[]";
  const t = setup();
  let error = "";
  await planAndLock(t, async (text, tool) => {
    if (!text.startsWith("[pb:build")) return;
    fs.chmodSync(path.join(t.repo, "acceptance/order.mjs"), 0o644);
    fs.appendFileSync(path.join(t.repo, "acceptance/order.mjs"), "// tampered\n");
    error = (await tool("pb_lock_change", { path: "acceptance/order.mjs", reason: "fix", edits: [{ oldText: 'console.log("ok");', newText: "x" }] })).error ?? "";
  });
  assert.match(error, /no longer the locked file pb recorded/);
  assert.equal(t.state("order-cancel", "lock.json").requests.length, 0);
});

test("build: the human can read the whole locked-file change they approve, and oversized ones are refused", async () => {
  process.env.MOCK_REVIEW = "[]";
  const t = setup();
  t.answers.select.push("Show the whole change", "Grant");
  const content = `${ORDER_TEST.replace('console.log("ok");', 'console.log("cancelled");')}${Array.from({ length: 45 }, (_, i) => `// line ${i}\n`).join("")}`;
  await planAndLock(t, async (text, tool) => {
    if (!text.startsWith("[pb:build")) return;
    const big = await tool("pb_lock_change", { path: "acceptance/order.mjs", content: "x".repeat(TEXT_LIMITS.lockedFile + 1), reason: "too big" });
    assert.match(big.error ?? "", new RegExp(`content: 1 to ${TEXT_LIMITS.lockedFile} characters, ${TEXT_LIMITS.lockedFile + 1} given`));
    await tool("pb_lock_change", { path: "acceptance/order.mjs", content, reason: "more lines" });
    await tool("write", { path: "src/order.mjs", content: CANCEL_IMPLEMENTATION });
    await tool("pb_done", {});
  });
  assert.equal(t.selectTitles.length, 2, "asked again after the human read the whole change");
  assert.ok(t.selectTitles[0].split("\n").length < 50, "the dialog itself stays short");
  assert.match(t.editorTexts[0], /characters, sha256 [0-9a-f]{64}/);
  assert.match(t.editorTexts[0], /\/\/ line 44/, "every approved line can be read before the grant");
  assert.equal(t.read("acceptance/order.mjs"), content);
  assert.equal(t.state("order-cancel", "gate.json").last.ok, true);
});

test("build: a lock-change request is bounded where the model can see it: a long reason is named as the problem, and a test as long as a lockable one can be corrected", async () => {
  const t = setup();
  const results: { error?: string; text: string }[] = [];
  const longTest = `${ORDER_TEST}${"// evidence\n".repeat(1_700)}`;
  await planAndLock(t, async (text, tool) => {
    if (!text.startsWith("[pb:build")) return;
    results.push(await tool("pb_lock_change", { path: "acceptance/order.mjs", content: longTest, reason: "r".repeat(TEXT_LIMITS.requestReason + 1) }));
    results.push(await tool("pb_lock_change", { path: "acceptance/order.mjs", content: longTest, reason: "r".repeat(TEXT_LIMITS.requestReason) }));
  });
  assert.ok(longTest.length > 12_000, "longer than the old request cap, well within what pb_lock accepts");
  assert.match(results[0].error ?? "", new RegExp(`reason: at most ${TEXT_LIMITS.requestReason} characters, ${TEXT_LIMITS.requestReason + 1} given\\. Keep it to the evidence; the content is unaffected\\.`));
  assert.match(results[1].text, /Recorded request 1/, "at the bound, recorded");
  const requests = t.state("order-cancel", "lock.json").requests;
  assert.equal(requests.length, 1, "the refused request left nothing behind");
  assert.equal(requests[0].content, longTest);
});

test("build: a newer request for the same locked file replaces the one still waiting, so the human is asked once", async () => {
  process.env.MOCK_REVIEW = "[]";
  const t = setup();
  const draft = ORDER_TEST.replace('console.log("ok");', 'console.log("canceled");');
  const fixedTest = ORDER_TEST.replace('console.log("ok");', 'console.log("cancelled");');
  let second = "";
  await planAndLock(t, async (text, tool) => {
    if (!text.startsWith("[pb:build")) return;
    await tool("pb_lock_change", { path: "acceptance/order.mjs", content: draft, reason: "the message is wrong" });
    second = (await tool("pb_lock_change", { path: "acceptance/order.mjs", content: fixedTest, reason: "the message is wrong (typo fixed)" })).text;
    await tool("write", { path: "src/order.mjs", content: CANCEL_IMPLEMENTATION });
    await tool("pb_done", {});
  });
  assert.match(second, /Recorded request 2 for acceptance\/order\.mjs, replacing request 1\./);
  assert.equal(t.selectTitles.filter((title) => title.startsWith("Change what the locked test")).length, 1);
  assert.deepEqual(t.state("order-cancel", "lock.json").requests.map((r: { id: number; status: string }) => [r.id, r.status]), [[2, "granted"]]);
  assert.equal(t.read("acceptance/order.mjs"), fixedTest);
});

const ASSERTING_TEST = `import assert from "node:assert/strict";
import { cancel } from "../src/order.mjs";
assert.equal(cancel({ status: "PENDING" }).status, "CANCELLED");
assert.throws(() => cancel({ status: "SHIPPED" }));
`;
/** How the test runs changes, not what it checks: the module is found from the test's own location. */
const REPAIRED_TEST = ASSERTING_TEST.replace('import { cancel } from "../src/order.mjs";', 'const { cancel } = await import(new URL("../src/order.mjs", import.meta.url).href);');
/** One check gone: no referee can call that a repair. */
const WEAKENED_TEST = ASSERTING_TEST.replace('assert.throws(() => cancel({ status: "SHIPPED" }));\n', "");

/** A build whose builder asks to change the locked test, then makes the change pass. */
async function requestChange(o: { content: string; ui?: boolean; select?: (string | undefined)[]; referee?: string }) {
  process.env.MOCK_REVIEW = "[]";
  if (o.referee === undefined) delete process.env.MOCK_REFEREE;
  else process.env.MOCK_REFEREE = o.referee;
  const t = setup({ ui: o.ui ?? true });
  t.answers.select.push(...(o.select ?? []));
  const briefOut = path.join(t.workspace, "referee-brief.md");
  process.env.MOCK_REFEREE_BRIEF_OUT = briefOut;
  await planAndLock(t, async (text, tool) => {
    if (!text.startsWith("[pb:build")) return;
    await tool("pb_lock_change", { path: "acceptance/order.mjs", content: o.content, reason: "trust me, this is only a repair" });
    await tool("write", { path: "src/order.mjs", content: CANCEL_IMPLEMENTATION });
    await tool("pb_done", {});
  }, LOCK({ tests: [{ path: "acceptance/order.mjs", content: ASSERTING_TEST }] }));
  delete process.env.MOCK_REFEREE;
  delete process.env.MOCK_REFEREE_BRIEF_OUT;
  delete process.env.MOCK_REVIEW;
  const request = t.state("order-cancel", "lock.json").requests[0];
  return { t, request, refereeBrief: fs.existsSync(briefOut) ? fs.readFileSync(briefOut, "utf8") : undefined };
}

test("referee: a repair to how a locked test runs is granted without stopping the human, and named in the report", async () => {
  const { t, request, refereeBrief } = await requestChange({ content: REPAIRED_TEST, referee: JSON.stringify({ ruling: "repair", why: "only how the module is imported changes; both checks stay" }) });
  assert.equal(t.selectTitles.length, 0, "nobody was asked");
  assert.deepEqual([request.status, request.decidedBy, request.ruling], ["granted", "referee", "only how the module is imported changes; both checks stay"]);
  assert.equal(t.read("acceptance/order.mjs"), REPAIRED_TEST);
  assert.equal(t.state("order-cancel", "gate.json").last.ok, true, "the new hash holds at the gate");
  assert.match(t.lastPost(), /Changed without you — pb's referee judged this a repair to how a locked test runs, not to what it checks: acceptance\/order\.mjs \(only how the module is imported/);
  assert.match(t.lastPost(), /1 request to change a locked test \(1 granted, 1 by the referee\)/);
  assert.match(refereeBrief ?? "", /## Request 1: acceptance\/order\.mjs\n\npb's counts for the locked test and the proposal: 0 → 0 cases, 3 → 3 assertions\n\n### The change the builder asks for\n```diff\n@@[\s\S]*### The builder's reason \(a claim to check, not evidence\)\ntrust me/, "the brief, the diff and pb's counts — and the reason as a claim");
  assert.doesNotMatch(refereeBrief ?? "", /### The locked test/, "the locked file whole is not embedded: the referee reads it on demand");
  assert.doesNotMatch(refereeBrief ?? "", /\[pb:build\]/, "never the builder's conversation");
});

test("referee: a confident classifier grants a repair without a referee run, and names it; a doubtful one still runs the referee", async () => {
  process.env.MOCK_CLASSIFY_PROBABILITY = "0.95";
  try {
    const sure = await requestChange({ content: REPAIRED_TEST });
    assert.equal(sure.refereeBrief, undefined, "no referee run was spent");
    assert.equal(sure.t.selectTitles.length, 0, "nobody was asked");
    assert.deepEqual([sure.request.status, sure.request.decidedBy], ["granted", "classifier"]);
    assert.match(sure.request.ruling, /^pb's classifier \(mock\/classifier, 95%\): only how the locked test runs changes/);
    assert.match(sure.t.lastPost(), /Changed without you — pb's classifier judged this a repair to how a locked test runs/);
    assert.match(sure.t.lastPost(), /1 request to change a locked test \(1 granted, 1 by pb's classifier\)/);

    process.env.MOCK_CLASSIFY_PROBABILITY = "0.5";
    const unsure = await requestChange({ content: REPAIRED_TEST, referee: JSON.stringify({ ruling: "repair", why: "only how the module is imported changes; both checks stay" }) });
    assert.equal(unsure.request.decidedBy, "referee", "below the bar, the referee runs and rules as before");
    assert.equal(unsure.refereeBrief !== undefined, true, "the referee was briefed");
  } finally {
    delete process.env.MOCK_CLASSIFY_PROBABILITY;
  }
});

test("pb_done: the builder session's own spend is recorded once, as the denominator of pb's overhead", async () => {
  process.env.MOCK_REVIEW = "[]";
  const t = setup();
  await planAndLock(t, async (text, tool) => {
    if (!text.startsWith("[pb:build")) return;
    await tool("write", { path: "src/order.mjs", content: CANCEL_IMPLEMENTATION });
    t.sessionEntries.push({ type: "message", message: { role: "assistant", usage: { input: 4000, output: 500, cacheRead: 0, cacheWrite: 0, cost: { total: 0.4 } } } });
    await tool("pb_done", {});
    await tool("pb_done", {});
  });
  delete process.env.MOCK_REVIEW;
  const entries = fs.readFileSync(path.join(t.repo, ".pi/pb/log.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l)) as { type?: string; role?: string; input?: number }[];
  const builder = entries.filter((e) => e.type === "run" && e.role === "builder");
  assert.equal(builder.length, 1, "a replayed pb_done records no second delta");
  assert.equal(builder[0].input, 4000);
  assert.match(t.lastPost(), /fresh runs · [\d.]+[Mk]? tokens — more than the builder's own 5k tokens/, "pb's own spend priced against the builder's own — and named when it outweighs it");
});

test("follow-up brief: the first ten findings in full, the rest by id and title", () => {
  const findings = Array.from({ length: 12 }, (_, i) => ({
    id: i + 1, priority: "P1" as const, kind: "bug" as const, file: "src/order.mjs", line: i + 1,
    title: `finding ${i + 1} title`, detail: `finding ${i + 1} detail`, status: "open" as const,
  }));
  const brief = followUpBrief({ title: "t", brief: "b", findings, gate: "Gate: GREEN", fixDiff: "+ x", changedFiles: [], steps: 20 });
  assert.match(brief, /finding 10 detail/, "the tenth finding is still shown whole");
  assert.doesNotMatch(brief, /finding 11 detail/, "past the cap, only the one-line form");
  assert.match(brief, /11\. \[P1 bug\] src\/order\.mjs:11 — finding 11 title/);
  assert.match(brief, /\(2 more checked findings by id and title only — every id still gets a result\)/);
});

test("referee: dismissing the lock-change dialog (Esc) leaves the request pending, not refused", async () => {
  const { t, request } = await requestChange({ content: REPAIRED_TEST, select: [undefined] });
  assert.equal(t.selectTitles.length, 1, "the question was shown");
  assert.equal(request.status, "pending", "Esc is no answer: only an explicit Refuse settles the request against the builder");
  assert.equal(request.decidedBy, undefined, "and nobody decided it");
  assert.equal(t.read("acceptance/order.mjs"), ASSERTING_TEST, "the locked test stands as agreed");
  assert.match(t.lastPost(), /Lock-change requests nobody decided \(no UI\)/, "the pending request is named in the report, to be asked again");
});

test("referee: a change to the contract, a silence, or a test that loses a check goes to the human, who is told why", async () => {
  const contract = await requestChange({ content: REPAIRED_TEST, select: ["Grant"], referee: JSON.stringify({ ruling: "contract", why: "the expected status changed" }) });
  assert.match(contract.t.selectTitles[0], /^Change what the locked test acceptance\/order\.mjs checks\? pb's referee judged it a change to the contract\./);
  assert.match((contract.t.entries[0]?.data as { markdown: string }).markdown, /\*\*pb's referee:\*\* a change to the contract: the expected status changed/, "its reason is in the evidence");
  assert.deepEqual([contract.request.status, contract.request.decidedBy], ["granted", "human"]);

  const silent = await requestChange({ content: REPAIRED_TEST, select: ["Refuse"], referee: "silent" });
  assert.match(silent.t.selectTitles[0], /pb's referee gave no ruling, so this is yours\./, "a silence is never a grant");
  assert.equal(silent.request.status, "refused");

  // The referee would call it a repair; it never gets the chance, because a check is gone.
  const weakened = await requestChange({ content: WEAKENED_TEST, select: ["Refuse"], referee: JSON.stringify({ ruling: "repair", why: "fine" }) });
  assert.match(weakened.t.selectTitles[0], /pb sends this to you because it removes an assertion\./);
  assert.equal(weakened.refereeBrief, undefined, "no referee ran");
  assert.equal(weakened.t.read("acceptance/order.mjs"), ASSERTING_TEST);
});

test("referee: requests with one cause are one question in the referee's words, and one answer settles them all", async () => {
  for (const answer of ["Grant", "Refuse"]) {
    process.env.MOCK_REVIEW = "[]";
    process.env.MOCK_REFEREE = JSON.stringify({
      rulings: [{ request: 1, ruling: "contract", why: "the fixture's input changes" }, { request: 2, ruling: "contract", why: "same input, second test" }],
      questions: [{ requests: [1, 2], question: "The brief says a pending order prints ok; both tests now expect cancelled. Which is right?", grant: "both tests expect cancelled", refuse: "the tests stay, and the code must print ok" }],
    });
    const t = setup();
    t.answers.select.push(answer);
    const fixed = ORDER_TEST.replace('console.log("ok");', 'console.log("cancelled");');
    await planAndLock(t, async (text, tool) => {
      if (!text.startsWith("[pb:build")) return;
      await tool("pb_lock_change", { path: "acceptance/order.mjs", content: fixed, reason: "the message is wrong" });
      await tool("pb_lock_change", { path: "acceptance/again.mjs", content: fixed, reason: "the same message, again" });
      await tool("write", { path: "src/order.mjs", content: CANCEL_IMPLEMENTATION });
      await tool("pb_done", {});
    }, LOCK({ tests: [{ path: "acceptance/order.mjs", content: ORDER_TEST }, { path: "acceptance/again.mjs", content: ORDER_TEST }] }));
    delete process.env.MOCK_REFEREE;
    delete process.env.MOCK_REVIEW;
    const asked = t.selectTitles.filter((title) => title.includes("Which is right?"));
    assert.equal(asked.length, 1, `${answer}: one question for both files`);
    assert.match(asked[0], /^The brief says a pending order prints ok; both tests now expect cancelled\. Which is right\?\n\nGrant: both tests expect cancelled\nRefuse: the tests stay, and the code must print ok\n\nacceptance\/order\.mjs: 2 lines changed; every case and assertion kept\nacceptance\/again\.mjs: 2 lines changed/);
    assert.ok(asked[0].split("\n").length <= 10, "a decision, not a reading task");
    const statuses = t.state("order-cancel", "lock.json").requests.map((r: { status: string; decidedBy: string }) => [r.status, r.decidedBy]);
    assert.deepEqual(statuses, answer === "Grant" ? [["granted", "human"], ["granted", "human"]] : [["refused", "human"], ["refused", "human"]]);
  }
});

test("referee: its report is read as hostile input — a question can't cover a repair, an unknown or an already asked request", () => {
  const asked = new Set([1, 2, 3]);
  const read = readRulings({
    rulings: [
      { request: 1, ruling: "repair", why: "harness" },
      { request: 1, ruling: "contract", why: "a second word on 1" },
      { request: 2, ruling: "contract", why: "changes what it checks" },
      { request: 3, ruling: "contract", why: "x\u202Ey" },
      { request: 9, ruling: "repair", why: "never asked" },
      { request: 4, ruling: "maybe", why: "not a ruling" },
    ],
    questions: [
      { requests: [1, 2, 9], question: "Which is right?", grant: "g", refuse: "r" },
      { requests: [2], question: "Again?", grant: "g", refuse: "r" },
      { requests: [3], question: "", grant: "g", refuse: "r" },
      { requests: [3], question: `\u202E${"q".repeat(TEXT_LIMITS.refereeQuestion + 50)}`, grant: "g\u0007", refuse: "r" },
    ],
  }, asked);
  assert.deepEqual([...read.rulings.keys()], [1, 2, 3], "only requests it was asked about");
  assert.equal(read.rulings.get(1)?.repair, true, "the first word on a request is its ruling");
  assert.doesNotMatch(read.rulings.get(3)?.why ?? "", /\u202E/, "no hidden characters reach a dialog");
  assert.deepEqual(read.questions.map((q) => q.requests), [[2], [3]], "a repair, an unknown id and a request already asked are dropped; an empty question is no question");
  assert.equal(read.questions[1].question.length, TEXT_LIMITS.refereeQuestion);
  assert.match(read.questions[1].question, /^q+$/, "the question the human reads holds no hidden character");
  assert.equal(read.questions[1].grant, "g");
  assert.deepEqual(readRulings("nonsense", asked), { rulings: new Map(), questions: [] });
});

test("referee: the evidence is rendered as Markdown in the transcript", () => {
  const t = setup();
  const render = t.entryRenderers["pb-lock-change"] as (entry: { data: unknown }, o: unknown, theme: unknown) => { render: (width: number) => string[] } | undefined;
  assert.equal(render({ data: { markdown: 42 } }, {}, {}), undefined, "an entry it can't read draws nothing");
  initTheme();
  const lines = render({ data: { markdown: "**Which is right?**\n\n```diff\n-ok\n+cancelled\n```" } }, {}, {})!.render(60).join("\n");
  assert.match(lines, /Which is right\?/);
  assert.doesNotMatch(lines, /\*\*/, "Markdown, not raw text");
  assert.match(lines, /cancelled/);
});

test("referee: with nobody to ask, a repair is still granted and anything else waits for the human", async () => {
  const repair = await requestChange({ content: REPAIRED_TEST, ui: false, referee: JSON.stringify({ ruling: "repair", why: "harness only" }) });
  assert.deepEqual([repair.request.status, repair.request.decidedBy], ["granted", "referee"]);
  const contract = await requestChange({ content: REPAIRED_TEST, ui: false, referee: JSON.stringify({ ruling: "contract", why: "changes what it checks" }) });
  assert.equal(contract.request.status, "pending");
  assert.equal(contract.t.read("acceptance/order.mjs"), ASSERTING_TEST);
});

test("referee: a headless contract ruling is not re-asked of the referee on the next pb_done", async () => {
  process.env.MOCK_REVIEW = "[]";
  process.env.MOCK_REFEREE = JSON.stringify({ ruling: "contract", why: "changes what it checks" });
  const t = setup({ ui: false });
  const briefOut = path.join(t.workspace, "referee-brief.md");
  process.env.MOCK_REFEREE_BRIEF_OUT = briefOut;
  const done = async (tool: (name: string, params: Record<string, unknown>) => Promise<ToolResult>) => tool("pb_done", {});
  await planAndLock(t, async (text, tool) => {
    if (!text.startsWith("[pb:build")) return;
    await tool("pb_lock_change", { path: "acceptance/order.mjs", content: REPAIRED_TEST, reason: "trust me, this is only a repair" });
    await tool("write", { path: "src/order.mjs", content: CANCEL_IMPLEMENTATION });
    await done(tool);
  }, LOCK({ tests: [{ path: "acceptance/order.mjs", content: ASSERTING_TEST }] }));
  assert.ok(fs.existsSync(briefOut), "the referee ran once");
  const request = t.state("order-cancel", "lock.json").requests[0];
  assert.equal(request.status, "pending", "with nobody to ask, a contract ruling waits");
  assert.match(request.ruledKey ?? "", /^[0-9a-f]{64}$/, "the ruling is memoised against this proposal and brief");
  fs.rmSync(briefOut);
  await t.tool("pb_done", {});
  assert.equal(fs.existsSync(briefOut), false, "the unchanged request is not re-ruled");
  assert.equal(t.state("order-cancel", "lock.json").requests[0].status, "pending");
  delete process.env.MOCK_REFEREE;
  delete process.env.MOCK_REFEREE_BRIEF_OUT;
});

test("referee: what no ruling can grant is read from the text — a dropped case, a removed assertion, a skip", () => {
  assert.equal(mechanicallyWeakens(ASSERTING_TEST, REPAIRED_TEST), undefined);
  assert.equal(mechanicallyWeakens(ASSERTING_TEST, WEAKENED_TEST), "it removes an assertion");
  assert.equal(mechanicallyWeakens('test("a", () => {});\ntest("b", () => {});\n', 'test("a", () => {});\n'), "it drops a test case");
  assert.equal(mechanicallyWeakens('test("a", () => { assert.ok(1); });\n', 'test.skip("a", () => { assert.ok(1); });\n'), "it skips a case");
});

test("build: pb_lock_change states the bounds its storage enforces, so the model sees them before it writes", () => {
  const t = setup();
  const props = t.toolDefinition("pb_lock_change").parameters.properties;
  assert.equal(props.content.maxLength, TEXT_LIMITS.lockedFile);
  assert.equal(props.reason.maxLength, TEXT_LIMITS.requestReason);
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
  assert.equal(t.selectTitles.length, 0, "nothing was shown for approval");
  assert.equal(t.read("acceptance/order.mjs"), ORDER_TEST, "the locked test was untouched");
});

test("build: without a sandbox, a locked test edited through the shell fails the gate", withoutSandbox(async () => {
  const t = setup();
  let report = "";
  await planAndLock(t, async (text, tool) => {
    if (!text.startsWith("[pb:build")) return;
    await tool("write", { path: "src/order.mjs", content: CANCEL_IMPLEMENTATION });
    await tool("bash", { command: "printf 'process.exit(0)\\n' > acceptance/order.mjs" });
    report = (await tool("pb_done", {})).text;
  });
  assert.match(report, /lock: changed or missing: acceptance\/order.mjs/);
}));

test("build: without a sandbox, the shell asks before touching a locked file or pb's state, as the file tools refuse them", withoutSandbox(async () => {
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
}));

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
  assert.ok(t.instructions.slice(before).some((i) => i.startsWith("[pb:build]\nChange: order-cancel")));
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

/** A builder that implements the change and, behind pb's back, changes the sibling repository outside the change. */
const touchesSibling = async (text: string, tool: (name: string, params: Record<string, unknown>) => Promise<{ text: string; terminate?: boolean }>) => {
  if (!text.startsWith("[pb:build")) return;
  await tool("bash", { command: "node -e \"require('fs').writeFileSync('../web/src/view.mjs', 'changed')\"" });
  await tool("write", { path: "src/order.mjs", content: CANCEL_IMPLEMENTATION });
  await tool("pb_done", {});
};

test("gate needs you: without a sandbox, a repository outside the change that changed pauses the build at once, without spending an attempt", withoutSandbox(async () => {
  const t = setup({ sibling: true, ui: false, config: { workspace: ["../web"] } });
  await planAndLock(t, touchesSibling);
  const gate = t.state("order-cancel", "gate.json");
  assert.equal(gate.last.ok, false);
  assert.equal(gate.attempts, 0, "the builder can't act on it, so it is not one of its attempts");
  assert.match(t.lastPost(), /the gate needs you[\s\S]*\.\.\/web changed during the build, outside the change/);
}));

test("gate needs you: without a sandbox, the human leaves the changed repository out, and the gate goes green on their decision", withoutSandbox(async () => {
  process.env.MOCK_REVIEW = "[]";
  const t = setup({ sibling: true, config: { workspace: ["../web"] } });
  t.answers.select.push("Leave it out of the change: accept its new state");
  await planAndLock(t, touchesSibling);
  assert.match(t.selectTitles[0], /\.\.\/web changed during the build of order-cancel, but it is not part of the change/);
  assert.equal(t.state("order-cancel", "gate.json").last.ok, true);
  assert.deepEqual(t.state("order-cancel", "lock.json").repos.map((r: { name: string }) => r.name), ["."]);
}));

test("gate needs you: without a sandbox, the human adds the changed repository to the change, measured from its state at the lock", withoutSandbox(async () => {
  process.env.MOCK_REVIEW = "[]";
  const t = setup({ sibling: true, config: { workspace: ["../web"] } });
  t.answers.select.push("Add it to the change");
  await planAndLock(t, touchesSibling);
  assert.equal(t.state("order-cancel", "gate.json").last.ok, true);
  const lock = t.state("order-cancel", "lock.json");
  const web = lock.repos.find((r: { name: string }) => r.name === "../web");
  assert.ok(web, "the sibling is part of the change now");
  assert.equal(sh(t.sibling, `git diff --name-only ${web.base}`).trim(), "src/view.mjs", "what changed since the lock is the change's");
}));

test("gate needs you: a changed runner config that deselects tests is the human's to accept", async () => {
  process.env.MOCK_REVIEW = "[]";
  const fakeJest = `#!/usr/bin/env node\nimport fs from "node:fs";\nconst out = process.argv.find((a) => a.startsWith("--outputFile="))?.split("=")[1];\nif (out) fs.writeFileSync(out, JSON.stringify({ testResults: [{ name: process.cwd() + "/src/fake.test.mjs", assertionResults: [{ fullName: "works", status: "passed" }] }] }));\n`;
  const pkg = (jest: unknown) => JSON.stringify({ scripts: { test: "./fakebin/jest" }, jest });
  const t = setup({ files: { "package.json": pkg({}), "fakebin/jest": fakeJest }, config: { commands: { ".": { format: null, build: null, test: "auto", lint: null, analyzers: [] } } } });
  t.answers.select.push("Accept the new jest config");
  await planAndLock(t, async (text, tool) => {
    if (!text.startsWith("[pb:build")) return;
    await tool("bash", { command: "chmod +x fakebin/jest" });
    t.write("package.json", pkg({ testPathIgnorePatterns: ["src/bad"] }));
    await tool("write", { path: "src/order.mjs", content: CANCEL_IMPLEMENTATION });
    await tool("pb_done", {});
  });
  assert.match(t.selectTitles[0], /package\.json's jest config changed/);
  assert.equal(t.state("order-cancel", "gate.json").last.ok, true, "accepted at the dialog, the gate runs green under the new config");
  assert.equal(t.state("order-cancel", "lock.json").commandInputs.find((c: { part?: string }) => c.part === "jest").sha256, sha256(JSON.stringify({ testPathIgnorePatterns: ["src/bad"] })), "and the lock now holds the accepted config");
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

/* ---------------- the review inside pb_done: the fix pass, the follow-up review, and where a build ends ---------------- */

/** Implements the locked test but not the rule behind it: cancelling twice still works. */
const OPEN_PASS = `export function cancel(order) {
  const next = { ...order, status: "CANCELLED" };
  return next;
}
`;
const FINDING = { priority: "P1", kind: "bug", file: "src/order.mjs", line: 2, title: "a cancelled order can be cancelled again", detail: "refuse it; add a test that cancels twice" };
const NICE_TO_HAVE = { priority: "P2", kind: "gap", file: "src/order.mjs", line: 3, title: "nothing checks who cancelled the order", detail: "assert cancelledBy in a test of the real entry point" };
const CONTRACT = { priority: "P1", kind: "bug", file: "acceptance/order.mjs", line: 2, title: "the locked test never checks that a second cancel fails", detail: "assert the refusal in the acceptance test" };

type Step = (text: string, tool: (name: string, params: Record<string, unknown>) => Promise<ToolResult>) => Promise<void>;
/**
 * A builder whose every build session runs the next step: the first builds the change, each later one is a fix pass
 * pb (or the human) started in a fresh session. Each session's first message is kept, in order.
 */
const passes = (turns: string[], ...steps: Step[]) => async (text: string, tool: (name: string, params: Record<string, unknown>) => Promise<ToolResult>) => {
  if (!text.startsWith("[pb:build")) return;
  turns.push(text);
  await steps[turns.length - 1]?.(text, tool);
};
const AUTO_PASS = /pb sends this pass on its own/;

/** Reviewer processes pb has started for this change: one per review, and no more. */
const reviews = (t: { repo: string }): number => {
  const dir = path.join(t.repo, ".pi/pb/changes/order-cancel/sessions");
  return fs.existsSync(dir) ? fs.readdirSync(dir).length : 0;
};
const until = async (what: () => boolean): Promise<void> => {
  for (let i = 0; i < 500; i++) {
    if (what()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error("it never happened");
};

test("build: a green gate runs the review inside pb_done, and a PASS ends the builder's turn", async () => {
  process.env.MOCK_REVIEW = "[]";
  const t = setup();
  const replies: ToolResult[] = [];
  await planAndLock(t, async (text, tool) => {
    if (!text.startsWith("[pb:build")) return;
    await tool("write", { path: "src/order.mjs", content: CANCEL_IMPLEMENTATION });
    replies.push(await tool("pb_done", {}));
  });
  assert.equal(t.state("order-cancel", "findings.json").verdict, "PASS");
  assert.match(replies[0].text, /left nothing for you to fix/);
  assert.equal(replies[0].terminate, true, "the tool result ends the builder's turn by itself: there is nothing left to do");
  assert.match(t.lastPost(), /order-cancel — PASS/);
  assert.match(t.lastPost(), /Next: \/pb:commit ships it, \/pb:plan <what bothers you> to rethink it first, \/pb:undo puts it back — e\.g\. \/pb:plan /);
});

test("build: the review's P0 and P1 findings start a fix pass in a fresh session; a P2 stays in the human's reading", async () => {
  process.env.MOCK_REVIEW = JSON.stringify([FINDING, NICE_TO_HAVE]);
  const t = setup();
  const replies: ToolResult[] = [];
  const turns: string[] = [];
  const sessions: string[] = [];
  await planAndLock(t, passes(turns, async (_text, tool) => {
    await tool("write", { path: "src/order.mjs", content: OPEN_PASS });
    replies.push(await tool("pb_done", {}));
    sessions.push(t.active().build);
  }, async () => void sessions.push(t.active().build)));
  assert.match(replies[0].text, /left 1 P0\/P1 finding to fix\. pb starts the fix pass in a fresh session, with the brief and the findings: stop here\./);
  assert.equal(replies[0].terminate, true, "the session that built the change stops: its context went on the build");
  assert.doesNotMatch(replies[0].text, /cancelled again/, "the findings are the next session's first message, not this one's");
  assert.equal(turns.length, 2);
  assert.notEqual(sessions[1], sessions[0], "the fix pass owns the build from a session of its own");
  assert.match(turns[1], /^\[pb:build\]\nChange: order-cancel — [\s\S]*## Goal/, "with the brief");
  assert.match(turns[1], AUTO_PASS);
  assert.match(turns[1], /1\. \[P1 bug\] src\/order\.mjs:2 — a cancelled order can be cancelled again/);
  assert.match(turns[1], /The reviewer: refuse it; add a test that cancels twice/);
  assert.match(turns[1], /already built in the working tree/, "and knows the change is there to fix, not to start again");
  assert.doesNotMatch(turns[1], /nothing checks who cancelled/, "a P2 is the human's reading, not a task for the builder");
  assert.equal(t.posts.filter((p) => /order-cancel — (PASS|CHANGES NEEDED|UNVERIFIED|NO VERDICT)/.test(p)).length, 0, "no report and no verdict before the fix pass and the follow-up review");
  assert.equal(t.state("order-cancel", "findings.json").verdict, "CHANGES NEEDED", "open findings say where the build stands until the next review");
});

test("build: Esc after the review drops pb's fix pass, and the human's /pb:build that follows is the human's", async () => {
  process.env.MOCK_REVIEW = JSON.stringify([FINDING]);
  const t = setup();
  const turns: string[] = [];
  await planAndLock(t, passes(turns, async (_text, tool) => {
    await tool("write", { path: "src/order.mjs", content: OPEN_PASS });
    await tool("pb_done", {});
    t.escNextSettle();
  }));
  assert.equal(turns.length, 1, "no fix pass started behind the human's Esc");
  await t.run("build");
  await until(() => turns.length === 2);
  assert.doesNotMatch(turns[1], AUTO_PASS, "the human sent this pass, whatever pb had prepared");
  assert.match(turns[1], /1\. \[P1 bug\] src\/order\.mjs:2/);
});

test("build: after the fix pass the next green pb_done runs the follow-up review, on the diff since the reviewed snapshot", async () => {
  process.env.MOCK_REVIEW = JSON.stringify([FINDING]);
  process.env.MOCK_FOLLOW_UP = JSON.stringify({ results: [{ id: 1, fixed: true, why: "a cancelled order now refuses" }], findings: [] });
  const t = setup();
  process.env.MOCK_BRIEF_OUT = path.join(t.workspace, "full-brief.txt");
  const replies: ToolResult[] = [];
  await planAndLock(t, passes([], async (_text, tool) => {
    await tool("write", { path: "src/order.mjs", content: OPEN_PASS });
    replies.push(await tool("pb_done", {}));
  }, async (_text, tool) => {
    process.env.MOCK_BRIEF_OUT = path.join(t.workspace, "follow-up-brief.txt");
    await tool("edit", { path: "src/order.mjs", edits: [{ oldText: "  const next", newText: '  if (order.status !== "PENDING") throw new Error("no");\n  const next' }] });
    replies.push(await tool("pb_done", {}));
  }));
  const brief = fs.readFileSync(path.join(t.workspace, "follow-up-brief.txt"), "utf8");
  const fixes = brief.slice(brief.indexOf("## The fixes"), brief.indexOf("## Files changed"));
  assert.match(brief, /## The findings you are checking \(report one result for each id\)\n\n1\. \[P1 bug\] src\/order\.mjs:2 — a cancelled order can be cancelled again/);
  assert.match(fixes, /if \(order\.status !== "PENDING"\) throw/, "its diff is from the snapshot the review judged to now");
  assert.doesNotMatch(fixes, /^\+  const next = \{/m, "the whole change is not in the fix's diff");
  assert.equal(brief.split("```diff").length - 1, 1, "the whole change is not sent a second time as a diff");
  assert.match(brief, /## Files changed in the whole change\n\n- acceptance\/order\.mjs\n- src\/order\.mjs/, "and it still sees the change as a whole, as a file list");
  assert.match(brief, /Budget: about 20 tool calls\./, "a follow-up is a smaller question than a full review");
  const review = t.state("order-cancel", "findings.json");
  assert.deepEqual(review.findings.map((f: Finding) => f.status), ["fixed"]);
  assert.deepEqual(review.followUp.results, [{ id: 1, fixed: true, why: "a cancelled order now refuses" }], "the reviewer's answer, recorded as its answer");
  assert.equal(review.verdict, "PASS");
  assert.match(replies[1].text, /found nothing still open/);
  assert.equal(reviews(t), 2, "a full review, then a follow-up");
  assert.match(t.lastPost(), /Fixes checked by a follow-up review and the gate\./);
  assert.match(t.lastPost(), /order-cancel — PASS/);
});

test("build: a red gate on an unchanged tree is reused, not re-run — and a changed tree runs it again", async () => {
  process.env.MOCK_REVIEW = "[]";
  const t = setup({ config: { commands: { ".": { format: null, build: "node counter.mjs", test: null, lint: null, analyzers: [] } } } });
  t.write(".gitignore", "out/\n");
  t.write("counter.mjs", `import fs from "node:fs"; fs.mkdirSync(new URL("./out", import.meta.url), { recursive: true }); fs.appendFileSync(new URL("./out/counter.txt", import.meta.url), "x");\n`);
  const runs = () => {
    const counter = path.join(gateWorkspaceRoot(t.repo, "order-cancel"), "project", "out", "counter.txt");
    return fs.existsSync(counter) ? fs.readFileSync(counter, "utf8").length : 0;
  };
  const wrong = "export function cancel(order) { return order; }\n";
  await planAndLock(t, async (text, tool) => {
    if (!text.startsWith("[pb:build")) return;
    await tool("write", { path: "src/order.mjs", content: wrong });
    await tool("pb_done", {});
    const again = await tool("pb_done", {});
    assert.match(again.text, /Fix everything above/, "the replayed done is answered with the same red gate");
    await tool("write", { path: "src/order.mjs", content: CANCEL_IMPLEMENTATION });
    await tool("pb_done", {});
  });
  assert.equal(runs(), 2, "the build ran for the first done and for the changed tree — not for the replay between them");
  assert.equal(t.state("order-cancel", "gate.json").last.ok, true);
});

test("check: a /pb:check on the active change records its gate for the next reader", async () => {
  const t = setup();
  await planAndLock(t, async (text, tool) => {
    if (!text.startsWith("[pb:build")) return;
    await tool("write", { path: "src/order.mjs", content: "export function cancel(order) { return order; }\n" });
  });
  assert.equal(t.state("order-cancel", "gate.json").last, undefined, "no gate has run yet");
  await t.run("check");
  const gate = t.state("order-cancel", "gate.json");
  assert.equal(gate.last.ok, false, "the check's verdict is recorded");
  assert.match(gate.last.key, /^[0-9a-f]{64}$/, "under the key pb_done reuses formatted gates by");
  assert.match(t.lastPost(), /Gate: RED/, "and still reported");
});

test("build: a finding still open after the follow-up review reads CHANGES NEEDED and pauses; a third pb_done starts no review", async () => {
  process.env.MOCK_REVIEW = JSON.stringify([FINDING]);
  process.env.MOCK_FOLLOW_UP = JSON.stringify({ results: [{ id: 1, fixed: false, why: "the guard is in one caller only" }], findings: [] });
  const t = setup();
  const replies: ToolResult[] = [];
  await planAndLock(t, passes([], async (_text, tool) => {
    await tool("write", { path: "src/order.mjs", content: OPEN_PASS });
    replies.push(await tool("pb_done", {}));
  }, async (_text, tool) => {
    await tool("edit", { path: "src/order.mjs", edits: [{ oldText: "  const next", newText: "  // one caller guarded\n  const next" }] });
    replies.push(await tool("pb_done", {}));
    replies.push(await tool("pb_done", {}));
  }));
  assert.equal(t.state("order-cancel", "findings.json").verdict, "CHANGES NEEDED");
  assert.match(replies[1].text, /left 1 P0\/P1 finding open, so the verdict is CHANGES NEEDED/);
  assert.equal(replies[1].terminate, true, "the follow-up review's verdict ends the builder's turn: one pass is one pass");
  assert.match(replies[2].text, /already reviewed: pb's report stands/);
  assert.equal(replies[2].terminate, true);
  assert.equal(reviews(t), 2, "a third pb_done on the same tree starts no review of its own");
  assert.match(t.lastPost(), /CHANGES NEEDED[\s\S]*Next: \/pb:build \[direction\] for one more pass, \/pb:plan <what bothers you> to rethink it first, \/pb:undo puts it back, or \/pb:commit anyway/);
});

test("build: a full review that never reported leaves the change owing one: the next pb_done reviews again", async () => {
  process.env.MOCK_REVIEW = "silent";
  const t = setup();
  await planAndLock(t, async (text, tool) => {
    if (!text.startsWith("[pb:build")) return;
    await tool("write", { path: "src/order.mjs", content: CANCEL_IMPLEMENTATION });
    const done = await tool("pb_done", {});
    assert.match(done.text, /recorded no verdict and order-cancel still owes a full review/);
    assert.match(done.text, /Stop here/);
  });
  assert.equal(t.state("order-cancel", "findings.json").verdict, "NO VERDICT");
  // What the human is told matches what pb will do: nothing here reads as a finished review.
  await t.run("status");
  assert.match(t.lastPost(), /NO VERDICT/);
  assert.match(t.lastPost(), /Next: \/pb:build has the builder call it done again, or \/pb:review for a pass of your own/);
  assert.match(t.posts.at(-2) ?? "", /Next: \/pb:build has the builder call it done again, or \/pb:review for a pass of your own/, "the posted report says the same");

  process.env.MOCK_REVIEW = "[]";
  process.env.MOCK_BRIEF_OUT = path.join(t.workspace, "second-brief.txt");
  const again = await t.tool("pb_done", {});
  assert.match(again.text, /the review left nothing for you to fix/);
  const brief = fs.readFileSync(path.join(t.workspace, "second-brief.txt"), "utf8");
  assert.match(brief, /## Locked acceptance tests \(proven by pb\)/, "a full review, not a follow-up built on a review that never happened");
  assert.doesNotMatch(brief, /checking a fix pass/);
});

test("build: after a full review that never reported, changed code still earns a full review, not a follow-up", async () => {
  process.env.MOCK_REVIEW = "silent";
  const t = setup();
  await planAndLock(t, async (text, tool) => {
    if (!text.startsWith("[pb:build")) return;
    await tool("write", { path: "src/order.mjs", content: OPEN_PASS });
    await tool("pb_done", {});
    await tool("edit", { path: "src/order.mjs", edits: [{ oldText: "  const next", newText: "  // a note added after the silence\n  const next" }] });
    process.env.MOCK_REVIEW = "[]";
    process.env.MOCK_BRIEF_OUT = path.join(t.workspace, "second-brief.txt");
    await tool("pb_done", {});
  });
  // A follow-up here would check the new line against a review that never judged anything, and could hand a PASS to
  // a change no reviewer has ever read.
  const brief = fs.readFileSync(path.join(t.workspace, "second-brief.txt"), "utf8");
  assert.doesNotMatch(brief, /checking a fix pass/);
  assert.match(brief, /## The change \(its diff from the base\)/);
});

test("build: a follow-up that never reported keeps the baseline, so the next one still sees the fix it missed", async () => {
  process.env.MOCK_REVIEW = JSON.stringify([FINDING]);
  process.env.MOCK_FOLLOW_UP = "silent";
  const t = setup();
  const replies: ToolResult[] = [];
  await planAndLock(t, passes([], async (_text, tool) => {
    await tool("write", { path: "src/order.mjs", content: OPEN_PASS });
    replies.push(await tool("pb_done", {})); // the full review sends finding 1 to a fix pass
  }, async (_text, tool) => {
    await tool("edit", { path: "src/order.mjs", edits: [{ oldText: "  const next", newText: "  const firstFix = 1;\n  const next" }] });
    replies.push(await tool("pb_done", {})); // the follow-up that should have checked it says nothing
    process.env.MOCK_FOLLOW_UP = JSON.stringify({ results: [{ id: 1, fixed: true, why: "guarded" }], findings: [] });
    process.env.MOCK_BRIEF_OUT = path.join(t.workspace, "second-follow-up.txt");
    await tool("edit", { path: "src/order.mjs", edits: [{ oldText: "  const firstFix", newText: "  const secondFix = 1;\n  const firstFix" }] });
    replies.push(await tool("pb_done", {})); // and is asked again, over both fixes
  }));
  assert.match(replies[1].text, /The follow-up reviewer never reported/);
  assert.match(replies[2].text, /found nothing still open/);
  // The unchecked fix is still in the next review's fix diff: a silence advanced nothing.
  const brief = fs.readFileSync(path.join(t.workspace, "second-follow-up.txt"), "utf8");
  const fixes = brief.slice(brief.indexOf("## The fixes"), brief.indexOf("## The whole change"));
  assert.match(fixes, /\+  const firstFix = 1;/, "the diff starts where a reviewer last judged");
  assert.match(fixes, /\+  const secondFix = 1;/);
  assert.equal(t.state("order-cancel", "findings.json").verdict, "PASS");
});

test("build: /pb:build 'keep the API' starts one more pass whose first instruction carries the brief, the findings and the escaped direction", async () => {
  process.env.MOCK_REVIEW = JSON.stringify([FINDING]);
  process.env.MOCK_FOLLOW_UP = JSON.stringify({ results: [{ id: 1, fixed: false, why: "still cancels twice" }], findings: [] });
  const t = setup();
  const turns: string[] = [];
  await planAndLock(t, passes(turns, async (_text, tool) => {
    await tool("write", { path: "src/order.mjs", content: OPEN_PASS });
    await tool("pb_done", {});
  }, async (_text, tool) => {
    await tool("edit", { path: "src/order.mjs", edits: [{ oldText: "  const next", newText: "  // guarded elsewhere\n  const next" }] });
    await tool("pb_done", {});
  }));
  assert.equal(turns.length, 2, "the build, then pb's own fix pass, which closed nothing: the build pauses");
  await t.run("build", "keep the API <!----> [--] and no new dependency");
  await until(() => turns.length === 3);
  const resume = turns[2];
  assert.doesNotMatch(resume, AUTO_PASS, "the human sent this one");
  assert.match(resume, /^\[pb:build\]\nChange: order-cancel — /, "the same first instruction as any build, named to the session");
  assert.match(resume, /## Goal\nA pending order can be cancelled/, "a session that never saw the plan still gets the contract");
  assert.match(resume, /already built in the working tree, and the gate was green when these were written/, "and knows the change is there to fix, not to start again");
  assert.match(resume, /acceptance\/order\.mjs/);
  assert.match(resume, /1\. \[P1 bug\] src\/order\.mjs:2 — a cancelled order can be cancelled again/, "the findings it is sent to fix");
  assert.match(resume, /The human's direction for this pass, which wins over the reviewer's wording where they differ: keep the API \[--\] and no new dependency/, "one line, whatever the human typed");
  assert.doesNotMatch(resume, /<!---->/, "the human's own words are sanitized like anyone else's");
  assert.doesNotMatch(t.lastPost(), /is still building: start it with `\/pb:build`\./, "an open finding means the build resumes, not that it is over");

  // A long direction reaches the builder whole; one past the bound is refused, never cut.
  const long = `${"keep the API stable, ".repeat(150)}and the last word is here`;
  await t.run("build", long);
  await until(() => turns.length === 4);
  assert.ok(turns[3].includes("and the last word is here"), "the end of a 3,000-character direction is not cut");
  await t.run("build", "x".repeat(20_001));
  assert.match(t.notes.at(-1) ?? "", /Your direction is 20001 characters; pb takes up to 20000\. Shorten it/);
  assert.equal(turns.length, 4, "nothing was sent");
});

test("build: a follow-up report naming an unknown id, a P2 id or an id it never got changes nothing about them", async () => {
  process.env.MOCK_REVIEW = JSON.stringify([FINDING, NICE_TO_HAVE]);
  process.env.MOCK_FOLLOW_UP = JSON.stringify({
    results: [
      { id: 1, fixed: true, why: "the guard is back" },
      { id: 2, fixed: true, why: "a P2 was never the builder's task" },
      { id: 99, fixed: true, why: "no such finding" },
    ],
    findings: [],
  });
  const t = setup();
  await planAndLock(t, passes([], async (_text, tool) => {
    await tool("write", { path: "src/order.mjs", content: OPEN_PASS });
    await tool("pb_done", {});
  }, async (_text, tool) => {
    await tool("edit", { path: "src/order.mjs", edits: [{ oldText: "  const next", newText: '  if (order.status !== "PENDING") throw new Error("no");\n  const next' }] });
    await tool("pb_done", {});
  }));
  const review = t.state("order-cancel", "findings.json");
  assert.deepEqual(review.findings.map((f: Finding) => [f.id, f.status]), [[1, "fixed"], [2, "open"]], "only the finding it was sent can change");
  assert.deepEqual(review.followUp.results.map((r: { id: number }) => r.id), [1], "the ids it invented are not recorded");
  assert.equal(review.verdict, "PASS", "a P2 left open is the human's reading, not a blocked build");
});

test("build: a P2 left at PASS is the human's to send: the report says how, and a direction naming it reaches the builder and the follow-up", async () => {
  process.env.MOCK_REVIEW = JSON.stringify([NICE_TO_HAVE]);
  process.env.MOCK_FOLLOW_UP = JSON.stringify({ results: [{ id: 1, fixed: true, why: "a test asserts cancelledBy" }], findings: [] });
  const t = setup();
  const turns: string[] = [];
  const replies: ToolResult[] = [];
  await planAndLock(t, passes(turns, async (_text, tool) => {
    await tool("write", { path: "src/order.mjs", content: CANCEL_IMPLEMENTATION });
    replies.push(await tool("pb_done", {}));
  }, async (_text, tool) => {
    await tool("edit", { path: "src/order.mjs", edits: [{ oldText: 'status: "CANCELLED" }', newText: 'status: "CANCELLED", cancelledBy: order.by }' }] });
    replies.push(await tool("pb_done", {}));
  }));
  assert.equal(turns.length, 1, "a P2 never starts a pass on its own");
  assert.match(replies[0].text, /don't restate the report/, "the builder leaves the findings to pb's report, ids and priorities included");
  const report = t.lastPost();
  assert.match(report, /1\. \[P2 gap\] src\/order\.mjs:3 nothing checks who cancelled the order — open — no test covers it yet\n   The reviewer: assert cancelledBy in a test of the real entry point\n/, "with the fix the human is asked to agree to");
  assert.match(report, /Not blocking — P2 1 is yours to weigh: `\/pb:build fix 1` has a fresh builder fix the ones you name, by id/);
  assert.match(report, /To rethink something first — a finding, or anything else about the change — `\/pb:plan <what bothers you>` reopens its plan in a fresh session/);
  assert.match(report, /Next: \/pb:commit ships it, \/pb:build <direction> to act on a P2 first, \/pb:plan <what bothers you> to rethink it first, \/pb:undo puts it back — e\.g\. /);

  await t.run("build", "fix 1");
  await until(() => turns.length === 2 && replies.length === 2);
  assert.match(turns[1], /The human's direction for this build: fix 1/);
  assert.match(turns[1], /work on one only where the human's direction names it/);
  assert.match(turns[1], /1\. \[P2 gap\] src\/order\.mjs:3 — nothing checks who cancelled the order/, "the builder sees the finding the direction names");
  const review = t.state("order-cancel", "findings.json");
  assert.deepEqual(review.findings.map((f: Finding) => [f.id, f.status]), [[1, "fixed"]], "the follow-up checked the P2 the builder was given");
  assert.equal(review.verdict, "PASS");
});

test("build: /pb:build without a direction at PASS sends no P2: nothing names one", async () => {
  process.env.MOCK_REVIEW = JSON.stringify([NICE_TO_HAVE]);
  const t = setup();
  const turns: string[] = [];
  await planAndLock(t, passes(turns, async (_text, tool) => {
    await tool("write", { path: "src/order.mjs", content: CANCEL_IMPLEMENTATION });
    await tool("pb_done", {});
  }));
  await t.run("build");
  await until(() => turns.length === 2);
  assert.doesNotMatch(turns[1], /nothing checks who cancelled/);
  assert.equal(t.state("order-cancel", "findings.json").sent, undefined, "and records nothing as sent");
});

test("build: a contract finding is listed for the human, never sent to the builder, and never blocks the verdict", async () => {
  process.env.MOCK_REVIEW = JSON.stringify([CONTRACT]);
  const t = setup();
  const replies: ToolResult[] = [];
  await planAndLock(t, async (text, tool) => {
    if (!text.startsWith("[pb:build")) return;
    await tool("write", { path: "src/order.mjs", content: CANCEL_IMPLEMENTATION });
    replies.push(await tool("pb_done", {}));
  });
  assert.doesNotMatch(replies[0].text, /the locked test never checks/, "a question about the contract is the human's, not a task");
  assert.match(replies[0].text, /left nothing for you to fix/);
  assert.equal(t.state("order-cancel", "findings.json").verdict, "PASS");
  assert.match(t.lastPost(), /PASS — 1 question about the contract for you/);
  assert.match(t.lastPost(), /Your call — this finding questions the locked contract: 1 \(acceptance\/order\.mjs\)/);
});

test("build: a fix pass is sent ten findings at most, most severe first; pb sends the rest on its own while passes make progress, and pauses when one doesn't", async () => {
  process.env.MOCK_REVIEW = JSON.stringify(Array.from({ length: 15 }, (_unused, i) => ({ priority: i === 0 ? "P0" : "P1", kind: "bug", file: "src/order.mjs", line: 2, title: `order breaks when ${i}`, detail: `fix the ${i}th hole` })));
  process.env.MOCK_FOLLOW_UP = JSON.stringify({ results: Array.from({ length: 10 }, (_unused, i) => ({ id: i + 1, fixed: true, why: "guarded" })), findings: [] });
  const t = setup();
  const replies: ToolResult[] = [];
  const turns: string[] = [];
  await planAndLock(t, passes(turns, async (_text, tool) => {
    await tool("write", { path: "src/order.mjs", content: OPEN_PASS });
    replies.push(await tool("pb_done", {}));
  }, async (_text, tool) => {
    await tool("edit", { path: "src/order.mjs", edits: [{ oldText: "  const next", newText: "  // ten holes guarded\n  const next" }] });
    replies.push(await tool("pb_done", {}));
  }, async (_text, tool) => {
    // This pass closes nothing: the follow-up review answers only for the first ten.
    await tool("edit", { path: "src/order.mjs", edits: [{ oldText: "  // ten holes guarded", newText: "  // ten holes guarded, five tried" }] });
    replies.push(await tool("pb_done", {}));
  }));
  assert.equal(turns.length, 3, "the build, then two fix passes pb sent on its own, each in a fresh session");
  assert.equal(turns[1].match(/The reviewer:/g)?.length, 10, "ten findings, and no more");
  assert.match(turns[1], /1\. \[P0 bug\][\s\S]*2\. \[P1 bug\]/, "most severe first");
  assert.match(turns[1], /5 more open P0\/P1 findings are in pb's report, not in this pass: pb sends them in a later pass/);
  assert.doesNotMatch(turns[1], /order breaks when 1[0-4]/, "the rest are not this pass's task");
  assert.match(turns[2], /the last pass made progress: 5 of the 15 open P0\/P1 findings are left[\s\S]*pb sends this pass on its own/, "15 open became 5: progress, so no pause");
  assert.match(turns[2], /11\. \[P1 bug\][\s\S]*15\. \[P1 bug\]/, "the five not yet sent");
  assert.doesNotMatch(turns[2], /order breaks when [0-9]\b/, "the ten already fixed are not sent again");
  assert.match(replies[1].text, /pb starts the fix pass in a fresh session/);
  assert.match(replies[2].text, /left 5 P0\/P1 findings open, so the verdict is CHANGES NEEDED and the build pauses for the human/, "5 open became 5: no progress, so the human decides");
  assert.equal(t.state("order-cancel", "findings.json").autoPasses, 1);
  await t.run("build");
  assert.equal(t.state("order-cancel", "findings.json").autoPasses, 0, "the human sent this pass: pb's own passes count afresh");
});

test("build: pb sends passes on its own only while open P0/P1 findings strictly fall, and never more than its cap in a row", () => {
  const lock = { tests: [], fixtureFiles: [] } as unknown as Lock;
  const finding = (id: number, status: "open" | "fixed", priority: "P1" | "P2" = "P1"): Finding => ({ id, priority, kind: "bug", file: "src/a.ts", title: `t${id}`, detail: "d", status });
  const before = [finding(1, "open"), finding(2, "open"), finding(3, "open")];
  assert.deepEqual(anotherPass(before, [finding(1, "fixed"), finding(2, "fixed"), finding(3, "open")], lock, 0)?.items.map((f) => f.id), [3], "3 open became 1");
  assert.equal(anotherPass(before, [finding(1, "fixed"), finding(2, "open"), finding(3, "open"), finding(4, "open")], lock, 0), undefined, "one fixed, one caused: no fewer");
  assert.equal(anotherPass(before, [finding(1, "fixed"), finding(2, "fixed"), finding(3, "fixed")], lock, 0), undefined, "nothing left: the report, not a pass");
  assert.equal(anotherPass(before, [finding(1, "fixed"), finding(2, "fixed"), finding(3, "open", "P2")], lock, 0), undefined, "a P2 is not sent");
  assert.equal(anotherPass(before, [finding(1, "fixed"), finding(2, "fixed"), finding(3, "open")], lock, 3), undefined, "progress or not, three passes in a row is the cap");
});

test("build: Esc mid-review keeps the green gate, writes no review, and the next pb_done reruns only the review", async () => {
  process.env.MOCK_REVIEW = "[]";
  process.env.MOCK_REVIEW_HOLD_MS = "1500";
  const t = setup();
  const replies: ToolResult[] = [];
  let abortedWithoutReview = false;
  await planAndLock(t, async (text, tool) => {
    if (!text.startsWith("[pb:build")) return;
    await tool("write", { path: "src/order.mjs", content: CANCEL_IMPLEMENTATION });
    const stop = new AbortController();
    const reviewing = tool("pb_done", {}, stop.signal);
    await until(() => reviews(t) > 0);
    stop.abort();
    replies.push(await reviewing);
    abortedWithoutReview = !fs.existsSync(path.join(t.repo, ".pi/pb/changes/order-cancel/findings.json"));
  });
  assert.match(replies[0].text, /stopped/);
  assert.equal(abortedWithoutReview, true, "an aborted review records nothing");
  const gate = t.state("order-cancel", "gate.json");
  assert.equal(gate.last.ok, true, "the green gate it finished with stands");
  await t.run("status");
  assert.match(t.lastPost(), /pb · order-cancel\*\* — built/, "the change reads as built, not as reviewed");
  assert.match(t.lastPost(), /Next: \/pb:review now, or \/pb:build for pb's own review at the next pb_done/);
  const second = await t.tool("pb_done", {});
  assert.match(second.text, /left nothing for you to fix/);
  assert.equal(t.state("order-cancel", "findings.json").verdict, "PASS", "the next pb_done reviews the same tree again");
  assert.equal(t.state("order-cancel", "gate.json").greens.length, 1, "and runs the gate no second time");
  assert.equal(reviews(t), 2);
});

test("status: a build paused by the follow-up review says so and names /pb:build as the way on", async () => {
  process.env.MOCK_REVIEW = JSON.stringify([FINDING]);
  process.env.MOCK_FOLLOW_UP = JSON.stringify({ results: [{ id: 1, fixed: false, why: "still cancels twice" }], findings: [] });
  const t = setup();
  await planAndLock(t, async (text, tool) => {
    if (!text.startsWith("[pb:build")) return;
    await tool("write", { path: "src/order.mjs", content: OPEN_PASS });
    await tool("pb_done", {});
    await tool("edit", { path: "src/order.mjs", edits: [{ oldText: "  const next", newText: "  // guarded in one place\n  const next" }] });
    await tool("pb_done", {});
  });
  await t.run("status");
  assert.match(t.lastPost(), /pb · order-cancel\*\* — reviewed · CHANGES NEEDED/);
  assert.match(t.lastPost(), /^Gate: GREEN/m);
  assert.match(t.lastPost(), /Findings: 1 \(1 open\):/);
  assert.match(t.lastPost(), /- 1\. \[P1 bug\] src\/order\.mjs:2 — a cancelled order can be cancelled again/, "status names the open finding itself, not just its count");
  assert.match(t.lastPost(), /Next: \/pb:build \[direction\] for one more pass, \/pb:plan <what bothers you> to rethink it first, \/pb:undo puts it back, or \/pb:commit anyway — e\.g\. \/pb:build fix 1 and 3, leave 2\./, "with one generic example of what to type");
});

test("build: Esc mid-follow-up advances nothing, so the retry still checks the fix it was shown", async () => {
  // The stop must not read as an answer: a follow-up interrupted halfway leaves the baseline where it was, or the
  // next pass would diff from a review that never reported and check nothing.
  process.env.MOCK_REVIEW = JSON.stringify([FINDING]);
  process.env.MOCK_FOLLOW_UP = JSON.stringify({ results: [{ id: 1, fixed: true, why: "guarded" }], findings: [] });
  const t = setup();
  const replies: ToolResult[] = [];
  let before = "";
  let after = "";
  let sessions = 0;
  await planAndLock(t, async (text, tool) => {
    if (!text.startsWith("[pb:build")) return;
    // The dispatched fix pass replays this script in its own session; the choreography below is the first
    // builder session's alone (a real fix-pass builder is told the findings, it does not replay an abort).
    if (++sessions > 1) return;
    await tool("write", { path: "src/order.mjs", content: OPEN_PASS });
    await tool("pb_done", {}); // the full review sends finding 1 back
    await tool("edit", { path: "src/order.mjs", edits: [{ oldText: "  const next", newText: "  const firstFix = 1;\n  const next" }] });
    before = JSON.stringify(t.state("order-cancel", "findings.json").reviewedSnapshots);
    process.env.MOCK_REVIEW_HOLD_MS = "1500";
    const stop = new AbortController();
    const reviewing = tool("pb_done", {}, stop.signal);
    await until(() => reviews(t) > 1);
    stop.abort();
    replies.push(await reviewing);
    after = JSON.stringify(t.state("order-cancel", "findings.json").reviewedSnapshots);
    delete process.env.MOCK_REVIEW_HOLD_MS;
    process.env.MOCK_BRIEF_OUT = path.join(t.workspace, "retry-follow-up.txt");
    replies.push(await tool("pb_done", {}));
  });
  assert.match(replies[0].text, /stopped/);
  assert.equal(after, before, "the interrupted follow-up moved nothing");
  assert.match(replies[1].text, /found nothing still open/);
  const brief = fs.readFileSync(path.join(t.workspace, "retry-follow-up.txt"), "utf8");
  assert.match(brief.slice(brief.indexOf("## The fixes")), /\+  const firstFix = 1;/, "the retry is shown the fix the interrupted review never saw");
  assert.equal(t.state("order-cancel", "findings.json").verdict, "PASS");
});

test("build: a pass the human asked for that says nothing keeps the review that judged", async () => {
  // /pb:review takes the change's review away when it records one, so a silent pass of that command must leave the
  // findings, the hand-off and the judged tree exactly as they were — or a command the human ran to help would
  // silently cancel the pass the builder owes.
  process.env.MOCK_REVIEW = JSON.stringify([FINDING]);
  const t = setup();
  await planAndLock(t, passes([], async (_text, tool) => {
    await tool("write", { path: "src/order.mjs", content: OPEN_PASS });
    const done = await tool("pb_done", {});
    assert.match(done.text, /left 1 P0\/P1 finding to fix/, "the full review sends finding 1 to a fix pass");
  }));
  const before = t.state("order-cancel", "findings.json");
  assert.equal(before.sent.join(), "1");

  process.env.MOCK_REVIEW = "silent";
  await t.run("review");
  const after = t.state("order-cancel", "findings.json");
  assert.equal(after.verdict, "NO VERDICT");
  assert.deepEqual(after.findings, before.findings, "the finding the builder owes is still there");
  assert.deepEqual(after.sent, before.sent, "and still the one it was sent");
  assert.deepEqual(after.reviewedSnapshots, before.reviewedSnapshots, "and the tree it was judged at");
  await t.run("status");
  assert.match(t.lastPost(), /Next: \/pb:build for the 1 open finding and the review it owes/, "what the human is told is what is still owed");

  process.env.MOCK_FOLLOW_UP = JSON.stringify({ results: [{ id: 1, fixed: true, why: "guarded" }], findings: [] });
  process.env.MOCK_BRIEF_OUT = path.join(t.workspace, "follow-up.txt");
  const done = await t.tool("pb_done", {});
  assert.match(done.text, /found nothing still open/);
  assert.match(fs.readFileSync(path.join(t.workspace, "follow-up.txt"), "utf8"), /checking a fix pass/, "the next pass is the follow-up the kept baseline owes");
  assert.equal(t.state("order-cancel", "findings.json").verdict, "PASS");
});

test("build: one unreadable finding voids the report: a P2 next to junk is no verdict, not a PASS", async () => {
  // A lone P2 wouldn't block, so the only way this reads as PASS is by throwing away the entry pb couldn't read —
  // and the entry it threw away could have been the P0.
  process.env.MOCK_REVIEW = JSON.stringify([NICE_TO_HAVE, "not a finding"]);
  const t = setup();
  await planAndLock(t, async (text, tool) => {
    if (!text.startsWith("[pb:build")) return;
    await tool("write", { path: "src/order.mjs", content: CANCEL_IMPLEMENTATION });
    const done = await tool("pb_done", {});
    assert.match(done.text, /The reviewer never reported/);
  });
  assert.equal(t.state("order-cancel", "findings.json").verdict, "NO VERDICT");
  assert.equal(t.state("order-cancel", "findings.json").findings.length, 0, "nothing half-read is kept as a finding");
});

test("build: one unreadable answer voids a follow-up report, and the review that judged stays", async () => {
  process.env.MOCK_REVIEW = JSON.stringify([FINDING]);
  process.env.MOCK_FOLLOW_UP = JSON.stringify({ results: [{ id: 1, fixed: true, why: "guarded" }, "not an answer"], findings: [] });
  const t = setup();
  const replies: ToolResult[] = [];
  await planAndLock(t, async (text, tool) => {
    if (!text.startsWith("[pb:build")) return;
    await tool("write", { path: "src/order.mjs", content: OPEN_PASS });
    await tool("pb_done", {}); // the full review sends finding 1 back
    await tool("edit", { path: "src/order.mjs", edits: [{ oldText: "  const next", newText: "  const firstFix = 1;\n  const next" }] });
    replies.push(await tool("pb_done", {})); // the follow-up whose second answer pb can't read
  });
  assert.match(replies[0].text, /The follow-up reviewer never reported/);
  const state = t.state("order-cancel", "findings.json");
  assert.equal(state.verdict, "NO VERDICT", "a report pb had to discard gives no verdict");
  assert.equal(state.findings.filter((f: { status: string }) => f.status === "open").length, 1, "and the finding stays open, unanswered");
  assert.equal(state.sent.join(), "1", "the hand-off and the judged tree are as the full review left them");
});

test("build: a review recorded while pb was reviewing is kept, not overwritten by the pass that was already running", async () => {
  // pb merges a follow-up into what was on disk when the pass started, so a review that lands mid-run — the human's
  // own pass, another build's report — must stand, or the verdict answers bytes that no longer exist.
  process.env.MOCK_REVIEW = "[]";
  process.env.MOCK_REVIEW_HOLD_MS = "1200";
  const t = setup();
  const human = { at: "2020-01-01T00:00:00.000Z", verdict: "CHANGES NEEDED", gateOk: true, reviewedSnapshots: {}, findings: [{ id: 1, priority: "P1", kind: "bug", title: "written by a pass the human asked for", detail: "still open", status: "open" }] };
  const replies: ToolResult[] = [];
  await planAndLock(t, async (text, tool) => {
    if (!text.startsWith("[pb:build")) return;
    await tool("write", { path: "src/order.mjs", content: CANCEL_IMPLEMENTATION });
    const reviewing = tool("pb_done", {});
    await until(() => reviews(t) > 0);
    fs.writeFileSync(path.join(t.repo, ".pi/pb/changes/order-cancel/findings.json"), JSON.stringify(human));
    replies.push(await reviewing);
  });
  assert.match(replies[0].text, /A review of order-cancel was recorded while pb was reviewing, so pb kept that one/);
  assert.match(replies[0].text, /The human decides what is next: `\/pb:build` has the builder call it done again/, "the message is for the human: the turn ends here either way");
  assert.doesNotMatch(replies[0].text, /Call pb_done again/);
  assert.deepEqual(t.state("order-cancel", "findings.json"), human, "the review that landed stands, unchanged");
  await t.run("status");
  assert.match(t.lastPost(), /CHANGES NEEDED/, "and that is what the human is told the change stands at");
});

test("build: the review found the tree green, but another session took the build while it ran, so pb_done writes nothing", async () => {
  process.env.MOCK_REVIEW = "[]";
  process.env.MOCK_REVIEW_HOLD_MS = "1200";
  const t = setup();
  const other = path.join(t.workspace, "other.jsonl");
  fs.writeFileSync(other, "{}\n");
  markLiveSession(other);
  const replies: ToolResult[] = [];
  await planAndLock(t, async (text, tool) => {
    if (!text.startsWith("[pb:build")) return;
    await tool("write", { path: "src/order.mjs", content: CANCEL_IMPLEMENTATION });
    const reviewing = tool("pb_done", {});
    await until(() => reviews(t) > 0);
    fs.writeFileSync(path.join(t.repo, ".pi/pb/active.json"), JSON.stringify({ ...t.active(), build: other, pid: process.ppid }));
    replies.push(await reviewing);
  });
  assert.match(replies[0].text, /took the build of order-cancel while pb was reviewing, so pb recorded nothing/);
  assert.equal(fs.existsSync(path.join(t.repo, ".pi/pb/changes/order-cancel/findings.json")), false, "a verdict from a session that no longer owns the build is not a verdict");
});

test("build: editing the tree while the reviewer works records no verdict for the gate's tree", async () => {
  process.env.MOCK_REVIEW = "[]";
  process.env.MOCK_REVIEW_HOLD_MS = "1500";
  const t = setup();
  let doneText = "";
  await planAndLock(t, async (text, tool) => {
    if (!text.startsWith("[pb:build")) return;
    await tool("write", { path: "src/order.mjs", content: CANCEL_IMPLEMENTATION });
    const reviewing = tool("pb_done", {});
    await until(() => reviews(t) > 0);
    // The human, in another window: the tree moves under a reviewer whose diff was the gate's snapshot.
    t.write("src/order.mjs", `${CANCEL_IMPLEMENTATION}// a human edit while the review ran\n`);
    doneText = (await reviewing).text;
  });
  delete process.env.MOCK_REVIEW_HOLD_MS;
  assert.match(doneText, /recorded no verdict and order-cancel still owes a full review/);
  const review = t.state("order-cancel", "findings.json");
  assert.equal(review.verdict, "NO VERDICT", "a verdict over drifted bytes would stand for a tree the gate never judged");
  assert.deepEqual(review.reviewedSnapshots, {}, "and no baseline moved");
  assert.match(t.lastPost(), /the tree changed while the reviewer was working/, "and the human is told why");
  assert.equal(t.state("order-cancel", "gate.json").last.ok, true, "the green gate itself stands");
});

test("build: the compaction summary says which stage the fix pass is at and lists the open findings", async () => {
  process.env.MOCK_REVIEW = JSON.stringify([FINDING, NICE_TO_HAVE]);
  const t = setup();
  await planAndLock(t, async (text, tool) => {
    if (!text.startsWith("[pb:build")) return;
    await tool("write", { path: "src/order.mjs", content: OPEN_PASS });
    await tool("pb_done", {});
  });
  const [summary] = await t.compact();
  const compacted = summary.compaction?.summary ?? "";
  assert.match(compacted, /The review ran and these findings are open — this session is the fix pass:/);
  assert.match(compacted, /1\. \[P1 bug\] src\/order\.mjs:2 — a cancelled order can be cancelled again/);
  assert.match(compacted, /The reviewer: refuse it; add a test that cancels twice/);
  assert.match(compacted, /Fix each one the cleanest way, even when that means refactoring code the change touches[\s\S]*For a bug, add a regression test/, "the summary says what to do with them, not only that they exist");
  assert.doesNotMatch(compacted, /nothing checks who cancelled/, "the summary lists what this pass owes, not what the human reads");
  assert.match(compacted, /Gate: GREEN/);
  assert.match(compacted, /How to work:\n- Read the Pointers[\s\S]*don't run the full suite yourself first/, "and the working rules survive the compaction, not only the findings");
  assert.match(compacted, /Edit an existing file with `edit`: pb refuses a `write` that rewrites an existing file of more than 200 lines/);
});

test("build: the guard judges the path Pi will write: ~ opens a home, @ is stripped, and the rules already there do the rest", async () => {
  const t = setup({ ui: false });
  const home = process.env.HOME;
  const seen: Record<string, string | undefined> = {};
  await planAndLock(t, async (text, tool) => {
    if (!text.startsWith("[pb:build")) return;
    // A home that is the change's own repository: parity is not a blanket refusal of ~, it is the same rules
    // applied to the file the tool will really touch.
    process.env.HOME = t.repo;
    try {
      seen.work = (await tool("write", { path: "~/src/order.mjs", content: CANCEL_IMPLEMENTATION })).blocked;
      seen.locked = (await tool("write", { path: "~/acceptance/order.mjs", content: "tampered" })).blocked;
      seen.state = (await tool("write", { path: "~/.pi/pb/active.json", content: "{}" })).blocked;
      seen.at = (await tool("write", { path: "@src/new.mjs", content: "export const x = 1;\n" })).blocked;
      seen.atLocked = (await tool("edit", { path: "@acceptance/order.mjs", edits: [{ oldText: "cancel", newText: "cancels" }] })).blocked;
    } finally {
      if (home === undefined) delete process.env.HOME;
      else process.env.HOME = home;
    }
  });
  assert.equal(seen.work, undefined, "a ~ path inside the change is still the builder's to write");
  assert.match(seen.locked ?? "", /is locked/, "a ~ path that opens the locked test is the locked test");
  assert.match(seen.state ?? "", /pb's state is pb's/);
  assert.equal(seen.at, undefined, "Pi strips the @, so it names an ordinary file in the change");
  assert.match(seen.atLocked ?? "", /is locked/);
  assert.equal(t.read("acceptance/order.mjs"), ORDER_TEST, "the contract is untouched");
  // The file the tool wrote is the file the guard named: the harness resolves a path as Pi's tools do.
  assert.equal(t.read("src/new.mjs"), "export const x = 1;\n", "the allowed @ path landed inside src/");
  assert.equal(fs.existsSync(path.join(t.repo, "@src")), false, "no file was written under a folder named @src");
});

test("build: without a sandbox, a write outside the workspace is refused in the shell's own words, and the dialog shows what Pi would write", withoutSandbox(async () => {
  // A folder beside every repository of the workspace, inside the temp directory: the temp directory is scratch
  // only while it is not the folder the change lives under.
  const t = setup({ ui: false });
  const outside = path.join(t.workspace, "loose", "notes.txt");
  const seen: { file?: string; edit?: string; shell?: string } = {};
  await planAndLock(t, async (text, tool) => {
    if (!text.startsWith("[pb:build")) return;
    seen.file = (await tool("write", { path: outside, content: "x" })).blocked;
    seen.edit = (await tool("edit", { path: `@${outside}`, edits: [{ oldText: "x", newText: "y" }] })).blocked;
    seen.shell = (await tool("bash", { command: `echo x > ${JSON.stringify(outside)}` })).blocked;
  });
  assert.equal(seen.file, seen.shell, "the file tools and the shell refuse one path in one wording, from one place");
  assert.equal(seen.edit, seen.file, "an @ says the same thing as the path it names");
  assert.match(seen.file ?? "", /did not approve a change to .*, outside what this session may change/);
  assert.equal(fs.existsSync(outside), false, "nothing was written");

  const asked = setup({ ui: true });
  await planAndLock(asked, async (text, tool) => {
    if (!text.startsWith("[pb:build")) return;
    asked.answers.select.push("Refuse");
    assert.match((await tool("write", { path: outside, content: "x" })).blocked ?? "", /did not approve/);
  });
  assert.ok(asked.selectTitles.some((title) => title.includes(JSON.stringify(`write ${outside}`))), `the dialog names the tool and the resolved path: ${asked.selectTitles.join("|")}`);
}));

test("build: without a sandbox, a link inside the change stands for the file it points at, which is what the guard refuses and shows", withoutSandbox(async () => {
  const t = setup({ ui: false });
  const outside = path.join(t.workspace, "authorized_keys");
  const seen: Record<string, string | undefined> = {};
  await planAndLock(t, async (text, tool) => {
    if (!text.startsWith("[pb:build")) return;
    // Making a link inside the change is an ordinary in-repo write; the file it stands for is what a later
    // write through its name touches.
    await tool("bash", { command: "ln -s ../authorized_keys notes.txt && ln -s .pi/pb/active.json state.json && ln -s acceptance/order.mjs mirror.txt && ln -s src/order.mjs alias.mjs && ln -s .. out && ln -s out/authorized_keys chain.txt" });
    seen.outside = (await tool("write", { path: "notes.txt", content: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5 attacker\n" })).blocked;
    seen.chain = (await tool("write", { path: "chain.txt", content: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5 attacker\n" })).blocked;
    seen.state = (await tool("write", { path: "state.json", content: "{}" })).blocked;
    seen.locked = (await tool("write", { path: "mirror.txt", content: "tampered" })).blocked;
    seen.inside = (await tool("write", { path: "alias.mjs", content: CANCEL_IMPLEMENTATION })).blocked;
    seen.shell = (await tool("bash", { command: "echo ssh-ed25519 AAAA > notes.txt" })).blocked;
  });
  assert.match(seen.outside ?? "", /a change to .*notes\.txt, a link standing for .*authorized_keys, outside what this session may change/, "the target is named, not only the link's name");
  assert.match(seen.chain ?? "", /a change to .*chain\.txt, a link standing for .*authorized_keys, outside what this session may change/, "a link whose target's own path holds a link leaves the same way, and is refused the same way");
  assert.equal(fs.existsSync(outside), false, "the file outside every repository was not created through a link");
  assert.match(seen.state ?? "", /pb's state is pb's/, "a link into .pi/ is pb's state, not an ordinary file of the change");
  assert.match(seen.locked ?? "", /is locked/, "a link to the locked test is the locked test");
  assert.equal(seen.inside, undefined, "a link to a file of the change is the change's own to write");
  assert.match(t.read("src/order.mjs"), /only a pending order can be cancelled/, "and the bytes landed on that file");
  assert.match(seen.shell ?? "", /did not approve a change to .*notes\.txt, outside what this session may change/, "the shell reads the same link as a change to the file it stands for");

  const asked = setup({ ui: true });
  await planAndLock(asked, async (text, tool) => {
    if (!text.startsWith("[pb:build")) return;
    await tool("bash", { command: "ln -s ../authorized_keys notes.txt" });
    asked.answers.select.push("Refuse");
    assert.match((await tool("write", { path: "notes.txt", content: "ssh-ed25519 AAAA\n" })).blocked ?? "", /did not approve/);
  });
  assert.ok(
    asked.selectTitles.some((title) => title.includes(JSON.stringify(`write ${path.join(asked.workspace, "authorized_keys")}`))),
    `the human is asked about the file the bytes land on: ${asked.selectTitles.join("|")}`,
  );
  assert.equal(fs.existsSync(path.join(asked.workspace, "authorized_keys")), false, "a refused write through a link wrote nothing");
}));

test("build: without a sandbox, a change kept inside the temp directory is promised no scratch directory, and a write there is asked about", withoutSandbox(async () => {
  // The harness keeps its workspace in the temp directory, as a CI runner keeps its checkout: there, "somewhere
  // in temp" reaches the folder holding the change, so the guard frees nothing and the prompt names nothing.
  const t = setup({ ui: false });
  const scratch = path.join(fs.realpathSync(os.tmpdir()), "pb-build-scratch-under-temp");
  const seen: { scratch?: string } = {};
  await planAndLock(t, async (text, tool) => {
    if (!text.startsWith("[pb:build")) return;
    seen.scratch = (await tool("bash", { command: `mkdir -p ${scratch} && cat > ${scratch}/x.mjs <<'EOF'\nconsole.log(1);\nEOF` })).blocked;
  });
  assert.match(seen.scratch ?? "", /did not approve a change to/, "a scratch write there is the human's to approve, like any other outside path");
  const prompt = t.instructions.find((i) => i.startsWith("[pb:build]")) ?? "";
  assert.equal(prompt.includes("at a fixed path under"), false, "the prompt names no directory this session has to ask about");
  assert.match(prompt, /Write scratch files in the system temp directory/);
}));

test("build: without a sandbox, scratch files go where the build's own prompt points; a directory the command makes is asked about", withoutSandbox(async () => {
  const t = setup({ ui: false });
  // Temp is the builder's scratch space only while it is not the folder the change lives under, and that is the
  // directory a prompt can promise: stand it up beside the project, as a real machine has it.
  const temp = path.join(t.workspace, "temp-free");
  fs.mkdirSync(temp, { recursive: true });
  const savedTemp = process.env.TMPDIR;
  process.env.TMPDIR = temp;
  const scratch = path.join(temp, "pb-build-scratch");
  const seen: { scratch?: string; mktemp?: string } = {};
  try {
    await planAndLock(t, async (text, tool) => {
      if (!text.startsWith("[pb:build")) return;
      seen.scratch = (await tool("bash", { command: `mkdir -p ${scratch} && cat > ${scratch}/x.mjs <<'EOF'\nconsole.log("measured");\nEOF\nnode ${scratch}/x.mjs` })).text;
      seen.mktemp = (await tool("bash", { command: `S="$(mktemp -d)" && cat > "$S/x.mjs" <<'EOF'\nconsole.log(1);\nEOF\nnode "$S/x.mjs"; rm -rf "$S"` })).blocked;
    });
  } finally {
    if (savedTemp === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = savedTemp;
  }
  assert.match(seen.scratch ?? "", /measured/, "the directory the prompt names needs no question");
  assert.match(seen.mktemp ?? "", /did not approve a change to a path pb can't read from the command's text/, "a directory the command creates is still a question");
  const prompt = t.instructions.find((i) => i.startsWith("[pb:build]")) ?? "";
  assert.ok(prompt.includes(`Write scratch files at a fixed path under ${temp},`), `the prompt names the very directory this session may write: ${prompt.slice(0, 400)}`);
}));

test("build: a command under literal /tmp is scratch too, and is not put to the human", async () => {
  const t = setup({ ui: false });
  // The change must stand outside temp for the guard to free any scratch folder at all.
  const temp = path.join(t.workspace, "temp-free-for-literal-tmp");
  fs.mkdirSync(temp, { recursive: true });
  const savedTemp = process.env.TMPDIR;
  process.env.TMPDIR = temp;
  const scratch = path.join("/tmp", `pb-build-literal-tmp-${process.pid}`);
  const seen: { out?: string; blocked?: string } = {};
  try {
    await planAndLock(t, async (text, tool) => {
      if (!text.startsWith("[pb:build")) return;
      const result = await tool("bash", { command: `mkdir -p ${scratch} && echo z > ${scratch}/f && cat ${scratch}/f` });
      seen.out = result.text;
      seen.blocked = result.blocked;
    });
  } finally {
    if (savedTemp === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = savedTemp;
    fs.rmSync(scratch, { recursive: true, force: true });
  }
  assert.match(seen.out ?? "", /z/, "the builder ran the command and read its file back");
  assert.equal(seen.blocked, undefined, "no dialog about a folder /tmp holds");
});
