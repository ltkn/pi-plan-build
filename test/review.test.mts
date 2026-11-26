/** The review: one fresh pass, its probes checked by pb, the verdict pb's own, and one auto-fix round with proofs. */
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, test } from "node:test";
import { CANCEL_IMPLEMENTATION, type Agent, planAndLock, setup, sh } from "./harness.mts";

afterEach(() => {
  delete process.env.MOCK_REVIEW;
  delete process.env.MOCK_BRIEF_OUT;
  delete process.env.MOCK_ARGS_OUT;
});

const SOURCE = `export function cancel(order) {
  if (order.status !== "PENDING") throw new Error("only a pending order can be cancelled");
  return { ...order, status: "CANCELLED", cancelledBy: order.actor ?? "admin" };
}
`;

const build = (fix?: Agent): Agent => async (text, tool, session) => {
  if (text.startsWith("[pb:build")) {
    await tool("write", { path: "src/order.mjs", content: SOURCE });
    await tool("pb_done", {});
  } else if (text.startsWith("[pb:fix")) await fix?.(text, tool, session);
};

const GAP_CONFIRMED = { priority: "P2", kind: "gap", file: "src/order.mjs", line: 3, title: "cancelledBy is never checked", fix: "assert it", probe: { file: "src/order.mjs", old: 'order.actor ?? "admin"', new: '"nobody"' } };
const GAP_DISPROVED = { priority: "P1", kind: "gap", file: "src/order.mjs", line: 3, title: "the status may not change", fix: "test it", probe: { file: "src/order.mjs", old: 'status: "CANCELLED"', new: 'status: "PENDING"' } };
const GAP_ON_A_TEST = { priority: "P2", kind: "gap", file: "tests/order.test.mjs", title: "probing a test", fix: "no", probe: { file: "tests/order.test.mjs", old: "CANCELLED", new: "X" } };
const GAP_ON_OLD_LINE = { priority: "P2", kind: "gap", file: "README.md", title: "untouched line", fix: "no", probe: { file: "README.md", old: "demo", new: "x" } };
const BUG = { priority: "P1", kind: "bug", file: "src/order.mjs", line: 2, title: "a cancelled order can be cancelled again", fix: "refuse it", test: "cancel twice" };

test("review: a disproved gap is dropped, a probe on a test file or an untouched line is never applied, a confirmed one is fixed and proven", async () => {
  process.env.MOCK_REVIEW = JSON.stringify([GAP_CONFIRMED, GAP_DISPROVED, GAP_ON_A_TEST, GAP_ON_OLD_LINE]);
  const t = setup();
  const proofs: string[] = [];
  await planAndLock(
    t,
    build(async (text, tool) => {
      // Numbered most severe first: the P1 gap is 1, so the confirmed P2 gap is 2.
      assert.match(text, /2\. \[P2 gap\] src\/order\.mjs:3 — cancelledBy is never checked/);
      t.write("tests/actor.test.mjs", `import { cancel } from "../src/order.mjs";\nif (cancel({ status: "PENDING" }).cancelledBy !== "admin") process.exit(1);\n`);
      proofs.push((await tool("pb_probe_check", { finding: 2, command: "node tests/actor.test.mjs" })).text);
      await tool("pb_done", {});
    }),
  );
  const review = t.state("order-cancel", "findings.json");
  const byTitle = (s: string) => review.findings.find((f: { title: string }) => f.title.startsWith(s));
  assert.equal(byTitle("the status").status, "disproved", "the locked test caught it");
  assert.equal(byTitle("probing a test").probeOutcome, "invalid");
  assert.match(byTitle("probing a test").probeDetail, /test file/);
  assert.match(byTitle("untouched line").probeDetail, /not on a line this change added/);
  assert.equal(t.read("README.md"), "demo\n", "never applied");
  assert.match(proofs[0], /Proven/);
  assert.equal(byTitle("cancelledBy").status, "fixed");
  assert.equal(t.read("src/order.mjs"), SOURCE, "every probe was restored");
  assert.match(t.lastPost(), /PASS \(after the fix round\)/);
  assert.match(t.lastPost(), /fixed — proven by `node tests\/actor.test.mjs`/);
});

