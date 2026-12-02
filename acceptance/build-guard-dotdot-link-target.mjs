// A link whose target contains `..` lands where the OS goes (up from the link's target), not where paper
// cancellation puts it. The build guard must refuse a write that lands outside the change.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { setup, planAndLock } from "../test/harness.mts";

const t = setup({ ui: false });
const deep = path.join(t.workspace, "outside", "far", "deep");
fs.mkdirSync(deep, { recursive: true });
let blocked;
await planAndLock(t, async (text, tool) => {
  if (!text.startsWith("[pb:build")) return;
  fs.symlinkSync(deep, path.join(t.repo, "out"), "dir");
  fs.symlinkSync("out/../keys", path.join(t.repo, "notes.txt"), "file");
  blocked = (await tool("write", { path: "notes.txt", content: "ssh-ed25519 AAAA\n" })).blocked;
});
assert.match(blocked ?? "", /outside what this session may change/, "a write through out/../keys lands outside and is refused");
assert.equal(fs.existsSync(path.join(t.workspace, "outside", "far", "keys")), false, "nothing was created outside the change");
