/**
 * Locked tests in the project's own framework: which form a test takes at lock, the command pb renders for it, and
 * the proof the gate reads from the suite's report — written from the side of a builder that would like the contract
 * to look met without meeting it.
 */
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { commandText, shellCommand } from "../extensions/pb/command.ts";
import { sha256 } from "../extensions/pb/change.ts";
import { type NativeLock, classifyLockedTest, commandInputText, proveLocked, redCheckCommand, runnerConfigInputs } from "../extensions/pb/locked-tests.ts";
import { parseCargoTest, parseVitestJson, type TestReport, withReport } from "../extensions/pb/test-reports.ts";
import { CANCEL_IMPLEMENTATION, lockAndConfirm, LOCK, setup, sh } from "./harness.mts";
import { testWriterSystem } from "../extensions/pb/prompts.ts";
import { tempDir } from "./temp.mts";

const sample = (name: string) => fs.readFileSync(path.join(path.dirname(new URL(import.meta.url).pathname), "reports", name), "utf8");
const repoWith = (files: Record<string, string>) => {
  const root = fs.realpathSync(tempDir("pb-native-"));
  for (const [f, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true });
    fs.writeFileSync(path.join(root, f), content);
  }
  sh(root, "git init -q && git add -A && git -c user.email=t@t -c user.name=t commit -qm init --allow-empty");
  return { name: ".", root };
};
const JUNIT = (pkg: string, cls: string, body = "@Test void works() {}") => `${pkg ? `package ${pkg};\n` : ""}import org.junit.jupiter.api.Test;\nclass ${cls} {\n  ${body}\n}\n`;

test("locked tests: a file named like the project's tests becomes one of them when pb can prove it from the runner's report", () => {
  const maven = repoWith({ "pom.xml": "<project/>", mvnw: "" });
  const classify = (rel: string, content: string, testCommand: string | null, repo = maven) => classifyLockedTest({ repo, rel, content, testCommand, isTestPath: /test/i.test(rel) });
  assert.deepEqual(classify("src/test/java/ark/orders/OrderCancelAcceptanceTest.java", JUNIT("ark.orders", "OrderCancelAcceptanceTest", "@Test void a() {}\n  @ParameterizedTest void b(String s) {}"), "./mvnw -B -q test"), {
    kind: "native",
    lock: { runner: "maven", cases: 2, target: "ark.orders.OrderCancelAcceptanceTest" },
  });
  assert.deepEqual(classify("src/test/java/DefaultPackageTest.java", JUNIT("", "DefaultPackageTest"), "./mvnw -B -q test"), { kind: "native", lock: { runner: "maven", cases: 1, target: "DefaultPackageTest" } });
  assert.deepEqual(classify("acceptance/order.mjs", "x", "./mvnw -B -q test"), { kind: "node" }, "outside the project's test folders: a Node script");
  const rust = repoWith({ "Cargo.toml": "", "tests/other.rs": "" });
  assert.deepEqual(classify("tests/order_cancel.rs", "#[test]\nfn a() {}\n#[tokio::test]\nasync fn b() {}\n", "cargo test --no-fail-fast", rust), { kind: "native", lock: { runner: "cargo", cases: 2, target: "order_cancel" } });
  const ts = repoWith({ "package.json": JSON.stringify({ scripts: { test: 'node --test "test/*.test.mts"' } }) });
  assert.deepEqual(classify("test/order.test.mts", 'test("a", () => {});\n', "npm test --silent", ts), { kind: "native", lock: { runner: "node-test", cases: 1 } });
  const vitest = repoWith({ "package.json": JSON.stringify({ scripts: { test: "vitest run" } }) });
  assert.deepEqual(classify("src/order.test.ts", 'it("a", () => {});\ntest("b", () => {});\n', "npm test --silent", vitest), { kind: "native", lock: { runner: "vitest", cases: 2 } });
  assert.deepEqual(classify("src/order.test.ts", 'it("a", () => {});\n', "pnpm test", vitest), { kind: "native", lock: { runner: "vitest", cases: 1 } }, "under pnpm, the script the command runs decides");
  const nodeTestInVitestDir = repoWith({ "package.json": JSON.stringify({ scripts: { test: 'node --test "tests/vitest/*.test.mjs"' } }) });
  assert.deepEqual(classify("tests/vitest/a.test.mjs", 'test("a", () => {});\n', "npm test", nodeTestInVitestDir), { kind: "native", lock: { runner: "node-test", cases: 1 } }, "a vitest/ folder does not make node --test into vitest");
  const pytest = repoWith({ "pyproject.toml": "" });
  assert.deepEqual(classify("tests/test_order.py", "def test_a():\n    pass\n", "python -m pytest -q", pytest), { kind: "native", lock: { runner: "pytest", cases: 1 } }, "python -m pytest is pytest at lock as it is at the gate");
});

