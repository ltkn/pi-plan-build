/**
 * The review: a fresh, read-only pass by a background `pi` (read, grep, find, ls and its report tool, no
 * shell), judged against the brief, the locked tests and the gate. The verdict is pb's.
 *
 * Both reviews a change can be owed run through `runReviewer`: the full one, which looks for what the tests
 * don't show, and the follow-up one, which decides whether a fix pass fixed what it was told to and reports
 * only what the fixes themselves broke. `/pb:review` runs the full pass on demand and records it — fixing is
 * the builder's job, so it tells the human to run `/pb:build`; `pb_done` runs whichever pass the change is owed.
 *
 * Without an active change `/pb:review` reviews the uncommitted change of the project and the repositories
 * beside it, against the intent given (or inferred), and records nothing.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { type Finding, type FollowUpResult, type ReviewState, STATE_DIR, TEXT_LIMITS, appendLog, buildAuthority, changeDir, humanAuthority, now, readActive, readGate, readReview, writeGate, writeReview } from "./change.ts";
import { type Config, readConfig } from "./config.ts";
import { progressOrWhere } from "./footer.ts";
import { type GateRepo, type GateResult, gateJudgesTree, gateReport, runGate } from "./gate.ts";
import { safeLine, scrubSecrets } from "./markdown.ts";
import { pointersIn } from "./pointers.ts";
import { FOLLOW_UP_SYSTEM, REVIEW_PROMPT, REVIEWER_SYSTEM, followUpBrief, reviewBrief, reviewFinalTurn } from "./prompts.ts";
import { finalReport, findingsReport, openBlocking, silenceOf, verdictOf } from "./report.ts";
import { FOLLOW_UP_TOOL, MAX_FINDINGS, REPORT_TOOL, reportTool } from "./review-tools.ts";
import { recordFreshRun, runFresh } from "./runner.ts";
import { activeChange, changeRepos, cmd, post, sessionOf, workspaceSiblings } from "./session.ts";
import { isLockfile } from "./manifest.ts";
import { changedFiles, commitTree, diffText, head, projectRepo, projectStandardsExcerpt, shownPath, snapshot, treeId } from "./workspace.ts";

/** The diff budget one review brief may spend, shared out per file when the change is larger (see `assembleDiff`). */
const REVIEW_DIFF_CHARS = 150_000;
const REVIEW_IDLE_MS = 15 * 60 * 1000;
/** Tool calls allowed after the steering turn, enough to report and nothing else. */
const REVIEW_FINAL_GRACE = 3;
/** The smallest budget either review is given, however small its subject: below this a pass cannot look anywhere. */
const FOLLOW_UP_MIN_STEPS = 20;
const FULL_MIN_STEPS = 30;
const RANK = { P0: 0, P1: 1, P2: 2 } as const;

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const str = (v: unknown, limit: number) => (typeof v === "string" && v.trim() ? scrubSecrets(safeLine(v)).slice(0, limit) : undefined);

/** One entry of the reviewer's findings list, or nothing when it isn't a finding. Text is sanitized, never guessed at. */
function findingEntry(f: unknown): Finding | undefined {
  if (!isRecord(f)) return undefined;
  const priority = f.priority === "P0" || f.priority === "P1" || f.priority === "P2" ? f.priority : undefined;
  const kind = f.kind === "bug" || f.kind === "gap" ? f.kind : undefined;
  const title = str(f.title, TEXT_LIMITS.findingTitle);
  const detail = str(f.detail, TEXT_LIMITS.findingDetail);
  if (!priority || !kind || !title || !detail) return undefined;
  return {
    id: 0,
    priority,
    kind,
    ...(str(f.file, TEXT_LIMITS.findingFile) ? { file: str(f.file, TEXT_LIMITS.findingFile) } : {}),
    ...(typeof f.line === "number" && Number.isInteger(f.line) && f.line > 0 ? { line: f.line } : {}),
    title,
    detail,
    status: "open",
  };
}

