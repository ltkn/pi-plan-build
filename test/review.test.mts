/** The review: one fresh pass, its probes checked by pb, the verdict pb's own, and one auto-fix round with proofs. */
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, test } from "node:test";
import { forgetLiveSession, markLiveSession } from "../extensions/pb/change.ts";
import { readConfig } from "../extensions/pb/config.ts";
import { gateWorkspaceRoot } from "../extensions/pb/gate-workspace.ts";
import { REVIEW_FINAL_TURN } from "../extensions/pb/prompts.ts";
import { prepareProbe, recoveryFile, runProbe, withProbe } from "../extensions/pb/probe.ts";
import { testsFailed } from "../extensions/pb/test-reports.ts";
import { projectRepo, snapshot } from "../extensions/pb/workspace.ts";
import { CANCEL_IMPLEMENTATION, LOCK, ORDER_TEST, type Agent, planAndLock, setup, sh } from "./harness.mts";

afterEach(() => {
  delete process.env.MOCK_REVIEW;
  delete process.env.MOCK_REVIEW_STEPS;
  delete process.env.MOCK_REVIEW_IGNORES_STEER;
  delete process.env.MOCK_STEER_OUT;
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
const GAP_ON_A_TEST = { priority: "P2", kind: "gap", file: "acceptance/order.mjs", title: "probing a test", fix: "no", probe: { file: "acceptance/order.mjs", old: "CANCELLED", new: "X" } };
const GAP_ON_OLD_LINE = { priority: "P2", kind: "gap", file: "README.md", title: "untouched line", fix: "no", probe: { file: "README.md", old: "demo", new: "x" } };
const BUG = { priority: "P1", kind: "bug", file: "src/order.mjs", line: 2, title: "a cancelled order can be cancelled again", fix: "refuse it", test: "cancel twice" };
const GAP_BROKEN_BUILD = { priority: "P2", kind: "gap", file: "src/order.mjs", line: 3, title: "a probe that breaks the build", fix: "no", probe: { file: "src/order.mjs", old: 'order.actor ?? "admin"', new: "order.actor ?? (" } };
const GAP_MULTILINE = {
  priority: "P2",
  kind: "gap",
  file: "src/order.mjs",
  line: 2,
  title: "a probe that also touches an unchanged line",
  fix: "no",
  probe: {
    file: "src/order.mjs",
    old: 'export function cancel(order) {\n  if (order.status !== "PENDING") throw new Error("only a pending order can be cancelled");',
    new: 'export function cancel(order) {\n  if (false) throw new Error("only a pending order can be cancelled");',
  },
};

test("test reports: a parsed failure is red even when the runner exits 0", () => {
  assert.equal(testsFailed({ ok: true }, [{ name: "a", message: "failed" }]), true);
  assert.equal(testsFailed({ ok: true }, []), false);
  assert.equal(testsFailed({ ok: false }), true);
});

test("probe: a failing JUnit report that exits 0 disproves the gap", async () => {
  const t = setup({ config: { commands: { ".": { format: null, build: null, test: "node run-tests.mjs", lint: null, analyzers: [] } } } });
  t.write("acceptance/order.mjs", ORDER_TEST);
  t.write("run-tests.mjs", `import fs from "node:fs";\nimport { spawnSync } from "node:child_process";\nconst r = spawnSync(process.execPath, ["acceptance/order.mjs"], { stdio: "ignore" });\nfs.mkdirSync("target/surefire-reports", { recursive: true });\nfs.writeFileSync("target/surefire-reports/TEST-a.xml", r.status === 0 ? "<testsuite/>" : '<testsuite><testcase classname="app.OrderTest" name="cancels"><failure message="expected CANCELLED"/></testcase></testsuite>');\n`);
  const repo = projectRepo(t.repo);
  const base = snapshot(repo, "base")!;
  const original = t.read("src/order.mjs");
  const probe = { at: { repo, rel: "src/order.mjs" }, file: "src/order.mjs", original, probed: original.replace("return order;", 'return { ...order, status: "WRONG" };') };
  const result = await runProbe({ cwd: t.repo, config: readConfig(t.repo).config, repos: [{ repo, base }], probe });
  assert.equal(result.outcome, "disproved", "a failing test exits 0 but its report still disproves the gap");
  assert.equal(t.read("src/order.mjs"), original, "the probe was restored");
});

test("probe: a project command's side effects stay in the private copy, never the real tree", async () => {
  const t = setup({ config: { commands: { ".": { format: null, build: null, test: "node side-effect.mjs", lint: null, analyzers: [] } } } });
  t.write("acceptance/order.mjs", ORDER_TEST);
  t.write("side-effect.mjs", `import fs from "node:fs";\nfs.writeFileSync("probe-side-effect.txt", "written by the reviewer's test script");\n`);
  const repo = projectRepo(t.repo);
  const base = snapshot(repo, "base")!;
  const original = t.read("src/order.mjs");
  const probe = { at: { repo, rel: "src/order.mjs" }, file: "src/order.mjs", original, probed: original.replace("return order;", 'return { ...order, status: "WRONG" };') };
  const result = await runProbe({ cwd: t.repo, config: readConfig(t.repo).config, repos: [{ repo, base }], probe });
  assert.equal(result.outcome, "confirmed", result.detail);
  assert.equal(fs.existsSync(path.join(t.repo, "probe-side-effect.txt")), false, "a probe's test script cannot write into the working tree");
  assert.equal(t.read("src/order.mjs"), original, "the probe was restored");
});

test("probe: a probe that runs no tests is inconclusive", async () => {
  const t = setup({ config: { commands: { ".": { format: null, build: null, test: "node empty-vitest.mjs vitest", lint: null, analyzers: [] } } } });
  t.write("acceptance/order.mjs", ORDER_TEST);
  t.write("empty-vitest.mjs", `import fs from "node:fs";\nconst out = process.argv.find((a) => a.startsWith("--outputFile.json="))?.split("=")[1];\nif (out) fs.writeFileSync(out, JSON.stringify({ testResults: [] }));\n`);
  const repo = projectRepo(t.repo);
  const base = snapshot(repo, "base")!;
  const original = t.read("src/order.mjs");
  const probe = { at: { repo, rel: "src/order.mjs" }, file: "src/order.mjs", original, probed: original.replace("return order;", 'return { ...order, status: "WRONG" };') };
  const result = await runProbe({ cwd: t.repo, config: readConfig(t.repo).config, repos: [{ repo, base }], probe });
  assert.equal(result.outcome, "inconclusive");
  assert.match(result.detail, /ran no tests/);
});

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
      proofs.push((await tool("pb_probe_check", { finding: 2, command: { runner: "node", files: ["tests/actor.test.mjs"] } })).text);
      await tool("pb_done", {});
    }),
  );
  const review = t.state("order-cancel", "findings.json");
  const byTitle = (s: string) => review.findings.find((f: { title: string }) => f.title.startsWith(s));
  assert.equal(byTitle("the status").status, "disproved", "the locked test caught it");
  assert.equal(byTitle("probing a test").probeOutcome, "invalid");
  assert.match(byTitle("probing a test").probeDetail, /locked test/);
  assert.match(byTitle("untouched line").probeDetail, /not on a line this change added/);
  assert.equal(t.read("README.md"), "demo\n", "never applied");
  assert.match(proofs[0], /Proven/);
  assert.equal(byTitle("cancelledBy").status, "fixed");
  assert.equal(t.read("src/order.mjs"), SOURCE, "every probe was restored");
  assert.match(t.lastPost(), /PASS \(after the fix round\)/);
  assert.match(t.lastPost(), /fixed — proven by `node tests\/actor.test.mjs`/);
});

