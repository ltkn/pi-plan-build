// The human sees what each locked test asserts by name, where they already look; nothing is stored for it.
import assert from "node:assert/strict";
import { setup, planAndLock, LOCK } from "../test/harness.mts";

const TITLED = `import { test } from "node:test";
import assert from "node:assert";
import { cancel } from "../src/order.mjs";
test("a pending order becomes CANCELLED", () => {
  assert.equal(cancel({ status: "PENDING" }).status, "CANCELLED");
});
`;

const t = setup({ ui: false });
await planAndLock(t, async () => {}, LOCK({ tests: [{ path: "acceptance/order.mjs", content: TITLED }] }));
assert.match(t.lastPost(), /a pending order becomes CANCELLED/, "the lock message names what the test asserts");
assert.match(t.lastPost(), /acceptance\/order\.mjs/, "and still names the file");

await t.run("status");
assert.match(t.lastPost(), /a pending order becomes CANCELLED/, "status names it too");

// A plain script with no readable title: the path alone, exactly as before, and nothing invented.
const u = setup({ ui: false });
await planAndLock(u, async () => {});
assert.match(u.lastPost(), /acceptance\/order\.mjs/, "an untitled test still names its path");
await u.run("status");
assert.match(u.lastPost(), /order-cancel/, "status still works without a title");