/**
 * The reviewer's findings list, numbered most severe first. Every entry has to read: one that doesn't decode makes
 * the whole report unreadable, because the entry pb would have dropped might be the P0 the reviewer spelled
 * wrongly — a report that half-parses is not a report that found less. Past `MAX_FINDINGS` the list is out of scope
 * for the report, which bounds a run's work; it is not a parse rule.
 */
const findingsOf = (v: unknown): Finding[] | undefined => {
  if (!Array.isArray(v)) return undefined;
  const entries = v.slice(0, MAX_FINDINGS).map(findingEntry);
  if (entries.some((f) => !f)) return undefined;
  return entries
    .filter((f): f is Finding => !!f)
    .sort((a, b) => RANK[a.priority] - RANK[b.priority])
    .map((f, i) => ({ ...f, id: i + 1 }));
};

/** The reviewer's report_findings call: every entry has to read, or there is no report to read. */
export function parseFindings(raw: unknown): Finding[] | undefined {
  return isRecord(raw) ? findingsOf(raw.findings) : undefined;
}

/** One entry of the follow-up's results list: whether one finding id is fixed, and the reviewer's reason. */
function resultEntry(r: unknown): FollowUpResult | undefined {
  if (!isRecord(r) || !Number.isInteger(r.id) || (r.id as number) < 1 || typeof r.fixed !== "boolean") return undefined;
  return { id: r.id as number, fixed: r.fixed, why: str(r.why, TEXT_LIMITS.followUpWhy) ?? "the reviewer gave no reason" };
}

/** The full review's report. `reported` hinges on this: a call whose `findings` isn't a list is no report, not an empty one. */
function parseReport(raw: unknown): { results: FollowUpResult[]; findings: Finding[] } | undefined {
  const findings = parseFindings(raw);
  return findings ? { results: [], findings } : undefined;
}

/**
 * The follow-up reviewer's report: one verdict per finding id, plus new findings. Every entry has to read, as in a
 * full report — a half-parsed list of answers would let a verdict pb never got stand as one. A duplicate id is
 * taken once (first answer wins), and an id it was never given is kept here and dropped at the merge, which is
 * where the "only what it was sent" rule lives.
 */
export function parseFollowUp(raw: unknown): { results: FollowUpResult[]; findings: Finding[] } | undefined {
  if (!isRecord(raw) || !Array.isArray(raw.results) || !Array.isArray(raw.findings)) return undefined;
  const findings = findingsOf(raw.findings);
  if (!findings) return undefined;
  const entries = raw.results.slice(0, MAX_FINDINGS).map(resultEntry);
  if (entries.some((r) => !r)) return undefined;
  const results: FollowUpResult[] = [];
  for (const r of entries.filter((r): r is FollowUpResult => !!r)) if (!results.some((x) => x.id === r.id)) results.push(r);
  return { results, findings };
}

/**
 * The follow-up review's report, merged into the findings. Only the ids the builder was actually sent can
 * change: a name for anything else (another finding, a number that doesn't exist, a finding it never
 * received) is dropped, an id it doesn't mention stays open, and what it reports new joins the list.
 */
export function mergeFollowUp(prior: Finding[], handed: Finding[], run: { findings: Finding[]; results: FollowUpResult[] }): { findings: Finding[]; results: FollowUpResult[] } {
  const asked = new Set(handed.map((f) => f.id));
  const results = run.results.filter((r) => asked.has(r.id));
  const byId = new Map(results.map((r) => [r.id, r]));
  const merged = prior.map((f) => {
    const r = byId.get(f.id);
    return r ? { ...f, status: r.fixed ? ("fixed" as const) : ("open" as const) } : f;
  });
  const last = merged.reduce((max, f) => Math.max(max, f.id), 0);
  return { findings: [...merged, ...run.findings.map((f, i) => ({ ...f, id: last + i + 1 }))], results };
}

export interface ReviewerRun {
  /** the reviewer made its report call */
  reported: boolean;
  findings: Finding[];
  results: FollowUpResult[];
  /** why there is no report, in the human's words; "" when there is one */
  missing: string;
  /** the caller stopped it: pb records nothing, because the human took control */
  aborted: boolean;
  ms: number;
  outputTokens: number;
}

