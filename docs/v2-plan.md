# pb v2: plan

Status: implemented in 2.0.0. Section 15 lists where the implementation differs from this plan.

## Why

v1's claims and its results have come apart. Across 22 specs in 7 projects:

- Code review found **no P0 at all**, and **11 P1s**. 7 of the 11 came from the adversarial pass, and they were real
  bugs: a rate limiter that never ran, shell injection in a release script, a cycle that hung the scheduler.
- The spec phase cost the most and caught the least. 44 spec reviews were run for 22 specs, up to 11 on one spec. One
  cross-repo spec reached 10,451 words after 62 writes.
- Review rounds never settle. Each follow-up finds 2–9 new P2s, so fix laps run without end.
- The red gate takes any non-zero exit as proof, a compile error included, and doesn't notice a test edited after it.
- Most of pb's own development went into pb guarding itself. Of 211 commits, 3 were built with pb.

On a local model, every model run and every re-read of the context costs minutes. v1 spends them on prose: a spec, a
review of that spec, repairs to it, a handoff per task, two or three review passes, and follow-ups.

## The idea

**The contract is executable.** Planning ends in tests, not in a document. Once you've agreed the plan, the planner
writes 3–8 acceptance tests. pb sees them fail and locks them, and "done" means they pass and the gate is green. Every
check pb makes is a program. The model is used only where a program can't do the work:
- understanding intent (planning);
- writing code (building);
- finding what the tests don't show (the adversarial review).

Even then, a reviewer's claim that a test is missing is checked by a program before anyone acts on it.

From that follows everything else:

| Question | v1 answer | v2 answer |
|---|---|---|
| What is the contract? | A prose spec with 8 binding sections, reviewed by a model | Locked acceptance tests plus a short brief. Across repos, a shared contract fixture checked byte for byte. |
| Is the contract any good? | A spec-review pass, repair laps, re-approval | You agreed the plan. pb runs the tests, and each new one must fail before the build. The review checks the tests against the brief. |
| Do the tests test anything? | The red gate: the test failed once, for any reason | The acceptance tests fail before the build. An existing test weakened by the build fails the gate. **A gap the reviewer suspects is probed:** pb breaks that line and runs the tests. |
| Did the builder weaken them? | Not detected | The tests are locked: edits are refused, and a hash check at the gate catches shell edits |
| When is a task done? | pb runs a checklist per task, with handoffs and context resets | One session works until `pb_done`, and pb runs the gate. The tests say what's left. |
| Are the acceptance criteria met? | A model reviewer judges each one | The locked tests pass. No model is asked. |
| What does the review do? | A spec pass, an adversarial pass, a verifier, follow-ups | One adversarial pass, for what the tests can't show |
| Is a fix real? | Fix laps, then a follow-up review of the fix diff | For a bug, a regression test pb saw fail before the fix and pass after it. For a test gap, a test pb saw catch the probe. Fixed automatically, once, with no follow-up review. |
| When must you step in? | The spec approval, build-start screen, keep-or-restore, verdict choices, fix runs | Planning, then the commit. Nothing in between waits for you, apart from three rare stops (section 2). |
| What does undo restore? | A checkpoint row per task and fix lap, with the conversation | The last green gate, or the base |
| Where is the state? | Phases, events, progress, a checkpoint list, carry files, session records | Four files per change; the state is derived from which of them exist |

## The flow

```
/pb:plan <what>     conversation, read-only (planner prompts kept from v1); agreeing the plan is the approval
  → pb_lock         the planner writes a brief + acceptance tests (+ contract fixtures);
                    pb runs them, each new one must fail, and the tests are locked: no dialog
  → build           the builder works in a fresh session from the brief and the tests; pb_done runs the gate
  → gate            deterministic: format, build, tests, lint, analyzers, lock, contracts, test weakening,
                    hygiene; every failure in one report
  → review          one adversarial background run, the locked tests judged against the brief included
  → probes          each test gap the review claims is checked: pb breaks that line and runs the tests
  → auto-fix        P0/P1 and confirmed test gaps, fixed once, each proven by a test pb saw fail
  → report          what was built, found, fixed and left
/pb:commit          per repo, one message, you confirm
```