test("review: a probe is run against every locked test, so one caught by the second is disproved, not confirmed", async () => {
  process.env.MOCK_REVIEW = JSON.stringify([GAP_CONFIRMED]);
  const t = setup();
  const actor = `import { cancel } from "../src/order.mjs";\nif (cancel({ status: "PENDING" }).cancelledBy !== "admin") process.exit(1);\n`;
  await planAndLock(t, build(), LOCK({ tests: [{ path: "acceptance/order.mjs", content: ORDER_TEST }, { path: "acceptance/actor.mjs", content: actor }] }));
  const finding = t.state("order-cancel", "findings.json").findings[0];
  assert.equal(finding.status, "disproved", finding.probeDetail);
  assert.match(finding.probeDetail, /node acceptance\/actor\.mjs/);
});

test("review: a probe that breaks the build proves nothing", async () => {
  process.env.MOCK_REVIEW = JSON.stringify([GAP_BROKEN_BUILD]);
  const t = setup({ config: { commands: { ".": { format: null, build: "node build.mjs", test: null, lint: null, analyzers: [] } } } });
  t.write("build.mjs", `import("./src/order.mjs").catch((e) => { console.error(e); process.exit(1); });\n`);
  await planAndLock(t, build());
  const replies: string[] = [];
  t.agent.script = async (_text, tool) => {
    t.write("tests/actor.test.mjs", `import { cancel } from "../src/order.mjs";\nprocess.exit(1);\n`);
    replies.push((await tool("pb_probe_check", { finding: 1, command: { runner: "node", files: ["tests/actor.test.mjs"] } })).text);
    await tool("pb_done", { untested: [{ finding: 1, reason: "the probe breaks the build" }] });
  };
  await t.run("fix", "1");
  assert.match(replies[0], /build fails with the probe applied/);
  const finding = t.state("order-cancel", "findings.json").findings[0];
  assert.equal(finding.proof, undefined, "a broken build is not a proof");
  assert.equal(finding.status, "open", "a model-written reason cannot close a finding");
  assert.equal(t.read("src/order.mjs"), SOURCE, "the probe was restored");
});

