/**
 * The verdict pb gives and the report that closes a run: what was built, the gate, what the review found and
 * what became of each finding, the lock-change requests, and the next step. The verdict is pb's, never a
 * model's: no PASS over a red gate, and no verdict from a review that never reported.
 */
import { type Finding, type FollowUpResult, type Lock, type ReviewState, type Verdict, lockedFileOf, readBrief, readGate, readLock, readLog, readReview } from "./change.ts";
import { gateReport } from "./gate.ts";
import { safeLine } from "./markdown.ts";
import { nextStep, whereNow } from "./next.ts";
import { changeRepos, cmd } from "./session.ts";
import { changedFiles, shownPath, snapshot } from "./workspace.ts";

const RANK = { P0: 0, P1: 1, P2: 2 } as const;

/** A P2 is worth the human's reading and never holds the build; anything open at P0/P1 does. */
const blockingOpen = (f: Finding) => f.status === "open" && f.priority !== "P2";

/**
 * A finding about the locked contract itself (`lockedFileOf`) never blocks: the build met the contract the human
 * agreed, and whether that contract should change is the human's question, listed beside the verdict.
 */
export function verdictOf(o: { reported: boolean; gateOk: boolean; findings: Finding[]; lock: Lock | undefined }): Verdict {
  if (!o.reported) return "NO VERDICT";
  if (!o.gateOk) return "UNVERIFIED";
  return o.findings.some((f) => blockingOpen(f) && !(o.lock && lockedFileOf(f, o.lock))) ? "CHANGES NEEDED" : "PASS";
}

/** How much of a review one builder is asked to fix at a time: more than this and each fix gets worse. */
const MAX_FINDINGS_FOR_BUILDER = 10;

interface BuilderFindings {
  items: Finding[];
  /** open P0/P1 findings the builder was not sent, which the human's report says out loud */
  rest: number;
}

/**
 * The one rule for what one builder is asked to fix: `openBlocking`, at most `MAX_FINDINGS_FOR_BUILDER`.
 * `pb_done`'s hand-off and `/pb:build`'s resume prompt render exactly this list and record its ids as `sent`.
 */
export const openBlocking = (findings: Finding[], lock: Lock | undefined): Finding[] =>
  findings.filter((f) => blockingOpen(f) && !(lock && lockedFileOf(f, lock))).sort((a, b) => RANK[a.priority] - RANK[b.priority] || a.id - b.id);

export function findingsForBuilder(findings: Finding[], lock: Lock | undefined): BuilderFindings {
  const open = openBlocking(findings, lock);
  return { items: open.slice(0, MAX_FINDINGS_FOR_BUILDER), rest: Math.max(0, open.length - MAX_FINDINGS_FOR_BUILDER) };
}

/**
 * The review's open findings no pass is ever sent on pb's own: the P2s, and the questions about the contract. A
 * `/pb:build` with the human's direction shows them to the builder, so the direction can name one by its id.
 */
export const notBlockingOpen = (findings: Finding[], lock: Lock | undefined): Finding[] =>
  findings.filter((f) => f.status === "open" && (!blockingOpen(f) || (lock && lockedFileOf(f, lock)))).sort((a, b) => a.id - b.id);

/**
 * What a follow-up review checks: every finding the builder was sent that is still open — the P0/P1 it owes, and
 * the P2s a direction gave it — except a question about the contract, which only a grant or a refusal settles.
 */
export const sentToCheck = (review: ReviewState, lock: Lock | undefined): Finding[] => {
  const sent = review.sent ?? [];
  return review.findings.filter((f) => f.status === "open" && sent.includes(f.id) && !(lock && lockedFileOf(f, lock))).sort((a, b) => RANK[a.priority] - RANK[b.priority] || a.id - b.id);
};

/**
 * What this pass owes: the P0/P1 findings it was sent (`ReviewState.sent`) that are still open. A compacted session
 * is told exactly these and the loop counts exactly these — a builder is never judged against, or asked to fix, a
 * finding it was never given; the follow-up review also checks the P2s it was given (`sentToCheck`).
 */
export const sentOpen = (review: ReviewState, lock: Lock | undefined): Finding[] => {
  const sent = review.sent ?? [];
  return openBlocking(review.findings, lock).filter((f) => sent.includes(f.id));
};

const statusText = (f: Finding, why: string | undefined): string =>
  f.status === "fixed" ? `fixed${why ? ` — ${safeLine(why)}` : ""}` : f.kind === "gap" ? "open — no test covers it yet" : "open";