Without a plan, for a change made with plain Pi, `/pb:check` runs the gate and `/pb:review [intent]` runs the review
with its probes. `/pb:fix <ids>` is there for the P2s, or to fix something again by hand.

You plan the change, and you confirm the commit. Nothing in between waits for you, except the three stops in section 2.

## 1. Planning

- `/pb:plan <what>` puts the session into planning. The planner prompts are ported from v1 as they are (`plan`,
  `planner-role`, `continue-plan`, `approach`); only references to removed features are taken out. `/pb:approach`
  stays.
- Planning stays read-only. `edit`/`write` are refused in every git repo in the workspace, and a shell command that
  writes to a remote system is refused (`remoteWriteRefusal`, ported). Paths outside the workspace (scratch files) stay
  allowed.
- When the plan is agreed, the planner calls **`pb_lock`** with:
  - **brief.md**, with these sections:
    - **Goal** (a few lines);
    - **Decisions** (each with its reason);
    - **Out of scope**;
    - **Not covered by tests** (what the review must check by reading);
    - **Pointers** (`file:line` of the code to imitate and of the code the change will touch);
    - **Facts** (what planning established that the code doesn't show: a measured behaviour, an API's actual answers,
      a constraint you stated).

    There are no other sections and no format gate beyond these headings. The planner writes the brief for a builder
    who wasn't in the conversation, because the build runs in a fresh session: the brief and the tests are all the
    builder knows of the plan.
  - **The acceptance tests**: real test files in the project's own framework, 3–8 tests, each named for the behaviour
    it proves. A test may reference code that doesn't exist yet. Two rules decide which tests the planner writes:
    - **Through the real entry point.** Each test drives the entry point the behaviour goes through: an HTTP request
      through the real filter chain, the real importer reading a file, the real script. It never calls an inner class
      directly, because a unit test can pass while the wiring around it is broken. A rate limiter that never runs in
      the real chain still passes its own unit test.
    - **At least one abuse case.** A change that adds or modifies an entry point gets at least one abuse test among
      the 3–8: what hostile or broken input does there. Examples are a caller over the limit, a file whose references
      form a cycle, and a file name carrying shell syntax. Most of v1's adversarial P1s had this shape. Locked, they
      have to pass during the build, instead of being found by the review afterwards.
  - **A test command per repo**, scoped to those files (for example `npx vitest run <files>` or
    `mvn -Dtest=<classes> test`).
  - **Contract fixtures**, for a change across repos (section 6).
- **The lock is automatic.** Agreeing the plan in the conversation is the approval, so there's no dialog:
  1. pb runs each test command.
  2. Any new test that already passes goes back to the planner, which rewrites it or drops it, since it proves nothing
     about this change. pb allows two rounds of this. After that, a test still passing is locked anyway, and the review
     is told about it.
  3. pb formats the tests (where the project has a formatter), records each test file's path and hash and each repo's
     base commit, in `lock.json`, and posts one line: "locked 7 tests · view". Only now may the project change.
- **The one exception:** a command that chains shells or reaches the network (`suspiciousCommand`, ported) is never run
  without you. pb stops and asks once.
- **`lock: "confirm"`** in config brings back an approval dialog (tests, brief, red results; lock, back to planning, or
  stop), for a change where you want to read the tests before the build.

**A known limit:** a test that fails only because it doesn't compile counts as red. That shows the test reaches the new
code, not that it checks it. Whether it checks it is the review's question: the review judges the locked tests against
the brief, and probes any gap it suspects.

**Changes with no test** (docs, configuration, a deploy script) lock a brief only, with the reason the change has no
tests. The gate and the review still run.