test("review: a probe that also touches an unchanged line never applied", async () => {
  process.env.MOCK_REVIEW = JSON.stringify([GAP_MULTILINE]);
  const t = setup();
  await planAndLock(t, build());
  const finding = t.state("order-cancel", "findings.json").findings[0];
  assert.equal(finding.status, "lead");
  assert.match(finding.probeDetail, /not on a line this change added/);
  assert.equal(t.read("src/order.mjs"), SOURCE, "nothing was probed");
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
      replies.push((await tool("pb_red", { finding: 1, command: { runner: "node", files: ["tests/twice.test.mjs"] } })).text);
      t.write("tests/twice.test.mjs", `import { cancel } from "../src/order.mjs";\nconst o = cancel({ status: "PENDING" });\nif (o.cancelledBy !== "root") process.exit(1);\n`);
      replies.push((await tool("pb_red", { finding: 1, command: { runner: "node", files: ["tests/twice.test.mjs"] } })).text);
      t.write("src/order.mjs", SOURCE.replace('order.actor ?? "admin"', '"root"'));
      replies.push((await tool("pb_done", {})).text);
    }),
  );
  assert.match(replies[0], /passes, so it doesn't show the bug/);
  assert.match(replies[1], /Seen failing/);
  const finding = t.state("order-cancel", "findings.json").findings[0];
  assert.equal(finding.status, "fixed");
  assert.deepEqual(finding.proof, { runner: "node", files: ["tests/twice.test.mjs"] });
  const { sha256 } = await import("../extensions/pb/change.ts");
  const entry = finding.proofFiles.find((x: { path: string }) => x.path === "tests/twice.test.mjs");
  assert.equal(entry?.sha256, sha256(t.read("tests/twice.test.mjs")), "the proof is bound to the bytes pb saw");
  assert.deepEqual(t.state("order-cancel", "lock.json").tests.map((x: { path: string }) => x.path), ["acceptance/order.mjs"], "a proof never joins the acceptance tests");
});

