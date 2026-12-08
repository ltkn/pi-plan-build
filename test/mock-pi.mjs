#!/usr/bin/env node
// Stand-in for the fresh `pi --mode json -p` runs: the reviewer, the explorer and the trier.
// The explorer answers MOCK_EXPLORE_ANSWER (or a default). The trier writes MOCK_TRY_WRITE ({ path: content },
// relative to its cwd) as a careless experiment would, waits 300 ms when its goal says "slow", and copies its
// guard settings to MOCK_GUARD_OUT.
// MOCK_REVIEW (the reviewer): a JSON array of findings to report through report_findings; "silent" reports nothing;
// "crash" exits non-zero before reporting. Unset reports an empty list.
// MOCK_FOLLOW_UP (the follow-up reviewer): a JSON object { results: [{ id, fixed, why }], findings: [...] } to
// report through report_follow_up. Unset reports no results and no new findings; "silent" reports nothing at all.
// Each variable silences only the reviewer it names: MOCK_REVIEW="silent" leaves a follow-up reviewer reporting.
// MOCK_REFEREE (the referee): a JSON report_ruling report ({ rulings, questions }), or { ruling, why } given to every
// request its brief names; "silent" rules nothing. Unset rules "contract" with no question, so a lock-change request
// reaches the human in pb's own words unless a test says otherwise. MOCK_REFEREE_BRIEF_OUT receives the referee's brief.
// MOCK_WRITER_TESTS (the test writer): a JSON array [{ path, content }] it writes into its copy (a `../<name>/…` path
// into `../sibling-<name>/…`, never outside the copy) and reports through report_tests; MOCK_WRITER_NOTE is its note,
// MOCK_WRITER_BRIEF_OUT receives its brief, and MOCK_WRITER="silent" reports nothing. An entry with `link` instead of
// `content` is a symbolic link to that target; MOCK_WRITER_EXTRA ([{ path, content }]) is written but never reported.
// MOCK_REVIEW_HOLD_MS: a reviewer that stays busy this long before reporting, so a test can act mid-review.
// MOCK_REVIEW_STEPS (the reviewer): how many read calls it makes before reporting; over RPC it then waits for pb's
// steering message (MOCK_STEER_OUT receives it) and reports only after that, as a run that is told to wrap up does.
// MOCK_REVIEW_IGNORES_STEER makes it ignore that message and keep working, until pb's grace runs out and it is
// stopped without reporting.
// MOCK_BRIEF_OUT / MOCK_ARGS_OUT / MOCK_SYSTEM_OUT: files that receive the run's brief, argv and system prompt.
// `--mode rpc` (a run whose dialogs reach the caller): the prompt, brief included, comes on stdin; the run ends
// with `agent_settled` and stays alive until pb closes it, as Pi does. MOCK_TRY_ASK (the trier): a JSON dialog
// the guard opens before the trier answers; the caller's response is written to MOCK_ASK_OUT. As Pi's RPC mode
// does, no session header is printed (pb asks with get_state), and MOCK_PROMPT_DISPOSITION answers the prompt
// with "handled" or "queued": no run follows.
// Like Pi, `--tools` replaces the whole tool selection: a report through a tool it doesn't name never happens.
import * as fs from "node:fs";
import * as path from "node:path";