## 2. Build

- **`/pb:build` starts a fresh session** whose first message is the builder prompt with the brief and the locked tests.
  - Speed: the planning conversation is long (v1's builds reached 64% of the 262k window within one task), and every
    builder turn on top of it is slower and nearer compaction. A fresh session starts at the brief and the tests, and
    its system prompt and tools are the same prefix as any other session's.
  - Quality: the builder sees only what was agreed, not the options dropped while planning.
  - What it costs is re-reading the code. The brief's Pointers and Facts, and the locked tests themselves (API shape,
    fixtures, helpers), keep that short.
  - The new session is recorded in `active.json` as the change's build session. A build tool called from any other
    session refuses.
- **`--here`** builds in the planning session instead, at the cost of re-reading that session once, when the planner
  section leaves the system prompt.
- The builder prompt is short: the brief, the locked tests, AGENTS.md, and "make them pass, then call `pb_done`". There
  are no tasks, no handoffs, no resets.
- **Locked tests are immutable.** `edit`/`write` on a locked path is refused. A shell edit is caught by the hash check
  at the gate. If a test really is wrong, the builder records a lock-change request (`pb_lock_change`: the test, the
  proposed diff, the reason) and carries on with the other tests. A builder that could rewrite its own tests would
  make the lock meaningless, so only you can grant the request. pb asks once, after the build, with every request
  together.
- **`pb_done`** runs the gate. A red gate goes back to the builder with the failures.
- **The three stops** are the only times pb waits for you between planning and the commit:
  - a test command flagged by `suspiciousCommand`, at the lock;
  - the lock-change requests, after the build;
  - a gate still red after `maxAttempts`.
- Each green gate takes a snapshot of every repo in the change, which is what `/pb:undo` restores.

### Keeping model time down

Measured across 16 recent sessions in two projects:
- 65% of the `write` tool's output went to files that were rewritten whole, among them test files of 40–63k characters
  rewritten to add tests.
- The omlx prefix cache served 1.12B input tokens, against 22M uncached, across all of v1's runs.

Three rules follow:

- **Edit, don't rewrite.** `write` on an existing file over about 200 lines is refused, with "use `edit`". New files
  aren't affected. A whole rewrite costs minutes of decode, and it can silently drop tests the model never meant to
  touch.
- **Compaction without a model.** When the session fills up, pb writes the compaction summary itself through
  `session_before_compact`: the brief, the lock, the last gate result, the diff stat and any pending lock-change
  requests. No summarizing run is needed, as in v1.
- **The prompt prefix never changes during a session.** On a 150k-token session, one change to the system prompt or the
  tool list means re-reading all of it, which takes minutes. So:
  - pb registers all its tools once, and a tool that doesn't apply refuses.
  - pb changes the system prompt only when a session changes role. The planner section is added when planning starts,
    as in v1, and the build runs in a session of its own. pb's state goes into appended messages.

## 3. The gate

pb runs the gate itself and the model never judges it. Each repo in the change runs its own checks, in this order:

1. **Lock integrity**: every locked file has its recorded hash.
2. **Contract fixtures**: every copy is byte-identical to its source (section 6).
3. **Formatting**: the project's formatter and lint auto-fix (spotless, prettier, `eslint --fix`, ruff), where the
   project configures them, limited to the files the change touched, so the model never spends a turn on formatting.
   - Locked tests are formatted once at the lock, before they're hashed, so a later run leaves them unchanged.
   - A formatter that can't be limited to files isn't run.
4. **Build/typecheck, the locked tests, the project's test suite, lint**: detected per stack, and overridable per repo
   in config (`manifest.ts`, `verify.ts`, `commandCap`, ported).
5. **Test weakening in existing test files**: a deleted assertion line, a test case removed, or a newly added
   skip/only/disabled marker. Each one is a gate failure, unless you allow it when it's shown.
