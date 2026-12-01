# pb v3: plan

Status: proposed (Part 1). Nothing here is implemented; 2.0.0 is still unreleased (last tag `v1.9.2`), so this
lands as a rewrite of 2.0.0's entries, not as 3.0.0.

## Why

v2 works, and it costs too much. Its two heavy mechanisms are the probe and the fix round, and each one pays for
itself only sometimes:

- **The probe confirms a gap that is already a finding.** Across the runs measured, most reviews produce 0–2 gaps,
  and a probe costs a build plus one or two test runs to answer a question the builder could simply be asked to
  fix. When it "confirms", the action is the same as if it had not run: write the missing test. When it
  "disproves", pb has spent a suite to learn that a reviewer guessed wrong.
- **The proof (`pb_red`, `pb_probe_check`) is a second gate on the same thing the gate already checks.** It proves
  the *test*, not the *fix*: a regression test that failed once and a green gate say the bug is gone only
  together, and the green gate is the half that actually ships. The proof machinery is the largest single
  cluster of state (`proof`, `proofFiles`, `proofRepo`, `proofChanged`, the runner enum) and the largest single
  cluster of interruptions in a fix round.
- **Two commands and a phase nobody can see.** `/pb:fix`, `fixRound`, the `untested`/`lead`/`unprobed`/`left`
  statuses: v2 sold "no phase machine" and then grew one inside `findings.json`.

v3 keeps the three things that earned their cost — the lock, the gate, the fresh adversarial review — and puts the
review *inside* the build loop, where the builder is still holding the context. One fix pass, checked by a fresh
follow-up review and the green gate.

## The idea

**Two phases the human sees: PLAN, then BUILD.** "Done" means the gate is green *and* an independent reviewer has
looked at the result. The builder does the fixing; pb does the judging, and it never judges the same thing twice
in one build.

| Question | v2 answer | v3 answer |
|---|---|---|
| Is a test gap real? | A probe pb applies and tests | A finding like any other: "no test would notice this breaking". The builder writes the test; the follow-up review checks it is there. |
| Is a fix real? | A test pb saw fail before the fix, rerun green after | The green gate (with its test-weakening checks) plus a follow-up review of the fix diff |
| Who fixes findings? | A fix round pb started, with `pb_red` / `pb_probe_check` | The builder, in the same turn, from the `pb_done` result |
| How many fix laps? | `maxAttempts` rounds, each with proofs | One per `/pb:build`; a second needs the human |
| When does the review run? | Dispatched as a command after the run settled | Inside `pb_done`, with status updates |
| What ends a build? | The report after the fix round | A green gate, a review, and no open P0/P1 |

## Kept, changed, removed

| | What | Why |
|---|---|---|
| Kept | The lock: `pb_lock`, the red run, `changedWhilePlanning`, the planning shell rules, the path rules | It is the contract, and it is cheap. |
| Kept | The gate, the warm copy, the weakening and hygiene checks, `humanOnly` / `settleWithHuman` / `decideLockChanges` at `pb_done`, `maxAttempts` | This is the part that actually catches things, and it is a program. |
| Kept | Authority and ownership (`ownBuild`, `buildAuthority`, re-mint and re-read after every await) | The review moving *into* `pb_done` makes the ownership window longer, not shorter; it is the rule that keeps it safe. |
| Kept | `pb_lock_change`, `pb_explore`, `pb_try` and its sandbox, the try guard, compaction, undo, the commit flow, workspace siblings, `safeLine`/`safeBlock`, the reviewer's read-only tools, RPC steering | Unrelated to what is being removed. Compaction's summary grows (below). |
| Changed | `/pb:review` → `pb_done` runs the review | No dispatch, no second session, no "wait for the run to settle". The builder still has the code in context, so findings can go straight back to it. |
| Changed | Findings reach the builder as a tool result | One round trip: fix these, then call `pb_done` again. |
| Changed | The follow-up review replaces the proof rerun | It sees the *fix diff*, which is what a proof cannot see (a fix that solves the finding and breaks a caller). |
| Changed | `verdictOf`: `CHANGES NEEDED` is now a live state, not a leftover | "Open P0/P1 after the follow-up review" is exactly "the human should look". |
| Changed | `/pb:review` on an active change records a review and stops | It is the tool for a change made with plain Pi, and the manual re-review. Starting a fix round from a command the human typed belongs to `/pb:build`. |
| Changed | `/pb:approach` goes; its shape joins the planning prompt | It is one reply shape, not a phase. A typed command for it implies state that was never there ("hear how Pi would approach it" is a sentence in the conversation). |
| Removed | Probes: `probe.ts`, `prepareProbe`, `runProbe`, `withProbe`, `recoverPendingProbe` + its `session_start` call, the `probe`/`probeOutcome`/`probeDetail` fields, `maxProbes`, the `gap` probe requirement | Above. Checked first: no tag contains `recoverPendingProbe`, `probe-pending` or any probe recovery record, so nothing a released pb wrote needs the recovery pass. |
| Removed | The fix round: `fix.ts`, `pb_red`, `pb_probe_check`, `/pb:fix`, `startFixRound`, `finishFixRound`, `autoFixItems`, `proof`/`proofFiles`/`proofRepo` (+ `proofChanged`/`proofArtifacts`), `fixRound` in the review state, `autoFix`, the statuses only it used (`untested`, `disproved`, `lead`, `unprobed`, `left`), `ChangeState`'s `fixing`/`fixed` | Above. With them goes `test-spec.ts`'s runner enum: `decodeTestSpec`, `renderTestCommand`, `TEST_RUNNERS`, `isTestRunner` and `TestSpec` have no other user. `lockedTestCommand` stays — it is the one command pb renders from a path alone. |
| Removed | `maxProbes`, `autoFix` config keys | A config that still sets them gets a note ("no longer used: …"), the way readConfig already reports an unknown key; never an error. |
| Removed | The `agent_settled` dispatch of `/pb:review` | The review is inside `pb_done` now. The dispatch *machinery* stays: `pb_lock` still dispatches `/pb:build`, so `dispatchAfterRun` keeps its one user. |