export interface ReviewInput {
  pi: ExtensionAPI;
  cwd: string;
  config: Config;
  model?: string;
  thinking?: string;
  /** the change's title ("" for an uncommitted change, whose heading is its own) */
  title: string;
  /** what to judge against: the brief, or the intent the human typed */
  brief: string;
  lockedTests: string[];
  /** the gate as the reviewer reads it */
  gate: string;
  repos: GateRepo[];
  /** the tree the gate judged: the review reads those bytes, not whatever the tree becomes afterwards */
  snapshots: Record<string, string>;
  /** the follow-up pass: the findings it is checking, and the tree the last review judged */
  check?: { findings: Finding[]; from: Record<string, string> };
  notCommitted?: boolean;
  sessionDir: string;
  signal?: AbortSignal;
  onActivity: (line: string, step?: { step: number; max?: number }) => void;
}

/** One changed file's diff section, as shown in the brief: its shown path and its diff text. */
export interface DiffSection {
  file: string;
  text: string;
}

/** The path a diff section is for, from its `diff --git a/<p> b/<p>` header (renames off, so a/ and b/ name one path). */
function sectionFile(header: string, repoName: string): string {
  const rest = header.slice("diff --git a/".length);
  for (let at = rest.indexOf(" b/"); at >= 0; at = rest.indexOf(" b/", at + 1)) {
    const path = rest.slice(at + 3);
    if (rest.slice(0, at) === path) return repoName === "." ? path : `${repoName}/${path}`;
  }
  return repoName === "." ? rest : `${repoName}/${rest}`;
}

/**
 * A lockfile's diff as the reviewer reads it: its shape, not its thousands of version lines. What changed
 * about the dependencies is the gate's hygiene notes, which the brief carries; the file itself is one read
 * away when a specific dependency matters, and its lines would otherwise spend the diff budget real code needs.
 */
function lockfileSection(file: string, text: string): DiffSection {
  const additions = text.split("\n").filter((l) => l.startsWith("+") && !l.startsWith("+++")).length;
  const deletions = text.split("\n").filter((l) => l.startsWith("-") && !l.startsWith("---")).length;
  return { file, text: `# ${file}: lockfile — ${additions} additions, ${deletions} deletions (dependency changes are in the gate report; read the file for a specific dependency)\n` };
}

/** Each changed file's diff to the tree under review, from its base or from where `since` says to start. One context line a side: the reviewer reads wider around a hunk it needs, instead of every hunk carrying three lines it doesn't. */
function diffSections(repos: GateRepo[], snapshots: Record<string, string>, since?: Record<string, string>): DiffSection[] {
  return repos.flatMap(({ repo, base }) => {
    const current = snapshots[repo.name] ?? snapshot(repo, "pb: review");
    if (!current) return [];
    const from = since?.[repo.name] ?? base;
    const diff = diffText(repo, from, current, { unified: 1 });
    if (!diff.trim()) return [];
    const sections = diff
      .split(/(?=^diff --git )/m)
      .filter((s) => s.trim())
      .map((text) => {
        const section = { file: sectionFile(text.slice(0, text.indexOf("\n")), repo.name), text: text.endsWith("\n") ? text : `${text}\n` };
        return isLockfile(section.file) ? lockfileSection(section.file, section.text) : section;
      });
    // A sibling repository's files are named by repo in their shown path; the header says which tree they are in.
    if (repo.name !== "." && sections.length) sections[0] = { ...sections[0], text: `# repository ${repo.name}\n${sections[0].text}` };
    return sections;
  });
}

/**
 * Sections joined within `budget`: under it, verbatim — the common case, byte for byte what the head-only cut
 * used to send. Over it, every file keeps a share (small files whole, the remainder water-filled over the
 * large ones) and the cut files are named, so a truncated file is read in full instead of silently unseen.
 */