6. **Analyzers on changed files, where the project already has them**: ShellCheck for shell scripts, Semgrep with the
   project's own rule file (never `--config auto`, which fetches rules over the network), ruff/bandit. ErrorProne/
   SpotBugs and ESLint run as part of the build and lint commands.
7. **Hygiene on added lines**: pb's own checks, needing no tool and no model.

   | Check | Effect |
   |---|---|
   | A secret, from a fixed list of well-known formats: PEM private keys, AWS access key ids, GitHub and Slack tokens. No entropy guessing. | **Blocks** in a source file. In a test file it's listed only, since test fixtures may carry throwaway keys. |
   | A merge-conflict marker (`<<<<<<< ` or `>>>>>>> ` at the start of a line) | **Blocks** |
   | A debug statement: `console.log`, `debugger`, `System.out.println`, `printStackTrace()`, `print(`, `breakpoint()`, `dbg!` | Listed in the report; doesn't block, since a CLI or a script may print on purpose |
   | A new, removed or changed dependency (`package.json`, `pom.xml`, `pyproject.toml`, `Cargo.toml`, or a lockfile) | Listed in the report, marked "expected" when the brief's Decisions name it. Doesn't block; you see it before you commit. |

**One report per gate run.**
- If the build or typecheck fails, the gate stops there, since nothing else can run.
- Otherwise every remaining check runs, and every failure goes back to the builder in one message, so one turn can fix
  them all.
- Test failures are parsed from the runner's own report (Surefire XML, vitest JSON, pytest JUnit XML): the test name,
  the assertion message and the first stack frame in the project's code. For a runner pb can't parse, the builder gets
  the raw output, capped.

**Nothing passes silently.** An analyzer the project doesn't have shows as `not configured`, never as a pass. pb never
installs a tool.

**No project setup is needed.** The gate uses the project's own commands and whatever analyzers it already has.

The result is `gate.json`: each check with its command, outcome and output (capped).

## 4. Review

- **When:** it starts by itself after a green final gate. `/pb:review [intent]` also runs it on demand, on any
  uncommitted change, with or without a plan.
- **How:** a background `pi` run (`runFresh`, ported). Its tools are `read`, `grep`, `find`, `ls` and
  `pb_report_findings`, and no shell. The only fresh run with a shell is `pb_try`'s, and `runFresh` refuses one
  that doesn't load its guard (section 15).
- **What it gets:** the brief, the locked tests (what is already proven), the frozen diff of every repo in the change,
  `gate.json` and AGENTS.md.
- **What it's asked:** what is wrong that the tests don't show. That covers:
  - abuse of every entry point;
  - failure halfway, races and replays;
  - inputs at the boundaries;
  - **a locked test that doesn't express the brief.** A Goal or Decision that no test checks, or a test that checks
    something the plan didn't agree, is a P1. This is the automatic replacement for approving the tests yourself.
  - a weak or tautological test;
  - the brief's "Not covered by tests" lines;
  - design that doesn't fit the codebase;
  - your standards.

  It isn't asked whether the acceptance criteria are met, because the tests answer that.
- **Its findings:** P0–P2 only, of two kinds:
  - **A bug** (the code is wrong) comes with a concrete failing-test idea and a fix.
  - **A test gap** (the code may be right, but no test would notice it breaking) comes with a **probe**: the smallest
    exact-text change that breaks the behaviour in question, for example passing `null` instead of the caller's id at
    a given line.

  Findings are stored in `findings.json`, with model text sanitised (`safeLine`/`safeBlock`, ported).
- **The verdict comes from pb:**
  - PASS only with a green gate and no P0/P1 left after the probes.
  - UNVERIFIED over a red gate.
  - NO VERDICT when the run never reported.
- **No follow-up review.** A fix proves itself through its test and the gate. Running `/pb:review` again is your call,
  and then it looks only at the diff since the last review.
- `reviewer.model` runs the review on another model, where one is available.

### Probes

