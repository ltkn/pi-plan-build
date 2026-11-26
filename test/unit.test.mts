/** The pure rules, attacked from the input side: paths, names, shell commands, config, findings, verdicts, reports, the editor. */
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { changeDir, readLock } from "../extensions/pb/change.ts";
import { commitMessageFor, readCommitEditor, commitEditorText } from "../extensions/pb/commit.ts";
import { readConfig } from "../extensions/pb/config.ts";
import { safeBlock, safeLine } from "../extensions/pb/markdown.ts";
import { verdictOf } from "../extensions/pb/report.ts";
import { parseFindings } from "../extensions/pb/review.ts";
import { commandCap, remoteWriteRefusal, suspiciousCommand } from "../extensions/pb/shell-rules.ts";
import { parseJUnitXml, parseVitestJson } from "../extensions/pb/test-reports.ts";
import { parseShownPath, siblingRepo } from "../extensions/pb/workspace.ts";
import type { Finding } from "../extensions/pb/change.ts";
import { sh } from "./harness.mts";

const workspace = () => {
  const ws = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pb-unit-")));
  for (const r of ["app", "web"]) {
    fs.mkdirSync(path.join(ws, r, "src"), { recursive: true });
    sh(path.join(ws, r), "git init -q");
  }
  return { ws, app: path.join(ws, "app") };
};

test("paths: a model-written path stays inside a workspace repository, whatever it tries", () => {
  const { ws, app } = workspace();
  fs.mkdirSync(path.join(ws, "outside"));
  fs.symlinkSync(path.join(ws, "outside"), path.join(app, "src", "escape"));
  fs.symlinkSync(path.join(ws, "web"), path.join(ws, "alias"));
  fs.mkdirSync(path.join(ws, ".hidden"));
  sh(path.join(ws, ".hidden"), "git init -q");
  assert.deepEqual(parseShownPath(app, "src/a.ts")?.rel, "src/a.ts");
  assert.equal(parseShownPath(app, "../web/src/a.ts")?.repo.name, "../web");
  for (const hostile of ["../../etc/passwd", "../app/src/a.ts", "../outside/a", "../alias/src/a.ts", "../.hidden/a", "/etc/passwd", "src/../../x", "src/./a", ".git/config", ".pi/pb/active.json", "src\\a.ts", "src/a b.ts", "src/a\u0000.ts", "src/é.ts", "src/escape/a.ts", ""]) {
    assert.equal(parseShownPath(app, hostile), undefined, hostile);
  }
  assert.equal(siblingRepo(app, "../alias"), undefined, "a link never stands for another folder");
});

test("names: a change name becomes a path only when it is kebab-case, and a stored revision must be a full commit id", () => {
  const { app } = workspace();
  for (const bad of ["../x", "a/b", "A", "-x", "x".repeat(70), ""]) assert.throws(() => changeDir(app, bad), /not a change name/);
  const dir = changeDir(app, "ok");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "lock.json"), JSON.stringify({ name: "ok", title: "t", repos: [{ name: ".", base: "--output=/tmp/x" }] }));
  assert.equal(readLock(app, "ok"), undefined);
});

test("shell rules: chaining and network need the human; planning refuses remote writes but not reads", () => {
  for (const c of ["a; b", "a && b", "a | b", "a $(b)", "a `b`", "a > f", "curl x", "a &"]) assert.equal(suspiciousCommand(c), true, c);
  assert.equal(suspiciousCommand("npx vitest run tests/a.test.ts"), false);
  for (const c of ["git push origin main", "curl -X POST https://x", "curl -d a=1 https://x", "psql -c 'insert into t values (1)'", "kubectl apply -f x.yaml", "ssh host ls"]) assert.ok(remoteWriteRefusal(c), c);
  for (const c of ["curl https://api.example.com/items", "git log", "unzip -d out a.zip", "psql -c 'select 1'"]) assert.equal(remoteWriteRefusal(c), undefined, c);
  assert.equal(commandCap({ command: "npm test", shellSec: 60, gateSec: 600, gateCommands: ["npm test"] }), 600);
  assert.equal(commandCap({ command: "cd x && timeout 5 npm test -- a", shellSec: 60, gateSec: 600, gateCommands: ["npm test"] }), 600);
  assert.equal(commandCap({ command: "ls", asked: 10, shellSec: 60, gateSec: 600, gateCommands: [] }), 10);
  assert.equal(commandCap({ command: "ls", asked: 999, shellSec: 60, gateSec: 600, gateCommands: [] }), 60);
});

test("config: an unknown key or a wrong type is named, never silently obeyed", () => {
  const { app } = workspace();
  fs.mkdirSync(path.join(app, ".pi/pb"), { recursive: true });
  fs.writeFileSync(path.join(app, ".pi/pb/config.json"), JSON.stringify({ verify: "npm test", maxAttempts: "3", lock: "never", commands: { "../../x": {}, ".": { test: 3, tests: "x" } } }));
  const { config, notes } = readConfig(app);
  assert.equal(config.maxAttempts, 3);
  assert.equal(config.lock, "auto");
  assert.deepEqual(config.commands["."].test, "auto");
  for (const n of ['unknown key "verify"', "maxAttempts must be", 'lock must be "auto"', 'commands."../../x"', 'unknown key "commands...tests"', 'commands.".".test must be']) assert.ok(notes.some((x) => x.includes(n)), n);
});

