/**
 * The tools pb's fresh runs report through, so pb reads findings from a tool call instead of parsing prose.
 * The call is what pb reads; the tool only acknowledges it. One definition serves both transports: loaded
 * as an extension into a spawned `pi` (the test writer), or handed to an SDK session as a custom tool
 * (the reviewer, the referee — runner.ts).
 *
 * Two tools, because the two reviews answer two different questions, and one run may only answer its own: a
 * full review reports findings, a follow-up review reports one verdict per finding it was given plus anything
 * new the fixes broke. A single tool with a mode flag would have to make every field optional, so pb would be
 * guessing which question a call answered; the tool a run was given is also what its argv records.
 *
 * Every report terminates the run (`terminate: true`): reporting is a run's last action, so Pi stops after
 * the batch instead of spending another full-context turn on the model's no-op reply.
 */
import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { Static } from "typebox";
import { TEXT_LIMITS } from "./change.ts";
import { StringEnum, Type } from "./schema.ts";

export const REPORT_TOOL = "report_findings";
export const FOLLOW_UP_TOOL = "report_follow_up";
export const REFEREE_TOOL = "report_ruling";
export const WRITER_TOOL = "report_tests";

/** How many findings/results one report may carry: the count pb reads and stores. The schemas state it so the model stops at it instead of writing entries pb discards. */
export const MAX_FINDINGS = 40;
/** How many test files one writer report may carry: the most a lock accepts. */
export const MAX_TEST_FILES = 12;

const findingSchema = Type.Object({
  priority: StringEnum(["P0", "P1", "P2"]),
  kind: StringEnum(["bug", "gap"], { description: "bug: the code is wrong · gap: the code may be right, but no test would notice it breaking" }),
  file: Type.Optional(Type.String({ maxLength: TEXT_LIMITS.findingFile, description: "path from the project root; a sibling repository's as ../<repo>/<path>" })),
  line: Type.Optional(Type.Number()),
  title: Type.String({ maxLength: TEXT_LIMITS.findingTitle, description: "the problem in one sentence, with its concrete consequence" }),
  detail: Type.String({ maxLength: TEXT_LIMITS.findingDetail, description: "what breaks and the fix you recommend: the cleanest one, even when it means refactoring what the change touches rather than patching the symptom, concrete enough to apply without asking; for a bug, name the regression test worth having" }),
});

export const findingsSchema = Type.Object({
  findings: Type.Array(findingSchema, { maxItems: MAX_FINDINGS }),
});

export const followUpSchema = Type.Object({
  results: Type.Array(
    Type.Object({
      id: Type.Number({ description: "the number of a finding you were given" }),
      fixed: Type.Boolean({ description: "true only when the defect you described can no longer happen" }),
      why: Type.String({ maxLength: TEXT_LIMITS.followUpWhy, description: "one line: what makes it fixed, or what is still wrong" }),
    }),
    { maxItems: MAX_FINDINGS },
  ),
  findings: Type.Array(findingSchema, { maxItems: MAX_FINDINGS, description: "only NEW P0/P1 problems the fixes themselves introduced; empty when there are none" }),
});

export const rulingSchema = Type.Object({
  rulings: Type.Array(
    Type.Object({
      request: Type.Integer({ description: "the request's number, from its heading in the brief" }),
      ruling: StringEnum(["repair", "contract"], { description: "repair: only how the test runs changes, and every behaviour it checked is still checked with the same expected outcome · contract: anything else" }),
      why: Type.String({ maxLength: TEXT_LIMITS.refereeWhy, description: "one or two lines: the evidence in the diff" }),
    }),
    { description: "one ruling per request" },
  ),
  questions: Type.Array(
    Type.Object({
      requests: Type.Array(Type.Integer(), { minItems: 1, description: "the contract requests this one answer decides: those with one cause go together" }),
      question: Type.String({ maxLength: TEXT_LIMITS.refereeQuestion, description: "what the human must decide, in one plain sentence: the conflict, not the evidence" }),
      grant: Type.String({ maxLength: TEXT_LIMITS.refereeOutcome, description: "what granting means for the behaviour, in one line" }),
      refuse: Type.String({ maxLength: TEXT_LIMITS.refereeOutcome, description: "what refusing means for the behaviour, in one line: the builder must then meet the locked test" }),
    }),
    { description: "the human's questions: every request ruled contract appears in exactly one" },
  ),
});

export const writtenTestsSchema = Type.Object({
  tests: Type.Array(
    Type.Object({
      path: Type.String({ description: "the test file you wrote, from the project root, or ../<repo>/<path> in a repository beside it" }),
      behaviour: Type.Integer({ description: "the number of the behaviour it proves, from the brief" }),
    }),
    { maxItems: MAX_TEST_FILES, description: "every test file you wrote, each one new" },
  ),
  note: Type.Optional(Type.String({ maxLength: TEXT_LIMITS.requestReason, description: "what the planner must know: a behaviour you couldn't test as written, and why" })),
});

/** Every report tool, as one definition usable as an extension tool or an SDK custom tool. */
export const reportToolDefinitions: ToolDefinition[] = [
  {
    name: WRITER_TOOL,
    label: "Report the tests",
    description: "Report once, when every test is written and fails for the behaviour that is missing: the files and the behaviour each proves.",
    parameters: writtenTestsSchema,
    async execute(_id, params: Static<typeof writtenTestsSchema>) {
      return { content: [{ type: "text", text: `Reported ${params.tests.length} test file(s).` }], details: undefined, terminate: true };
    },
  },
  {
    name: REFEREE_TOOL,
    label: "Rule on locked-test changes",
    description: "Rule once on every requested change to a locked test (repair or contract), with the human's question for each contract change.",
    parameters: rulingSchema,
    async execute(_id, params: Static<typeof rulingSchema>) {
      return { content: [{ type: "text", text: `Ruled on ${params.rulings.length} request(s), ${params.questions.length} question(s) for the human.` }], details: undefined, terminate: true };
    },
  },
  {
    name: REPORT_TOOL,
    label: "Report findings",
    description: "Report the review's findings: one call with all of them, an empty list when there are none.",
    parameters: findingsSchema,
    async execute(_id, params: Static<typeof findingsSchema>) {
      return { content: [{ type: "text", text: `Recorded ${params.findings.length} finding(s).` }], details: undefined, terminate: true };
    },
  },
  {
    name: FOLLOW_UP_TOOL,
    label: "Check the fixes",
    description: "Report the follow-up review: one result per finding you were given, plus any new P0/P1 the fixes introduced.",
    parameters: followUpSchema,
    async execute(_id, params: Static<typeof followUpSchema>) {
      return { content: [{ type: "text", text: `Checked ${params.results.length} finding(s), ${params.findings.length} new.` }], details: undefined, terminate: true };
    },
  },
];

/** The one report tool a run reports through, as an SDK session's custom tool. */
export const reportTool = (name: string): ToolDefinition[] => reportToolDefinitions.filter((t) => t.name === name);

export default function reviewTools(pi: ExtensionAPI) {
  for (const tool of reportToolDefinitions) pi.registerTool(tool);
}
