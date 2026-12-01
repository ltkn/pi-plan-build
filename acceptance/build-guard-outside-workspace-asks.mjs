// Outside the workspace only temp is free; anything else gets the shell's dialog, and no UI means refused.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { setup, planAndLock } from "../test/harness.mts";

const t = setup({ ui: true });
await planAndLock(t, async () => {});
assert.ok(t.active()?.build, "the build session owns the change");

// Temp becomes a sibling of the project, so "outside the workspace and outside temp" is true on any platform.
const temp = path.join(t.workspace, "temp-allow");
fs.mkdirSync(temp, { recursive: true });
process.env.TMPDIR = temp;
const outside = path.join(t.workspace, "loose", "notes.txt");

t.setUI(false);
const headless = await t.tool("write", { path: outside, content: "x" });
assert.match(headless.blocked ?? "", /did not approve a change to/, "with nobody to ask, an outside write is refused");
assert.equal(fs.existsSync(outside), false, "nothing was written");

t.setUI(true);
t.answers.select.push("Run it");
const approved = await t.tool("write", { path: outside, content: "x" });
assert.equal(approved.blocked, undefined, "the human may approve an outside write");
assert.equal(fs.existsSync(outside), true);
assert.ok((t.selectTitles.at(-1) ?? "").includes(outside), "the dialog names the target");

const refusedTarget = path.join(t.workspace, "loose", "refused.txt");
t.answers.select.push("Refuse");
const refused = await t.tool("write", { path: refusedTarget, content: "x" });
assert.match(refused.blocked ?? "", /did not approve/, "a refusal blocks the write");
assert.equal(fs.existsSync(refusedTarget), false);

const dialogs = t.selectTitles.length;
const inTemp = await t.tool("write", { path: path.join(temp, "scratch.mjs"), content: "x" });
assert.equal(inTemp.blocked, undefined, "temp stays free");
assert.equal(t.selectTitles.length, dialogs, "temp needs no dialog");

const inProject = await t.tool("write", { path: "src/extra.mjs", content: "export const extra = 1;\n" });
assert.equal(inProject.blocked, undefined, "work inside the change is unaffected");
