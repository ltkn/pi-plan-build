// `git -C <path>` runs in that directory; with a write verb the guard judges where that path lands. Through a
// link with `..` it lands outside the change, so the human is asked (refused headless).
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
  // The `..` must survive into the command text: `path.join` would cancel it on paper before the guard sees it.
  blocked = (await tool("bash", { command: `git -C ${t.repo}/out/.. reset --hard` })).blocked;
});
assert.match(blocked ?? "", /outside what this session may change/, "git -C through out/.. is judged at the OS landing, outside");
