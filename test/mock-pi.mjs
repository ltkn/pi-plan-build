#!/usr/bin/env node
// Stand-in for the fresh `pi --mode json -p` reviewer.
// MOCK_REVIEW: a JSON array of findings to report through report_findings; "silent" reports nothing;
// "crash" exits non-zero before reporting. Unset reports an empty list.
// MOCK_BRIEF_OUT / MOCK_ARGS_OUT: files that receive the reviewer's brief and argv.
// Like Pi, `--tools` replaces the whole tool selection: a report through a tool it doesn't name never happens.
import * as fs from "node:fs";

const argv = process.argv.slice(2);
const brief = fs.readFileSync(argv.find((a) => a.startsWith("@")).slice(1), "utf8");
if (process.env.MOCK_BRIEF_OUT) fs.writeFileSync(process.env.MOCK_BRIEF_OUT, brief);
if (process.env.MOCK_ARGS_OUT) fs.writeFileSync(process.env.MOCK_ARGS_OUT, argv.join("\n"));
const id = `mock-${process.pid}-${Date.now()}`;
const dirAt = argv.indexOf("--session-dir");
if (dirAt >= 0) fs.writeFileSync(`${argv[dirAt + 1]}/2026-01-01T00-00-00-000Z_${id}.jsonl`, "{}\n");
console.log(JSON.stringify({ type: "session", version: 3, id }));
const usage = { input: 3000, output: 400, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } };
const say = (content) => console.log(JSON.stringify({ type: "message_end", message: { role: "assistant", stopReason: "stop", usage, content } }));
const mode = process.env.MOCK_REVIEW;
if (mode === "crash") {
  console.error("reviewer exploded");
  process.exit(1);
}
const toolsAt = argv.indexOf("--tools");
const declared = toolsAt >= 0 ? new Set(argv[toolsAt + 1].split(",")) : new Set();
if (mode !== "silent" && declared.has("report_findings")) {
  say([{ type: "toolCall", id: "call-1", name: "report_findings", arguments: { findings: mode ? JSON.parse(mode) : [] } }]);
}
say([{ type: "text", text: "Done." }]);
