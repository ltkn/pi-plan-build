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
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { TEXT_LIMITS } from "./change.ts";
import { countAssertions, countTestCases, hasSkippedCase } from "./diff-checks.ts";
import { safeLine } from "./markdown.ts";
import { pointersIn } from "./pointers.ts";
import { REFEREE_PROMPT, REFEREE_SYSTEM, refereeBrief, refereeFinalTurn } from "./prompts.ts";
import { REFEREE_TOOL, reportTool } from "./review-tools.ts";
import { recordFreshRun, runFresh } from "./runner.ts";
import { textDiff } from "./workspace.ts";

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
  /** Who ruled: the referee run, or pb's classifier fast path (below). */
  by?: "referee" | "classifier";
}

/** The slice of Pi's model registry the classifier fast path uses (`ctx.modelRegistry` in a build session). */
export interface ClassifierRegistry {
  getAvailableOfType(type: "classifier"): Promise<readonly { provider: string; id: string }[]>;
  classify(model: { provider: string; id: string }, context: { state: Record<string, unknown>; questions: Record<string, unknown> }): Promise<{ stopReason?: string; answers?: Record<string, unknown> }>;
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
 * How sure the classifier must be to grant without the referee: a false "repair" grants a contract
 * change nobody chose, so the bar is high — and a miss costs only the referee run that would have run.
 */
const REPAIR_CLASSIFIER_THRESHOLD = 0.9;

/**
 * Every request classified a repair, in one classifier call, or undefined: no classifier model with
 * credentials, an error result, or any doubt. All-or-nothing by design — a mixed set goes to the
 * referee whole, which sees the requests side by side. The brief and each diff are capped: the question
 * is narrow, and what doesn't fit doesn't get the fast path.
 */
async function classifiedRepairs(registry: ClassifierRegistry, brief: string, cases: RefereeCase[]): Promise<Rulings | undefined> {
  const model = (await registry.getAvailableOfType("classifier"))[0];
  if (!model) return undefined;
  const result = await registry.classify(model, {
    state: {
      brief: brief.slice(0, 4000),
      requests: cases.map((c) => ({ path: c.path, reason: c.reason, diff: textDiff(c.locked, c.proposed).slice(0, 8000) })),
    },
    questions: {
      allRepairs: {
        type: "bool",
        instructions:
          "True only when EVERY requested change changes only how a locked test runs (a path, an import, a class path or build flag, how a process is started or a fixture is set up, a harness bug that stopped it running) and every behaviour the locked test checked is still checked, against the same expected outcome. False if any request changes an expected value or message, removes or loosens an assertion, drops or skips a case, or requires a new behaviour.",
        criteria: {
          true: "every request changes only how its test runs; every check and expected outcome stays",
          false: "at least one request changes what is checked, or the outcome it expects",
        },
      },
    },
  });
  if (result.stopReason !== "stop") return undefined;
  const probability = (result.answers?.allRepairs as { probability?: unknown } | undefined)?.probability;
  if (typeof probability !== "number" || probability < REPAIR_CLASSIFIER_THRESHOLD) return undefined;
  const why = `pb's classifier (${model.provider}/${model.id}, ${Math.round(probability * 100)}%): only how the locked test runs changes; every check and its expected outcome stay`;
  return { rulings: new Map(cases.map((c) => [c.id, { repair: true, why, by: "classifier" as const }])), questions: [] };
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
  modelRegistry?: ClassifierRegistry;
}): Promise<Rulings> {
  // The classifier's path first (below): when it is sure every request is a repair, pb grants without
  // spending a referee run; anything less — no classifier configured, an error, a doubt — runs the
  // referee exactly as before. The cases here already passed `mechanicallyWeakens` at the caller.
  if (o.modelRegistry?.classify) {
    const classified = await classifiedRepairs(o.modelRegistry, o.brief, o.cases).catch(() => undefined);
    if (classified) return classified;
  }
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
      pointers: pointersIn(o.cwd, [o.brief, ...o.cases.flatMap((c) => [c.path, c.reason])]),
    }),
    prompt: REFEREE_PROMPT,
    tools: ["read", "grep", "find", "ls", REFEREE_TOOL],
    transport: "sdk",
    customTools: reportTool(REFEREE_TOOL),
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
