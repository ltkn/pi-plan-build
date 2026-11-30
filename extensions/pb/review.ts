/**
 * /pb:review: one adversarial pass by a fresh, read-only reviewer (a background `pi` run with read, grep, find,
 * ls and report_findings, no shell), judged against the brief, the locked tests and the gate. A test gap it
 * claims is probed before anyone acts on it. The verdict is pb's. After a build, P0/P1 bugs and confirmed gaps
 * go straight into one fix round in the build session; there is no second review.
 *
 * Without an active change it reviews the uncommitted change of the project and the repositories beside it,
 * against the intent given (or inferred).
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { type Finding, type ReviewState, STATE_DIR, appendLog, buildAuthority, changeDir, fixAuthority, now, readActive, readGate, writeGate, writeReview } from "./change.ts";
import { readConfig } from "./config.ts";
import { autoFixItems, startFixRound } from "./fix.ts";
import { type GateRepo, type GateResult, gateReport, runGate } from "./gate.ts";
import { capText, safeLine, scrubSecrets } from "./markdown.ts";
import { prepareProbe, runProbe } from "./probe.ts";
import { REVIEW_FINAL_TURN, REVIEWER_SYSTEM, REVIEW_PROMPT, reviewBrief } from "./prompts.ts";
import { finalReport, findingsReport, verdictOf } from "./report.ts";
import { REPORT_TOOL } from "./review-tools.ts";
import { runFresh } from "./runner.ts";
import { activeChange, changeRepos, cmd, post, sessionOf, workspaceSiblings } from "./session.ts";
import { commitTree, diffText, head, isShownPath, projectRepo, snapshot, treeId } from "./workspace.ts";

const REVIEW_TOOLS = fileURLToPath(new URL("./review-tools.ts", import.meta.url));
const REVIEW_DIFF_CHARS = 150_000;
const REVIEW_IDLE_MS = 15 * 60 * 1000;
/** Tool calls allowed after the steering turn, enough to report and nothing else. */
const REVIEW_FINAL_GRACE = 3;
const MAX_FINDINGS = 40;
const RANK = { P0: 0, P1: 1, P2: 2 } as const;

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const str = (v: unknown, limit: number) => (typeof v === "string" && v.trim() ? scrubSecrets(safeLine(v)).slice(0, limit) : undefined);
/** Exact probe text: newlines stay, other control characters go, and the size matches prepareProbe's limits. */
const probeText = (v: unknown, limit: number): string | undefined =>
  typeof v === "string" && v.length > 0 && v.length <= limit && !/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/.test(v) ? v : undefined;

