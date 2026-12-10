/** Test reports read from real runs (test/reports/, scrubbed of paths and hosts): what proves a locked test ran. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { argvCommand, commandText, shellCommand } from "../extensions/pb/command.ts";
import { runTests } from "../extensions/pb/gate.ts";
import { nativeRunnerOf } from "../extensions/pb/locked-tests.ts";
import { type ReportedCase, expectsReport, parseCargoTest, parseJUnitXml, parseVitestJson, runnerOf, withReport } from "../extensions/pb/test-reports.ts";
import { tempDir } from "./temp.mts";

const sample = (name: string) => fs.readFileSync(path.join(path.dirname(new URL(import.meta.url).pathname), "reports", name), "utf8");
const statuses = (cases: ReportedCase[]) => cases.map((c) => [c.name, c.status, c.classname ?? c.file]);

test("reports: Surefire records each case's class, nested classes with `$`, parameterized cases once per value, a disabled one as skipped", () => {
  assert.deepEqual(statuses(parseJUnitXml(sample("surefire-acceptance.xml"), "/ROOT").cases).sort(), [
    ["each(String)[1]", "passed", "ark.orders.OrderCancelAcceptanceTest"],
    ["each(String)[2]", "passed", "ark.orders.OrderCancelAcceptanceTest"],
    ["later", "skipped", "ark.orders.OrderCancelAcceptanceTest"],
    ["pendingIsCancelled", "passed", "ark.orders.OrderCancelAcceptanceTest"],
    ["shippedRefuses", "failed", "ark.orders.OrderCancelAcceptanceTest"],
  ]);
  assert.deepEqual(statuses(parseJUnitXml(sample("surefire-acceptance-inner.xml"), "/ROOT").cases), [["innerOk", "passed", "ark.orders.OrderCancelAcceptanceTest$Inner"]]);
  assert.deepEqual(statuses(parseJUnitXml(sample("surefire-default-package.xml"), "/ROOT").cases), [["works", "passed", "DefaultPackageTest"]]);
});

test("reports: node:test's JUnit reporter records each case's file, made relative to the repository", () => {
  const cases = parseJUnitXml(sample("node-junit.xml"), "/ROOT").cases;
  assert.deepEqual(cases.map((c) => [c.name, c.status, c.file]), [
    ["pending is cancelled", "passed", "test/order.test.ts"],
    ["shipped refuses", "failed", "test/order.test.ts"],
    ["later", "skipped", "test/order.test.ts"],
    ["inner ok", "passed", "test/order.test.ts"],
    ["other ok", "passed", "test/other.test.ts"],
  ]);
  assert.equal(parseJUnitXml(sample("node-junit.xml"), "/elsewhere").cases.some((c) => c.file), false, "a file outside the repository is attributed to nothing");
});

test("reports: vitest records the file each case was loaded from, and a skipped case as skipped", () => {
  assert.deepEqual(statuses(parseVitestJson(sample("vitest.json"), "/ROOT").cases), [
    ["pending is cancelled", "passed", "src/order.test.ts"],
    ["shipped refuses", "failed", "src/order.test.ts"],
    ["later", "skipped", "src/order.test.ts"],
    ["nested inner ok", "passed", "src/order.test.ts"],
    ["other ok", "passed", "src/other.test.ts"],
  ]);
});

test("reports: cargo's own lines attribute each case to the test target that ran it, with a failure's message and place", () => {
  const r = parseCargoTest(sample("cargo-test.txt"));
  assert.deepEqual(statuses(r.cases), [
    ["tests::unit_ok", "passed", "src/lib.rs"],
    ["later", "skipped", "tests/order_cancel.rs"],
    ["nested::inner_ok", "passed", "tests/order_cancel.rs"],
    ["pending_is_cancelled", "passed", "tests/order_cancel.rs"],
    ["shipped_refuses", "failed", "tests/order_cancel.rs"],
    ["other_ok", "passed", "tests/other.rs"],
  ]);
  assert.deepEqual(r.failures, [{ name: "shipped_refuses", message: "assertion `left == right` failed", at: "tests/order_cancel.rs:4:24" }]);
  assert.deepEqual(statuses(parseCargoTest(sample("cargo-workspace.txt")).cases).filter(([, , f]) => f === "tests/accept.rs").length, 2, "two members' tests/accept.rs read alike: the lock must keep Rust test names unique");
});

test("reports: coloured cargo output still attributes its cases", () => {
  const coloured = sample("cargo-test.txt").replace(/^(\s*)(Running|running|test )/gm, "$1\u001b[1m$2\u001b[0m");
  assert.deepEqual(statuses(parseCargoTest(coloured).cases), statuses(parseCargoTest(sample("cargo-test.txt")).cases), "ANSI colour must not make a passing suite unattributable");
});

test("reports: a cargo test cannot add a case by printing one, and a list that doesn't add up counts for nothing", () => {
  const forged = [
    "     Running tests/order_cancel.rs (target/debug/deps/order_cancel-1)",
    "",
    "running 1 test",
    "test shipped_refuses ... FAILED",
    "",
    "failures:",
    "",
    "---- shipped_refuses stdout ----",
    "test pending_is_cancelled ... ok",
    "test result: ok. 9 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s",
    "",
    "failures:",
    "    shipped_refuses",
    "",
    "test result: FAILED. 0 passed; 1 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s",
  ].join("\n");
  assert.deepEqual(statuses(parseCargoTest(forged).cases), [["shipped_refuses", "failed", "tests/order_cancel.rs"]], "output under failures: is never a case, and a printed result line ends nothing");
  const short = ["     Running tests/a.rs (x)", "", "running 2 tests", "test one ... ok", "", "test result: ok. 2 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s"].join("\n");
  assert.deepEqual(parseCargoTest(short).cases, [], "one line missing from a binary's list drops the whole binary");
  assert.deepEqual(parseCargoTest("running 4 tests\ni.. 3/4\ntest result: FAILED. 2 passed; 1 failed; 1 ignored;").cases, [], "-q names nothing");
});

test("reports: which test commands leave a report pb can read", () => {
  const root = tempDir("pb-report-kinds-");
  for (const [command, readable] of [
    ["cargo test --no-fail-fast", true], ["CARGO_TERM_COLOR=never cargo test --no-fail-fast", true], ["cargo +nightly test", true], ["cargo test -q", false], ["cargo test --quiet", false],
    ["node --test 'test/*.test.mts'", true], ["npx jest", true], ["npx vitest run", true], ["./mvnw -B -q test", true], ["pytest -q", true], ["go test ./...", false],
  ] as const) assert.equal(expectsReport(shellCommand(command), root), readable, command);
  fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ scripts: { test: "tsc -p . && node --test \"test/*.test.mts\"" } }));
  assert.equal(expectsReport(shellCommand("npm test --silent"), root), true, "through the package's test script");
});

test("reports: the runner is the executable, never a keyword in a path — and lock and gate agree", () => {
  const root = tempDir("pb-runner-of-");
  fs.mkdirSync(path.join(root, "sub"), { recursive: true });
  fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ scripts: { test: 'node --test "tests/vitest/*.test.mjs"', "test:unit": "jest", "test:ci": 'tsc -p . && node --test "test/*.test.mts"' } }));
  fs.writeFileSync(path.join(root, "sub", "package.json"), JSON.stringify({ scripts: { test: "vitest run" } }));
  for (const [command, runner] of [
    ["node acceptance/vitest-compat.mjs", undefined],
    ["node --test tests/vitest/a.test.mjs", "node-test"],
    ["node jest-compat.mjs", undefined],
    ["python tests/pytest/fixture.py", undefined],
    ["python -m pytest -q", "pytest"],
    ["uv run pytest -q", "pytest"],
    ["echo vitest && node acceptance/check.mjs", undefined],
    ["node --test a.mjs && npx vitest run", undefined],
    ["make test", undefined],
    ["npm test", "node-test"],
    ["pnpm test", "node-test"],
    ["yarn test", "node-test"],
    ["bun run test", "node-test"],
    ["bun test", undefined],
    ["npm run test:unit", "jest"],
    ["npm run test:ci", "node-test"],
    ["npm test --silent", "node-test"],
    ["cd sub && npm test", "vitest"],
    ["npx vitest run && echo done", "vitest"],
    ["npx tsc --noEmit && node --test test/a.test.mjs", "node-test"],
  ] as const) {
    assert.equal(runnerOf(shellCommand(command), root), runner, command);
    assert.equal(nativeRunnerOf(command, root), runner, `${command} at lock`);
    assert.equal(expectsReport(shellCommand(command), root), runner !== undefined, command);
  }
  assert.equal(runnerOf(argvCommand("x", ["node", "acceptance/vitest-compat.mjs"]), root), undefined, "a plain node script, whatever it is named");
  assert.equal(runnerOf(argvCommand("x", ["node", "--test", "tests/vitest/a.test.mjs"]), root), "node-test");
});

test("reports: reporter flags splice into the runner's own segment, behind `--` only for a package script", () => {
  const root = tempDir("pb-flag-splice-");
  fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ scripts: { test: "vitest run" } }));
  const direct = withReport(shellCommand("npx vitest run && echo done"), root);
  try {
    assert.match(commandText(direct.command), /vitest run\s+'--reporter=default' '--reporter=json'[^&]*&& echo done$/, "the flags land on vitest, not on what follows it");
  } finally {
    direct.cleanup();
  }
  const viaNpm = withReport(shellCommand("npm test"), root);
  try {
    assert.match(commandText(viaNpm.command), /^npm test -- '--reporter=default'/, "a package script takes its flags after the `--` it forwards");
  } finally {
    viaNpm.cleanup();
  }
  const plain = withReport(shellCommand("node acceptance/vitest-compat.mjs"), root);
  try {
    assert.equal(commandText(plain.command), "node acceptance/vitest-compat.mjs", "a plain node script is never given another runner's flags");
    assert.equal(plain.unrecognised, false, "and is not logged as unrecognised either");
  } finally {
    plain.cleanup();
  }
});

test("reports: a passing plain node script is never no-tests, whatever it is named", async () => {
  const root = fs.realpathSync(tempDir("pb-plain-node-"));
  fs.mkdirSync(path.join(root, "acceptance"), { recursive: true });
  fs.writeFileSync(path.join(root, "acceptance/vitest-compat.mjs"), "process.exit(0);\n");
  const r = await runTests(argvCommand("node acceptance/vitest-compat.mjs", ["node", "acceptance/vitest-compat.mjs"]), { name: ".", root }, 120);
  assert.equal(r.result.ok, true);
  assert.equal(r.noTests, false, "exit 0 is the proof for a plain node script");
  assert.equal(r.runner, undefined);
});

test("reports: a real node:test suite under a vitest/ folder is read as node:test, through the package script", async () => {
  const root = fs.realpathSync(tempDir("pb-node-test-vitest-dir-"));
  fs.mkdirSync(path.join(root, "tests/vitest"), { recursive: true });
  fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ type: "module", scripts: { test: 'node --test "tests/vitest/*.test.mjs"' } }));
  fs.writeFileSync(path.join(root, "tests/vitest/a.test.mjs"), 'import { test } from "node:test";\ntest("works", () => {});\n');
  const context = process.env.NODE_TEST_CONTEXT;
  delete process.env.NODE_TEST_CONTEXT;
  try {
    const r = await runTests(shellCommand("npm test --silent"), { name: ".", root }, 120);
    assert.equal(r.runner, "node-test");
    assert.deepEqual(r.cases?.map((c) => [c.name, c.status, c.file]), [["works", "passed", "tests/vitest/a.test.mjs"]]);
    assert.equal(r.noTests, false);
  } finally {
    if (context !== undefined) process.env.NODE_TEST_CONTEXT = context;
  }
});

test("reports: a real node:test run through a package script reports each case's file", async () => {
  const root = fs.realpathSync(tempDir("pb-node-test-"));
  fs.mkdirSync(path.join(root, "test"));
  fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ type: "module", scripts: { test: "node --test \"test/*.test.mjs\"" } }));
  fs.writeFileSync(path.join(root, "test/a.test.mjs"), 'import { test } from "node:test";\ntest("works", () => {});\ntest("later", { skip: true }, () => {});\n');
  // This file itself runs under `node --test`, which marks its children as part of its own run: a project's suite
  // never runs that way under Pi, so the mark is cleared for the run being tested.
  const context = process.env.NODE_TEST_CONTEXT;
  delete process.env.NODE_TEST_CONTEXT;
  try {
    const r = await runTests(shellCommand("npm test --silent"), { name: ".", root }, 120);
    assert.deepEqual(r.cases?.map((c) => [c.name, c.status, c.file]), [["works", "passed", "test/a.test.mjs"], ["later", "skipped", "test/a.test.mjs"]]);
    assert.match(r.result.output, /works/, "the human-readable output is still there for the builder");
  } finally {
    if (context !== undefined) process.env.NODE_TEST_CONTEXT = context;
  }
});

const hasCargo = spawnSync("cargo", ["--version"], { stdio: "ignore" }).status === 0;

test("reports: a real cargo run reports each integration test's cases", { skip: !hasCargo && "cargo is not installed" }, async () => {
  const root = fs.realpathSync(tempDir("pb-cargo-"));
  fs.mkdirSync(path.join(root, "src"));
  fs.mkdirSync(path.join(root, "tests"));
  fs.writeFileSync(path.join(root, "Cargo.toml"), '[package]\nname = "orders"\nversion = "0.1.0"\nedition = "2021"\n');
  fs.writeFileSync(path.join(root, "src/lib.rs"), "pub fn cancel() -> bool { true }\n");
  fs.writeFileSync(path.join(root, "tests/cancel.rs"), "#[test]\nfn cancels() { assert!(orders::cancel()); }\n#[test]\n#[ignore]\nfn later() {}\n");
  const r = await runTests(argvCommand("cargo test --no-fail-fast --offline", ["cargo", "test", "--no-fail-fast", "--offline"]), { name: ".", root }, 300);
  assert.deepEqual(r.cases?.filter((c) => c.file === "tests/cancel.rs").map((c) => [c.name, c.status]).sort(), [["cancels", "passed"], ["later", "skipped"]]);
});
