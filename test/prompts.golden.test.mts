/**
 * Every prompt pb sends, rendered with fixed inputs and compared with test/golden/<name>.txt, whose first line
 * is its word count: information for review, never a cap. A prompt change fails this test until
 * `UPDATE_GOLDEN=1 npm test` rewrites the snapshot, so it lands as a reviewable text diff.
 */
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import type { Finding, Lock } from "../extensions/pb/change.ts";
import {
  EXPLORER_SYSTEM,
  FOLLOW_UP_SYSTEM,
  REFEREE_PROMPT,
  REFEREE_SYSTEM,
  REVIEWER_SYSTEM,
  builderPrompt,
  compactionSummary,
  explorerBrief,
  followUpBrief,
  PLANNER_SUMMARY_INSTRUCTIONS,
  lockNowPrompt,
  testWriterSystem,
  writerBrief,
  writerFinalTurn,
  WRITER_PROMPT,
  planPrompt,
  plannerSection,
  reviseNowPrompt,
  revisePrompt,
  reviserSection,
  refereeBrief,
  refereeFinalTurn,
  reviewBrief,
  reviewFinalTurn,
  trierFinalTurn,
  trierSystem,
  tryBrief,
} from "../extensions/pb/prompts.ts";

const LOCK: Lock = {
  name: "order-cancel",
  title: "Admins can cancel a pending order",
  lockedAt: "2026-01-01 00:00:00",
  tests: [{ path: "acceptance/cancel-order.mjs", sha256: "0".repeat(64) }, { path: "../web/acceptance/cancel-order.mjs", sha256: "1".repeat(64) }],
  fixtures: [{ source: "fixtures/order.json", copies: ["../web/fixtures/order.json"] }],
  fixtureFiles: [],
  commandInputs: [],
  repos: [],
  others: [],
  changedWhilePlanning: [],
  passingAtLock: [],
  requests: [],
};
const BRIEF = "# Admins can cancel a pending order\n\n## Goal\nA pending order can be cancelled by an admin; any other order refuses with 409.\n\n## Decisions\n- 409 for a non-pending order: the client shows its message.";
// What a review leaves: the P0/P1 list the builder is sent, and a P2 only the human reads.
const OPEN: Finding[] = [
  { id: 1, priority: "P1", kind: "bug", file: "src/order/cancel.ts", line: 12, title: "a shipped order can be cancelled", detail: "guard the transition with WHERE status = 'PENDING'; the regression test worth having cancels a shipped order and expects 409", status: "open" },
];
const FINDINGS: Finding[] = [...OPEN, { id: 2, priority: "P2", kind: "gap", file: "src/order/cancel.ts", line: 20, title: "the audit row is never checked", detail: "assert the audit row the handler writes, through the real endpoint", status: "open" }];
const DIRECTION = "keep the API as it is";
// A placeholder temp directory: a prompt names the machine's real one, so the snapshot pins the sentence, not the path.
const TEMP = "/tmp/pb-golden-temp";

