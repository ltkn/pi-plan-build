/**
 * pi-plan-build (pb): plan a change with Pi, lock its acceptance tests, build it behind a gate pb runs, and
 * have it attacked by a fresh reviewer whose claims are checked before anyone acts on them.
 *
 *   /pb:plan <what>     plan together; the workspace stays untouched until the plan is locked
 *   /pb:approach [idea] while planning: how Pi would approach it
 *   /pb:build [--here]  build the locked change in a fresh session (also resumes a paused build)
 *   /pb:check           run the gate now, on the change or any uncommitted change
 *   /pb:review [intent] the adversarial review (of the change, or any uncommitted change)
 *   /pb:fix [ids]       fix review findings, each proven
 *   /pb:undo [base]     the change's files back to the last green gate, or the base
 *   /pb:commit          commit the change, after you confirm in an editor
 *   /pb:status          where the change stands
 *   pb_explore, pb_try  questions answered from a fresh context: by reading the code, or by running code
 *                       in a scratch copy, asking you before anything risky, with no credentials unless you lend them
 *
 *   research.ts pb_explore and pb_try (try-guard.ts guards pb_try's shell) · plan.ts planning and pb_lock ·
 *   build.ts the build session and pb_done · gate.ts the gate · review.ts and probe.ts the review and its
 *   probes · fix.ts the fix round · workspace.ts every git operation · change.ts the change's state on disk
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerBuild } from "./build.ts";
import { registerCommit } from "./commit.ts";
import { registerFix } from "./fix.ts";
import { forgetLiveSession, markLiveSession, readActive } from "./change.ts";
import { recoverPendingLock, registerPlan } from "./plan.ts";
import { removeStaleGateWorkspaces } from "./gate-workspace.ts";
import { recoverPendingProbe } from "./probe.ts";
import { registerResearch } from "./research.ts";
import { registerReview } from "./review.ts";
import { forgetDispatch, sessionOf, takeDispatch } from "./session.ts";
import { registerStatus } from "./status.ts";
import { registerUndo } from "./undo.ts";
import { dropPrivateIndexes } from "./workspace.ts";

export default function pb(pi: ExtensionAPI) {
  registerResearch(pi);
  registerPlan(pi);
  registerBuild(pi);
  registerReview(pi);
  registerFix(pi);
  registerUndo(pi);
  registerCommit(pi);
  registerStatus(pi);

  // The next step after a lock (the build) or a green gate (the review), dispatched once the run that earned it
  // has settled, exactly as if the human had typed it. A run Esc stopped leaves the choice to whoever pressed it.
  pi.on("agent_settled", (e, ctx) => {
    const session = sessionOf(ctx);
    if (!session) return;
    const command = takeDispatch(session);
    if (command && !e.aborted) pi.sendUserMessage(command, { expandPromptTemplates: true });
  });

  // A Pi killed mid-probe or mid-lock leaves a record of what to put back; the next session start does it.
  pi.on("session_start", (_e, ctx) => {
    const session = sessionOf(ctx);
    markLiveSession(session);
    // A warm gate copy of a change that is no longer active was left by a run that ended or died.
    try {
      removeStaleGateWorkspaces(ctx.cwd, readActive(ctx.cwd)?.name);
    } catch (e) {
      ctx.ui.notify(`pb could not clear an old gate copy: ${String((e as Error).message).slice(0, 200)}`, "warning");
    }
    for (const recover of [recoverPendingProbe, recoverPendingLock]) {
      try {
        const note = recover(ctx.cwd, session);
        if (note) ctx.ui.notify(note, "warning");
      } catch (e) {
        ctx.ui.notify(`pb recovery failed: ${String((e as Error).message).slice(0, 300)}`, "error");
      }
    }
  });

  pi.on("session_shutdown", (_e, ctx) => {
    const session = sessionOf(ctx);
    if (session) {
      forgetDispatch(session);
      forgetLiveSession(session);
    }
    dropPrivateIndexes();
  });
}