test("review: a proof written for the project's own runner leaves the gate green, since the gate never runs it as a locked test", async () => {
  process.env.MOCK_REVIEW = JSON.stringify([BUG]);
  const t = setup();
  // Passes only under its own runner (\`node --test\`), as a vitest or jest test does: plain \`node <file>\` fails it.
  const regression = `import test from "node:test";\nimport assert from "node:assert/strict";\nimport { cancel } from "../src/order.mjs";\ntest("an order is cancelled by root", () => {\n  assert.ok(process.env.NODE_TEST_CONTEXT, "run me with node --test");\n  assert.equal(cancel({ status: "PENDING" }).cancelledBy, "root");\n});\n`;
  const replies: string[] = [];
  // This suite itself runs under \`node --test\`, whose marker every child would inherit.
  const inherited = process.env.NODE_TEST_CONTEXT;
  delete process.env.NODE_TEST_CONTEXT;
  try {
    await planAndLock(
      t,
      build(async (_text, tool) => {
        t.write("tests/twice.test.mjs", regression);
        replies.push((await tool("pb_red", { finding: 1, command: { runner: "node-test", files: ["tests/twice.test.mjs"] } })).text);
        t.write("src/order.mjs", SOURCE.replace('order.actor ?? "admin"', '"root"'));
        replies.push((await tool("pb_done", {})).text);
      }),
    );
  } finally {
    if (inherited !== undefined) process.env.NODE_TEST_CONTEXT = inherited;
  }
  assert.match(replies[0], /Seen failing/);
  assert.equal(t.state("order-cancel", "gate.json").last.ok, true, replies[1]);
  assert.equal(t.state("order-cancel", "findings.json").findings[0].status, "fixed");
});

test("review: a suite-level proof is still bound to every test the fix round wrote", async () => {
  process.env.MOCK_REVIEW = JSON.stringify([BUG]);
  const t = setup();
  await planAndLock(
    t,
    build(async (_text, tool) => {
      t.write("tests/evidence.test.mjs", `import { cancel } from "../src/order.mjs";\nconst o = cancel({ status: "PENDING" });\nif (o.cancelledBy !== "root") process.exit(1);\n`);
      t.write("run-one.mjs", 'import "./tests/evidence.test.mjs";\n');
      const r = await tool("pb_red", { finding: 1, command: { runner: "node", files: ["run-one.mjs"] } });
      assert.match(r.text, /Seen failing/);
    }),
  );
  const proofFiles = t.state("order-cancel", "findings.json").findings[0].proofFiles.map((x: { path: string }) => x.path);
  assert.ok(proofFiles.includes("tests/evidence.test.mjs"), "bound even though the command never named it");
});

test("review: a proof that runs no tests proves nothing", async () => {
  process.env.MOCK_REVIEW = JSON.stringify([BUG]);
  const t = setup();
  t.write("empty-vitest.mjs", `import fs from "node:fs";\nconst out = process.argv.find((a) => a.startsWith("--outputFile.json="))?.split("=")[1];\nif (out) fs.writeFileSync(out, JSON.stringify({ testResults: [] }));\n`);
  let reply = "";
  await planAndLock(
    t,
    build(async (_text, tool) => {
      reply = (await tool("pb_red", { finding: 1, command: { runner: "node", files: ["empty-vitest.mjs"] } })).text;
      await tool("pb_done", {});
    }),
  );
  assert.match(reply, /ran no tests/);
});