export function assembleDiff(sections: readonly DiffSection[], budget: number): { text: string; truncated: string[] } {
  const total = sections.reduce((n, s) => n + s.text.length, 0);
  if (total <= budget) return { text: sections.map((s) => s.text).join(""), truncated: [] };
  const caps = sections.map(() => 0);
  const open = new Set(sections.map((_, i) => i));
  let remaining = budget;
  while (open.size) {
    const share = Math.floor(remaining / open.size);
    let settled = false;
    for (const i of [...open]) {
      if (sections[i].text.length <= share) {
        caps[i] = sections[i].text.length;
        remaining -= caps[i];
        open.delete(i);
        settled = true;
      }
    }
    if (!settled) {
      for (const i of open) caps[i] = share;
      break;
    }
  }
  const truncated: string[] = [];
  const text = sections
    .map((s, i) => {
      if (s.text.length <= caps[i]) return s.text;
      truncated.push(s.file);
      return `${s.text.slice(0, caps[i])}\n…[${s.text.length - caps[i]} more characters in this file]\n`;
    })
    .join("");
  return { text, truncated };
}

/** What a review that ran while the tree drifted away from the gate's snapshots leaves: no verdict for bytes it never judged. */
export const REVIEW_DRIFT_MISSING = "the tree changed while the reviewer was working, so pb recorded no verdict for the tree the gate judged";

const missingReport = (run: { error?: string; stoppedBy?: string }): string =>
  `The reviewer never reported${run.error ? ` (${safeLine(run.error).slice(0, 300)})` : run.stoppedBy ? ` (it was stopped: ${run.stoppedBy === "idle" ? "no sign of life" : run.stoppedBy === "steps" ? "out of steps" : "out of time"})` : ""}, so there is no verdict.`;

/**
 * One review's step budget, scaled to its subject and capped at the configured bound: a follow-up earns its
 * steps per finding it must verdict (inspect the fix, then a caller), a full review per file it must read,
 * with more for each file whose diff was cut and must be read whole. A flat budget either starves a large
 * subject into a silence or pays a small one to wander.
 */
export function reviewStepBudget(o: { followUp: boolean; findings: number; files: number; truncated: number; maxSteps: number }): number {
  const scaled = o.followUp ? Math.max(FOLLOW_UP_MIN_STEPS, 3 * o.findings + 6) : Math.max(FULL_MIN_STEPS, 20 + 2 * o.files + 6 * o.truncated);
  return Math.min(o.maxSteps, scaled);
}

/**
 * One reviewer run, in the mode the change is owed. It cannot write anything: read tools only, its budget in
 * its brief and enforced by pb, and one steering turn when the budget is spent — a run that reports nothing
 * would leave no verdict.
 */
