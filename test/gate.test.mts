/** The gate, run directly on a repository: every failure in one report, and its checks on the change itself. */
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { DEFAULT_CONFIG, type Config } from "../extensions/pb/config.ts";
import { gateReport, runGate } from "../extensions/pb/gate.ts";
import { projectRepo, snapshot } from "../extensions/pb/workspace.ts";
import type { Lock } from "../extensions/pb/change.ts";
import { sh } from "./harness.mts";

function repoWith(files: Record<string, string>) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pb-gate-")));
  for (const [f, content] of Object.entries({ ".gitignore": ".pi/\n", ...files })) {
    fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true });
    fs.writeFileSync(path.join(root, f), content);
  }
  sh(root, "git init -q && git config user.email t@t && git config user.name t && git add -A && git commit -qm init");
  const repo = projectRepo(root);
  return { root, repo, base: snapshot(repo, "base")!, write: (f: string, c: string) => (fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true }), fs.writeFileSync(path.join(root, f), c)) };
}

const config = (commands: Record<string, unknown>): Config => ({ ...DEFAULT_CONFIG, commands: { ".": { format: null, build: null, test: null, lint: null, analyzers: [], ...commands } as Config["commands"][string] } });

test("gate: every failure in one report — tests, lint, weakened tests and a secret — so one turn can fix them all", async () => {
  const r = repoWith({ "tests/a.test.mjs": "test('a', () => { assert(1); assert(2); });\ntest('b', () => assert(3));\n", "src/a.mjs": "export const a = 1;\n" });
  r.write("tests/a.test.mjs", "test.skip('a', () => { assert(1); });\n");
  r.write("src/a.mjs", "export const a = 2;\nconst key = 'AKIAABCDEFGHIJKLMNOP';\n");
  const result = await runGate({ cwd: r.root, config: config({ test: "node -e \"process.exit(1)\"", lint: "node -e \"process.exit(2)\"" }), repos: [{ repo: r.repo, base: r.base }], format: false });
  assert.equal(result.ok, false);
  const report = gateReport(result);
  assert.match(report, /tests `node -e "process.exit\(1\)"`: failed \(exit 1\)/);
  assert.match(report, /lint `node -e "process.exit\(2\)"`: failed \(exit 2\)/);
  assert.match(report, /weakened test: tests\/a.test.mjs: 2 → 1 test cases/);
  assert.match(report, /weakened test: tests\/a.test.mjs: 3 → 1 assertions/);
  assert.match(report, /weakened test: tests\/a.test.mjs: 0 → 1 skip markers/);
  assert.match(report, /src\/a.mjs:2: an AWS access key id/);
  assert.equal(report.includes("AKIAABCDEFGHIJKLMNOP"), false, "a secret is never echoed");
});

test("gate: a failed build skips the repository's tests, since nothing else can run", async () => {
  const r = repoWith({ "src/a.mjs": "x\n" });
  r.write("src/a.mjs", "y\n");
  const result = await runGate({ cwd: r.root, config: config({ build: "node -e \"process.exit(4)\"", test: "node -e \"process.exit(0)\"" }), repos: [{ repo: r.repo, base: r.base }], format: false });
  assert.deepEqual(result.checks.map((c) => [c.check, c.status]), [["build", "failed"], ["locked tests", "skipped"], ["tests", "skipped"], ["lint", "skipped"]]);
});

test("gate: formatting touches only the change's files, never a locked one", async () => {
  const r = repoWith({ "src/a.mjs": "a\n", "src/untouched.mjs": "u\n" });
  r.write("src/a.mjs", "a2\n");
  r.write("tests/locked.test.mjs", "locked\n");
  const log = path.join(r.root, "..", `${path.basename(r.root)}-format.log`);
  const lock = { tests: [{ path: "tests/locked.test.mjs", sha256: "0".repeat(64) }], fixtureFiles: [], fixtures: [], commands: [], others: [] } as unknown as Lock;
  await runGate({ cwd: r.root, config: config({ format: `node -e "require('fs').appendFileSync(process.argv[1], process.argv.slice(2).join(' ') + '\\n')" ${log}` }), repos: [{ repo: r.repo, base: r.base }], lock, format: true });
  assert.equal(fs.readFileSync(log, "utf8").trim(), "src/a.mjs");
});

test("gate: hygiene blocks a conflict marker, notes debug output and a dependency the brief names as expected", async () => {
  const r = repoWith({ "package.json": JSON.stringify({ dependencies: { a: "1" } }), "src/b.mjs": "b\n", "tests/k.test.mjs": "t\n" });
  r.write("package.json", JSON.stringify({ dependencies: { a: "1", zod: "4" } }));
  r.write("src/b.mjs", "<<<<<<< HEAD\nconsole.log('x');\n");
  r.write("tests/k.test.mjs", "-----BEGIN RSA PRIVATE KEY-----\n");
  const result = await runGate({ cwd: r.root, config: config({}), repos: [{ repo: r.repo, base: r.base }], brief: "## Decisions\n- Validate with zod.", format: false });
  assert.deepEqual(result.blocking, ["src/b.mjs:1: a merge-conflict marker"]);
  assert.ok(result.notes.includes("src/b.mjs:2: a debug statement: console.log('x');"));
  assert.ok(result.notes.includes("tests/k.test.mjs:1: a private key in a test file (a throwaway fixture?)"));
  assert.ok(result.notes.includes("package.json: dependency added: zod (expected: the brief names it)"));
});

test("gate: a JUnit report written by the test run is read back as compact failures", async () => {
  const r = repoWith({ "src/a.mjs": "a\n", "write-report.mjs": `import fs from "node:fs";\nfs.mkdirSync("target/surefire-reports", { recursive: true });\nfs.writeFileSync("target/surefire-reports/TEST-a.xml", '<testsuite><testcase classname="app.ATest" name="refuses"><failure message="expected 409">\\n\\tat app.ATest.refuses(ATest.java:7)</failure></testcase></testsuite>');\nprocess.exit(1);\n` });
  r.write("src/a.mjs", "b\n");
  const result = await runGate({ cwd: r.root, config: config({ test: "node write-report.mjs" }), repos: [{ repo: r.repo, base: r.base }], format: false });
  assert.match(gateReport(result), /1 failing:\n {2}- app\.ATest\.refuses: expected 409 \(at app\.ATest\.refuses\(ATest\.java:7\)\)/);
});