After the review, pb checks every probe before anyone acts on its finding:

1. **pb applies the probe in the gate's private copy.** The probe's old text must occur exactly once in the file,
   on a line inside the change's own diff, in a file that isn't a test or a locked contract file. Nothing in the
   working tree is touched.
2. **pb builds and runs the tests in that copy.** It runs the scoped tests first: the locked tests and the test
   files in the change. If they stay green, it runs the repo's full suite. Any side effect of a project command —
   generated code, a rewritten script, a lockfile — stays in the copy.
3. **pb throws the copy away** whatever happened, including a failure or an Esc.
4. **The outcome:**

   | What happened | Result |
   |---|---|
   | The build passed and a test failed | **Disproved.** The tests do check this. The finding is dropped automatically and recorded as disproved. |
   | The build passed and every test stayed green | **Confirmed.** The gap is real. The finding joins the auto-fix round, whatever its severity. |
   | The build failed, or the run timed out | **Inconclusive.** The finding stays as an unconfirmed lead in the report. |

- At most `maxProbes` (5) are run per review, in the order the reviewer ranked them. The rest are listed as unprobed.
- Probes run one at a time, after the review has finished and before the auto-fix, so nothing else is reading or
  writing the tree.
- If a probed file changed between preparation and application (because you edited it), pb doesn't apply over your
  edit. It stops and names the file.
- **The cost:** one scoped test run per probe, plus one full-suite run for each probe that survives the scoped run.
  Typically there are 0–3 probes per change. It needs no tools and works the same in every stack.

## 5. Fix, undo, commit

- **Auto-fix:** after the probes, the P0/P1 findings and the confirmed test gaps are fixed in one round, in the build
  session, one at a time:
  - **A bug:**
    1. Write a regression test.
    2. `pb_red`: pb runs it and must see it fail.
    3. The fix.
    4. `pb_done`: the gate.
  - **A test gap:**
    1. Write the missing test.
    2. `pb_probe_check`: pb reapplies the probe, and the new test must fail. pb restores the file, and the test must
       pass.
    3. `pb_done`: the gate.

  This closes what v1 could only mark `untested`: a test-gap finding has no bug, so there's nothing to see fail before a
  fix. The probe gives the new test something to catch.

  A finding with no possible test is closed with an `untested` reason, shown in the report. The new tests join the lock,
  so a later fix can't weaken them. A finding still open after `maxAttempts` stays open in the report. There's no
  second review.
- **`/pb:fix <ids> [direction]`** runs the same loop by hand, for P2s or for a direction of your own.
- **The report** closes the run. It says:
  - what was built;
  - the gate's result, with the hygiene notes (debug statements, dependency changes, secrets in test files);
  - what the review found, what each probe showed, and what became of each finding;
  - the lock-change requests;
  - the next step, `/pb:commit`.
- **`/pb:undo`** restores every repo in the change to the last green gate (or, a second time, to the base). It never
  moves a branch and doesn't touch the conversation. Files changed since the snapshot that pb didn't write are named,
  and you choose whether to keep them.
- **`/pb:commit`**, ported from v1 nearly as it is:
  - The message is built from the brief.
  - You confirm in its editor, and only the paths pb offered can be committed (`git add -- <paths>`,
    `git commit --only`). `.pi/` never is.
  - It commits per repo with one message, and a partial failure is recorded and named.

## 6. Changes across repos

A change is a **workspace** from the start, not one repo with siblings added later. `workspace.ts` is the only module
that runs git: base, snapshot, diff, restore, commit, always over a list of repos.

**Which repos belong to the change:**
- the project itself;
- the repos the lock names;
- any repo in the parent folder that the builder's `edit`/`write` touches. Such a repo joins with a notice, and its base
  is taken before that first edit.

A repo that changed during the build without being attributed (a shell edit, or your own work there) is named at the
gate, and you decide whether it belongs to the change. It is never included silently.

