/**
 * The verdict pb gives and the report that closes a run: what was built, the gate, what the review found and
 * what became of each finding, the lock-change requests, and the next step. The verdict is pb's, never a
 * model's: no PASS over a red gate, and no verdict from a review that never reported.
 */
import { type Finding, type Lock, type ReviewState, type Verdict, lockedFileOf, readGate, readLock, readReview } from "./change.ts";
import { gateReport } from "./gate.ts";
import { safeLine } from "./markdown.ts";
import { changeRepos, cmd } from "./session.ts";
import { renderTestCommand } from "./test-spec.ts";
import { changedFiles, shownPath, snapshot } from "./workspace.ts";

const blockingOpen = (f: Finding) =>
  (f.status === "open" || f.status === "left") && (f.kind === "gap" ? f.probeOutcome === "confirmed" : f.priority !== "P2");

/**
 * A finding about the locked contract itself (`lockedFileOf`) never blocks: the build met the contract the human
 * agreed, and whether that contract should change is the human's question, listed beside the verdict.
 */
export function verdictOf(o: { reported: boolean; gateOk: boolean; findings: Finding[]; lock: Lock | undefined }): Verdict {
  if (!o.reported) return "NO VERDICT";
  if (!o.gateOk) return "UNVERIFIED";
  return o.findings.some((f) => blockingOpen(f) && !(o.lock && lockedFileOf(f, o.lock))) ? "CHANGES NEEDED" : "PASS";
}

const STATUS_TEXT: Record<Finding["status"], (f: Finding) => string> = {
  open: (f) => (f.kind === "gap" ? `open — confirmed: ${f.probeDetail ?? "the probe survived"}` : "open"),
  fixed: (f) => (f.proof ? `fixed — proven by \`${renderTestCommand(f.proof)?.command ?? "a test command"}\`` : `fixed — ${f.reason ?? "no proof recorded"}`),
  untested: (f) => `closed — ${f.reason ?? "no reason given"}`,
  disproved: (f) => `dropped — ${f.probeDetail ?? "a test caught the probe"}`,
  lead: (f) => `unconfirmed lead${f.probeDetail ? ` — ${f.probeDetail}` : ""}`,
  unprobed: () => "not probed (over maxProbes)",
  left: () => "left open — the fix round ran out of attempts",
};

export function findingsReport(findings: Finding[]): string[] {
  return findings.map((f) => `${f.id}. [${f.priority} ${f.kind}]${f.file ? ` ${safeLine(f.file)}${f.line ? `:${f.line}` : ""}` : ""} ${safeLine(f.title)} — ${safeLine(STATUS_TEXT[f.status](f))}`);
}

/** The verdict now: a fix round that closed every P0/P1 turns CHANGES NEEDED into PASS, with no second review. */
export function currentVerdict(review: ReviewState, gateOk: boolean, lock: Lock | undefined): Verdict {
  // A review done against a red gate was never verified: a later green gate doesn't make its old findings new.
  if (review.verdict === "NO VERDICT" || review.verdict === "UNVERIFIED") return review.verdict;
  return verdictOf({ reported: true, gateOk, findings: review.findings, lock });
}

export function finalReport(cwd: string, name: string): string {
  const lock = readLock(cwd, name);
  if (!lock) return `**pb · ${name}**: its lock is missing.`;
  const gate = readGate(cwd, name);
  const review = readReview(cwd, name);
  const gateOk = !!gate.last?.ok;
  const verdict = review ? currentVerdict(review, gateOk, lock) : gateOk ? "built" : "not built";
  const open = review?.findings.filter((f) => f.status === "open" || f.status === "left" || f.status === "lead") ?? [];
  const contract = open.filter((f) => lockedFileOf(f, lock));
  const questions = contract.length ? ` — ${contract.length} question${contract.length === 1 ? "" : "s"} about the contract for you` : "";
  const built = changeRepos(cwd, lock).map(({ repo, base }) => {
    const current = snapshot(repo, "pb: report");
    const files = current ? changedFiles(repo, base, current).filter((f) => !f.startsWith(".pi/")) : [];
    return `${safeLine(repo.name === "." ? "the project" : repo.name)}: ${files.length} file${files.length === 1 ? "" : "s"} changed${files.length && files.length <= 12 ? ` (${files.map((f) => safeLine(shownPath(repo.name, f))).join(", ")})` : ""}`;
  });
  const pending = lock.requests.filter((r) => r.status === "pending");
  const lines = [
    `**pb · ${name} — ${verdict}${review?.fixRound?.status === "done" ? " (after the fix round)" : ""}${questions}**`,
    "",
    `Built: ${built.join("; ")}.`,
    "",
    gate.last ? gateReport(gate.last) : "The gate hasn't run.",
  ];
  if (review) lines.push("", review.findings.length ? `The review (${review.at}):` : "The review found nothing.", ...findingsReport(review.findings));
  if (lock.passingAtLock.length) lines.push("", `Locked while still passing: ${lock.passingAtLock.map(safeLine).join(", ")}.`);
  if (pending.length) lines.push("", `Lock-change requests nobody decided (no UI): ${pending.map((r) => `${safeLine(r.path)} — ${safeLine(r.reason)}`).join("; ")}. \`/${cmd("build")}\` asks again.`);
  if (gate.assumed?.length) lines.push("", `The builder assumed: ${gate.assumed.map(safeLine).join("; ")}.`);
  if (contract.length)
    lines.push("", `Your call — ${contract.length === 1 ? "this finding questions" : "these findings question"} the locked contract: ${contract.map((f) => `${f.id} (${safeLine(f.file ?? "")})`).join(", ")}. If you agree, \`/${cmd("fix")} ${contract.map((f) => f.id).join(" ")}\` has the builder propose the change to the locked file, and you decide it; if not, the contract stands.`);
  const next = !gateOk ? `\`/${cmd("build")}\` to go on` : open.length ? `\`/${cmd("fix")} ${open.map((f) => f.id).join(" ")}\` for what's open, or \`/${cmd("commit")}\`` : `\`/${cmd("commit")}\``;
  lines.push("", `Next: ${next}.`);
  return lines.join("\n");
}
