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
import { EXPLORER_SYSTEM, REVIEWER_SYSTEM, TRY_SYSTEM, approachPrompt, builderPrompt, compactionSummary, explorerBrief, fixPrompt, planPrompt, plannerSection, reviewBrief, tryBrief } from "../extensions/pb/prompts.ts";

const LOCK: Lock = {
  name: "order-cancel",
  title: "Admins can cancel a pending order",
  lockedAt: "2026-01-01 00:00:00",
  tests: [{ path: "src/order/cancel.test.ts", sha256: "0".repeat(64) }, { path: "../web/src/cancel.test.ts", sha256: "1".repeat(64) }],
  fixtures: [{ source: "fixtures/order.json", copies: ["../web/fixtures/order.json"] }],
  fixtureFiles: [],
  commands: [
    { repo: ".", runner: "npx-vitest", files: ["src/order/cancel.test.ts"], command: "npx vitest run src/order/cancel.test.ts", argv: ["npx", "vitest", "run", "src/order/cancel.test.ts"] },
    { repo: "../web", runner: "npx-vitest", files: ["src/cancel.test.ts"], command: "npx vitest run src/cancel.test.ts", argv: ["npx", "vitest", "run", "src/cancel.test.ts"] },
  ],
  commandInputs: [],
  repos: [],
  others: [],
  changedWhilePlanning: [],
  passingAtLock: [],
  requests: [],
};
const BRIEF = "# Admins can cancel a pending order\n\n## Goal\nA pending order can be cancelled by an admin; any other order refuses with 409.\n\n## Decisions\n- 409 for a non-pending order: the client shows its message.";
const FINDINGS: Finding[] = [
  { id: 1, priority: "P1", kind: "bug", file: "src/order/cancel.ts", line: 12, title: "a shipped order can be cancelled", fix: "guard the transition with WHERE status = 'PENDING'", test: "cancel a shipped order: expect 409", status: "open" },
  { id: 2, priority: "P2", kind: "gap", file: "src/order/cancel.ts", line: 20, title: "the audit row is never checked", fix: "assert the audit row", probe: { file: "src/order/cancel.ts", old: "audit(order)", new: "void 0" }, status: "open" },
];

const RENDERED: Record<string, string> = {
  "planner-section": plannerSection(),
  plan: planPrompt("let admins cancel a pending order"),
  approach: approachPrompt(""),
  builder: builderPrompt({ lock: LOCK, brief: BRIEF }),
  fix: fixPrompt({ name: "order-cancel", items: FINDINGS, direction: "keep the API as it is" }),
  compaction: compactionSummary({ lock: LOCK, changed: ["src/order/cancel.ts"], lastGate: "Gate: RED — 1 problem", pendingRequests: [], fixItems: FINDINGS }),
  reviewer: REVIEWER_SYSTEM,
  explorer: EXPLORER_SYSTEM,
  "explorer-brief": explorerBrief("where are orders cancelled?", 40, "order-cancel"),
  trier: TRY_SYSTEM,
  "trier-brief": tryBrief("does cancel throw on a shipped order?", "Limits: a command stops after 1800s.", 40, "order-cancel"),
  "review-brief": reviewBrief({ title: LOCK.title, brief: BRIEF, lockedTests: LOCK.tests.map((t) => t.path), gate: "Gate: GREEN", diff: "+ cancel()" }),
};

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