**Contract fixtures** turn a backend/frontend mismatch into a gate failure instead of a reviewer's opinion:
- The lock names a fixture, for example an API response, in the repo that provides it, and a copy in each repo that
  consumes it.
- The provider's locked test asserts that the real response matches the fixture. The consumer's locked tests use the
  copy as their mocked response.
- The gate fails when a copy differs from its source.

So a field renamed on one side breaks the gate, even though each side's own tests stay green.

**Per repo:** each repo runs its own gate, and a probe runs that repo's tests. The review gets one frozen diff with
`../<repo>/` paths. Undo and commit cover every repo in the change.

**Path safety:** v1's rules (`resolveSiblingFile`) are ported. A repo must be a real path (links followed) inside the
parent folder, with no dot-named part, never on a filesystem root. A change name is `KEBAB_NAME` and becomes a path in
one function only.

## 7. State

```
.pi/pb/changes/<name>/brief.md       the approved brief
.pi/pb/changes/<name>/lock.json      locked tests (path + hash), contract fixtures, test commands, repos + bases
.pi/pb/changes/<name>/gate.json      the last gate result
.pi/pb/changes/<name>/findings.json  the last review's findings, each probe's outcome, and what became of each
.pi/pb/active.json                   the active change: name, planning and build session files, pid
.pi/pb/log.jsonl                     one line per gate, review, probe and commit: outcome, counts, duration
```

- **There's no phase machine.** The state is derived from which files exist:
  - only a brief: planned;
  - a lock: building;
  - a green `gate.json`: built;
  - findings: reviewed.
- **One active change per workspace.** A dead pid or a vanished session file reads as stale, so killing and relaunching
  Pi resumes cleanly.
- **`log.jsonl`** is the evidence that replaces both the stats machinery and the measurement phase: findings, probe
  outcomes and durations per change, readable with `jq`.
- v1's `.pi/pb/specs/` is left untouched and never read.

## 8. Config

`.pi/pb/config.json`. Unknown keys are named, never ignored (a v1 rule worth keeping).

| Key | Meaning |
|---|---|
| `commands` | per repo: `format`, `build`, `test`, `lint`, `analyzers` (`"auto"` detects, `null` disables) |
| `lock` | `"auto"` (default): the agreed plan is the approval · `"confirm"`: an approval dialog before the build |
| `autoFix` | `true` (default): P0/P1 and confirmed test gaps are fixed once after the review · `false`: the report lists them for `/pb:fix` |
| `maxProbes` | probes run per review (default 5; 0 = none, so test gaps stay unconfirmed leads) |
| `maxAttempts` | red gates in a row before the build pauses |
| `commandTimeoutSec` · `gateTimeoutSec` | limits |
| `reviewer` · `planner` | `{ model, thinking }` |
| `extra` | your own instructions per role: `plan`, `build`, `review` |

## 9. Kept and removed

**Ported from v1** (trimmed to the new flow):
- `runner.ts`, `verify.ts`, `manifest.ts`;
- `commit.ts`;
- `markdown.ts`;
- `names.ts`;
- `remoteWriteRefusal`, `suspiciousCommand`, `resolveSiblingFile`, `commandCap`, the test-path rule
  (`isProseOrTestPath`);
- the planner prompts (a system-prompt section during planning, as in v1);
- the compaction summary pb writes itself (`session_before_compact`);
- the review's read-only tool set;
- the simulated-Pi test harness and `scripts/verify-test.mjs`.

**Removed:**
- The spec format and its write gates: spec review, repair and harden laps, the section machinery,
  `pb_record_decision`, carried P1s, citation checks, binding sections.
- The build machinery: the task loop, handoffs, coherence pass, red gate, per-task checkpoints, conversation undo.
- The review machinery: the spec pass, the verifier, the follow-up machinery, review sessions and carry files, the idle
  timer.
