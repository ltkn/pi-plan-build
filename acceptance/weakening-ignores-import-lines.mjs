// An import line is not an assertion: removing one is not weakening, and adding one must not hide a lost assertion.
import assert from "node:assert/strict";
import { setup } from "../test/harness.mts";

const check = async (before, after) => {
  const t = setup({ ui: false, files: { "tests/a.test.mjs": before } });
  t.write("tests/a.test.mjs", after);
  await t.run("check");
  return t.lastPost();
};

const withImport = "import assert from 'node:assert';\ntest('a', () => { assert(1); assert(2); });\n";
const plain = "test('a', () => { assert(1); assert(2); });\n";
const oneAssertAndImport = "import assert from 'node:assert';\ntest('a', () => { assert(1); });\n";

const removedImport = await check(withImport, plain);
assert.equal(/weakened test/.test(removedImport), false, `removing an unused import is not a weakened test: ${removedImport}`);
assert.match(removedImport, /Gate: GREEN/);

const masked = await check(plain, oneAssertAndImport);
assert.match(masked, /weakened test: tests\/a\.test\.mjs: 2 → 1 assertions/, "an import must not mask a removed assertion");