export function findingsReport(findings: Finding[], followUp?: { results: FollowUpResult[] } | undefined): string[] {
  const why = new Map((followUp?.results ?? []).map((r) => [r.id, r.why]));
  // An open finding carries the reviewer's recommended fix: the human decides whether to send it, so they read it.
  return findings.flatMap((f) => [
    `${f.id}. [${f.priority} ${f.kind}]${f.file ? ` ${safeLine(f.file)}${f.line ? `:${f.line}` : ""}` : ""} ${safeLine(f.title)} — ${statusText(f, f.status === "fixed" ? why.get(f.id) : undefined)}`,
    ...(f.status === "open" ? [`   The reviewer: ${safeLine(f.detail)}`] : []),
  ]);
}

/** The verdict now: a fix pass that closed every P0/P1 turns CHANGES NEEDED into PASS. */
export function currentVerdict(review: ReviewState, gateOk: boolean, lock: Lock | undefined): Verdict {
  // A review done against a red gate was never verified: a later green gate doesn't make its old findings new.
  if (review.verdict === "NO VERDICT" || review.verdict === "UNVERIFIED") return review.verdict;
  return verdictOf({ reported: true, gateOk, findings: review.findings, lock });
}

/**
 * Whether this record is itself a judgement of the change it recorded: one taken against a red gate proved nothing,
 * and one whose reviewer never reported is a silence, not a judgement. Only a judgement may stand as the answer to
 * those bytes, which is the single thing that lets `pb_done` send a builder away without reviewing them again.
 */
export const reviewJudged = (review: ReviewState | undefined): review is ReviewState => !!review?.gateOk && review.verdict !== "NO VERDICT";

/**
 * Whether a reviewer has ever judged this change. `reviewedSnapshots` is only ever advanced by a review that
 * reported — a full review, a follow-up, or `/pb:review` — so a silence leaves the baseline where it was and a fix
 * pass can never be checked past it, as if a reviewer that said nothing had looked at the code. Which pass the next
 * green gate owes, what a builder is sent, and what a compaction summary says the session owes all read this rule.
 */
export const hasJudgedBaseline = (review: ReviewState | undefined): review is ReviewState =>
  !!review?.gateOk && Object.keys(review.reviewedSnapshots).length > 0;

/**
 * What a review that never reported leaves behind. The last review that judged stays as it was — its findings,
 * its baseline, the findings a builder was sent — and only the verdict and the time say that a pass happened and
 * said nothing; with nothing judged yet there is nothing to keep, and the silence records no baseline. A pass
 * that failed changes nothing that a report established, which is the one rule both `pb_done` and `/pb:review`
 * follow.
 */
export const silenceOf = (prior: ReviewState | undefined, gateOk: boolean, at: string): ReviewState =>
  hasJudgedBaseline(prior) ? { ...prior, at, verdict: "NO VERDICT" } : { at, verdict: "NO VERDICT", gateOk, reviewedSnapshots: {}, findings: [] };

/** A duration as a person reads it. */
const minutes = (ms: number): string => {
  const total = Math.round(ms / 60_000);
  return total < 1 ? "under a minute" : total < 120 ? `${total} min` : `${Math.floor(total / 60)} h ${String(total % 60).padStart(2, "0")} min`;
};

const logTime = (entry: Record<string, unknown>): number => Date.parse(`${String(entry.at).replace(" ", "T")}Z`);
const numOf = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0);
const msOf = (entry: Record<string, unknown>): number => numOf(entry.ms);

/** A token count as a person reads it in the cost line. */
const tokensText = (n: number): string => (n >= 1_000_000 ? `${(n / 1_000_000).toFixed(2)}M` : n >= 1_000 ? `${Math.round(n / 1_000)}k` : `${Math.round(n)}`);

/**
 * What a change cost, from pb's own log: how often the human was interrupted and how long they took to answer
 * (a dialog they asked for is not an interruption), where the time went — planning, building, and of the
 * building the gate's runs and the reviews — what pb's fresh runs spent against the builder's own spend
 * (the overhead, named when it outweighs the builder), and what the review earned (findings a follow-up
 * confirmed fixed). Counted from the planning that led to this lock; undefined without one.
 */
