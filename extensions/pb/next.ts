/**
 * Where pb stands and what the human does next: the one derivation every place that says "next" reads — the
 * footer line, the terminal title, `/pb:status`, `finalReport`'s Next line and the alt+n shortcut — so all of
 * them say the same thing. It is computed from the change's own records on disk and never stored, so it cannot
 * go stale, and every stage names the rule the gate, the review and `pb_done` already use (`roleOf`,
 * `liveElsewhere`, `hasJudgedBaseline`, `sentOpen`, `openBlocking`, `currentVerdict`, `humanOnly`,
 * `lockedFileOf`) rather than a second copy of one.
 *
 * `report.ts` reads this module for the report's Next line and this one reads its verdict rules: the two call
 * each other only while they run, never while they load.
 */
import { type Active, type Lock, type ReviewState, STATE_DIR, activeUnreadable, liveElsewhere, lockedFileOf, readActive, readGate, readLock, readReview } from "./change.ts";
import { readConfig } from "./config.ts";
import { type GateResult, gatePaused, humanOnly } from "./gate.ts";
import { currentVerdict, hasJudgedBaseline, openBlocking, sentOpen } from "./report.ts";
import { cmd, roleOf } from "./session.ts";

export interface Where {
  /** the active change, when there is one */
  change?: string;
  /** where things stand, a few words: "building", "PASS", "paused: the gate is red after 3 attempts" */
  state: string;
  /** the human's next step, in words — short enough to read on one line */
  next: string;
  /** one more line for the places with room: attempts spent, findings open — the dashboard's second line */
  detail?: string;
  /** the command that takes that step, ready for the editor; absent when the next step isn't a command */
  command?: string;
  /** one generic example of the command in use, for the places with room for it (never the footer) */
  example?: string;
}

/** The examples stay generic on purpose: pb doesn't know what the project is for. */
const PLAN_EXAMPLE = `/${cmd("plan")} add rate limiting to the login endpoint`;
const BUILD_EXAMPLE = `/${cmd("build")} fix 1 and 3, leave 2`;
const REVIEW_EXAMPLE = `/${cmd("review")} focus on the rollback path`;

/** Reopening the plan of a built change, worded the same wherever a next step offers it. */
const REVISE = `/${cmd("plan")} <what bothers you> to rethink it`;
const REVISE_EXAMPLE = `/${cmd("plan")} the fallback path should not ping anyone`;

/** While the builder works nothing waits for the human; /pb:build only resumes a builder that stopped. */
const BUILDING = `the builder works until pb_done; /${cmd("build")} if it stops`;

const NO_CHANGE: Where = { state: "no change", next: `/${cmd("plan")} <what> starts one`, example: PLAN_EXAMPLE };
const UNREADABLE: Where = { state: "pb's state can't be read", next: `fix or remove ${STATE_DIR}/active.json — pb will not guess which files are the change` };

/** Findings still standing in the way, worded the same way in every stage. */
const openWords = (n: number) => `${n} finding${n === 1 ? "" : "s"} open`;
const openNouns = (n: number) => `${n} open finding${n === 1 ? "" : "s"}`;

/**
 * Where this project stands and what the human does next, for the session asking. `session` is that session's own
 * file: it decides whether the plan is this session's or another one's, and whether a live session elsewhere holds
 * the change — where a command would only be refused.
 */
export function whereNow(cwd: string, session: string | undefined): Where {
  if (activeUnreadable(cwd)) return UNREADABLE;
  const active = readActive(cwd);
  if (!active) return NO_CHANGE;
  if (!active.name) return wherePlanning(active, session);

  const name = active.name;
  // One read of each file, so no state can be half-new between two looks at it: a change whose lock can't be read
  // has no state at all (`changeState` is undefined in exactly this case).
  const lock = readLock(cwd, name);
  if (!lock) return { change: name, state: "its lock can't be read", next: `fix or remove ${STATE_DIR}/changes/${name}/lock.json, or /${cmd("plan")} <what> starts again`, example: PLAN_EXAMPLE };
  const held = liveElsewhere(active, session);
  // A reopened plan: the session revising it is the one with something to type; anywhere else it is held there. A
  // revision whose session is gone holds nothing: the change stands where its files say.
  if (active.revising && roleOf(active, session) === "planning")
    return { change: name, state: "revising", next: `/${cmd("build")} when you are happy with it: the brief gains the revision and a fix pass builds it; /${cmd("plan")} off drops it`, command: `/${cmd("build")}` };
  if (active.revising && held) return step(name, "revising", "", undefined, undefined, held, "the plan is open again");
  const gate = readGate(cwd, name);
  const review = readReview(cwd, name);
  const gateOk = !!gate.last?.ok;
  // The verdict now, not the one recorded: a gate that went red again makes a past PASS unverified, and a review
  // taken against a red gate is still unverified once the gate went green.
  if (review && currentVerdict(review, gateOk, lock) === "UNVERIFIED")
    return gateOk
      ? step(name, "UNVERIFIED: its review stood on a red gate", `/${cmd("build")} has the builder call it done again, or /${cmd("review")} for a pass of your own`, cmd("build"), BUILD_EXAMPLE, held)
      : step(name, "UNVERIFIED: the gate is red", `/${cmd("build")} fixes the gate — a green one buys the review again`, cmd("build"), BUILD_EXAMPLE, held);
  if (!gate.last) {
    // A build session that owns the change is building, even before its first pb_done.
    if (active.build && (active.build === session || held)) return step(name, "building", BUILDING, undefined, undefined, held, "gate not run yet · review owed after a green gate");
    return step(name, "locked, the gate hasn't run", `/${cmd("build")} builds it`, cmd("build"), undefined, held, "review owed after a green gate");
  }
  if (!gateOk) return whereGateRed(name, gate.last, gate, readConfig(cwd).config.maxAttempts, held);
  return whereGreen(name, review, lock, held);
}