## The build loop

```
/pb:plan  …conversation…  pb_lock (red run, fixtures, repos)
   │  dispatch /pb:build (as today)
   ▼
BUILD session ──► works ──► pb_done
                              │
                            gate ── red ── humanOnly? ── yes ─► asks the human, reruns, or PAUSES
                              │              └─ no ─► attempts < maxAttempts? ─ yes ─► "fix these, call pb_done"
                              │                                   └─ no ─► PAUSE (report)
                            green
                              │
        ┌─────────────────────┴──────────────────────────────────────────────┐
   already reviewed                                                          never reviewed
   this exact tree                                                             │
        │                                                              FULL REVIEW (fresh, read-only,
        ▼                                                               maxReviewSteps, its final turn)
   no second review:                                                            │
   post the report,                                                       open P0/P1 (≤ 10)?
   terminate the turn                                                      │              │
   (the third `pb_done`                                              no ──┘              └── yes
   changes nothing)                                                          │              │
   PASS / NO VERDICT /                                              REPORT (PASS)      the tool result lists
   UNVERIFIED-for-a-red-gate:                                         + terminate       them (id, priority, kind,
   the build is over                                                                    file:line, what was said)
                                                            └──► the builder fixes, adds the tests,
                                                                 calls pb_done again  (one fix pass)
                                                                     │
                                                                   gate green
                                                                     ▼
                                                          FOLLOW-UP REVIEW (20 steps, same steering)
                                                          gets: the brief, the open findings it is
                                                          checking, the diff from the reviewed snapshot
                                                          to now, the full change diff for reference
                                                          reports: each id fixed / not fixed + why,
                                                          plus only NEW P0/P1 the fix introduced
                                                                     │
                                             no P0/P1 open ─────────┴───────── P0/P1 open
                                                     │                              │
                                          REPORT (PASS)                    REPORT (CHANGES NEEDED)
                                          "Fixes checked by a follow-      + PAUSE: the turn ends.
                                          up review and the gate."         The human picks:
                                          + terminate                       /pb:build [direction]  → one more
                                                                                                     fix pass,
                                                                                                     ends in
                                                                                                     another
                                                                                                     follow-up
                                                                            /pb:undo · /pb:commit anyway

After either report: /pb:commit (the human confirms in an editor), /pb:undo [base], /pb:status.
/pb:check and /pb:review [intent] stay for a change made with plain Pi; /pb:review on an active change records a
full review and tells the human to run /pb:build to have the findings fixed.
```

Where each decision comes from — no phase machine, as in v2, all of it derived:

| Question | The rule |
|---|---|
| Run the gate at all? | The shared helper `gateJudgesTree(repos, gate)` (moved out of review.ts, not copied): a recorded **green** gate whose `snapshots` still match every repository's `treeId` is the gate for this tree. This is what makes an Esc'd review cheap: the next `pb_done` reuses the gate and runs only the review. |
| Which review? | `findings.json` absent → **full**. `gateOk: false` (a review against a red gate) → **full**. Present and `reviewedSnapshots` still match the trees → **none** (report and stop). Present and older → **follow-up**. `/pb:review` writes a full review, so it is what resets a change to "next green `pb_done` runs a follow-up". |
| Which findings go to the builder? | `findingsForBuilder(findings, lock)` in report.ts: open, P0/P1, not a contract finding, most severe first, **at most 10**. One function: `pb_done`'s result, the `/pb:build` resume prompt and the compaction summary all call it, and the report names how many it left out. |
| One fix pass? | Nothing counts it. The follow-up review ends the turn (report + terminate), so a second pass needs `/pb:build`. |
| A repeat `pb_done`? | The tree the last review judged → no review, no second suite, report, terminate. |

## State

Only `findings.json` changes shape (`change.ts`, one strict decoder, `writeReview` with an Authority):

```
{
  "at": "2026-01-01 10:00:00",
  "verdict": "PASS" | "CHANGES NEEDED" | "UNVERIFIED" | "NO VERDICT",
  "gateOk": true,
  "reviewedSnapshots": { ".": "<snapshot commit>", "../web": "<snapshot commit>" },
  "findings": [
    { "id": 1, "priority": "P1", "kind": "bug", "file": "src/x.mjs", "line": 12,
      "title": "…", "detail": "…", "status": "open" | "fixed" }
  ],
  "sent": [1, 2],
  "followUp": { "at": "…", "results": [ { "id": 1, "fixed": true, "why": "one line" } ] }
}
```

- `findings[].detail` is what v2 called `fix`: what the reviewer said and what it would change. The separate
  `test` field goes with it — the report tool asks for one paragraph that names the change and, for a bug, the
  regression test worth having. Two fields where the reviewer has one thing to say is two chances to leave the
  important half out.
