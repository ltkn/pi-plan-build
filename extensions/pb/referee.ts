/**
 * The referee: a fresh, read-only run that rules on the pending lock-change requests, so a repair to how a locked
 * test runs doesn't stop the human. It sees the brief, each request's diff and pb's case/assertion counts — never
 * the builder's conversation, and the locked test whole only if it goes to read it — and rules each "repair" (only how the test runs changes; every check stays, with the same expected
 * outcome) or "contract". Only a repair is granted without the human; a contract change, a silence, or a change that
 * mechanically removes a case or an assertion goes to the human. For a contract change it also writes the human's
 * question — the decision in one sentence and what each answer does — so the human decides rather than reads.
 * Every grant is named in the change's final report.
 */
import * as fs from "node:fs";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { TEXT_LIMITS } from "./change.ts";
import { countAssertions, countTestCases, hasSkippedCase } from "./diff-checks.ts";
import { safeLine } from "./markdown.ts";
import { REFEREE_PROMPT, REFEREE_SYSTEM, refereeBrief, refereeFinalTurn } from "./prompts.ts";
import { REFEREE_TOOL } from "./review-tools.ts";
import { recordFreshRun, runFresh } from "./runner.ts";
import { textDiff } from "./workspace.ts";

const REVIEW_TOOLS = fileURLToPath(new URL("./review-tools.ts", import.meta.url));
/** Enough to read the code a diff touches when it can't be judged alone; the ruling itself is one call. */
const REFEREE_STEPS = 10;
/** Each further request may need its own look at the code, up to a bound. */
const REFEREE_STEPS_PER_EXTRA = 4;
const REFEREE_MAX_STEPS = 30;
const REFEREE_GRACE = 2;
const REFEREE_IDLE_MS = 10 * 60 * 1000;

/**
 * What no referee may grant, read from the text alone: a proposal with fewer test cases or assertions than the locked
 * test, or one that skips a case the locked test ran. A ruling can only ever add to this, never overrule it.
 */
export function mechanicallyWeakens(locked: string, proposed: string): string | undefined {
  if (countTestCases(proposed) < countTestCases(locked)) return "it drops a test case";
  if (countAssertions(proposed) < countAssertions(locked)) return "it removes an assertion";
  if (hasSkippedCase(proposed) && !hasSkippedCase(locked)) return "it skips a case";
  return undefined;
}

/** One request the referee is asked about. */
export interface RefereeCase {
  id: number;
  path: string;
  locked: string;
  proposed: string;
  reason: string;
}

export interface Ruling {
  repair: boolean;
  why: string;
}

/** A contract decision put to the human, in the referee's words: one answer decides every request it names. */
export interface Question {
  requests: number[];
  question: string;
  grant: string;
  refuse: string;
}

export interface Rulings {
  rulings: Map<number, Ruling>;
  questions: Question[];
}

/**
 * The referee's rulings on every pending request, in one run: it sees them side by side, so requests with one cause
 * become one question. A request it never ruled on is absent, and a silence is never a grant. A question may name
 * only requests it ruled contract, each in one question at most; whatever it leaves unasked, pb asks in its own words.
 */
export async function runReferee(o: {
  pi: ExtensionAPI;
  cwd: string;
  model?: string;
  thinking?: string;
  brief: string;
  cases: RefereeCase[];
  sessionDir: string;
  signal?: AbortSignal;
}): Promise<Rulings> {
  fs.mkdirSync(o.sessionDir, { recursive: true });
  const run = await runFresh({
    cwd: o.cwd,
    role: "referee",
    systemPrompt: REFEREE_SYSTEM,
    brief: refereeBrief({
      brief: o.brief,
      requests: o.cases.map((c) => ({
        id: c.id,
        path: c.path,
        counts: `${countTestCases(c.locked)} → ${countTestCases(c.proposed)} cases, ${countAssertions(c.locked)} → ${countAssertions(c.proposed)} assertions`,
        diff: textDiff(c.locked, c.proposed),
        reason: c.reason,
      })),
    }),
    prompt: REFEREE_PROMPT,
    tools: ["read", "grep", "find", "ls", REFEREE_TOOL],
    extensions: [REVIEW_TOOLS],
    model: o.model,
    thinking: o.thinking,
    signal: o.signal,
    maxToolCalls: Math.min(REFEREE_STEPS + REFEREE_STEPS_PER_EXTRA * (o.cases.length - 1), REFEREE_MAX_STEPS),
    finalTurn: { message: refereeFinalTurn, grace: REFEREE_GRACE },
    idleMs: REFEREE_IDLE_MS,
    sessionDir: o.sessionDir,
    onActivity: () => {},
  });
  recordFreshRun(o.pi, o.cwd, "referee", run);
  const call = [...run.toolCalls].reverse().find((c) => c.name === REFEREE_TOOL);
  return readRulings(call?.arguments, new Set(o.cases.map((c) => c.id)));
}

const isRecord = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null && !Array.isArray(x);

/** The referee's report, read as hostile input: only the requests it was asked about, the first word on each. */
export function readRulings(args: unknown, asked: Set<number>): Rulings {
  const rulings = new Map<number, Ruling>();
  const questions: Question[] = [];
  if (!isRecord(args)) return { rulings, questions };
  for (const r of Array.isArray(args.rulings) ? args.rulings : []) {
    if (!isRecord(r) || typeof r.request !== "number" || !asked.has(r.request) || rulings.has(r.request)) continue;
    if ((r.ruling !== "repair" && r.ruling !== "contract") || typeof r.why !== "string") continue;
    rulings.set(r.request, { repair: r.ruling === "repair", why: safeLine(r.why).slice(0, TEXT_LIMITS.refereeWhy) || "no reason given" });
  }
  const placed = new Set<number>();
  for (const q of Array.isArray(args.questions) ? args.questions : []) {
    if (!isRecord(q) || !Array.isArray(q.requests) || typeof q.question !== "string" || typeof q.grant !== "string" || typeof q.refuse !== "string") continue;
    const requests = [...new Set(q.requests)].filter((id): id is number => typeof id === "number" && rulings.get(id)?.repair === false && !placed.has(id));
    const question = safeLine(q.question).slice(0, TEXT_LIMITS.refereeQuestion);
    const grant = safeLine(q.grant).slice(0, TEXT_LIMITS.refereeOutcome);
    const refuse = safeLine(q.refuse).slice(0, TEXT_LIMITS.refereeOutcome);
    if (!requests.length || !question || !grant || !refuse) continue;
    for (const id of requests) placed.add(id);
    questions.push({ requests, question, grant, refuse });
  }
  return { rulings, questions };
}