- Fix-lap spec fencing and re-approval.
- `pb_ask`.
- These commands: `/pb:spec`, `/pb:spec-review`, `/pb:map` and the cartographer, `/pb:deps`, `/pb:standards`,
  `/pb:stats`, `/pb:archive`, `/pb:compact`.
- `pb-report`, the runtime-parsed guide, the "What now" blocks.
- Mutation testing.

**Commands in v2:** `/pb:plan`, `/pb:approach`, `/pb:build`, `/pb:check`, `/pb:review`, `/pb:fix`, `/pb:undo`,
`/pb:commit`, `/pb:status`.

**Modules:**
- `index.ts`, `workspace.ts`, `change.ts`;
- `gate.ts`, `probe.ts` (apply, run, restore, outcome);
- `plan.ts`, `build.ts`, `review.ts`, `fix.ts`, `undo.ts`, `commit.ts`;
- `prompts.ts`, `runner.ts`;
- `markdown.ts`, `names.ts`.

The target is about 3k lines of source, down from 15.7k, and a README in place of the 1,541-line guide.

## 10. Prompts

There's no word cap.
- The planner prompts are kept as they are.
- The builder, reviewer and fixer prompts are new. They're short because the tests carry the contract, not because of
  a limit.
- The golden snapshot test records each prompt's word count, so any growth shows in the diff and has to be intended.
- The prompts stay generic: nothing in them is specific to one project or stack, except the stack adapters' commands.

## 11. Security rules kept (with abuse tests)

- **Planning** changes nothing in any workspace repo before the lock.
- **Locked tests** can't be changed by the builder or a fix: the hook refuses the edit, the hash check catches a shell
  edit, and a lock change needs your approval of its diff.