/** Planning: there is no change to name yet, and only the session that plans can answer the plan's questions. */
function wherePlanning(active: Active, session: string | undefined): Where {
  if (roleOf(active, session) === "planning") return { state: "planning", next: `/${cmd("build")} when you are happy with the plan: it locks the tests and builds`, command: `/${cmd("build")}`, detail: "not locked yet" };
  return { state: "planning in another session", next: `answer it there, or /${cmd("plan")} <what> starts one here`, example: PLAN_EXAMPLE };
}

/** A red gate: only the human can settle what `humanOnly` names; then the attempts cap says whether the build went on. */
function whereGateRed(name: string, last: GateResult, gate: { attempts: number; reds?: number }, maxAttempts: number, held: boolean): Where {
  if (humanOnly(last).length)
    return step(name, "paused: the gate needs you", `put back what changed outside the change, then /${cmd("build")}`, cmd("build"), BUILD_EXAMPLE, held, `attempts ${gate.attempts}/${maxAttempts}`);
  if (gatePaused(gate, maxAttempts))
    return step(name, gate.attempts >= maxAttempts ? `paused: ${gate.attempts} red gates got no further` : `paused: the gate has been red ${gate.reds} times in a row`, `/${cmd("status")} to see it, /${cmd("build")} to go on`, cmd("build"), BUILD_EXAMPLE, held, `attempts ${gate.attempts}/${maxAttempts}`);
  return step(name, "building", BUILDING, undefined, undefined, held);
}

/** A green gate: the review owed, what the last one asked for, or a verdict for the human to ship. */
function whereGreen(name: string, review: ReviewState | undefined, lock: Lock, held: boolean): Where {
  const open = review ? openBlocking(review.findings, lock) : [];
  const verdict = review ? currentVerdict(review, true, lock) : undefined;
  // A review that judged nothing — none ran, or its reviewer said nothing — leaves the change owing one, and what
  // the last judged pass left open travels with it: the human is told what is still owed.
  if (!review || !hasJudgedBaseline(review) || verdict === "NO VERDICT") {
    if (!review) return step(name, "built: a review is owed", `/${cmd("review")} now, or /${cmd("build")} for pb's own review at the next pb_done`, cmd("review"), REVIEW_EXAMPLE, held, "gate green · no review yet");
    const owed = open.length ? `/${cmd("build")} for the ${openNouns(open.length)} and the review it owes` : `/${cmd("build")} has the builder call it done again`;
    return step(name, `no verdict: the reviewer said nothing${open.length ? `: ${openWords(open.length)} still open` : ""}`, `${owed}, or /${cmd("review")} for a pass of your own`, cmd("build"), BUILD_EXAMPLE, held, "gate green · the review said nothing");
  }

  if (verdict === "PASS") {
    const questions = review.findings.filter((f) => f.status === "open" && lockedFileOf(f, lock)).length;
    const polish = review.findings.filter((f) => f.status === "open" && f.priority === "P2").length;
    const note = questions ? `: ${questions} question${questions === 1 ? "" : "s"} about the contract` : polish ? ` (${polish} P2 open)` : "";
    // A finding that doesn't block is still the human's to send: a direction naming it by its id does.
    const fixFirst = questions || polish ? `, /${cmd("build")} <direction> to act on ${questions ? "one" : "a P2"} first` : "";
    return step(name, `PASS${note}`, `/${cmd("commit")} ships it${fixFirst}, ${REVISE} first, /${cmd("undo")} puts it back`, cmd("commit"), fixFirst ? BUILD_EXAMPLE : REVISE_EXAMPLE, held, `gate green · ${openWords(open.length)}`);
  }
  // CHANGES NEEDED: whose hands the work is in changes only the words — the human's next command is the same.
  if (review.followUp)
    return step(name, `CHANGES NEEDED after a fix pass: ${openWords(open.length)}`, `/${cmd("build")} [direction] for one more pass, ${REVISE} first, /${cmd("undo")} puts it back, or /${cmd("commit")} anyway`, cmd("build"), BUILD_EXAMPLE, held, `gate green · ${openWords(open.length)}`);
  // pb's own fix pass runs in its build session: nothing is the human's to type while it works.
  if (sentOpen(review, lock).length) return step(name, `fixing: ${openWords(open.length)}`, BUILDING, undefined, undefined, held, `gate green · ${openWords(open.length)}`);
  return step(name, `CHANGES NEEDED: ${openWords(open.length)}`, `/${cmd("build")} sends them to the builder, ${REVISE} first, or /${cmd("commit")} anyway`, cmd("build"), BUILD_EXAMPLE, held, `gate green · ${openWords(open.length)}`);
}

/** One step. Where a live session elsewhere holds the change, the next move is not yours to type. */
function step(change: string, state: string, next: string, command: string | undefined, example: string | undefined, held: boolean, detail?: string): Where {
  if (held) return { change, state: `${state} in another session`, next: "it will ask you when it needs you" };
  return { change, state, next, ...(command ? { command: `/${command}` } : {}), ...(example ? { example } : {}), ...(detail ? { detail } : {}) };
}

/** The footer line: one short line, the command rather than a sentence about it. */
export const statusLine = (w: Where): string => `pb${w.change ? ` · ${w.change}` : ""} · ${w.state} · next: ${w.command ?? w.next}`;

/** The next step with its example, for the places with room for one: `/pb:status`, the report, the shortcut's note. */
export const nextStep = (w: Where): string => w.next + (w.example ? ` — e.g. ${w.example}` : "");
