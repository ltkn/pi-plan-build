/**
 * /pb:commit: pb writes to git history only here, and only after the human confirms in its editor. The editor
 * holds the message (built from the brief, no model) and the change's files; only paths pb offered can be
 * committed, explicitly (`git add -- <paths>`, `git commit --only`), never `.pi/`. One commit per repository
 * with the same message; they can't be atomic, so a partial failure names what is still uncommitted.
 */
import { randomUUID } from "node:crypto";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { askEditor } from "./ask.ts";
import { activeUnreadable, appendLog, changeState, clearActive, readActive } from "./change.ts";
import type { GateRepo } from "./gate.ts";
import { removeGateWorkspace } from "./gate-workspace.ts";
import { activeChange, changeRepos, cmd, post, workspaceSiblings } from "./session.ts";
import { changedFiles, commitTree, git, head, projectRepo, shownPath, snapshot, treeId } from "./workspace.ts";

const LIST_CAP = 30;

export const FILES_MARKER = "# Files to commit — delete a line to leave that file out. Clear the message to cancel.";

const markerFor = (nonce: string): string => `${FILES_MARKER} ${nonce}`;

export const commitEditorText = (message: string, files: string[], nonce: string): string =>
  `${message}\n\n${markerFor(nonce)}\n${files.map((f) => `- ${f}`).join("\n")}\n`;

/**
 * What the human left in the editor: the message (lines starting with # are comments, as in git) and the
 * files still listed, only ones pb offered, so an edited line can never add a path. The marker carries a
 * fresh nonce the model never sees, so text from the brief cannot forge a file list. A removed marker cancels.
 */
export function readCommitEditor(text: string, offered: string[], nonce: string): { message: string; files: string[]; invalid?: string } {
  const at = text.indexOf(markerFor(nonce));
  if (at < 0) return { message: "", files: [], invalid: "Not committed: the file-list marker was removed from the editor. Run the command again and leave the marker in place." };
  const message = text
    .slice(0, at)
    .split("\n")
    .filter((l) => !l.startsWith("#"))
    .join("\n")
    .trim();
  const kept = new Set(
    text
      .slice(at + markerFor(nonce).length)
      .split("\n")
      .map((l) => l.match(/^\s*-\s+(.+?)\s*$/)?.[1])
      .filter((f): f is string => !!f),
  );
  return { message, files: offered.filter((f) => kept.has(f)) };
}

