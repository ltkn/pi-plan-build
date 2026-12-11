/**
 * pi-plan-build (pb): plan a change with Pi, lock its acceptance tests, then build it in one loop where pb
 * runs the gate and a fresh reviewer attacks the result.
 *
 *   /pb:plan <what>        plan together; the workspace stays untouched until the plan is locked. On a locked
 *                          change, reopens its plan (a revision: pb_revise, then a fix pass); --new starts another
 *   /pb:build [direction]  build the locked change in a fresh session (also resumes a paused build, or starts
 *                          one more fix pass with your direction for the open findings)
 *   /pb:check              run the gate now, on the change or any uncommitted change
 *   /pb:review [intent]    the adversarial review (of the change, or any uncommitted change)
 *   /pb:undo [base]        the change's files back to the last green gate, or the base
 *   /pb:commit             commit the change, after you confirm in an editor
 *   /pb:status             where the change stands
 *   pb_explore, pb_try     questions answered from a fresh context: by reading the code, or by running code
 *                          in a scratch copy, asking you before anything risky, with no credentials unless you lend them
 *
 *   The build is one session and one loop: pb_done runs the gate; the first green gate buys a full review, the
 *   findings go back to the builder, and the next green gate buys a follow-up review of the fixes — then the
 *   report, and the human commits.
 *
 *   Under the prompt, one line says which phase pb is in and what to do next (the terminal title too, and a
 *   small dashboard widget below the editor while a change is active); alt+n puts that command in the editor.
 *
 *   research.ts pb_explore and pb_try (try-guard.ts guards pb_try's shell) · plan.ts planning and pb_lock ·
 *   build.ts the build session, pb_done and its review loop · gate.ts the gate · review.ts the reviewer run
 *   (full and follow-up) and /pb:review · next.ts where the change stands and what's next · footer.ts that line,
 *   the terminal title and alt+n · workspace.ts every git operation · change.ts the change's state on disk
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { forgetBuilderUsage, registerBuild } from "./build.ts";
import { registerCommit } from "./commit.ts";
import { forgetLiveSession, markLiveSession, readActive } from "./change.ts";
import { registerFooter } from "./footer.ts";
import { forgetSeededTests, recoverPendingLock, registerPlan } from "./plan.ts";
import { removeStaleGateWorkspaces } from "./gate-workspace.ts";
import { registerResearch } from "./research.ts";
import { registerReview } from "./review.ts";
import { forgetDispatch, forgetLockRequest, registerPbMessages, sessionOf, startFixPass, takeDispatch } from "./session.ts";
import { registerStatus } from "./status.ts";
import { registerUndo } from "./undo.ts";
import { dropPrivateIndexes } from "./workspace.ts";

export default function pb(pi: ExtensionAPI) {
  // First, because it wraps `registerCommand` so every pb command redraws the footer on its way out.
  registerFooter(pi);
  registerPbMessages(pi);
  registerResearch(pi);
  registerPlan(pi);
  registerBuild(pi);
  registerReview(pi);
  registerUndo(pi);
  registerCommit(pi);
  registerStatus(pi);

  // The next step after a lock (the build) or a review (pb's own fix pass, in a fresh session), dispatched once the
  // run that earned it has settled, exactly as if the human had typed it. A run Esc stopped leaves the choice to
  // whoever pressed it.
  pi.on("agent_settled", (e, ctx) => {
    const session = sessionOf(ctx);
    if (!session) return;
    const dispatch = takeDispatch(session);
    if (!dispatch || e.aborted) return;
    if (dispatch.fixPass) startFixPass(session, dispatch.fixPass);
    pi.sendUserMessage(dispatch.command, { expandPromptTemplates: true });
  });

  // A Pi killed mid-lock leaves a record of what to put back; the next session start does it.
  pi.on("session_start", (_e, ctx) => {
    const session = sessionOf(ctx);
    markLiveSession(session);
    // A warm gate copy of a change that is no longer active was left by a run that ended or died.
    try {
      removeStaleGateWorkspaces(ctx.cwd, readActive(ctx.cwd)?.name);
    } catch (e) {
      ctx.ui.notify(`pb could not clear an old gate copy: ${String((e as Error).message).slice(0, 200)}`, "warning");
    }
    try {
      const note = recoverPendingLock(ctx.cwd, session);
      if (note) ctx.ui.notify(note, "warning");
    } catch (e) {
      ctx.ui.notify(`pb recovery failed: ${String((e as Error).message).slice(0, 300)}`, "error");
    }
  });

  pi.on("session_shutdown", (_e, ctx) => {
    const session = sessionOf(ctx);
    if (session) {
      forgetDispatch(session);
      forgetLockRequest(session);
      forgetSeededTests(session);
      forgetBuilderUsage(session);
      forgetLiveSession(session);
    }
    dropPrivateIndexes();
  });
}