const argv = process.argv.slice(2);
const id = `mock-${process.pid}-${Date.now()}`;
const rpc = argv[argv.indexOf("--mode") + 1] === "rpc";
/** RPC records from pb, one JSON object per line. */
const incoming = [];
let wake;
let stdinEnded = false;
if (rpc) {
  let buf = "";
  process.stdin.on("data", (d) => {
    buf += d.toString();
    const lines = buf.split("\n");
    buf = lines.pop() ?? "";
    for (const l of lines) {
      if (!l.trim()) continue;
      const record = JSON.parse(l);
      // Answered at once, as Pi does: the session is only known through get_state in RPC mode.
      if (record.type === "get_state") {
        const reply = () => console.log(JSON.stringify({ id: record.id, type: "response", command: "get_state", success: true, data: { sessionId: id, sessionFile: undefined } }));
        // MOCK_STATE_DELAY: the answer comes after the run has settled, as it can under load.
        if (process.env.MOCK_STATE_DELAY) setTimeout(reply, Number(process.env.MOCK_STATE_DELAY));
        else reply();
      }
      else incoming.push(record);
    }
    wake?.();
  });
  process.stdin.on("end", () => {
    stdinEnded = true;
    wake?.();
  });
}
const nextRecord = async (match) => {
  for (;;) {
    const at = incoming.findIndex(match);
    if (at >= 0) return incoming.splice(at, 1)[0];
    if (stdinEnded) return undefined;
    await new Promise((r) => (wake = r));
  }
};
/** Something to await that never keeps the process alive on its own. */
const wait = (ms) => new Promise((resolve) => { const handle = setTimeout(() => resolve(undefined), ms); if (handle.unref) handle.unref(); });
const brief = rpc ? (await nextRecord((r) => r.type === "prompt")).message : fs.readFileSync(argv.find((a) => a.startsWith("@")).slice(1), "utf8");
if (rpc) console.log(JSON.stringify({ id: "pb-prompt", type: "response", command: "prompt", success: true, data: { disposition: process.env.MOCK_PROMPT_DISPOSITION ?? "started" } }));
if (rpc && process.env.MOCK_PROMPT_DISPOSITION) await nextRecord(() => false);
/** The run is over: in print mode the process exits; over RPC it settles and waits for pb to close it. */
const finish = async () => {
  if (!rpc) process.exit(0);
  console.log(JSON.stringify({ type: "agent_settled" }));
  await nextRecord(() => false);
  process.exit(0);
};
if (process.env.MOCK_BRIEF_OUT) fs.writeFileSync(process.env.MOCK_BRIEF_OUT, brief);
if (process.env.MOCK_ARGS_OUT) fs.writeFileSync(process.env.MOCK_ARGS_OUT, argv.join("\n"));
const dirAt = argv.indexOf("--session-dir");
if (dirAt >= 0) fs.writeFileSync(`${argv[dirAt + 1]}/2026-01-01T00-00-00-000Z_${id}.jsonl`, "{}\n");
// Print mode starts with the session header; RPC mode prints none (rpc-mode.js).
if (!rpc) console.log(JSON.stringify({ type: "session", version: 3, id }));
const system = fs.readFileSync(argv[argv.indexOf("--system-prompt") + 1], "utf8");
if (process.env.MOCK_SYSTEM_OUT) fs.writeFileSync(process.env.MOCK_SYSTEM_OUT, system);
const usage = { input: 3000, output: 400, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } };
const say = (content) => console.log(JSON.stringify({ type: "message_end", message: { role: "assistant", stopReason: "stop", usage, content } }));
// A scripted event stream, for the runner's own limits, whatever the role: MOCK_RUN is a JSON list of steps —
// { "stream": ms } tokens every 20 ms · { "silent": ms } nothing at all · { "tool": ms } a tool running that long ·
// { "calls": n } a message asking for n reads · { "say": text } a final answer.
if (process.env.MOCK_RUN) {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  for (const step of JSON.parse(process.env.MOCK_RUN ?? "[]")) {
    if (step.stream) for (let t = 0; t < step.stream; t += 20) {
      console.log(JSON.stringify({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", delta: "." } }));
      await sleep(20);
    }
    if (step.silent) await sleep(step.silent);
    if (step.tool) {
      console.log(JSON.stringify({ type: "tool_execution_start", toolCallId: "t1", toolName: "bash" }));
      await sleep(step.tool);
      console.log(JSON.stringify({ type: "tool_execution_end", toolCallId: "t1", toolName: "bash" }));
    }
    if (step.calls) say(Array.from({ length: step.calls }, (_, i) => ({ type: "toolCall", id: `c${i}`, name: "read", arguments: { path: `src/f${i}.ts` } })));
    if (step.say) say([{ type: "text", text: step.say }]);
  }
  process.exit(0);
}
if (system.includes("You are an EXPLORER")) {
  say([{ type: "text", text: process.env.MOCK_EXPLORE_ANSWER ?? "## Answer\ncancel lives in src/order.mjs:1" }]);
  process.exit(0);
}
if (system.includes("You are a TRIER")) {
  if (process.env.MOCK_TRY_ASK) {
    console.log(JSON.stringify({ type: "extension_ui_request", id: "ask-1", ...JSON.parse(process.env.MOCK_TRY_ASK) }));
    const answer = await nextRecord((r) => r.type === "extension_ui_response" && r.id === "ask-1");
    if (process.env.MOCK_ASK_OUT) fs.writeFileSync(process.env.MOCK_ASK_OUT, JSON.stringify(answer ?? null));
  }
  if (process.env.MOCK_GUARD_OUT) fs.writeFileSync(process.env.MOCK_GUARD_OUT, `${process.env.PI_PB_TRY_GUARD ?? ""}\n${argv.join("\n")}`);
  const writes = Object.entries(JSON.parse(process.env.MOCK_TRY_WRITE ?? "{}")).filter(([file]) => brief.includes(file));
  if (brief.includes("hang") && writes.length) {
    console.log(JSON.stringify({ type: "tool_execution_start", toolCallId: "hang-write", toolName: "write", args: { paths: writes.map(([f]) => f) } }));
    await new Promise((r) => setTimeout(r, 100));
    for (const [file, content] of writes) fs.writeFileSync(file, content);
    await new Promise((r) => setTimeout(r, 5000)); // no end event: the runner must kill and flush
  }
  if (writes.length) {
    console.log(JSON.stringify({ type: "tool_execution_start", toolCallId: "mock-write", toolName: "write", args: { paths: writes.map(([f]) => f) } }));
    await new Promise((r) => setTimeout(r, 200));
  }
  for (const [file, content] of writes) fs.writeFileSync(file, content);
  if (writes.length) console.log(JSON.stringify({ type: "tool_execution_end", toolCallId: "mock-write" }));
  // MOCK_TRY_STEPS: spend that many tool calls, then wait for pb's steering message before concluding, as a
  // trier told to wrap up does. MOCK_STEER_OUT receives the steer pb sent.
  const trySteps = Number(process.env.MOCK_TRY_STEPS ?? 0);
  if (trySteps && rpc) {
    for (let i = 0; i < trySteps; i++) say([{ type: "toolCall", id: `try-${i}`, name: "read", arguments: { path: `src/f${i}.ts` } }]);
    const steer = await Promise.race([nextRecord((r) => r.type === "steer"), wait(5_000)]);
    if (steer && process.env.MOCK_STEER_OUT) fs.writeFileSync(process.env.MOCK_STEER_OUT, String(steer.message));
    if (!steer) process.exit(0);
  }
  if (brief.includes("slow")) await new Promise((r) => setTimeout(r, 300));
  say([{ type: "text", text: "## Conclusion\nIt works." }]);
  await finish();
}
const mode = process.env.MOCK_REVIEW;
// A reviewer with a step budget: reads first, and pb's steering message is what makes it report.
const steps = Number(process.env.MOCK_REVIEW_STEPS ?? 0);
const reviewing = argv.includes("--tools") && argv[argv.indexOf("--tools") + 1].split(",").includes("report_findings");
if (steps && reviewing) {
  const read = (n) => say([{ type: "toolCall", id: `read-${n}`, name: "read", arguments: { path: `src/f${n}.mjs` } }]);
  for (let n = 0; n < steps; n++) read(n);
  if (rpc) {
    const steers = [];
    // Named as each one arrives: a run pb stops mid-burst still says what it was told.
    const tell = () => {
      if (process.env.MOCK_STEER_OUT) fs.writeFileSync(process.env.MOCK_STEER_OUT, JSON.stringify(steers));
    };
    // A run told to wrap up reports; one that ignores the message keeps working until pb stops it. The wait is
    // bounded, because a pb that never steers has nothing to give and a stand-in that hung forever would hide it.
    let wrapped = false;
    for (;;) {
      const steer = await Promise.race([nextRecord((r) => r.type === "steer"), wait(5000)]);
      if (!steer) break;
      steers.push(steer.message);
      tell();
      if (!process.env.MOCK_REVIEW_IGNORES_STEER) {
        wrapped = true;
        break;
      }
      for (let n = 0; n < 20; n++) read(`busy-${steers.length}-${n}`);
    }
    if (!wrapped) process.exit(0);
  }
}
if (mode === "crash") {
  console.error("reviewer exploded");
  process.exit(1);
}
const toolsAt = argv.indexOf("--tools");
const declared = toolsAt >= 0 ? new Set(argv[toolsAt + 1].split(",")) : new Set();
// A reviewer still working is how a test gets to press Esc or take the build over while pb waits for it.
if (process.env.MOCK_REVIEW_HOLD_MS) await wait(Number(process.env.MOCK_REVIEW_HOLD_MS));
const followUp = process.env.MOCK_FOLLOW_UP;
const referee = process.env.MOCK_REFEREE;
if (declared.has("report_tests")) {
  if (process.env.MOCK_WRITER_BRIEF_OUT) fs.writeFileSync(process.env.MOCK_WRITER_BRIEF_OUT, brief);
  if (process.env.MOCK_WRITER !== "silent") {
    const tests = JSON.parse(process.env.MOCK_WRITER_TESTS ?? "[]");
    const copy = path.dirname(process.cwd());
    for (const t of [...tests, ...JSON.parse(process.env.MOCK_WRITER_EXTRA ?? "[]")]) {
      const at = path.resolve(process.cwd(), t.path.replace(/^\.\.\/([^/]+)\//, "../sibling-$1/"));
      // A path that would leave the copy is reported but never written: pb's own rules refuse it.
      if (!at.startsWith(`${copy}${path.sep}`)) continue;
      fs.mkdirSync(path.dirname(at), { recursive: true });
      if (typeof t.link === "string") fs.symlinkSync(t.link, at);
      else if (typeof t.content === "string") fs.writeFileSync(at, t.content);
    }
    say([{ type: "toolCall", id: "call-1", name: "report_tests", arguments: { tests: tests.map((t, i) => ({ path: t.path, behaviour: i + 1 })), ...(process.env.MOCK_WRITER_NOTE ? { note: process.env.MOCK_WRITER_NOTE } : {}) } }]);
  }
} else if (declared.has("report_ruling")) {
  if (process.env.MOCK_REFEREE_BRIEF_OUT) fs.writeFileSync(process.env.MOCK_REFEREE_BRIEF_OUT, brief);
  if (referee !== "silent") {
    const ids = [...brief.matchAll(/^## Request (\d+):/gm)].map((m) => Number(m[1]));
    const told = referee ? JSON.parse(referee) : { ruling: "contract", why: "the mock referee rules contract unless told otherwise" };
    const report = "rulings" in told ? told : { rulings: ids.map((request) => ({ request, ...told })), questions: [] };
    say([{ type: "toolCall", id: "call-1", name: "report_ruling", arguments: report }]);
  }
} else if (followUp !== "silent" && declared.has("report_follow_up")) {
  say([{ type: "toolCall", id: "call-1", name: "report_follow_up", arguments: followUp ? JSON.parse(followUp) : { results: [], findings: [] } }]);
} else if (mode !== "silent" && declared.has("report_findings")) {
  say([{ type: "toolCall", id: "call-1", name: "report_findings", arguments: { findings: mode ? JSON.parse(mode) : [] } }]);
}
say([{ type: "text", text: "Done." }]);
await finish();