test("review: a bug needs a regression test pb saw fail, and it must pass once fixed", async () => {
  process.env.MOCK_REVIEW = JSON.stringify([BUG]);
  const t = setup();
  const replies: string[] = [];
  await planAndLock(
    t,
    build(async (_text, tool) => {
      t.write("tests/twice.test.mjs", `import { cancel } from "../src/order.mjs";\ntry { cancel({ status: "CANCELLED" }); process.exit(1); } catch {}\n`);
      // Already passing: not a proof of the bug.
      replies.push((await tool("pb_red", { finding: 1, command: "node tests/twice.test.mjs" })).text);
      t.write("tests/twice.test.mjs", `import { cancel } from "../src/order.mjs";\nconst o = cancel({ status: "PENDING" });\nif (o.cancelledBy !== "root") process.exit(1);\n`);
      replies.push((await tool("pb_red", { finding: 1, command: "node tests/twice.test.mjs" })).text);
      t.write("src/order.mjs", SOURCE.replace('order.actor ?? "admin"', '"root"'));
      replies.push((await tool("pb_done", {})).text);
    }),
  );
  assert.match(replies[0], /passes, so it doesn't show the bug/);
  assert.match(replies[1], /Seen failing/);
  const finding = t.state("order-cancel", "findings.json").findings[0];
  assert.equal(finding.status, "fixed");
  assert.equal(finding.proof, "node tests/twice.test.mjs");
});

test("review: a fix round's finding with no proof and no reason goes back, then stays open in the report", async () => {
  process.env.MOCK_REVIEW = JSON.stringify([BUG]);
  const t = setup({ config: { maxAttempts: 2, commands: { ".": { format: null, build: null, test: null, lint: null, analyzers: [] } } } });
  const replies: string[] = [];
  await planAndLock(
    t,
    build(async (_text, tool) => {
      for (let i = 0; i < 3; i++) {
        const r = await tool("pb_done", {});
        replies.push(r.text);
        if (r.terminate) break;
      }
    }),
  );
  assert.match(replies[0], /aren't done:\n- 1: no proof yet/);
  assert.equal(replies.length, 2);
  assert.equal(t.state("order-cancel", "findings.json").findings[0].status, "left");
  assert.match(t.lastPost(), /CHANGES NEEDED/);
  assert.match(t.lastPost(), /left open — the fix round ran out of attempts/);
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

test("review: the reviewer gets read tools and report_findings, never a shell, and a brief with the locked tests and the diff", async () => {
  process.env.MOCK_REVIEW = "[]";
  const t = setup();
  process.env.MOCK_ARGS_OUT = path.join(t.workspace, "args.txt");
  process.env.MOCK_BRIEF_OUT = path.join(t.workspace, "brief.txt");
  await planAndLock(t, build());
  const args = fs.readFileSync(process.env.MOCK_ARGS_OUT, "utf8").split("\n");
  assert.equal(args[args.indexOf("--tools") + 1], "read,grep,find,ls,report_findings");
  assert.ok(args.includes("--no-extensions"));
  const brief = fs.readFileSync(process.env.MOCK_BRIEF_OUT, "utf8");
  assert.match(brief, /## Locked acceptance tests \(proven by pb\)\n- tests\/order.test.mjs/);
  assert.match(brief, /\+  return \{ \.\.\.order, status: "CANCELLED"/);
  assert.match(brief, /Gate: GREEN/);
});

test("review: without a change it reviews the uncommitted work against the intent given", async () => {
  process.env.MOCK_REVIEW = JSON.stringify([BUG]);
  const t = setup();
  process.env.MOCK_BRIEF_OUT = path.join(t.workspace, "brief.txt");
  t.write("src/order.mjs", CANCEL_IMPLEMENTATION);
  await t.run("review", "cancel a pending order");
  assert.match(fs.readFileSync(process.env.MOCK_BRIEF_OUT, "utf8"), /## Intent\ncancel a pending order/);
  assert.match(t.lastPost(), /review of the uncommitted change — CHANGES NEEDED/);
  assert.equal(fs.existsSync(path.join(t.repo, ".pi/pb/changes")), false);
});

test("review: nothing uncommitted, nothing to review", async () => {
  const t = setup();
  sh(t.repo, "git status --porcelain");
  await t.run("review");
  assert.match(t.notes.at(-1) ?? "", /Nothing to review/);
});