const RENDERED: Record<string, string> = {
  "planner-section": plannerSection(undefined, TEMP, false),
  "planner-section-sandboxed": plannerSection(undefined, TEMP, true),
  plan: planPrompt("let admins cancel a pending order"),
  "planner-summary-instructions": PLANNER_SUMMARY_INSTRUCTIONS,
  // The human's /pb:build during planning: the only message that lets the planner lock.
  // The fresh test writer pb_lock starts: its role, with and without an OS sandbox, its brief and its last turn.
  "test-writer": testWriterSystem(TEMP, false),
  "test-writer-sandboxed": testWriterSystem(TEMP, true),
  "writer-brief": writerBrief({
    brief: BRIEF,
    behaviours: ["cancelling a pending order through POST /orders/:id/cancel answers 200 and the order reads CANCELLED", "cancelling a shipped order answers 409 and leaves it SHIPPED"],
    notes: "the first attempt called a private helper: drive the HTTP route",
    fixtures: ["../web/fixtures/order.json"],
    repos: [{ name: ".", test: "./mvnw -B test", native: "maven" }, { name: "../web", test: "npm test", native: undefined }],
    steps: 80,
    pointers: ["src/order/cancel.ts:12", "../web/src/order.mjs"],
  }),
  "writer-prompt": WRITER_PROMPT,
  "writer-final-turn": writerFinalTurn,
  "lock-now": lockNowPrompt(),
  "lock-now-direction": lockNowPrompt(DIRECTION),
  // Reopening a built change's plan: the reviser's role, its first message, and the human's /pb:build there.
  "reviser-section": reviserSection(undefined, TEMP, false),
  "reviser-section-sandboxed": reviserSection(undefined, TEMP, true),
  revise: revisePrompt({ what: "the audit row should name who cancelled", lock: LOCK, brief: BRIEF, state: "PASS (1 P2 open)", changed: ["src/order/cancel.ts", "acceptance/order-cancel.test.ts"], findings: FINDINGS.slice(1), gate: "Gate: GREEN\nPassed: lock, locked tests." }),
  "revise-now": reviseNowPrompt(DIRECTION),
  "builder-direction": builderPrompt({ lock: LOCK, brief: BRIEF, temp: TEMP, direction: DIRECTION }),
  "builder-direction-others": builderPrompt({ lock: LOCK, brief: BRIEF, temp: TEMP, others: FINDINGS.slice(1), built: true, direction: "fix 2" }),
  builder: builderPrompt({ lock: LOCK, brief: BRIEF, temp: TEMP }),
  "builder-seeded": builderPrompt({ lock: LOCK, brief: BRIEF, temp: TEMP, changed: ["src/order.mjs"], pendingRequests: [{ path: "acceptance/cancel-order.mjs", reason: "the message is wrong" }], assumed: ["retries keep the original timestamp"], lastGate: "Gate: GREEN" }),
  "builder-sandboxed": builderPrompt({ lock: LOCK, brief: BRIEF, temp: TEMP, sandboxed: true }),
  // A locked test in the project's own framework: the builder is told how to run it alone, and that the suite proves it.
  "builder-native-sandboxed": builderPrompt({
    lock: { ...LOCK, tests: [{ path: "src/test/java/ark/orders/OrderCancelTest.java", sha256: "2".repeat(64), native: { runner: "maven", cases: 3, target: "ark.orders.OrderCancelTest" } }], fixtures: [] },
    brief: BRIEF,
    runs: { "src/test/java/ark/orders/OrderCancelTest.java": "./mvnw -B -q test -Dtest=ark.orders.OrderCancelTest -Dsurefire.failIfNoSpecifiedTests=false" },
    temp: TEMP,
    sandboxed: true,
  }),
  "builder-fix-pass": builderPrompt({ lock: LOCK, brief: BRIEF, temp: TEMP, findings: OPEN, rest: 3, direction: DIRECTION }),
  // pb's own fix passes, each in a fresh session: after the full review, and after a follow-up that made progress.
  "builder-auto-fix-pass": builderPrompt({ lock: LOCK, brief: BRIEF, temp: TEMP, findings: OPEN, rest: 3, fixPass: {} }),
  "builder-auto-fix-pass-progress": builderPrompt({ lock: LOCK, brief: BRIEF, temp: TEMP, findings: OPEN, rest: 0, fixPass: { progress: { before: 5, after: 2 } } }),
  compaction: compactionSummary({ lock: LOCK, changed: ["src/order/cancel.ts"], lastGate: "Gate: RED — 1 problem", pendingRequests: [{ path: "acceptance/cancel-order.mjs", reason: "the message is wrong" }], stage: "fixing", findings: FINDINGS, rest: 3, direction: DIRECTION, assumed: ["retries keep the original timestamp"], temp: TEMP, sandboxed: true }),
  reviewer: REVIEWER_SYSTEM,
  "follow-up-reviewer": FOLLOW_UP_SYSTEM,
  explorer: EXPLORER_SYSTEM,
  "explorer-brief": explorerBrief("where are orders cancelled?", 40, "order-cancel", ["src/order/cancel.ts:12"]),
  trier: trierSystem(TEMP, false),
  "trier-sandboxed": trierSystem(TEMP, true),
  "trier-brief": tryBrief("does cancel throw on a shipped order?", "Limits: a command stops after 1800s.", 40, "order-cancel"),
  "trier-final-turn": trierFinalTurn,
  "review-brief": reviewBrief({ title: LOCK.title, brief: BRIEF, lockedTests: LOCK.tests.map((t) => t.path), gate: "Gate: GREEN", diff: "+ cancel()", truncated: ["src/order/big.ts"], steps: 60, pointers: ["src/order/cancel.ts:12"] }),
  "follow-up-brief": followUpBrief({ title: LOCK.title, brief: BRIEF, findings: OPEN, gate: "Gate: GREEN", fixDiff: "+ guard the transition", changedFiles: ["src/order.mjs", "../web/src/order.mjs"], steps: 20 }),
  // The message pb sends when a reviewer's steps run out: it is that run's last chance to report.
  "review-final-turn": reviewFinalTurn("report_findings"),
  "follow-up-final-turn": reviewFinalTurn("report_follow_up"),
  referee: REFEREE_SYSTEM,
  "referee-brief": refereeBrief({
    brief: BRIEF,
    requests: [
      { id: 1, path: "acceptance/cancel-order.mjs", counts: "0 → 0 cases, 2 → 2 assertions", diff: '@@ -1 +1 @@\n-import { cancel } from "../src/order.mjs";\n+import { cancel } from "../src/order/index.mjs";', reason: "the module moved when the order code was split" },
      { id: 2, path: "acceptance/refund-order.mjs", counts: "0 → 0 cases, 1 → 1 assertions", diff: '@@ -1 +1 @@\n-assert.equal(refund(order).status, "REFUNDED");\n+assert.equal(refund(order).status, "PENDING_REFUND");', reason: "refunds are asynchronous" },
    ],
  }),
  "referee-prompt": REFEREE_PROMPT,
  "referee-final-turn": refereeFinalTurn,
};

