#!/usr/bin/env node
// Stand-in for the fresh `pi --mode json -p` runs: the reviewer, the explorer and the trier.
// The explorer answers MOCK_EXPLORE_ANSWER (or a default). The trier writes MOCK_TRY_WRITE ({ path: content },
// relative to its cwd) as a careless experiment would, waits 300 ms when its goal says "slow", and copies its
// guard settings to MOCK_GUARD_OUT.
// MOCK_REVIEW (the reviewer): a JSON array of findings to report through report_findings; "silent" reports nothing;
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
const system = fs.readFileSync(argv[argv.indexOf("--append-system-prompt") + 1], "utf8");
const usage = { input: 3000, output: 400, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } };
const say = (content) => console.log(JSON.stringify({ type: "message_end", message: { role: "assistant", stopReason: "stop", usage, content } }));
if (system.includes("You are an EXPLORER")) {
  say([{ type: "text", text: process.env.MOCK_EXPLORE_ANSWER ?? "## Answer\ncancel lives in src/order.mjs:1" }]);
  process.exit(0);
}
if (system.includes("You are a TRIER")) {
  if (process.env.MOCK_GUARD_OUT) fs.writeFileSync(process.env.MOCK_GUARD_OUT, `${process.env.PI_PB_TRY_GUARD ?? ""}\n${argv.join("\n")}`);
  for (const [file, content] of Object.entries(JSON.parse(process.env.MOCK_TRY_WRITE ?? "{}"))) if (brief.includes(file)) fs.writeFileSync(file, content);
  if (brief.includes("slow")) await new Promise((r) => setTimeout(r, 300));
  say([{ type: "text", text: "## Conclusion\nIt works." }]);
  process.exit(0);
}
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
