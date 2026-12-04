/**
 * The referee: a fresh, read-only run that rules on one lock-change request, so a repair to how a locked test runs
 * doesn't stop the human. It sees the brief, the locked test and the diff — never the builder's conversation — and
 * rules "repair" (only how the test runs changes; every check stays, with the same expected outcome) or "contract".
 * Only a repair is granted without the human; a contract change, a silence, or a change that mechanically removes a
 * case or an assertion goes to the human as before. Every grant is named in the change's final report.
 */
import * as fs from "node:fs";
import { fileURLToPath } from "node:url";
import { TEXT_LIMITS } from "./change.ts";
import { countAssertions, countTestCases, hasSkippedCase } from "./diff-checks.ts";
import { safeLine } from "./markdown.ts";
import { REFEREE_PROMPT, REFEREE_SYSTEM, refereeBrief, refereeFinalTurn } from "./prompts.ts";
import { REFEREE_TOOL } from "./review-tools.ts";
import { runFresh } from "./runner.ts";
import { textDiff } from "./workspace.ts";

const REVIEW_TOOLS = fileURLToPath(new URL("./review-tools.ts", import.meta.url));
/** Enough to read the code a diff touches when it can't be judged alone; the ruling itself is one call. */
const REFEREE_STEPS = 10;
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

export interface Ruling {
  repair: boolean;
  why: string;
}

/** The referee's ruling on one request, or undefined when it never ruled: a silence is never a grant. */
export async function runReferee(o: {
  cwd: string;
  model?: string;
  thinking?: string;
  brief: string;
  path: string;
  locked: string;
  proposed: string;
  reason: string;
  sessionDir: string;
  signal?: AbortSignal;
}): Promise<Ruling | undefined> {
  fs.mkdirSync(o.sessionDir, { recursive: true });
  const run = await runFresh({
    cwd: o.cwd,
    role: "referee",
    systemPrompt: REFEREE_SYSTEM,
    brief: refereeBrief({ brief: o.brief, path: o.path, locked: o.locked, diff: textDiff(o.locked, o.proposed), reason: o.reason }),
    prompt: REFEREE_PROMPT,
    tools: ["read", "grep", "find", "ls", REFEREE_TOOL],
    extensions: [REVIEW_TOOLS],
    model: o.model,
    thinking: o.thinking,
    signal: o.signal,
    maxToolCalls: REFEREE_STEPS,
    finalTurn: { message: refereeFinalTurn, grace: REFEREE_GRACE },
    idleMs: REFEREE_IDLE_MS,
    sessionDir: o.sessionDir,
    onActivity: () => {},
  });
  const call = [...run.toolCalls].reverse().find((c) => c.name === REFEREE_TOOL);
  const args = call?.arguments as { ruling?: unknown; why?: unknown } | undefined;
  if (!args || (args.ruling !== "repair" && args.ruling !== "contract") || typeof args.why !== "string") return undefined;
  return { repair: args.ruling === "repair", why: safeLine(args.why).slice(0, TEXT_LIMITS.refereeWhy) || "no reason given" };
}