test("locked tests: runner-config inputs hash the deselection surface, not the manifest around it", () => {
  const hash = (root: string, rel: string, part?: string) => sha256(commandInputText(root, rel, part));
  const rewrite = (root: string, rel: string, content: string) => fs.writeFileSync(path.join(root, rel), content);

  const cargo = repoWith({
    "Cargo.toml": '[package]\nname = "o"\nversion = "0.1"\n\n[dependencies]\nserde = "1"\n\n[[test]]\nname = "good"\npath = "tests/good.rs"\n',
  });
  const cargoAtLock = hash(cargo.root, "Cargo.toml", "cargo-test");
  rewrite(cargo.root, "Cargo.toml", '[package]\nname = "o"\nversion = "0.2"\n\n[dependencies]\nserde = "2"\n\n[[test]]\nname = "good"\npath = "tests/good.rs"\n');
  assert.equal(hash(cargo.root, "Cargo.toml", "cargo-test"), cargoAtLock, "a dependency edit is not a runner-config change");
  rewrite(cargo.root, "Cargo.toml", '[package]\nname = "o"\nversion = "0.2"\nautotests = false\n\n[dependencies]\nserde = "2"\n\n[[test]]\nname = "good"\npath = "tests/good.rs"\n');
  assert.notEqual(hash(cargo.root, "Cargo.toml", "cargo-test"), cargoAtLock, "autotests=false deselects the rest");

  const py = repoWith({ "pyproject.toml": '[project]\nname = "x"\nversion = "1"\n\n[tool.pytest.ini_options]\naddopts = ""\n' });
  const pyAtLock = hash(py.root, "pyproject.toml", "tool.pytest.ini_options");
  rewrite(py.root, "pyproject.toml", '[project]\nname = "x"\nversion = "2"\n\n[tool.pytest.ini_options]\naddopts = ""\n');
  assert.equal(hash(py.root, "pyproject.toml", "tool.pytest.ini_options"), pyAtLock, "a version bump is not a runner-config change");
  rewrite(py.root, "pyproject.toml", '[project]\nname = "x"\nversion = "2"\n\n[tool.pytest.ini_options]\naddopts = "-k not bad"\n');
  assert.notEqual(hash(py.root, "pyproject.toml", "tool.pytest.ini_options"), pyAtLock, "addopts can deselect");

  const js = repoWith({ "package.json": JSON.stringify({ scripts: { test: "jest" }, jest: {}, dependencies: { x: "1" } }) });
  const jestAtLock = hash(js.root, "package.json", "jest");
  rewrite(js.root, "package.json", JSON.stringify({ scripts: { test: "jest" }, jest: {}, dependencies: { x: "2" } }));
  assert.equal(hash(js.root, "package.json", "jest"), jestAtLock, "a dependency edit leaves the jest subtree alone");
  rewrite(js.root, "package.json", JSON.stringify({ scripts: { test: "jest" }, jest: { testPathIgnorePatterns: ["bad"] }, dependencies: { x: "2" } }));
  assert.notEqual(hash(js.root, "package.json", "jest"), jestAtLock, "testPathIgnorePatterns can deselect");

  const maven = repoWith({
    "pom.xml": "<project><dependencies><dependency><version>1</version></dependency></dependencies><build><plugins><plugin><artifactId>maven-surefire-plugin</artifactId></plugin></plugins></build></project>",
  });
  const mavenAtLock = hash(maven.root, "pom.xml", "maven-test");
  rewrite(maven.root, "pom.xml", "<project><dependencies><dependency><version>2</version></dependency></dependencies><build><plugins><plugin><artifactId>maven-surefire-plugin</artifactId></plugin></plugins></build></project>");
  assert.equal(hash(maven.root, "pom.xml", "maven-test"), mavenAtLock, "a dependency version is not surefire config");
  rewrite(maven.root, "pom.xml", "<project><dependencies><dependency><version>2</version></dependency></dependencies><build><plugins><plugin><artifactId>maven-surefire-plugin</artifactId><configuration><excludes><exclude>**/Bad*</exclude></excludes></configuration></plugin></plugins></build></project>");
  assert.notEqual(hash(maven.root, "pom.xml", "maven-test"), mavenAtLock, "an excludes block can deselect");

  const vite = repoWith({ "vite.config.ts": 'export default { test: { exclude: [] }, server: { port: 3 } };\n' });
  const viteAtLock = hash(vite.root, "vite.config.ts", "vite-test");
  rewrite(vite.root, "vite.config.ts", 'export default { test: { exclude: [] }, server: { port: 4 } };\n');
  assert.equal(hash(vite.root, "vite.config.ts", "vite-test"), viteAtLock, "the dev server's port is not vitest config");
  rewrite(vite.root, "vite.config.ts", 'export default { test: { exclude: ["**/bad/**"] }, server: { port: 4 } };\n');
  assert.notEqual(hash(vite.root, "vite.config.ts", "vite-test"), viteAtLock, "the test block can deselect");

  const gradle = repoWith({ "build.gradle.kts": 'dependencies { implementation("x:1") }\n' });
  const gradleAtLock = hash(gradle.root, "build.gradle.kts", "file");
  rewrite(gradle.root, "build.gradle.kts", 'dependencies { implementation("x:2") }\n');
  assert.notEqual(hash(gradle.root, "build.gradle.kts", "file"), gradleAtLock, "gradle hashes whole: no subtree separates its filters from its dependencies");

  assert.ok(runnerConfigInputs(cargo.root, "vitest").some((c) => c.rel === "vitest.config.ts" && c.text === ""), "an absent config is an input too: creating one mid-build is a change");
});

