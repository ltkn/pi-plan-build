/**
 * Loaded only into pb's fresh reviewer process (`pi -e`): the tool it reports through, so pb reads findings
 * from a tool call instead of parsing prose. The call is what pb reads; the tool only acknowledges it.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { StringEnum, Type } from "./schema.ts";

export const REPORT_TOOL = "report_findings";

export const findingsSchema = Type.Object({
  findings: Type.Array(
    Type.Object({
      priority: StringEnum(["P0", "P1", "P2"]),
      kind: StringEnum(["bug", "gap"], { description: "bug: the code is wrong · gap: the code may be right, but no test would notice it breaking" }),
      file: Type.Optional(Type.String({ description: "path from the project root; a sibling repository's as ../<repo>/<path>" })),
      line: Type.Optional(Type.Number()),
      title: Type.String({ description: "the problem in one sentence, with its concrete consequence" }),
      fix: Type.String({ description: "the single change you would make, concrete enough to apply without asking" }),
      test: Type.Optional(Type.String({ description: "for a bug: the failing test that would prove it" })),
      probe: Type.Optional(
        Type.Object(
          {
            file: Type.String({ description: "the source file to break, as in `file` (never a test file)" }),
            old: Type.String({ description: "exact text that occurs once in the file, on a line this change added or modified" }),
            new: Type.String({ description: "the replacement that breaks the behaviour in question" }),
          },
          { description: "for a gap: the smallest exact-text change that breaks the untested behaviour" },
        ),
      ),
    }),
  ),
});

export default function reviewTools(pi: ExtensionAPI) {
  pi.registerTool({
    name: REPORT_TOOL,
    label: "Report findings",
    description: "Report the review's findings: one call with all of them, an empty list when there are none.",
    parameters: findingsSchema,
    async execute(_id, params) {
      return { content: [{ type: "text", text: `Recorded ${params.findings.length} finding(s).` }], details: undefined };
    },
  });
}
