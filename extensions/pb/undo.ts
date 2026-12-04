/**
 * /pb:undo: every repository of the change back to the last green gate, or to the change's base
 * (`/pb:undo base`). Files only: HEAD, the branch and the conversation are left alone, and the locked tests
 * survive an undo to the base, since they are the agreed contract, not the build's work.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { askConfirm } from "./ask.ts";
import { appendLog, readGate } from "./change.ts";
import { removeGateWorkspace } from "./gate-workspace.ts";
import { activeChange, changeRepos, cmd, post } from "./session.ts";
import { changedFiles, restoreTo, shownPath, snapshot } from "./workspace.ts";

const LIST_CAP = 30;

export function registerUndo(pi: ExtensionAPI) {
  pi.registerCommand(cmd("undo"), {
    description: "Restore the change's files to the last green gate (or `base`: to before the build)",
    handler: async (args, ctx) => {
      const change = activeChange(ctx.cwd);
      if (!change) return ctx.ui.notify("No active change to undo.", "warning");
      if (!ctx.isIdle()) return ctx.ui.notify("Pi is busy: wait for the current turn to finish.", "warning");
      const toBase = args.trim() === "base";
      const greens = readGate(ctx.cwd, change.name).greens;
      const green = toBase ? undefined : greens[greens.length - 1];
      const label = green ? `the last green gate (${green.at})` : "the change's base, from before the build";
      const locked = new Set([...change.lock.tests, ...change.lock.fixtureFiles].map((f) => f.path));
      const plan = changeRepos(ctx.cwd, change.lock).flatMap(({ repo, base }) => {
        const target = green?.snapshots[repo.name] ?? base;
        const current = snapshot(repo, "pb: before undo");
        if (!current) return [];
        const files = changedFiles(repo, current, target).filter((f) => !f.startsWith(".pi/") && !locked.has(shownPath(repo.name, f)));
        return files.length ? [{ repo, current, target, files }] : [];
      });
      const all = plan.flatMap((p) => p.files.map((f) => shownPath(p.repo.name, f)));
      if (!all.length) return ctx.ui.notify(`Nothing to undo: the files already match ${label}.`, "info");
      const shown = all.slice(0, LIST_CAP).map((f) => `- ${f}`).concat(all.length > LIST_CAP ? [`- … and ${all.length - LIST_CAP} more`] : []);
      if (ctx.hasUI && !(await askConfirm(ctx, { title: `Restore ${all.length} file${all.length === 1 ? "" : "s"} to ${label}?`, message: `Every one of these goes back, your own edits since then included:\n${shown.join("\n")}`, body: `asks to restore files to ${label}`, change: change.name, requested: true }))) return;
      const restored = plan.flatMap((p) => restoreTo(p.repo, p.current, p.target, p.files).map((f) => shownPath(p.repo.name, f)));
      // Back to the base is where the change ends and another begins, so its build output is no longer pb's to keep.
      if (toBase) removeGateWorkspace(ctx.cwd, change.name);
      appendLog(ctx.cwd, { type: "undo", change: change.name, to: green ? "green" : "base", files: restored.length });
      post(pi, `**pb · undo** — ${restored.length} file${restored.length === 1 ? "" : "s"} back to ${label}.\n\nNext: \`/${cmd("build")}\` to build again.`);
    },
  });
}