export function costLine(cwd: string, name: string, lock: Lock, nowMs = Date.now()): string | undefined {
  const log = readLog(cwd);
  let locked = log.length - 1;
  while (locked >= 0 && !(log[locked].type === "lock" && log[locked].change === name)) locked--;
  if (locked < 0) return undefined;
  let planned = locked;
  while (planned >= 0 && log[planned].type !== "plan") planned--;
  const since = log.slice(planned >= 0 ? planned : locked);
  const asked = since.filter((e) => e.type === "asked" && e.requested !== true && (e.change === undefined || e.change === name));
  const gates = since.filter((e) => e.type === "gate" && e.change === name);
  const reviews = since.filter((e) => e.type === "review" && e.change === name);
  const answering = asked.reduce((sum, e) => sum + msOf(e), 0);
  const runs = since.filter((e) => e.type === "run");
  const fresh = runs.filter((e) => e.role !== "builder");
  const tokensOf = (list: Record<string, unknown>[]): number => list.reduce((sum, e) => sum + numOf(e.input) + numOf(e.output) + numOf(e.cacheRead) + numOf(e.cacheWrite), 0);
  const runTokens = tokensOf(fresh);
  const runCost = fresh.reduce((sum, e) => sum + numOf(e.cost), 0);
  const builderTokens = tokensOf(runs.filter((e) => e.role === "builder"));
  const caught = (readReview(cwd, name)?.findings ?? []).filter((f) => f.status === "fixed").length;
  const granted = lock.requests.filter((r) => r.status === "granted").length;
  const byReferee = lock.requests.filter((r) => r.status === "granted" && r.decidedBy === "referee").length;
  const byClassifier = lock.requests.filter((r) => r.status === "granted" && r.decidedBy === "classifier").length;
  const overhead = builderTokens > 0 && runTokens > builderTokens
    ? ` — more than the builder's own ${tokensText(builderTokens)} tokens`
    : builderTokens > 0
      ? ` (${Math.round((runTokens / builderTokens) * 100)}% on top of the builder)`
      : "";
  const parts = [
    asked.length ? `you were asked ${asked.length} time${asked.length === 1 ? "" : "s"} (${minutes(answering)} answering)` : "you were asked nothing",
    ...(planned >= 0 ? [`planning ${minutes(logTime(log[locked]) - logTime(log[planned]))}`] : []),
    `building ${minutes(nowMs - logTime(log[locked]))}${gates.length || reviews.length ? `, of which ${[gates.length ? `${gates.length} gate run${gates.length === 1 ? "" : "s"} ${minutes(gates.reduce((sum, e) => sum + msOf(e), 0))}` : "", reviews.length ? `${reviews.length} review${reviews.length === 1 ? "" : "s"} ${minutes(reviews.reduce((sum, e) => sum + msOf(e), 0))}` : ""].filter(Boolean).join(" and ")}` : ""}`,
    ...(fresh.length ? [`${fresh.length} fresh run${fresh.length === 1 ? "" : "s"} · ${tokensText(runTokens)} tokens${runCost > 0 ? ` · $${runCost.toFixed(2)}` : ""}${overhead}`] : []),
    ...(caught ? [`the review earned ${caught} confirmed-fixed finding${caught === 1 ? "" : "s"}`] : []),
    ...(lock.requests.length ? [`${lock.requests.length} request${lock.requests.length === 1 ? "" : "s"} to change a locked test (${granted} granted${byReferee ? `, ${byReferee} by the referee` : ""}${byClassifier ? `, ${byClassifier} by pb's classifier` : ""})`] : []),
  ];
  return `Cost: ${parts.join(" · ")}.`;
}

export function finalReport(cwd: string, name: string, session: string | undefined): string {
  const lock = readLock(cwd, name);
  if (!lock) return `**pb · ${name}**: its lock is missing.`;
  const gate = readGate(cwd, name);
  const review = readReview(cwd, name);
  const gateOk = !!gate.last?.ok;
  const verdict = review ? currentVerdict(review, gateOk, lock) : gateOk ? "built" : "not built";
  const open = review?.findings.filter((f) => f.status === "open") ?? [];
  const contract = open.filter((f) => lockedFileOf(f, lock));
  const questions = contract.length ? ` — ${contract.length} question${contract.length === 1 ? "" : "s"} about the contract for you` : "";
  const owed = review ? openBlocking(review.findings, lock) : [];
  const unsent = review ? owed.filter((f) => !(review.sent ?? []).includes(f.id)).length : 0;
  const built = changeRepos(cwd, lock).map(({ repo, base }) => {
    const current = snapshot(repo, "pb: report");
    const files = current ? changedFiles(repo, base, current).filter((f) => !f.startsWith(".pi/")) : [];
    return `${safeLine(repo.name === "." ? "the project" : repo.name)}: ${files.length} file${files.length === 1 ? "" : "s"} changed${files.length && files.length <= 12 ? ` (${files.map((f) => safeLine(shownPath(repo.name, f))).join(", ")})` : ""}`;
  });
  const pending = lock.requests.filter((r) => r.status === "pending");
  const lines = [
    `**pb · ${name} — ${verdict}${review?.followUp ? " (after a fix pass)" : ""}${questions}**`,
    "",
    `Built: ${built.join("; ")}.`,
    "",
    gate.last ? gateReport(gate.last) : "The gate hasn't run.",
  ];
  if (review?.followUp) lines.push("", "Fixes checked by a follow-up review and the gate.");
  if (review) lines.push("", review.findings.length ? `The review (${review.at}):` : "The review found nothing.", ...findingsReport(review.findings, review.followUp));
  // A P2 never holds the build, so pb sends it nowhere on its own: the human says which, if any, this change fixes.
  const polish = gateOk ? open.filter((f) => f.priority === "P2" && !lockedFileOf(f, lock)) : [];
  if (polish.length) {
    const ids = polish.map((f) => f.id);
    lines.push(
      "",
      `Not blocking — ${ids.length === 1 ? `P2 ${ids[0]} is` : `P2s ${ids.join(", ")} are`} yours to weigh: \`/${cmd("build")} fix ${ids.slice(0, 2).join(" and ")}\` has a fresh builder fix the ones you name, by id, and the follow-up review checks them.`,
    );
  }
  // What the human can do with a judged change, beyond the one next step: rethinking part of it is planning again.
  if (gateOk && review && review.verdict !== "NO VERDICT")
    lines.push("", `To rethink something first — a finding, or anything else about the change — \`/${cmd("plan")} <what bothers you>\` reopens its plan in a fresh session: settle it with the planner, then \`/${cmd("build")}\` there adds the decision to the brief (and any test change, with your grant) and starts the fix pass.`);
  if (unsent) lines.push("", `${unsent} open P0/P1 finding${unsent === 1 ? " was" : "s were"} not sent to the builder: \`/${cmd("build")}\` sends the next ones, ${MAX_FINDINGS_FOR_BUILDER} at most in one pass.`);
  // A revision changed the plan after the lock: the human commits a change whose brief says so, and the report too.
  const revisions = [...(readBrief(cwd, name) ?? "").matchAll(/^## Revision (\d+)\b/gm)].length;
  if (revisions) lines.push("", `The plan was revised ${revisions === 1 ? "once" : `${revisions} times`} after the lock: the brief's Revision ${revisions === 1 ? "section says" : "sections say"} what was decided.`);
  if (lock.passingAtLock.length) lines.push("", `Locked while still passing: ${lock.passingAtLock.map(safeLine).join(", ")}.`);
  const grantedAlone = (decidedBy: "referee" | "classifier", who: string): void => {
    const list = lock.requests.filter((r) => r.status === "granted" && r.decidedBy === decidedBy);
    if (list.length)
      lines.push("", `Changed without you — ${who} judged ${list.length === 1 ? "this" : "each"} a repair to how a locked test runs, not to what it checks: ${list.map((r) => `${safeLine(r.path)} (${safeLine(r.ruling ?? "")})`).join("; ")}. The diff is in the change you commit.`);
  };
  grantedAlone("referee", "pb's referee");
  grantedAlone("classifier", "pb's classifier");
  if (pending.length) lines.push("", `Lock-change requests nobody decided (no UI): ${pending.map((r) => `${safeLine(r.path)} — ${safeLine(r.reason)}`).join("; ")}. \`/${cmd("build")}\` asks again.`);
  if (gate.assumed?.length) lines.push("", `The builder assumed: ${gate.assumed.map(safeLine).join("; ")}.`);
  if (contract.length)
    lines.push("", `Your call — ${contract.length === 1 ? "this finding questions" : "these findings question"} the locked contract: ${contract.map((f) => `${f.id} (${safeLine(f.file ?? "")})`).join(", ")}. If you agree, name it — \`/${cmd("build")} propose the change ${contract[0].id} asks for\` — and the builder proposes the change to the locked file with pb_lock_change, which you decide; if not, the contract stands.`);
  const cost = costLine(cwd, name, lock);
  if (cost) lines.push("", cost);
  // The same derivation the footer and /pb:status read, so a report, a status line and the line under your
  // prompt never disagree about what to do next.
  lines.push("", `Next: ${nextStep(whereNow(cwd, session))}.`);
  return lines.join("\n");
}
