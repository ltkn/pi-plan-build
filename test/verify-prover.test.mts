/** The prover used to prove named tests ran: its own rules need tests too, so a false proof can't slip through. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as path from "node:path";
import { test } from "node:test";

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const run = (args: string[]) => spawnSync(process.execPath, [path.join(root, "scripts", "verify-test.mjs"), ...args], { cwd: root, encoding: "utf8", timeout: 120000 });
const fixture = ["--file", "test/verify-fixture.test.mjs"];

test("verify-test: proves named tests that ran and passed", () => {
  for (const name of ["verify fixture passes one", "verify fixture regex (a+b)"]) {
    const result = run([...fixture, name]);
    assert.equal(result.status, 0, `${name}: ${result.stdout}${result.stderr}`);
  }
});

test("verify-test: refuses to prove a skipped, missing or failing test", () => {
  for (const name of ["verify fixture matches nothing", "verify fixture skips one", "verify fixture todo one", "verify fixture fails one"]) {
    const result = run([...fixture, name]);
    assert.notEqual(result.status, 0, `${name} was proven without passing`);
  }
});
