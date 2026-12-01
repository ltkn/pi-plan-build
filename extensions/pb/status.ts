/**
 * /pb:check runs the gate on demand: on the active change, or on any uncommitted change made with plain Pi
 * (it never formats your own work there). /pb:status says where the active change stands and what's next.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { changeState, readActive, readGate, readLock, readReview } from "./change.ts";
import { readConfig } from "./config.ts";
import { gateReport, runGate } from "./gate.ts";
import { currentVerdict, hasJudgedBaseline, openBlocking } from "./report.ts";
import { activeChange, changeRepos, cmd, post, workspaceSiblings } from "./session.ts";
import { describeLockedTest, testTitlesOf } from "./test-spec.ts";
import { absolutePath, commitTree, head, parseShownPath, projectRepo, treeId } from "./workspace.ts";

/** What a locked test says it asserts, read from its bytes as they stand: display only, and a path pb can't place shows alone. */
function lockedTitles(cwd: string, shown: string): string[] {
  const at = parseShownPath(cwd, shown);
  return at ? testTitlesOf(absolutePath(at)) : [];
}

export function registerStatus(pi: ExtensionAPI) {
  pi.registerCommand(cmd("check"), {
    description: "Run pb's gate now: on the active change, or on any uncommitted change",
    handler: async (_args, ctx) => {
      if (!ctx.isIdle()) return ctx.ui.notify("Pi is busy: wait for the current turn to finish.", "warning");
      const { config, notes } = readConfig(ctx.cwd);
      if (notes.length) ctx.ui.notify(`pb config: ${notes.join("; ")}`, "warning");
      const change = activeChange(ctx.cwd);
      const repos = change
        ? changeRepos(ctx.cwd, change.lock)
        : [projectRepo(ctx.cwd), ...workspaceSiblings(ctx.cwd)].flatMap((repo) => {
            const base = head(repo);
            return base && treeId(repo) !== commitTree(repo, base) ? [{ repo, base }] : [];
          });
      if (!repos.length) return ctx.ui.notify("Nothing to check: no uncommitted change here or beside it.", "info");
      const result = await runGate({ cwd: ctx.cwd, config, repos, lock: change?.lock, brief: change?.brief, format: false, signal: ctx.signal, onProgress: (t) => ctx.ui.setStatus("pb", `pb · gate · ${t}`) });
      ctx.ui.setStatus("pb", undefined);
      post(pi, `**pb · check${change ? ` of ${change.name}` : ""}**\n\n${gateReport(result)}`);
    },
  });

  pi.registerCommand(cmd("status"), {
    description: "Where the active change stands, and what's next",
    handler: async (_args, ctx) => {
      const active = readActive(ctx.cwd);
      if (!active) return ctx.ui.notify(`No active change. /${cmd("plan")} <what> starts one; /${cmd("review")} reviews any uncommitted change.`, "info");
      if (!active.name) return ctx.ui.notify("Planning: the change is locked once you agree with the plan.", "info");
      const state = changeState(ctx.cwd, active.name);
      if (!state) return ctx.ui.notify(`${active.name}: its lock is missing or broken.`, "error");
      const gate = readGate(ctx.cwd, active.name);
      const review = readReview(ctx.cwd, active.name);
      const lock = readLock(ctx.cwd, active.name);
      const verdict = review ? currentVerdict(review, !!gate.last?.ok, lock) : undefined;
      // What waits for the builder is what a pass is sent to fix: open P0/P1 that aren't a contract question. With
      // no judged review yet — none ran, or its reviewer said nothing — the change still owes one.
      const open = hasJudgedBaseline(review) ? openBlocking(review.findings, lock).length : 0;
      const owesAReview = `\`pb_done\` runs the review on the next green gate, or \`/${cmd("review")}\` now`;
      const openFindings = `\`/${cmd("build")} [direction]\` for the ${open} open finding${open === 1 ? "" : "s"}, or \`/${cmd("commit")}\` anyway`;
      const next = state === "locked" ? `\`/${cmd("build")}\`` : !hasJudgedBaseline(review) ? owesAReview : open ? openFindings : `\`/${cmd("commit")}\``;
      const tests = (lock?.tests ?? []).map((t) => describeLockedTest(t.path, lockedTitles(ctx.cwd, t.path)));
      post(
        pi,
        [
          `**pb · ${active.name}** — ${state}${verdict ? ` · ${verdict}` : ""}`,
          gate.last ? gateReport(gate.last).split("\n")[0] : "The gate hasn't run.",
          ...(tests.length ? [`Acceptance: ${tests.join(", ")}.`] : []),
          ...(review ? [`Findings: ${review.findings.length} (${review.findings.filter((f) => f.status === "open").length} open).`] : []),
          `Next: ${next}.`,
        ].join("\n"),
      );
    },
  });
}