test("findings: what doesn't parse is dropped, the rest is sanitized and numbered most severe first", () => {
  const findings = parseFindings({
    findings: [
      { priority: "P3", kind: "bug", title: "nit", fix: "x" },
      { priority: "P2", kind: "smell", title: "x", fix: "x" },
      { priority: "P1", kind: "bug", title: "", fix: "x" },
      { priority: "P2", kind: "gap", title: "untested <!<!---->-- path\u0007", fix: "test it", probe: { file: "src/a.ts", old: "a", new: "b" } },
      { priority: "P0", kind: "bug", title: "data loss", fix: "guard it", line: 1.5 },
    ],
  })!;
  assert.deepEqual(findings.map((f) => [f.id, f.priority, f.kind]), [[1, "P0", "bug"], [2, "P2", "gap"]]);
  assert.equal(findings[1].title.includes("<!--") || findings[1].title.includes("\u0007"), false);
  assert.equal(findings[0].line, undefined);
  assert.equal(parseFindings({ notFindings: [] }), undefined);
});

test("verdict: no report is no verdict, a red gate is never PASS, and only a confirmed or real P0/P1 blocks", () => {
  const f = (over: Partial<Finding>): Finding => ({ id: 1, priority: "P1", kind: "bug", title: "t", fix: "f", status: "open", ...over });
  assert.equal(verdictOf({ reported: false, gateOk: true, findings: [] }), "NO VERDICT");
  assert.equal(verdictOf({ reported: true, gateOk: false, findings: [] }), "UNVERIFIED");
  assert.equal(verdictOf({ reported: true, gateOk: true, findings: [f({})] }), "CHANGES NEEDED");
  assert.equal(verdictOf({ reported: true, gateOk: true, findings: [f({ priority: "P2" })] }), "PASS");
  assert.equal(verdictOf({ reported: true, gateOk: true, findings: [f({ kind: "gap", status: "disproved", probeOutcome: "disproved" })] }), "PASS");
  assert.equal(verdictOf({ reported: true, gateOk: true, findings: [f({ kind: "gap", status: "lead" })] }), "PASS");
  assert.equal(verdictOf({ reported: true, gateOk: true, findings: [f({ kind: "gap", probeOutcome: "confirmed" })] }), "CHANGES NEEDED");
  assert.equal(verdictOf({ reported: true, gateOk: true, findings: [f({ status: "fixed" })] }), "PASS");
});

test("commit editor: an edited line can never add a path, and the message comes from the brief", () => {
  const offered = ["src/a.ts", "../web/src/b.ts"];
  const text = `${commitEditorText("Subject", offered)}- /etc/passwd\n- .pi/pb/active.json\n`.replace("- src/a.ts\n", "");
  assert.deepEqual(readCommitEditor(text, offered), { message: "Subject", files: ["../web/src/b.ts"] });
  assert.ok(readCommitEditor("Subject\n- src/a.ts\n", offered).invalid);
  assert.equal(commitMessageFor("Title", "## Goal\nDo it.\n\n## Decisions\n- x"), "Title\n\nDo it.");
});

test("test reports: a JUnit failure gives its name, message and first frame in the project's code", () => {
  const xml = `<testsuite><testcase classname="app.OrderTest" name="cancels"/><testcase classname="app.OrderTest" name="refuses"><failure message="expected: &lt;409&gt; but was: &lt;200&gt;">org.opentest4j.AssertionFailedError: x
\tat org.junit.Assert.fail(Assert.java:1)
\tat app.OrderTest.refuses(OrderTest.java:42)</failure></testcase><testcase name="skipped"><skipped/></testcase></testsuite>`;
  const r = parseJUnitXml(xml);
  assert.deepEqual(r.passed, ["app.OrderTest.cancels"]);
  assert.deepEqual(r.failures, [{ name: "app.OrderTest.refuses", message: "expected: <409> but was: <200>", at: "app.OrderTest.refuses(OrderTest.java:42)" }]);
  const v = parseVitestJson(JSON.stringify({ testResults: [{ assertionResults: [{ fullName: "order cancels", status: "failed", failureMessages: ["AssertionError: expected 1\n    at /r/src/a.test.ts:3:5\n    at /r/node_modules/x.js:1"] }] }] }), "/r");
  assert.deepEqual(v.failures, [{ name: "order cancels", message: "AssertionError: expected 1", at: "src/a.test.ts:3:5" }]);
});

test("sanitizer: a comment marker can't be reassembled from fragments", () => {
  assert.equal(safeLine("a <!<!---->-- b\n c").includes("<!--"), false);
  assert.equal(safeBlock("x\t<!-- y -->\nz"), "x  y \nz");
});