test("review: a proof command can't write outside the machine", async () => {
  process.env.MOCK_REVIEW = JSON.stringify([BUG]);
  const t = setup();
  let error = "";
  await planAndLock(
    t,
    build(async (_text, tool) => {
      error = (await tool("pb_red", { finding: 1, command: { runner: "kubectl", files: ["pod"] } })).error ?? "";
      await tool("pb_done", {});
    }),
  );
  assert.match(error, /pb builds the argv itself/);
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
  assert.match(brief, /## Locked acceptance tests \(proven by pb\)\n- acceptance\/order.mjs/);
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

test("probe: a file edited before pb applies the probe is left alone", async () => {
  const t = setup();
  const original = t.read("src/order.mjs");
  t.write("src/order.mjs", "changed by the human\n");
  const p = { at: { repo: projectRepo(t.repo), rel: "src/order.mjs" }, file: "src/order.mjs", original, probed: "probed\n" };
  const result = await withProbe(t.repo, p, async () => "ran");
  assert.equal(result.value, undefined, "the probe was not applied");
  assert.equal(result.editedMeanwhile, true);
  assert.equal(t.read("src/order.mjs"), "changed by the human\n");
  assert.equal(fs.existsSync(recoveryFile(t.repo, path.join(t.repo, "src/order.mjs"))), false);
});

test("fix: a proof can name the repository that holds its test", async () => {
  process.env.MOCK_REVIEW = JSON.stringify([{ ...BUG, file: "../web/src/view.mjs" }]);
  const t = setup({ sibling: true });
  let seen = "";
  await planAndLock(
    t,
    build(async (_text, tool) => {
      t.write("tests/cross.test.mjs", "process.exit(1);\n");
      seen = (await tool("pb_red", { finding: 1, command: { runner: "node", files: ["tests/cross.test.mjs"], repo: "." } })).text;
    }),
  );
  assert.match(seen, /Seen failing/);
  assert.equal(t.state("order-cancel", "findings.json").findings[0].proofRepo, ".");
});

test("review: swapping a proof's file after pb saw it fail is not accepted", async () => {
  process.env.MOCK_REVIEW = JSON.stringify([BUG]);
  const t = setup({ config: { maxAttempts: 2, commands: { ".": { format: null, build: null, test: null, lint: null, analyzers: [] } } } });
  const replies: string[] = [];
  await planAndLock(
    t,
    build(async (_text, tool) => {
      t.write("check.mjs", "process.exit(1);\n");
      replies.push((await tool("pb_red", { finding: 1, command: { runner: "node", files: ["check.mjs"] } })).text);
      t.write("check.mjs", "process.exit(0);\n");
      await tool("pb_done", {});
      await tool("pb_done", {});
    }),
  );
  assert.match(replies[0] ?? "", /Seen failing/);
  assert.ok(!/PASS/.test(t.lastPost()), "a swapped proof never yields PASS");
  assert.notEqual(t.state("order-cancel", "findings.json").findings[0].status, "fixed");
});

test("probe: a symlink is never a probe target", async () => {
  const t = setup();
  fs.symlinkSync(path.join(t.repo, "src/order.mjs"), path.join(t.repo, "src/link.mjs"));
  const prepared = prepareProbe(t.repo, [], { file: "src/link.mjs", old: "export function cancel", new: "x" });
  assert.ok("invalid" in prepared);
  assert.match(prepared.invalid, /links are not probe targets/);
  assert.equal(fs.lstatSync(path.join(t.repo, "src/link.mjs")).isSymbolicLink(), true, "the link is left alone");
});

test("fix: /pb:fix cannot move a live fix round into another session", async () => {
  process.env.MOCK_REVIEW = JSON.stringify([BUG]);
  const t = setup();
  await planAndLock(t, build());
  const owner = t.active()?.build;
  const other = path.join(t.workspace, "other.jsonl");
  fs.writeFileSync(other, "{}\n");
  markLiveSession(other);
  const write = (pid: number) => fs.writeFileSync(path.join(t.repo, ".pi/pb/active.json"), JSON.stringify({ ...t.active(), build: other, pid }));
  write(process.pid);
  await t.run("fix", "1");
  assert.match(t.notes.at(-1) ?? "", /being worked on in another session/);
  assert.equal(t.active()?.build, other, "ownership did not move");
  forgetLiveSession(other);
  write(2 ** 22 + 12345);
  await t.run("fix", "1");
  assert.equal(t.active()?.build, owner, "a stale session can be resumed");
});

test("fix: a proof in a repository outside the change is still bound to the bytes pb saw", async () => {
  process.env.MOCK_REVIEW = JSON.stringify([BUG]);
  const t = setup({ sibling: true });
  await planAndLock(t, build(async (text, tool) => {
    if (!text.startsWith("[pb:fix")) return;
    t.write("../web/tests/reg.test.mjs", "process.exit(1);\n");
    const red = await tool("pb_red", { finding: 1, command: { runner: "node", files: ["tests/reg.test.mjs"], repo: "../web" } });
    assert.match(red.text, /Seen failing/, "a proof outside the change can still be recorded");
  }));
  const finding = t.state("order-cancel", "findings.json").findings[0];
  assert.deepEqual(finding.proofFiles.map((f: { path: string }) => f.path), ["../web/tests/reg.test.mjs"]);
  t.write("../web/tests/reg.test.mjs", "process.exit(0);\n");
  const { sha256 } = await import("../extensions/pb/change.ts");
  assert.notEqual(finding.proofFiles[0].sha256, sha256("process.exit(0);\n"), "an edit after the proof changes its binding");
});

const CONTRACT = { priority: "P1", kind: "bug", file: "acceptance/order.mjs", line: 2, title: "the locked test never checks that a shipped order refuses", fix: "assert the refusal too", test: "cancel a shipped order" };

test("review: a finding about the locked contract is the human's call, never the auto-fix round's", async () => {
  process.env.MOCK_REVIEW = JSON.stringify([CONTRACT]);
  const t = setup();
  await planAndLock(t, build());
  assert.equal(t.instructions.some((i) => i.startsWith("[pb:fix")), false, "no fix round started by itself");
  const review = t.state("order-cancel", "findings.json");
  assert.equal(review.fixRound, undefined);
  assert.equal(review.findings[0].status, "open");
  assert.match(t.lastPost(), /Your call — this finding questions the locked contract: 1 \(acceptance\/order\.mjs\)/);
  assert.equal(review.verdict, "PASS", "the build met the agreed contract");
  assert.match(t.lastPost(), /order-cancel — PASS — 1 question about the contract for you/);
});

for (const grant of [true, false])
  test(`fix: a contract finding the human sends to the builder is settled by their decision on the locked file (${grant ? "granted" : "refused"})`, async () => {
    process.env.MOCK_REVIEW = JSON.stringify([CONTRACT]);
    const t = setup();
    await planAndLock(t, build());
    const replies: string[] = [];
    const changed = `${ORDER_TEST}import { cancel as again } from "../src/order.mjs";\ntry { again({ status: "SHIPPED" }); process.exit(1); } catch {}\n`;
    t.answers.confirm.push(grant);
    t.agent.script = async (text, tool) => {
      if (!text.startsWith("[pb:fix")) return;
      replies.push(text);
      replies.push((await tool("pb_red", { finding: 1, command: { runner: "node", files: ["acceptance/order.mjs"] } })).error ?? "");
      await tool("pb_lock_change", { path: "acceptance/order.mjs", content: changed, reason: "the review is right: a shipped order must refuse" });
      replies.push((await tool("pb_done", {})).text);
    };
    await t.run("fix", "1");
    assert.match(replies[0], /For a finding about the locked contract \(1\): no proof applies/);
    assert.match(replies[1], /about the locked acceptance\/order\.mjs: no proof applies/);
    const finding = t.state("order-cancel", "findings.json").findings[0];
    assert.equal(finding.status, grant ? "fixed" : "untested");
    assert.equal(finding.reason, grant ? "the human changed acceptance/order.mjs" : "the human kept acceptance/order.mjs as it is");
    assert.match(t.lastPost(), /PASS/, "either way the human settled it");
  });

/* ---------------- a probe works in the change's own gate copy ---------------- */

/** A build whose output git ignores: exactly what a warm copy exists to keep between runs. */
const WRITE_BUILD_OUTPUT = `node -e "const fs=require('fs');fs.mkdirSync('out',{recursive:true});fs.writeFileSync('out/built','')"`;

/** The contract: red until the build works, green after, and it records what each run could see. */
const RECORDS_THE_BUILD = `import fs from "node:fs";
import { cancel } from "../src/order.mjs";
fs.mkdirSync("out", { recursive: true });
fs.appendFileSync("out/seen", \`cancelledBy=\${cancel({ status: "PENDING" }).cancelledBy} built=\${fs.existsSync("out/built")}\\n\`);
if (cancel({ status: "PENDING" }).status !== "CANCELLED") { console.error("expected CANCELLED"); process.exit(1); }
console.log("ok");
`;

test("review: a probe starts from what the gate built, because it works in the change's own gate copy", async () => {
  process.env.MOCK_REVIEW = JSON.stringify([GAP_CONFIRMED]);
  const t = setup({
    files: { ".gitignore": ".pi/\nout/\n" },
    config: { commands: { ".": { format: null, build: WRITE_BUILD_OUTPUT, test: null, lint: null, analyzers: [] } } },
  });
  await planAndLock(t, build(), LOCK({ tests: [{ path: "acceptance/order.mjs", content: RECORDS_THE_BUILD }] }));
  const copy = path.join(gateWorkspaceRoot(t.repo, "order-cancel"), "project");
  const seen = fs.readFileSync(path.join(copy, "out", "seen"), "utf8");
  assert.match(seen, /cancelledBy=admin built=true/, "the gate's own test run could see the build's output in the copy");
  assert.match(seen, /cancelledBy=nobody built=true/, "and so could the probe's run: it worked in the same copy, not a fresh one");
  assert.match(t.read("src/order.mjs"), /order\.actor \?\? "admin"/, "the probe never reached the working tree");
  assert.match(fs.readFileSync(path.join(copy, "src", "order.mjs"), "utf8"), /order\.actor \?\? "admin"/, "and it left the copy as it found it");
});

/* ---------------- the reviewer's steps: a budget it is told about, and steered when it runs out ---------------- */

/** A gap with no probe: pb cannot check it, so it stays a lead and the review ends with the report. */
const GAP_UNPROBED = { priority: "P2", kind: "gap", file: "src/order.mjs", line: 3, title: "nothing checks who cancelled the order", fix: "assert cancelledBy in the locked test" };

const budgeted = (t: { workspace: string }) => {
  process.env.MOCK_REVIEW = JSON.stringify([GAP_UNPROBED]);
  process.env.MOCK_REVIEW_STEPS = "12";
  process.env.MOCK_STEER_OUT = path.join(t.workspace, "steers.json");
};
const steersSeen = (t: { workspace: string }) => JSON.parse(fs.readFileSync(path.join(t.workspace, "steers.json"), "utf8")) as string[];

test("review: the reviewer is driven over RPC, so pb can speak to it; the explorer needs none of that", async () => {
  process.env.MOCK_REVIEW = "[]";
  const t = setup();
  process.env.MOCK_ARGS_OUT = path.join(t.workspace, "reviewer-args.txt");
  await planAndLock(t, build());
  const args = fs.readFileSync(process.env.MOCK_ARGS_OUT, "utf8").split("\n");
  assert.equal(args[args.indexOf("--mode") + 1], "rpc", "a budget is worthless without a way to say it is spent");

  process.env.MOCK_ARGS_OUT = path.join(t.workspace, "explorer-args.txt");
  const answer = await t.tool("pb_explore", { question: "where is cancel?" });
  assert.match(answer.text, /Answer/);
  assert.deepEqual(fs.readFileSync(process.env.MOCK_ARGS_OUT, "utf8").split("\n").slice(0, 3), ["--mode", "json", "-p"]);
});

test("review: a reviewer that runs out of steps is steered once, and still reports", async () => {
  const t = setup({ config: { maxReviewSteps: 10 } });
  budgeted(t);
  await planAndLock(t, build());
  assert.deepEqual(steersSeen(t), [REVIEW_FINAL_TURN], "one steering message, and it is the one pb writes");
  const review = t.state("order-cancel", "findings.json");
  assert.equal(review.findings.length, 1, "the report arrived after the budget was spent");
  assert.equal(review.findings[0].title, "nothing checks who cancelled the order");
  assert.equal(review.verdict, "PASS", "reading until the last step still ends in a verdict");
  assert.doesNotMatch(t.lastPost(), /no verdict/);
});

test("review: a reviewer that ignores the steering turn is stopped, and pb says it never reported", async () => {
  const t = setup({ config: { maxReviewSteps: 10 } });
  budgeted(t);
  process.env.MOCK_REVIEW_IGNORES_STEER = "1";
  await planAndLock(t, build());
  assert.deepEqual(steersSeen(t), [REVIEW_FINAL_TURN], "the grace is not a second budget: a second steer never comes");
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
