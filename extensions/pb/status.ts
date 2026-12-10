/**
 * /pb:check runs the gate on demand: on the active change, or on any uncommitted change made with plain Pi
 * (it never formats your own work there). /pb:status says where the active change stands and what's next.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { changeState, humanAuthority, readActive, readGate, readLock, readReview, writeGate } from "./change.ts";
import { readConfig } from "./config.ts";
import { progressOrWhere } from "./footer.ts";
import { gateReport, runGate } from "./gate.ts";
import { safeLine } from "./markdown.ts";
import { nextStep, whereNow } from "./next.ts";
import { currentVerdict } from "./report.ts";
import { activeChange, changeRepos, cmd, post, sessionOf, workspaceSiblings } from "./session.ts";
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
      const progress = progressOrWhere(ctx);
      const result = await runGate({ cwd: ctx.cwd, config, repos, lock: change?.lock, brief: change?.brief, format: false, signal: ctx.signal, onProgress: (t) => progress(`gate · ${t}`) });
      // Recorded as the change's gate, as /pb:review records its own: the next status, review and pb_done
      // build on it instead of re-running the suite — pb_done's formatted reuse takes its own formatted key,
      // so this unformatted result is never mistaken for one. A session that may not write state still got
      // its check.
      if (change) {
        try {
          writeGate(ctx.cwd, change.name, { ...readGate(ctx.cwd, change.name), last: result }, humanAuthority(sessionOf(ctx)));
        } catch {
          // unsaved session or a state a concurrent change rewrote: the report below still stands
        }
      }
      progress();
      post(pi, `**pb · check${change ? ` of ${change.name}` : ""}**\n\n${gateReport(result)}`);
    },
  });

  pi.registerCommand(cmd("status"), {
    description: "Where the active change stands, and what's next",
    handler: async (_args, ctx) => {
      // The one derivation the footer and the report read, so all three say the same next step.
      const where = whereNow(ctx.cwd, sessionOf(ctx));
      const active = readActive(ctx.cwd);
      if (!active) return ctx.ui.notify(`No active change. ${nextStep(where)}; /${cmd("review")} reviews any uncommitted change.`, "info");
      if (!active.name) return ctx.ui.notify(`Planning: ${where.next}.`, "info");
      const state = changeState(ctx.cwd, active.name);
      if (!state) return ctx.ui.notify(`${active.name}: ${where.state}. ${nextStep(where)}.`, "error");
      const gate = readGate(ctx.cwd, active.name);
      const review = readReview(ctx.cwd, active.name);
      const lock = readLock(ctx.cwd, active.name);
      const verdict = review ? currentVerdict(review, !!gate.last?.ok, lock) : undefined;
      const tests = (lock?.tests ?? []).map((t) => describeLockedTest(t.path, lockedTitles(ctx.cwd, t.path)));
      // Everything below is already recorded on disk: status reads it back instead of making the human pay a
      // fresh gate (or read gate.json) to see what the last one said.
      const openFindings = (review?.findings ?? []).filter((f) => f.status === "open").sort((a, b) => a.id - b.id);
      const pending = (lock?.requests ?? []).filter((r) => r.status === "pending");
      const { notes: configNotes } = readConfig(ctx.cwd);
      post(
        pi,
        [
          `**pb · ${active.name}** — ${state}${verdict ? ` · ${verdict}` : ""}`,
          gate.last ? gateReport(gate.last) : "The gate hasn't run.",
          ...(tests.length ? [`Acceptance: ${tests.join(", ")}.`] : []),
          ...(review
            ? [
                `Findings: ${review.findings.length} (${openFindings.length} open)${openFindings.length ? ":" : "."}`,
                ...openFindings.slice(0, 10).map((f) => `- ${f.id}. [${f.priority} ${f.kind}]${f.file ? ` ${safeLine(f.file)}${f.line ? `:${f.line}` : ""}` : ""} — ${safeLine(f.title)}`),
                ...(openFindings.length > 10 ? [`- …and ${openFindings.length - 10} more open (full text: .pi/pb/changes/${active.name}/findings.json)`] : []),
              ]
            : []),
          ...(pending.length ? [`Lock-change requests nobody decided yet (${pending.length}):`, ...pending.map((r) => `- ${safeLine(r.path)} — ${safeLine(r.reason).slice(0, 160)}`)] : []),
          ...(configNotes.length ? [`Config: ${configNotes.map(safeLine).join("; ")}`] : []),
          `Next: ${nextStep(where)}.`,
        ].join("\n"),
      );
    },
  });
}