/** The message, from the brief: its title, then its Goal. */
export function commitMessageFor(title: string, brief: string): string {
  const goal = brief.match(/^##\s+Goal\s*\n([\s\S]*?)(?=^##\s|$(?![\s\S]))/m)?.[1]?.trim();
  return goal ? `${title}\n\n${goal}` : title;
}

export function registerCommit(pi: ExtensionAPI) {
  pi.registerCommand(cmd("commit"), {
    description: "Commit the change's files with a message built from its brief, after you confirm in an editor",
    handler: async (_args, ctx) => {
      if (!ctx.isIdle()) return ctx.ui.notify("Pi is busy: wait for the current turn to finish.", "warning");
      const active = readActive(ctx.cwd);
      if (active?.name && changeState(ctx.cwd, active.name) === "locked")
        return ctx.ui.notify(`${active.name} is still building: commit when the gate is green and the review is done.`, "warning");
      // A named change whose state cannot be read is not "no change": the wide fallback below is for plain Pi,
      // never for a change pb is tracking. Falling open here would offer every uncommitted file as the change.
      if (activeUnreadable(ctx.cwd) || (active?.name && !activeChange(ctx.cwd)))
        return ctx.ui.notify("pb cannot read the active change's state. Fix or undo it before committing; pb will not guess which files belong to the change.", "warning");
      const change = activeChange(ctx.cwd);
      const groups: (GateRepo & { files: string[] })[] = (
        change
          ? changeRepos(ctx.cwd, change.lock)
          : [projectRepo(ctx.cwd), ...workspaceSiblings(ctx.cwd)].flatMap((repo) => {
              const base = head(repo);
              return base && treeId(repo) !== commitTree(repo, base) ? [{ repo, base }] : [];
            })
      ).map((g) => {
        const current = snapshot(g.repo, "pb: commit");
        return { ...g, files: current ? changedFiles(g.repo, g.base, current).filter((f) => !f.startsWith(".pi/")) : [] };
      });
      const files = groups.flatMap((g) => g.files.map((f) => shownPath(g.repo.name, f)));
      if (!files.length) return ctx.ui.notify("Nothing to commit.", "info");
      const message = change ? commitMessageFor(change.lock.title, change.brief) : "";
      if (!ctx.hasUI) {
        const shown = files.slice(0, LIST_CAP).map((f) => `- ${f}`);
        return post(pi, [`**Not committed** — nobody is here to confirm. \`/${cmd("commit")}\` would commit:`, "", ...shown, "", "```text", message || "(no message: you write it)", "```"].join("\n"));
      }
      const nonce = randomUUID();
      // The human opened /pb:commit themselves: no ping for an editor they are already looking at.
      const edited = await askEditor(ctx, { title: `Commit: edit the message, delete a file's line to leave it out`, prefill: commitEditorText(message, files, nonce), body: "asks you to confirm the commit", change: change?.name, silent: true, requested: true });
      const chosen = edited === undefined ? undefined : readCommitEditor(edited, files, nonce);
      if (chosen?.invalid) return ctx.ui.notify(chosen.invalid, "warning");
      if (!chosen?.message) return ctx.ui.notify("Not committed.", "info");
      if (!chosen.files.length) return ctx.ui.notify("Not committed: no file left to commit.", "info");
      const committed: { repo: string; sha: string; files: number }[] = [];
      const failed: { repo: string; said: string }[] = [];
      for (const g of groups) {
        const mine = g.files.filter((f) => chosen.files.includes(shownPath(g.repo.name, f)));
        if (!mine.length) continue;
        try {
          // `--` ends options, not pathspec magic: a file named `:(icase)*.env` would otherwise match and
          // commit files the human never saw. filenames from the diff are literal paths, never pathspecs.
          git(g.repo.root, ["add", "--", ...mine], { env: { GIT_LITERAL_PATHSPECS: "1" } });
          git(g.repo.root, ["commit", "--no-verify", "--file", "-", "--only", "--", ...mine], { input: chosen.message, env: { GIT_LITERAL_PATHSPECS: "1" } });
          committed.push({ repo: g.repo.name, sha: git(g.repo.root, ["rev-parse", "HEAD"]).trim(), files: mine.length });
        } catch (e) {
          failed.push({ repo: g.repo.name, said: String((e as { stderr?: unknown }).stderr ?? (e as Error).message).trim() });
        }
      }
      const subject = chosen.message.split("\n")[0];
      appendLog(ctx.cwd, { type: "commit", change: change?.name, subject, commits: committed, failed: failed.map((f) => f.repo) });
      const shas = committed.map((c) => `${c.repo === "." ? "" : `${c.repo} `}\`${c.sha.slice(0, 7)}\``).join(" · ");
      if (failed.length) {
        const where = failed.map((f) => (f.repo === "." ? "the project" : f.repo)).join(", ");
        return post(pi, [`**⚠ Partly committed** — ${shas || "nothing"} landed; git refused in ${where}, where the files are still uncommitted.`, ...failed.map((f) => `\`\`\`text\n${f.said.slice(0, 2000)}\n\`\`\``)].join("\n"));
      }
      const left = files.filter((f) => !chosen.files.includes(f));
      const everything = !left.length;
      if (change && everything) {
        clearActive(ctx.cwd);
        // The change is shipped: its warm gate copy has no future run to make faster.
        removeGateWorkspace(ctx.cwd, change.name);
      }
      post(pi, `**✅ Committed** ${shas} — ${subject}${left.length ? ` · left out, still uncommitted: ${left.join(", ")}` : ""}${change && everything ? `\n\n${change.name} is done. Next: \`/${cmd("plan")} <what>\` for the next change.` : ""}`);
    },
  });
}