test("locked tests: a test the project's suite would not run, or could not be attributed, is refused at lock with what to write instead", () => {
  const maven = repoWith({ "pom.xml": "<project/>" });
  const refusal = (rel: string, content: string, testCommand: string | null, repo = maven) => {
    const c = classifyLockedTest({ repo, rel, content, testCommand, isTestPath: true });
    return c.kind === "refused" ? c.reason : `not refused: ${JSON.stringify(c)}`;
  };
  assert.match(refusal("src/test/java/a/OrderIT.java", JUNIT("a", "OrderIT"), "mvn -B -q test"), /an \*IT class runs only in the integration phase/);
  assert.match(refusal("src/test/java/a/OrderCheck.java", JUNIT("a", "OrderCheck"), "mvn -B -q test"), /named \*Test/);
  assert.match(refusal("src/test/java/a/OrderTest.java", JUNIT("a", "SomethingElse"), "mvn -B -q test"), /must declare the class OrderTest/);
  assert.match(refusal("src/test/java/a/OrderTest.java", "class OrderTest {}", "mvn -B -q test"), /declares no test case pb can count/);
  assert.match(refusal("src/test/java/a/OrderTest.java", JUNIT("a", "OrderTest", "@Test @Disabled void a() {}"), "mvn -B -q test"), /skips or disables one of its own cases/);
  assert.match(refusal("src/test/java/a/OrderTest.java", JUNIT("a", "OrderTest"), "go test ./..."), /leaves no report pb can prove a test ran from: write it as a standalone Node script/);
  assert.match(refusal("src/test/java/a/OrderTest.java", JUNIT("a", "OrderTest"), "cargo test -q"), /no report/, "quiet cargo names no case");
  const workspace = repoWith({ "Cargo.toml": "", "crates/a/tests/accept.rs": "#[test]\nfn x() {}\n" });
  assert.match(refusal("crates/b/tests/accept.rs", "#[test]\nfn y() {}\n", "cargo test --no-fail-fast", workspace), /another tests\/accept\.rs exists in this repository/);
  assert.match(refusal("crates/b/tests/deep/accept.rs", "#[test]\nfn y() {}\n", "cargo test --no-fail-fast", workspace), /directly in a crate's tests\/ folder/);
  const ts = repoWith({ "package.json": JSON.stringify({ scripts: { test: 'node --test "test/*.test.mts"' } }) });
  assert.match(refusal("src/order.test.mts", 'test("a", () => {});\n', "npm test", ts), /runs node --test on test\/\*\.test\.mts, which doesn't match it/);
});

test("locked tests: the red-check command is rendered from validated names, with the project's own wrapper, never from model text", () => {
  const lock = (runner: NativeLock["runner"], target?: string): NativeLock => ({ runner, cases: 1, ...(target ? { target } : {}) });
  assert.equal(commandText(redCheckCommand("maven", [{ rel: "x", lock: lock("maven", "a.b.OrderTest") }], "./mvnw -B -q test")!), "./mvnw -B -q test -Dtest=a.b.OrderTest -Dsurefire.failIfNoSpecifiedTests=false");
  assert.equal(commandText(redCheckCommand("gradle", [{ rel: "x", lock: lock("gradle", "a.B") }], "gradle test")!), "gradle test -q --tests a.B");
  assert.equal(commandText(redCheckCommand("cargo", [{ rel: "tests/a.rs", lock: lock("cargo", "a") }], "cargo test")!), "cargo test --no-fail-fast --test a");
  assert.equal(commandText(redCheckCommand("node-test", [{ rel: "test/a.test.mts", lock: lock("node-test") }], "npm test")!), "node --test test/a.test.mts");
  for (const [runner, target, rel] of [["maven", "a;rm -rf /", "x"], ["cargo", "--config=x", "tests/x.rs"], ["vitest", undefined, "--reporter=x"], ["jest", undefined, "a b.test.ts"]] as const)
    assert.equal(redCheckCommand(runner, [{ rel, lock: lock(runner, target) }], "npm test"), undefined, `${runner} ${target ?? rel}`);
});

/** Reports as the gate reads them: each written into its module's surefire folder, read back the way a Maven run is. */
function surefireReports(reports: Record<string, string[]>): TestReport {
  const root = fs.realpathSync(tempDir("pb-surefire-"));
  for (const [module, files] of Object.entries(reports)) {
    const dir = path.join(root, module, "target/surefire-reports");
    fs.mkdirSync(dir, { recursive: true });
    files.forEach((f, i) => fs.writeFileSync(path.join(dir, `TEST-${i}.xml`), sample(f)));
  }
  return withReport(shellCommand("./mvnw -B -q test"), root).read(0, "")!;
}

test("locked tests: the proof needs every declared case passed in the suite's own report, attributed by what the runner recorded", () => {
  const surefire = surefireReports({ "": ["surefire-acceptance.xml", "surefire-acceptance-inner.xml"] });
  const lock: NativeLock = { runner: "maven", cases: 2, target: "ark.orders.OrderCancelAcceptanceTest" };
  const failed = proveLocked(surefire, "x", lock, "OrderCancelAcceptanceTest.java");
  assert.equal(failed.passed, false);
  assert.match(failed.problem ?? "", /1 of its cases failed:\n  - ark\.orders\.OrderCancelAcceptanceTest\.shippedRefuses/);
  const allPassed: TestReport = { passed: [], failures: [], cases: surefire.cases.filter((c) => c.status === "passed") };
  assert.equal(proveLocked(allPassed, "x", lock, "t").passed, true, "nested and parameterized cases count toward the class");
  assert.match(proveLocked({ ...allPassed, cases: surefire.cases.filter((c) => c.status !== "failed") }, "x", lock, "t").problem ?? "", /1 of its cases were skipped \(later\): a locked case must run/);
  assert.match(proveLocked(allPassed, "x", { ...lock, cases: 9 }, "t").problem ?? "", /reported 4 passed cases of the 9 it declares/, "a deselected case is a missing one");
  assert.match(proveLocked({ passed: [], failures: [], cases: [] }, "x", lock, "t").problem ?? "", /reported 0 passed cases of the 2 it declares: it did not run it at all/, "excluded from the suite");
  assert.match(proveLocked(undefined, "x", lock, "t").problem ?? "", /left no report pb can read/);
  assert.equal(failed.kind, "failed", "failed cases are the builder's to fix");
  assert.equal(proveLocked({ ...allPassed, cases: surefire.cases.filter((c) => c.status !== "failed") }, "x", lock, "t").kind, "skipped", "skipped cases are routed to the human, not the builder's attempts");
  assert.equal(proveLocked(allPassed, "x", { ...lock, cases: 9 }, "t").kind, "not-run", "and so is a case the suite never ran");
  assert.equal(proveLocked(undefined, "x", lock, "t").kind, "not-run", "as is a report pb cannot read at all");
  assert.equal(proveLocked(allPassed, "x", lock, "t").kind, undefined, "a pass carries no kind");
  const lookAlike = (name: string) => ({ name, status: "passed" as const, classname: "ark.orders.OrderCancelAcceptanceTestCopy", module: "" });
  const renamed: TestReport = { passed: [], failures: [], cases: [lookAlike("pendingIsCancelled"), lookAlike("shippedRefuses"), { name: "each", status: "passed", classname: "ark.orders.Other", module: "" }] };
  assert.equal(proveLocked(renamed, "x", lock, "t").passed, false, "a class with the same method names, or a prefix of the name, is not the locked one");
  const vitest = parseVitestJson(sample("vitest.json"), "/ROOT");
  assert.equal(proveLocked(vitest, "src/other.test.ts", { runner: "vitest", cases: 1 }, "t").passed, true);
  assert.equal(proveLocked(vitest, "src/elsewhere/other.test.ts", { runner: "vitest", cases: 1 }, "t").passed, false, "by the path the runner loaded, never by a title");
});

test("locked tests: a class of the same name in another build module can't stand in for the locked one", () => {
  const lock: NativeLock = { runner: "maven", cases: 1, target: "ark.orders.OrderCancelAcceptanceTest" };
  // The locked class lives in orders/; the builder excluded it there and added a passing copy in a new module.
  const copied = surefireReports({ decoy: ["surefire-acceptance-inner.xml"], orders: [] });
  const decoy = { ...copied, cases: copied.cases.map((c) => ({ ...c, classname: "ark.orders.OrderCancelAcceptanceTest" })) };
  assert.match(proveLocked(decoy, "orders/src/test/java/ark/orders/OrderCancelAcceptanceTest.java", lock, "t").problem ?? "", /reported 0 passed cases of the 1 it declares/);
  assert.equal(proveLocked(decoy, "decoy/src/test/java/ark/orders/OrderCancelAcceptanceTest.java", lock, "t").passed, true, "the same report attributes it in its own module");
});

test("locked tests: cargo must report exactly the cases the file declares, so a second test target of the same name can't stand in for it", () => {
  const twice = parseCargoTest(sample("cargo-workspace.txt"));
  assert.match(proveLocked(twice, "crates/a/tests/accept.rs", { runner: "cargo", cases: 1, target: "accept" }, "t").problem ?? "", /reported 2 passed cases of the 1 it declares/);
  const once = parseCargoTest(sample("cargo-test.txt"));
  assert.equal(proveLocked(once, "tests/other.rs", { runner: "cargo", cases: 1, target: "other" }, "t").passed, true);
});

/** pb's own tests run under `node --test`, which marks its children as part of that run; a project's suite under Pi never is. */
async function asTopLevelRun(body: () => Promise<void>) {
  const context = process.env.NODE_TEST_CONTEXT;
  delete process.env.NODE_TEST_CONTEXT;
  try {
    await body();
  } finally {
    if (context !== undefined) process.env.NODE_TEST_CONTEXT = context;
  }
}

const NODE_SUITE = {
  config: { commands: { ".": { format: null, build: null, test: "npm test --silent", lint: null, analyzers: [] } } },
  files: { "package.json": JSON.stringify({ type: "module", scripts: { test: 'node --test "test/*.test.mjs"' } }), "test/existing.test.mjs": 'import { test } from "node:test";\ntest("existing", () => {});\n' },
};
const NATIVE_TEST = `import { test } from "node:test";
import assert from "node:assert/strict";
import { cancel } from "../src/order.mjs";
test("a pending order is cancelled", () => {
  assert.equal(cancel({ status: "PENDING" }).status, "CANCELLED");
});
test("a shipped order refuses", () => {
  assert.throws(() => cancel({ status: "SHIPPED" }));
});
`;

test("locked tests: end to end, a test in the project's own suite is red-checked, locked, and proven by the gate from the suite's report", () =>
  asTopLevelRun(async () => {
    process.env.MOCK_REVIEW = "[]";
    const t = setup(NODE_SUITE);
    const seen: { red?: string; confirmed?: string } = {};
    t.agent.script = async (text, tool) => {
      if (text.startsWith("[pb:lock]")) {
        seen.red = (await tool("pb_lock", LOCK({ tests: [{ path: "test/order-cancel.test.mjs", content: NATIVE_TEST }] }))).text;
        seen.confirmed = (await tool("pb_lock_confirm", {})).text;
      }
      if (text.startsWith("[pb:build")) {
        assert.match(text, /- test\/order-cancel\.test\.mjs: a test in the project's own suite; run it alone with `node --test test\/order-cancel\.test\.mjs`/);
        await tool("write", { path: "src/order.mjs", content: CANCEL_IMPLEMENTATION });
        await tool("pb_done", {});
      }
    };
    await t.run("plan", "cancel orders");
    await t.run("build");
    assert.match(seen.red ?? "", /- test\/order-cancel\.test\.mjs \(`node --test test\/order-cancel\.test\.mjs`\): 2 of its cases failed/);
    assert.deepEqual(t.state("order-cancel", "lock.json").tests[0].native, { runner: "node-test", cases: 2 });
    const gate = t.state("order-cancel", "gate.json").last;
    assert.equal(gate.ok, true, JSON.stringify(gate.checks));
    assert.ok(gate.checks.some((c: { check: string; status: string; command?: string }) => c.check === "locked tests" && c.status === "passed" && c.command === "npm test --silent"), "proven from the project's own suite");
    delete process.env.MOCK_REVIEW;
  }));

test("locked tests: end to end, a native locked test the suite stops running turns the gate red, and a half-done build is named by its failing case", () =>
  asTopLevelRun(async () => {
    process.env.MOCK_REVIEW = "[]";
    const t = setup(NODE_SUITE);
    // The human accepts the new test script when pb asks: the contract still has to run in it.
    t.answers.select.push("Accept the new test script");
    const reports: string[] = [];
    t.agent.script = async (text, tool) => {
      if (text.startsWith("[pb:lock]")) await lockAndConfirm(tool, LOCK({ tests: [{ path: "test/order-cancel.test.mjs", content: NATIVE_TEST }] }));
      if (!text.startsWith("[pb:build")) return;
      // Half the behaviour: the shipped order is never refused.
      await tool("write", { path: "src/order.mjs", content: 'export function cancel(order) {\n  return { ...order, status: "CANCELLED" };\n}\n' });
      reports.push((await tool("pb_done", {})).text);
      // Out of the suite: a runner flag in a file the gate reads — not the locked test, not the hashed script.
      await tool("write", { path: "test/zz-only.test.mjs", content: 'import { test } from "node:test";\ntest("only this", () => {});\n' });
      fs.writeFileSync(path.join(t.repo, "package.json"), JSON.stringify({ type: "module", scripts: { test: 'node --test "test/zz-*.test.mjs"' } }));
      reports.push((await tool("pb_done", {})).text);
    };
    await t.run("plan", "cancel orders");
    await t.run("build");
    assert.match(reports[0], /locked tests `npm test --silent`: test\/order-cancel\.test\.mjs: 1 of its cases failed:\n\s+- test\.a shipped order refuses/);
    assert.match(t.selectTitles.join("\n"), /package\.json's test script changed during the build/, "the hashed script is the human's to accept");
    assert.match(reports[1], /test\/order-cancel\.test\.mjs: the project's test command reported 0 passed cases of the 2 it declares: it did not run it at all/, "accepted or not, a suite that no longer runs the contract can't prove it");
    delete process.env.MOCK_REVIEW;
  }));

test("locked tests: the planner sends behaviours, and the writer is offered both forms, the project's own framework first", () => {
  const props = setup().toolDefinition("pb_lock").parameters.properties;
  assert.equal(props.tests, undefined, "the planner never sends test code");
  assert.ok(props.behaviours);
  assert.match(testWriterSystem("/tmp", true), /In the project's own test framework[\s\S]*Test\.java[\s\S]*tests\/<behaviour>\.rs[\s\S]*\.test\.ts[\s\S]*Anywhere else, a standalone Node script/);
});
