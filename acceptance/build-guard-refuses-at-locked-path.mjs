// Pi strips a leading @ before writing, so @<locked test> is the locked test: the guard must say so.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { setup, planAndLock, ORDER_TEST } from "../test/harness.mts";

const t = setup({ ui: false });
await planAndLock(t, async () => {});
assert.ok(t.active()?.build, "the build session owns the change");

const wrote = await t.tool("write", { path: "@acceptance/order.mjs", content: "tampered" });
assert.match(wrote.blocked ?? "", /is locked/, "@<locked test> is refused as the locked file it names");

const edited = await t.tool("edit", { path: "@acceptance/order.mjs", edits: [{ oldText: "cancel", newText: "cancels" }] });
assert.match(edited.blocked ?? "", /is locked/, "edit is guarded the same way");

assert.equal(t.read("acceptance/order.mjs"), ORDER_TEST, "the contract's bytes are untouched");

// The same spelling of an ordinary source path is still allowed: parity must not refuse legitimate work.
const ordinary = await t.tool("write", { path: "@src/order.mjs", content: "export const cancel = (o) => o;\n" });
assert.equal(ordinary.blocked, undefined, "an @-prefixed path inside the change is allowed");

// And the bytes are in the file the guard named: a guard that judged one path while the tool wrote another would
// pass every check above. Pi resolves a leading @ away before writing, so `src/order.mjs` is that same file.
assert.equal(t.read("src/order.mjs"), "export const cancel = (o) => o;\n", "the write landed on the file the guard let through");
assert.equal(fs.existsSync(path.join(t.repo, "@src")), false, "and no file was made under a folder named @src");
