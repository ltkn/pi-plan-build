// A shell write target is passed raw to the kernel: `..` after a link goes up from the link's target. The guard
// must judge that landing, while a plain folder's `..` and a logical `cd out/..` still resolve inside.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { setup, planAndLock } from "../test/harness.mts";

const t = setup({ ui: false });
const deep = path.join(t.workspace, "outside", "far", "deep");
fs.mkdirSync(deep, { recursive: true });
fs.mkdirSync(path.join(t.repo, "sub"));
const seen = {};
await planAndLock(t, async (text, tool) => {
  if (!text.startsWith("[pb:build")) return;
  fs.symlinkSync(deep, path.join(t.repo, "out"), "dir");
  // The `..` must survive into the command text: `path.join` would cancel it on paper before the guard sees it.
  seen.outside = (await tool("bash", { command: `echo x > ${t.repo}/out/../shellkeys` })).blocked;
  seen.plain = (await tool("bash", { command: `echo x > ${t.repo}/sub/../f` })).blocked;
  seen.cd = (await tool("bash", { command: "cd out/.. && echo x > f" })).blocked;
});
assert.match(seen.outside ?? "", /outside what this session may change/, "a redirect through out/.. is judged at the OS landing, outside");
assert.equal(seen.plain, undefined, "sub/../f with sub a real folder still runs unasked");
assert.equal(seen.cd, undefined, "cd out/.. resolves on paper, so f is judged at repo/f and runs");
assert.equal(fs.existsSync(path.join(t.workspace, "outside", "far", "shellkeys")), false, "nothing was created outside the change");