/** The reviewer's report_findings call, validated field by field: what doesn't parse is dropped, never guessed. */
export function parseFindings(raw: unknown): Finding[] | undefined {
  if (!isRecord(raw) || !Array.isArray(raw.findings)) return undefined;
  const out: Finding[] = [];
  for (const f of raw.findings.slice(0, MAX_FINDINGS)) {
    if (!isRecord(f)) continue;
    const priority = f.priority === "P0" || f.priority === "P1" || f.priority === "P2" ? f.priority : undefined;
    const kind = f.kind === "bug" || f.kind === "gap" ? f.kind : undefined;
    const title = str(f.title, 600);
    const fix = str(f.fix, 1200);
    if (!priority || !kind || !title || !fix) continue;
    const pf = isRecord(f.probe) && isShownPath(f.probe.file) ? f.probe.file : undefined;
    const po = isRecord(f.probe) ? probeText(f.probe.old, 2000) : undefined;
    const pn = isRecord(f.probe) ? probeText(f.probe.new, 500) : undefined;
    const probe = pf && po && pn ? { file: pf, old: po, new: pn } : undefined;
    out.push({
      id: 0,
      priority,
      kind,
      ...(str(f.file, 300) ? { file: str(f.file, 300) } : {}),
      ...(typeof f.line === "number" && Number.isInteger(f.line) && f.line > 0 ? { line: f.line } : {}),
      title,
      fix,
      ...(kind === "bug" && str(f.test, 600) ? { test: str(f.test, 600) } : {}),
      ...(kind === "gap" && probe ? { probe } : {}),
      status: "open",
    });
  }
  return out.sort((a, b) => RANK[a.priority] - RANK[b.priority]).map((f, i) => ({ ...f, id: i + 1 }));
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
    description: "Adversarial review of the active change (or of any uncommitted change, against the intent you give): gate first, then one fresh read-only pass; claimed test gaps are probed.",
    handler: async (args, ctx) => {
      if (!ctx.isIdle()) return ctx.ui.notify("Pi is busy: wait for the current turn to finish.", "warning");
      const { config } = readConfig(ctx.cwd);
      const change = activeChange(ctx.cwd);
      // Every write mints its own authority from the state at that moment: the gate and the probes can run for
      // minutes, and a capability minted before them must not outlive the owner it was minted from.
      const authority = () => (change ? buildAuthority(readActive(ctx.cwd), sessionOf(ctx)) : undefined);
      const status = (t?: string) => ctx.ui.setStatus("pb", t === undefined ? undefined : `pb · ${t}`);
      let repos: GateRepo[];
      let gate: GateResult;
      if (change) {
        repos = changeRepos(ctx.cwd, change.lock);
        const last = readGate(ctx.cwd, change.name).last;
        // The gate that just went green judged this very tree: reuse it rather than run the suite again.
        const unchanged = !!last && repos.every(({ repo }) => last.snapshots[repo.name] && treeId(repo) === commitTree(repo, last.snapshots[repo.name]));
        if (unchanged && last) gate = last;
        else {
          gate = await runGate({ cwd: ctx.cwd, config, repos, lock: change.lock, brief: change.brief, format: false, signal: ctx.signal, onProgress: (t) => status(`gate · ${t}`) });
          writeGate(ctx.cwd, change.name, { ...readGate(ctx.cwd, change.name), last: gate }, authority()!);
        }
      } else {
        repos = uncommittedRepos(ctx.cwd);
        if (!repos.length) return ctx.ui.notify(`Nothing to review: no uncommitted change here or beside it. /${cmd("plan")} <what> starts a change.`, "info");
        gate = await runGate({ cwd: ctx.cwd, config, repos, format: false, signal: ctx.signal, onProgress: (t) => status(`gate · ${t}`) });
      }

      const diff = repos
        .map(({ repo, base }) => {
          const current = gate.snapshots[repo.name] ?? snapshot(repo, "pb: review");
          return current ? `${repo.name === "." ? "" : `# repository ${repo.name}\n`}${diffText(repo, base, current)}` : "";
        })
        .join("\n");
      const brief = reviewBrief({
        title: change?.lock.title ?? "",
        brief: change ? change.brief : args,
        lockedTests: change ? [...change.lock.tests.map((t) => t.path), ...change.lock.passingAtLock.map((p) => `(locked while still passing: ${p})`)] : [],
        gate: gateReport(gate),
        diff: capText(diff, REVIEW_DIFF_CHARS),
        notCommitted: !change,
        steps: config.maxReviewSteps,
      });
      const sessionDir = change ? path.join(changeDir(ctx.cwd, change.name), "sessions") : path.join(ctx.cwd, STATE_DIR, "reviews");
      fs.mkdirSync(sessionDir, { recursive: true });
      status("review running");
      const run = await runFresh({
        cwd: ctx.cwd,
        role: "reviewer",
        systemPrompt: `${REVIEWER_SYSTEM}${config.extra.review ? `\n\nAlso, from your pb config:\n${config.extra.review}` : ""}`,
        brief,
        prompt: REVIEW_PROMPT,
        tools: ["read", "grep", "find", "ls", REPORT_TOOL],
        extensions: [REVIEW_TOOLS],
        model: config.reviewer.model ?? (ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined),
        thinking: config.reviewer.thinking ?? pi.getThinkingLevel(),
        signal: ctx.signal,
        // A budget of steps, not of tokens: a reviewer that spends it reading still gets one turn to report.
        maxToolCalls: config.maxReviewSteps,
        finalTurn: { message: REVIEW_FINAL_TURN, grace: REVIEW_FINAL_GRACE },
        idleMs: REVIEW_IDLE_MS,
        sessionDir,
        onActivity: (line) => status(`review · ${line}`),
      });
      const call = [...run.toolCalls].reverse().find((c) => c.name === REPORT_TOOL);
      const parsed = call ? parseFindings(call.arguments) : undefined;
      const findings = parsed ?? [];

      let probes = 0;
      let stopProbing = false;
      for (const f of findings) {
        if (f.kind === "bug") continue;
        if (!f.probe) {
          f.status = "lead";
          f.probeDetail = "the reviewer gave no probe";
          continue;
        }
        if (stopProbing || probes >= config.maxProbes) {
          f.status = "unprobed";
          continue;
        }
        const lockedPaths = new Set([...(change?.lock.tests ?? []), ...(change?.lock.fixtureFiles ?? [])].map((t) => t.path));
        const prepared = prepareProbe(ctx.cwd, repos, f.probe, lockedPaths);
        if ("invalid" in prepared) {
          f.status = "lead";
          f.probeOutcome = "invalid";
          f.probeDetail = `the probe doesn't apply: ${prepared.invalid}`;
          // An inapplicable probe is not a contract: keeping it would poison findings.json so readReview
          // rejects the whole document, disabling the fix-round guard on read-back.
          delete f.probe;
          continue;
        }
        probes++;
        status(`probing finding ${f.id}`);
        const r = await runProbe({ cwd: ctx.cwd, config, repos, probe: prepared, lock: change?.lock, signal: ctx.signal, owner: sessionOf(ctx) });
        f.probeOutcome = r.outcome;
        f.probeDetail = r.detail;
        f.status = r.outcome === "confirmed" ? "open" : r.outcome === "disproved" ? "disproved" : "lead";
        if (r.editedMeanwhile) {
          f.status = "lead";
          f.probeOutcome = "inconclusive";
          f.probeDetail = `${f.probeDetail ?? "the probe ran"} — the file changed meanwhile, so pb left it alone`;
          stopProbing = true;
          post(pi, `**pb** · ${prepared.file} changed while a probe was applied, so pb left it as it is, stopped probing and left the finding unconfirmed.`);
        }
      }
      status();

      const verdict = verdictOf({ reported: !!parsed, gateOk: gate.ok, findings, lock: change?.lock });
      appendLog(ctx.cwd, {
        type: "review",
        change: change?.name,
        verdict,
        findings: findings.length,
        probes,
        confirmed: findings.filter((f) => f.probeOutcome === "confirmed").length,
        disproved: findings.filter((f) => f.status === "disproved").length,
        ms: run.ms,
        outputTokens: run.tokens.output,
      });
      const missing = parsed ? "" : `The reviewer never reported${run.error ? ` (${safeLine(run.error).slice(0, 300)})` : run.stoppedBy ? ` (it was stopped: ${run.stoppedBy === "idle" ? "no sign of life" : run.stoppedBy === "steps" ? "out of steps" : "out of time"})` : ""}, so there is no verdict.`;

      if (!change) {
        post(pi, [`**pb · review of the uncommitted change — ${verdict}**`, ...(missing ? ["", missing] : []), "", gateReport(gate), ...(findings.length ? ["", ...findingsReport(findings)] : []), "", `Next: fix what matters with Pi, then \`/${cmd("review")}\` again, or \`/${cmd("commit")}\`.`].join("\n"));
        return;
      }
      const state: ReviewState = { at: now(), verdict, gateOk: gate.ok, findings };
      writeReview(ctx.cwd, change.name, state, authority()!);
      const items = autoFixItems(findings, change.lock);
      const session = sessionOf(ctx);
      if (config.autoFix && gate.ok && items.length && session && change.active.build === session) {
        post(pi, [`**pb · review of ${change.name} — ${verdict}**: ${findings.length} finding${findings.length === 1 ? "" : "s"}. Fixing ${items.join(", ")} now, each with a proof.`, "", ...findingsReport(findings)].join("\n"));
        pi.sendUserMessage(startFixRound(ctx.cwd, change.name, state, items, fixAuthority(change.active, session)));
        return;
      }
      post(pi, [finalReport(ctx.cwd, change.name), ...(missing ? ["", missing] : [])].join("\n"));
    },
  });
}