export async function runReviewer(o: ReviewInput): Promise<ReviewerRun> {
  const followUp = !!o.check;
  const tool = followUp ? FOLLOW_UP_TOOL : REPORT_TOOL;
  const subjectSections = diffSections(o.repos, o.snapshots, o.check?.from);
  const subject = assembleDiff(subjectSections, REVIEW_DIFF_CHARS);
  const steps = reviewStepBudget({
    followUp,
    findings: o.check?.findings.length ?? 0,
    files: subjectSections.filter((s) => !isLockfile(s.file)).length,
    truncated: subject.truncated.length,
    maxSteps: o.config.maxReviewSteps,
  });
  // The whole change as a file list, not a second diff: the fixes are the subject, and the reviewer reads any
  // other file it needs rather than re-reading hunks the fix diff already shows. Name-only, never built whole.
  const wholeChangeFiles = followUp
    ? o.repos.flatMap(({ repo, base }) => {
        const current = o.snapshots[repo.name] ?? snapshot(repo, "pb: review");
        return current ? changedFiles(repo, base, current).map((f) => shownPath(repo.name, f)) : [];
      })
    : [];
  const pointers = pointersIn(o.cwd, [o.brief, ...o.lockedTests, ...(o.check?.findings ?? []).flatMap((f) => [f.file ?? "", f.title, f.detail])]);
  const brief = followUp
    ? followUpBrief({
        title: o.title,
        brief: o.brief,
        findings: o.check!.findings,
        gate: o.gate,
        fixDiff: subject.text,
        changedFiles: wholeChangeFiles,
        ...(subject.truncated.length ? { truncated: subject.truncated } : {}),
        steps,
        pointers,
      })
    : reviewBrief({
        title: o.title,
        brief: o.brief,
        lockedTests: o.lockedTests,
        gate: o.gate,
        diff: subject.text,
        ...(subject.truncated.length ? { truncated: subject.truncated } : {}),
        ...(o.notCommitted ? { notCommitted: true } : {}),
        steps,
        pointers,
      });
  const extra = o.config.extra.review ? `\n\nAlso, from your pb config:\n${o.config.extra.review}` : "";
  // The full review judges against the project's standards, so it is handed the whole section rather than
  // spending its first step reading the file that holds it among everything else. A follow-up checks named
  // findings against the brief, and needs no excerpt.
  const standards = followUp ? "" : projectStandardsExcerpt(o.cwd);
  fs.mkdirSync(o.sessionDir, { recursive: true });
  const run = await runFresh({
    cwd: o.cwd,
    role: "reviewer",
    systemPrompt: `${followUp ? FOLLOW_UP_SYSTEM : REVIEWER_SYSTEM}${standards ? `\n\n${standards}` : ""}${extra}`,
    brief,
    prompt: REVIEW_PROMPT,
    tools: ["read", "grep", "find", "ls", tool],
    transport: "sdk",
    customTools: reportTool(tool),
    model: o.model,
    thinking: o.thinking,
    signal: o.signal,
    // A budget of steps, not of tokens: a reviewer that spends it reading still gets one turn to report.
    maxToolCalls: steps,
    finalTurn: { message: reviewFinalTurn(tool), grace: REVIEW_FINAL_GRACE },
    idleMs: REVIEW_IDLE_MS,
    sessionDir: o.sessionDir,
    onActivity: (line, _call, step) => o.onActivity(line, step),
  });
  recordFreshRun(o.pi, o.cwd, "reviewer", run);
  const call = [...run.toolCalls].reverse().find((c) => c.name === tool);
  const parsed = call ? (followUp ? parseFollowUp(call.arguments) : parseReport(call.arguments)) : undefined;
  return {
    reported: !!parsed,
    findings: parsed?.findings ?? [],
    results: parsed?.results ?? [],
    missing: parsed ? "" : missingReport(run),
    aborted: run.aborted,
    ms: run.ms,
    outputTokens: run.tokens.output,
  };
}

/** The uncommitted change of the project and the repositories beside it, each from its HEAD. */
function uncommittedRepos(cwd: string): GateRepo[] {
  return [projectRepo(cwd), ...workspaceSiblings(cwd)].flatMap((repo) => {
    const base = head(repo);
    if (!base) return [];
    const tree = treeId(repo);
    return tree && tree !== commitTree(repo, base) ? [{ repo, base }] : [];
  });
}