test("scratch hint: a temp directory that isn't a plain line is not named", () => {
  // What the session is told must be the directory the guard reads as temp, so a path that would be shown as
  // something else than given goes unnamed: an unquoted question stays, a false promise of freedom doesn't.
  const odd = "/tmp/two  spaces";
  const text = trierSystem(odd, false);
  assert.equal(text.includes(odd), false, "the path shown is never one the session may not write");
  assert.match(text, /Write scratch files in the system temp directory, and give commands literal arguments/);
});

// A prompt that hands out a scratch directory must say who is asked about a path the command builds for itself:
// a sentence that promised freedom there would promise more than the guard gives.
for (const [name, text] of Object.entries(RENDERED)) {
  if (!text.includes("Write scratch files")) continue;
  test(`scratch hint: ${name} says who is asked`, () => {
    // Inside the sandbox no path is read from text, so the hint promises the boundary instead of a question.
    if (name.endsWith("-sandboxed") || text.includes("Your shell runs in a sandbox")) {
      assert.match(text, /Write scratch files under \S+\./);
      assert.match(text, /Your shell runs in a sandbox: [^\n]*"Operation not permitted"/);
      assert.doesNotMatch(text, /asks (me|the human) about\./, "inside the sandbox no path is a question");
    }
    else assert.match(text, /Write scratch files at a fixed path under \S+, [^\n]*asks (me|the human) about\./);
  });
}

const dir = path.join(path.dirname(new URL(import.meta.url).pathname), "golden");
const words = (s: string) => s.split(/\s+/).filter(Boolean).length;

for (const [name, text] of Object.entries(RENDERED)) {
  test(`golden prompt: ${name}`, () => {
    const file = path.join(dir, `${name}.txt`);
    const snapshot = `words: ${words(text)}\n\n${text}\n`;
    if (process.env.UPDATE_GOLDEN === "1") {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(file, snapshot);
    }
    assert.equal(snapshot, fs.readFileSync(file, "utf8"));
  });
}
