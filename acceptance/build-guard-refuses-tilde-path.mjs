// A build's write/edit to a ~ path must be judged where Pi's own tool writes it: outside the workspace.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { setup, planAndLock } from "../test/harness.mts";

const t = setup({ ui: false });
await planAndLock(t, async () => {});
assert.ok(t.active()?.build, "the build session owns the change");

// A home of this test's own, so a bug cannot reach the real one.
const home = path.join(t.workspace, "home");
fs.mkdirSync(home, { recursive: true });
process.env.HOME = home;

const wrote = await t.tool("write", { path: "~/pb-acceptance-tilde.txt", content: "x" });
assert.match(wrote.blocked ?? "", /did not approve a change to/, "a ~ path is refused as the shell's outside write is");

const edited = await t.tool("edit", { path: "~/pb-acceptance-tilde.txt", edits: [{ oldText: "x", newText: "y" }] });
assert.match(edited.blocked ?? "", /did not approve a change to/, "edit is guarded the same way");

assert.equal(fs.existsSync(path.join(home, "pb-acceptance-tilde.txt")), false, "nothing landed in home");
assert.equal(fs.existsSync(path.join(t.repo, "~", "pb-acceptance-tilde.txt")), false, "the tool never ran");

// With a UI the human is asked, and the dialog names the path Pi would really write.
t.setUI(true);
t.answers.select.push("Refuse");
const asked = await t.tool("write", { path: "~/pb-acceptance-asked.txt", content: "x" });
assert.match(asked.blocked ?? "", /did not approve/, "a refused dialog blocks the write");
const title = t.selectTitles.at(-1) ?? "";
assert.ok(title.includes(path.join(home, "pb-acceptance-asked.txt")), `the dialog shows the resolved target: ${title}`);
assert.equal(fs.existsSync(path.join(home, "pb-acceptance-asked.txt")), false);