export function registerReview(pi: ExtensionAPI) {
  pi.registerCommand(cmd("review"), {
    description: "Adversarial review of the active change (or of any uncommitted change, against the intent you give): gate first, then one fresh read-only pass recorded as the change's review.",
    handler: async (args, ctx) => {
      if (!ctx.isIdle()) return ctx.ui.notify("Pi is busy: wait for the current turn to finish.", "warning");
      const { config } = readConfig(ctx.cwd);
      const change = activeChange(ctx.cwd);
      const session = sessionOf(ctx);
      const status = progressOrWhere(ctx);
      let repos: GateRepo[];
      let gate: GateResult;
      if (change) {
        repos = changeRepos(ctx.cwd, change.lock);
        const last = readGate(ctx.cwd, change.name).last;
        // The gate that just went green judged this very tree: reuse it rather than run the suite again.
        if (last && gateJudgesTree(repos, last)) gate = last;
        else {
          gate = await runGate({ cwd: ctx.cwd, config, repos, lock: change.lock, brief: change.brief, format: false, signal: ctx.signal, onProgress: (t) => status(`gate · ${t}`) });
          // Minted after the gate ran: a capability from before it must not outlive the owner it came from.
          writeGate(ctx.cwd, change.name, { ...readGate(ctx.cwd, change.name), last: gate }, buildAuthority(readActive(ctx.cwd), session));
        }
      } else {
        repos = uncommittedRepos(ctx.cwd);
        if (!repos.length) return ctx.ui.notify(`Nothing to review: no uncommitted change here or beside it. /${cmd("plan")} <what> starts a change.`, "info");
        gate = await runGate({ cwd: ctx.cwd, config, repos, format: false, signal: ctx.signal, onProgress: (t) => status(`gate · ${t}`) });
      }

      status("review running");
      const rawRun = await runReviewer({
        pi,
        cwd: ctx.cwd,
        config,
        model: config.reviewer.model ?? (ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined),
        thinking: config.reviewer.thinking ?? pi.getThinkingLevel(),
        title: change?.lock.title ?? "",
        brief: change ? change.brief : args,
        lockedTests: change ? [...change.lock.tests.map((t) => t.path), ...change.lock.passingAtLock.map((p) => `(locked while still passing: ${p})`)] : [],
        gate: gateReport(gate),
        repos,
        snapshots: gate.snapshots,
        ...(change ? {} : { notCommitted: true }),
        sessionDir: change ? path.join(changeDir(ctx.cwd, change.name), "sessions") : path.join(ctx.cwd, STATE_DIR, "reviews"),
        signal: ctx.signal,
        onActivity: (line, step) => status(`review · ${line}${step ? ` · step ${step.step}${step.max ? `/${step.max}` : ""}` : ""}`),
      });
      status();
      // A green gate's verdict is recorded against the tree it judged: if the tree drifted while the reviewer
      // worked (its diff was that tree; its reads were whatever the tree became), the pass is a silence, not a
      // judgement of either.
      const run = gate.ok && !gateJudgesTree(repos, gate) ? { ...rawRun, reported: false, findings: [], results: [], missing: REVIEW_DRIFT_MISSING } : rawRun;
      appendLog(ctx.cwd, { type: "review", change: change?.name, mode: "full", reported: run.reported, findings: run.findings.length, ms: run.ms, outputTokens: run.outputTokens });
      if (rawRun.aborted) return ctx.ui.notify("The review was stopped before it reported: pb recorded nothing.", "warning");

      if (!change) {
        const verdict = verdictOf({ reported: run.reported, gateOk: gate.ok, findings: run.findings, lock: undefined });
        post(pi, [`**pb · review of the uncommitted change — ${verdict}**`, ...(run.missing ? ["", run.missing] : []), "", gateReport(gate), ...(run.findings.length ? ["", ...findingsReport(run.findings)] : []), "", `Next: fix what matters with Pi, then \`/${cmd("review")}\` again, or \`/${cmd("commit")}\`.`].join("\n"));
        return;
      }

      // What a silence leaves is the same rule `pb_done` follows: the review that judged stays, findings and
      // hand-off and all, and only its verdict says a pass came and said nothing.
      const state: ReviewState = run.reported
        ? {
            at: now(),
            verdict: verdictOf({ reported: true, gateOk: gate.ok, findings: run.findings, lock: change.lock }),
            gateOk: gate.ok,
            reviewedSnapshots: gate.snapshots,
            findings: run.findings,
          }
        : silenceOf(readReview(ctx.cwd, change.name), gate.ok, now());
      try {
        // A review the human asked for is recorded with the human's own authority, minted after the run: the
        // build's owner may have changed while the reviewer worked, and a full review is not the build's to write.
        writeReview(ctx.cwd, change.name, state, humanAuthority(session));
      } catch (e) {
        return ctx.ui.notify(`pb could not record the review: ${String((e as Error).message).slice(0, 200)}`, "error");
      }
      // What the builder would be sent next, by the same rule the report and a resumed build read: a finding about
      // the locked contract is the human's question, not a task.
      const open = openBlocking(state.findings, change.lock).length;
      post(pi, [finalReport(ctx.cwd, change.name, session), ...(run.missing ? ["", run.missing] : []), "", open ? `Nothing is fixed by this command: \`/${cmd("build")}\` sends the ${open} open finding${open === 1 ? "" : "s"} to the builder, with your own direction after it.` : "Nothing is open, so there is nothing for the builder to fix."].join("\n"));
    },
  });
}