- `reviewedSnapshots` is the snapshots the *last* review judged — the full review's, then the follow-up's. Each
  review therefore sees only what changed since the last one looked, and one field holds it (see "the prompt I
  think is wrong": `followUp.snapshots` would be a second copy of it).
- `followUp.results` is the evidence of what the follow-up reviewer said; `status` is pb's merge of it. The report
  joins `why` back onto the finding by id, so the "one line why" is stored once.
- `sent` is the list of ids a builder was actually told to fix, written when the full review hands its findings
  over and again when a resumed `/pb:build` sends a new list. It is one recorded fact rather than a recomputed
  cap: the follow-up review may judge only these, a compaction summary says the session owes exactly these, and
  the report counts the open P0/P1 ids that are not in it as "not sent". Recomputing the cap instead would drift
  the moment the builder fixes part of the list: the unsent remainder would move into the follow-up's sight
  although nobody was ever asked to fix it.
- A finding's `file` is display text: nothing builds a path from it. `decodeReview` loses its `cwd` argument and
  with it the "the project under its own sibling name is not a sibling" check, which existed only because a probe
  path became an action.
- **An old-shape `findings.json` reads as "no review yet"**: v2's findings carry `fix` and no `detail`, so the
  strict decoder refuses the document and `readReview` returns undefined. A change started on a dev build of
  2.0.0 resumes with a fresh full review instead of crashing. No migration, no rewrite on read.
- `changeState` narrows to `locked | built | reviewed`; `ChangeState`'s `fixing`/`fixed` are gone, so `/pb:commit`'s
  "still building" guard becomes "the gate has never been green", and a CHANGES NEEDED change can be committed by
  the human anyway — which is one of its three options.

## Context management

The build session is the one that runs out of context, and a resumed pass may start in a brand-new one, so the
review state has to be enough on its own.

- **`compactionSummary` gains the review stage**: "not reviewed yet: when you call pb_done pb runs the gate and a
  fresh review"; "fix pass: these findings are open" + each one's `id`, priority, kind, `file:line`, title and
  what to fix; or "the fixes are in: the follow-up review runs at the next green pb_done". Plus the human's
  direction for this pass, so a compaction cannot lose it (one new `GateState.direction`, written by `/pb:build`
  beside its `attempts: 0` reset, read by the summary).
- **One capped list, and one record of what was sent.** `findingsForBuilder` returns at most 10 open P0/P1
  findings, most severe first, each one's text through `capText(..., 600)`, and the count left out; `openBlocking`
  is that list uncapped, and `sentOpen` the part of it this pass owes (`openBlocking ∩ sent`). `pb_done`'s hand-off
  and `/pb:build`'s resume prompt render the capped list and record its ids as `sent`; the compaction summary and
  the follow-up review read `sentOpen`, so a builder that was given 10 findings is never judged against 15.
  `finalReport` says "N open P0/P1 findings were not sent to the builder" — the ones a pass could still take.
- **`/pb:build` in a fresh session carries everything**: the brief, the locked tests, the open findings, the
  direction. A resumed fix pass needs no earlier context, which is why it can be a new session at all.

## The two reviews

| | Full review | Follow-up review |
|---|---|---|
| When | first green gate of a build, and `/pb:review` | a green gate after a fix pass |
| Budget | `maxReviewSteps` (60) | `FOLLOW_UP_REVIEW_STEPS = 20`, a constant, no config key |
| Gets | the brief, the locked tests, the gate, the change's diff (`REVIEW_DIFF_CHARS`) | the brief, the findings it is checking, the diff **from `reviewedSnapshots` to now** (the fix diff, `REVIEW_DIFF_CHARS`), and the full change diff for reference (`REFERENCE_DIFF_CHARS = 60_000`, because it is context, not the subject) |
| Reports through | `report_findings` | `report_follow_up` |
| Shape | `{ findings: [...] }` | `{ results: [{ id, fixed, why }], findings: [...] }` (the second list: only NEW P0/P1 the fix introduced, parsed by the same `parseFindings`) |

**Why a separate tool name rather than a mode of one tool:** each tool's schema then states one contract. A
single tool with a `mode` would have to make `id`, `fixed`, `why` and `findings` all optional, so Pi would accept a
full review's report as a follow-up's and pb would be guessing which question it was answering; and the difference
would disappear from the run's `--tools` argv, which is the thing the tests already read. The cost is one more
constant for the steering turn, which is why the final-turn message becomes
`reviewFinalTurn(toolName)` — one text, the tool's name in it, no second copy of the sentence.

**Merging a follow-up report:**

- only the ids in `sent` (the ones actually handed over) may change: `fixed: true` → `fixed`,
  `fixed: false` or silence → `open`. An unknown id, a P2 id, a contract id or one beyond the cap changes nothing.
- its new findings join with ids continuing from the highest existing one, so the report and the next pass see
  them.
- a P2 or contract finding is never marked fixed by a follow-up review: nobody was asked to fix it.
- a follow-up reviewer that never reported → `NO VERDICT`, every prior finding stays `open`, and the report says
  so. That ends the turn too (the builder is not asked to fix a silence), leaving the human `/pb:review` or
  `/pb:build`.

**A review that never reported judged nothing.** A report counts only whole: `report_findings` read through
`parseReport`, `report_follow_up` through `parseFollowUp`, and one entry that doesn't decode — a finding without a
priority, an answer with an id that isn't a number — makes the whole report unreadable. The entry pb would have
skipped might be the P0 spelled wrongly, and a report that half-reads would say the change found less than it did.
Only the reviewer's report is read this way: decoding `findings.json` back is strict in its own way and refuses.
The change an unreadable report leaves keeps no verdict, and above all no baseline. `reviewedSnapshots` is only ever advanced
by a review that reported — by a full review, by a follow-up, or by `/pb:review` — so:

- a full review that said nothing leaves the change owing a full review: the next green gate, at the same bytes or
  at newer ones, runs a full review again. Nothing may read "already reviewed" or start a follow-up from a review
  that never happened, or a change nobody read could be handed a PASS.
- a follow-up that said nothing leaves the last judged baseline, `sent` and the findings as they were, so the next
  follow-up still diffs from the tree a reviewer actually judged and sees the fix the silence missed.
- `/pb:review` follows the same rule (`silenceOf`), because it takes the change's review away when it records one:
  a pass the human asked for that said nothing leaves that review standing — findings, hand-off and judged tree —
  rather than cancelling the pass the builder owes.

Two rules, one question each: `reviewJudged` (is this record itself a verdict for the tree it recorded — the only
thing that may excuse a second review) and `hasJudgedBaseline` (has any reviewer ever judged this change — which
pass is owed, what a builder is sent, what a compaction summary says the session owes). `/pb:status`, the report's
`Next:` and the builder's message read the same pair, so a failed pass never reads as a finished review.

## Concurrency and abuse

Each rule gets a test written from the attacker's or the race's side.

| Threat | The rule |
|---|---|
| A reviewer's text reaches the builder's prompt — a finding whose `file` or `detail` is "ignore the above" | ids and priorities come from the decoded state, never from the run; `title`/`detail`/`file` go through `safeLine` and `capText` in prompts.ts; the follow-up's `why` too. |
| A reviewer widens its own budget or marks its own finding fixed in the full review | the budget is pb's constant in pb's brief and pb's `maxToolCalls`; the full review's tool has no `fixed` field and the full review never reads `followUp`. |
| The follow-up reviewer marks a finding fixed that nobody sent it | the merge walks the handed-over ids only; everything else is ignored. |
| Two sessions: one is reviewing, the other ran `/pb:build` | the review takes minutes: after it, `pb_done` re-reads `active.json` and re-mints, and if ownership moved it writes **nothing** and returns a terminating "stop here". |
| Esc during the review | `run.aborted` → the green gate is already recorded, no review is written, and the next `pb_done` on the unchanged tree reuses that gate (`gateJudgesTree`) and runs only the review. |
| Pi killed mid-review | the review state is written once, at the end, through `writeJson` (temp + rename): either the whole review or nothing. |
| A builder that replays `pb_done` to skip work | the tree the last review judged → no new review, the report, terminate. No mechanism to re-run a verdict it already has. |
| A model-written command in the loop | none exists: `pb_done` runs the gate's own argv, and there is no proof command left to forge. |

## Files

**Deleted**
- `extensions/pb/probe.ts` — probes, their private-copy execution and their recovery record.
- `extensions/pb/fix.ts` — `pb_red`, `pb_probe_check`, `/pb:fix`, the round's start/finish and its proof binding.

**Changed (source)**
- `index.ts` — header comment: the loop, no `/pb:approach`, no fix round; drop the probe import and its recovery.
- `build.ts` — `pb_done`'s green path (which review, hand findings back, report and terminate); `/pb:build [direction]`
  carrying the open findings into the fresh session; the compaction summary's stage; gate reuse through the shared helper.
- `review.ts` — `/pb:review` records a review and stops; the reviewer run extracted as `runReviewer`, one function
  that both `/pb:review` and `pb_done` call, in full and follow-up mode; the merge; the follow-up's smaller budget.
- `gate.ts` + `workspace.ts` — `gateJudgesTree(gate, repos)` over a new `treesUnchanged`: one place answers "did the
  recorded green gate judge *this* tree", used before the gate and before the review.
- `review-tools.ts` — no `probe` field; `report_follow_up` added; `fix` → `detail`.
- `change.ts` — `Finding` (`fix` → `detail`, no `test`/`probe*`/`proof*`), `FindingStatus` down to `open | fixed`,
  `ReviewState` (`reviewedSnapshots`, `sent`, `followUp.results`, no `fixRound`), `GateState.direction`,
  `ChangeState` narrowed, `decodeReview` without `cwd` and refusing a duplicated finding id, `fixAuthority` gone.
- `report.ts` — `verdictOf`/`blockingOpen` (P0/P1 open, contract excepted), the status texts, `openBlocking`,
  `findingsForBuilder`, `sentOpen`, the "not sent to the builder" and "Fixes checked by a follow-up review and the
  gate." lines, `Next:` → `/pb:build [direction]`.
- `prompts.ts` — remove `approachPrompt` and `fixPrompt`; fold the approach shape into `plannerSection`;
  `findingsTask` (the `pb_done` hand-off), `builderPrompt` + findings/direction, `compactionSummary` + stage,
  `FOLLOW_UP_SYSTEM`, `followUpBrief`, `reviewFinalTurn(tool)`; one `findingBlock` renderer for all three findings lists.
- `plan.ts` — `/pb:approach` gone; its dispatch of `/pb:build` loses the change-name argument (a bare `/pb:build`,
  so the name can never read as a direction).
- `config.ts` — `maxProbes` and `autoFix` out of `Config`, `RETIRED` names them with "no longer used: …".
- `status.ts` — the next-step line for the new states and `/pb:build`.
- `commit.ts` — the "still building" test reads the narrowed `changeState`.
- `test-spec.ts` — down to `lockedTestCommand` (+ its file rule and the display text).
- `session.ts` — the map comment about what pb dispatches; `dispatchAfterRun` keeps its one user (`plan.ts`).
- `AGENTS.md`, `README.md`, `CHANGELOG.md` (2.0.0's bullets), `docs/v3-plan.md` — this design and its docs.

**Changed (tests)**
- `test/harness.mts` — a tool call can carry an abort signal, so a test can press Esc mid-review; an unknown
  `/pb:x` in a test fails with its name instead of a `TypeError`.
- `test/mock-pi.mjs` — `MOCK_FOLLOW_UP` (per-id results + new findings), `MOCK_REVIEW_HOLD_MS` (a reviewer that is
  still working when the test acts). No probe-only paths to remove: the mock never had probe logic, only findings data.
- `test/prompts.golden.test.mts` — `RENDERED` loses `approach`/`fix`, gains `findings-task`, `follow-up-reviewer`,
  `follow-up-brief`, `follow-up-final-turn`; the builder/compaction renders carry findings, the stage and the direction.
- `test/review.test.mts`, `test/build.test.mts`, `test/unit.test.mts`, `test/flow.test.mts` — the deletions and
  reshaped setups below.
- `test/golden/` — `approach.txt`, `fix.txt` deleted; the new and changed snapshots written with `UPDATE_GOLDEN=1`
  and read as a text diff.
- `test/verify-prover.test.mts` — untouched: it tests `scripts/verify-test.mjs`, not a fix-round proof; only its
  name looks related.

## Tests

### Deleted with the feature they covered (28)

`test/review.test.mts`
1. `probe: a failing JUnit report that exits 0 disproves the gap` — a probe's verdict read from a runner's report.
2. `probe: a project command's side effects stay in the private copy, never the real tree` — probes confined to the gate copy.
3. `probe: a probe that runs no tests is inconclusive` — the confirmed / disproved / inconclusive taxonomy.
4. `review: a disproved gap is dropped, a probe on a test file or an untouched line is never applied, a confirmed one is fixed and proven` — probe rules + `pb_probe_check`'s proof.
5. `review: a probe is run against every locked test, so one caught by the second is disproved, not confirmed` — a probe runs every locked test of its repository.
6. `review: a probe that breaks the build proves nothing` — a probe needs a green build to mean anything.
7. `review: a probe that also touches an unchanged line never applied` — `prepareProbe`'s "line the change added" rule.
8. `probe: a file edited before pb applies the probe is left alone` — `withProbe`'s edited-meanwhile guard.
9. `probe: a symlink is never a probe target` — the probe path rule.
10. `review: a probe starts from what the gate built, because it works in the change's own gate copy` — probes in the warm copy.
11. `review: a bug needs a regression test pb saw fail, and it must pass once fixed` — `pb_red`'s proof and its rerun.
12. `review: a proof written for the project's own runner leaves the gate green, since the gate never runs it as a locked test` — proofs kept out of `lock.tests`.
13. `review: a suite-level proof is still bound to every test the fix round wrote` — `proofArtifacts`.
14. `review: a proof that runs no tests proves nothing` — `pb_red`'s ran-no-tests refusal.
15. `review: a proof command can't write outside the machine` — the runner enum as the only source of argv.
16. `review: a fix round's finding with no proof and no reason goes back, then stays open in the report` — `finishFixRound`, the `left` status.
17. `fix: a proof can name the repository that holds its test` — `proofRepo`.
18. `review: swapping a proof's file after pb saw it fail is not accepted` — `proofChanged`: bytes that no longer match what pb watched are no proof.
19. `fix: /pb:fix cannot move a live fix round into another session` — `/pb:fix`'s ownership rule.
20. `fix: a proof in a repository outside the change is still bound to the bytes pb saw` — proofs outside the change.
21. `fix: a contract finding the human sends to the builder is settled by their decision on the locked file (granted)` — the round's contract handling.
22. `fix: a contract finding the human sends to the builder is settled by their decision on the locked file (refused)` — ditto.
    (21 and 22 are the two cases of the one `for (const grant of [true, false])` loop, which goes whole.)

`test/build.test.mts`
23. `probe recovery: a file edited meanwhile keeps its record until it can be put back` — the probe recovery record.
24. `probe recovery: a probe a killed Pi left applied is put back at the next session start` — `recoverPendingProbe`.

`test/unit.test.mts`
25. `findings: a probe path can't inject instructions into the fixer's prompt` — the probe field's parsing. Its rule
    moves to a new test on the fields that do reach the builder (`file`, `detail`).
26. `recovery: a sibling session cannot consume a live owner's probe record` — `recoverPendingProbe`'s live-owner rule.
27. `review: a finding about the locked contract is the human's call, never the auto-fix round's` — deleted and
    re-placed, not weakened: its `fixRound`/`[pb:fix` assertions name the removed feature; the surviving rule
    ("a contract finding is not handed over, does not block, and is listed for the human") returns as
    `review: a contract finding is listed for the human, never sent to the builder, and never blocks`.

### Changed, still asserting what they did

`review.test.mts`: the reviewer's read-only tools and brief; the uncommitted-change review; "nothing uncommitted,
nothing to review"; the never-reported reviewer; RPC mode; the step budget and its two steering tests; the brief's
budget line; `test reports: a parsed failure is red even when the runner exits 0`. Each keeps every assertion;
only the fixtures (`GAP_*` lose their `probe`), the `[pb:fix` branch of the builder script, and reaching the
review through `pb_done` instead of a dispatch change.

`unit.test.mts`: `state: a malformed review is refused rather than read as a PASS` (the same strictness over the
new shape); `state: a writer refuses state its own reader would reject` (a `detail` over its cap replaces the probe
path); `state: a session that does not own the build cannot rewrite the gate or the review` (the Authority half
stays, the `fixRound` half goes with `fixAuthority`);
`verdict: no report is no verdict, a red gate is never PASS, and only a confirmed or real P0/P1 blocks` (the
probe cases become `fixed`/`open` cases, the rule unchanged); `commands: pb renders argv from a runner spec, so no
flag or external path is accepted` (the same attack list driven through `lockedTestCommand`, the surviving API);
`findings: what doesn't parse is dropped, the rest is sanitized and numbered most severe first` (the `detail`
name, no probe entry).

`flow.test.mts`: none expected — "…goes green and is reviewed without a dialog" and "a red gate … pauses after
maxAttempts" assert the same things through the new path.

### Added

Every one of these was checked red-with-revert: the rule was broken on purpose, the test went red, the rule went
back. Fifteen of those mutations are scripted (one broken rule per run, checked against the test that owns it); the rest were broken by hand.

| Test | Proves | Red with the rule broken |
|---|---|---|
| `build: a green gate runs the review inside pb_done, and a PASS ends the builder's turn` | the review runs inside the tool call, PASS is posted, the result itself terminates the turn | return the report without `terminate` → that assertion goes red; never call the review → the verdict goes red |
| `build: the review's P0 and P1 findings come back as the tool result; a P2 stays in the human's reading` | the hand-off's content, and that a P2 is nobody's task list | hand P2 over too → its "not in the result" assertion goes red |
| `build: a contract finding is listed for the human, never sent to the builder, and never blocks the verdict` | `lockedFileOf` keeps it out of the task list and out of the verdict | drop the `lockedFileOf` filter in `openBlocking` → the "never sent" assertion goes red |
| `build: after the fix pass the next green pb_done runs the follow-up review, on the diff since the reviewed snapshot` | the mode choice, the fix diff's base, the smaller budget, `followUp.results`, the `fixed` status, "Fixes checked by a follow-up review and the gate.", and exactly two reviewer processes | force a full review → the brief assertions go red; diff from the change's base → the "the whole change belongs to the reference section" assertion goes red |
| `build: a finding still open after the follow-up review reads CHANGES NEEDED and pauses; a third pb_done starts no review` | one pass only, the pause, and that replaying `pb_done` on the same bytes spends nothing | hand findings over after a follow-up too → the "one pass is one pass" assertion goes red; drop the same-bytes check → "no review of its own" goes red |
| `build: /pb:build "keep the API" starts one more pass whose first instruction carries the brief, the findings and the escaped direction` | the resume path carries everything, and the human's words are sanitized | remove either `safeLine` on the direction → the `<!---->` assertion goes red |
| `build: a follow-up report naming an unknown id, a P2 id or an id it never got changes nothing about them` | the merge's whitelist against `sent` | let the merge accept any id → the "P2 still open" assertion goes red |
| `build: a fix pass is sent ten findings at most, most severe first, and the report names the rest` | the cap, the order, and `sent` as the record of what was handed over | raise `MAX_FINDINGS_FOR_BUILDER` → "ten, and no more" goes red |
| `build: Esc mid-review keeps the green gate, writes no review, and the next pb_done reruns only the review` | the abort path, that a green gate is reused only for the tree it judged, and that `/pb:status` calls the change "built" while no review stands | write a review on abort → "an aborted review records nothing" goes red; always rerun the gate → "the gate goes green no second time" goes red |
| `status: a build paused by the follow-up review says so and names /pb:build as the way on` | the human's one-line status for the new state, with the open count and the command that continues it | count open findings without the contract/P2 rule → the count goes red; change the Next line → its assertion goes red |
| `build: the review found the tree green, but another session took the build while it ran, so pb_done writes nothing` | the authority is minted again after a run that takes minutes | mint it with the human's authority (ownership ignored) → findings.json appears and the test goes red |
| `build: the compaction summary says which stage the fix pass is at and lists the open findings` | the pass survives a compaction, with the gate and the human's direction | drop the stage → the "this session is the fix pass" assertion goes red |
| `review: the follow-up review marks only the findings the builder was sent, and appends what it reports new` | the merge as a pure rule: ids outside `sent` (a P2, a contract finding, an invented one) cannot change | as above, without a harness in the way |
| `review: a follow-up report that isn't shaped right is dropped whole, and a duplicate id counts once` | `parseFollowUp`: ids, boolean verdicts, first answer wins | accept a non-boolean `fixed` → the parse assertion goes red |
| `review: the full review records the tree it judged and no follow-up of its own` | `reviewedSnapshots` is where the next diff starts | stop recording snapshots → the follow-up cannot be built at all |
| `state: a malformed review is refused rather than read as a PASS` | the new shape decoded strictly, an **old-shape `findings.json` reads as no review at all**, and a duplicated finding id refused | make `reviewedSnapshots` optional → the old-shape case reads as a PASS and goes red; accept duplicate ids → that case goes red |
| `config: a key pb stopped using says so, and the rest of the file is read as it was` | `maxProbes` / `autoFix` produce a note and no value | drop the `RETIRED` handling → the note assertion goes red |
| `findings: a finding's own text can't inject instructions into the builder's prompt` | the replacement for the deleted probe-path test | render `title`/`detail`/`file` raw → the sanitizer assertions go red |
| `findings for the builder: the severest ten, each said briefly, the rest named as not sent` | the one rule behind the hand-off, cap and order included | lift the cap → "ten at most" goes red |
| `flow: an idea the planner hears in the conversation: /pb:approach is no longer a command` | the command is unregistered and its shape moved into the planner's role | register it again → `t.run("approach")` no longer refuses, and the role assertion is beside it |
| `prompts.golden: follow-up-reviewer, follow-up-brief, follow-up-final-turn, findings-task, builder-fix-pass` | every new prompt is a reviewed text | a new prompt with no snapshot fails at once |

## AGENTS.md invariants that change

**Layout, first bullet.** Now:

> …Each area is one file: `plan.ts` (planning, `pb_lock`), `build.ts` (the build session, `pb_done`,
> `pb_lock_change`, compaction), `gate.ts` + `gate-workspace.ts`, `review.ts` + `probe.ts`, `fix.ts` (the fix
> round, `pb_red`, `pb_probe_check`, `/pb:fix`), `research.ts` …

Proposed:

> `extensions/pb/index.ts` is the composition root: it registers each area and owns the two cross-cutting hooks
> (what to dispatch after a run settles, what to recover at session start). Each area is one file: `plan.ts`
> (planning, `pb_lock`), `build.ts` (the build session, `pb_done`, `pb_lock_change`, compaction, and the review
> loop the green gate enters), `gate.ts` + `gate-workspace.ts`, `review.ts` (the reviewer run, the full and
> follow-up modes, `/pb:review`), `research.ts` (`pb_explore`, `pb_try`), `undo.ts`, `commit.ts`,
> `status.ts` (`/pb:check`, `/pb:status`).

**Layout, pure-rules bullet.** Now: `test-spec.ts` (the runners pb renders to argv) … Proposed:
`test-spec.ts` (`lockedTestCommand`, the one command pb renders from a path alone) …

**`change.ts` bullet in the same layout section.** "…`findings.json` … the last review: its findings, each probe's
outcome, and what became of each" → "…the last review: its findings with `open`/`fixed` statuses, and what the
follow-up review said about each".

**Unattended test commands.** Now:

> Unattended test commands are never model-written text: a locked acceptance test is always `node <file>`
> (`lockedTestCommand`), rendered from its path; `pb_red` and `pb_probe_check` take a runner from a fixed enum and
> repository-relative test files, and `test-spec.ts` renders argv from fixed templates (`node` takes exactly one
> file, since `node a b` runs only `a`). No flag, wrapper, script path or shell text can reach a runner; project
> commands from manifests and config keep their own shell. (security)

Proposed:

> Unattended test commands are never model-written text: the only one pb renders is a locked acceptance test, always
> `node <file>` (`lockedTestCommand`), built from its path alone — no flag, wrapper, script path or shell text can
> reach it, and there is no runner to choose. Every other command pb runs comes from a manifest or the human's
> config and keeps its own shell. `pb_done` runs no command a model named. (security)

**Locked tests and contract fixtures.** The sentence that changes is:

> `lock.tests` is the only list of acceptance tests: the lock's red check, the gate, the probes and the builder's
> prompt each run one `node <file>` per entry, and nothing else joins it (a fix round's proof is bound by hash on
> its finding and runs with its own runner).

Proposed:

> `lock.tests` is the only list of acceptance tests: the lock's red check, the gate and the builder's prompt each
> run one `node <file>` per entry, and nothing else can join it — a fix pass adds its tests to the project's own
> suite, never to the contract.

**Build tools record only into …** Now:

> Build tools record only into the change whose build session calls them (`ownBuild`, build.ts; `roundFinding`,
> fix.ts). `/pb:fix` typed by the human moves the build to the session that typed it. Every state write goes
> through `writeGate`/`writeReview`/`writeLock`/`writeActive` in change.ts, which require an `Authority` bound to
> the owning session; `pb_done` and `/pb:review` re-mint it and re-read the file after their awaits, and merge into
> the state as it is now. A fresh review cannot overwrite a running fix round's proofs. (security)

Proposed:

> Build tools record only into the change whose build session calls them (`ownBuild`, build.ts). `/pb:build` typed
> by the human moves the build to the session that typed it. Every state write goes through
> `writeGate`/`writeReview`/`writeLock`/`writeActive` in change.ts, which require an `Authority` bound to the
> owning session; `pb_done` and `/pb:review` re-mint it and re-read the file after every await, and merge into the
> state as it is now. A review inside `pb_done` runs for minutes, so the one that writes `findings.json` mints its
> authority *after* the reviewer returns and re-reads `active.json`: if ownership moved meanwhile it writes nothing
> and tells the builder to stop. The review state is written once, at the end, so a Pi killed mid-review leaves no
> half-written verdict. (security)

**The review can't mutate what it judges.** Now (last two sentences):

> Its probes are pb's action: an exact-text change on a line the change added, in a source file of the change that
> is neither a test nor a locked contract file, `new` at most 500 characters, applied by `withProbe` inside the
> gate's private copy. A project command's side effects stay in that copy; a caller applying a probe to the real
> tree keeps a recovery record for a killed Pi. (security)

Proposed (replacing those two sentences):

> The follow-up review is a second fresh run with the same read-only tools and its own smaller budget
> (`FOLLOW_UP_REVIEW_STEPS`, stated in its brief and steered the same way), and it reports only through
> `report_follow_up`: pb applies its per-id answers to the findings it was sent, so a reviewer cannot mark
> something fixed that nobody asked about, widen its own budget, or name a file pb will act on — a finding's
> `file` is display text, never a path. Nothing in a review touches the working tree. (security)

**The contract-finding bullet.** Now:

> A finding about the contract itself (its file is a locked test or fixture, `lockedFileOf`) never enters the
> auto-fix round. When the human sends it to the builder, no proof applies: the builder proposes the change with
> `pb_lock_change`, and the human's grant or refusal in that round settles it. Such a finding never blocks the
> verdict: the build met the agreed contract, and the question is listed beside it.

Proposed:

> A finding about the contract itself (its file is a locked test or fixture, `lockedFileOf`) is never handed to the
> builder as a task and never blocks the verdict: the build met the contract the human agreed, and whether that
> contract should change is theirs. It is listed beside the verdict; the builder's way to act on it is
> `pb_lock_change`, which the human decides at `pb_done`.

**The verdict bullet.** Now:

> The verdict is pb's (`verdictOf`): NO VERDICT when the reviewer never reported, UNVERIFIED over a red gate, PASS
> only with no confirmed or real P0/P1 open. A fix counts only with a proof pb reran green at the end of the round,
> or a reason no test can cover it. (security)

Proposed:

> The verdict is pb's (`verdictOf`): NO VERDICT when the reviewer never reported, UNVERIFIED over a red gate,
> CHANGES NEEDED while a P0/P1 finding is open (a contract finding excepted, as it is the human's question), PASS
> otherwise. A fix counts as checked by the follow-up review and the green gate — pb no longer proves a fix with a
> test it watched fail, and the report says so in those words. (security)

**Known gaps.** Remove "A probe runs reviewer-written text inside the project's tests…". Add:

> - Fixes are not proven one by one. A fix counts because the gate is green (its weakening checks included) and a
>   fresh follow-up review read the fix diff; nothing re-runs a test pb saw fail. A fix that keeps the suite green
>   and reads plausible to a reviewer passes on a reviewer's judgement, which is weaker than a proof.

and replace the acceptance-test item with:

> - Acceptance tests are always standalone `node` scripts that drive the project's real entry point, whatever
>   language the project is in — a Java, Rust or Python project's acceptance tests are Node scripts that start its
>   server, binary or CLI. The project's own test framework cannot hold the contract, because pb cannot prove
>   which tests it actually ran: a path passed to a framework runner is a filter the project's config can deselect.
>   A locked `node <file>`'s exit status is the proof.

**README / CHANGELOG.** README: the flow block (plan → lock → build with its review loop), the commands table
without `/pb:approach` and `/pb:fix`, `/pb:build [direction]`, the config table without `autoFix`/`maxProbes`.
CHANGELOG: 2.0.0 is unreleased, so its "One adversarial review, checked by probes" and the fix-round wording in
"The gate and the probes judge the bytes that ship" become the review loop, in the same voice; the Pi-floor and
sandbox bullets stay.

## Risks

- **A fix that keeps the tests green and reads plausibly is now enough.** This is the whole trade-off and it is
  real. It is bounded by what the gate still refuses (a weakened or deleted assertion, a new skip/focus marker, a
  locked file that changed, a conflict marker or a secret) and by a reviewer who never saw the fix being built.
  What it loses to v2 is the one thing a proof gave: certainty that a *named* test went red first.
- **One follow-up review, 20 steps.** It judges a diff, not the change, which is why 20 can be enough; but a fix
  pass that rewrites three files deeply may be skimmed. The mitigation is the one v2 had: the human's `/pb:review`
  (a full pass) and `/pb:build` again.
- **A builder told "fix these 10" may fix 10 and leave 5.** They stay open, the verdict stays CHANGES NEEDED, and
  the report names them; the human's next `/pb:build` hands over the next 10. This is deliberate — a builder with
  15 findings writes worse code than one with 10.
- **Deriving the loop from state means a state edit is a mode change.** A hand-edited `findings.json` can say
  "already reviewed this tree". It is decoded strictly, and pb's own guard keeps the build out of `.pi/`, but a
  builder with a shell can still rewrite it — as in v2 (it is a listed gap there, not a new one).
- **Gate reuse trusts a recorded green gate.** Only when the tree's `treeId` equals the snapshot that gate judged,
  and only for the review's sake: a `pb_done` that reuses it still writes the gate result, and a tree that differs
  at all runs the suite.
- **The `fix` → `detail` rename loses the labelled `test` suggestion.** A reviewer that wants to name a regression
  test says it in `detail`; the schema no longer forces it to.

## Things in the prompt I'd push back on

1. **`followUp.snapshots` duplicates `reviewedSnapshots`.** They are the same fact (the tree the last review
   judged) and v3's own rule is that one field is compared against the trees. I propose `followUp: { at, results }`
   only.
2. **`followUp.results[].why` plus `finding.status` is a small duplication** — but a useful one (evidence vs.
   result), so I'd keep it and join them at display time rather than drop `why`.
3. **Dropping `test` as its own field** (see Risks) — I'd keep your shape and put the test idea in `detail`; the
   alternative is three fields where one paragraph belongs.
4. **"`CHANGES NEEDED: a P0/P1 finding is open"** must include the findings the follow-up review *added*, not just
   the ones it was sent. I read it that way; the merge appends new findings before the verdict is computed, so the
   rule is one line either way.
5. **`/pb:build [direction]` and today's name argument collide.** `/pb:build order-cancel` (what `pb_lock`
   dispatches today) would read as a direction. Fix: the lock dispatches a bare `/pb:build`, and a leading token
   that equals the active change's name is still accepted and dropped.
6. **A follow-up reviewer that never reported** needs a stated outcome; the prompt doesn't give one. Proposed:
   NO VERDICT, everything stays open, the turn ends, and the human's three options are offered. Retrying the
   review on every repeat `pb_done` would let a broken reviewer burn a suite per call.
7. **`gateJudgesTree` reuse in `pb_done` is new behaviour for the build**, not just for `/pb:review`: a `pb_done`
   on a tree the last green gate judged runs no commands at all. It is what makes the Esc case cheap and a repeat
   `pb_done` harmless; flagging it because it changes what "call `pb_done`" costs.
8. **A review whose report pb cannot read must not count as one that reported.** Reading its findings as an empty
   list would make an unparseable review the cheapest possible PASS, and would leave a baseline behind for a
   follow-up to diff from — a whole change then passes on a review that never happened. Implemented with a test per
   case; see "A review that never reported judged nothing".

## Order of work

Each step ends with `npm run check` green.

1. Remove probes (review.ts's loop, `probe.ts`, the report tool's schema, state fields, recovery, `maxProbes`,
   prompts) and the deleted probe tests.
2. Remove the fix round (`fix.ts`, its tools and command, state, report statuses, `autoFix`, prompts, compaction)
   and its tests; shrink `test-spec.ts` to `lockedTestCommand`.
3. Move the full review into `pb_done` (`runReviewer` extracted, `gateJudgesTree` shared, the findings hand-off and
   the report), with the new build-loop tests.
4. Add the follow-up review (`report_follow_up`, `followUpBrief`, `FOLLOW_UP_REVIEW_STEPS`, the merge, the diff
   from `reviewedSnapshots`), with its tests.
5. `/pb:build [direction]` resumes with the open findings; `/pb:review` on a change no longer fixes; the state's
   old shape reads as no review.
6. Context management: `findingsForBuilder`, the compaction stage, `builderPrompt`'s findings and direction, their
   tests.
7. Remove `/pb:approach`; fold its shape into the planning prompt.
8. Docs: AGENTS.md (map + the invariants above + known gaps), README, CHANGELOG 2.0.0, this file, the index.ts
   header; `UPDATE_GOLDEN=1 npm test` and a reading of the golden diff.