- **Build tools** record only into the change whose build session calls them (v1's ownership rule).
- **The review** can't mutate what it judges. It has read tools only; the only fresh run with a shell is `pb_try`'s,
  behind its guard.
- **A probe is pb's action, never the reviewer's.** It is an exact-text change on a line inside the change's own diff,
  never in a test file, at most `maxProbes` of them. pb restores the file from its snapshot whatever happens, and never
  restores over a file edited meanwhile.
- **A secret or a conflict marker in an added source line** blocks the gate.
- **A verdict over a red gate** is never PASS. A run that never reported has no verdict.
- **A model-written test command** that chains shells or reaches the network is never run before you approve it.
- **Names and repos become paths** only through one function each, under the rules above.
- **Commit** commits only paths pb offered, after your confirmation, never `.pi/`.
- **Model text** written to files is sanitised.

## 12. Order of work

Each step is a commit of its own, with `npm run check` green.

1. **The skeleton:** `workspace.ts` (repos, bases, snapshots, diff, restore, path safety), `change.ts` (state, the
   active change, liveness), and their tests.
2. **The gate:** command detection, lock and contract checks, formatting, test weakening, analyzers, hygiene, the single
   parsed report (Surefire, vitest, pytest), `/pb:check`, `log.jsonl`.
3. **Planning and the lock:** the ported planner prompts, `pb_lock` with the entry-point and abuse-case rules, the red
   run and its rewrite rounds, the suspicious-command stop, `lock: "confirm"`, the read-only rules.
4. **Build:** `pb_done`, lock enforcement, `pb_lock_change`, the edit-not-rewrite rule, the compaction summary, the
   stable prefix, green snapshots, `/pb:undo`.
5. **Review, probes and fix:** the background review, `findings.json`, `probe.ts` with its restore guarantees, the
   verdict, the auto-fix round (`pb_red`, `pb_probe_check`), `/pb:fix`, the report.
6. **Commit:** the port. Then `/pb:status`, the README and CHANGELOG, removal of the v1 modules and tests, and the 2.0.0
   release. v1 stays installable at `v1.44.0`.

## 13. Risks

- **Planning writes test code before any implementation exists.** A local model's tests may not compile at the lock.
  That's accepted (see section 1).
- **A fresh build knows only the brief and the tests.** A fact learned while planning that isn't in the brief's Facts
  is lost, and the builder may rediscover it or get it wrong. The planner writes the brief for a builder who wasn't
  there.
- **Without a human approving the tests,** a misread plan is caught only by the review, after the build time has been
  spent. `lock: "confirm"` is the safety net for a risky change.
- **Probes find only what the reviewer suspects.** There's no systematic sweep of the changed lines. Mutation testing
  could be added later as an opt-in (`/pb:check --mutation`) for a project that sets up PIT or Stryker. It isn't part
  of 2.0.
- **A probe runs reviewer-written text inside the project's tests**, in the gate's private copy. Its new text is
  capped at 500 characters and carries the builder's trust; the copy bounds where a project command can write.
- **Some behaviour isn't test-shaped:** visual layout, deploy scripts, races. The brief's "Not covered by tests" says
  so, and the review concentrates there.
- **Entry-point tests run more slowly than unit tests.** That costs CPU time, not model time. In a project whose tests
  already run against the real stack (`@SpringBootTest` with Postgres), little changes.
- **A planner may not foresee every abuse case.** The abuse tests in the lock cover the cases visible from the plan,
  and the adversarial review still hunts for the ones that only the code shows.
- **There's no measured comparison with v1.** `log.jsonl` is there to make a later comparison possible.

## 14. Decisions

1. **Build in a fresh session by default.** The brief (with its Pointers and Facts) and the locked tests are the
   builder's whole context; `--here` builds in the planning session. Agreed.
2. **Test strength comes from probes, with no mutation testing in 2.0.** Agreed.
3. **Automatic from the agreed plan to the commit:** the lock without a dialog (`lock: "auto"`), P0/P1 and confirmed
   test gaps auto-fixed once, no follow-up review. Agreed.
4. **Acceptance tests are the contract,** and the brief has no Design, Contracts, Migration or Threats sections.
   Contracts live in tests and contract fixtures. Agreed.
5. **A confirmed test gap is auto-fixed whatever its severity:** it's proven, and at most `maxProbes` are run. Agreed.

## 15. Where the implementation differs

- **`pb_explore` and `pb_try` are back, improved.** Removing them lost real value (135 and 71 calls across the
  sessions measured). The explorer has read, grep, find and ls and no shell, so it needs no command allowlist.
  The trier keeps a shell behind a minimal guard (`try-guard.ts`: no credentials, no remote writes, limits), and
  runs in a scratch copy with no installed dependencies: whatever an experiment changes stays out of the workspace.
  The planner's investigation steps are v1's again.
- **v1 was removed first**, in the same commit as the v2 core, rather than at the end: the two shared file names
  with incompatible contents.
- **A shell write while planning isn't prevented.** Planning refuses `edit`/`write` and remote writes; files that
  changed while planning are named in the lock and kept out of the change.
- **A sibling that changed during the build without pb seeing an edit** is named in the gate's report and left
  out of the change, with no question: you commit it yourself if it belongs.
- **`/pb:undo` restores all or nothing**, after showing every file it will put back; there is no per-file choice.
- **An interrupted lock** (Pi killed between writing the tests and saving the lock) is cleaned up at the next
  session start: files pb wrote and nobody changed are removed.
- **A probe runs in the gate's private copy**, not the working tree: a project command's side effects stop at the copy.
- **`pb_explore` and `pb_try` are bounded by work, with a wall clock.** A run gets `maxResearchSteps` tool calls (40)
  and then answers with what it had; it is stopped earlier only when it shows no sign of life for 10 minutes. A
  streamed token and a command still running both count as life, so a slow local model is never cut off. The wall
  clock covers the scratch copy as well as the run: `tryTimeoutSec` defaults to 3600s and `exploreTimeoutSec` stays
  opt-in (0 = none). `pb_try` copies source, not installed dependencies; a trier that needs a package reads the
  project's own install by absolute path.
